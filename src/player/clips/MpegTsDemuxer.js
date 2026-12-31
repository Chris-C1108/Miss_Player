/**
 * MPEG-TS / H.264 SPS / ADTS AAC 纯前端零依赖解复用器 (MpegTsDemuxer)
 *
 * 关键工程约束：
 * - 解析 33-bit PTS/DTS 一律采用无符号浮点乘法，严禁 JS 32-bit 位运算 (<< 22) 溢出变负数
 * - 支持自动跳过伪装 PNG/JPEG/GIF 图片头寻找真实 0x47 TS 同步字节
 * - 支持剥离 H.264 RBSP 防竞争字节 (00 00 03 -> 00 00) 并按 High profile 与裁剪参数精确计算宽高
 * - 支持跨分片 33-bit PTS 回绕与 DISCONTINUITY 连续时间基补偿
 */

const TS_PACKET_SIZE = 188;
const PTS_WRAP_MOD = 8589934592; // 2^33
const PTS_WRAP_HALF = 4294967296; // 2^32

export const AAC_SAMPLE_RATES = [
    96000, 88200, 64000, 48000, 44100, 32000, 24000,
    22050, 16000, 12000, 11025, 8000, 7350
];

const HIGH_PROFILE_IDS = new Set([100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135]);

/**
 * 扫描 MPEG-TS 同步字节 0x47（兼容伪装图片头，验证连续 +188 / +376 字节同步）
 * @param {Uint8Array} bytes
 * @returns {number} 起始偏移；未找到返回 -1
 */
export function findTsSyncOffset(bytes) {
    if (!(bytes instanceof Uint8Array) || bytes.length < TS_PACKET_SIZE) {
        return -1;
    }
    const len = bytes.length;
    for (let i = 0; i <= len - TS_PACKET_SIZE; i++) {
        if (bytes[i] !== 0x47) continue;
        const ok1 = (i + TS_PACKET_SIZE >= len) || bytes[i + TS_PACKET_SIZE] === 0x47;
        const ok2 = (i + TS_PACKET_SIZE * 2 >= len) || bytes[i + TS_PACKET_SIZE * 2] === 0x47;
        if (ok1 && ok2) {
            return i;
        }
    }
    return -1;
}

/**
 * 安全读取 33-bit MPEG-TS 时间戳 (90kHz)，杜绝 JS 有符号位溢出
 */
function readTimestamp90k(data, off) {
    if (off + 4 >= data.length) return null;
    const b0 = data[off];
    const b1 = data[off + 1];
    const b2 = data[off + 2];
    const b3 = data[off + 3];
    const b4 = data[off + 4];
    return (
        ((b0 & 0x0e) * 536870912) + // (b0[3:1]) * 2^29 === top3 * 2^30
        (b1 * 4194304) +            // b1 * 2^22
        ((b2 & 0xfe) * 16384) +     // (b2[7:1]) * 2^14 === bits[21:15] * 2^15
        (b3 * 128) +                // b3 * 2^7
        (b4 >>> 1)                  // bits[6:0]
    );
}

function concatUint8Arrays(chunks) {
    if (!chunks || chunks.length === 0) return new Uint8Array(0);
    if (chunks.length === 1) return chunks[0];
    let total = 0;
    for (const c of chunks) total += c.length;
    const out = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
        out.set(c, offset);
        offset += c.length;
    }
    return out;
}

/**
 * 去除 H.264 RBSP 防竞争字节 (00 00 03 xx -> 00 00 xx)
 */
function stripEmulationPrevention(bytes) {
    const out = [];
    let zeros = 0;
    for (let i = 0; i < bytes.length; i++) {
        const b = bytes[i];
        if (zeros === 2 && b === 0x03 && i + 1 < bytes.length && bytes[i + 1] <= 0x03) {
            zeros = 0;
            continue;
        }
        out.push(b);
        zeros = b === 0 ? zeros + 1 : 0;
    }
    return new Uint8Array(out);
}

