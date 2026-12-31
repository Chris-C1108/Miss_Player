import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';

import {
    resolveHlsSource,
    parseMasterPlaylist,
    selectBestVariant,
    parseMediaPlaylist,
    selectSegmentsForRange
} from '../src/player/clips/HlsPlaylistParser.js';
import {
    findTsSyncOffset,
    demuxMpegTsSegment
} from '../src/player/clips/MpegTsDemuxer.js';
import {
    HlsClipDownloader,
    buildClipFilename,
    formatBytes,
    formatClipDuration
} from '../src/player/clips/HlsClipDownloader.js';
import {
    decryptAes128CbcPure,
    decodeDataUriBytes,
    stripPngOuterWrapper
} from '../src/player/clips/Aes128Cbc.js';

console.log('🧪 开始执行区间胶囊 HLS 片段下载与方案 B 手势仲裁测试...');

function hasBinary(bin) {
    const res = spawnSync('which', [bin], { stdio: 'ignore' });
    return res.status === 0;
}

function runFfprobeJson(filePath) {
    const out = execFileSync('ffprobe', [
        '-v', 'error',
        '-show_format',
        '-show_streams',
        '-of', 'json',
        filePath
    ], { encoding: 'utf8' });
    return JSON.parse(out);
}

function assertCleanFfmpegDecode(filePath) {
    const res = spawnSync('ffmpeg', ['-v', 'error', '-i', filePath, '-f', 'null', '-'], { encoding: 'utf8' });
    assert.equal(res.status, 0, `ffmpeg 解码失败 (${filePath}): ${res.stderr}`);
    assert.equal((res.stderr || '').trim(), '', `ffmpeg 解码产生警告/错误 (${filePath}): ${res.stderr}`);
}

// ------------------------------------------------------------------
// 1. HlsPlaylistParser & 源探测单测
// ------------------------------------------------------------------
console.log('▶ 1. 验证 Master/Media 清单解析、加密识别与区间筛选...');

const masterText = `#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud-main",NAME="Main",DEFAULT=YES,AUTOSELECT=YES,URI="audio/main.m3u8"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud-main",NAME="Alt",DEFAULT=NO,AUTOSELECT=NO,URI="audio/alt.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=1200000,RESOLUTION=854x480,CODECS="avc1.4d401f,mp4a.40.2",AUDIO="aud-main"
480p/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=2800000,RESOLUTION=1280x720,CODECS="avc1.640028,mp4a.40.2",AUDIO="aud-main"
720p/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080,CODECS="avc1.640028,mp4a.40.2",AUDIO="aud-main"
1080p/index.m3u8
`;

const parsedMaster = parseMasterPlaylist(masterText, 'https://cdn.example.com/v/master.m3u8');
assert.equal(parsedMaster.isMaster, true);
assert.equal(parsedMaster.variants.length, 3);
assert.equal(parsedMaster.variants[1].codecs, 'avc1.640028,mp4a.40.2');
assert.equal(parsedMaster.variants[1].url, 'https://cdn.example.com/v/720p/index.m3u8');

const best720 = selectBestVariant(parsedMaster, { preferredHeight: 720 });
assert.equal(best720.height, 720);
assert.equal(best720.audioPlaylistUrl, 'https://cdn.example.com/v/audio/main.m3u8');

const bestMax = selectBestVariant(parsedMaster);
assert.equal(bestMax.height, 1080);

const mediaText = `#EXTM3U
#EXT-X-TARGETDURATION:4
#EXT-X-MEDIA-SEQUENCE:10
#EXT-X-KEY:METHOD=AES-128,URI="enc.key",IV=0x00000000000000000000000000000005
#EXTINF:2.0,
seg0.ts
#EXT-X-KEY:METHOD=NONE
#EXT-X-DISCONTINUITY
#EXT-X-BYTERANGE:1024@0
#EXTINF:3.5,
all.ts
#EXT-X-BYTERANGE:2048
#EXTINF:2.5,
all.ts
#EXT-X-ENDLIST
`;

const parsedMedia = parseMediaPlaylist(mediaText, 'https://cdn.example.com/v/720p/index.m3u8');
assert.equal(parsedMedia.isMedia, true);
assert.equal(parsedMedia.unsupportedEncryption, false);
assert.equal(parsedMedia.hasDiscontinuity, true);
assert.equal(parsedMedia.segments.length, 3);
assert.equal(parsedMedia.segments[0].mediaSequence, 10);
assert.equal(parsedMedia.segments[0].key?.method, 'AES-128');
assert.equal(parsedMedia.segments[0].key?.url, 'https://cdn.example.com/v/720p/enc.key');
assert.equal(parsedMedia.segments[0].key?.iv?.[15], 5);
assert.equal(parsedMedia.segments[1].key, null);
assert.equal(parsedMedia.segments[1].discontinuity, true);
assert.deepEqual(parsedMedia.segments[1].byteRange, { length: 1024, offset: 0 });
assert.deepEqual(parsedMedia.segments[2].byteRange, { length: 2048, offset: 1024 });

