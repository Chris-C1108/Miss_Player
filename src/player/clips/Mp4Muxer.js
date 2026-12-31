/**
 * 标准 Fast-Start Classic MP4 / M4A 封装器与区间裁剪引擎 (Mp4Muxer)
 *
 * 输出规范：
 * - 文件结构: ftyp + moov + mdat (moov 前置，兼容 iOS Safari 相册/QuickTime/流式秒播)
 * - 视频 (MP4): H.264 AVCC + 可选 AAC，支持 B 帧 ctts 与 edts/elst 音画精确对齐
 * - 音频 (M4A): ftyp('M4A ') + mp4a + 动态长度 esds (AudioSpecificConfig)
 * - 额外支持 fMP4 HLS (#EXT-X-MAP + .m4s) 的视频直包与音频轨道提取转封装
 */

import { AAC_SAMPLE_RATES } from './MpegTsDemuxer.js';

const MOVIE_TIMESCALE = 90000;

function ascii(str) {
    const out = new Uint8Array(str.length);
    for (let i = 0; i < str.length; i++) out[i] = str.charCodeAt(i);
    return out;
}

function u32(val) {
    const out = new Uint8Array(4);
    new DataView(out.buffer).setUint32(0, val >>> 0, false);
    return out;
}

function i32(val) {
    const out = new Uint8Array(4);
    new DataView(out.buffer).setInt32(0, val | 0, false);
    return out;
}

function u16(val) {
    const out = new Uint8Array(2);
    new DataView(out.buffer).setUint16(0, val & 0xffff, false);
    return out;
}

function concatBytes(parts) {
    let total = 0;
    for (const p of parts) {
        if (p && p.length) total += p.length;
    }
    const out = new Uint8Array(total);
    let off = 0;
    for (const p of parts) {
        if (p && p.length) {
            out.set(p, off);
            off += p.length;
        }
    }
    return out;
}

function box(type, ...children) {
    const payload = concatBytes(children);
    return concatBytes([u32(payload.length + 8), ascii(type), payload]);
}

function fullBox(type, version, flags, ...children) {
    const vf = new Uint8Array([
        version & 0xff,
        (flags >>> 16) & 0xff,
        (flags >>> 8) & 0xff,
        flags & 0xff
    ]);
    return box(type, vf, ...children);
}

function descriptor(tag, ...children) {
    const payload = concatBytes(children);
    const len = payload.length;
    const lenBytes = [];
    if (len < 0x80) {
        lenBytes.push(len);
    } else {
        const tmp = [];
        let rem = len;
        tmp.push(rem & 0x7f);
        rem >>>= 7;
        while (rem > 0) {
            tmp.push((rem & 0x7f) | 0x80);
            rem >>>= 7;
        }
        tmp.reverse();
        lenBytes.push(...tmp);
    }
    return concatBytes([new Uint8Array([tag, ...lenBytes]), payload]);
}

function buildAudioSpecificConfig(audioConfig) {
    const objectType = audioConfig?.objectType || 2; // AAC-LC
    const freqIndex = audioConfig?.freqIndex !== undefined
        ? audioConfig.freqIndex
        : Math.max(0, AAC_SAMPLE_RATES.indexOf(audioConfig?.sampleRate || 48000));
    const channelConfig = audioConfig?.channelConfig || 2;
    const b0 = ((objectType & 0x1f) << 3) | ((freqIndex & 0x0e) >>> 1);
    const b1 = ((freqIndex & 0x01) << 7) | ((channelConfig & 0x0f) << 3);
    return new Uint8Array([b0, b1]);
}

function buildRunLengthEntries(values) {
    const entries = [];
    for (const v of values) {
        if (entries.length > 0 && entries[entries.length - 1].value === v) {
            entries[entries.length - 1].count++;
        } else {
            entries.push({ count: 1, value: v });
        }
    }
    return entries;
}

function computeMedianDelta(deltas, fallback) {
    const valid = deltas.filter((d) => Number.isFinite(d) && d > 0).sort((a, b) => a - b);
    if (valid.length === 0) return fallback;
    return valid[Math.floor(valid.length / 2)];
}

/**
 * 将解复用出的音视频样本按目标区间 [startTime, endTime] 裁剪并归一化到 0 基准时间轴
 */
