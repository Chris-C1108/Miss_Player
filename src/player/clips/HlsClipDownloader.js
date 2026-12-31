/**
 * 纯油猴前端 HLS 区间片段下载协调器 (HlsClipDownloader)
 * 职责：
 * 1. 拉取并解析 Master / Media Playlist，按区间最小化抓取覆盖分片（零服务端依赖）
 * 2. 支持并发分片抓取 (默认 4)、重试 (默认 2)、实时 AbortSignal 中断、180MB 移动端内存保护上限
 * 3. 支持 AES-128 CBC 解密 (Key 缓存 + mediaSequence 默认 IV)、伪装图片头 TS 跳过、纯 ADTS .aac 与 fMP4 .m4s
 * 4. 导出标准 Fast-Start .mp4 / .m4a Blob 与跨端保存/分享原语 (iOS 优先 navigator.share)
 */

import {
    parseMasterPlaylist,
    selectBestVariant,
    parseMediaPlaylist,
    selectSegmentsForRange
} from './HlsPlaylistParser.js';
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

function createDefaultFetch(responseType) {
    return (url, { headers = {}, signal = null, timeout = 25000 } = {}) => {
        if (signal?.aborted) {
            return Promise.reject(makeAbortError());
        }

        const useNativeFetch = isSameOriginUrl(url) && typeof fetch === 'function';
        if (useNativeFetch) {
            const controller = new AbortController();
            const onAbort = () => controller.abort();
            if (signal) signal.addEventListener('abort', onAbort, { once: true });
            const timer = setTimeout(() => controller.abort(), timeout);

            return fetch(url, { headers, signal: controller.signal, credentials: 'include' })
                .then(async (res) => {
                    if (!res.ok) {
                        throw new ClipDownloadError('CLIP_NETWORK', `HTTP_${res.status}`);
                    }
                    if (responseType === 'arraybuffer') {
                        return new Uint8Array(await res.arrayBuffer());
                    }
                    return await res.text();
                })
                .catch((err) => {
                    if (signal?.aborted) throw makeAbortError();
                    if (err instanceof ClipDownloadError) throw err;
                    if (typeof GM_xmlhttpRequest === 'function') {
                        return gmRequest(url, responseType, { headers, signal, timeout });
                    }
                    throw new ClipDownloadError('CLIP_NETWORK', err?.message || 'NETWORK_ERROR');
                })
                .finally(() => {
                    clearTimeout(timer);
                    if (signal) signal.removeEventListener('abort', onAbort);
                });
        }

        if (typeof GM_xmlhttpRequest === 'function') {
            return gmRequest(url, responseType, { headers, signal, timeout });
        }

        if (typeof fetch === 'function') {
            return fetch(url, { headers, signal })
                .then(async (res) => {
                    if (!res.ok) throw new ClipDownloadError('CLIP_NETWORK', `HTTP_${res.status}`);
                    return responseType === 'arraybuffer'
                        ? new Uint8Array(await res.arrayBuffer())
                        : await res.text();
                });
        }

        return Promise.reject(new ClipDownloadError('CLIP_NETWORK', 'NO_TRANSPORT'));
    };
}