const rangeRes = selectSegmentsForRange(parsedMedia.segments, 2.2, 5.4);
assert.deepEqual(rangeRes.selected.map((s) => s.index), [1]);
assert.equal(rangeRes.rangeStartTime, 2.0);
assert.equal(rangeRes.rangeEndTime, 5.5);

const rangeBoundary = selectSegmentsForRange(parsedMedia.segments, 1.5, 5.6);
assert.deepEqual(rangeBoundary.selected.map((s) => s.index), [0, 1, 2]);

const drmMedia = parseMediaPlaylist(`#EXTM3U
#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://drm.example.com/k"
#EXTINF:4.0,
seg.ts
`, 'https://cdn.example.com/drm.m3u8');
assert.equal(drmMedia.unsupportedEncryption, true);

const fmp4Media = parseMediaPlaylist(`#EXTM3U
#EXT-X-MAP:URI="init.mp4",BYTERANGE="720@0"
#EXTINF:2.0,
seg0.m4s
`, 'https://cdn.example.com/fmp4/index.m3u8');
assert.equal(fmp4Media.hasFmp4Map, true);
assert.deepEqual(fmp4Media.segments[0].map, {
    url: 'https://cdn.example.com/fmp4/init.mp4',
    byteRange: { length: 720, offset: 0 }
});

// 源探测优先级
const hlsSrc = resolveHlsSource({
    videoHeight: 720,
    currentSrc: 'blob:https://example.com/abc',
    hls: {
        url: 'https://cdn.example.com/master.m3u8',
        currentLevel: 0,
        levels: [{ url: ['https://cdn.example.com/720p.m3u8'] }]
    }
});
assert.equal(hlsSrc.ok, true);
assert.equal(hlsSrc.source, 'hls.js');
assert.equal(hlsSrc.url, 'https://cdn.example.com/720p.m3u8');
assert.equal(hlsSrc.masterUrl, 'https://cdn.example.com/master.m3u8');

const videoSrc = resolveHlsSource({
    currentSrc: 'https://cdn.example.com/live/playlist.m3u8',
    videoHeight: 0
});
assert.equal(videoSrc.ok, true);
assert.equal(videoSrc.source, 'video');

const sniffSrc = resolveHlsSource(
    { currentSrc: 'blob:https://example.com/x' },
    { sniffedStreams: [{ url: 'https://cdn.example.com/a/index.m3u8', type: 'hls' }] }
);
assert.equal(sniffSrc.ok, true);
assert.equal(sniffSrc.source, 'sniffer');

const nonHlsSrc = resolveHlsSource(
    { currentSrc: 'https://cdn.example.com/file.mp4' },
    { sniffedStreams: [{ url: 'https://cdn.example.com/file.mp4', type: 'mp4' }] }
);
assert.equal(nonHlsSrc.ok, false);
assert.equal(nonHlsSrc.code, 'NON_HLS_STREAM');

// 双 #EXT-X-KEY（AES-128 与并行 SAMPLE-AES/skd:// 任意顺序共存）不得误报 DRM
const dualKeyAesFirst = parseMediaPlaylist(`#EXTM3U
#EXT-X-KEY:METHOD=AES-128,URI="enc.key"
#EXT-X-KEY:METHOD=SAMPLE-AES,KEYFORMAT="com.apple.streamingkeydelivery",URI="skd://drm.example.com/k"
#EXTINF:2.0,
seg0.ts
`, 'https://cdn.example.com/dual/index.m3u8');
assert.equal(dualKeyAesFirst.unsupportedEncryption, false);
assert.equal(dualKeyAesFirst.segments[0].key?.method, 'AES-128');
assert.equal(dualKeyAesFirst.segments[0].key?.url, 'https://cdn.example.com/dual/enc.key');

const dualKeyDrmFirst = parseMediaPlaylist(`#EXTM3U
#EXT-X-KEY:METHOD=SAMPLE-AES,KEYFORMAT="com.apple.streamingkeydelivery",URI="skd://drm.example.com/k"
#EXT-X-KEY:METHOD=AES-128,URI="enc.key"
#EXTINF:2.0,
seg0.ts
`, 'https://cdn.example.com/dual/index.m3u8');
assert.equal(dualKeyDrmFirst.unsupportedEncryption, false);
assert.equal(dualKeyDrmFirst.segments[0].key?.method, 'AES-128');

// 过滤噪音 URL（manifest.json / 图片）并降权预览流
const noisySniff = resolveHlsSource(
    { currentSrc: 'blob:https://example.com/video' },
    {
        sniffedStreams: [
            { url: 'https://cdn.example.com/full/index.m3u8', type: 'hls' },
            { url: 'https://cdn.example.com/preview/trailer.m3u8', type: 'hls' },
            { url: 'https://site.example.com/manifest.json', type: 'media' }
        ]
    }
);
assert.equal(noisySniff.ok, true);
assert.equal(noisySniff.candidates.some((u) => u.endsWith('.json')), false, '必须过滤 manifest.json');
assert.equal(noisySniff.url, 'https://cdn.example.com/full/index.m3u8', '正片流应排在 preview 流之前');