export function trimTracksToRange({
    videoSamples = [],
    audioSamples = [],
    segmentRangeStartTime = 0,
    startTime = 0,
    endTime = 0,
    mode = 'video'
}) {
    const candidates = [];
    if (videoSamples.length > 0) {
        candidates.push(Math.min(videoSamples[0].dts, videoSamples[0].pts));
    }
    if (audioSamples.length > 0) {
        candidates.push(audioSamples[0].pts);
    }
    if (candidates.length === 0) {
        return { videoSamples: [], audioSamples: [], durationSec: 0, videoEditMediaTime: 0 };
    }

    const basePts90k = Math.min(...candidates);
    const relStartPts = Math.max(0, (startTime - segmentRangeStartTime) * MOVIE_TIMESCALE);
    const relEndPts = Math.max(relStartPts, (endTime - segmentRangeStartTime) * MOVIE_TIMESCALE);
    const targetStartPts = basePts90k + relStartPts;
    const targetEndPts = basePts90k + relEndPts;

    if (mode === 'audio') {
        const keptAudio = audioSamples.filter((s) => s.pts >= targetStartPts && s.pts <= targetEndPts);
        const fallbackAudio = keptAudio.length > 0 ? keptAudio : audioSamples.filter((s) => s.pts <= targetEndPts);
        const finalAudio = fallbackAudio.length > 0 ? fallbackAudio : audioSamples;
        if (finalAudio.length === 0) {
            return { videoSamples: [], audioSamples: [], durationSec: 0, videoEditMediaTime: 0 };
        }
        const a0 = finalAudio[0].pts;
        const rebased = finalAudio.map((s) => ({
            pts: Math.max(0, Math.round(s.pts - a0)),
            dts: Math.max(0, Math.round(s.pts - a0)),
            data: s.data
        }));
        const span = rebased[rebased.length - 1].pts + Math.round((1024 * MOVIE_TIMESCALE) / 48000);
        return {
            videoSamples: [],
            audioSamples: rebased,
            durationSec: span / MOVIE_TIMESCALE,
            videoEditMediaTime: 0
        };
    }

    // 视频模式：对齐 <= targetStartPts 的最后一个 IDR 关键帧
    if (videoSamples.length === 0) {
        return { videoSamples: [], audioSamples: [], durationSec: 0, videoEditMediaTime: 0 };
    }

    let kfIdx = -1;
    for (let i = 0; i < videoSamples.length; i++) {
        if (videoSamples[i].isKeyframe && videoSamples[i].pts <= targetStartPts) {
            kfIdx = i;
        }
    }
    if (kfIdx === -1) {
        kfIdx = videoSamples.findIndex((s) => s.isKeyframe);
        if (kfIdx === -1) kfIdx = 0;
    }

    let lastKeepIdx = kfIdx;
    for (let i = kfIdx; i < videoSamples.length; i++) {
        if (videoSamples[i].pts <= targetEndPts) {
            lastKeepIdx = i;
        }
    }

    const keptVideo = videoSamples.slice(kfIdx, lastKeepIdx + 1);
    const firstDts = keptVideo[0].dts;
    const rawCtsList = keptVideo.map((s) => Math.round(s.pts - s.dts));
    const minCts = Math.min(0, ...rawCtsList);
    const ctsShift = minCts < 0 ? -minCts : 0;

    let minPresentationPts = Infinity;
    let maxPresentationPts = -Infinity;
    const rebasedVideo = keptVideo.map((s, idx) => {
        const dtsRel = Math.max(0, Math.round(s.dts - firstDts));
        const cts = rawCtsList[idx] + ctsShift;
        const presPts = s.pts + ctsShift;
        if (presPts < minPresentationPts) minPresentationPts = presPts;
        if (presPts > maxPresentationPts) maxPresentationPts = presPts;
        return {
            dts: dtsRel,
            pts: dtsRel + cts,
            cts,
            data: s.data,
            isKeyframe: Boolean(s.isKeyframe)
        };
    });

    const deltas = [];
    for (let i = 0; i < rebasedVideo.length - 1; i++) {
        deltas.push(rebasedVideo[i + 1].dts - rebasedVideo[i].dts);
    }
    const defaultDelta = computeMedianDelta(deltas, 3000);
    const videoEditMediaTime = Math.max(0, rebasedVideo[0].cts);
    const maxPtsRel = Math.max(...rebasedVideo.map((s) => s.pts));
    const actualVideoEndPts = maxPresentationPts - ctsShift + defaultDelta;
    const clipStartPresentationPts = minPresentationPts - ctsShift;

    // 音频严格同步视频真实呈现起点与终点
    let rebasedAudio = [];
    if (audioSamples.length > 0) {
        const keptAudio = audioSamples.filter(
            (s) => s.pts >= clipStartPresentationPts && s.pts <= actualVideoEndPts
        );
        if (keptAudio.length > 0) {
            rebasedAudio = keptAudio.map((s) => {
                const t = Math.max(0, Math.round(s.pts - clipStartPresentationPts));
                return { pts: t, dts: t, data: s.data };
            });
        }
    }

    const durationTicks = Math.max(defaultDelta, maxPtsRel + defaultDelta - videoEditMediaTime);
    return {
        videoSamples: rebasedVideo,
        audioSamples: rebasedAudio,
        durationSec: durationTicks / MOVIE_TIMESCALE,
        videoEditMediaTime
    };
}

