/**
 * HLS 播放列表解析与源地址探测工具 (HlsPlaylistParser)
 * 职责：
 * 1. 按优先级探测当前页面正在播放的 HLS 源（hls.js -> video -> MediaSniffer）
 * 2. 解析 Master Playlist（多分辨率变体、独立音轨 #EXT-X-MEDIA:TYPE=AUDIO）
 * 3. 解析 Media Playlist（#EXTINF、AES-128 #EXT-X-KEY、#EXT-X-MAP、#EXT-X-BYTERANGE、#EXT-X-DISCONTINUITY）
 * 4. 按 [startTime, endTime] 精确筛选覆盖区间的最小分片集合
 */

import { mediaSniffer } from '../../network/MediaSniffer.js';

const HLS_URL_PATTERN = /\.m3u8(?:$|[?#])|\/playlist(?:$|[?#/])|\/manifest(?:$|[?#/])/i;

function resolveUrl(ref, baseUrl) {
    const trimmed = String(ref || '').trim();
    if (!trimmed) return '';
    try {
        return new URL(trimmed, baseUrl || undefined).href;
    } catch {
        return trimmed;
    }
}

function isHlsLikeUrl(url) {
    if (!url || typeof url !== 'string') return false;
    const trimmed = url.trim();
    if (!trimmed || trimmed.startsWith('blob:') || trimmed.startsWith('data:')) return false;
    return HLS_URL_PATTERN.test(trimmed);
}

function isHttpUrl(url) {
    if (!url || typeof url !== 'string') return false;
    const trimmed = url.trim();
    return /^https?:\/\//i.test(trimmed);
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
        return level.url.find((u) => typeof u === 'string' && isHttpUrl(u)) || '';
    }
    return typeof level.url === 'string' ? level.url : '';
}

/**
 * 探测当前播放器的 HLS 流地址
 * @param {HTMLVideoElement|null} videoEl
 * @param {Object} [options]
 * @param {Window} [options.win]
 * @param {Array<{url: string, type?: string}>} [options.sniffedStreams]
 * @returns {{ ok: boolean, url?: string, masterUrl?: string|null, candidates?: string[], source?: string, preferredHeight?: number, code?: string }}
 */
export function resolveHlsSource(videoEl = null, options = {}) {
    const win = options.win || (typeof window !== 'undefined' ? window : null);
    const preferredHeight = Number(videoEl?.videoHeight) > 0 ? Number(videoEl.videoHeight) : 0;
    const candidates = [];
    const addCandidate = (u) => {
        if (typeof u === 'string' && isHttpUrl(u) && !candidates.includes(u)) {
            candidates.push(u);
        }
    };

    // 1. 优先从页面 hls.js 实例读取当前激活清晰度与 master playlist
    let hlsMasterUrl = null;
    const hlsInstances = collectHlsInstances(videoEl, win);
    for (const hls of hlsInstances) {
        const master = typeof hls.url === 'string' && isHttpUrl(hls.url) ? hls.url : null;
        if (master && !hlsMasterUrl) hlsMasterUrl = master;

        if (Array.isArray(hls.levels) && hls.levels.length > 0) {
            const levelIdx = (typeof hls.currentLevel === 'number' && hls.currentLevel >= 0)
                ? hls.currentLevel
                : (typeof hls.loadLevel === 'number' && hls.loadLevel >= 0 ? hls.loadLevel : -1);
            if (levelIdx >= 0 && hls.levels[levelIdx]) {
                const activeUrl = extractLevelUrl(hls.levels[levelIdx]);
                if (activeUrl) addCandidate(activeUrl);
            }
            // 若无显式激活档位，按视频高度或最高码率收集候选
            if (candidates.length === 0 && hls.levels.length > 0) {
                const sorted = [...hls.levels].sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0));
                for (const lvl of sorted) {
                    const u = extractLevelUrl(lvl);
                    if (u) addCandidate(u);
                }
            }
        }
        if (master) addCandidate(master);
    }

    if (candidates.length > 0) {
        return {
            ok: true,
            url: candidates[0],
            masterUrl: hlsMasterUrl,
            candidates,
            source: 'hls.js',
            preferredHeight
        };
    }

    // 2. 从 video 节点属性探测非 blob 的 HLS 直链
    const videoSrcCandidates = [];
    if (videoEl) {
        if (videoEl.currentSrc) videoSrcCandidates.push(videoEl.currentSrc);
        if (videoEl.src) videoSrcCandidates.push(videoEl.src);
        try {
            const sourceEl = videoEl.querySelector?.('source[src]');
            if (sourceEl?.src) videoSrcCandidates.push(sourceEl.src);
        } catch (_) {}
    }

    for (const src of videoSrcCandidates) {
        if (isHlsLikeUrl(src)) {
            addCandidate(src);
        }
    }

    if (candidates.length > 0) {
        return {
            ok: true,
            url: candidates[0],
            masterUrl: candidates[0],
            candidates,
            source: 'video',
            preferredHeight
        };
    }

    // 3. 从 MediaSniffer 嗅探池按最新优先提取 HLS 流
    const sniffed = Array.isArray(options.sniffedStreams)
        ? options.sniffedStreams
        : (mediaSniffer?.getAllStreams?.() || []);
    const reversed = [...sniffed].reverse();
    for (const item of reversed) {
        const u = item?.url || '';
        if (item?.type === 'hls' || isHlsLikeUrl(u)) {
            if (isHttpUrl(u)) addCandidate(u);
        }
    }

    if (candidates.length > 0) {
        return {
            ok: true,
            url: candidates[0],
            masterUrl: candidates[0],
            candidates,
            source: 'sniffer',
            preferredHeight
        };
    }

    return { ok: false, code: 'NON_HLS_STREAM' };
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

        if (line.startsWith('#EXT-X-MEDIA:')) {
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

        if (line.startsWith('#EXT-X-STREAM-INF:')) {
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
 * @returns {{ isMedia: boolean, mediaSequence: number, targetDuration: number, segments: Array, totalDuration: number, hasDiscontinuity: boolean, hasFmp4Map: boolean, unsupportedEncryption: boolean, endList: boolean }}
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

        if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
            const val = Number(line.slice('#EXT-X-MEDIA-SEQUENCE:'.length).trim());
            if (Number.isFinite(val) && val >= 0) mediaSequence = Math.floor(val);
            continue;
        }

        if (line.startsWith('#EXT-X-TARGETDURATION:')) {
            const val = Number(line.slice('#EXT-X-TARGETDURATION:'.length).trim());
            if (Number.isFinite(val) && val > 0) targetDuration = val;
            continue;
        }

        if (line === '#EXT-X-ENDLIST') {
            endList = true;
            continue;
        }

        if (line === '#EXT-X-DISCONTINUITY') {
            hasDiscontinuity = true;
            pendingDiscontinuity = true;
            continue;
        }

        if (line.startsWith('#EXT-X-KEY:')) {
            const attrs = parseAttributeList(line.slice('#EXT-X-KEY:'.length));
            const method = (attrs.METHOD || '').toUpperCase();
            const rawUri = attrs.URI || '';

            if (method === 'NONE') {
                currentKey = null;
            } else if (method === 'AES-128' && rawUri && !/^skd:\/\//i.test(rawUri)) {
                currentKey = {
                    method: 'AES-128',
                    url: resolveUrl(rawUri, baseUrl),
                    iv: attrs.IV ? parseHexIv(attrs.IV) : null
                };
            } else if (method.includes('SAMPLE-AES') || /^skd:\/\//i.test(rawUri) || (method && method !== 'AES-128')) {
                unsupportedEncryption = true;
                currentKey = {
                    method,
                    url: rawUri ? resolveUrl(rawUri, baseUrl) : '',
                    iv: null,
                    unsupported: true
                };
            }
            continue;
        }

        if (line.startsWith('#EXT-X-MAP:')) {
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

        if (line.startsWith('#EXT-X-BYTERANGE:')) {
            const rawRange = line.slice('#EXT-X-BYTERANGE:'.length).trim();
            pendingByteRange = rawRange;
            continue;
        }

        if (line.startsWith('#EXTINF:')) {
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

            const startTime = currentTime;
            const endTime = startTime + pendingDuration;
            segments.push({
                index: segIndex,
                mediaSequence: mediaSequence + segIndex,
                url,
                duration: pendingDuration,
                startTime,
                endTime,
                key: currentKey ? { ...currentKey } : null,
                map: currentMap ? { ...currentMap } : null,
                byteRange,
                discontinuity: pendingDiscontinuity
            });

            currentTime = endTime;
            segIndex++;
            pendingDuration = null;
            pendingByteRange = null;
            pendingDiscontinuity = false;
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
 * @returns {{ selected: Array, rangeStartTime: number, rangeEndTime: number, clipStart: number, clipEnd: number, estimatedDuration: number }}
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