function gmRequest(url, responseType, { headers = {}, signal = null, timeout = 25000 } = {}) {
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

        req = GM_xmlhttpRequest({
            method: 'GET',
            url,
            headers,
            timeout,
            responseType: responseType === 'arraybuffer' ? 'arraybuffer' : 'text',
            onload: (res) => {
                if (settled) return;
                settled = true;
                cleanup();
                if (res.status < 200 || res.status >= 400) {
                    reject(new ClipDownloadError('CLIP_NETWORK', `HTTP_${res.status}`));
                    return;
                }
                if (responseType === 'arraybuffer') {
                    const buf = res.response;
                    if (buf instanceof ArrayBuffer) {
                        resolve(new Uint8Array(buf));
                    } else if (buf instanceof Uint8Array) {
                        resolve(buf);
                    } else {
                        reject(new ClipDownloadError('CLIP_NETWORK', 'INVALID_BINARY_RESPONSE'));
                    }
                } else {
                    resolve(typeof res.responseText === 'string' ? res.responseText : String(res.response || ''));
                }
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
        this._fetchText = fetchText || createDefaultFetch('text');
        this._fetchBinary = fetchBinary || createDefaultFetch('arraybuffer');
        this.concurrency = Math.max(1, concurrency);
        this.maxBytes = maxBytes;
        this.maxRetries = Math.max(0, maxRetries);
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

    _buildHeaders(referer, byteRange = null) {
        const headers = {};
        if (referer) headers.Referer = referer;
        const rangeVal = buildRangeHeader(byteRange);
        if (rangeVal) headers.Range = rangeVal;
        return headers;
    }

    async _resolvePlayableMediaPlaylist({ sourceUrl, masterUrl, mode, preferredHeight, referer, signal }) {
        const headers = this._buildHeaders(referer);
        let activeUrl = sourceUrl;

        // 音频模式且具备 Master URL 时，先查看是否存在独立轻量音轨清单
        if (mode === 'audio' && masterUrl && masterUrl !== sourceUrl) {
            try {
                const masterText = await this._withRetry(
                    () => this._fetchText(masterUrl, { headers, signal }),
                    signal
                );
                const parsedMaster = parseMasterPlaylist(masterText, masterUrl);
                if (parsedMaster.isMaster) {
                    const best = selectBestVariant(parsedMaster, { preferredHeight });
                    if (best?.audioPlaylistUrl) {
                        activeUrl = best.audioPlaylistUrl;
                    }
                }
            } catch (_) {
                // 主清单探查失败时静默回落原始 sourceUrl
            }
        }

        let playlistText = await this._withRetry(
            () => this._fetchText(activeUrl, { headers, signal }),
            signal
        );

        const maybeMaster = parseMasterPlaylist(playlistText, activeUrl);
        if (maybeMaster.isMaster) {
            const best = selectBestVariant(maybeMaster, { preferredHeight });
            if (!best?.url) {
                throw new ClipDownloadError('CLIP_EMPTY', 'NO_VARIANT');
            }
            activeUrl = (mode === 'audio' && best.audioPlaylistUrl) ? best.audioPlaylistUrl : best.url;
            playlistText = await this._withRetry(
                () => this._fetchText(activeUrl, { headers, signal }),
                signal
            );
        }

        const media = parseMediaPlaylist(playlistText, activeUrl);
        if (media.unsupportedEncryption) {
            throw new ClipDownloadError('CLIP_ENCRYPTED', 'UNSUPPORTED_DRM');
        }
        if (!media.isMedia || media.segments.length === 0) {
            throw new ClipDownloadError('CLIP_EMPTY', 'EMPTY_PLAYLIST');
        }
        return { media, playlistUrl: activeUrl };
    }

    async _getCryptoKey(keyUrl, keyCache, referer, signal) {
        if (keyCache.has(keyUrl)) return keyCache.get(keyUrl);
        const rawKey = await this._withRetry(
            () => this._fetchBinary(keyUrl, { headers: this._buildHeaders(referer), signal }),
            signal
        );
        if (!rawKey || rawKey.byteLength !== 16) {
            throw new ClipDownloadError('CLIP_ENCRYPTED', 'INVALID_AES_KEY');
        }
        const subtle = globalThis.crypto?.subtle;
        if (!subtle) {
            throw new ClipDownloadError('CLIP_ENCRYPTED', 'NO_SUBTLE_CRYPTO');
        }
        const cryptoKey = await subtle.importKey('raw', rawKey, { name: 'AES-CBC' }, false, ['decrypt']);
        keyCache.set(keyUrl, cryptoKey);
        return cryptoKey;
    }

    async _decryptIfNeeded(bytes, seg, keyCache, referer, signal) {
        if (!seg?.key || seg.key.method !== 'AES-128' || !seg.key.url) return bytes;
        const cryptoKey = await this._getCryptoKey(seg.key.url, keyCache, referer, signal);
        const iv = seg.key.iv || buildSequenceIv(seg.mediaSequence);
        try {
            const plain = await globalThis.crypto.subtle.decrypt(
                { name: 'AES-CBC', iv },
                cryptoKey,
                bytes
            );
            return new Uint8Array(plain);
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
        if (!source || typeof source !== 'string') {
            throw new ClipDownloadError('CLIP_NON_HLS', 'NO_HLS_SOURCE');
        }

        const emit = (payload) => {
            if (typeof onProgress === 'function') {
                try { onProgress(payload); } catch (_) {}
            }
        };

        emit({ stage: 'resolving', percent: 5, done: 0, total: 0, bytesLoaded: 0 });

        const { media } = await this._resolvePlayableMediaPlaylist({
            sourceUrl: source,
            masterUrl,
            mode,
            preferredHeight,
            referer: referer || (typeof window !== 'undefined' ? window.location.href : ''),
            signal
        });

        const range = selectSegmentsForRange(media.segments, sTime, eTime);
        if (range.selected.length === 0) {
            throw new ClipDownloadError('CLIP_EMPTY', 'NO_MATCHING_SEGMENTS');
        }

        const refHeader = referer || (typeof window !== 'undefined' ? window.location.href : '');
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
            initMapBytes = await this._withRetry(
                () => this._fetchBinary(firstMap.url, { headers: this._buildHeaders(refHeader, firstMap.byteRange), signal }),
                signal
            );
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
                    const raw = await this._withRetry(
                        () => this._fetchBinary(seg.url, { headers: this._buildHeaders(refHeader, seg.byteRange), signal }),
                        signal
                    );
                    trackBytes(raw.length);
                    const decrypted = await this._decryptIfNeeded(raw, seg, keyCache, refHeader, signal);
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

        emit({ stage: mode === 'audio' ? 'muxingAudio' : 'muxingVideo', percent: 88, done: totalSegs, total: totalSegs, bytesLoaded });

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
                for (const buf of segmentBuffers) {
                    const res = extractAdtsFrames(buf, cursorPts90k);
                    if (res.audioConfig && !audioConfig) audioConfig = res.audioConfig;
                    for (const f of res.frames) allAudio.push(f);
                    if (res.frames.length > 0) {
                        const sr = audioConfig?.sampleRate || 48000;
                        cursorPts90k = res.frames[res.frames.length - 1].pts + Math.round((1024 * 90000) / sr);
                    }
                }
                if (allAudio.length === 0) {
                    throw new ClipDownloadError('CLIP_EMPTY', 'NO_AUDIO_SAMPLES');
                }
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
                    if (range.selected[i]?.discontinuity && i > 0) {
                        state.nextDiscontinuity = true;
                    }
                    const demuxed = demuxMpegTsSegment(segmentBuffers[i], state);
                    if (demuxed.unsupportedVideoCodec && mode === 'video') {
                        throw new ClipDownloadError('CLIP_CODEC', demuxed.unsupportedVideoCodec);
                    }
                    for (const v of demuxed.videoSamples) allVideo.push(v);
                    for (const a of demuxed.audioSamples) allAudio.push(a);
                }

                if (mode === 'audio' && allAudio.length === 0) {
                    throw new ClipDownloadError('CLIP_CODEC', 'NO_AUDIO_TRACK');
                }
                if (mode === 'video' && (allVideo.length === 0 || !state.sps || !state.pps)) {
                    throw new ClipDownloadError('CLIP_CODEC', 'NO_H264_VIDEO_TRACK');
                }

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