function buildAvccBox(sps, pps) {
    const spsLen = u16(sps.length);
    const ppsLen = u16(pps.length);
    return box(
        'avcC',
        new Uint8Array([0x01, sps[1] || 0x42, sps[2] || 0x00, sps[3] || 0x1e, 0xff, 0xe1]),
        spsLen,
        sps,
        new Uint8Array([0x01]),
        ppsLen,
        pps
    );
}

function buildEsdsBox(audioConfig) {
    const asc = buildAudioSpecificConfig(audioConfig);
    const decSpecInfo = descriptor(0x05, asc);
    const decConfig = descriptor(
        0x04,
        new Uint8Array([0x40, 0x15, 0x00, 0x00, 0x00]), // objectType=AAC-LC, streamType=audio
        u32(0), // maxBitrate
        u32(0), // avgBitrate
        decSpecInfo
    );
    const slConfig = descriptor(0x06, new Uint8Array([0x02]));
    const esDesc = descriptor(0x03, u16(1), new Uint8Array([0x00]), decConfig, slConfig);
    return fullBox('esds', 0, 0, esDesc);
}

function buildStts(durations) {
    const entries = buildRunLengthEntries(durations);
    const parts = [u32(entries.length)];
    for (const e of entries) {
        parts.push(u32(e.count), u32(e.value));
    }
    return fullBox('stts', 0, 0, ...parts);
}

function buildCtts(ctsValues) {
    const entries = buildRunLengthEntries(ctsValues);
    const parts = [u32(entries.length)];
    for (const e of entries) {
        parts.push(u32(e.count), u32(e.value));
    }
    return fullBox('ctts', 0, 0, ...parts);
}

function buildStss(samples) {
    const indices = [];
    for (let i = 0; i < samples.length; i++) {
        if (samples[i].isKeyframe) indices.push(i + 1);
    }
    if (indices.length === 0) indices.push(1);
    const parts = [u32(indices.length)];
    for (const idx of indices) parts.push(u32(idx));
    return fullBox('stss', 0, 0, ...parts);
}

function buildStsc(sampleCount) {
    return fullBox('stsc', 0, 0, u32(1), u32(1), u32(sampleCount), u32(1));
}

function buildStsz(samples) {
    const parts = [u32(0), u32(samples.length)];
    for (const s of samples) parts.push(u32(s.data.length));
    return fullBox('stsz', 0, 0, ...parts);
}

function buildStco(offset) {
    return fullBox('stco', 0, 0, u32(1), u32(offset));
}

function buildTkhd({ trackId, durationMovie, width = 0, height = 0, isAudio = false }) {
    const matrix = new Uint8Array([
        0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
        0x00, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
        0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x40, 0x00, 0x00, 0x00
    ]);
    return fullBox(
        'tkhd',
        0,
        0x000003, // enabled | in_movie
        u32(0), // creation_time
        u32(0), // modification_time
        u32(trackId),
        u32(0), // reserved
        u32(durationMovie),
        new Uint8Array(8), // reserved
        u16(0), // layer
        u16(isAudio ? 1 : 0), // alternate_group
        u16(isAudio ? 0x0100 : 0), // volume
        u16(0), // reserved
        matrix,
        u32(width << 16), // 16.16 fixed point
        u32(height << 16)
    );
}

