/**
 * HLS 播放列表解析与源地址探测工具 (HlsPlaylistParser)
 * 职责：
 * 1. 按优先级汇总探测当前页面全部 HLS 候选源（实时 hls.js 内存分片 -> video -> 页面脚本/全局 -> MediaSniffer）
 * 2. 过滤 .json/.webmanifest/图片/JS/CSS 等噪音 URL，并按 .m3u8 与非预览优先级排序
 * 3. 解析 Master Playlist（多分辨率变体、独立音轨 #EXT-X-MEDIA:TYPE=AUDIO）
 * 4. 解析 Media Playlist（大小写不敏感标签、双 #EXT-X-KEY 容错、data: URI、#EXT-X-MAP、#EXT-X-BYTERANGE、#EXT-X-DISCONTINUITY）
 * 5. 按 [startTime, endTime] 精确筛选覆盖区间的最小分片集合
 */

import { mediaSniffer } from '../../network/MediaSniffer.js';
import { toFreshRealmBytes } from './Aes128Cbc.js';

const HLS_URL_PATTERN = /\.m3u8(?:$|[?#])|\/playlist(?:$|[?#/])|\/manifest(?:$|[?#/])/i;
const NON_PLAYLIST_EXT_RE = /\.(?:json|webmanifest|js|mjs|css|html?|vtt|srt|ass|jpe?g|png|gif|webp|svg|ico|woff2?|ttf|mp4|m4v|m4a|m4s|webm|ts|aac|mp3)(?:$|[?#])/i;
const PREVIEW_URL_RE = /(?:preview|trailer|thumb|sample|teaser)/i;

function resolveUrl(ref, baseUrl) {
    const trimmed = String(ref || '').trim();
    if (!trimmed) return '';
    if (/^data:/i.test(trimmed)) return trimmed;
    try {
        return new URL(trimmed, baseUrl || undefined).href;
    } catch {
        return trimmed;
    }
}

export function isHlsLikeUrl(url) {
    if (!url || typeof url !== 'string') return false;
    const trimmed = url.trim();
    if (!trimmed || trimmed.startsWith('blob:') || trimmed.startsWith('data:')) return false;
    if (NON_PLAYLIST_EXT_RE.test(trimmed)) return false;
    return HLS_URL_PATTERN.test(trimmed);
}

function isHttpUrl(url) {
    if (!url || typeof url !== 'string') return false;
    return /^https?:\/\//i.test(url.trim());
}

function isPlayableCandidateUrl(url) {
    return isHttpUrl(url) && !NON_PLAYLIST_EXT_RE.test(url.trim());
}

function scoreHlsCandidate(url, sourceWeight = 0) {
    const lower = String(url || '').toLowerCase();
    let score = sourceWeight;
    if (/\.m3u8(?:$|[?#])/i.test(lower)) score += 100;
    else if (/\/playlist(?:$|[?#/])|\/manifest(?:$|[?#/])/i.test(lower)) score += 40;
    if (PREVIEW_URL_RE.test(lower)) score -= 80;
    return score;
}

/**
 * 解析 HLS 属性列表（安全处理引号内包含逗号的属性值，如 CODECS="avc1.640028,mp4a.40.2"）
 * @param {string} attrStr
 * @returns {Record<string, string>}
 */
export function parseAttributeList(attrStr) {
    const attrs = {};
    const str = String(attrStr || '');
    const re = /([A-Z0-9-]+)=("([^"]*)"|[^,]*)/gi;
    let match;
    while ((match = re.exec(str)) !== null) {
        const key = match[1].toUpperCase();
        const val = match[3] !== undefined ? match[3] : match[2];
        attrs[key] = val;
    }
    return attrs;
}

/**
 * 解析 #EXT-X-BYTERANGE="length[@offset]"
 * @param {string} raw
 * @param {number} prevEndOffset
 * @returns {{ length: number, offset: number } | null}
 */
function parseByteRange(raw, prevEndOffset = 0) {
    const match = String(raw || '').trim().match(/^(\d+)(?:@(\d+))?$/);
    if (!match) return null;
    const length = Number(match[1]);
    const offset = match[2] !== undefined ? Number(match[2]) : prevEndOffset;
    if (!Number.isFinite(length) || length <= 0 || !Number.isFinite(offset) || offset < 0) {
        return null;
    }
    return { length, offset };
}

/**
 * 解析十六进制 IV 字符串为 16 字节 Uint8Array
 * @param {string} hexStr
 * @returns {Uint8Array | null}
 */
function parseHexIv(hexStr) {
    const cleaned = String(hexStr || '').trim().replace(/^0x/i, '');
    if (!cleaned || !/^[0-9a-f]+$/i.test(cleaned)) return null;
    const padded = cleaned.padStart(32, '0').slice(-32);
    const out = new Uint8Array(16);
    for (let i = 0; i < 16; i++) {
        out[i] = parseInt(padded.slice(i * 2, i * 2 + 2), 16);
    }
    return out;
}

function collectHlsInstances(videoEl, win) {
    const candidates = [];
    const safeWin = win || (typeof window !== 'undefined' ? window : null);
    const pageWin = (typeof unsafeWindow !== 'undefined' && unsafeWindow) ? unsafeWindow : null;

    if (pageWin?.hls) candidates.push(pageWin.hls);
    if (safeWin?.hls) candidates.push(safeWin.hls);
    if (pageWin?.player?.hls) candidates.push(pageWin.player.hls);
    if (safeWin?.player?.hls) candidates.push(safeWin.player.hls);
    if (videoEl?.hls) candidates.push(videoEl.hls);

    const roots = [];
    if (videoEl && typeof videoEl.getRootNode === 'function') {
        const rn = videoEl.getRootNode();
        if (rn && typeof rn.querySelectorAll === 'function') roots.push(rn);
    }
    if (typeof document !== 'undefined' && typeof document.querySelectorAll === 'function') {
        if (!roots.includes(document)) roots.push(document);
    }

    for (const root of roots) {
        try {
            root.querySelectorAll('hlsjs-video, video').forEach((el) => {
                if (el?.hls) candidates.push(el.hls);
            });
        } catch (_) {}
    }

    const unique = [];
    for (const inst of candidates) {
        if (inst && !unique.includes(inst)) unique.push(inst);
    }
    return unique;
}

function extractLevelUrl(level) {
    if (!level) return '';
    if (Array.isArray(level.url)) {
        return level.url.find((u) => typeof u === 'string' && isPlayableCandidateUrl(u)) || '';
    }
    return typeof level.url === 'string' ? level.url : '';
}

function extractLiveKeyObject(rawKeyObj, baseUrl) {
    if (!rawKeyObj || typeof rawKeyObj !== 'object') return null;
    const method = String(rawKeyObj.method || '').toUpperCase();
    const rawUri = rawKeyObj.uri || rawKeyObj.url || '';
    if (!method || method === 'NONE') return null;

    let iv = null;
    if (rawKeyObj.iv && rawKeyObj.iv.byteLength === 16) {
        iv = toFreshRealmBytes(rawKeyObj.iv);
    } else if (typeof rawKeyObj.iv === 'string') {
        iv = parseHexIv(rawKeyObj.iv);
    }

    let keyBytes = null;
    const maybeBytes = rawKeyObj.key || rawKeyObj.keyBytes;
    if (maybeBytes && maybeBytes.byteLength === 16) {
        keyBytes = toFreshRealmBytes(maybeBytes);
    }

    if (method === 'AES-128' && (rawUri || keyBytes) && !/^skd:\/\//i.test(rawUri)) {
        return {
            method: 'AES-128',
            url: rawUri ? resolveUrl(rawUri, baseUrl) : '',
            iv,
            keyBytes
        };
    }

    if (method.includes('SAMPLE-AES') || /^skd:\/\//i.test(rawUri) || method !== 'AES-128') {
        return {
            method,
            url: rawUri ? resolveUrl(rawUri, baseUrl) : '',
            iv: null,
            keyBytes: null,
            unsupported: true
        };
    }

    return null;
}

function extractFragKey(frag, baseUrl) {
    const identityKey = frag?.levelkeys?.identity;
    const parsedIdentity = extractLiveKeyObject(identityKey, baseUrl);
    if (parsedIdentity && !parsedIdentity.unsupported) return parsedIdentity;

    const parsedDecrypt = extractLiveKeyObject(frag?.decryptdata, baseUrl);
    if (parsedDecrypt && !parsedDecrypt.unsupported) return parsedDecrypt;

    // 即使存在并行 DRM 项，优先检查 levelkeys 是否还有 AES-128
    if (frag?.levelkeys && typeof frag.levelkeys === 'object') {
        for (const kObj of Object.values(frag.levelkeys)) {
            const candidate = extractLiveKeyObject(kObj, baseUrl);
            if (candidate && !candidate.unsupported) return candidate;
        }
    }

    return parsedDecrypt || parsedIdentity || null;
}

function extractFragByteRange(frag) {
    if (Array.isArray(frag?.byteRange) && frag.byteRange.length >= 2) {
        const start = Number(frag.byteRange[0]);
        const end = Number(frag.byteRange[1]);
        if (Number.isFinite(start) && Number.isFinite(end) && end > start) {
            return { offset: start, length: end - start };
        }
    }
    const start = Number(frag?.byteRangeStartOffset);
    const end = Number(frag?.byteRangeEndOffset);
    if (Number.isFinite(start) && Number.isFinite(end) && start >= 0 && end > start) {
        return { offset: start, length: end - start };
    }
    return null;
}

function extractLiveMediaFromDetails(details, fallbackUrl = '') {
    const frags = details?.fragments;
    if (!Array.isArray(frags) || frags.length === 0) return null;

    const baseUrl = (typeof details.url === 'string' && isHttpUrl(details.url))
        ? details.url
        : (isHttpUrl(fallbackUrl) ? fallbackUrl : '');
    const startSN = Number.isFinite(Number(details.startSN)) ? Number(details.startSN) : 0;

    let currentTime = 0;
    let hasDiscontinuity = false;
    let hasFmp4Map = false;
    let unsupportedEncryption = false;
    let prevCc = null;
    const segments = [];

    for (let i = 0; i < frags.length; i++) {
        const frag = frags[i];
        if (!frag) continue;
        const rawUrl = frag.url || (frag.relurl ? resolveUrl(frag.relurl, baseUrl) : '');
        if (!isHttpUrl(rawUrl)) continue;

        const dur = Number(frag.duration);
        const duration = Number.isFinite(dur) && dur >= 0 ? dur : 0;
        const startVal = Number(frag.start);
        const startTime = Number.isFinite(startVal) && startVal >= 0 ? startVal : currentTime;
        const endTime = startTime + duration;

        const cc = Number.isFinite(Number(frag.cc)) ? Number(frag.cc) : 0;
        const discontinuity = prevCc !== null && cc > prevCc;
        if (discontinuity) hasDiscontinuity = true;
        prevCc = cc;

        let map = null;
        if (frag.initSegment) {
            const mapUrl = frag.initSegment.url || (frag.initSegment.relurl ? resolveUrl(frag.initSegment.relurl, baseUrl) : '');
            if (isHttpUrl(mapUrl)) {
                hasFmp4Map = true;
                map = { url: mapUrl, byteRange: extractFragByteRange(frag.initSegment) };
            }
        }

        const key = extractFragKey(frag, baseUrl || rawUrl);
        if (key?.unsupported) {
            unsupportedEncryption = true;
        }

        segments.push({
            index: segments.length,
            mediaSequence: Number.isFinite(Number(frag.sn)) ? Number(frag.sn) : (startSN + i),
            url: rawUrl,
            duration,
            startTime,
            endTime,
            key,
            map,
            byteRange: extractFragByteRange(frag),
            discontinuity
        });
        currentTime = endTime;
    }

    if (segments.length === 0) return null;

    return {
        isMedia: true,
        isLiveExtracted: true,
        playlistUrl: baseUrl,
        mediaSequence: startSN,
        targetDuration: Number(details.targetduration) || 0,
        segments,
        totalDuration: segments[segments.length - 1].endTime,
        hasDiscontinuity,
        hasFmp4Map,
        unsupportedEncryption,
        endList: details.live === false || details.live === undefined
    };
}

/**
 * 从运行中的 hls.js 实例内存直接提取已解析/已解密的实时分片表与密钥
 * 即使页面通过 JS 解密 .m3u8 后以 blob: URL 注入 hls.js，也可直接提取真实分片
 */
export function extractLiveHlsMedia(hls, preferredHeight = 0) {
    if (!hls) return { liveMedia: null, liveAudioMedia: null };

    let liveMedia = null;
    if (Array.isArray(hls.levels) && hls.levels.length > 0) {
        const order = [];
        const pushIdx = (idx) => {
            if (typeof idx === 'number' && idx >= 0 && idx < hls.levels.length && !order.includes(idx)) {
                order.push(idx);
            }
        };
        pushIdx(hls.currentLevel);
        pushIdx(hls.loadLevel);
        pushIdx(hls.nextLevel);

        const rest = hls.levels.map((lvl, idx) => ({ lvl, idx })).filter((x) => !order.includes(x.idx));
        if (preferredHeight > 0 && rest.some((x) => Number(x.lvl?.height) > 0)) {
            rest.sort((a, b) => Math.abs((a.lvl?.height || 0) - preferredHeight) - Math.abs((b.lvl?.height || 0) - preferredHeight));
        } else {
            rest.sort((a, b) => (b.lvl?.bitrate || 0) - (a.lvl?.bitrate || 0));
        }
        for (const r of rest) pushIdx(r.idx);

        for (const idx of order) {
            const lvl = hls.levels[idx];
            if (!lvl?.details?.fragments?.length) continue;
            const extracted = extractLiveMediaFromDetails(lvl.details, extractLevelUrl(lvl) || hls.url || '');
            if (extracted) {
                liveMedia = extracted;
                break;
            }
        }
    }

    let liveAudioMedia = null;
    if (Array.isArray(hls.audioTracks) && hls.audioTracks.length > 0) {
        const audioOrder = [];
        if (typeof hls.audioTrack === 'number' && hls.audioTrack >= 0 && hls.audioTrack < hls.audioTracks.length) {
            audioOrder.push(hls.audioTrack);
        }
        for (let i = 0; i < hls.audioTracks.length; i++) {
            if (!audioOrder.includes(i)) audioOrder.push(i);
        }
        for (const idx of audioOrder) {
            const track = hls.audioTracks[idx];
            if (!track?.details?.fragments?.length) continue;
            const extracted = extractLiveMediaFromDetails(track.details, track.url || '');
            if (extracted) {
                liveAudioMedia = extracted;
                break;
            }
        }
    }

    return { liveMedia, liveAudioMedia };
}

function collectPageScriptHlsCandidates(win, doc) {
    const found = [];
    const safeWin = win || (typeof window !== 'undefined' ? window : null);
    const pageWin = (typeof unsafeWindow !== 'undefined' && unsafeWindow) ? unsafeWindow : null;

    const pushIfValid = (val) => {
        if (typeof val === 'string' && isHlsLikeUrl(val) && isPlayableCandidateUrl(val) && !found.includes(val)) {
            found.push(val);
        }
    };

    pushIfValid(pageWin?.hlsUrl);
    pushIfValid(safeWin?.hlsUrl);
    pushIfValid(pageWin?.player?.source);
    pushIfValid(safeWin?.player?.source);

    const targetDoc = doc || (typeof document !== 'undefined' ? document : null);
    if (!targetDoc || typeof targetDoc.querySelectorAll !== 'function') return found;

    try {
        const scripts = Array.from(targetDoc.querySelectorAll('script:not([src])')).slice(0, 80);
        const reHlsAssign = /(?:hlsUrl|playlistUrl|m3u8Url|streamUrl)\s*[:=]\s*['"](https?:\/\/[^'"\s<>]+)['"]/gi;
        const reM3u8 = /(https?:\/\/[^'"\s<>\\]+\.m3u8(?:\?[^'"\s<>\\]*)?)/gi;
        for (const script of scripts) {
            const text = script?.textContent || '';
            if (!text || text.length > 262144) continue;
            if (!/m3u8|hlsUrl|playlistUrl/i.test(text)) continue;

            let m;
            reHlsAssign.lastIndex = 0;
            while ((m = reHlsAssign.exec(text)) !== null) {
                pushIfValid(m[1].replace(/\\\//g, '/'));
            }
            reM3u8.lastIndex = 0;
            while ((m = reM3u8.exec(text)) !== null) {
                pushIfValid(m[1].replace(/\\\//g, '/'));
            }
        }
    } catch (_) {}

    return found;
}

/**
 * 探测当前播放器的全部可用 HLS 候选源与实时内存分片表
 * @param {HTMLVideoElement|null} videoEl
 * @param {Object} [options]
 * @param {Window} [options.win]
 * @param {Document} [options.doc]
 * @param {Array<{url: string, type?: string}>} [options.sniffedStreams]
 */
export function resolveHlsSource(videoEl = null, options = {}) {
    const win = options.win || (typeof window !== 'undefined' ? window : null);
    const doc = options.doc || (typeof document !== 'undefined' ? document : null);
    const preferredHeight = Number(videoEl?.videoHeight) > 0 ? Number(videoEl.videoHeight) : 0;

    const scoredMap = new Map(); // url -> { url, score, source }
    const addCandidate = (u, source, weight) => {
        if (typeof u !== 'string') return;
        const trimmed = u.trim();
        if (!isPlayableCandidateUrl(trimmed)) return;
        const score = scoreHlsCandidate(trimmed, weight);
        const existing = scoredMap.get(trimmed);
        if (!existing || score > existing.score) {
            scoredMap.set(trimmed, { url: trimmed, score, source });
        }
    };

    // 1. 实时 hls.js 实例（内存分片表 + levels + master URL）
    let hlsMasterUrl = null;
    let liveMedia = null;
    let liveAudioMedia = null;
    const hlsInstances = collectHlsInstances(videoEl, win);
    for (const hls of hlsInstances) {
        if (!liveMedia) {
            const extracted = extractLiveHlsMedia(hls, preferredHeight);
            if (extracted.liveMedia) liveMedia = extracted.liveMedia;
            if (extracted.liveAudioMedia) liveAudioMedia = extracted.liveAudioMedia;
        }

        const master = typeof hls.url === 'string' && isPlayableCandidateUrl(hls.url) ? hls.url : null;
        if (master && !hlsMasterUrl) hlsMasterUrl = master;

        if (Array.isArray(hls.levels) && hls.levels.length > 0) {
            const levelIdx = (typeof hls.currentLevel === 'number' && hls.currentLevel >= 0)
                ? hls.currentLevel
                : (typeof hls.loadLevel === 'number' && hls.loadLevel >= 0 ? hls.loadLevel : -1);
            if (levelIdx >= 0 && hls.levels[levelIdx]) {
                addCandidate(extractLevelUrl(hls.levels[levelIdx]), 'hls.js', 50);
            }
            const sorted = [...hls.levels].sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0));
            for (const lvl of sorted) {
                addCandidate(extractLevelUrl(lvl), 'hls.js', 45);
            }
        }
        if (master) addCandidate(master, 'hls.js', 40);
    }

    // 2. video 节点属性
    if (videoEl) {
        if (isHlsLikeUrl(videoEl.currentSrc)) addCandidate(videoEl.currentSrc, 'video', 35);
        if (isHlsLikeUrl(videoEl.src)) addCandidate(videoEl.src, 'video', 34);
        try {
            const sourceEl = videoEl.querySelector?.('source[src]');
            if (sourceEl?.src && isHlsLikeUrl(sourceEl.src)) {
                addCandidate(sourceEl.src, 'video', 33);
            }
        } catch (_) {}
    }

    // 3. 页面全局与内联脚本兜底
    for (const url of collectPageScriptHlsCandidates(win, doc)) {
        addCandidate(url, 'page', 25);
    }

    // 4. MediaSniffer 嗅探池（最新优先微加权，同时过滤噪音与降权预览）
    const sniffed = Array.isArray(options.sniffedStreams)
        ? options.sniffedStreams
        : (mediaSniffer?.getAllStreams?.() || []);
    const reversed = [...sniffed].reverse();
    for (let i = 0; i < reversed.length; i++) {
        const item = reversed[i];
        const u = item?.url || '';
        if (!isHlsLikeUrl(u)) continue;
        const recencyBonus = Math.max(0, 10 - i * 0.5);
        const typeBonus = item?.type === 'hls' ? 5 : 0;
        addCandidate(u, 'sniffer', 10 + typeBonus + recencyBonus);
    }

    const sortedEntries = Array.from(scoredMap.values()).sort((a, b) => b.score - a.score);
    const candidates = sortedEntries.map((e) => e.url);

    if (candidates.length === 0 && !liveMedia) {
        return { ok: false, code: 'NON_HLS_STREAM' };
    }

    const primaryEntry = sortedEntries[0] || null;
    return {
        ok: true,
        url: primaryEntry?.url || liveMedia?.playlistUrl || 'live://hls.js',
        masterUrl: hlsMasterUrl || primaryEntry?.url || null,
        candidates,
        liveMedia,
        liveAudioMedia,
        source: liveMedia ? 'hls.js' : (primaryEntry?.source || 'sniffer'),
        preferredHeight
    };
}

/**
 * 解析 Master Playlist
 * @param {string} text
 * @param {string} baseUrl
 * @returns {{ isMaster: boolean, variants: Array, audioGroups: Record<string, Array> }}
 */
export function parseMasterPlaylist(text, baseUrl = '') {
    const cleaned = String(text || '').replace(/^\uFEFF/, '');
    const lines = cleaned.split(/\r?\n/);
    const variants = [];
    const audioGroups = {};
    let isMaster = false;
    let pendingStreamInf = null;

    for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line) continue;
        const upper = line.toUpperCase();

        if (upper.startsWith('#EXT-X-MEDIA:')) {
            const attrs = parseAttributeList(line.slice('#EXT-X-MEDIA:'.length));
            if ((attrs.TYPE || '').toUpperCase() === 'AUDIO' && attrs['GROUP-ID']) {
                const groupId = attrs['GROUP-ID'];
                if (!audioGroups[groupId]) audioGroups[groupId] = [];
                audioGroups[groupId].push({
                    groupId,
                    uri: attrs.URI || '',
                    url: attrs.URI ? resolveUrl(attrs.URI, baseUrl) : '',
                    name: attrs.NAME || '',
                    lang: attrs.LANGUAGE || '',
                    channels: attrs.CHANNELS || '',
                    isDefault: (attrs.DEFAULT || '').toUpperCase() === 'YES',
                    autoSelect: (attrs.AUTOSELECT || '').toUpperCase() === 'YES'
                });
            }
            continue;
        }

        if (upper.startsWith('#EXT-X-STREAM-INF:')) {
            isMaster = true;
            pendingStreamInf = parseAttributeList(line.slice('#EXT-X-STREAM-INF:'.length));
            continue;
        }

        if (pendingStreamInf && !line.startsWith('#')) {
            const resMatch = String(pendingStreamInf.RESOLUTION || '').match(/(\d+)x(\d+)/i);
            const width = resMatch ? Number(resMatch[1]) : 0;
            const height = resMatch ? Number(resMatch[2]) : 0;
            variants.push({
                uri: line,
                url: resolveUrl(line, baseUrl),
                bandwidth: Number(pendingStreamInf.BANDWIDTH) || 0,
                averageBandwidth: Number(pendingStreamInf['AVERAGE-BANDWIDTH']) || 0,
                width,
                height,
                codecs: pendingStreamInf.CODECS || '',
                audioGroupId: pendingStreamInf.AUDIO || '',
                rawAttributes: pendingStreamInf
            });
            pendingStreamInf = null;
        }
    }

    return { isMaster, variants, audioGroups };
}

/**
 * 从 Master Playlist 选择最佳视频变体（并解析其关联的独立音轨地址）
 * @param {{ variants?: Array, audioGroups?: Record<string, Array> }} master
 * @param {{ preferredHeight?: number }} [options]
 * @returns {Object|null}
 */
export function selectBestVariant(master, { preferredHeight = 0 } = {}) {
    const variants = Array.isArray(master?.variants) ? master.variants.filter((v) => v?.url) : [];
    if (variants.length === 0) return null;

    let chosen = null;
    if (preferredHeight > 0 && variants.some((v) => v.height > 0)) {
        const withHeight = variants.filter((v) => v.height > 0);
        withHeight.sort((a, b) => {
            const diffA = Math.abs(a.height - preferredHeight);
            const diffB = Math.abs(b.height - preferredHeight);
            if (diffA !== diffB) return diffA - diffB;
            if (a.height !== b.height) return b.height - a.height;
            return (b.bandwidth || b.averageBandwidth) - (a.bandwidth || a.averageBandwidth);
        });
        chosen = withHeight[0];
    } else {
        const byBw = [...variants].sort((a, b) => {
            const bwA = a.bandwidth || a.averageBandwidth || 0;
            const bwB = b.bandwidth || b.averageBandwidth || 0;
            if (bwB !== bwA) return bwB - bwA;
            return (b.height || 0) - (a.height || 0);
        });
        chosen = byBw[0];
    }

    if (!chosen) return null;

    let audioPlaylistUrl = null;
    if (chosen.audioGroupId && master?.audioGroups?.[chosen.audioGroupId]) {
        const group = master.audioGroups[chosen.audioGroupId].filter((g) => Boolean(g?.url));
        const audioTrack =
            group.find((g) => g.isDefault) ||
            group.find((g) => g.autoSelect) ||
            group[0] ||
            null;
        if (audioTrack?.url) {
            audioPlaylistUrl = audioTrack.url;
        }
    }

    return { ...chosen, audioPlaylistUrl };
}

/**
 * 解析 Media Playlist
 * @param {string} text
 * @param {string} baseUrl
 */
export function parseMediaPlaylist(text, baseUrl = '') {
    const cleaned = String(text || '').replace(/^\uFEFF/, '');
    const lines = cleaned.split(/\r?\n/);

    let mediaSequence = 0;
    let targetDuration = 0;
    let endList = false;
    let hasDiscontinuity = false;
    let hasFmp4Map = false;
    let unsupportedEncryption = false;

    let currentKey = null;
    let aesKeyDeclaredInBlock = false;
    let pendingUnsupportedKey = null;
    let currentMap = null;
    let pendingDuration = null;
    let pendingByteRange = null;
    let pendingDiscontinuity = false;
    let currentTime = 0;
    let segIndex = 0;

    const lastByteRangeEndByUrl = new Map();
    const lastMapByteRangeEndByUrl = new Map();
    const segments = [];

    for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line) continue;
        const upper = line.toUpperCase();

        if (upper.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
            const val = Number(line.slice('#EXT-X-MEDIA-SEQUENCE:'.length).trim());
            if (Number.isFinite(val) && val >= 0) mediaSequence = Math.floor(val);
            continue;
        }

        if (upper.startsWith('#EXT-X-TARGETDURATION:')) {
            const val = Number(line.slice('#EXT-X-TARGETDURATION:'.length).trim());
            if (Number.isFinite(val) && val > 0) targetDuration = val;
            continue;
        }

        if (upper === '#EXT-X-ENDLIST') {
            endList = true;
            continue;
        }

        if (upper === '#EXT-X-DISCONTINUITY') {
            hasDiscontinuity = true;
            pendingDiscontinuity = true;
            continue;
        }

        if (upper.startsWith('#EXT-X-KEY:')) {
            const attrs = parseAttributeList(line.slice('#EXT-X-KEY:'.length));
            const method = (attrs.METHOD || '').toUpperCase();
            const rawUri = attrs.URI || '';
            const keyFormat = String(attrs.KEYFORMAT || 'identity').trim().toLowerCase();
            const isIdentity = !keyFormat || keyFormat === 'identity';

            if (method === 'NONE') {
                if (isIdentity) {
                    currentKey = null;
                    aesKeyDeclaredInBlock = false;
                    pendingUnsupportedKey = null;
                }
            } else if (method === 'AES-128' && rawUri && !/^skd:\/\//i.test(rawUri)) {
                currentKey = {
                    method: 'AES-128',
                    url: resolveUrl(rawUri, baseUrl),
                    iv: attrs.IV ? parseHexIv(attrs.IV) : null
                };
                aesKeyDeclaredInBlock = true;
                pendingUnsupportedKey = null;
            } else if (method.includes('SAMPLE-AES') || /^skd:\/\//i.test(rawUri) || (method && method !== 'AES-128')) {
                const unsup = {
                    method,
                    url: rawUri ? resolveUrl(rawUri, baseUrl) : '',
                    iv: null,
                    unsupported: true
                };
                // 若非 identity 并行 DRM 密钥，或同分片组内已存在可用 AES-128，严禁覆盖 AES-128
                if (!isIdentity || aesKeyDeclaredInBlock) {
                    pendingUnsupportedKey = unsup;
                } else {
                    currentKey = null;
                    pendingUnsupportedKey = unsup;
                }
            }
            continue;
        }

        if (upper.startsWith('#EXT-X-MAP:')) {
            const attrs = parseAttributeList(line.slice('#EXT-X-MAP:'.length));
            if (attrs.URI) {
                hasFmp4Map = true;
                const mapUrl = resolveUrl(attrs.URI, baseUrl);
                let byteRange = null;
                if (attrs.BYTERANGE) {
                    const prevEnd = lastMapByteRangeEndByUrl.get(mapUrl) || 0;
                    byteRange = parseByteRange(attrs.BYTERANGE, prevEnd);
                    if (byteRange) {
                        lastMapByteRangeEndByUrl.set(mapUrl, byteRange.offset + byteRange.length);
                    }
                }
                currentMap = { url: mapUrl, byteRange };
            }
            continue;
        }

        if (upper.startsWith('#EXT-X-BYTERANGE:')) {
            pendingByteRange = line.slice('#EXT-X-BYTERANGE:'.length).trim();
            continue;
        }

        if (upper.startsWith('#EXTINF:')) {
            const durPart = line.slice('#EXTINF:'.length).split(',')[0].trim();
            const dur = Number(durPart);
            pendingDuration = Number.isFinite(dur) && dur >= 0 ? dur : 0;
            continue;
        }

        if (pendingDuration !== null && !line.startsWith('#')) {
            const url = resolveUrl(line, baseUrl);
            let byteRange = null;
            if (pendingByteRange !== null) {
                const prevEnd = lastByteRangeEndByUrl.get(url) || 0;
                byteRange = parseByteRange(pendingByteRange, prevEnd);
                if (byteRange) {
                    lastByteRangeEndByUrl.set(url, byteRange.offset + byteRange.length);
                }
            }

            let effectiveKey = null;
            if (currentKey) {
                effectiveKey = { ...currentKey };
            } else if (pendingUnsupportedKey) {
                effectiveKey = { ...pendingUnsupportedKey };
                unsupportedEncryption = true;
            }

            const startTime = currentTime;
            const endTime = startTime + pendingDuration;
            segments.push({
                index: segIndex,
                mediaSequence: mediaSequence + segIndex,
                url,
                duration: pendingDuration,
                startTime,
                endTime,
                key: effectiveKey,
                map: currentMap ? { ...currentMap } : null,
                byteRange,
                discontinuity: pendingDiscontinuity
            });

            currentTime = endTime;
            segIndex++;
            pendingDuration = null;
            pendingByteRange = null;
            pendingDiscontinuity = false;
            aesKeyDeclaredInBlock = false;
        }
    }

    return {
        isMedia: segments.length > 0,
        mediaSequence,
        targetDuration,
        segments,
        totalDuration: currentTime,
        hasDiscontinuity,
        hasFmp4Map,
        unsupportedEncryption,
        endList
    };
}

/**
 * 筛选覆盖目标时间区间 [startTime, endTime] 的最小分片集合
 * @param {Array} segments
 * @param {number} startTime
 * @param {number} endTime
 */
export function selectSegmentsForRange(segments, startTime, endTime) {
    if (!Array.isArray(segments) || segments.length === 0) {
        return {
            selected: [],
            rangeStartTime: 0,
            rangeEndTime: 0,
            clipStart: 0,
            clipEnd: 0,
            estimatedDuration: 0
        };
    }

    const total = segments[segments.length - 1].endTime;
    const rawStart = Number(startTime);
    const rawEnd = Number(endTime);
    if (!Number.isFinite(rawStart) || !Number.isFinite(rawEnd) || rawEnd <= rawStart) {
        return {
            selected: [],
            rangeStartTime: 0,
            rangeEndTime: 0,
            clipStart: 0,
            clipEnd: 0,
            estimatedDuration: 0
        };
    }

    const clipStart = Math.max(0, Math.min(rawStart, total));
    const clipEnd = Math.max(0, Math.min(rawEnd, total));
    if (clipEnd <= clipStart) {
        return {
            selected: [],
            rangeStartTime: 0,
            rangeEndTime: 0,
            clipStart,
            clipEnd,
            estimatedDuration: 0
        };
    }

    const selected = segments.filter((seg) => seg.endTime > clipStart && seg.startTime < clipEnd);
    const rangeStartTime = selected.length > 0 ? selected[0].startTime : 0;
    const rangeEndTime = selected.length > 0 ? selected[selected.length - 1].endTime : 0;

    return {
        selected,
        rangeStartTime,
        rangeEndTime,
        clipStart,
        clipEnd,
        estimatedDuration: Math.max(0, clipEnd - clipStart)
    };
}
