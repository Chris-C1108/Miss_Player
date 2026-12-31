/**
 * 纯油猴前端 HLS 区间片段下载协调器 (HlsClipDownloader)
 * 职责：
 * 1. 优先复用运行中的 hls.js 内存分片表与密钥，其次自动遍历全部候选 URL 回退（跳过 JSON/HTML/短预览）
 * 2. 统一以 arraybuffer 拉取清单与分片（规避 Safari Stay / Tampermonkey Brotli 0B 空串 Bug），
 *    带 Origin + Referer 请求头、302 finalUrl 保留，以及 GM <-> 原生 fetch() 双通道自动救援
 * 3. AES-128 CBC 综合解密：支持内存密钥、data: URI、跨 Realm 安全拷贝、硬件 crypto.subtle + 纯 JS 回退、PNG 外包剥离与非标准填充容错
 * 4. 导出标准 Fast-Start .mp4 / .m4a Blob 与跨端保存/分享原语 (iOS 优先 navigator.share)
 */

import {
    parseMasterPlaylist,
    selectBestVariant,
    parseMediaPlaylist,
    selectSegmentsForRange
} from './HlsPlaylistParser.js';
import {
    decodeDataUriBytes,
    decryptAes128Segment,
    toFreshRealmBytes
} from './Aes128Cbc.js';
import {
    createDemuxState,
    demuxMpegTsSegment,
    extractAdtsFrames,
    findTsSyncOffset
} from './MpegTsDemuxer.js';
import {
    trimTracksToRange,
    muxMp4,
    isFmp4Data,
    packageFmp4Video,
    extractAudioFromFmp4
} from './Mp4Muxer.js';

const DEFAULT_MAX_BYTES = 180 * 1024 * 1024;
const DEFAULT_CONCURRENCY = 4;
const DEFAULT_MAX_RETRIES = 2;

const yieldToMain = () => new Promise((resolve) => setTimeout(resolve, 0));

export class ClipDownloadError extends Error {
    constructor(code, message) {
        super(message || code);
        this.name = 'ClipDownloadError';
        this.code = code;
    }
}

function pad2(n) {
    return String(Math.floor(Math.max(0, n))).padStart(2, '0');
}

function formatFilenameTimestamp(sec) {
    const total = Math.max(0, Math.floor(Number(sec) || 0));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    if (h > 0) return `${pad2(h)}h${pad2(m)}m${pad2(s)}s`;
    return `${pad2(m)}m${pad2(s)}s`;
}

/**
 * 生成安全、可读的片段下载文件名
 */