function buildMdhd(timescale, durationMedia) {
    return fullBox(
        'mdhd',
        0,
        0,
        u32(0),
        u32(0),
        u32(timescale),
        u32(durationMedia),
        u16(0x55c4), // 'und'
        u16(0)
    );
}

function buildHdlr(handlerType, name) {
    const nameBytes = concatBytes([ascii(name), new Uint8Array([0])]);
    return fullBox(
        'hdlr',
        0,
        0,
        u32(0), // pre_defined
        ascii(handlerType),
        new Uint8Array(12), // reserved
        nameBytes
    );
}

function buildDinf() {
    const urlBox = fullBox('url ', 0, 1); // self-contained
    return box('dinf', fullBox('dref', 0, 0, u32(1), urlBox));
}

function buildMvhd(durationMovie, nextTrackId) {
    const matrix = new Uint8Array([
        0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
        0x00, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
        0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x40, 0x00, 0x00, 0x00
    ]);
    return fullBox(
        'mvhd',
        0,
        0,
        u32(0),
        u32(0),
        u32(MOVIE_TIMESCALE),
        u32(durationMovie),
        u32(0x00010000), // rate 1.0
        u16(0x0100), // volume 1.0
        new Uint8Array(10),
        matrix,
        new Uint8Array(24),
        u32(nextTrackId)
    );
}

function buildVideoTrack({ trackId, samples, sps, pps, width, height, chunkOffset, editMediaTime = 0 }) {
    const deltas = [];
    for (let i = 0; i < samples.length - 1; i++) {
        deltas.push(Math.max(1, samples[i + 1].dts - samples[i].dts));
    }
    const lastDelta = computeMedianDelta(deltas, 3000);
    deltas.push(lastDelta);

    const mediaDuration = deltas.reduce((acc, d) => acc + d, 0);
    const hasBFrames = samples.some((s) => (s.cts || 0) !== 0);
    const displayDuration = Math.max(lastDelta, mediaDuration - (hasBFrames ? editMediaTime : 0));

    const avc1 = box(
        'avc1',
        new Uint8Array(6), // reserved
        u16(1), // data_reference_index
        new Uint8Array(16), // pre_defined + reserved
        u16(width),
        u16(height),
        u32(0x00480000), // horizresolution 72 dpi
        u32(0x00480000), // vertresolution 72 dpi
        u32(0), // reserved
        u16(1), // frame_count
        new Uint8Array(32), // compressorname
        u16(0x0018), // depth
        u16(0xffff), // pre_defined (-1)
        buildAvccBox(sps, pps)
    );

    const stblChildren = [
        fullBox('stsd', 0, 0, u32(1), avc1),
        buildStts(deltas)
    ];
    if (hasBFrames) {
        stblChildren.push(buildCtts(samples.map((s) => Math.max(0, s.cts || 0))));
    }
    stblChildren.push(
        buildStss(samples),
        buildStsc(samples.length),
        buildStsz(samples),
        buildStco(chunkOffset)
    );

    const vmhd = fullBox('vmhd', 0, 1, new Uint8Array(8));
    const minf = box('minf', vmhd, buildDinf(), box('stbl', ...stblChildren));
    const mdia = box('mdia', buildMdhd(MOVIE_TIMESCALE, mediaDuration), buildHdlr('vide', 'VideoHandler'), minf);

    const trakChildren = [
        buildTkhd({ trackId, durationMovie: displayDuration, width, height, isAudio: false })
    ];
    if (hasBFrames && editMediaTime > 0) {
        const elst = fullBox('elst', 0, 0, u32(1), u32(displayDuration), i32(editMediaTime), u16(1), u16(0));
        trakChildren.push(box('edts', elst));
    }
    trakChildren.push(mdia);

    return { trak: box('trak', ...trakChildren), durationMovie: displayDuration };
}