class BitReader {
    constructor(bytes) {
        this.bytes = bytes;
        this.bitPos = 0;
        this.totalBits = bytes.length * 8;
    }

    readBit() {
        if (this.bitPos >= this.totalBits) return 0;
        const byteIdx = this.bitPos >>> 3;
        const bitIdx = 7 - (this.bitPos & 7);
        this.bitPos++;
        return (this.bytes[byteIdx] >>> bitIdx) & 1;
    }

    readBits(n) {
        let val = 0;
        for (let i = 0; i < n; i++) {
            val = val * 2 + this.readBit();
        }
        return val;
    }

    skipBits(n) {
        this.bitPos = Math.min(this.totalBits, this.bitPos + n);
    }

    readUE() {
        let leadingZeros = 0;
        while (this.bitPos < this.totalBits && this.readBit() === 0) {
            leadingZeros++;
            if (leadingZeros > 32) return 0;
        }
        if (leadingZeros === 0) return 0;
        return Math.pow(2, leadingZeros) - 1 + this.readBits(leadingZeros);
    }

    readSE() {
        const codeNum = this.readUE();
        return (codeNum & 1) ? ((codeNum + 1) >>> 1) : -(codeNum >>> 1);
    }
}

function skipScalingList(reader, size) {
    let lastScale = 8;
    let nextScale = 8;
    for (let j = 0; j < size; j++) {
        if (nextScale !== 0) {
            const deltaScale = reader.readSE();
            nextScale = (lastScale + deltaScale + 256) % 256;
        }
        lastScale = nextScale === 0 ? lastScale : nextScale;
    }
}

/**
 * 解析 H.264 SPS NALU，获取精确编码后裁剪分辨率与 profile/level
 * @param {Uint8Array} spsBytes - 含或不含 NAL 头字节 (0x67 / type 7)
 * @returns {{ width: number, height: number, profileIdc: number, levelIdc: number } | null}
 */
export function parseH264Sps(spsBytes) {
    if (!(spsBytes instanceof Uint8Array) || spsBytes.length < 4) {
        return null;
    }
    const payload = (spsBytes[0] & 0x1f) === 7 ? spsBytes.subarray(1) : spsBytes;
    const rbsp = stripEmulationPrevention(payload);
    if (rbsp.length < 3) return null;

    const reader = new BitReader(rbsp);
    const profileIdc = reader.readBits(8);
    reader.skipBits(8); // constraint_set flags + reserved_zero_2bits
    const levelIdc = reader.readBits(8);
    reader.readUE(); // seq_parameter_set_id

    let chromaFormatIdc = 1;
    let separateColourPlaneFlag = 0;
    if (HIGH_PROFILE_IDS.has(profileIdc)) {
        chromaFormatIdc = reader.readUE();
        if (chromaFormatIdc === 3) {
            separateColourPlaneFlag = reader.readBit();
        }
        reader.readUE(); // bit_depth_luma_minus8
        reader.readUE(); // bit_depth_chroma_minus8
        reader.skipBits(1); // qpprime_y_zero_transform_bypass_flag
        const seqScalingMatrixPresentFlag = reader.readBit();
        if (seqScalingMatrixPresentFlag) {
            const count = chromaFormatIdc !== 3 ? 8 : 12;
            for (let i = 0; i < count; i++) {
                if (reader.readBit()) {
                    skipScalingList(reader, i < 6 ? 16 : 64);
                }
            }
        }
    }

    reader.readUE(); // log2_max_frame_num_minus4
    const picOrderCntType = reader.readUE();
    if (picOrderCntType === 0) {
        reader.readUE(); // log2_max_pic_order_cnt_lsb_minus4
    } else if (picOrderCntType === 1) {
        reader.skipBits(1); // delta_pic_order_always_zero_flag
        reader.readSE(); // offset_for_non_ref_pic
        reader.readSE(); // offset_for_top_to_bottom_field
        const numRefFramesInPicOrderCntCycle = reader.readUE();
        for (let i = 0; i < numRefFramesInPicOrderCntCycle; i++) {
            reader.readSE();
        }
    }

    reader.readUE(); // max_num_ref_frames
    reader.skipBits(1); // gaps_in_frame_num_value_allowed_flag
    const picWidthInMbsMinus1 = reader.readUE();
    const picHeightInMapUnitsMinus1 = reader.readUE();
    const frameMbsOnlyFlag = reader.readBit();
    if (!frameMbsOnlyFlag) {
        reader.skipBits(1); // mb_adaptive_frame_field_flag
    }
    reader.skipBits(1); // direct_8x8_inference_flag

    let cropLeft = 0;
    let cropRight = 0;
    let cropTop = 0;
    let cropBottom = 0;
    const frameCroppingFlag = reader.readBit();
    if (frameCroppingFlag) {
        cropLeft = reader.readUE();
        cropRight = reader.readUE();
        cropTop = reader.readUE();
        cropBottom = reader.readUE();
    }

    const chromaArrayType = separateColourPlaneFlag ? 0 : chromaFormatIdc;
    let subWidthC = 1;
    let subHeightC = 1;
    if (chromaArrayType === 1) {
        subWidthC = 2;
        subHeightC = 2;
    } else if (chromaArrayType === 2) {
        subWidthC = 2;
        subHeightC = 1;
    }

    const cropUnitX = chromaArrayType === 0 ? 1 : subWidthC;
    const cropUnitY = chromaArrayType === 0 ? (2 - frameMbsOnlyFlag) : (subHeightC * (2 - frameMbsOnlyFlag));

    const codedWidth = (picWidthInMbsMinus1 + 1) * 16;
    const codedHeight = (2 - frameMbsOnlyFlag) * (picHeightInMapUnitsMinus1 + 1) * 16;
    const width = codedWidth - (cropLeft + cropRight) * cropUnitX;
    const height = codedHeight - (cropTop + cropBottom) * cropUnitY;

    if (width <= 0 || height <= 0) return null;
    return { width, height, profileIdc, levelIdc };
}