// 纯 JS AES-128-CBC 逐字节一致性验证
for (const size of [1, 15, 16, 31, 188, 376, 1024]) {
    const k = crypto.randomBytes(16);
    const iv = crypto.randomBytes(16);
    const plain = crypto.randomBytes(size);
    const cipher = crypto.createCipheriv('aes-128-cbc', k, iv);
    const ct = Buffer.concat([cipher.update(plain), cipher.final()]);
    const decrypted = decryptAes128CbcPure(new Uint8Array(ct), new Uint8Array(k), new Uint8Array(iv));
    assert.deepEqual(Buffer.from(decrypted), plain, `AES-128-CBC 纯 JS 解密应与 Node crypto 逐字节一致 (len=${size})`);
}
const sampleKey = crypto.randomBytes(16);
const dataUriKey = `data:application/octet-stream;base64,${sampleKey.toString('base64')}`;
assert.deepEqual(Buffer.from(decodeDataUriBytes(dataUriKey)), sampleKey);

assert.equal(buildClipFilename({ avcode: 'SSIS 001/A', startTime: 80, endTime: 115, mode: 'video' }), 'SSIS_001_A_01m20s-01m55s.mp4');
assert.equal(buildClipFilename({ avcode: 'SSIS-001', startTime: 3665, endTime: 3720, mode: 'audio' }), 'SSIS-001_01h01m05s-01h02m00s.m4a');
assert.equal(formatBytes(1536), '1.5 KB');
assert.equal(formatClipDuration(95), '01:35');

console.log('✅ 1. Playlist 解析、加密/ByteRange/fMP4 元数据与源探测全部通过');