function buildAudioTrack({ trackId, samples, audioConfig, chunkOffset }) {
    const sampleRate = audioConfig?.sampleRate || 48000;
    const channels = audioConfig?.channelConfig || 2;
    const deltas = new Array(samples.length).fill(1024);
    const mediaDuration = samples.length * 1024;
    const durationMovie = Math.round((mediaDuration * MOVIE_TIMESCALE) / sampleRate);

    const mp4a = box(
        'mp4a',
        new Uint8Array(6), // reserved
        u16(1), // data_reference_index
        new Uint8Array(8), // reserved
        u16(channels),
        u16(16), // sampleSize
        u16(0), // pre_defined
        u16(0), // reserved
        u32(sampleRate << 16), // 16.16 fixed point
        buildEsdsBox(audioConfig)
    );

    const stbl = box(
        'stbl',
        fullBox('stsd', 0, 0, u32(1), mp4a),
        buildStts(deltas),
        buildStsc(samples.length),
        buildStsz(samples),
        buildStco(chunkOffset)
    );
    const smhd = fullBox('smhd', 0, 0, u32(0));
    const minf = box('minf', smhd, buildDinf(), stbl);
    const mdia = box('mdia', buildMdhd(sampleRate, mediaDuration), buildHdlr('soun', 'SoundHandler'), minf);
    const trak = box(
        'trak',
        buildTkhd({ trackId, durationMovie, isAudio: true }),
        mdia
    );
    return { trak, durationMovie };
}

/**
 * 封装标准 Fast-Start MP4 / M4A 文件
 * @returns {Uint8Array}
 */
export function muxMp4({
    videoSamples = [],
    audioSamples = [],
    sps = null,
    pps = null,
    videoWidth = 0,
    videoHeight = 0,
    audioConfig = null,
    mode = 'video',
    videoEditMediaTime = 0
}) {
    const includeVideo = mode !== 'audio' && videoSamples.length > 0 && sps && pps;
    const includeAudio = audioSamples.length > 0 && (mode === 'audio' || audioConfig);

    if (!includeVideo && !includeAudio) {
        throw new Error('NO_MUXABLE_SAMPLES');
    }

    const ftyp = mode === 'audio'
        ? box('ftyp', ascii('M4A '), u32(0), ascii('M4A '), ascii('mp42'), ascii('isom'))
        : box('ftyp', ascii('isom'), u32(0x200), ascii('isom'), ascii('iso2'), ascii('avc1'), ascii('mp41'));

    const videoChunkData = includeVideo ? concatBytes(videoSamples.map((s) => s.data)) : new Uint8Array(0);
    const audioChunkData = includeAudio ? concatBytes(audioSamples.map((s) => s.data)) : new Uint8Array(0);
    const mdatPayload = concatBytes([videoChunkData, audioChunkData]);
    const mdat = box('mdat', mdatPayload);

    const buildMoovWithOffsets = (videoOffset, audioOffset) => {
        const tracks = [];
        let maxDurationMovie = 0;
        let nextTrackId = 1;

        if (includeVideo) {
            const vRes = buildVideoTrack({
                trackId: nextTrackId++,
                samples: videoSamples,
                sps,
                pps,
                width: videoWidth || 1280,
                height: videoHeight || 720,
                chunkOffset: videoOffset,
                editMediaTime: videoEditMediaTime
            });
            tracks.push(vRes.trak);
            if (vRes.durationMovie > maxDurationMovie) maxDurationMovie = vRes.durationMovie;
        }

        if (includeAudio) {
            const aRes = buildAudioTrack({
                trackId: nextTrackId++,
                samples: audioSamples,
                audioConfig: audioConfig || { objectType: 2, freqIndex: 3, sampleRate: 48000, channelConfig: 2 },
                chunkOffset: audioOffset
            });
            tracks.push(aRes.trak);
            if (aRes.durationMovie > maxDurationMovie) maxDurationMovie = aRes.durationMovie;
        }

        return box('moov', buildMvhd(maxDurationMovie, nextTrackId), ...tracks);
    };

    // 两阶段构建：先用占位 offset 确定 moov 精确字节长度，再回填准确 stco
    const probeMoov = buildMoovWithOffsets(0, 0);
    const mdatDataStart = ftyp.length + probeMoov.length + 8;
    const videoOffset = mdatDataStart;
    const audioOffset = mdatDataStart + videoChunkData.length;
    const finalMoov = buildMoovWithOffsets(videoOffset, audioOffset);

    return concatBytes([ftyp, finalMoov, mdat]);
}