/**
 * 跳过 ID3v2 标签头（常见于 HLS 纯 AAC .aac 分片）
 */
function skipId3Tags(bytes) {
    let offset = 0;
    while (offset + 10 <= bytes.length) {
        if (bytes[offset] === 0x49 && bytes[offset + 1] === 0x44 && bytes[offset + 2] === 0x33) {
            const size =
                ((bytes[offset + 6] & 0x7f) << 21) |
                ((bytes[offset + 7] & 0x7f) << 14) |
                ((bytes[offset + 8] & 0x7f) << 7) |
                (bytes[offset + 9] & 0x7f);
            const hasFooter = (bytes[offset + 5] & 0x10) !== 0;
            const next = offset + 10 + size + (hasFooter ? 10 : 0);
            if (next <= bytes.length && next > offset) {
                offset = next;
                continue;
            }
        }
        break;
    }
    return offset;
}

/**
 * 提取 ADTS AAC 裸帧与音频配置
 * @param {Uint8Array} bytes
 * @param {number} [basePts90k=0]
 * @returns {{ frames: Array<{ pts: number, dts: number, data: Uint8Array }>, audioConfig: { objectType: number, freqIndex: number, sampleRate: number, channelConfig: number } | null, remainder: Uint8Array }}
 */
export function extractAdtsFrames(bytes, basePts90k = 0) {
    const frames = [];
    let audioConfig = null;
    if (!(bytes instanceof Uint8Array) || bytes.length < 7) {
        return { frames, audioConfig, remainder: bytes || new Uint8Array(0) };
    }

    let pos = skipId3Tags(bytes);
    const len = bytes.length;
    let frameIdx = 0;

    while (pos + 7 <= len) {
        if (bytes[pos] !== 0xff || (bytes[pos + 1] & 0xf6) !== 0xf0) {
            pos++;
            continue;
        }

        const headerLen = (bytes[pos + 1] & 0x01) === 0 ? 9 : 7;
        if (pos + headerLen > len) {
            break;
        }

        const profile = (bytes[pos + 2] >>> 6) & 0x03;
        const objectType = profile + 1;
        const freqIndex = (bytes[pos + 2] >>> 2) & 0x0f;
        const sampleRate = AAC_SAMPLE_RATES[freqIndex];
        const channelConfig = ((bytes[pos + 2] & 0x01) << 2) | ((bytes[pos + 3] >>> 6) & 0x03);
        const frameLen =
            ((bytes[pos + 3] & 0x03) << 11) |
            (bytes[pos + 4] << 3) |
            ((bytes[pos + 5] >>> 5) & 0x07);

        if (!sampleRate || frameLen < headerLen) {
            pos++;
            continue;
        }

        if (pos + frameLen > len) {
            // 不完整尾帧，保留给下次拼接
            break;
        }

        if (!audioConfig) {
            audioConfig = { objectType, freqIndex, sampleRate, channelConfig };
        }

        const payload = bytes.slice(pos + headerLen, pos + frameLen);
        const pts = basePts90k + Math.round((frameIdx * 1024 * 90000) / sampleRate);
        frames.push({ pts, dts: pts, data: payload });

        pos += frameLen;
        frameIdx++;
    }

    const remainder = pos < len && (len - pos) < 4096 && bytes[pos] === 0xff
        ? bytes.slice(pos)
        : new Uint8Array(0);

    return { frames, audioConfig, remainder };
}