// ------------------------------------------------------------------
// 2. 真实 FFmpeg 媒体流端到端解复用 + 重封装 + 解码验证
// ------------------------------------------------------------------
if (hasBinary('ffmpeg') && hasBinary('ffprobe')) {
    console.log('▶ 2. 执行真实 FFmpeg (H.264 含 B 帧 + AAC 48kHz) HLS 端到端验证...');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mp-clip-test-'));
    try {
        const tsDir = path.join(tmpDir, 'ts');
        const fmp4Dir = path.join(tmpDir, 'fmp4');
        fs.mkdirSync(tsDir, { recursive: true });
        fs.mkdirSync(fmp4Dir, { recursive: true });

        // 生成 12s H.264 (含 B 帧 -bf 2) + AAC 48kHz 立体声 MPEG-TS HLS (2s 切片)
        execFileSync('ffmpeg', [
            '-y', '-loglevel', 'error',
            '-f', 'lavfi', '-i', 'testsrc=duration=12:size=320x240:rate=25',
            '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=12',
            '-ac', '2',
            '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
            '-bf', '2', '-g', '25', '-keyint_min', '25', '-sc_threshold', '0',
            '-c:a', 'aac', '-b:a', '96k', '-ar', '48000',
            '-f', 'hls', '-hls_time', '2', '-hls_list_size', '0',
            '-hls_segment_filename', path.join(tsDir, 'seg%02d.ts'),
            path.join(tsDir, 'index.m3u8')
        ]);

        const baseTsUrl = 'https://local.test/ts/index.m3u8';
        const tsPlaylist = fs.readFileSync(path.join(tsDir, 'index.m3u8'), 'utf8');
        const tsFiles = new Map();
        for (const f of fs.readdirSync(tsDir)) {
            if (f.endsWith('.ts')) {
                tsFiles.set(`https://local.test/ts/${f}`, new Uint8Array(fs.readFileSync(path.join(tsDir, f))));
            }
        }

        // 2A. 普通 TS -> 视频 MP4 & 音频 M4A
        const tsDownloader = new HlsClipDownloader({
            fetchText: async (url) => {
                if (url === baseTsUrl) return tsPlaylist;
                throw new Error(`Unexpected text URL: ${url}`);
            },
            fetchBinary: async (url) => {
                const buf = tsFiles.get(url);
                if (!buf) throw new Error(`Missing segment: ${url}`);
                return buf;
            }
        });

        const videoRes = await tsDownloader.download({
            source: baseTsUrl,
            startTime: 2.5,
            endTime: 8.2,
            mode: 'video',
            avcode: 'TEST-001'
        });
        const videoOutPath = path.join(tmpDir, 'out_ts.mp4');
        fs.writeFileSync(videoOutPath, videoRes.data);
        const vProbe = runFfprobeJson(videoOutPath);
        const vStream = vProbe.streams.find((s) => s.codec_type === 'video');
        const aStream = vProbe.streams.find((s) => s.codec_type === 'audio');
        assert.ok(vStream, 'MP4 必须包含视频轨');
        assert.ok(aStream, 'MP4 必须包含音频轨');
        assert.equal(vStream.codec_name, 'h264');
        assert.equal(vStream.width, 320);
        assert.equal(vStream.height, 240);
        assert.equal(aStream.codec_name, 'aac');
        assert.equal(Number(aStream.sample_rate), 48000);
        assertCleanFfmpegDecode(videoOutPath);
        console.log(`   ✅ 2A. 普通 TS -> MP4 验证通过 (${Number(vProbe.format.duration).toFixed(2)}s, ${videoRes.sizeBytes}B, 零解码错误)`);

        const audioRes = await tsDownloader.download({
            source: baseTsUrl,
            startTime: 2.5,
            endTime: 8.2,
            mode: 'audio',
            avcode: 'TEST-001'
        });
        const audioOutPath = path.join(tmpDir, 'out_ts.m4a');
        fs.writeFileSync(audioOutPath, audioRes.data);
        const aProbe = runFfprobeJson(audioOutPath);
        assert.equal(aProbe.streams.length, 1, 'M4A 应仅包含单音频轨');
        assert.equal(aProbe.streams[0].codec_name, 'aac');
        const aDur = Number(aProbe.format.duration);
        assert.ok(aDur >= 5.5 && aDur <= 5.9, `M4A 时长应精确落在 5.7s ± 0.2s，实际 ${aDur.toFixed(3)}s`);
        assertCleanFfmpegDecode(audioOutPath);
        console.log(`   ✅ 2B. 普通 TS -> M4A 精确裁剪验证通过 (${aDur.toFixed(3)}s, 零解码错误)`);

        // 2C. 伪装 PNG 头部 TS 分片
        const fakePngHeader = new Uint8Array(64);
        fakePngHeader.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
        const disguisedDownloader = new HlsClipDownloader({
            fetchText: async () => tsPlaylist,
            fetchBinary: async (url) => {
                const raw = tsFiles.get(url);
                const merged = new Uint8Array(fakePngHeader.length + raw.length);
                merged.set(fakePngHeader, 0);
                merged.set(raw, fakePngHeader.length);
                return merged;
            }
        });
        const firstRaw = tsFiles.values().next().value;
        const disguisedSample = new Uint8Array(fakePngHeader.length + firstRaw.length);
        disguisedSample.set(fakePngHeader, 0);
        disguisedSample.set(firstRaw, fakePngHeader.length);
        assert.equal(findTsSyncOffset(disguisedSample), 64, '应跳过 64 字节伪装 PNG 头找到 0x47');
        assert.equal(demuxMpegTsSegment(disguisedSample).foundSync, true);

        const pngVideoRes = await disguisedDownloader.download({
            source: baseTsUrl,
            startTime: 2.5,
            endTime: 8.2,
            mode: 'video',
            avcode: 'PNG-001'
        });
        const pngOutPath = path.join(tmpDir, 'out_png.mp4');
        fs.writeFileSync(pngOutPath, pngVideoRes.data);
        assertCleanFfmpegDecode(pngOutPath);
        console.log('   ✅ 2C. 伪装 PNG 头 TS -> MP4 验证通过');

        // 2D. AES-128 CBC 加密 TS 分片（验证默认 mediaSequence IV）
        const aesKey = crypto.randomBytes(16);
        const keyUrl = 'https://local.test/enc/video.key';
        const encBaseUrl = 'https://local.test/enc/index.m3u8';
        const encPlaylist = `#EXTM3U
#EXT-X-TARGETDURATION:2
#EXT-X-MEDIA-SEQUENCE:7
#EXT-X-KEY:METHOD=AES-128,URI="video.key"
` + tsPlaylist.split('\n').filter((l) => l.startsWith('#EXTINF:') || l.endsWith('.ts')).join('\n') + '\n#EXT-X-ENDLIST\n';

        const encMedia = parseMediaPlaylist(encPlaylist, encBaseUrl);
        const encSegments = new Map();
        for (const seg of encMedia.segments) {
            const plain = tsFiles.get(`https://local.test/ts/${path.basename(seg.url)}`);
            const iv = Buffer.alloc(16, 0);
            iv.writeUInt32BE(seg.mediaSequence, 12);
            const cipher = crypto.createCipheriv('aes-128-cbc', aesKey, iv);
            const encrypted = Buffer.concat([cipher.update(plain), cipher.final()]);
            encSegments.set(seg.url, new Uint8Array(encrypted));
        }

        const encDownloader = new HlsClipDownloader({
            fetchText: async () => encPlaylist,
            fetchBinary: async (url) => {
                if (url === keyUrl) return new Uint8Array(aesKey);
                return encSegments.get(url);
            }
        });
        const encVideoRes = await encDownloader.download({
            source: encBaseUrl,
            startTime: 2.5,
            endTime: 8.2,
            mode: 'video',
            avcode: 'AES-001'
        });
        const encOutPath = path.join(tmpDir, 'out_aes.mp4');
        fs.writeFileSync(encOutPath, encVideoRes.data);
        assertCleanFfmpegDecode(encOutPath);

        const encAudioRes = await encDownloader.download({
            source: encBaseUrl,
            startTime: 2.5,
            endTime: 8.2,
            mode: 'audio',
            avcode: 'AES-001'
        });
        const encAudioOutPath = path.join(tmpDir, 'out_aes.m4a');
        fs.writeFileSync(encAudioOutPath, encAudioRes.data);
        assertCleanFfmpegDecode(encAudioOutPath);
        console.log('   ✅ 2D. AES-128 CBC 加密 TS (默认 mediaSequence IV) -> MP4 & M4A 验证通过');

        // 2D-2. 模拟 crypto.subtle 不可用（非安全上下文 / 隔离沙箱）纯 JS AES-128-CBC 兜底解密
        const cryptoDesc = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
        const subtleDesc = cryptoDesc?.value ? Object.getOwnPropertyDescriptor(cryptoDesc.value, 'subtle') : null;
        try {
            Object.defineProperty(globalThis, 'crypto', {
                value: { getRandomValues: crypto.webcrypto.getRandomValues.bind(crypto.webcrypto) },
                configurable: true,
                writable: true
            });
            const pureAesVideo = await encDownloader.download({
                source: encBaseUrl,
                startTime: 2.5,
                endTime: 8.2,
                mode: 'video',
                avcode: 'PURE-AES-001'
            });
            const pureAesVPath = path.join(tmpDir, 'out_pure_aes.mp4');
            fs.writeFileSync(pureAesVPath, pureAesVideo.data);
            assertCleanFfmpegDecode(pureAesVPath);

            const pureAesAudio = await encDownloader.download({
                source: encBaseUrl,
                startTime: 2.5,
                endTime: 8.2,
                mode: 'audio',
                avcode: 'PURE-AES-001'
            });
            const pureAesAPath = path.join(tmpDir, 'out_pure_aes.m4a');
            fs.writeFileSync(pureAesAPath, pureAesAudio.data);
            assertCleanFfmpegDecode(pureAesAPath);
        } finally {
            if (cryptoDesc) Object.defineProperty(globalThis, 'crypto', cryptoDesc);
            if (subtleDesc && globalThis.crypto) Object.defineProperty(globalThis.crypto, 'subtle', subtleDesc);
        }
        console.log('   ✅ 2D-2. 无 crypto.subtle 纯 JS AES-128-CBC -> MP4 & M4A 验证通过');

        // 2D-3. PNG 外包 AES-128 密文 + 非标准零填充密文 + data: URI 内联 Key
        const fakePngIend = Buffer.from([
            0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
            0x00, 0x00, 0x00, 0x00,
            0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82
        ]);
        const inlineKey = crypto.randomBytes(16);
        const inlineKeyDataUri = `data:application/octet-stream;base64,${inlineKey.toString('base64')}`;
        const pngEncPlaylist = `#EXTM3U
#EXT-X-TARGETDURATION:2
#EXT-X-MEDIA-SEQUENCE:1
#EXT-X-KEY:METHOD=AES-128,URI="${inlineKeyDataUri}"
` + tsPlaylist.split('\n').filter((l) => l.startsWith('#EXTINF:') || l.endsWith('.ts')).join('\n') + '\n#EXT-X-ENDLIST\n';
        const pngEncMedia = parseMediaPlaylist(pngEncPlaylist, 'https://local.test/pngenc/index.m3u8');
        const pngEncSegments = new Map();
        for (const seg of pngEncMedia.segments) {
            const plain = tsFiles.get(`https://local.test/ts/${path.basename(seg.url)}`);
            // 人为使用非标准零填充（长度补齐 16 倍数，关闭 PKCS#7 autoPadding）
            const rem = plain.length % 16;
            const paddedPlain = rem === 0 ? plain : Buffer.concat([plain, Buffer.alloc(16 - rem, 0)]);
            const iv = Buffer.alloc(16, 0);
            iv.writeUInt32BE(seg.mediaSequence, 12);
            const cipher = crypto.createCipheriv('aes-128-cbc', inlineKey, iv);
            cipher.setAutoPadding(false);
            const encrypted = Buffer.concat([cipher.update(paddedPlain), cipher.final()]);
            const wrapped = Buffer.concat([fakePngIend, encrypted]);
            assert.ok(stripPngOuterWrapper(new Uint8Array(wrapped)), '应成功剥离外层 PNG 壳');
            pngEncSegments.set(seg.url, new Uint8Array(wrapped));
        }
        const pngEncDownloader = new HlsClipDownloader({
            fetchText: async () => pngEncPlaylist,
            fetchBinary: async (url) => pngEncSegments.get(url)
        });
        const pngEncVideoRes = await pngEncDownloader.download({
            source: 'https://local.test/pngenc/index.m3u8',
            startTime: 2.5,
            endTime: 8.2,
            mode: 'video',
            avcode: 'PNG-AES-001'
        });
        const pngEncOutPath = path.join(tmpDir, 'out_png_aes.mp4');
        fs.writeFileSync(pngEncOutPath, pngEncVideoRes.data);
        assertCleanFfmpegDecode(pngEncOutPath);
        console.log('   ✅ 2D-3. PNG 外包 + 零填充 AES-128 + data: URI 内联 Key -> MP4 验证通过');

        // 2D-4. 多候选自动回退（跳过 JSON 200 & 4s 短预览）+ HTTP 302 finalUrl 保留
        const redirectTargetUrl = 'https://redirected.test/final/index.m3u8';
        const shortPreviewPl = '#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2.0,\np0.ts\n#EXTINF:2.0,\np1.ts\n#EXT-X-ENDLIST\n';
        const relKeyPl = `#EXTM3U
#EXT-X-TARGETDURATION:2
#EXT-X-MEDIA-SEQUENCE:7
#EXT-X-KEY:METHOD=AES-128,URI="video.key"
` + tsPlaylist.split('\n').filter((l) => l.startsWith('#EXTINF:') || l.endsWith('.ts')).join('\n') + '\n#EXT-X-ENDLIST\n';
        const fallbackDownloader = new HlsClipDownloader({
            fetchText: async (url) => {
                if (url === 'https://bad.test/manifest.json') return '{"name":"app"}';
                if (url === 'https://bad.test/preview.m3u8') return shortPreviewPl;
                if (url === 'https://origin.test/play.m3u8') return { text: relKeyPl, finalUrl: redirectTargetUrl };
                throw new Error(`Unexpected URL: ${url}`);
            },
            fetchBinary: async (url) => {
                if (url === 'https://redirected.test/final/video.key') return new Uint8Array(aesKey);
                const fname = path.basename(url);
                if (url === `https://redirected.test/final/${fname}`) {
                    return encSegments.get(`https://local.test/enc/${fname}`);
                }
                throw new Error(`Unexpected binary URL (finalUrl 未生效?): ${url}`);
            }
        });
        const fbRes = await fallbackDownloader.download({
            source: 'https://bad.test/manifest.json',
            candidates: ['https://bad.test/preview.m3u8', 'https://origin.test/play.m3u8'],
            startTime: 5.0,
            endTime: 8.2,
            mode: 'video',
            avcode: 'FALLBACK-001'
        });
        const fbOutPath = path.join(tmpDir, 'out_fallback.mp4');
        fs.writeFileSync(fbOutPath, fbRes.data);
        assertCleanFfmpegDecode(fbOutPath);
        console.log('   ✅ 2D-4. 多候选回退 + 302 finalUrl 保留验证通过');

        // 2D-5. Live hls.js 内存 details.fragments + decryptdata.key (blob: URL 场景)
        const liveFrags = encMedia.segments.map((seg) => {
            const iv = new Uint8Array(16);
            new DataView(iv.buffer).setUint32(12, seg.mediaSequence, false);
            return {
                sn: seg.mediaSequence,
                url: seg.url,
                start: seg.startTime,
                duration: seg.duration,
                cc: 0,
                decryptdata: {
                    method: 'AES-128',
                    uri: 'blob:https://site.test/ignored-key',
                    iv,
                    key: new Uint8Array(aesKey)
                }
            };
        });
        const liveSource = resolveHlsSource({
            videoHeight: 240,
            currentSrc: 'blob:https://site.test/video',
            hls: {
                url: 'blob:https://site.test/master.m3u8',
                currentLevel: 0,
                levels: [{ height: 240, details: { live: false, startSN: 7, targetduration: 2, fragments: liveFrags } }]
            }
        });
        assert.equal(liveSource.ok, true);
        assert.ok(liveSource.liveMedia, '应从 hls.js 内存提取 liveMedia');
        const liveDownloader = new HlsClipDownloader({
            fetchText: async () => { throw new Error('Live 快路径不应请求文本清单'); },
            fetchBinary: async (url) => encSegments.get(url)
        });
        const liveVRes = await liveDownloader.download({
            source: liveSource.url,
            liveMedia: liveSource.liveMedia,
            startTime: 2.5,
            endTime: 8.2,
            mode: 'video',
            avcode: 'LIVE-001'
        });
        const liveOutPath = path.join(tmpDir, 'out_live.mp4');
        fs.writeFileSync(liveOutPath, liveVRes.data);
        assertCleanFfmpegDecode(liveOutPath);
        const liveARes = await liveDownloader.download({
            source: liveSource.url,
            liveMedia: liveSource.liveMedia,
            startTime: 2.5,
            endTime: 8.2,
            mode: 'audio',
            avcode: 'LIVE-001'
        });
        const liveAOutPath = path.join(tmpDir, 'out_live.m4a');
        fs.writeFileSync(liveAOutPath, liveARes.data);
        assertCleanFfmpegDecode(liveAOutPath);
        console.log('   ✅ 2D-5. Live hls.js 内存分片 + 密钥快路径 (blob: URL) -> MP4 & M4A 验证通过');

        // 2D-6. GM_xmlhttpRequest arraybuffer 0B 空响应自动通过原生 fetch() 救援
        const prevGm = globalThis.GM_xmlhttpRequest;
        const prevFetch = globalThis.fetch;
        const observedResponseTypes = [];
        try {
            globalThis.GM_xmlhttpRequest = (opts) => {
                observedResponseTypes.push(opts.responseType);
                setTimeout(() => {
                    opts.onload({ status: 200, response: new ArrayBuffer(0), responseText: '', finalUrl: opts.url });
                }, 0);
                return { abort() {} };
            };
            globalThis.fetch = async (url) => {
                if (url === baseTsUrl) {
                    const buf = Buffer.from(tsPlaylist, 'utf8');
                    return {
                        ok: true,
                        status: 200,
                        url,
                        arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)
                    };
                }
                const seg = tsFiles.get(url);
                return {
                    ok: true,
                    status: 200,
                    url,
                    arrayBuffer: async () => seg.buffer.slice(seg.byteOffset, seg.byteOffset + seg.byteLength)
                };
            };
            const rescueDownloader = new HlsClipDownloader();
            const rescueRes = await rescueDownloader.download({
                source: baseTsUrl,
                startTime: 2.5,
                endTime: 6.2,
                mode: 'video',
                avcode: 'RESCUE-001'
            });
            assert.ok(rescueRes.sizeBytes > 1024);
            assert.ok(observedResponseTypes.length > 0 && observedResponseTypes.every((t) => t === 'arraybuffer'), 'GM 请求必须统一使用 arraybuffer');
        } finally {
            globalThis.GM_xmlhttpRequest = prevGm;
            globalThis.fetch = prevFetch;
        }
        console.log('   ✅ 2D-6. GM_xmlhttpRequest arraybuffer 0B 自动救援原生 fetch() 验证通过');

        // 2E. fMP4 HLS (#EXT-X-MAP + .m4s)
        execFileSync('ffmpeg', [
            '-y', '-loglevel', 'error',
            '-f', 'lavfi', '-i', 'testsrc=duration=10:size=320x240:rate=25',
            '-f', 'lavfi', '-i', 'sine=frequency=520:sample_rate=48000:duration=10',
            '-ac', '2',
            '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
            '-g', '25', '-keyint_min', '25', '-sc_threshold', '0',
            '-c:a', 'aac', '-b:a', '96k', '-ar', '48000',
            '-f', 'hls', '-hls_time', '2', '-hls_list_size', '0',
            '-hls_segment_type', 'fmp4',
            '-hls_fmp4_init_filename', 'init.mp4',
            '-hls_segment_filename', path.join(fmp4Dir, 'seg%02d.m4s'),
            path.join(fmp4Dir, 'index.m3u8')
        ]);

        const fmp4Url = 'https://local.test/fmp4/index.m3u8';
        const fmp4Playlist = fs.readFileSync(path.join(fmp4Dir, 'index.m3u8'), 'utf8');
        const fmp4Files = new Map();
        for (const f of fs.readdirSync(fmp4Dir)) {
            if (f.endsWith('.mp4') || f.endsWith('.m4s')) {
                fmp4Files.set(`https://local.test/fmp4/${f}`, new Uint8Array(fs.readFileSync(path.join(fmp4Dir, f))));
            }
        }
        const fmp4Downloader = new HlsClipDownloader({
            fetchText: async () => fmp4Playlist,
            fetchBinary: async (url) => fmp4Files.get(url)
        });
        const fmp4VideoRes = await fmp4Downloader.download({
            source: fmp4Url,
            startTime: 2.0,
            endTime: 6.0,
            mode: 'video',
            avcode: 'FMP4-001'
        });
        const fmp4VideoPath = path.join(tmpDir, 'out_fmp4.mp4');
        fs.writeFileSync(fmp4VideoPath, fmp4VideoRes.data);
        assertCleanFfmpegDecode(fmp4VideoPath);

        const fmp4AudioRes = await fmp4Downloader.download({
            source: fmp4Url,
            startTime: 2.2,
            endTime: 6.8,
            mode: 'audio',
            avcode: 'FMP4-001'
        });
        const fmp4AudioPath = path.join(tmpDir, 'out_fmp4.m4a');
        fs.writeFileSync(fmp4AudioPath, fmp4AudioRes.data);
        const fmp4AProbe = runFfprobeJson(fmp4AudioPath);
        assert.equal(fmp4AProbe.streams[0].codec_name, 'aac');
        assertCleanFfmpegDecode(fmp4AudioPath);
        console.log('   ✅ 2E. fMP4 (#EXT-X-MAP + .m4s) -> MP4 & M4A 验证通过');

        // 2F. 内存保护上限 & AbortSignal
        const tinyCapDownloader = new HlsClipDownloader({
            maxBytes: 1024,
            fetchText: async () => tsPlaylist,
            fetchBinary: async (url) => tsFiles.get(url)
        });
        await assert.rejects(
            () => tinyCapDownloader.download({ source: baseTsUrl, startTime: 2, endTime: 6, mode: 'video' }),
            (err) => err?.code === 'CLIP_TOO_LARGE'
        );

        const abortController = new AbortController();
        abortController.abort();
        await assert.rejects(
            () => tsDownloader.download({ source: baseTsUrl, startTime: 2, endTime: 6, mode: 'video', signal: abortController.signal }),
            (err) => err?.code === 'CLIP_ABORTED'
        );
        console.log('   ✅ 2F. 内存上限保护与 AbortSignal 中断验证通过');
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
} else {
    console.log('⚠️ 未检测到 ffmpeg/ffprobe，跳过真实二进制端到端验证');
}