/**
 * 检查二进制流头部是否为 MP4/fMP4 容器
 */
export function isFmp4Data(bytes) {
    if (!(bytes instanceof Uint8Array) || bytes.length < 12) return false;
    const tag = String.fromCharCode(bytes[4], bytes[5], bytes[6], bytes[7]);
    return tag === 'ftyp' || tag === 'styp' || tag === 'moof' || tag === 'moov' || tag === 'sidx';
}

function readBoxHeader(bytes, offset, end) {
    if (offset + 8 > end) return null;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let size = view.getUint32(offset, false);
    const type = String.fromCharCode(bytes[offset + 4], bytes[offset + 5], bytes[offset + 6], bytes[offset + 7]);
    let headerSize = 8;
    if (size === 1) {
        if (offset + 16 > end) return null;
        const hi = view.getUint32(offset + 8, false);
        const lo = view.getUint32(offset + 12, false);
        size = hi * 4294967296 + lo;
        headerSize = 16;
    } else if (size === 0) {
        size = end - offset;
    }
    if (size < headerSize || offset + size > end) return null;
    return { type, size, headerSize, dataStart: offset + headerSize, end: offset + size };
}

function findChildBoxes(bytes, start, end, targetType) {
    const res = [];
    let off = start;
    while (off < end) {
        const h = readBoxHeader(bytes, off, end);
        if (!h) break;
        if (!targetType || h.type === targetType) res.push(h);
        off = h.end;
    }
    return res;
}

function parseEsdsAudioSpecificConfig(bytes, start, end) {
    // 跳过 version/flags
    let off = start + 4;
    const readDescLen = () => {
        let len = 0;
        for (let i = 0; i < 4 && off < end; i++) {
            const b = bytes[off++];
            len = (len << 7) | (b & 0x7f);
            if ((b & 0x80) === 0) break;
        }
        return len;
    };
    while (off < end) {
        const tag = bytes[off++];
        const len = readDescLen();
        if (tag === 0x03) {
            off += 3; // es_id(2) + flags(1)
            continue;
        }
        if (tag === 0x04) {
            off += 13; // objectType(1)+streamType(1)+bufferSize(3)+maxBit(4)+avgBit(4)
            continue;
        }
        if (tag === 0x05 && len >= 2 && off + 2 <= end) {
            const b0 = bytes[off];
            const b1 = bytes[off + 1];
            const objectType = (b0 >>> 3) & 0x1f;
            const freqIndex = ((b0 & 0x07) << 1) | ((b1 >>> 7) & 0x01);
            const channelConfig = (b1 >>> 3) & 0x0f;
            const sampleRate = AAC_SAMPLE_RATES[freqIndex] || 48000;
            return { objectType, freqIndex, sampleRate, channelConfig };
        }
        off += len;
    }
    return null;
}