/**
 * 拆分 Annex-B 字节流为单个 NALU（不含起始码 00 00 01 / 00 00 00 01）
 */
function splitAnnexBNalus(data) {
    const nalus = [];
    const len = data.length;
    let i = 0;
    let start = -1;

    while (i < len - 2) {
        let startCodeLen = 0;
        if (data[i] === 0 && data[i + 1] === 0) {
            if (data[i + 2] === 1) {
                startCodeLen = 3;
            } else if (i + 3 < len && data[i + 2] === 0 && data[i + 3] === 1) {
                startCodeLen = 4;
            }
        }
        if (startCodeLen > 0) {
            if (start !== -1 && i > start) {
                nalus.push(data.subarray(start, i));
            }
            start = i + startCodeLen;
            i = start;
            continue;
        }
        i++;
    }

    if (start !== -1 && start < len) {
        nalus.push(data.subarray(start, len));
    }
    return nalus;
}

function nalusToAvccSample(nalus) {
    if (nalus.length === 0) return null;
    let totalLen = 0;
    for (const n of nalus) totalLen += 4 + n.length;
    const out = new Uint8Array(totalLen);
    const view = new DataView(out.buffer);
    let offset = 0;
    for (const n of nalus) {
        view.setUint32(offset, n.length, false);
        offset += 4;
        out.set(n, offset);
        offset += n.length;
    }
    return out;
}

/**
 * 创建跨分片复用的解复用器状态
 */
export function createDemuxState() {
    return {
        pmtPid: -1,
        videoPid: -1,
        audioPid: -1,
        videoStreamType: 0,
        audioStreamType: 0,
        unsupportedVideoCodec: null,
        sps: null,
        pps: null,
        videoWidth: 0,
        videoHeight: 0,
        audioConfig: null,
        ptsOffset90k: 0,
        lastVideoPtsRaw: null,
        lastAudioPtsRaw: null,
        lastVideoPts: null,
        lastAudioPts: null,
        audioCarry: new Uint8Array(0),
        nextDiscontinuity: false,
        _discontinuityAlignedInSeg: false
    };
}