// ------------------------------------------------------------------
// 3. 方案 B 手势仲裁、浮层防穿透与合规静态守卫
// ------------------------------------------------------------------
console.log('▶ 3. 验证方案 B 手势仲裁、抽屉入口与浮层防穿透规范...');

const singleHandCode = fs.readFileSync('src/player/managers/SingleHandManager.js', 'utf8');
assert.ok(
    singleHandCode.includes("target?.closest?.('.tm-tab-scroll-container, .tm-tab-pill, .tm-tab-actions-capsule, .tm-loop-control-row')"),
    'SingleHandManager 必须保留原有 _isFromCapsuleScroll 选择器'
);
assert.ok(
    singleHandCode.includes("this._isFromActiveLoopPill = Boolean(target?.closest?.('.tm-tab-pill.is-looping'));"),
    'SingleHandManager 必须识别激活循环态区间胶囊'
);
assert.ok(
    singleHandCode.includes('if (this._isFromActiveLoopPill) {\n                this._isFromActiveLoopPill = false;\n                return;\n            }'),
    '激活循环态区间胶囊下滑时不得收起控制面板'
);

const loopCode = fs.readFileSync('src/player/managers/LoopManager.js', 'utf8');
assert.ok(loopCode.includes('openClipDownload(tab)'), 'LoopManager 必须暴露 openClipDownload');
assert.ok(loopCode.includes("tab.type === 'interval' &&\n            this.activeTabId === tab.id &&\n            this.loopActive &&\n            this.editingTabId !== tab.id"), '下拉手势必须严格限定在激活循环态区间胶囊');
assert.ok(loopCode.includes("cls.includes('mp-clip-popover')"), '编辑态外部点击守卫必须放行 .mp-clip-popover');
assert.ok(loopCode.includes("cls.includes('mp-clip-mini-pill')"), '编辑态外部点击守卫必须放行 .mp-clip-mini-pill');