function parseFmp4InitAudioInfo(initBytes) {
    const view = new DataView(initBytes.buffer, initBytes.byteOffset, initBytes.byteLength);
    const moov = findChildBoxes(initBytes, 0, initBytes.length, 'moov')[0];
    if (!moov) return null;

    const traks = findChildBoxes(initBytes, moov.dataStart, moov.end, 'trak');
    let audioInfo = null;

    for (const trak of traks) {
        const mdia = findChildBoxes(initBytes, trak.dataStart, trak.end, 'mdia')[0];
        if (!mdia) continue;
        const hdlr = findChildBoxes(initBytes, mdia.dataStart, mdia.end, 'hdlr')[0];
        if (!hdlr || hdlr.dataStart + 12 > hdlr.end) continue;
        const hType = String.fromCharCode(
            initBytes[hdlr.dataStart + 8], initBytes[hdlr.dataStart + 9],
            initBytes[hdlr.dataStart + 10], initBytes[hdlr.dataStart + 11]
        );
        if (hType !== 'soun') continue;

        const tkhd = findChildBoxes(initBytes, trak.dataStart, trak.end, 'tkhd')[0];
        const trackId = tkhd ? view.getUint32(tkhd.dataStart + (initBytes[tkhd.dataStart] === 1 ? 20 : 12), false) : 0;

        const mdhd = findChildBoxes(initBytes, mdia.dataStart, mdia.end, 'mdhd')[0];
        const timescale = mdhd ? view.getUint32(mdhd.dataStart + (initBytes[mdhd.dataStart] === 1 ? 20 : 12), false) : 48000;

        let audioConfig = null;
        const minf = findChildBoxes(initBytes, mdia.dataStart, mdia.end, 'minf')[0];
        const stbl = minf ? findChildBoxes(initBytes, minf.dataStart, minf.end, 'stbl')[0] : null;
        const stsd = stbl ? findChildBoxes(initBytes, stbl.dataStart, stbl.end, 'stsd')[0] : null;
        if (stsd && stsd.dataStart + 8 < stsd.end) {
            const mp4a = findChildBoxes(initBytes, stsd.dataStart + 8, stsd.end, 'mp4a')[0];
            if (mp4a && mp4a.dataStart + 28 <= mp4a.end) {
                const channels = view.getUint16(mp4a.dataStart + 16, false) || 2;
                const sampleRate = view.getUint32(mp4a.dataStart + 24, false) >>> 16 || timescale;
                const esds = findChildBoxes(initBytes, mp4a.dataStart + 28, mp4a.end, 'esds')[0];
                audioConfig = esds ? parseEsdsAudioSpecificConfig(initBytes, esds.dataStart, esds.end) : null;
                if (!audioConfig) {
                    const freqIndex = Math.max(0, AAC_SAMPLE_RATES.indexOf(sampleRate));
                    audioConfig = { objectType: 2, freqIndex, sampleRate, channelConfig: channels };
                }
            }
        }

        audioInfo = {
            trackId,
            timescale: timescale || audioConfig?.sampleRate || 48000,
            audioConfig: audioConfig || { objectType: 2, freqIndex: 3, sampleRate: 48000, channelConfig: 2 },
            defaultSampleDuration: 1024,
            defaultSampleSize: 0
        };
        break;
    }

    if (!audioInfo) return null;
    const mvex = findChildBoxes(initBytes, moov.dataStart, moov.end, 'mvex')[0];
    if (mvex) {
        const trexes = findChildBoxes(initBytes, mvex.dataStart, mvex.end, 'trex');
        for (const trex of trexes) {
            if (trex.dataStart + 24 > trex.end) continue;
            const tId = view.getUint32(trex.dataStart + 4, false);
            if (tId === audioInfo.trackId) {
                audioInfo.defaultSampleDuration = view.getUint32(trex.dataStart + 12, false) || 1024;
                audioInfo.defaultSampleSize = view.getUint32(trex.dataStart + 16, false) || 0;
            }
        }
    }

    return audioInfo;
}

/**
 * 将 fMP4 (#EXT-X-MAP + .m4s) 视频分片打包为可播 MP4
 */
export function packageFmp4Video(initBytes, segmentBuffers) {
    const parts = [];
    if (initBytes && initBytes.length > 0) parts.push(initBytes);
    for (const seg of segmentBuffers) {
        if (seg && seg.length > 0) parts.push(seg);
    }
    return concatBytes(parts);
}

/**
 * 从 fMP4 分片提取音频轨并重新封装为标准 .m4a
 */