export function buildClipFilename({ avcode = '', startTime = 0, endTime = 0, mode = 'video' } = {}) {
    const rawCode = String(avcode || 'clip').trim();
    const safeCode = rawCode.replace(/[\\/:*?"<>|\s]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 64) || 'clip';
    const ext = mode === 'audio' ? 'm4a' : 'mp4';
    return `${safeCode}_${formatFilenameTimestamp(startTime)}-${formatFilenameTimestamp(endTime)}.${ext}`;
}

export function formatBytes(bytes) {
    const val = Math.max(0, Number(bytes) || 0);
    if (val < 1024) return `${val} B`;
    if (val < 1024 * 1024) return `${(val / 1024).toFixed(1)} KB`;
    return `${(val / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatClipDuration(sec) {
    const total = Math.max(0, Math.round(Number(sec) || 0));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    if (h > 0) return `${h}:${pad2(m)}:${pad2(s)}`;
    return `${pad2(m)}:${pad2(s)}`;
}

export function isLikelyMobileShareEnv() {
    if (typeof navigator === 'undefined') return false;
    const ua = navigator.userAgent || '';
    const isMobile = /iPhone|iPad|iPod|Android|Mobile/i.test(ua);
    return isMobile && typeof navigator.share === 'function';
}

/**
 * 在同步用户手势内触发文件保存（移动端优先原生 Share Sheet 存相册/文件，桌面端回落 <a download>）
 * @returns {Promise<{ ok: boolean, method: 'share'|'download'|'cancelled' }>}
 */
export async function saveClipBlob({ blob, filename, mimeType, preferShare = isLikelyMobileShareEnv() }) {
    if (!blob) return { ok: false, method: 'download' };

    if (preferShare && typeof File === 'function' && typeof navigator !== 'undefined' && typeof navigator.share === 'function') {
        try {
            const file = new File([blob], filename, { type: mimeType || blob.type });
            const canShareFiles = typeof navigator.canShare === 'function'
                ? navigator.canShare({ files: [file] })
                : true;
            if (canShareFiles) {
                await navigator.share({ files: [file], title: filename });
                return { ok: true, method: 'share' };
            }
        } catch (err) {
            if (err && err.name === 'AbortError') {
                return { ok: false, method: 'cancelled' };
            }
        }
    }

    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = filename;
    anchor.style.display = 'none';
    document.body.appendChild(anchor);
    anchor.click();
    setTimeout(() => {
        try {
            document.body.removeChild(anchor);
        } catch (_) {}
        URL.revokeObjectURL(url);
    }, 1500);
    return { ok: true, method: 'download' };
}

function getGmXhr() {
    if (typeof GM_xmlhttpRequest === 'function') return GM_xmlhttpRequest;
    if (typeof GM !== 'undefined' && typeof GM?.xmlHttpRequest === 'function') {
        return GM.xmlHttpRequest.bind(GM);
    }
    return null;
}

function safeHostname(url) {
    try {
        return new URL(url).hostname;
    } catch {
        return '';
    }
}

function safeOrigin(url) {
    try {
        const parsed = new URL(url);
        return /^https?:$/i.test(parsed.protocol) ? parsed.origin : '';
    } catch {
        return '';
    }
}

function isSameOriginUrl(url) {
    if (typeof window === 'undefined' || !window.location) return false;
    try {
        return new URL(url, window.location.href).origin === window.location.origin;
    } catch {
        return false;
    }
}

function makeAbortError() {
    return new ClipDownloadError('CLIP_ABORTED', 'CLIP_ABORTED');
}

function buildRangeHeader(byteRange) {
    if (!byteRange || !Number.isFinite(byteRange.length) || byteRange.length <= 0) return null;
    const start = Math.max(0, Math.floor(byteRange.offset || 0));
    const end = start + Math.floor(byteRange.length) - 1;
    return `bytes=${start}-${end}`;
}

function sliceIfFull200(bytes, status, byteRange) {
    if (
        byteRange &&
        status === 200 &&
        Number.isFinite(byteRange.length) &&
        byteRange.length > 0 &&
        bytes.length > byteRange.length
    ) {
        const start = Math.max(0, Math.floor(byteRange.offset || 0));
        const end = Math.min(bytes.length, start + Math.floor(byteRange.length));
        if (end > start) return bytes.subarray(start, end);
    }
    return bytes;
}

function decodeUtf8Bytes(bytes, fallbackText = '') {
    if (bytes instanceof Uint8Array && bytes.length > 0) {
        try {
            return new TextDecoder('utf-8').decode(bytes);
        } catch (_) {}
    }
    return typeof fallbackText === 'string' ? fallbackText : '';
}

function responseBufferToBytes(rawBuf, fallbackText = '') {
    if (rawBuf instanceof ArrayBuffer) {
        return new Uint8Array(rawBuf.slice(0));
    }
    if (rawBuf && ArrayBuffer.isView(rawBuf)) {
        return toFreshRealmBytes(rawBuf);
    }
    if (rawBuf && rawBuf.buffer instanceof ArrayBuffer) {
        return toFreshRealmBytes(rawBuf);
    }
    if (typeof rawBuf === 'string' && rawBuf.length > 0) {
        const out = new Uint8Array(rawBuf.length);
        for (let i = 0; i < rawBuf.length; i++) out[i] = rawBuf.charCodeAt(i) & 0xff;
        return out;
    }
    if (typeof fallbackText === 'string' && fallbackText.length > 0) {
        return new TextEncoder().encode(fallbackText);
    }
    return new Uint8Array(0);
}

function isValidDecryptedMedia(bytes) {
    if (!(bytes instanceof Uint8Array) || bytes.length === 0) return false;
    if (findTsSyncOffset(bytes) >= 0) return true;
    if (isFmp4Data(bytes)) return true;
    return extractAdtsFrames(bytes, 0).frames.length > 0;
}

function nativeFetchOnce(url, credentials, { rangeHeader = null, signal = null, timeout = 25000 } = {}) {
    if (typeof fetch !== 'function') {
        return Promise.reject(new ClipDownloadError('CLIP_NETWORK', 'NO_FETCH'));
    }
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => controller.abort(), timeout);
    const headers = {};
    if (rangeHeader) headers.Range = rangeHeader;

    return fetch(url, { method: 'GET', headers, credentials, signal: controller.signal })
        .then(async (res) => {
            if (!res.ok) {
                throw new ClipDownloadError('CLIP_NETWORK', `HTTP_${res.status}`);
            }
            const buf = await res.arrayBuffer();
            const bytes = new Uint8Array(buf);
            if (bytes.length === 0) {
                throw new ClipDownloadError('CLIP_NETWORK', 'EMPTY_BODY');
            }
            return { bytes, status: res.status, finalUrl: res.url || url };
        })
        .catch((err) => {
            if (signal?.aborted) throw makeAbortError();
            if (err instanceof ClipDownloadError) throw err;
            throw new ClipDownloadError('CLIP_NETWORK', err?.message || 'NETWORK_ERROR');
        })
        .finally(() => {
            clearTimeout(timer);
            if (signal) signal.removeEventListener('abort', onAbort);
        });
}

function gmFetchArrayBuffer(gmXhr, url, { headers = {}, signal = null, timeout = 25000 } = {}) {
    return new Promise((resolve, reject) => {
        if (signal?.aborted) {
            reject(makeAbortError());
            return;
        }
        let settled = false;
        let req = null;

        const cleanup = () => {
            if (signal) signal.removeEventListener('abort', onAbort);
        };
        const onAbort = () => {
            if (settled) return;
            settled = true;
            cleanup();
            try { req?.abort?.(); } catch (_) {}
            reject(makeAbortError());
        };
        if (signal) signal.addEventListener('abort', onAbort, { once: true });

        try {
            req = gmXhr({
                method: 'GET',
                url,
                headers,
                timeout,
                // 统一使用 arraybuffer，规避 Tampermonkey / Safari Stay 在 text 模式下 Brotli/gzip 返回 0B 空串
                responseType: 'arraybuffer',
                onload: (res) => {
                    if (settled) return;
                    settled = true;
                    cleanup();
                    if (res.status < 200 || res.status >= 400) {
                        reject(new ClipDownloadError('CLIP_NETWORK', `HTTP_${res.status}`));
                        return;
                    }
                    const bytes = responseBufferToBytes(res.response, res.responseText || '');
                    if (bytes.length === 0 && !res.responseText) {
                        reject(new ClipDownloadError('CLIP_NETWORK', 'EMPTY_GM_BODY'));
                        return;
                    }
                    resolve({
                        bytes,
                        textFallback: typeof res.responseText === 'string' ? res.responseText : '',
                        status: res.status,
                        finalUrl: res.finalUrl || url
                    });
                },
                onerror: (err) => {
                    if (settled) return;
                    settled = true;
                    cleanup();
                    reject(new ClipDownloadError('CLIP_NETWORK', err?.statusText || 'NETWORK_ERROR'));
                },
                ontimeout: () => {
                    if (settled) return;
                    settled = true;
                    cleanup();
                    reject(new ClipDownloadError('CLIP_NETWORK', 'NETWORK_TIMEOUT'));
                }
            });
        } catch (err) {
            if (settled) return;
            settled = true;
            cleanup();
            reject(new ClipDownloadError('CLIP_NETWORK', err?.message || 'GM_ERROR'));
        }
    });
}

function buildSequenceIv(mediaSequence) {
    const iv = new Uint8Array(16);
    let seq = Math.max(0, Math.floor(mediaSequence || 0));
    for (let i = 15; i >= 0 && seq > 0; i--) {
        iv[i] = seq & 0xff;
        seq = Math.floor(seq / 256);
    }
    return iv;
}

export class HlsClipDownloader {
    constructor({
        fetchText = null,
        fetchBinary = null,
        concurrency = DEFAULT_CONCURRENCY,
        maxBytes = DEFAULT_MAX_BYTES,
        maxRetries = DEFAULT_MAX_RETRIES
    } = {}) {
        this._customFetchText = fetchText;
        this._customFetchBinary = fetchBinary;
        this.concurrency = Math.max(1, concurrency);
        this.maxBytes = maxBytes;
        this.maxRetries = Math.max(0, maxRetries);
        this._nativePreferredHosts = new Set();
    }

    _buildGmHeaders(referer, byteRange = null) {
        const headers = {};
        if (referer) {
            const origin = safeOrigin(referer);
            headers.Referer = referer;
            if (origin) headers.Origin = origin;
        }
        const rangeVal = buildRangeHeader(byteRange);
        if (rangeVal) headers.Range = rangeVal;
        return headers;
    }

    async _tryNativeRescue(url, { byteRange = null, signal = null, timeout = 25000 } = {}) {
        const rangeHeader = buildRangeHeader(byteRange);
        let lastErr = null;
        for (const creds of ['include', 'omit']) {
            if (signal?.aborted) throw makeAbortError();
            try {
                const res = await nativeFetchOnce(url, creds, { rangeHeader, signal, timeout });
                return res;
            } catch (err) {
                if (signal?.aborted || err?.code === 'CLIP_ABORTED') throw makeAbortError();
                lastErr = err;
            }
        }
        throw lastErr || new ClipDownloadError('CLIP_NETWORK', 'NATIVE_FETCH_FAILED');
    }

    async _requestRaw(url, { referer = '', byteRange = null, signal = null, timeout = 25000 } = {}) {
        if (signal?.aborted) throw makeAbortError();

        const host = safeHostname(url);
        const sameOrigin = isSameOriginUrl(url);
        const gmXhr = getGmXhr();

        const preferNative = (sameOrigin || (host && this._nativePreferredHosts.has(host)) || !gmXhr) && typeof fetch === 'function';
        if (preferNative) {
            try {
                return await this._tryNativeRescue(url, { byteRange, signal, timeout });
            } catch (nativeErr) {
                if (signal?.aborted || nativeErr?.code === 'CLIP_ABORTED') throw makeAbortError();
                if (!gmXhr) throw nativeErr;
            }
        }

        const headers = this._buildGmHeaders(referer, byteRange);
        try {
            return await gmFetchArrayBuffer(gmXhr, url, { headers, signal, timeout });
        } catch (gmErr) {
            if (signal?.aborted || gmErr?.code === 'CLIP_ABORTED') throw makeAbortError();
            if (typeof fetch === 'function') {
                const rescued = await this._tryNativeRescue(url, { byteRange, signal, timeout });
                if (host) this._nativePreferredHosts.add(host);
                return rescued;
            }
            throw gmErr;
        }
    }

    async _fetchTextWithMeta(url, { referer = '', signal = null } = {}) {
        if (this._customFetchText) {
            const headers = this._buildGmHeaders(referer);
            const raw = await this._customFetchText(url, { headers, signal });
            if (raw && typeof raw === 'object' && typeof raw.text === 'string') {
                return { text: raw.text, finalUrl: raw.finalUrl || url };
            }
            return { text: typeof raw === 'string' ? raw : String(raw || ''), finalUrl: url };
        }
        const res = await this._requestRaw(url, { referer, signal });
        return {
            text: decodeUtf8Bytes(res.bytes, res.textFallback || ''),
            finalUrl: res.finalUrl || url
        };
    }

    async _fetchBinaryWithMeta(url, { referer = '', byteRange = null, signal = null } = {}) {
        if (this._customFetchBinary) {
            const headers = this._buildGmHeaders(referer, byteRange);
            const raw = await this._customFetchBinary(url, { headers, signal });
            if (raw && typeof raw === 'object' && raw.bytes !== undefined) {
                return { bytes: toFreshRealmBytes(raw.bytes), finalUrl: raw.finalUrl || url };
            }
            return { bytes: toFreshRealmBytes(raw), finalUrl: url };
        }
        const res = await this._requestRaw(url, { referer, byteRange, signal });
        return {
            bytes: sliceIfFull200(res.bytes, res.status, byteRange),
            finalUrl: res.finalUrl || url
        };
    }

    async _withRetry(fn, signal) {
        let lastErr = null;
        for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
            if (signal?.aborted) throw makeAbortError();
            try {
                return await fn();
            } catch (err) {
                if (signal?.aborted || err?.code === 'CLIP_ABORTED' || err?.code === 'CLIP_TOO_LARGE') {
                    throw err;
                }
                lastErr = err;
            }
        }
        throw lastErr instanceof ClipDownloadError
            ? lastErr
            : new ClipDownloadError('CLIP_NETWORK', lastErr?.message || 'NETWORK_ERROR');
    }

    async _resolveCandidateMedia({ candidateUrl, masterUrl, mode, preferredHeight, referer, signal }) {
        let activeUrl = candidateUrl;

        // 音频模式且具备独立 Master URL 时，优先探查独立轻量音轨清单
        if (mode === 'audio' && masterUrl && masterUrl !== candidateUrl && /^https?:\/\//i.test(masterUrl)) {
            try {
                const masterRes = await this._withRetry(
                    () => this._fetchTextWithMeta(masterUrl, { referer, signal }),
                    signal
                );
                if (masterRes.text.toUpperCase().includes('#EXTM3U')) {
                    const parsedMaster = parseMasterPlaylist(masterRes.text, masterRes.finalUrl);
                    if (parsedMaster.isMaster) {
                        const best = selectBestVariant(parsedMaster, { preferredHeight });
                        if (best?.audioPlaylistUrl) {
                            activeUrl = best.audioPlaylistUrl;
                        }
                    }
                }
            } catch (_) {
                // 独立音轨探查失败时静默回落原始 candidateUrl
            }
        }

        let plRes = await this._withRetry(
            () => this._fetchTextWithMeta(activeUrl, { referer, signal }),
            signal
        );

        if (!plRes.text || !plRes.text.toUpperCase().includes('#EXTM3U')) {
            throw new ClipDownloadError('CLIP_NETWORK', 'INVALID_PLAYLIST_BODY');
        }

        const maybeMaster = parseMasterPlaylist(plRes.text, plRes.finalUrl);
        if (maybeMaster.isMaster) {
            const best = selectBestVariant(maybeMaster, { preferredHeight });
            if (!best?.url) {
                throw new ClipDownloadError('CLIP_EMPTY', 'NO_VARIANT');
            }
            activeUrl = (mode === 'audio' && best.audioPlaylistUrl) ? best.audioPlaylistUrl : best.url;
            plRes = await this._withRetry(
                () => this._fetchTextWithMeta(activeUrl, { referer, signal }),
                signal
            );
            if (!plRes.text || !plRes.text.toUpperCase().includes('#EXTM3U')) {
                throw new ClipDownloadError('CLIP_NETWORK', 'INVALID_VARIANT_BODY');
            }
        }

        const media = parseMediaPlaylist(plRes.text, plRes.finalUrl);
        if (media.unsupportedEncryption) {
            throw new ClipDownloadError('CLIP_ENCRYPTED', 'UNSUPPORTED_DRM');
        }
        if (!media.isMedia || media.segments.length === 0) {
            throw new ClipDownloadError('CLIP_EMPTY', 'EMPTY_PLAYLIST');
        }
        return { media, playlistUrl: plRes.finalUrl };
    }

    async _resolvePlayableMedia({ source, candidates, masterUrl, liveMedia, liveAudioMedia, mode, sTime, eTime, preferredHeight, referer, signal }) {
        // 1. 快路径：优先直接消费 hls.js 内存分片表（即使清单为 blob: 或 JS 解密流）
        const preferredLive = (mode === 'audio' && liveAudioMedia) ? liveAudioMedia : liveMedia;
        if (preferredLive && !preferredLive.unsupportedEncryption && Array.isArray(preferredLive.segments) && preferredLive.segments.length > 0) {
            const liveRange = selectSegmentsForRange(preferredLive.segments, sTime, eTime);
            if (liveRange.selected.length > 0) {
                return { media: preferredLive, range: liveRange };
            }
        }

        // 2. 构建去重候选队列并依次尝试，自动跳过 JSON/HTML/0B 与短预览清单
        const queue = [];
        const addUrl = (u) => {
            if (typeof u === 'string' && /^https?:\/\//i.test(u) && !queue.includes(u)) {
                queue.push(u);
            }
        };
        addUrl(source);
        if (Array.isArray(candidates)) {
            for (const c of candidates) addUrl(c);
        }

        let sawEncrypted = false;
        let sawEmptyPlaylist = false;
        let sawNetworkErr = false;

        for (const candidateUrl of queue) {
            if (signal?.aborted) throw makeAbortError();
            try {
                const { media } = await this._resolveCandidateMedia({
                    candidateUrl,
                    masterUrl,
                    mode,
                    preferredHeight,
                    referer,
                    signal
                });
                const range = selectSegmentsForRange(media.segments, sTime, eTime);
                if (range.selected.length === 0) {
                    sawEmptyPlaylist = true;
                    continue;
                }
                return { media, range };
            } catch (err) {
                if (signal?.aborted || err?.code === 'CLIP_ABORTED') throw makeAbortError();
                if (err?.code === 'CLIP_ENCRYPTED') sawEncrypted = true;
                else if (err?.code === 'CLIP_EMPTY') sawEmptyPlaylist = true;
                else sawNetworkErr = true;
            }
        }

        if (liveMedia?.unsupportedEncryption) sawEncrypted = true;

        // 错误码精准优先级：加密 > 有效短清单为空 > 网络/空响应 > 非 HLS
        if (sawEncrypted) throw new ClipDownloadError('CLIP_ENCRYPTED', 'UNSUPPORTED_DRM');
        if (sawEmptyPlaylist) throw new ClipDownloadError('CLIP_EMPTY', 'NO_MATCHING_SEGMENTS');
        if (sawNetworkErr) throw new ClipDownloadError('CLIP_NETWORK', 'ALL_CANDIDATES_FAILED');
        throw new ClipDownloadError('CLIP_NON_HLS', 'NO_HLS_SOURCE');
    }

    async _resolveKeyBytes(keyObj, keyCache, referer, signal) {
        if (keyObj?.keyBytes && keyObj.keyBytes.byteLength === 16) {
            return toFreshRealmBytes(keyObj.keyBytes);
        }
        const keyUrl = keyObj?.url || '';
        if (!keyUrl) {
            throw new ClipDownloadError('CLIP_ENCRYPTED', 'MISSING_KEY_URI');
        }
        if (keyCache.has(keyUrl)) return keyCache.get(keyUrl);

        if (/^data:/i.test(keyUrl)) {
            const inlineBytes = decodeDataUriBytes(keyUrl);
            if (!inlineBytes || inlineBytes.byteLength !== 16) {
                throw new ClipDownloadError('CLIP_ENCRYPTED', 'INVALID_DATA_URI_KEY');
            }
            keyCache.set(keyUrl, inlineBytes);
            return inlineBytes;
        }

        const keyRes = await this._withRetry(
            () => this._fetchBinaryWithMeta(keyUrl, { referer, signal }),
            signal
        );
        const rawKey = toFreshRealmBytes(keyRes.bytes);
        if (rawKey.byteLength !== 16) {
            throw new ClipDownloadError('CLIP_ENCRYPTED', 'INVALID_AES_KEY');
        }
        keyCache.set(keyUrl, rawKey);
        return rawKey;
    }

    async _decryptIfNeeded(bytes, seg, keyCache, referer, signal) {
        if (!seg?.key || seg.key.method !== 'AES-128') return bytes;
        const keyBytes = await this._resolveKeyBytes(seg.key, keyCache, referer, signal);
        const iv = seg.key.iv ? toFreshRealmBytes(seg.key.iv) : buildSequenceIv(seg.mediaSequence);
        try {
            return await decryptAes128Segment(bytes, keyBytes, iv, {
                validateMedia: isValidDecryptedMedia
            });
        } catch {
            throw new ClipDownloadError('CLIP_ENCRYPTED', 'AES_DECRYPT_FAILED');
        }
    }

    /**
     * 执行完整片段下载与无损封装
     * @returns {Promise<{ blob: Blob, data: Uint8Array, filename: string, mimeType: string, sizeBytes: number, durationSec: number, format: string }>}
     */
    async download({
        source,
        masterUrl = null,
        candidates = [],
        liveMedia = null,
        liveAudioMedia = null,
        startTime,
        endTime,
        mode = 'video',
        avcode = '',
        preferredHeight = 0,
        referer = '',
        signal = null,
        onProgress = null
    }) {
        const sTime = Number(startTime);
        const eTime = Number(endTime);
        if (!Number.isFinite(sTime) || !Number.isFinite(eTime) || eTime <= sTime) {
            throw new ClipDownloadError('CLIP_INVALID_RANGE', 'INVALID_RANGE');
        }
        if ((!source || typeof source !== 'string') && !liveMedia && (!Array.isArray(candidates) || candidates.length === 0)) {
            throw new ClipDownloadError('CLIP_NON_HLS', 'NO_HLS_SOURCE');
        }

        const emit = (payload) => {
            if (typeof onProgress === 'function') {
                try { onProgress(payload); } catch (_) {}
            }
        };

        this._nativePreferredHosts = new Set();
        const refHeader = referer || (typeof window !== 'undefined' ? window.location.href : '');
        emit({ stage: 'resolving', percent: 5, done: 0, total: 0, bytesLoaded: 0 });

        const { range } = await this._resolvePlayableMedia({
            source,
            candidates,
            masterUrl,
            liveMedia,
            liveAudioMedia,
            mode,
            sTime,
            eTime,
            preferredHeight,
            referer: refHeader,
            signal
        });

        const totalSegs = range.selected.length;
        const segmentBuffers = new Array(totalSegs);
        const keyCache = new Map();
        const mapCache = new Map();
        let bytesLoaded = 0;
        let doneCount = 0;

        emit({ stage: 'fetching', percent: 10, done: 0, total: totalSegs, bytesLoaded: 0 });

        const trackBytes = (chunkLen) => {
            bytesLoaded += chunkLen;
            if (bytesLoaded > this.maxBytes) {
                throw new ClipDownloadError('CLIP_TOO_LARGE', 'MAX_BYTES_EXCEEDED');
            }
        };

        // 如有 #EXT-X-MAP，提前拉取初始化分段
        let initMapBytes = null;
        const firstMap = range.selected.find((s) => s.map?.url)?.map || null;
        if (firstMap?.url) {
            const mapKey = `${firstMap.url}|${firstMap.byteRange ? `${firstMap.byteRange.offset}-${firstMap.byteRange.length}` : 'full'}`;
            const mapRes = await this._withRetry(
                () => this._fetchBinaryWithMeta(firstMap.url, { referer: refHeader, byteRange: firstMap.byteRange, signal }),
                signal
            );
            initMapBytes = mapRes.bytes;
            trackBytes(initMapBytes.length);
            mapCache.set(mapKey, initMapBytes);
        }

        // 有界并发下载与即时 AES-128 解密
        let cursor = 0;
        let fatalErr = null;
        const worker = async () => {
            while (!fatalErr) {
                if (signal?.aborted) {
                    fatalErr = makeAbortError();
                    break;
                }
                const idx = cursor++;
                if (idx >= totalSegs) break;
                const seg = range.selected[idx];
                try {
                    const segRes = await this._withRetry(
                        () => this._fetchBinaryWithMeta(seg.url, { referer: refHeader, byteRange: seg.byteRange, signal }),
                        signal
                    );
                    trackBytes(segRes.bytes.length);
                    await yieldToMain();
                    const decrypted = await this._decryptIfNeeded(segRes.bytes, seg, keyCache, refHeader, signal);
                    segmentBuffers[idx] = decrypted;
                    doneCount++;
                    const pct = 10 + Math.round((doneCount / totalSegs) * 72);
                    emit({ stage: 'fetching', percent: pct, done: doneCount, total: totalSegs, bytesLoaded });
                } catch (err) {
                    fatalErr = err instanceof ClipDownloadError
                        ? err
                        : new ClipDownloadError('CLIP_NETWORK', err?.message || 'SEGMENT_FAILED');
                    break;
                }
            }
        };

        const workers = [];
        const poolSize = Math.min(this.concurrency, totalSegs);
        for (let w = 0; w < poolSize; w++) workers.push(worker());
        await Promise.all(workers);

        if (fatalErr) throw fatalErr;
        if (signal?.aborted) throw makeAbortError();

        emit({ stage: mode === 'audio' ? 'muxingAudio' : 'muxingVideo', percent: 82, done: totalSegs, total: totalSegs, bytesLoaded });
        await yieldToMain();

        const firstSeg = segmentBuffers[0];
        const firstSegUrl = range.selected[0]?.url || '';
        const isFmp4 = Boolean(initMapBytes) || isFmp4Data(firstSeg);
        let outputBytes = null;
        let durationSec = range.estimatedDuration;

        if (isFmp4) {
            if (mode === 'audio') {
                if (!initMapBytes) {
                    throw new ClipDownloadError('CLIP_CODEC', 'FMP4_MISSING_INIT');
                }
                try {
                    const res = extractAudioFromFmp4(initMapBytes, segmentBuffers, {
                        segmentRangeStartTime: range.rangeStartTime,
                        startTime: range.clipStart,
                        endTime: range.clipEnd
                    });
                    outputBytes = res.data;
                    durationSec = res.durationSec || durationSec;
                } catch (err) {
                    throw new ClipDownloadError('CLIP_CODEC', err?.message || 'FMP4_AUDIO_FAILED');
                }
            } else {
                outputBytes = packageFmp4Video(initMapBytes, segmentBuffers);
            }
        } else {
            const hasTsSync = findTsSyncOffset(firstSeg) >= 0;
            const looksPureAdts = !hasTsSync && (
                /\.aac(?:$|[?#])/i.test(firstSegUrl) ||
                extractAdtsFrames(firstSeg, 0).frames.length > 0
            );

            if (looksPureAdts) {
                if (mode !== 'audio') {
                    throw new ClipDownloadError('CLIP_CODEC', 'AUDIO_ONLY_STREAM');
                }
                let audioConfig = null;
                let cursorPts90k = 0;
                const allAudio = [];
                for (let i = 0; i < segmentBuffers.length; i++) {
                    if (signal?.aborted) throw makeAbortError();
                    if (i > 0) await yieldToMain();
                    const res = extractAdtsFrames(segmentBuffers[i], cursorPts90k);
                    if (res.audioConfig && !audioConfig) audioConfig = res.audioConfig;
                    for (const f of res.frames) allAudio.push(f);
                    if (res.frames.length > 0) {
                        const sr = audioConfig?.sampleRate || 48000;
                        cursorPts90k = res.frames[res.frames.length - 1].pts + Math.round((1024 * 90000) / sr);
                    }
                    const muxPct = 82 + Math.round(((i + 1) / segmentBuffers.length) * 14);
                    emit({ stage: 'muxingAudio', percent: muxPct, done: totalSegs, total: totalSegs, bytesLoaded });
                }
                if (allAudio.length === 0) {
                    throw new ClipDownloadError('CLIP_EMPTY', 'NO_AUDIO_SAMPLES');
                }
                await yieldToMain();
                const trimmed = trimTracksToRange({
                    audioSamples: allAudio,
                    segmentRangeStartTime: range.rangeStartTime,
                    startTime: range.clipStart,
                    endTime: range.clipEnd,
                    mode: 'audio'
                });
                outputBytes = muxMp4({
                    audioSamples: trimmed.audioSamples,
                    audioConfig,
                    mode: 'audio'
                });
                durationSec = trimmed.durationSec || durationSec;
            } else {
                const state = createDemuxState();
                const allVideo = [];
                const allAudio = [];
                for (let i = 0; i < segmentBuffers.length; i++) {
                    if (signal?.aborted) throw makeAbortError();
                    if (i > 0) await yieldToMain();
                    if (range.selected[i]?.discontinuity && i > 0) {
                        state.nextDiscontinuity = true;
                    }
                    const demuxed = demuxMpegTsSegment(segmentBuffers[i], state);
                    if (demuxed.unsupportedVideoCodec && mode === 'video') {
                        throw new ClipDownloadError('CLIP_CODEC', demuxed.unsupportedVideoCodec);
                    }
                    for (const v of demuxed.videoSamples) allVideo.push(v);
                    for (const a of demuxed.audioSamples) allAudio.push(a);
                    const muxPct = 82 + Math.round(((i + 1) / segmentBuffers.length) * 14);
                    emit({ stage: mode === 'audio' ? 'muxingAudio' : 'muxingVideo', percent: muxPct, done: totalSegs, total: totalSegs, bytesLoaded });
                }

                if (mode === 'audio' && allAudio.length === 0) {
                    throw new ClipDownloadError('CLIP_CODEC', 'NO_AUDIO_TRACK');
                }
                if (mode === 'video' && (allVideo.length === 0 || !state.sps || !state.pps)) {
                    throw new ClipDownloadError('CLIP_CODEC', 'NO_H264_VIDEO_TRACK');
                }

                await yieldToMain();
                const trimmed = trimTracksToRange({
                    videoSamples: allVideo,
                    audioSamples: allAudio,
                    segmentRangeStartTime: range.rangeStartTime,
                    startTime: range.clipStart,
                    endTime: range.clipEnd,
                    mode
                });

                outputBytes = muxMp4({
                    videoSamples: trimmed.videoSamples,
                    audioSamples: trimmed.audioSamples,
                    sps: state.sps,
                    pps: state.pps,
                    videoWidth: state.videoWidth,
                    videoHeight: state.videoHeight,
                    audioConfig: state.audioConfig,
                    mode,
                    videoEditMediaTime: trimmed.videoEditMediaTime
                });
                durationSec = trimmed.durationSec || durationSec;
            }
        }

        const format = mode === 'audio' ? 'M4A' : 'MP4';
        const mimeType = mode === 'audio' ? 'audio/mp4' : 'video/mp4';
        const filename = buildClipFilename({ avcode, startTime: range.clipStart, endTime: range.clipEnd, mode });
        const blob = new Blob([outputBytes], { type: mimeType });

        emit({ stage: 'ready', percent: 100, done: totalSegs, total: totalSegs, bytesLoaded });

        return {
            blob,
            data: outputBytes,
            filename,
            mimeType,
            sizeBytes: outputBytes.byteLength,
            durationSec,
            format
        };
    }
}