function mapTimestamp(state, rawTs, kind) {
    if (rawTs === null || !Number.isFinite(rawTs)) return null;

    if (state.nextDiscontinuity && !state._discontinuityAlignedInSeg) {
        const prevMax = Math.max(
            state.lastVideoPts !== null ? state.lastVideoPts : 0,
            state.lastAudioPts !== null ? state.lastAudioPts : 0
        );
        if (prevMax > 0) {
            state.ptsOffset90k = prevMax + 3000 - rawTs;
        }
        state._discontinuityAlignedInSeg = true;
    } else {
        const lastRaw = kind === 'video' ? state.lastVideoPtsRaw : state.lastAudioPtsRaw;
        if (lastRaw !== null && rawTs < lastRaw - PTS_WRAP_HALF) {
            state.ptsOffset90k += PTS_WRAP_MOD;
        }
    }

    const mapped = rawTs + state.ptsOffset90k;
    if (kind === 'video') {
        state.lastVideoPtsRaw = rawTs;
        if (state.lastVideoPts === null || mapped > state.lastVideoPts) {
            state.lastVideoPts = mapped;
        }
    } else {
        state.lastAudioPtsRaw = rawTs;
        if (state.lastAudioPts === null || mapped > state.lastAudioPts) {
            state.lastAudioPts = mapped;
        }
    }
    return mapped;
}

function parsePesPacket(pesBytes) {
    if (pesBytes.length < 9) return null;
    if (pesBytes[0] !== 0x00 || pesBytes[1] !== 0x00 || pesBytes[2] !== 0x01) return null;
    const flags2 = pesBytes[7];
    const headerDataLen = pesBytes[8];
    const payloadStart = 9 + headerDataLen;
    if (payloadStart > pesBytes.length) return null;

    const ptsDtsFlags = (flags2 >>> 6) & 0x03;
    let pts = null;
    let dts = null;
    if (ptsDtsFlags === 2 && pesBytes.length >= 14) {
        pts = readTimestamp90k(pesBytes, 9);
        dts = pts;
    } else if (ptsDtsFlags === 3 && pesBytes.length >= 19) {
        pts = readTimestamp90k(pesBytes, 9);
        dts = readTimestamp90k(pesBytes, 14);
    }

    return {
        pts,
        dts,
        payload: pesBytes.subarray(payloadStart)
    };
}

/**
 * 解复用单个 MPEG-TS 分片
 * @param {Uint8Array} bytes - 分片原始字节（可含伪装图片头）
 * @param {ReturnType<typeof createDemuxState>|null} [state]
 */