export function extractAudioFromFmp4(initBytes, segmentBuffers, { segmentRangeStartTime = 0, startTime = 0, endTime = 0 } = {}) {
    const audioInfo = parseFmp4InitAudioInfo(initBytes);
    if (!audioInfo) {
        throw new Error('NO_AUDIO_TRACK');
    }

    const rawAudioSamples = [];
    let fallbackDts = 0;

    for (const seg of segmentBuffers) {
        if (!(seg instanceof Uint8Array) || seg.length === 0) continue;
        const view = new DataView(seg.buffer, seg.byteOffset, seg.byteLength);
        const topBoxes = findChildBoxes(seg, 0, seg.length, null);

        let currentMoof = null;
        for (const b of topBoxes) {
            if (b.type === 'moof') {
                currentMoof = b;
                continue;
            }
            if (b.type === 'mdat' && currentMoof) {
                const trafs = findChildBoxes(seg, currentMoof.dataStart, currentMoof.end, 'traf');
                for (const traf of trafs) {
                    const tfhd = findChildBoxes(seg, traf.dataStart, traf.end, 'tfhd')[0];
                    if (!tfhd || tfhd.dataStart + 8 > tfhd.end) continue;
                    const tfhdFlags = ((seg[tfhd.dataStart + 1] << 16) | (seg[tfhd.dataStart + 2] << 8) | seg[tfhd.dataStart + 3]);
                    const trackId = view.getUint32(tfhd.dataStart + 4, false);
                    if (trackId !== audioInfo.trackId) continue;

                    let ptr = tfhd.dataStart + 8;
                    if (tfhdFlags & 0x000001) ptr += 8; // base_data_offset
                    if (tfhdFlags & 0x000002) ptr += 4; // sample_description_index
                    const defDur = (tfhdFlags & 0x000008) ? view.getUint32(ptr, false) : audioInfo.defaultSampleDuration;
                    if (tfhdFlags & 0x000008) ptr += 4;
                    const defSize = (tfhdFlags & 0x000010) ? view.getUint32(ptr, false) : audioInfo.defaultSampleSize;

                    const tfdt = findChildBoxes(seg, traf.dataStart, traf.end, 'tfdt')[0];
                    let baseDecodeTime = fallbackDts;
                    if (tfdt) {
                        const ver = seg[tfdt.dataStart];
                        if (ver === 1 && tfdt.dataStart + 12 <= tfdt.end) {
                            const hi = view.getUint32(tfdt.dataStart + 4, false);
                            const lo = view.getUint32(tfdt.dataStart + 8, false);
                            baseDecodeTime = hi * 4294967296 + lo;
                        } else if (tfdt.dataStart + 8 <= tfdt.end) {
                            baseDecodeTime = view.getUint32(tfdt.dataStart + 4, false);
                        }
                    }

                    const truns = findChildBoxes(seg, traf.dataStart, traf.end, 'trun');
                    for (const trun of truns) {
                        if (trun.dataStart + 8 > trun.end) continue;
                        const tFlags = ((seg[trun.dataStart + 1] << 16) | (seg[trun.dataStart + 2] << 8) | seg[trun.dataStart + 3]);
                        const sampleCount = view.getUint32(trun.dataStart + 4, false);
                        let tPtr = trun.dataStart + 8;
                        let dataOffset = currentMoof.dataStart - 8;
                        if (tFlags & 0x000001) {
                            dataOffset = (currentMoof.dataStart - 8) + view.getInt32(tPtr, false);
                            tPtr += 4;
                        } else {
                            dataOffset = b.dataStart;
                        }
                        if (tFlags & 0x000004) tPtr += 4; // first_sample_flags

                        let curOff = dataOffset;
                        let curDts = baseDecodeTime;
                        for (let sIdx = 0; sIdx < sampleCount; sIdx++) {
                            const dur = (tFlags & 0x000100) ? view.getUint32(tPtr, false) : defDur;
                            if (tFlags & 0x000100) tPtr += 4;
                            const size = (tFlags & 0x000200) ? view.getUint32(tPtr, false) : defSize;
                            if (tFlags & 0x000200) tPtr += 4;
                            if (tFlags & 0x000400) tPtr += 4; // sample_flags
                            if (tFlags & 0x000800) tPtr += 4; // sample_composition_time_offset

                            if (size > 0 && curOff >= 0 && curOff + size <= seg.length) {
                                const pts90k = Math.round((curDts * MOVIE_TIMESCALE) / audioInfo.timescale);
                                rawAudioSamples.push({
                                    pts: pts90k,
                                    dts: pts90k,
                                    data: seg.slice(curOff, curOff + size)
                                });
                            }
                            curOff += size;
                            curDts += dur;
                        }
                        baseDecodeTime = curDts;
                        fallbackDts = curDts;
                    }
                }
                currentMoof = null;
            }
        }
    }

    const trimmed = trimTracksToRange({
        audioSamples: rawAudioSamples,
        segmentRangeStartTime,
        startTime,
        endTime,
        mode: 'audio'
    });

    const data = muxMp4({
        audioSamples: trimmed.audioSamples,
        audioConfig: audioInfo.audioConfig,
        mode: 'audio'
    });

    return { data, durationSec: trimmed.durationSec };
}