const sheetCode = fs.readFileSync('src/player/managers/MarkerBottomSheet.js', 'utf8');
assert.ok(sheetCode.includes('if (isInterval)') && sheetCode.includes('tm-sheet-download-btn'), 'MarkerBottomSheet 必须仅对区间条目显示下载按钮');

const surfaceCode = fs.readFileSync('src/player/state/UISurfaceMachine.js', 'utf8');
assert.ok(surfaceCode.includes("CLIP_DOWNLOAD: 'clip-download'") && surfaceCode.includes('.mp-clip-popover') && surfaceCode.includes('.mp-clip-mini-pill'), 'UISurfaceMachine 必须登记 CLIP_DOWNLOAD、.mp-clip-popover 与 .mp-clip-mini-pill');

const uiCode = fs.readFileSync('src/player/ui/UIManager.js', 'utf8');
assert.ok(uiCode.includes('.mp-clip-popover') && uiCode.includes('.mp-clip-mini-pill'), 'UIManager 必须将 .mp-clip-popover 与 .mp-clip-mini-pill 列入浮层白名单');

const popoverCode = fs.readFileSync('src/player/clips/ClipDownloadPopover.js', 'utf8');
assert.equal(/style\s*=\s*["'`][^"'`]*["'`]/i.test(popoverCode), false, 'ClipDownloadPopover 不得使用内联 style 属性');
assert.equal(popoverCode.includes('activate(SURFACE_TYPES.CLIP_DOWNLOAD'), false, 'ClipDownloadPopover 必须为非模态悬浮窗，严禁拉起全屏遮罩');
assert.equal(popoverCode.includes('aria-modal'), false, '非模态下载浮窗不得声明 aria-modal');
assert.ok(popoverCode.includes('UISurfaceMachine.bindOverlayGuard(popover') && popoverCode.includes('UISurfaceMachine.bindOverlayGuard(pill'), '浮窗与圆形小进度提示均需绑定防穿透守卫');
assert.ok(popoverCode.includes('mp-clip-mini-pill') && popoverCode.includes('--clip-progress') && popoverCode.includes('minimize()') && popoverCode.includes('expand()'), '必须实现可最小化圆形小进度提示及展开/收起状态机');

const downloaderCode = fs.readFileSync('src/player/clips/HlsClipDownloader.js', 'utf8');
assert.ok(downloaderCode.includes('yieldToMain'), '下载与解复用循环必须支持主线程时间片让出以避免观影卡顿');

const markerCss = fs.readFileSync('src/player/ui/styles/02_components/_marker_sheet.css', 'utf8');
const clipCssSection = markerCss.slice(markerCss.indexOf('.tm-tab-pill.is-pull-pulling'));
assert.ok(clipCssSection.length > 0, '必须包含新增的下载气泡与下拉态样式');
assert.ok(clipCssSection.includes('.mp-clip-mini-pill') && clipCssSection.includes('pointer-events: none;'), '必须包含圆形小进度提示样式及隐藏态穿透放行');
assert.equal(clipCssSection.includes('!important'), false, '新增 CSS 不得包含 !important');

console.log('✅ 3. 方案 B 手势仲裁、浮层防穿透与合规静态守卫全部通过');
console.log('\n🎉 全部区间胶囊 HLS 片段下载测试 100% 通过！\n');