export function demuxMpegTsSegment(bytes, state = null) {
    const ctx = state || createDemuxState();
    ctx._discontinuityAlignedInSeg = false;

    const videoSamples = [];
    const audioSamples = [];

    const syncOffset = findTsSyncOffset(bytes);
    if (syncOffset < 0) {
        return {
            foundSync: false,
            videoSamples,
            audioSamples,
            state: ctx,
            unsupportedVideoCodec: ctx.unsupportedVideoCodec
        };
    }

    const pesChunks = new Map(); // pid -> Uint8Array[]

    const flushPid = (pid) => {
        const chunks = pesChunks.get(pid);
        if (!chunks || chunks.length === 0) return;
        pesChunks.delete(pid);
        const fullPes = concatUint8Arrays(chunks);
        const parsed = parsePesPacket(fullPes);
        if (!parsed || parsed.payload.length === 0) return;

        if (pid === ctx.videoPid) {
            const nalus = splitAnnexBNalus(parsed.payload);
            const kept = [];
            let isKeyframe = false;

            // 先提取 SPS/PPS 参数集，避免无 PTS 的参数集 PES 被提前丢弃
            for (const nalu of nalus) {
                if (nalu.length === 0) continue;
                const naluType = nalu[0] & 0x1f;
                if (naluType === 9 || naluType === 12) continue; // 跳过 AUD / Filler
                if (naluType === 7) {
                    if (!ctx.sps) {
                        ctx.sps = new Uint8Array(nalu);
                        const dims = parseH264Sps(ctx.sps);
                        if (dims) {
                            ctx.videoWidth = dims.width;
                            ctx.videoHeight = dims.height;
                        }
                    }
                    continue;
                }
                if (naluType === 8) {
                    if (!ctx.pps) {
                        ctx.pps = new Uint8Array(nalu);
                    }
                    continue;
                }
                if (naluType === 5) {
                    isKeyframe = true;
                }
                kept.push(nalu);
            }

            if (kept.length > 0) {
                const mappedPts = mapTimestamp(ctx, parsed.pts, 'video');
                const mappedDts = parsed.dts !== null ? (parsed.dts + ctx.ptsOffset90k) : mappedPts;
                if (mappedPts === null) return;
                const avccData = nalusToAvccSample(kept);
                if (avccData) {
                    videoSamples.push({
                        pts: mappedPts,
                        dts: mappedDts !== null ? mappedDts : mappedPts,
                        data: avccData,
                        isKeyframe
                    });
                }
            }
        } else if (pid === ctx.audioPid) {
            const mappedPts = mapTimestamp(ctx, parsed.pts, 'audio');
            const inputBytes = ctx.audioCarry.length > 0
                ? concatUint8Arrays([ctx.audioCarry, parsed.payload])
                : parsed.payload;
            const res = extractAdtsFrames(inputBytes, mappedPts !== null ? mappedPts : (ctx.lastAudioPts || 0));
            ctx.audioCarry = res.remainder;
            if (res.audioConfig && !ctx.audioConfig) {
                ctx.audioConfig = res.audioConfig;
            }
            for (const f of res.frames) {
                if (ctx.lastAudioPts === null || f.pts > ctx.lastAudioPts) {
                    ctx.lastAudioPts = f.pts;
                }
                audioSamples.push(f);
            }
        }
    };

    const len = bytes.length;

    // 轻量预扫描 PAT/PMT，避免分片开头在首个 PAT/PMT 之前出现的视频/音频包被丢弃
    if (ctx.videoPid === -1 && ctx.audioPid === -1) {
        let scanPmtPid = ctx.pmtPid;
        for (let pos = syncOffset; pos + TS_PACKET_SIZE <= len; pos += TS_PACKET_SIZE) {
            if (bytes[pos] !== 0x47) continue;
            const pusi = (bytes[pos + 1] & 0x40) !== 0;
            if (!pusi) continue;
            const pid = ((bytes[pos + 1] & 0x1f) << 8) | bytes[pos + 2];
            const afc = (bytes[pos + 3] >>> 4) & 0x03;
            if (afc === 0 || afc === 2) continue;
            let pStart = pos + 4;
            if (afc === 3) pStart = pos + 5 + bytes[pos + 4];
            if (pStart >= pos + TS_PACKET_SIZE) continue;
            const payload = bytes.subarray(pStart, pos + TS_PACKET_SIZE);

            if (pid === 0x0000 && scanPmtPid === -1) {
                const pointer = payload[0];
                const sec = payload.subarray(1 + pointer);
                if (sec.length >= 8 && sec[0] === 0x00) {
                    const sectionLen = ((sec[1] & 0x0f) << 8) | sec[2];
                    const end = Math.min(sec.length, 3 + sectionLen - 4);
                    for (let i = 8; i + 4 <= end; i += 4) {
                        const progNum = (sec[i] << 8) | sec[i + 1];
                        if (progNum !== 0) {
                            scanPmtPid = ((sec[i + 2] & 0x1f) << 8) | sec[i + 3];
                            ctx.pmtPid = scanPmtPid;
                            break;
                        }
                    }
                }
            } else if (scanPmtPid !== -1 && pid === scanPmtPid) {
                const pointer = payload[0];
                const sec = payload.subarray(1 + pointer);
                if (sec.length >= 12 && sec[0] === 0x02) {
                    const sectionLen = ((sec[1] & 0x0f) << 8) | sec[2];
                    const progInfoLen = ((sec[10] & 0x0f) << 8) | sec[11];
                    const end = Math.min(sec.length, 3 + sectionLen - 4);
                    let i = 12 + progInfoLen;
                    while (i + 5 <= end) {
                        const streamType = sec[i];
                        const esPid = ((sec[i + 1] & 0x1f) << 8) | sec[i + 2];
                        const esInfoLen = ((sec[i + 3] & 0x0f) << 8) | sec[i + 4];
                        if (streamType === 0x1b && ctx.videoPid === -1) {
                            ctx.videoPid = esPid;
                            ctx.videoStreamType = streamType;
                        } else if (streamType === 0x24 && ctx.videoPid === -1) {
                            ctx.unsupportedVideoCodec = 'hevc';
                        } else if (streamType === 0x0f && ctx.audioPid === -1) {
                            ctx.audioPid = esPid;
                            ctx.audioStreamType = streamType;
                        }
                        i += 5 + esInfoLen;
                    }
                    if (ctx.videoPid !== -1 || ctx.audioPid !== -1) break;
                }
            }
        }
    }

    for (let pos = syncOffset; pos + TS_PACKET_SIZE <= len; pos += TS_PACKET_SIZE) {
        if (bytes[pos] !== 0x47) continue;

        const pusi = (bytes[pos + 1] & 0x40) !== 0;
        const pid = ((bytes[pos + 1] & 0x1f) << 8) | bytes[pos + 2];
        const afc = (bytes[pos + 3] >>> 4) & 0x03;

        if (afc === 0 || afc === 2) continue; // 无载荷

        let payloadStart = pos + 4;
        if (afc === 3) {
            const adaptLen = bytes[pos + 4];
            payloadStart = pos + 5 + adaptLen;
        }
        const packetEnd = pos + TS_PACKET_SIZE;
        if (payloadStart >= packetEnd) continue;

        const payload = bytes.subarray(payloadStart, packetEnd);

        // PAT
        if (pid === 0x0000) {
            if (!pusi) continue;
            const pointer = payload[0];
            const sec = payload.subarray(1 + pointer);
            if (sec.length < 8 || sec[0] !== 0x00) continue;
            const sectionLen = ((sec[1] & 0x0f) << 8) | sec[2];
            const end = Math.min(sec.length, 3 + sectionLen - 4);
            for (let i = 8; i + 4 <= end; i += 4) {
                const progNum = (sec[i] << 8) | sec[i + 1];
                if (progNum !== 0) {
                    ctx.pmtPid = ((sec[i + 2] & 0x1f) << 8) | sec[i + 3];
                    break;
                }
            }
            continue;
        }

        // PMT
        if (ctx.pmtPid !== -1 && pid === ctx.pmtPid) {
            if (!pusi) continue;
            const pointer = payload[0];
            const sec = payload.subarray(1 + pointer);
            if (sec.length < 12 || sec[0] !== 0x02) continue;
            const sectionLen = ((sec[1] & 0x0f) << 8) | sec[2];
            const progInfoLen = ((sec[10] & 0x0f) << 8) | sec[11];
            const end = Math.min(sec.length, 3 + sectionLen - 4);
            let i = 12 + progInfoLen;
            while (i + 5 <= end) {
                const streamType = sec[i];
                const esPid = ((sec[i + 1] & 0x1f) << 8) | sec[i + 2];
                const esInfoLen = ((sec[i + 3] & 0x0f) << 8) | sec[i + 4];
                if (streamType === 0x1b && ctx.videoPid === -1) {
                    ctx.videoPid = esPid;
                    ctx.videoStreamType = streamType;
                } else if (streamType === 0x24 && ctx.videoPid === -1) {
                    ctx.unsupportedVideoCodec = 'hevc';
                } else if (streamType === 0x0f && ctx.audioPid === -1) {
                    ctx.audioPid = esPid;
                    ctx.audioStreamType = streamType;
                }
                i += 5 + esInfoLen;
            }
            continue;
        }

        if (pid === ctx.videoPid || pid === ctx.audioPid) {
            if (pusi) {
                flushPid(pid);
                pesChunks.set(pid, [payload]);
            } else {
                const existing = pesChunks.get(pid);
                if (existing) existing.push(payload);
            }
        }
    }

    if (ctx.videoPid !== -1) flushPid(ctx.videoPid);
    if (ctx.audioPid !== -1) flushPid(ctx.audioPid);
    ctx.nextDiscontinuity = false;

    return {
        foundSync: true,
        videoSamples,
        audioSamples,
        state: ctx,
        unsupportedVideoCodec: ctx.videoPid === -1 ? ctx.unsupportedVideoCodec : null
    };
}
