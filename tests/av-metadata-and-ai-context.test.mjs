import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { registerHooks } from 'node:module';

registerHooks({
    load(url, context, nextLoad) {
        if (url.split('?')[0].endsWith('.css')) {
            return { format: 'module', shortCircuit: true, source: 'export default "";' };
        }
        return nextLoad(url, context);
    }
});

const storageMap = new Map();
globalThis.localStorage = {
    getItem(k) { return storageMap.has(k) ? storageMap.get(k) : null; },
    setItem(k, v) { storageMap.set(k, String(v)); },
    removeItem(k) { storageMap.delete(k); },
    clear() { storageMap.clear(); }
};

globalThis.window = {
    location: {
        hostname: 'missav.ws',
        href: 'https://missav.ws/cn/focs-264'
    }
};

let gmResponder = null;
let gmCalls = [];
globalThis.GM_xmlhttpRequest = (opts) => {
    gmCalls.push({ method: opts.method, url: opts.url, headers: opts.headers || {}, data: opts.data });
    if (typeof gmResponder === 'function') {
        queueMicrotask(() => gmResponder(opts));
    } else {
        queueMicrotask(() => opts.onload?.({ status: 404, responseText: '', finalUrl: opts.url }));
    }
    return { abort: () => {} };
};

const {
    AvMetadataService,
    extractMetadataFromDocument,
    parseJavBusDetailHtml,
    parseJavDbDetailHtml,
    parseFc2HubDetailHtml,
    mergeAvMetadata,
    formatMetadataForLlm,
    isFc2OrUncensoredCode
} = await import('../src/services/AvMetadataService.js');

const { LlmService, LlmCache, LLM_KEY_CACHE_EPOCH, sanitizeDebugDir } = await import('../src/services/LlmService.js');
const { AiDebugLogger } = await import('../src/services/AiDebugLogger.js');
const {
    AI_PROMPT_VERSION,
    buildVersionedTaskHash,
    parseFlexibleIndex,
    buildOpeningSignalSummary,
    compressCuesForLlm,
    filterNonSpamComments,
    sampleSubtitleForQualityAudit,
    evaluateSubtitleCandidatesWithLlm,
    summarizeCommentsWithLlm,
    buildHighlightGraphWithLlm,
    autoTagMarkerWithLlm,
    assessAiContextValue
} = await import('../src/services/LlmTasks.js');
const { selectBestQualityCandidate, scoreSubtitleQuality } = await import('../src/player/subtitles/SubtitleQualityScorer.js');
const { parseSubtitles } = await import('../src/player/subtitles/SubtitleFormat.js');
const { resolvePreferredSubtitleLang } = await import('../src/player/subtitles/SubtitleManager.js');
const { I18n, __ } = await import('../src/constants/i18n.js');
const { fetchJavdbMovieId, JAVDB_DOMAINS } = await import('../src/player/comments/providers/JavDbCommentProvider.js');
const { SyncManager } = await import('../src/sync/SyncManager.js');
const { SubtitleRepository } = await import('../src/player/subtitles/SubtitleRepository.js');
const {
    AiBatchTestRunner,
    parseBatchCodes,
    loadSavedBatchText,
    saveBatchText
} = await import('../src/services/AiBatchTestRunner.js');

function resetAll() {
    storageMap.clear();
    gmCalls = [];
    gmResponder = null;
    LlmCache.clearMemoryCache();
    AvMetadataService.clearMemoryCache();
    AiDebugLogger.resetForTests();
}

describe('AvMetadataService: DOM Extraction, Multi-Site Routing & Rate Limit', () => {
    beforeEach(resetAll);

    it('detects FC2/uncensored codes vs commercial codes accurately', () => {
        assert.equal(isFc2OrUncensoredCode('FC2-PPV-4512345'), true);
        assert.equal(isFc2OrUncensoredCode('FC2-4512345'), true);
        assert.equal(isFc2OrUncensoredCode('101223-001'), true);
        assert.equal(isFc2OrUncensoredCode('HEYZO-3210'), true);
        assert.equal(isFc2OrUncensoredCode('FOCS-264'), false);
        assert.equal(isFc2OrUncensoredCode('MIAA-490'), false);
    });

    it('extracts MissAV / Jable DOM metadata cleanly and rejects mismatched pages', () => {
        const fakeMissavDoc = {
            location: { href: 'https://missav.ws/cn/focs-264', hostname: 'missav.ws' },
            title: 'FOCS-264 痴女老板的办公室诱惑 - MissAV',
            querySelector(sel) {
                if (sel === 'h1') return { textContent: 'FOCS-264 痴女老板的办公室诱惑' };
                if (sel.includes('meta[name="description"]')) return { getAttribute: () => '新入职男下属被女上司留下加班的办公室故事。' };
                if (sel.includes('/makers/')) return { textContent: 'Fitch' };
                if (sel.includes('/series/')) return { textContent: '办公窒诱惑' };
                if (sel.includes('time[')) return { getAttribute: () => '2025-09-12', textContent: '' };
                return null;
            },
            querySelectorAll(sel) {
                if (sel.includes('/actresses/')) return [{ textContent: '沙月恵奈' }];
                if (sel.includes('/genres/')) return [{ textContent: '丝袜' }, { textContent: 'OL' }];
                return [];
            }
        };

        const meta = extractMetadataFromDocument(fakeMissavDoc, 'FOCS-264', 'missav.ws');
        assert.equal(meta.avcode, 'FOCS-264');
        assert.equal(meta.title, '痴女老板的办公室诱惑');
        assert.deepEqual(meta.actresses, ['沙月恵奈']);
        assert.deepEqual(meta.tags, ['丝袜', 'OL']);
        assert.equal(meta.studio, 'Fitch');
        assert.equal(meta.series, '办公窒诱惑');
        assert.equal(meta.releaseDate, '2025-09-12');
        assert.ok(meta.synopsis.includes('女上司'));

        const formatted = formatMetadataForLlm(meta);
        assert.ok(formatted.includes('沙月恵奈'));
        assert.ok(formatted.includes('丝袜 / OL'));

        // List/homepage without FOCS-264 must be rejected
        const wrongDoc = {
            location: { href: 'https://missav.ws/cn', hostname: 'missav.ws' },
            title: 'MissAV 首页',
            querySelector: () => null,
            querySelectorAll: () => []
        };
        assert.equal(extractMetadataFromDocument(wrongDoc, 'FOCS-264', 'missav.ws'), null);
    });

    it('parses JavBus, JavDB (.female filter), and FC2HUB HTML via DOMParser shim', () => {
        const prevDomParser = globalThis.DOMParser;
        globalThis.DOMParser = class {
            parseFromString(html) {
                const str = String(html);
                return {
                    title: (str.match(/<title>([^<]*)<\/title>/i) || [])[1] || '',
                    body: { textContent: str.replace(/<[^>]+>/g, ' ') },
                    querySelector(sel) {
                        if (sel === 'h3' || sel.includes('h2.title') || sel.includes('.fc2-title')) {
                            const m = str.match(/<(?:h3|h2|h1)[^>]*>([\s\S]*?)<\/(?:h3|h2|h1)>/i);
                            return m ? { textContent: m[1].replace(/<[^>]+>/g, ' ').trim() } : null;
                        }
                        if (sel.includes('keywords')) {
                            const m = str.match(/name="keywords"\s+content="([^"]+)"/i);
                            return m ? { getAttribute: () => m[1] } : null;
                        }
                        if (sel.includes('published_time')) {
                            const m = str.match(/property="videos:published_time"\s+content="([^"]+)"/i);
                            return m ? { getAttribute: () => m[1] } : null;
                        }
                        return null;
                    },
                    querySelectorAll(sel) {
                        if (sel.includes('.star-name a')) {
                            return [...str.matchAll(/class="star-name"[^>]*><a[^>]*>([^<]+)<\/a>/gi)]
                                .map((m) => ({ textContent: m[1] }));
                        }
                        if (sel.includes('input[name="gr_sel"]')) {
                            return [...str.matchAll(/name="gr_sel"[^>]*><a[^>]*>([^<]+)<\/a>/gi)]
                                .map((m) => ({ nextSibling: { textContent: m[1] } }));
                        }
                        if (sel.includes('.info p')) {
                            return [...str.matchAll(/<p>([\s\S]*?)<\/p>/gi)]
                                .map((m) => ({ textContent: m[1].replace(/<[^>]+>/g, ' '), parentElement: null }));
                        }
                        if (sel.includes('.panel-block')) {
                            const blocks = [];
                            for (const bm of str.matchAll(/<div class="panel-block">([\s\S]*?)<\/div>/gi)) {
                                const inner = bm[1];
                                const label = (inner.match(/<strong>([^<]*)<\/strong>/i) || [])[1] || '';
                                const links = [...inner.matchAll(/<a[^>]*>([^<]+)<\/a>(?:<strong class="symbol (female|male)"><\/strong>)?/gi)]
                                    .map((am) => ({
                                        textContent: am[1],
                                        nextElementSibling: am[2]
                                            ? { classList: { contains: (c) => c === am[2] } }
                                            : null
                                    }));
                                blocks.push({
                                    textContent: inner.replace(/<[^>]+>/g, ' '),
                                    querySelector: (s) => (s === 'strong' ? { textContent: label } : links[0] || null),
                                    querySelectorAll: () => links,
                                    lastElementChild: { textContent: links.map((l) => l.textContent).join(' ') }
                                });
                            }
                            return blocks;
                        }
                        return [];
                    }
                };
            }
        };

        try {
            const busMeta = parseJavBusDetailHtml(`
                <h3>MIAA-490 黑丝诱惑全集</h3>
                <div class="info">
                    <p><span>發行日期:</span> 2024-03-10</p>
                    <p><span>製作商:</span> MOODYZ</p>
                    <p><span>系列:</span> 职场丝袜</p>
                </div>
                <span class="star-name"><a href="#">水卜さくら</a></span>
                <input name="gr_sel"><a href="#">丝袜</a>
                <input name="gr_sel"><a href="#">单人作品</a>
            `, 'MIAA-490');
            assert.equal(busMeta.title, '黑丝诱惑全集');
            assert.deepEqual(busMeta.actresses, ['水卜さくら']);
            assert.deepEqual(busMeta.tags, ['丝袜', '单人作品']);
            assert.equal(busMeta.studio, 'MOODYZ');
            assert.equal(busMeta.series, '职场丝袜');
            assert.equal(busMeta.releaseDate, '2024-03-10');

            const dbMeta = parseJavDbDetailHtml(`
                <h2><strong>SSIS-111</strong> 测试标题</h2>
                <div class="panel-block"><strong>日期:</strong> 2024-06-01</div>
                <div class="panel-block"><strong>片商:</strong> <a href="#">S1</a></div>
                <div class="panel-block"><strong>類別:</strong> <a href="#">巨乳</a><a href="#">单体</a></div>
                <div class="panel-block"><strong>演員:</strong> <a href="#">河北彩花</a><strong class="symbol female"></strong><a href="#">结城结弦</a><strong class="symbol male"></strong></div>
            `, 'SSIS-111');
            assert.deepEqual(dbMeta.actresses, ['河北彩花'], '男优应被 .female 过滤逻辑排除');
            assert.deepEqual(dbMeta.tags, ['巨乳', '单体']);
            assert.equal(dbMeta.studio, 'S1');

            const fc2Meta = parseFc2HubDetailHtml(`
                <h1 class="fc2-title">FC2-PPV-4512345 清纯校服少女</h1>
                <meta name="keywords" content="FC2,4512345,制服,中出">
                <meta property="videos:published_time" content="2025-01-15T00:00:00Z">
            `, 'FC2-PPV-4512345');
            assert.equal(fc2Meta.title, '清纯校服少女');
            assert.deepEqual(fc2Meta.tags, ['FC2', '制服', '中出']);
            assert.equal(fc2Meta.releaseDate, '2025-01-15');
        } finally {
            globalThis.DOMParser = prevDomParser;
        }
    });

    it('routes missing metadata cleanly to JavBus/JavDB API and respects timeout fallback', async () => {
        const prevDoc = globalThis.document;
        globalThis.document = undefined;
        try {
            gmResponder = (opts) => {
                if (opts.url.includes('javbus.com')) {
                    opts.onload({ status: 404, responseText: 'Not Found', finalUrl: opts.url });
                    return;
                }
                if (opts.url.includes('/v2/search')) {
                    opts.onload({
                        status: 200,
                        responseText: JSON.stringify({ data: { movies: [{ id: 'db-999' }] } }),
                        finalUrl: opts.url
                    });
                    return;
                }
                if (opts.url.includes('/v1/movies/db-999')) {
                    opts.onload({
                        status: 200,
                        responseText: JSON.stringify({
                            data: {
                                movie: {
                                    title: 'ABP-888 办公室绝顶企划',
                                    actors: [
                                        { name: '凉森玲梦', gender: 'female' },
                                        { name: '男优A', gender: 'male' }
                                    ],
                                    tags: [{ name: 'OL' }, { name: '黑丝' }],
                                    maker_name: 'Prestige',
                                    release_date: '2024-08-08'
                                }
                            }
                        }),
                        finalUrl: opts.url
                    });
                    return;
                }
                opts.onload({ status: 404, responseText: '', finalUrl: opts.url });
            };

            const meta = await AvMetadataService.getMetadata('ABP-888');
            assert.equal(meta.title, '办公室绝顶企划');
            assert.deepEqual(meta.actresses, ['凉森玲梦']);
            assert.deepEqual(meta.tags, ['OL', '黑丝']);
            assert.equal(meta.studio, 'Prestige');
        } finally {
            globalThis.document = prevDoc;
        }
    });
});

describe('AI Cache Versioning, Epoch Clear, Dense Subtitle Sampling & MT Comparison', () => {
    beforeEach(resetAll);

    it('invalidates stale memory & WebDAV caches when clearAll refreshes cache epoch', async () => {
        LlmService.saveConfig({
            enabled: true,
            baseUrl: 'https://apihub.agnes-ai.com/v1',
            model: 'agnes-3.0-flash',
            apiKey: 'sk-test-epoch'
        });

        // Pre-seed WebDAV with an old entry BEFORE epoch clear
        const oldUpdatedAt = Date.now() - 10000;
        const hash = buildVersionedTaskHash('highlight_graph', 'old-sub');
        let davDownloads = 0;
        const origGetWebDav = SyncManager.getWebDavConfig;
        SyncManager.getWebDavConfig = () => ({ url: 'https://dav.example.com/dav/', username: 'u', password: 'p' });
        gmResponder = (opts) => {
            if (opts.method === 'GET' && opts.url.includes('ai-cache/MIAA-100.json')) {
                davDownloads += 1;
                opts.onload({
                    status: 200,
                    responseText: JSON.stringify({
                        highlight_graph: { hash, data: { highlights: [{ seconds: 10, tag: '旧缓存', reason: 'old' }], skipZones: [], commentInsights: {}, brief: {} }, updatedAt: oldUpdatedAt }
                    }),
                    finalUrl: opts.url
                });
                return;
            }
            opts.onload({ status: 404, responseText: '', finalUrl: opts.url });
        };

        try {
            // Epoch = 0: hits WebDAV backfill cleanly
            const beforeClear = await LlmCache.getCached('MIAA-100', 'highlight_graph', hash);
            assert.equal(beforeClear.hit, true);
            assert.equal(davDownloads, 1);

            // User clicks 清空 AI 缓存
            const clearRes = await LlmCache.clearAll();
            assert.ok(clearRes.epoch > oldUpdatedAt);
            assert.ok(LlmCache.getCacheEpoch() >= clearRes.epoch);

            // Now WebDAV still returns oldUpdatedAt (< epoch) -> MUST MISS!
            const afterClear = await LlmCache.getCached('MIAA-100', 'highlight_graph', hash);
            assert.equal(afterClear.hit, false);
        } finally {
            SyncManager.getWebDavConfig = origGetWebDav;
        }
    });

    it('hashes change automatically when model switches and metadata injects into prompts + forceRefresh bypasses cache', async () => {
        LlmService.saveConfig({
            enabled: true,
            baseUrl: 'https://apihub.agnes-ai.com/v1',
            model: 'agnes-3.0-flash',
            apiKey: 'sk-test-hash'
        });
        const flashHash = buildVersionedTaskHash('highlight_graph', 'same-payload');
        LlmService.saveConfig({ model: 'agnes-3.0-pro' });
        const proHash = buildVersionedTaskHash('highlight_graph', 'same-payload');
        assert.notEqual(flashHash, proHash);
        assert.ok(AI_PROMPT_VERSION.startsWith('v4'));

        let apiCount = 0;
        let lastUserPrompt = '';
        gmResponder = (opts) => {
            apiCount += 1;
            const body = JSON.parse(opts.data);
            lastUserPrompt = body.messages[1].content;
            opts.onload({
                status: 200,
                finalUrl: opts.url,
                responseText: JSON.stringify({
                    choices: [{
                        message: {
                            content: JSON.stringify({
                                highlights: [{ seconds: 30, endSeconds: 90, tag: '诱惑', reason: '丝袜高能开启', sources: ['sub'], score: 90 }],
                                skipZones: [],
                                commentTags: [],
                                brief: { highlights: '职场反差', warnings: '暂无', consensus: '不错' }
                            })
                        }
                    }]
                })
            });
        };

        const cues = [{ start: 28, end: 35, text: '快把丝袜脱下来让我看看' }];
        const metadata = mergeAvMetadata({
            avcode: 'FOCS-264',
            title: '女上司丝袜教育',
            actresses: ['沙月恵奈'],
            tags: ['黑丝', 'OL']
        });

        const r1 = await buildHighlightGraphWithLlm({ avcode: 'FOCS-264', cues, comments: [{ id: 'c1', text: '绝了' }], metadata });
        assert.equal(r1.ok, true);
        assert.equal(apiCount, 1);
        assert.ok(lastUserPrompt.includes('沙月恵奈'));
        assert.ok(lastUserPrompt.includes('黑丝 / OL'));
        assert.equal(lastUserPrompt.includes('社区回放波峰'), false, '停用低样本热力波峰后绝不得出现在 Prompt 中');

        const r2 = await buildHighlightGraphWithLlm({ avcode: 'FOCS-264', cues, comments: [{ id: 'c1', text: '绝了' }], metadata });
        assert.equal(r2.fromCache, true);
        assert.equal(apiCount, 1);

        // forceRefresh bypasses cache!
        const r3 = await buildHighlightGraphWithLlm({ avcode: 'FOCS-264', cues, comments: [{ id: 'c1', text: '绝了' }], metadata, forceRefresh: true });
        assert.equal(r3.fromCache, false);
        assert.equal(apiCount, 2);

        // Verify metadata injection works for summarizeCommentsWithLlm & autoTagMarkerWithLlm too
        await autoTagMarkerWithLlm({ avcode: 'FOCS-264', startTime: 30, cues, metadata });
        assert.ok(lastUserPrompt.includes('沙月恵奈'));
        await summarizeCommentsWithLlm({ avcode: 'FOCS-264', comments: [{ text: '12:00 非常推荐的片段' }], metadata });
    });

    it('prioritizes high-density plot dialogue over pure moan fillers when cues exceed maxChars', () => {
        const cues = [];
        for (let i = 0; i < 60; i++) {
            const start = i * 25;
            if (i === 18) {
                cues.push({ start, end: start + 5, text: '快把黑丝脱下来，社长正在门口看着呢别出声' });
            } else if (i === 42) {
                cues.push({ start, end: start + 5, text: '全部内射进去吧，对不起老公我忍不住了' });
            } else {
                cues.push({ start, end: start + 3, text: i % 2 === 0 ? '嗯啊…呀' : `日常闲聊对话第 ${i} 句废话填充` });
            }
        }
        const compressed = compressCuesForLlm(cues, { maxChars: 240 });
        assert.ok(compressed.length <= 240);
        assert.ok(compressed.includes('黑丝脱下来') || compressed.includes('内射进去'), '高密度剧情台词应在严格字数预算下优先被保留');
    });

    it('ranks direct JA->ZH machine translation above 2-hop EN->ZH in selectBestQualityCandidate', () => {
        const picked = selectBestQualityCandidate([
            {
                item: { id: 'en-pivot', machineTranslated: true, originLang: 'en' },
                parsed: { cues: [{ start: 1, text: 'a' }] },
                quality: { grade: 'medium', sqi: 76 }
            },
            {
                item: { id: 'ja-direct', machineTranslated: true, originLang: 'ja' },
                parsed: { cues: [{ start: 1, text: 'b' }] },
                quality: { grade: 'medium', sqi: 72 }
            }
        ]);
        assert.equal(picked.item.id, 'ja-direct');

        const complianceFiles = ['src/services/AvMetadataService.js', 'src/services/LlmService.js', 'src/services/LlmTasks.js', 'src/services/AiDebugLogger.js'];
        const emojiRegex = /[\u{1F300}-\u{1F9FF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}\u{1F1E6}-\u{1F1FF}\u{1F600}-\u{1F64F}\u{1F680}-\u{1F6FF}]/u;
        for (const rel of complianceFiles) {
            const content = fs.readFileSync(path.resolve(process.cwd(), rel), 'utf8');
            assert.equal(/style\s*=\s*["'`][^"'`]*["'`]/i.test(content), false, `${rel} 不得含内联 style`);
            assert.equal(content.includes('!important'), false, `${rel} 不得含 !important`);
            assert.equal(emojiRegex.test(content), false, `${rel} 不得含 Emoji`);
        }
    });
});

describe('AiDebugLogger: Context Readiness, AI I/O Capture, Redaction & WebDAV Dir Upload', () => {
    beforeEach(resetAll);

    it('sanitizes WebDAV debug directory paths and prevents traversal', () => {
        assert.equal(sanitizeDebugDir(''), 'logs/ai-debug');
        assert.equal(sanitizeDebugDir('/ai/custom-dir/'), 'ai/custom-dir');
        assert.equal(sanitizeDebugDir('../secrets/../ai-logs//run1/'), 'secrets/ai-logs/run1');
    });

    it('captures readiness + redacted AI inputs/outputs and uploads JSON to custom WebDAV dir', async () => {
        LlmService.saveConfig({
            enabled: true,
            baseUrl: 'https://apihub.agnes-ai.com/v1',
            model: 'agnes-3.0-flash',
            apiKey: 'sk-super-secret-debug-key',
            aiDebugEnabled: true,
            aiDebugDir: '/ai-diag/round-1/'
        });

        SyncManager.saveWebDavConfig({
            url: 'https://dav.example.com/dav/',
            lanUrl: '',
            user: 'tester',
            pass: 'dav-pass',
            path: '/MissPlayer/',
            autoSync: true
        });

        const uploadedPayloads = [];
        gmResponder = (opts) => {
            if (opts.url.includes('/chat/completions')) {
                opts.onload({
                    status: 200,
                    finalUrl: opts.url,
                    responseText: JSON.stringify({
                        model: 'agnes-3.0-flash',
                        usage: { prompt_tokens: 120, completion_tokens: 45 },
                        choices: [{
                            message: {
                                content: JSON.stringify({
                                    brief: { highlights: '办公室对白反转，密钥泄漏测试 sk-super-secret-debug-key', warnings: '暂无', consensus: '不错' },
                                    highlights: [{ seconds: 42, endSeconds: 80, tag: '反转', reason: '剧情展开', sources: ['sub'], score: 90 }],
                                    skipZones: [],
                                    commentTags: []
                                })
                            }
                        }]
                    })
                });
                return;
            }
            if (opts.method === 'PROPFIND' || opts.method === 'MKCOL') {
                opts.onload({ status: opts.method === 'PROPFIND' ? 207 : 201, responseText: '', finalUrl: opts.url });
                return;
            }
            if (opts.method === 'PUT' && opts.url.includes('/MissPlayer/ai-diag/round-1/')) {
                uploadedPayloads.push({
                    url: opts.url,
                    body: JSON.parse(opts.data)
                });
                opts.onload({ status: 201, responseText: '', finalUrl: opts.url });
                return;
            }
            opts.onload({ status: 404, responseText: '', finalUrl: opts.url });
        };

        AiDebugLogger.recordMetadataState('FOCS-264', {
            tier: 'l2_remote',
            ok: true,
            durationMs: 210,
            actressesCount: 1,
            tagsCount: 3
        });
        AiDebugLogger.recordSubtitleState('FOCS-264', 'autoPick', {
            durationMs: 430,
            pickedOk: true,
            evaluated: [{ id: 'sub-1', lang: 'zh', sqi: 86 }]
        });
        AiDebugLogger.recordCommentsState('FOCS-264', 'waitGate', {
            totalWaitMs: 320,
            backfillTriggered: false,
            afterCount: 18,
            subCuesReadyCount: 24
        });

        await buildHighlightGraphWithLlm({
            avcode: 'FOCS-264',
            cues: [{ start: 40, end: 46, text: '欢迎来到分部办公室，先坐下来喝杯茶' }],
            metadata: mergeAvMetadata({ avcode: 'FOCS-264', actresses: ['沙月恵奈'], tags: ['黑丝'] })
        });

        // Force flush to guarantee PUT completes cleanly
        const flushRes = await AiDebugLogger.flushAll({ force: true });
        assert.equal(flushRes.ok, true);
        assert.ok(uploadedPayloads.length >= 1);

        const latest = uploadedPayloads[uploadedPayloads.length - 1];
        assert.ok(latest.url.includes('/MissPlayer/ai-diag/round-1/FOCS-264_'));
        assert.ok(latest.url.endsWith('.json'));

        const jsonStr = JSON.stringify(latest.body);
        assert.equal(jsonStr.includes('sk-super-secret-debug-key'), false, 'WebDAV 日志绝对不得包含明文 API Key');
        assert.equal(latest.body.avcode, 'FOCS-264');
        assert.equal(latest.body.contextReadiness.metadata.tier, 'l2_remote');
        assert.equal(latest.body.contextReadiness.subtitles.autoPick.pickedOk, true);
        assert.equal(latest.body.contextReadiness.comments.waitGate.afterCount, 18);
        assert.equal(latest.body.aiExecutions.length, 1);
        assert.equal(latest.body.aiExecutions[0].taskType, 'highlight_graph');
        assert.equal(latest.body.aiExecutions[0].outcome, 'success_llm');
        assert.ok(latest.body.aiExecutions[0].inputContext.compressedSubPreview.includes('分部办公室'));
        assert.equal(latest.body.aiExecutions[0].llmResponse.parsedOutput.highlights[0].seconds, 42);
    });

    it('blocks polluted nav actresses/tags and cross-code sidebar synopsis in extractMetadataFromDocument', () => {
        const mkEl = (text, inNav = false, alt = '') => ({
            textContent: text,
            getAttribute: (k) => (k === 'content' ? text : ''),
            closest: (sel) => (inNav && /nav|aside/i.test(sel) ? {} : null),
            querySelector: (sel) => (sel === 'img' && alt ? { getAttribute: () => alt } : null)
        });
        const fakeDoc = {
            location: { href: 'https://jable.tv/videos/abf-029/', hostname: 'jable.tv' },
            title: 'ABF-029 完全主観×鬼イカせ 涼森玲夢',
            querySelector(sel) {
                if (sel === 'h1') return mkEl('ABF-029 完全主観×鬼イカせ 涼森玲夢');
                if (sel.includes('meta[name="description"]')) return mkEl('免費高清AV在線看，無需下載看到飽。');
                if (sel.includes('meta[property="og:description"]')) return mkEl('ABF-181 完全主觀 青野瑞希');
                if (sel.includes('.video-info')) return fakeDoc;
                return null;
            },
            querySelectorAll(sel) {
                if (sel.includes('.models')) {
                    return [
                        mkEl('👩 按女優', true),
                        mkEl('涼', false, '涼森玲夢'),
                        mkEl('女優排行 NOV 2026', false)
                    ];
                }
                if (sel.includes('.tags')) {
                    return [mkEl('📚 按主題', true), mkEl('絲襪', false)];
                }
                return [];
            }
        };

        const cleaned = extractMetadataFromDocument(fakeDoc, 'ABF-029', 'jable.tv');
        assert.deepEqual(cleaned.actresses, ['涼森玲夢']);
        assert.deepEqual(cleaned.tags, ['絲襪']);
        assert.equal(cleaned.synopsis, '');
    });

    it('resolves exact seconds via cue line index & pre-computes resolved comment timestamps without LLM math', async () => {
        LlmService.saveConfig({
            enabled: true,
            baseUrl: 'https://apihub.agnes-ai.com/v1',
            model: 'agnes-3.0-flash',
            apiKey: 'sk-test-v3'
        });

        let lastPrompt = '';
        let lastMaxTokens = 0;
        gmResponder = (opts) => {
            const body = JSON.parse(opts.data);
            lastPrompt = body.messages[1].content;
            lastMaxTokens = body.max_tokens;
            opts.onload({
                status: 200,
                finalUrl: opts.url,
                responseText: JSON.stringify({
                    choices: [{
                        message: {
                            content: JSON.stringify({
                                brief: { highlights: '看点', warnings: '暂无', consensus: '佳作' },
                                highlights: [{ subLine: 2, seconds: 9999, tag: '胁迫', reason: '真实台词锚点', sources: ['sub'], score: 95 }],
                                skipZones: [],
                                commentTags: []
                            })
                        }
                    }]
                })
            });
        };

        const cues = [
            { start: 91, end: 95, text: '我正在做晚饭' },
            { start: 3050, end: 3060, text: '快点清理办公室桌面' },
            { start: 10343, end: 10350, text: '留在这静静地出来，不要出声' }
        ];

        const fgRes = await buildHighlightGraphWithLlm({
            avcode: 'ABF-015',
            cues,
            comments: [
                { id: 'c-cd', text: '-1:02:15 顶级' },
                { id: 'c-six', text: '015215 嗦的好棒' },
                { id: 'c-cn', text: '两个小时34分钟开始的主观后入看一次冲一次' }
            ],
            videoDuration: 12965
        });
        assert.equal(fgRes.ok, true);
        assert.equal(lastMaxTokens, 3200);
        assert.ok(lastPrompt.includes('t=9230s'), '倒数时间 -1:02:15 必须被预先校准为正向 t=9230s');
        assert.ok(lastPrompt.includes('t=6735s'), '6位紧凑格式 015215 必须被预先解析为 t=6735s');
        assert.ok(lastPrompt.includes('t=9240s'), '中文“两个小时34分钟”必须被解析为 t=9240s');
        assert.equal(fgRes.graph.highlights[0].seconds, 10343);
    });

    it('drops forged sub/inferred timestamps and zero-width skipZones when subtitles & crowdPeaks are absent', async () => {
        LlmService.saveConfig({
            enabled: true,
            baseUrl: 'https://apihub.agnes-ai.com/v1',
            model: 'agnes-3.0-flash',
            apiKey: 'sk-test-nosub'
        });

        gmResponder = (opts) => {
            opts.onload({
                status: 200,
                finalUrl: opts.url,
                responseText: JSON.stringify({
                    choices: [{
                        message: {
                            content: JSON.stringify({
                                brief: { highlights: '两小时后高能', warnings: '前段略慢', consensus: '口碑好' },
                                highlights: [
                                    { seconds: 0, endSeconds: 7200, subLine: 0, tag: '伪造字幕', reason: '无字幕捏造', sources: ['sub'], score: 90 },
                                    { seconds: 7200, endSeconds: 8400, tag: '强度峰值', reason: '2h后不错', sources: ['comment'], score: 95 },
                                    { seconds: 7210, endSeconds: 14338, tag: '重复高光', reason: '两小时后精华', sources: ['comment'], score: 88 }
                                ],
                                skipZones: [
                                    { seconds: 14338, endSeconds: 14338, reason: '结尾边界凑数' },
                                    { seconds: 0, endSeconds: 3600, reason: '前段节奏慢' }
                                ],
                                commentTags: [
                                    { idx: 0, sentiment: 'positive', isCountdown: false, inferredSeconds: 7200, note: '两小时好评' },
                                    { idx: 1, sentiment: 'critique', isCountdown: false, inferredSeconds: 3600, note: '无时间纯感想' }
                                ]
                            })
                        }
                    }]
                })
            });
        };

        const res = await buildHighlightGraphWithLlm({
            avcode: 'XRW-813',
            cues: [],
            crowdPeaks: [],
            comments: [
                { id: 'c-real', text: '两小时后的强度不错' },
                { id: 'c-nots', text: '耐看漂亮高颜值' }
            ],
            videoDuration: 14338
        });

        assert.equal(res.ok, true);
        assert.equal(res.graph.highlights.length, 1, '必须过滤掉伪造的 sub 高光与重复的 7210s 高光');
        assert.equal(res.graph.highlights[0].seconds, 7200);
        assert.equal(res.graph.skipZones.length, 0, '无字幕时严禁保留任何猜测的片头或中后段 skipZones');
        assert.equal(res.graph.commentInsights['c-real'].sentiment, 'hype', 'positive 应归一化为 hype');
        assert.equal(res.graph.commentInsights['c-nots'].sentiment, 'warn', 'critique 应归一化为 warn');
        assert.equal(res.graph.commentInsights['c-nots'].inferredSeconds, null, '无字幕无波峰时严禁盲猜无时间评论秒数');
    });

    it('never coerces subLine=null or dummy subLine=0 on comment highlights to L0 and upgrades cached partial Chinese hour timestamps', async () => {
        LlmService.saveConfig({
            enabled: true,
            baseUrl: 'https://apihub.agnes-ai.com/v1',
            model: 'agnes-3.0-flash',
            apiKey: 'sk-test-subline-null'
        });

        let lastPrompt = '';
        gmResponder = (opts) => {
            const payload = JSON.parse(opts.data || '{}');
            lastPrompt = payload.messages?.map((m) => m.content).join('\n') || '';
            opts.onload({
                status: 200,
                finalUrl: opts.url,
                responseText: JSON.stringify({
                    choices: [{
                        message: {
                            content: JSON.stringify({
                                brief: { highlights: '多段真实高能与中字结合', warnings: '暂无明显雷点', consensus: '口碑不错' },
                                highlights: [
                                    { seconds: 9240, endSeconds: 9300, subLine: null, tag: '主观后入', reason: '两个小时34分高能', sources: ['comment'], score: 92 },
                                    { seconds: 4260, endSeconds: 4320, subLine: null, tag: '经典片段', reason: '71分钟推荐', sources: ['comment'], score: 88 },
                                    { seconds: 6735, endSeconds: 6868, subLine: 0, tag: '后半推荐', reason: '假零号subLine不覆盖', sources: ['comment'], score: 85 },
                                    { seconds: 4930, endSeconds: 5089, subLine: 1, tag: '正片对齐', reason: '真字幕行仍对齐', sources: ['sub'], score: 95 }
                                ],
                                skipZones: [],
                                commentTags: []
                            })
                        }
                    }]
                })
            });
        };

        const res = await buildHighlightGraphWithLlm({
            avcode: 'ABF-015',
            forceRefresh: true,
            cues: [
                { start: 17, end: 21, text: '你好呀，今天真热啊' },
                { start: 4942, end: 4948, text: '不要这样，已经不行了' }
            ],
            comments: [
                {
                    id: 'c-cached-partial',
                    text: '两个小时34分钟开始的主观后入，好久没看到',
                    timestamps: [{ raw: '34分钟', seconds: 2040 }]
                }
            ],
            videoDuration: 12965
        });

        assert.equal(res.ok, true);
        assert.ok(lastPrompt.includes('t=9240s'), '即使缓存评论预存了 34分钟=2040s，也必须升级为 t=9240s');
        assert.ok(!lastPrompt.includes('t=2040s'), '不应保留被截断的假 2040s');
        assert.equal(res.graph.highlights.length, 4, '4个不同时段高光绝不能因 subLine=null 合并成1个L0');
        assert.deepEqual(
            res.graph.highlights.map((h) => h.seconds),
            [4260, 4942, 6735, 9240],
            'comment 高光应保留真实 seconds，真 sub 来源仍对齐 L1(4942s)'
        );
    });

    it('penalizes Whisper polite hallucination tracks & sparse MT peers, and passes altCues cross-check to LLM', async () => {
        const { scoreSubtitleQuality, computeTrackContentFingerprint } = await import('../src/player/subtitles/SubtitleQualityScorer.js');

        // 构造含大量 "你好/谢谢/你太棒了/Chico/感谢您的观看" 的 Whisper 劣质轨 (MIAA-950 实测模式)
        const whisperBadCues = Array.from({ length: 60 }, (_, idx) => ({
            start: idx * 100 + 5,
            end: idx * 100 + 12,
            text: idx % 3 === 0
                ? '你好 谢谢 女士，你好吗 我很好 你太棒了 Chico 在等你'
                : (idx === 16 || idx === 31 ? '感谢您的观看' : `对白段落 ${idx} 今天状态不错`)
        }));
        const normalFullCues = Array.from({ length: 180 }, (_, idx) => ({
            start: idx * 35 + 5,
            end: idx * 35 + 11,
            text: `第 ${idx} 段完整对白，老板来到家里谈工作与生活细节`
        }));
        const sparseMtCues = Array.from({ length: 45 }, (_, idx) => ({
            start: idx * 140 + 5,
            end: idx * 140 + 12,
            text: `稀疏机翻台词段落 ${idx}`
        }));

        const badQ = scoreSubtitleQuality(whisperBadCues, { videoDurationSec: 6500 });
        assert.ok(badQ.reasons.includes('whisper_polite_noise'), '必须识别 Whisper 礼貌语/音译噪声簇');
        assert.ok(badQ.reasons.includes('whisper_hallucination'), '必须识别 "感谢您的观看" 等幻觉水印');
        assert.ok(badQ.sqi < 75, `Whisper 幻觉轨应显著降分，实际=${badQ.sqi}`);

        const fullQ = scoreSubtitleQuality(normalFullCues, { videoDurationSec: 6500 });
        const sparseQ = scoreSubtitleQuality(sparseMtCues, { videoDurationSec: 6500 });
        const pickedSparseVsFull = selectBestQualityCandidate([
            { item: { id: 'sparse-mt', machineTranslated: true }, parsed: { cues: sparseMtCues }, quality: sparseQ },
            { item: { id: 'full-human', machineTranslated: false }, parsed: { cues: normalFullCues }, quality: fullQ }
        ]);
        assert.equal(pickedSparseVsFull?.item?.id, 'full-human', '完整非机翻轨应稳胜残缺/稀疏轨');
        assert.equal(computeTrackContentFingerprint(whisperBadCues), computeTrackContentFingerprint([...whisperBadCues]));

        LlmService.saveConfig({
            enabled: true,
            baseUrl: 'https://apihub.agnes-ai.com/v1',
            model: 'agnes-3.0-flash',
            apiKey: 'sk-test-alt-cues'
        });
        let capturedPrompt = '';
        gmResponder = (opts) => {
            const payload = JSON.parse(opts.data || '{}');
            capturedPrompt = payload.messages?.map((m) => m.content).join('\n') || '';
            opts.onload({
                status: 200,
                finalUrl: opts.url,
                responseText: JSON.stringify({
                    choices: [{
                        message: {
                            content: JSON.stringify({
                                brief: { highlights: '克制客观总结', warnings: '无', consensus: '口碑良' },
                                highlights: [],
                                skipZones: [],
                                commentTags: []
                            })
                        }
                    }]
                })
            });
        };

        const fgRes = await buildHighlightGraphWithLlm({
            avcode: 'MIAA-950',
            forceRefresh: true,
            cues: [
                { start: 100, end: 110, text: '感谢您的观看' },
                { start: 994, end: 1002, text: '你好 谢谢 你太棒了 Chico' },
                { start: 2000, end: 2012, text: '老板要求加班并提出无理条件' }
            ],
            altCues: [
                { start: 994, end: 1002, text: '不要碰我，老公还在出差' }
            ],
            altTitle: '备选人工轨',
            comments: [{ id: 'c1', text: '节奏紧凑演技在线' }],
            videoDuration: 7200
        });
        assert.equal(fgRes.ok, true);
        assert.ok(!capturedPrompt.includes('感谢您的观看'), '压缩时间轴时应剔除 Whisper 水印行');
        assert.ok(capturedPrompt.includes('副字幕交叉参考'), '存在噪声时应附加副字幕交叉参考文本');
        assert.ok(capturedPrompt.includes('反幻觉硬约束'), 'Prompt 必须包含反台词物理脑补硬约束');
    });

    it('SubtitleManager waitUntilReady awaits pending init/autoPick and CommentPanel exposes -1 AI screen', async () => {
        const { SubtitleManager } = await import('../src/player/subtitles/SubtitleManager.js');
        const fakeMgr = Object.create(SubtitleManager.prototype);
        fakeMgr.avcode = 'MIAA-950';
        fakeMgr.cues = [];
        fakeMgr.playerCore = { options: { playerState: { settings: { subtitleAutoBest: true } } } };
        fakeMgr._autoSearchedCodes = new Set();
        fakeMgr._hasSavedFavorite = () => false;
        fakeMgr._initPromise = new Promise((r) => setTimeout(() => {
            fakeMgr.cues = [{ start: 10, end: 14, text: '延迟就绪字幕' }];
            r();
        }, 25));
        const gateRes = await fakeMgr.waitUntilReady({ timeoutMs: 800 });
        assert.equal(gateRes.ready, true);
        assert.equal(gateRes.cueCount, 1);

        // 超时降级场景：超过超时窗后仍返回 pending=true 供 AI 先走评论兜底再升级
        const slowMgr = Object.create(SubtitleManager.prototype);
        slowMgr.avcode = 'MIAA-950';
        slowMgr.cues = [];
        slowMgr.playerCore = { options: { playerState: { settings: { subtitleAutoBest: false } } } };
        slowMgr._autoSearchedCodes = new Set();
        slowMgr._hasSavedFavorite = () => true;
        slowMgr._initPromise = new Promise((r) => setTimeout(r, 1200));
        const timedOutRes = await slowMgr.waitUntilReady({ timeoutMs: 500 });
        assert.equal(timedOutRes.ready, false);
        assert.equal(timedOutRes.pending, true);

        const cpSrc = fs.readFileSync(path.resolve('src/player/controls/CommentPanel.js'), 'utf8');
        const subCss = fs.readFileSync(path.resolve('src/player/ui/styles/02_components/_subtitle_insights.css'), 'utf8');
        assert.ok(cpSrc.includes("key: 'ai'") && cpSrc.includes('getViewSources()'), 'CommentPanel 必须把 AI 简报作为首位 (-1 屏) 同级视图');
        assert.ok(cpSrc.includes('id="tm-comment-section-ai"'), 'CommentPanel 必须渲染 #tm-comment-section-ai 以支持左右滑动切换');
        assert.ok(cpSrc.includes('onSubtitleApplied') && cpSrc.includes('_pendingAiSubtitleUpgrade'), '字幕延迟就绪后必须支持自动补全/升级 AI 简报');
        assert.ok(subCss.includes('.mp-ai-screen-body') && subCss.includes('.mp-ai-brief-notice'), '样式表必须包含 -1 屏与降级提示样式');
    });

    it('skips LLM cleanly when subtitle is low-trust & no comment/crowd anchors exist, and filters untrusted subtitles when comments have timestamps', async () => {
        LlmService.saveConfig({
            enabled: true,
            baseUrl: 'https://apihub.agnes-ai.com/v1',
            model: 'agnes-3.0-flash',
            apiKey: 'sk-test-gate'
        });
        let llmCalls = 0;
        let lastUserPrompt = '';
        gmResponder = (opts) => {
            llmCalls += 1;
            const body = JSON.parse(opts.data || '{}');
            lastUserPrompt = body.messages?.[1]?.content || '';
            opts.onload({
                status: 200,
                finalUrl: opts.url,
                responseText: JSON.stringify({
                    choices: [{
                        message: {
                            content: JSON.stringify({
                                brief: { highlights: '仅基于评论定位', warnings: '暂无', consensus: '口碑良' },
                                highlights: [
                                    { seconds: 3853, confidence: 'high', tag: '口水高能', reason: '评论实锤', sources: ['comment'], score: 90 },
                                    { seconds: 900, confidence: 'low', tag: '猜测跳过', reason: '把握不足', sources: ['comment'], score: 80 }
                                ],
                                skipZones: [],
                                commentTags: []
                            })
                        }
                    }]
                })
            });
        };

        const badQuality = { sqi: 31, reasons: ['whisper_polite_noise', 'sanitized_mt'] };
        const fakeLongCues = Array.from({ length: 45 }, (_, i) => ({
            start: i * 100,
            end: i * 100 + 5,
            text: `Structurer 先生你好谢谢 Chico ${i}`
        }));

        // 1. NKKD-297/NKKD-351 场景：低质字幕 + 无时间戳评论（即使传了低样本 crowdPeaks） -> 直接熔断跳过，0次请求模型
        const skipFgNoPeak = await buildHighlightGraphWithLlm({
            avcode: 'NKKD-297',
            cues: fakeLongCues,
            subtitleQuality: badQuality,
            comments: [{ id: 'c1', text: '这部看着挺不错的，可惜无时间点' }],
            crowdPeaks: [],
            forceRefresh: true
        });
        const skipFgWithCrowd = await buildHighlightGraphWithLlm({
            avcode: 'NKKD-297',
            cues: fakeLongCues,
            subtitleQuality: badQuality,
            comments: [{ id: 'c1', text: '这部看着挺不错的，可惜无时间点' }],
            crowdPeaks: [{ seconds: 2400, intensity: 1 }],
            forceRefresh: true
        });
        assert.equal(skipFgNoPeak.skipped, true, '低可信字幕且无时间戳时必须跳过 AI 导览');
        assert.equal(skipFgWithCrowd.skipped, true, '停用低样本热力驱动后，仅有 crowdPeaks 不得再强行触发 AI 导览');
        assert.equal(llmCalls, 0, '证据不足时严禁浪费 Token 强行请求模型');

        // 2. MIAA-950 场景：低质字幕 + 有真实时间戳评论 -> 隔离坏字幕正文，仅喂真实评论，并过滤 confidence=low
        const rescuedFg = await buildHighlightGraphWithLlm({
            avcode: 'MIAA-950',
            cues: fakeLongCues,
            subtitleQuality: { sqi: 55, reasons: ['whisper_polite_noise'] },
            comments: [{ id: 'c2', text: '1:04:13 想喝她的口水' }],
            crowdPeaks: [],
            videoDuration: 7200,
            forceRefresh: true
        });
        assert.equal(rescuedFg.ok, true);
        assert.equal(llmCalls, 1);
        assert.ok(!lastUserPrompt.includes('Structurer 先生'), '劣质字幕正文绝不能传入 Prompt 污染判断');
        assert.equal(rescuedFg.graph.highlights.length, 1, 'confidence=low 猜测条目必须被过滤');
        assert.equal(rescuedFg.graph.highlights[0].seconds, 3853);
    });

    it('Debug 批量实测解析缓存与全链路 WebDAV 上传应完整闭环', async () => {
        resetAll();
        const raw = [
            '# 测试清单',
            'https://missav.ws/cn/miaa-950',
            'NKKD-351, miaa-950',
            '// 注释行忽略',
            'not-a-code'
        ].join('\n');
        saveBatchText(raw);
        assert.equal(loadSavedBatchText(), raw);
        assert.deepEqual(parseBatchCodes(raw), ['MIAA-950', 'NKKD-351']);

        const clearEmpty = await SubtitleRepository.clearLocal({ codes: ['MIAA-950'] });
        assert.equal(clearEmpty.clearedCount, 0);

        SyncManager.saveWebDavConfig({
            url: 'http://192.168.1.10:5005/backup',
            username: 'chen',
            password: 'secret',
            enabled: true
        });
        LlmService.saveConfig({
            enabled: true,
            baseUrl: 'https://llm.test/v1',
            model: 'gpt-4o-mini',
            apiKey: 'sk-test',
            aiDebugEnabled: false,
            aiDebugDir: 'logs/ai-debug'
        });

        const samplePhrases = [
            '今天加班好累啊，我们先聊聊企划案进度吧。',
            '部长说这次项目非常关键，需要全力配合。',
            '外面的雨下得好大，今晚恐怕赶不上末班车了。',
            '你刚才喝了那么多酒，现在头还晕吗？',
            '别站在玄关吹风了，快进来喝杯热茶暖暖身子。',
            '其实我一直有件事想找机会跟你说清楚。',
            '手机怎么突然没电了，这里信号也不太好。',
            '门锁好像坏了，今晚只能暂时在这里过夜。'
        ];
        const uploadedPayloads = [];
        const srtContent = Array.from({ length: 48 }, (_, i) => {
            const startSec = i * 40;
            const mm1 = String(Math.floor(startSec / 60)).padStart(2, '0');
            const ss1 = String(startSec % 60).padStart(2, '0');
            const mm2 = String(Math.floor((startSec + 4) / 60)).padStart(2, '0');
            const ss2 = String((startSec + 4) % 60).padStart(2, '0');
            const lineA = samplePhrases[i % samplePhrases.length];
            const lineB = samplePhrases[Math.floor(i / samplePhrases.length) % samplePhrases.length];
            return `${i + 1}\n00:${mm1}:${ss1},000 --> 00:${mm2}:${ss2},000\n${lineA}${lineB}\n`;
        }).join('\n');

        gmResponder = (opts) => {
            const url = String(opts.url || '');
            const method = String(opts.method || 'GET').toUpperCase();
            if (url.startsWith('http://192.168.1.10:5005')) {
                if (method === 'PROPFIND') {
                    return opts.onload?.({ status: 207, responseText: '<multistatus/>', finalUrl: url });
                }
                if (method === 'PUT') {
                    uploadedPayloads.push({ url, data: JSON.parse(opts.data) });
                    return opts.onload?.({ status: 201, responseText: '', finalUrl: url });
                }
                return opts.onload?.({ status: 200, responseText: '', finalUrl: url });
            }
            if (url.includes('api-shoulei-ssl.xunlei.com')) {
                return opts.onload?.({
                    status: 200,
                    responseText: JSON.stringify({
                        code: 0,
                        data: [{ cid: 'cid1', name: 'MIAA-950.zh.srt', url: 'https://sub.test/miaa-950.srt', language: 'zh', ext: 'srt', rate: 95 }]
                    }),
                    finalUrl: url
                });
            }
            if (url.includes('https://sub.test/miaa-950.srt')) {
                const buf = new TextEncoder().encode(srtContent).buffer;
                return opts.onload?.({ status: 200, response: buf, responseText: srtContent, finalUrl: url });
            }
            if (url.includes('jdforrepam.com/api/v2/search')) {
                return opts.onload?.({ status: 200, responseText: JSON.stringify({ data: { movies: [{ id: 'mv1' }] } }), finalUrl: url });
            }
            if (url.includes('jdforrepam.com/api/v1/movies/mv1/reviews')) {
                return opts.onload?.({
                    status: 200,
                    responseText: JSON.stringify({
                        data: { reviews: [{ id: 'r1', content: '31:20 剧情转折高能', created_at: '2026-10-01', user: { name: 'u1' }, score: 5 }] }
                    }),
                    finalUrl: url
                });
            }
            if (url.includes('/chat/completions')) {
                const body = JSON.parse(opts.data || '{}');
                const sys = body.messages?.[0]?.content || '';
                if (sys.includes('skipZones')) {
                    return opts.onload?.({
                        status: 200,
                        responseText: JSON.stringify({
                            choices: [{
                                message: {
                                    content: JSON.stringify({
                                        brief: { highlights: '31分剧情转折', warnings: '暂无明显雷点', consensus: '口碑不错' },
                                        highlights: [{ seconds: 1880, endSeconds: 1920, subLine: 47, confidence: 'high', tag: '转折', reason: '字幕与评论印证', sources: ['comment', 'sub'], score: 90 }],
                                        skipZones: [],
                                        commentTags: []
                                    })
                                }
                            }]
                        })
                    });
                }
                return opts.onload?.({
                    status: 200,
                    responseText: JSON.stringify({
                        choices: [{
                            message: {
                                content: JSON.stringify({
                                    summary: '职场加班对白剧情',
                                    chapters: [{ line: 2, seconds: 80, tag: '开场', headline: '谈论企划进度' }]
                                })
                            }
                        }]
                    })
                });
            }
            return opts.onload?.({ status: 404, responseText: '', finalUrl: url });
        };

        const progressEvents = [];
        const res = await AiBatchTestRunner.runBatch({
            codes: ['MIAA-950'],
            preferredLang: 'zh',
            clearLocalSubs: true,
            forceFresh: true,
            delayMs: 0,
            onProgress: (p) => progressEvents.push(p)
        });

        assert.equal(AiDebugLogger.isEnabled(), false, '批量实测结束后必须恢复原 aiDebugEnabled 状态');
        assert.equal(res.ok, true);
        assert.equal(res.completed, 1);
        assert.equal(res.uploadedCount, 1);
        assert.equal(res.results[0].commentsCount, 1);
        assert.ok(res.results[0].subSqi >= 75);
        assert.ok(res.results[0].hlOutcome.startsWith('ok('));
        assert.equal('subChOutcome' in res.results[0], false, '下线 AI 分幕后批量实测结果不再包含 subChOutcome');
        assert.equal(progressEvents.length, 2);

        const debugUploads = uploadedPayloads.filter((u) => u.url.includes('/logs/ai-debug/MIAA-950'));
        assert.ok(debugUploads.length >= 1, '至少上传一份 MIAA-950 完整 AI Debug 报告');
        const payload = debugUploads[debugUploads.length - 1].data;
        assert.equal(payload.avcode, 'MIAA-950');
        assert.ok(payload.contextReadiness?.subtitles?.autoPick);
        assert.ok(payload.contextReadiness?.comments?.initialLoad);
        assert.equal(payload.aiExecutions.length, 1);
        assert.equal(payload.aiExecutions[0].taskType, 'highlight_graph');
    });

    it('兼容 MIAB-357 全角单箭头时间戳、拦截 ABF-015 空洞稀疏轨、JavDB 域名轮换并剔除重叠/片尾冲突', async () => {
        resetAll();
        // 1. MIAB-357 畸形时间戳恢复
        const weirdSrt = [
            '0',
            '00：00：00.000-> 00：00：03.000',
            '  aisubs.app',
            '',
            '1',
            '00:00:31.216 -> 00:01:00.528',
            '  感谢您的辛勤工作。你应该休息一下。'
        ].join('\n');
        const parsed = parseSubtitles(weirdSrt, 'MIAB-357-zh-CN.srt');
        assert.equal(parsed.cues.length, 2);
        assert.equal(Math.round(parsed.cues[1].start), 31);

        // 2. ABF-015 稀疏断层拦截（90 句跨 3.3 小时，中间 5800 秒空白断层）
        const gappyCues = [
            ...Array.from({ length: 45 }, (_, i) => ({ start: 70 + i * 90, end: 74 + i * 90, text: `前半段对话内容句子编号${i}` })),
            ...Array.from({ length: 45 }, (_, i) => ({ start: 10095 + i * 35, end: 10099 + i * 35, text: `后半段结尾内容句子编号${i}` }))
        ];
        const gapQuality = scoreSubtitleQuality(gappyCues, {});
        assert.ok(gapQuality.reasons.includes('giant_gap_or_sparse'));
        assert.ok(gapQuality.sqi < 60, `预期高断层低密度轨被明显降权，实际 ${gapQuality.sqi}`);

        // 3. JavDB 主站返回 HTTP 200 限流/登录页时自动轮换备用域名
        const prevDomParser = globalThis.DOMParser;
        globalThis.DOMParser = class {
            parseFromString(html) {
                return {
                    querySelectorAll() {
                        if (html.includes('/v/ok999')) {
                            return [{ getAttribute: (k) => (k === 'href' ? '/v/ok999' : 'MIAA-950'), textContent: 'MIAA-950' }];
                        }
                        return [];
                    }
                };
            }
        };
        try {
            gmResponder = (opts) => {
                if (opts.url.startsWith(JAVDB_DOMAINS[0])) {
                    return opts.onload?.({ status: 200, responseText: '<html>請登錄帳號</html>', finalUrl: opts.url });
                }
                if (JAVDB_DOMAINS[1] && opts.url.startsWith(JAVDB_DOMAINS[1])) {
                    return opts.onload?.({ status: 200, responseText: '<div class="movie-list"><a href="/v/ok999" title="MIAA-950"></a></div>', finalUrl: opts.url });
                }
                return opts.onload?.({ status: 404, responseText: '', finalUrl: opts.url });
            };
            if (JAVDB_DOMAINS.length >= 2) {
                const jbRes = await fetchJavdbMovieId('MIAA-950');
                assert.equal(jbRes.movieId, 'ok999');
                assert.equal(jbRes.domain, JAVDB_DOMAINS[1]);
            }
        } finally {
            globalThis.DOMParser = prevDomParser;
        }

        // 4. LlmTasks 后处理：skipZones 不得吞掉 highlights、片尾 90s 纯字幕独白过滤、分幕 <60s 合并、isCountdown 不受模型幻觉影响
        LlmService.saveConfig({ enabled: true, baseUrl: 'https://llm.test/v1', model: 'gpt-4o-mini', apiKey: 'sk-test' });
        const goodCues = Array.from({ length: 120 }, (_, i) => ({
            start: i * 60,
            end: i * 60 + 6,
            text: `场景剧情对白片段内容${i}，继续推动故事发展。`
        }));
        gmResponder = (opts) => {
            const body = JSON.parse(opts.data || '{}');
            const sys = body.messages?.[0]?.content || '';
            if (sys.includes('skipZones')) {
                return opts.onload?.({
                    status: 200,
                    responseText: JSON.stringify({
                        choices: [{
                            message: {
                                content: JSON.stringify({
                                    brief: { highlights: '中段爆发', warnings: '无', consensus: '好' },
                                    highlights: [
                                        { seconds: 3600, endSeconds: 3720, confidence: 'high', tag: '按摩致高潮/', reason: '中段强对白', sources: ['sub'], score: 90 },
                                        { seconds: 7160, endSeconds: 7200, confidence: 'high', tag: '结局', reason: '片尾独白', sources: ['sub'], score: 88 }
                                    ],
                                    skipZones: [
                                        { seconds: 3550, endSeconds: 3750, reason: '冲突避坑' },
                                        { seconds: 1000, endSeconds: 1200, reason: '中后段字幕跳跃严重（L100）' },
                                        { seconds: 0, endSeconds: 180, reason: '纯片头铺垫' }
                                    ],
                                    commentTags: [
                                        { idx: 0, sentiment: 'hype', isCountdown: true, inferredSeconds: 3600, note: '正向评论' }
                                    ]
                                })
                            }
                        }]
                    })
                });
            }
            return opts.onload?.({
                status: 200,
                responseText: JSON.stringify({
                    choices: [{
                        message: {
                            content: JSON.stringify({
                                summary: '完整剧情线',
                                chapters: [
                                    { seconds: 454, tag: '指令', headline: '下达指令' },
                                    { seconds: 476, tag: '重复', headline: '22秒后重复' },
                                    { seconds: 1800, tag: '推进', headline: '中段展开' }
                                ]
                            })
                        }
                    }]
                })
            });
        };

        const fgRes = await buildHighlightGraphWithLlm({
            avcode: 'MVSD-372',
            cues: goodCues,
            comments: [{ id: 'c1', text: '1:00:00 太强了', countdownApplied: false }],
            videoDuration: 7200,
            forceRefresh: true
        });
        assert.equal(fgRes.ok, true);
        assert.equal(fgRes.graph.highlights.length, 1, '片尾 90s 纯 sub 高光必须过滤');
        assert.equal(fgRes.graph.highlights[0].seconds, 3600);
        assert.equal(fgRes.graph.highlights[0].tag, '按摩致高潮', 'tag 截断末尾斜杠必须清理');
        assert.equal(fgRes.graph.skipZones.length, 1, '重叠或含字幕/L100元术语的 skipZones 必须剔除');
        assert.equal(fgRes.graph.skipZones[0].seconds, 0);
        assert.equal(fgRes.graph.commentInsights.c1.isCountdown, false, 'commentInsights.isCountdown 必须跟随真实本地校准结果');

        // 无字幕无波峰时：含“推测/若无”臆测理由的 skipZones 必须剔除
        const prevGm = gmResponder;
        gmResponder = (opts) => opts.onload?.({
            status: 200,
            responseText: JSON.stringify({
                choices: [{
                    message: {
                        content: JSON.stringify({
                            brief: { highlights: '口爆', warnings: '无', consensus: '好' },
                            highlights: [{ seconds: 3600, endSeconds: 3660, confidence: 'high', tag: '射精', reason: '评论实锤', sources: ['comment'], score: 88 }],
                            skipZones: [{ seconds: 3600, endSeconds: 4200, reason: '推测中段铺垫若无高能可能较慢' }],
                            commentTags: []
                        })
                    }
                }]
            })
        });
        const noSubFg = await buildHighlightGraphWithLlm({
            avcode: 'ADN-384',
            cues: [],
            comments: [{ id: 'c1', text: '1:00:00 太强了' }],
            videoDuration: 7200,
            forceRefresh: true
        });
        gmResponder = prevGm;
        assert.equal(noSubFg.ok, true);
        assert.deepEqual(noSubFg.graph.skipZones, []);

        // 5. CAWD-367 实测漏左引号容错恢复 + 无时间评论 inferredSeconds=0 归 null
        const brokenSummaryJson = '{\n "summary": 女上司诱骗处男下属发生关系",\n "chapters": [{"seconds": 91, "tag": "起意", "headline": "占有欲"}]\n}';
        const repairedObj = LlmService.parseJsonFromLlm(brokenSummaryJson);
        assert.equal(repairedObj.summary, '女上司诱骗处男下属发生关系');
        assert.equal(repairedObj.chapters.length, 1);

        gmResponder = (opts) => opts.onload?.({
            status: 200,
            responseText: JSON.stringify({
                choices: [{
                    message: {
                        content: JSON.stringify({
                            brief: { highlights: '深吻', warnings: '无', consensus: '好' },
                            highlights: [{ seconds: 2690, confidence: 'high', tag: '颜射', reason: '字幕确认', sources: ['sub'], score: 90 }],
                            skipZones: [],
                            commentTags: [{ idx: 0, sentiment: 'hype', inferredSeconds: 0, note: '榨干' }]
                        })
                    }
                }]
            })
        });
        const zeroTsRes = await buildHighlightGraphWithLlm({
            avcode: 'IPZZ-004',
            cues: goodCues,
            comments: [{ id: 'c0', text: '榨干表现好评' }],
            videoDuration: 7200,
            forceRefresh: true
        });
        gmResponder = prevGm;
        assert.equal(zeroTsRes.ok, true);
        assert.equal(zeroTsRes.graph.commentInsights.c0.inferredSeconds, null);

        // 6. 长对白偶发礼貌/口癖词 (SSIS-456 / PRED-036 / SAME-157) 不应误杀，且 NETWORK_TIMEOUT 自动重试 1 次恢复
        const longCleanWithPolite = Array.from({ length: 600 }, (_, idx) => ({
            start: idx * 11 + 5,
            end: idx * 11 + 10,
            text: idx < 7 ? '早上好，非常感谢您的照顾' : `职场剧情对白第 ${idx} 句，今天加班到很晚`
        }));
        const longPoliteCtx = assessAiContextValue({ cues: longCleanWithPolite, videoDuration: 7200 });
        assert.ok(!longPoliteCtx.subReasons.includes('whisper_polite_noise'), '长字幕 1% 正常寒暄不得误判为 Whisper 礼貌噪声');
        assert.equal(longPoliteCtx.isSubTrustworthy, true);

        const longWithMildMt = Array.from({ length: 480 }, (_, idx) => ({
            start: idx * 14 + 5,
            end: idx * 14 + 10,
            text: idx < 8 ? `这是正确的，请继续第${idx}句` : `第 ${idx} 段自然剧情对话推动发展`
        }));
        const mildMtCtx = assessAiContextValue({ cues: longWithMildMt, videoDuration: 6800 });
        assert.ok(!mildMtCtx.subReasons.includes('sanitized_mt'), '低于 2.5% 比率的偶发口癖不得一票否决整轨');
        assert.equal(mildMtCtx.subSqi, 85, '偶发机翻口癖应适度区别于 100 分纯人工轨');
        assert.equal(mildMtCtx.isSubTrustworthy, true);

        const borderlineHighCtx = assessAiContextValue({
            cues: goodCues,
            subtitleQuality: { sqi: 76, reasons: ['whisper_polite_noise'] }
        });
        assert.equal(borderlineHighCtx.isSubTrustworthy, true, 'SQI>=75 且无结构性损坏时不应仅因单一温和标签一票否决');

        gmResponder = (opts) => opts.onload?.({
            status: 200,
            responseText: JSON.stringify({
                choices: [{
                    message: {
                        content: JSON.stringify({
                            brief: { highlights: '多人乱交', warnings: '时长较长', consensus: '纯口交无插入前情，注意区分' },
                            highlights: [{ seconds: 112, confidence: 'high', tag: '乱交启动', reason: '字幕确认', sources: ['sub'], score: 85 }],
                            skipZones: [],
                            commentTags: []
                        })
                    }
                }]
            })
        });
        const echoRes = await buildHighlightGraphWithLlm({
            avcode: 'SSNI-001',
            cues: goodCues,
            comments: [],
            videoDuration: 7200,
            forceRefresh: true
        });
        gmResponder = prevGm;
        assert.equal(echoRes.ok, true);
        assert.equal(echoRes.graph.brief.consensus, I18n.getAiLanguageSpec().noCommentConsensus);

        let retryCalls = 0;
        gmResponder = (opts) => {
            retryCalls += 1;
            if (retryCalls === 1) {
                opts.ontimeout?.();
                return;
            }
            opts.onload?.({
                status: 200,
                responseText: JSON.stringify({ choices: [{ message: { content: '{"ok":true}' } }] })
            });
        };
        const retryRes = await LlmService.chatCompletion({
            messages: [{ role: 'user', content: 'ping' }],
            timeoutMs: 6000
        });
        gmResponder = prevGm;
        assert.equal(retryCalls, 2, 'NETWORK_TIMEOUT 时应自动重试 1 次');
        assert.equal(retryRes.content, '{"ok":true}');

        // 7. 全局语言总控 (globalLang) 统一驱动 UI / 字幕优选 / AI 变量提示词 & 缓存分桶
        try {
            I18n.setGlobalLang('en');
            assert.equal(I18n.userLang, 'en');
            assert.equal(__('settings'), 'Settings');
            assert.equal(resolvePreferredSubtitleLang('auto', I18n.userLang), 'en');
            assert.equal(I18n.getAiLanguageSpec().promptName, 'English');
            const hashEn = buildVersionedTaskHash('highlight_graph', 'same');

            I18n.setGlobalLang('ja');
            assert.equal(I18n.userLang, 'ja');
            assert.equal(__('settings'), '設定');
            assert.equal(resolvePreferredSubtitleLang('auto', I18n.userLang), 'ja');
            assert.equal(I18n.getAiLanguageSpec().promptName, '日本語');
            const hashJa = buildVersionedTaskHash('highlight_graph', 'same');
            assert.notEqual(hashEn, hashJa, '切换全局语言总控后缓存哈希必须自动隔离');

            let briefPrompt = '';
            let fgPrompt = '';
            gmResponder = (opts) => {
                const payload = JSON.parse(opts.data || '{}');
                const sys = payload.messages?.[0]?.content || '';
                if (sys.includes('扫雷助手')) briefPrompt = sys;
                if (sys.includes('skipZones')) fgPrompt = sys;
                opts.onload?.({
                    status: 200,
                    responseText: JSON.stringify({
                        choices: [{
                            message: {
                                content: sys.includes('扫雷助手')
                                    ? '{"highlights":"H","warnings":"W","consensus":"Good","timestamps":[]}'
                                    : '{"brief":{"highlights":"H","warnings":"W","consensus":""},"highlights":[],"skipZones":[],"commentTags":[]}'
                            }
                        }]
                    })
                });
            };
            I18n.setGlobalLang('zh-CN');
            await summarizeCommentsWithLlm({ avcode: 'MIDV-207', comments: [{ text: '12:00 高能' }], forceRefresh: true });
            const fgJaSwitch = await (async () => {
                I18n.setGlobalLang('ja');
                return buildHighlightGraphWithLlm({ avcode: 'MIDV-207', cues: goodCues, comments: [], videoDuration: 7200, forceRefresh: true });
            })();
            gmResponder = prevGm;
            assert.ok(briefPrompt.includes('「简体中文」'), 'comment_brief Prompt 必须动态代入全局语言变量');
            assert.ok(fgPrompt.includes('「日本語」'), 'highlight_graph Prompt 必须动态代入全局语言变量');
            assert.equal(fgJaSwitch.graph.brief.consensus, I18n.getAiLanguageSpec('ja').noCommentConsensus);
        } finally {
            I18n.setGlobalLang('auto');
        }
    });

    it('strips trailing 24h WhisperJAV sentinel cues during parsing (EKDV-796 regression)', async () => {
        const { parseSubtitles } = await import('../src/player/subtitles/SubtitleFormat.js');
        const { scoreSubtitleQuality } = await import('../src/player/subtitles/SubtitleQualityScorer.js');

        const lines = Array.from({ length: 120 }, (_, i) => {
            const t0 = 60 + i * 60;
            const t1 = t0 + 4;
            const fmt = (sec) => {
                const h = String(Math.floor(sec / 3600)).padStart(2, '0');
                const m = String(Math.floor((sec % 3600) / 60)).padStart(2, '0');
                const s = String(sec % 60).padStart(2, '0');
                return `${h}:${m}:${s},000`;
            };
            return `${i + 1}\n${fmt(t0)} --> ${fmt(t1)}\n正常剧情对白第 ${i + 1} 句\n`;
        });
        lines.push('121\n23:59:58,000 --> 23:59:59,000\nWhisperJAV Colab 的潜艇\n');
        const parsed = parseSubtitles(lines.join('\n'), 'ekdv-796.srt');
        assert.equal(parsed.cues.length, 120, '必须剥离 23:59:58 末尾孤立水印句');
        const lastEnd = parsed.cues[parsed.cues.length - 1].end;
        assert.ok(lastEnd < 7300, `剥离后末尾结束时间应恢复正常影片跨度，实际=${lastEnd}`);
        const q = scoreSubtitleQuality(parsed.cues, { videoDurationSec: Math.ceil(lastEnd) });
        assert.ok(!q.reasons.includes('giant_gap_or_sparse'), `不得因 23:59 水印误触发 giant_gap_or_sparse: ${q.reasons}`);
    });

    it('uses proportional hallucination gating so rare 2-hit long tracks stay trustworthy (MIDV-264 regression)', async () => {
        const { scoreSubtitleQuality } = await import('../src/player/subtitles/SubtitleQualityScorer.js');
        const { assessAiContextValue } = await import('../src/services/LlmTasks.js');

        const longCues = Array.from({ length: 1679 }, (_, idx) => ({
            start: 30 + idx * 4.2,
            end: 30 + idx * 4.2 + 3.2,
            text: (idx === 900 || idx === 1100) ? '感谢您的观看' : `完整连续对白第 ${idx} 句今天发生了什么事`
        }));
        const longQ = scoreSubtitleQuality(longCues, { videoDurationSec: 7100 });
        assert.ok(!longQ.reasons.includes('whisper_hallucination'), `1679 句仅 2 句水印(0.12%)不应一票否决: ${longQ.reasons}`);
        assert.ok(longQ.sqi >= 85, `正常长轨 SQI 应保持高位，实际=${longQ.sqi}`);
        const ctx = assessAiContextValue({ cues: longCues, quality: longQ, comments: [], videoDuration: 7100 });
        assert.equal(ctx.isSubTrustworthy, true, '长字幕稀疏偶发 2 句片尾词应可安全放行选片导览');
    });

    it('exempts short pure-moan runs under 20 from consecutive_repetition while still catching sentence loops (EKDV-796 vs CEKD-004)', async () => {
        const { scoreSubtitleQuality } = await import('../src/player/subtitles/SubtitleQualityScorer.js');

        const moanCues = Array.from({ length: 120 }, (_, i) => ({
            start: 10 + i * 20,
            end: 13 + i * 20,
            text: (i >= 80 && i <= 87) ? '啊' : `正常剧情对白段落 ${i} 今天发生的事情`
        }));
        const moanQ = scoreSubtitleQuality(moanCues, { videoDurationSec: 2500 });
        assert.ok(!moanQ.reasons.includes('consecutive_repetition'), `单字拟声 8 连不应触发 consecutive_repetition: ${moanQ.reasons}`);
        assert.ok(moanQ.sqi >= 90, `豁免单字喘息连发后 SQI 应维持高分，实际=${moanQ.sqi}`);

        const sentenceLoopCues = Array.from({ length: 120 }, (_, i) => ({
            start: 10 + i * 20,
            end: 13 + i * 20,
            text: (i >= 80 && i <= 88) ? '我不知道' : `剧情对白 ${i} 对话内容`
        }));
        const loopQ = scoreSubtitleQuality(sentenceLoopCues, { videoDurationSec: 2500 });
        assert.ok(loopQ.reasons.includes('consecutive_repetition'), '真实整句 9 连重复必须继续扣分拦截');
    });

    it('supports up to 8 spaced highlights in highlight_graph and verifies SettingsV2/BatchFloat Stay passthrough guards', async () => {
        const fs = await import('node:fs');
        const { LlmService } = await import('../src/services/LlmService.js');
        const { buildHighlightGraphWithLlm } = await import('../src/services/LlmTasks.js');

        LlmService.saveConfig({
            enabled: true,
            featureHighlightFusion: true,
            baseUrl: 'https://api.example.com/v1',
            model: 'gpt-test',
            apiKey: 'sk-test-123456'
        });

        const longDialogueCues = Array.from({ length: 180 }, (_, idx) => ({
            start: 60 + idx * 45,
            end: 64 + idx * 45,
            text: `第 ${idx} 段完整高能对白节奏变化`
        }));
        const eightRawHighlights = Array.from({ length: 9 }, (_, i) => ({
            seconds: 120 + i * 700,
            endSeconds: 180 + i * 700,
            subLine: Math.min(179, i * 15),
            confidence: 'high',
            tag: `高能${i + 1}`,
            reason: `剧情第${i + 1}段高潮`,
            sources: ['sub'],
            score: 95 - i
        }));

        const prevGm = gmResponder;
        gmResponder = (opts) => {
            opts.onload?.({
                status: 200,
                responseText: JSON.stringify({
                    choices: [{
                        message: {
                            content: JSON.stringify({
                                brief: { highlights: '8段全程覆盖', warnings: '无', consensus: '' },
                                highlights: eightRawHighlights,
                                skipZones: [],
                                commentTags: []
                            })
                        }
                    }]
                })
            });
        };
        try {
            const res = await buildHighlightGraphWithLlm({
                avcode: 'HL8-TEST',
                cues: longDialogueCues,
                comments: [],
                videoDuration: 8200,
                forceRefresh: true
            });
            assert.equal(res.ok, true);
            assert.equal(res.graph.highlights.length, 6, 'AI 铁证节点上限应收敛为 6 条，宁缺毋滥不强凑');
        } finally {
            gmResponder = prevGm;
        }

        const settingsV2Src = fs.readFileSync('src/player/managers/settings_v2/SettingsV2Manager.js', 'utf8');
        const batchFloatSrc = fs.readFileSync('src/player/ui/BatchTestFloatModal.js', 'utf8');
        const surfaceSrc = fs.readFileSync('src/player/state/UISurfaceMachine.js', 'utf8');
        assert.ok(settingsV2Src.includes('UISurfaceMachine.bindOverlayGuard(panelEl'), 'SettingsV2 必须绑定防穿透事件黑洞守卫');
        assert.ok(batchFloatSrc.includes('UISurfaceMachine.bindOverlayGuard(root'), 'BatchTestFloatModal 必须绑定防穿透守卫');
        assert.ok(surfaceSrc.includes('videoWrapper.inert = hasAny'), '激活弹窗或设置时必须物理锁定底层视频 wrapper.inert');
    });

    it('exempts >=1000 unique-dialogue tracks from high_repetition and <=2-char short runs under 10 (JUQ-584 & MIDA-115)', async () => {
        const { scoreSubtitleQuality } = await import('../src/player/subtitles/SubtitleQualityScorer.js');
        const { assessAiContextValue, buildHighlightGraphWithLlm } = await import('../src/services/LlmTasks.js');
        const { LlmService } = await import('../src/services/LlmService.js');

        const dense2k = Array.from({ length: 2013 }, (_, i) => ({
            start: i * 3.5,
            end: i * 3.5 + 2.5,
            text: i < 988 ? (i % 10 === 0 ? '好舒服啊' : `重复感叹句 ${(i % 50)}`) : `完整独特剧情对白句子 ${i}`
        }));
        const q2k = scoreSubtitleQuality(dense2k, { videoDurationSec: 7402 });
        assert.ok(!q2k.reasons.includes('high_repetition'), `2013句且含上千条独特对白不应误标 high_repetition: ${q2k.reasons}`);
        assert.equal(assessAiContextValue({ cues: dense2k, subtitleQuality: q2k, comments: [], videoDuration: 7402 }).isSubTrustworthy, true);

        const shortAffirm = Array.from({ length: 808 }, (_, i) => ({
            start: i * 10,
            end: i * 10 + 3,
            text: (i >= 250 && i <= 257) ? '是的' : `正常剧情对话内容第 ${i} 句`
        }));
        const qShort = scoreSubtitleQuality(shortAffirm, { videoDurationSec: 8854 });
        assert.ok(!qShort.reasons.includes('consecutive_repetition'), `2字短应答8连不应触发 consecutive_repetition: ${qShort.reasons}`);
        assert.equal(assessAiContextValue({ cues: shortAffirm, subtitleQuality: qShort, comments: [], videoDuration: 8854 }).isSubTrustworthy, true);

        LlmService.saveConfig({ enabled: true, featureHighlightFusion: true, baseUrl: 'https://api.example.com/v1', model: 'gpt-test', apiKey: 'sk-test-123456', vibeTags: ['深喉口交', '剧情对白'] });
        let capturedSystem = '';
        const prevGm = gmResponder;
        gmResponder = (opts) => {
            const body = JSON.parse(opts.data || '{}');
            capturedSystem = body.messages?.[0]?.content || '';
            opts.onload?.({
                status: 200,
                responseText: JSON.stringify({ choices: [{ message: { content: '{"brief":{"highlights":"平淡","warnings":"看点少","consensus":""},"highlights":[],"skipZones":[],"commentTags":[]}' } }] })
            });
        };
        try {
            await buildHighlightGraphWithLlm({ avcode: 'FLAT-001', cues: shortAffirm, comments: [{ id: 'c1', text: '普通', likes: 1 }], videoDuration: 7200, forceRefresh: true });
            assert.ok(capturedSystem.includes('0-6条') && capturedSystem.includes('严禁'), 'Prompt 不得硬凑数量且应允许平淡片返回 0-2 条或 []');
            assert.ok(capturedSystem.includes('深喉口交') && capturedSystem.includes('剧情对白'), 'Prompt 必须注入用户关注维度加权');
        } finally {
            gmResponder = prevGm;
        }
    });

    it('separates pure plain dialogue (skipZones) from erotic combat dialogue (highlights) and renders heatmap skip-zone intervals', async () => {
        const { buildHighlightGraphWithLlm } = await import('../src/services/LlmTasks.js');
        const { LlmService } = await import('../src/services/LlmService.js');
        const { HeatmapManager } = await import('../src/player/managers/HeatmapManager.js');

        // 1. Without plot vibe tag, system prompt enforces pure plain dialogue -> skipZones, while erotic combat dialogue stays in highlights
        LlmService.saveConfig({ enabled: true, featureHighlightFusion: true, baseUrl: 'https://api.example.com/v1', model: 'gpt-test', apiKey: 'sk-test-skip', vibeTags: [] });
        let capturedSystemNoPlot = '';
        const prevGm = gmResponder;
        gmResponder = (opts) => {
            const body = JSON.parse(opts.data || '{}');
            capturedSystemNoPlot = body.messages?.[0]?.content || '';
            opts.onload?.({
                status: 200,
                responseText: JSON.stringify({
                    choices: [{
                        message: {
                            content: JSON.stringify({
                                brief: { highlights: '中段淫语骑乘高能', warnings: '前10分钟纯文戏偏慢', consensus: '建议跳过开场日常' },
                                highlights: [{ seconds: 1800, endSeconds: 2100, tag: '淫语骑乘', reason: '实战伴随高能羞辱对白', sources: ['comment'], score: 94 }],
                                skipZones: [
                                    { seconds: 1200, endSeconds: 1380, reason: '中场休息闲聊' },
                                    { seconds: 0, endSeconds: 600, kind: 'dialogue', reason: '开场纯文戏铺垫' },
                                    { seconds: 1600, endSeconds: 2600, kind: 'pacing', reason: '前段口交调教节奏相对拖沓' },
                                    { seconds: 5473, endSeconds: 5587, kind: 'dialogue', reason: '夫前对话与羞辱指令铺垫' },
                                    { seconds: 2900, endSeconds: 2962, kind: 'dialogue', reason: '实战间短暂日常寒暄过场' }
                                ],
                                commentTags: []
                            })
                        }
                    }]
                })
            });
        };

        let graph = null;
        try {
            const cues = Array.from({ length: 180 }, (_, i) => ({
                start: i * 20,
                end: i * 20 + 6,
                text: `第${i}段真实剧情对白与互动内容样本_${(i * 17) % 99}`
            }));
            const res = await buildHighlightGraphWithLlm({
                avcode: 'DRAMA-101',
                cues,
                comments: [{ id: 'c1', text: '10:00 前都是日常说话，30:00-35:00 边操边骂太顶了' }],
                videoDuration: 3600,
                vibeTags: [],
                forceRefresh: true
            });
            graph = res.graph;
            assert.equal(res.ok, true);
            assert.equal(graph.highlights.length, 1);
            assert.equal(graph.highlights[0].endSeconds, 2100);
        } finally {
            gmResponder = prevGm;
        }

        assert.ok(capturedSystemNoPlot.includes('分类边界') && capturedSystemNoPlot.includes('持续亲密接触密集发生处'), 'Prompt 应要求直达持续亲密互动现场起点，防止被片头单句挑逗截断');
        assert.ok(capturedSystemNoPlot.includes('语气与措辞规范') && capturedSystemNoPlot.includes('严禁把评论后半段的体位名称强套'), 'Prompt 应约束客观措辞并防跨时间点张冠李戴');
        assert.ok(!capturedSystemNoPlot.includes('直达开干') && capturedSystemNoPlot.includes('禁止使用“字幕铁证”'), 'Prompt 不得诱导过度肯定或粗俗“开干”措辞');
        assert.equal(graph.skipZones.length, 1, '聚焦片头铺垫跳过：中段(1200s)与含口交/调教或碎过场必须被全部拦截');
        assert.equal(graph.skipZones[0].seconds, 0);
        assert.equal(graph.skipZones[0].endSeconds, 600);
        assert.equal(graph.skipZones[0].kind, 'dialogue');

        // Verify cached pre-parsed comment timestamp ("16分"->960) upgrades to 990 via "16分三十秒" & explicit comment TS snaps hallucinated inferredSeconds (1165 -> 689)
        let capturedCnUser = '';
        gmResponder = (opts) => {
            const body = JSON.parse(opts.data || '{}');
            capturedCnUser = body.messages?.[1]?.content || '';
            return opts.onload?.({
                status: 200,
                responseText: JSON.stringify({
                    choices: [{
                        message: {
                            content: JSON.stringify({
                                highlights: [],
                                skipZones: [],
                                commentTags: [{ idx: 0, sentiment: 'hype', inferredSeconds: 1165, note: '精确吸附已知时间戳' }],
                                brief: { highlights: 'ok', warnings: '无', consensus: 'ok' }
                            })
                        }
                    }]
                })
            });
        };
        try {
            const parsedCnRes = await buildHighlightGraphWithLlm({
                avcode: 'MIAA-950-CN',
                cues: [{ start: 985, end: 995, text: '高能深喉吞咽片段' }],
                comments: [
                    { id: 'c0', text: '1:48:25这段倒着插不错', timestamps: [{ raw: '1:48:25', seconds: 689, isCountdown: true }], countdownApplied: true },
                    { id: 'cn1', text: '16分三十秒吞得太卖力了', timestamps: [{ raw: '16分', seconds: 960 }] }
                ],
                videoDuration: 7200,
                forceRefresh: true
            });
            assert.equal(parsedCnRes.ok, true);
            assert.ok(capturedCnUser.includes('t=990s(16:30)'), `缓存仅有16分(960)时也应通过“16分三十秒”补全为 t=990s(16:30), 实际: ${capturedCnUser}`);
            assert.equal(parsedCnRes.graph.commentInsights.c0.inferredSeconds, 689, '自带 resolvedTs 的评论不得被模型幻觉的 1165 覆盖');
        } finally {
            gmResponder = prevGm;
        }

        // 1b. Regression for MIAB-357:
        // (i) Without trustworthy subtitles & with crowdPeaks ignored: drop wave/plot fabricated highlights (2415/120), keep verified comment 3853s, and drop all skipZones
        // (ii) With trustworthy subtitles, keep ending NTR deepthroat highlight within last 90s when it contains action/NTR terms
        gmResponder = (opts) => {
            const body = JSON.parse(opts.data || '{}');
            const sys = body.messages?.[0]?.content || '';
            const usr = body.messages?.[1]?.content || '';
            assert.ok(sys.includes('skipZones 必须填 []'), '无字幕时必须显式禁止脑补任何 skipZones');
            assert.equal(usr.includes('社区回放波峰'), false, 'User Prompt 不得包含低样本社区波峰');
            return opts.onload?.({
                status: 200,
                responseText: JSON.stringify({
                    choices: [{
                        message: {
                            content: JSON.stringify({
                                brief: { highlights: '3853秒高能吞咽', warnings: '479-704秒过场已忽略', consensus: '好' },
                                highlights: [
                                    { seconds: 2415, endSeconds: 2535, confidence: 'high', tag: '深喉喉射', reason: '波峰定位深喉峰值', sources: ['wave'], score: 95 },
                                    { seconds: 120, endSeconds: 480, confidence: 'medium', tag: '强制口交', reason: '简介前段铺垫', sources: ['plot'], score: 76 },
                                    { seconds: 3853, endSeconds: 3920, confidence: 'high', tag: '口水深喉', reason: '评论实名推荐', sources: ['comment'], score: 92 }
                                ],
                                skipZones: [
                                    { seconds: 0, endSeconds: 120, kind: 'pacing', reason: '开场铺垫' },
                                    { seconds: 0, endSeconds: 60, kind: 'dialogue', sources: ['inferred'], reason: '片头铺垫无亲密行为' },
                                    { seconds: 8400, endSeconds: 8607, kind: 'dialogue', reason: '片尾结束，高能节点已消退' }
                                ],
                                commentTags: [
                                    { idx: 0, sentiment: 'like', inferredSeconds: 3853, note: '明确喜欢' },
                                    { idx: 1, sentiment: 'diss', inferredSeconds: null, note: '吐槽缺点' }
                                ]
                            })
                        }
                    }]
                })
            });
        };
        try {
            const miabNoSub = await buildHighlightGraphWithLlm({
                avcode: 'MIAB-357',
                cues: [],
                comments: [
                    { id: 'c1', text: '01:04:13 想喝口水', timestamps: [{ raw: '01:04:13', seconds: 3853 }] },
                    { id: 'c2', text: '爱乃零深喉表现力在线' }
                ],
                crowdPeaks: [{ seconds: 2475, intensity: 1 }],
                videoDuration: 8607,
                forceRefresh: true
            });
            assert.equal(miabNoSub.ok, true);
            assert.equal(miabNoSub.graph.highlights.length, 1, '无字幕时必须剔除 wave/plot 伪高光，仅保留评论实锤高光');
            assert.equal(miabNoSub.graph.highlights[0].seconds, 3853);
            assert.deepEqual(miabNoSub.graph.highlights[0].sources, ['comment']);
            assert.deepEqual(miabNoSub.graph.skipZones, [], '无字幕不知对白时不得保留任何假 skipZone');
            assert.equal(miabNoSub.graph.commentInsights.c1.sentiment, 'hype', 'like 应归一化为 hype');
            assert.equal(miabNoSub.graph.commentInsights.c2.sentiment, 'warn', 'diss 应归一化为 warn');
            assert.equal(miabNoSub.graph.brief.highlights, '01:04:13高能吞咽', 'brief 不应泄露 3853秒 原始机器秒数');
            assert.equal(miabNoSub.graph.brief.warnings, '07:59-11:44过场已忽略');
        } finally {
            gmResponder = prevGm;
        }

        const ntrSubCues = Array.from({ length: 180 }, (_, i) => ({
            start: i * 48,
            end: i * 48 + 8,
            text: i >= 178 ? '对不起老公，我不被深喉就爽不起来，去他妈的丈夫' : `真实场景剧情与对话发展片段 ${i}_${(i * 13) % 97}`
        }));
        gmResponder = (opts) => opts.onload?.({
            status: 200,
            responseText: JSON.stringify({
                choices: [{
                    message: {
                        content: JSON.stringify({
                            brief: { highlights: '片尾NTR当面深喉高潮', warnings: '前戏较短', consensus: '口碑不错' },
                            highlights: [
                                { seconds: 8560, endSeconds: 8605, confidence: 'high', tag: 'NTR结局', reason: '丈夫撞破仍卖力深喉无视丈夫', sources: ['sub'], score: 94 }
                            ],
                            skipZones: [],
                            commentTags: []
                        })
                    }
                }]
            })
        });
        try {
            const ntrRes = await buildHighlightGraphWithLlm({
                avcode: 'MIAB-357-SUB',
                cues: ntrSubCues,
                comments: [{ id: 'c1', text: '结尾超赞' }],
                videoDuration: 8607,
                forceRefresh: true
            });
            assert.equal(ntrRes.ok, true);
            assert.equal(ntrRes.graph.highlights.length, 1, '片尾 90s 内包含 NTR/深喉动作冲突的高潮不得被纯片尾过滤误杀');
        } finally {
            gmResponder = prevGm;
        }

        // 1c. Regression for MIDE-310 / IPX-192: 3-act balanced quota (>8 highlights), Traditional/Simplified erotic cue drop in mid-film skipZones + warnings cleanup, and anatomical role fix
        const mideCues = Array.from({ length: 160 }, (_, i) => {
            const start = i * 45;
            let text = `普通劇情對白片段 ${i}_${(i * 19) % 89}`;
            if (start >= 3670 && start <= 3850) {
                text = start === 3735 ? '陰莖都這麼大了，老師乳頭好舒服' : '再深一點好爽';
            }
            return { start, end: start + 6, text };
        });
        gmResponder = (opts) => opts.onload?.({
            status: 200,
            responseText: JSON.stringify({
                choices: [{
                    message: {
                        content: JSON.stringify({
                            brief: { highlights: '全片高能不断', warnings: '57:33-65:49 丝袜掉落寒暄纯文戏建议跳过', consensus: '口碑佳' },
                            highlights: [
                                { seconds: 600, endSeconds: 700, tag: '前段口交', reason: '早段卫生间挑逗口交', sources: ['sub'], score: 82 },
                                { seconds: 1500, endSeconds: 1620, tag: '前段手淫', reason: '讲台秘密手淫诱惑', sources: ['sub'], score: 83 },
                                { seconds: 2900, endSeconds: 3050, tag: '中段骑乘', reason: '中段高强度骑乘冲刺', sources: ['sub'], score: 84 },
                                { seconds: 4200, endSeconds: 4320, tag: '中段舔阴', reason: '女方用舌头深度刺激男方阴部致高潮', sources: ['sub'], score: 96 },
                                { seconds: 5100, endSeconds: 5250, tag: '舔穴', reason: '女生专注舔弄男生小穴', sources: ['sub'], score: 95 },
                                { seconds: 5400, endSeconds: 5550, tag: '后段深喉', reason: '连续深喉吞咽', sources: ['sub'], score: 91 },
                                { seconds: 5700, endSeconds: 5850, tag: '后段后入', reason: '后入强力顶撞', sources: ['sub'], score: 92 },
                                { seconds: 6000, endSeconds: 6150, tag: '高潮潮吹', reason: '剧烈喷水痉挛', sources: ['sub'], score: 93 },
                                { seconds: 6300, endSeconds: 6450, tag: '颜射收尾', reason: '浓精颜射特写', sources: ['sub'], score: 94 },
                                { seconds: 6600, endSeconds: 6800, tag: '内射连发', reason: '终场内射连发', sources: ['sub'], score: 95 }
                            ],
                            skipZones: [
                                { seconds: 0, endSeconds: 300, kind: 'dialogue', reason: '开场纯课堂铺垫' },
                                { seconds: 3453, endSeconds: 3949, kind: 'dialogue', reason: '丝袜掉落引发的寒暄过场' }
                            ],
                            commentTags: []
                        })
                    }
                }]
            })
        });
        try {
            const mideRes = await buildHighlightGraphWithLlm({
                avcode: 'MIDE-310-REG',
                cues: mideCues,
                comments: [],
                videoDuration: 7200,
                forceRefresh: true
            });
            assert.equal(mideRes.ok, true);
            assert.equal(mideRes.graph.highlights.length, 6, 'v4.0 高光数量上限应收敛至 6 条');
            const cunnilingusHl = mideRes.graph.highlights.find((h) => h.seconds === 4200);
            assert.ok(cunnilingusHl && /男方.*女方阴部/.test(cunnilingusHl.reason), `生理结构错置应自动纠偏，实际: ${cunnilingusHl?.reason}`);
            const cunnilingusHl2 = mideRes.graph.highlights.find((h) => h.seconds === 5100);
            assert.ok(cunnilingusHl2 && /男生.*女生小穴/.test(cunnilingusHl2.reason), `男生/女生舔穴错置也应自动纠偏，实际: ${cunnilingusHl2?.reason}`);
            assert.equal(mideRes.graph.skipZones.length, 1, '中段伪文戏 skipZone 必须被丢弃，仅保留片头直达开干');
            assert.equal(mideRes.graph.skipZones[0].seconds, 0);
            assert.ok(!mideRes.graph.brief.warnings.includes('57:33'), `已被拦截的伪 skipZone 时间点不得继续残留在 brief.warnings 中，实际: ${mideRes.graph.brief.warnings}`);
            const subMgrSrc = fs.readFileSync('src/player/subtitles/SubtitleManager.js', 'utf8');
            assert.equal(subMgrSrc.includes('mp-sub-ai-btn'), false, '下线 AI 智能分幕后 SubtitleManager 不得再挂载分幕按钮');
            const panelSrc = fs.readFileSync('src/player/controls/CommentPanel.js', 'utf8');
            assert.ok(panelSrc.includes('commentAiSkipIntro') && panelSrc.includes('跳过开场') && !panelSrc.includes('跳过开场铺垫 · 跳至'), 'CommentPanel 必须采用简洁清晰的「跳过开场 · MM:SS」主入口');
            assert.ok(panelSrc.includes('if (fusionRes?.skipped && !comments.length)'), 'CommentPanel 在图谱跳过且存在评论时不得早退，必须降级至评论简报');
        } finally {
            gmResponder = prevGm;
        }

        // 1d. Opening skipZone truncated < 30s must be discarded cleanly, and AiBatchTestRunner falls back to summarizeCommentsWithLlm (brief_ok)
        gmResponder = (opts) => {
            const url = String(opts.url || '');
            if (url.includes('/chat/completions')) {
                const body = JSON.parse(opts.data || '{}');
                const sys = body.messages?.[0]?.content || '';
                const reply = sys.includes('扫雷助手')
                    ? { highlights: '颜值在线', warnings: '男优较丑', consensus: '可看', timestamps: [] }
                    : { brief: { highlights: 'H', warnings: '00:00-01:20 铺垫', consensus: '' }, highlights: [{ seconds: 12, tag: '前戏铺垫', reason: '职场对话未开干', sources: ['sub'], score: 75 }], skipZones: [{ seconds: 0, endSeconds: 80, kind: 'dialogue', reason: '开场铺垫' }], commentTags: [] };
                return opts.onload?.({ status: 200, responseText: JSON.stringify({ choices: [{ message: { content: JSON.stringify(reply) } }] }) });
            }
            if (url.includes('jdforrepam.com/api/v2/search')) {
                return opts.onload?.({ status: 200, responseText: JSON.stringify({ data: { movies: [{ id: 'mv2' }] } }), finalUrl: url });
            }
            if (url.includes('jdforrepam.com/api/v1/movies/mv2/reviews')) {
                return opts.onload?.({ status: 200, responseText: JSON.stringify({ data: { reviews: [{ id: 'r2', content: '女主很美但男优劝退', created_at: '2026-10-01', user: { name: 'u2' }, score: 4 }] } }), finalUrl: url });
            }
            return opts.onload?.({ status: 404, responseText: '', finalUrl: url });
        };
        try {
            const shortCues = Array.from({ length: 30 }, (_, i) => ({
                start: i * 10,
                end: i * 10 + 4,
                text: i === 2 ? '乳头好硬快摸我' : `开场镜头片段 ${i}_${(i * 7) % 13}`
            }));
            const shortSkipRes = await buildHighlightGraphWithLlm({
                avcode: 'SHORT-SKIP',
                cues: shortCues,
                comments: [],
                videoDuration: 1800,
                forceRefresh: true
            });
            assert.equal(shortSkipRes.ok, true);
            assert.deepEqual(shortSkipRes.graph.highlights, [], '含“未开干/前戏铺垫”的纯开场对话不得留在 highlights 中');
            assert.deepEqual(shortSkipRes.graph.skipZones, [], '片头被色情词截断后不足30s(仅10s)必须丢弃，避免无效跳过按钮');

            const bannerCues = [
                { start: 0, end: 5, text: '(小恶魔制服美少女 偷偷玩弄老二' },
                { start: 22, end: 28, text: '今天先讲明治维新历史背景' },
                { start: 163, end: 170, text: '不想看内裤下面吗' }
            ];
            const bannerSkipRes = await buildHighlightGraphWithLlm({
                avcode: 'IPX-192-BANNER',
                cues: bannerCues,
                comments: [],
                videoDuration: 1800,
                forceRefresh: true
            });
            assert.equal(bannerSkipRes.ok, true);
            assert.equal(bannerSkipRes.graph.skipZones.length, 1, 't=0 括号片名花字不应误杀开场 22-80s 纯课堂铺垫');
            assert.equal(bannerSkipRes.graph.skipZones[0].endSeconds, 80);

            const fallbackBatch = await AiBatchTestRunner.runBatch({
                codes: ['BRF-101'],
                clearLocalSubs: false,
                forceFresh: true,
                delayMs: 0
            });
            assert.equal(fallbackBatch.ok, true);
            assert.equal(fallbackBatch.results[0].hlOutcome, 'brief_ok', '无字幕无时间戳但有评论时批量实测应自动降级到评论扫雷简报');
        } finally {
            gmResponder = prevGm;
        }

        // 2. HeatmapManager renders skipZones interval bands + bottom rail & resolves scrub tooltip labels
        class MockSvgEl {
            constructor(tag) {
                this.tagName = tag;
                this.attrs = {};
                this.dataset = {};
                this.style = {};
                this.children = [];
                this.parentNode = null;
            }
            setAttribute(k, v) {
                this.attrs[k] = String(v);
                if (k === 'class') this.className = String(v);
            }
            appendChild(ch) { ch.parentNode = this; this.children.push(ch); return ch; }
            insertBefore(ch) { return this.appendChild(ch); }
            remove() {
                if (this.parentNode) {
                    this.parentNode.children = this.parentNode.children.filter((x) => x !== this);
                    this.parentNode = null;
                }
            }
            querySelectorAll(sel) {
                const classes = sel.split(',').map((s) => s.trim().replace(/^\./, ''));
                return this.children.filter((c) => {
                    const clsList = String(c.attrs.class || c.className || '').split(/\s+/);
                    return classes.some((target) => clsList.includes(target));
                });
            }
        }
        const prevDoc = globalThis.document;
        const container = new MockSvgEl('div');
        globalThis.document = {
            createElementNS: (_ns, tag) => new MockSvgEl(tag)
        };
        try {
            const hm = new HeatmapManager({ targetVideo: { duration: 0 }, options: {} }, { progressBarContainer: container });
            hm._buildDom();
            // Set anchors/skipZones before duration is ready
            hm.setHighlightAnchors(graph.highlights, graph.skipZones);
            assert.equal(hm.svgElement.style.display, 'block', '存在 AI 避坑或高能点时 Heatmap SVG 应保持可见');
            // Simulate metadata duration becoming available
            hm.duration = 3600;
            hm.renderAiAnchorsSvg();

            const skipBands = hm.svgElement.querySelectorAll('.mp-heatmap-skip-zone');
            const skipBars = hm.svgElement.querySelectorAll('.mp-heatmap-skip-bar');
            const aiDots = hm.svgElement.querySelectorAll('.mp-heatmap-ai-dot');
            assert.equal(skipBands.length, 1);
            assert.equal(skipBars.length, 1);
            assert.equal(aiDots.length, 1);
            // Zone 0: 0..600s of 3600s => x=0.00, width=16.67
            assert.equal(skipBands[0].attrs.x, '0.00');
            assert.equal(skipBands[0].attrs.width, '16.67');
            assert.equal(skipBands[0].attrs.class, 'mp-heatmap-skip-zone is-dialogue');
            // Dot: 1800s => cx=50.00
            assert.equal(aiDots[0].attrs.cx, '50.00');

            assert.deepEqual(hm.getAiMarkerAtTime(300), { type: 'skip', kind: 'dialogue', label: '开场纯文戏铺垫' });
            assert.deepEqual(hm.getAiMarkerAtTime(1900), { type: 'highlight', label: '淫语骑乘' });
            assert.equal(hm.getAiMarkerAtTime(900), null);
        } finally {
            globalThis.document = prevDoc;
        }
    });

    it('records factual basis on AI outputs, imports capsules persistently via LoopManager, and auto-generates silently in CommentPanel', async () => {
        LlmService.saveConfig({
            enabled: true,
            baseUrl: 'https://apihub.agnes-ai.com/v1',
            model: 'agnes-3.0-flash',
            apiKey: 'sk-test-v4'
        });

        // 1. Both summarizeCommentsWithLlm & buildHighlightGraphWithLlm record factual basis + cachedAt and regenerate on forceRefresh
        let callIdx = 0;
        const prevGm = gmResponder;
        gmResponder = (opts) => {
            callIdx += 1;
            const body = JSON.parse(opts.data || '{}');
            const sys = body.messages?.[0]?.content || '';
            const payload = sys.includes('skipZones')
                ? {
                    skipZones: [{ startSeconds: 0, endSeconds: 420, kind: 'dialogue', reason: '纯剧情前戏' }],
                    highlights: [{ seconds: 780, endSeconds: 830, tag: '骑乘', reason: '第1次高能', score: 0.9 }],
                    vibeScore: 8.5,
                    vibeSummary: `第${callIdx}次图谱分析`,
                    commentInsights: []
                }
                : {
                    highlights: `第${callIdx}次实测卖点`,
                    warnings: '无明显雷点',
                    consensus: '节奏紧凑推荐',
                    timestamps: [{ seconds: 780, note: '高能骑乘' }]
                };
            opts.onload({
                status: 200,
                statusText: 'OK',
                responseHeaders: 'Content-Type: application/json\r\n',
                responseText: JSON.stringify({ choices: [{ message: { content: JSON.stringify(payload) } }] }),
                finalUrl: opts.url
            });
        };

        try {
            const sampleComments = [
                { id: 'c1', author: 'A', likes: 12, text: '13:00 开始超顶', rawText: '13:00 开始超顶', timestamps: [{ seconds: 780 }] }
            ];
            const briefFirst = await summarizeCommentsWithLlm({
                avcode: 'V4-101',
                comments: sampleComments,
                commentSources: ['Jable', 'JavDB'],
                videoDuration: 3600,
                metadata: { title: 'Test Movie', actors: ['Alice'] }
            });
            assert.equal(briefFirst.ok, true);
            assert.equal(briefFirst.fromCache, false);
            assert.ok(briefFirst.cachedAt > 0);
            assert.equal(briefFirst.brief.basis.commentsCount, 1);
            assert.deepEqual(briefFirst.brief.basis.commentSources, ['Jable', 'JavDB']);
            assert.equal(briefFirst.brief.basis.hasMetadata, true);
            assert.equal(briefFirst.brief.basis.hasSubtitles, false);

            // Second call hits 7-day cache even without recomputing
            const briefCached = await summarizeCommentsWithLlm({
                avcode: 'V4-101',
                comments: sampleComments,
                commentSources: ['Jable', 'JavDB'],
                videoDuration: 3600,
                metadata: { title: 'Test Movie', actors: ['Alice'] }
            });
            assert.equal(briefCached.fromCache, true);
            assert.equal(briefCached.brief.highlights, '第1次实测卖点');

            // forceRefresh: true bypasses 7-day cache and produces a fresh reply
            const briefRefreshed = await summarizeCommentsWithLlm({
                avcode: 'V4-101',
                comments: sampleComments,
                commentSources: ['Jable', 'JavDB'],
                videoDuration: 3600,
                metadata: { title: 'Test Movie', actors: ['Alice'] },
                forceRefresh: true
            });
            assert.equal(briefRefreshed.fromCache, false);
            assert.equal(briefRefreshed.brief.highlights, '第2次实测卖点');

            // Highlight graph captures cueCount, commentSources, and metadata basis
            const graphRes = await buildHighlightGraphWithLlm({
                avcode: 'V4-202',
                cues: [
                    { start: 10, end: 15, text: '欢迎回家' },
                    { start: 780, end: 790, text: '不行要去了' }
                ],
                comments: sampleComments,
                commentSources: ['MissAV'],
                videoDuration: 3600,
                metadata: { title: 'Graph Movie' },
                vibeTags: ['骑乘'],
                forceRefresh: true
            });
            assert.equal(graphRes.ok, true);
            assert.equal(graphRes.graph.basis.hasSubtitles, true);
            assert.equal(graphRes.graph.basis.cueCount, 2);
            assert.equal(graphRes.graph.basis.commentsCount, 1);
            assert.deepEqual(graphRes.graph.basis.commentSources, ['MissAV']);
            assert.equal(graphRes.graph.basis.hasVibeTags, true);
        } finally {
            gmResponder = prevGm;
        }

        // 2. LoopManager persistent AI capsule import removes colliding isAiSuggestion, deduplicates ±5s, and saves real tabs
        const { LoopManager } = await import('../src/player/managers/LoopManager.js');
        const { CommentPanel } = await import('../src/player/controls/CommentPanel.js');

        const prevCustomEvent = globalThis.CustomEvent;
        const prevDispatch = globalThis.window.dispatchEvent;
        const prevUiManager = globalThis.window.__missPlayerUIManager;
        const prevRaf = globalThis.requestAnimationFrame;
        const prevDoc = globalThis.document;
        const dispatched = [];
        const toastMessages = [];
        globalThis.CustomEvent = class CustomEvent {
            constructor(type, init = {}) {
                this.type = type;
                this.detail = init.detail;
            }
        };
        globalThis.window.dispatchEvent = (ev) => {
            dispatched.push(ev);
            return true;
        };
        globalThis.window.__missPlayerUIManager = {
            showRollingToast: (msg, dur, type) => toastMessages.push({ msg, dur, type })
        };
        globalThis.requestAnimationFrame = () => 1;

        class MockDomEl {
            constructor(tag = 'div') {
                this.tagName = tag.toUpperCase();
                this.className = '';
                this.id = '';
                this._textContent = '';
                this._innerHTML = '';
                this.dataset = {};
                this.attributes = {};
                this.style = {};
                this.children = [];
                this.parentNode = null;
                this.listeners = {};
                this.classList = {
                    add: (...cls) => {
                        const s = new Set(this.className.split(/\s+/).filter(Boolean));
                        cls.forEach((c) => s.add(c));
                        this.className = Array.from(s).join(' ');
                    },
                    remove: (...cls) => {
                        const s = new Set(this.className.split(/\s+/).filter(Boolean));
                        cls.forEach((c) => s.delete(c));
                        this.className = Array.from(s).join(' ');
                    },
                    toggle: (c, force) => {
                        const has = this.classList.contains(c);
                        const next = force !== undefined ? Boolean(force) : !has;
                        if (next) this.classList.add(c);
                        else this.classList.remove(c);
                        return next;
                    },
                    contains: (c) => this.className.split(/\s+/).filter(Boolean).includes(c)
                };
            }
            get textContent() {
                if (this._textContent) return this._textContent;
                if (this.children.length > 0) return this.children.map((c) => c.textContent).join('');
                return this._innerHTML.replace(/<[^>]+>/g, '');
            }
            set textContent(v) {
                this._textContent = String(v ?? '');
                this.children = [];
                this._innerHTML = '';
            }
            get innerHTML() { return this._innerHTML; }
            set innerHTML(v) {
                const raw = String(v ?? '');
                this._innerHTML = raw;
                if (raw.includes('tm-comment-section-body')) {
                    const sec = new MockDomEl('div');
                    sec.id = 'tm-comment-section-ai';
                    const body = new MockDomEl('div');
                    body.className = 'tm-comment-section-body mp-ai-screen-body';
                    sec.appendChild(body);
                    this.children = [sec];
                } else {
                    this.children = [];
                }
            }
            setAttribute(k, v) { this.attributes[k] = String(v); }
            getAttribute(k) { return this.attributes[k] ?? null; }
            appendChild(ch) { ch.parentNode = this; this.children.push(ch); return ch; }
            append(...nodes) {
                nodes.forEach((n) => {
                    if (typeof n === 'string') {
                        const span = new MockDomEl('span');
                        span.textContent = n;
                        this.appendChild(span);
                    } else if (n) {
                        this.appendChild(n);
                    }
                });
            }
            replaceChildren(...nodes) {
                this.children = [];
                this._innerHTML = '';
                this._textContent = '';
                this.append(...nodes);
            }
            addEventListener(evt, fn) {
                if (!this.listeners[evt]) this.listeners[evt] = [];
                this.listeners[evt].push(fn);
            }
            dispatch(evt) {
                const ev = { type: evt, target: this, stopPropagation() {}, preventDefault() {} };
                (this.listeners[evt] || []).forEach((fn) => fn(ev));
            }
            click() { this.dispatch('click'); }
            querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
            querySelectorAll(sel) {
                const groups = sel.trim().split(/\s+/).filter(Boolean);
                const matchToken = (node, grp) => {
                    if (grp.startsWith('#')) return node.id === grp.slice(1);
                    return grp.split('.').filter(Boolean).every((c) => node.classList.contains(c));
                };
                let scope = [this];
                for (const grp of groups) {
                    const nextScope = [];
                    const walk = (node) => {
                        for (const ch of node.children) {
                            if (matchToken(ch, grp)) nextScope.push(ch);
                            walk(ch);
                        }
                    };
                    scope.forEach(walk);
                    scope = nextScope;
                }
                return scope;
            }
        }

        const mockDoc = {
            body: new MockDomEl('body'),
            head: new MockDomEl('head'),
            documentElement: new MockDomEl('html'),
            getElementById: () => null,
            createElement: (tag) => new MockDomEl(tag),
            querySelector: () => null,
            querySelectorAll: () => []
        };
        globalThis.document = mockDoc;

        try {
            I18n.setGlobalLang('zh-CN');
            const lm = Object.create(LoopManager.prototype);
            let saveCalls = 0;
            lm.videoCode = 'V4-101';
            lm.playerCore = { targetVideo: { duration: 3600 } };
            lm.tabs = [
                { id: 'ai_tmp_1', startTime: 782, endTime: null, comment: '临时AI點', color: '#999', isAiSuggestion: true }
            ];
            lm._allocateColorForTime = () => '#8fa399';
            lm._sortTabs = () => { lm.tabs.sort((a, b) => a.startTime - b.startTime); };
            lm._saveTabs = () => {
                saveCalls += 1;
                globalThis.window.dispatchEvent(new globalThis.CustomEvent('mp_tabs_updated', {
                    detail: { videoCode: lm.videoCode, tabs: lm.tabs }
                }));
            };
            lm.renderTabs = () => {};
            lm._updateBottomSheet = () => {};

            const firstImp = lm.importAiTimestampToCapsules({
                seconds: 780,
                endSeconds: 830,
                tag: '骑乘',
                note: '第1次高能'
            });
            assert.equal(firstImp.ok, true);
            assert.equal(lm.tabs.length, 1, '导入后应替换掉同位置临时 isAiSuggestion 节点，只保留真实持久化胶囊');
            assert.equal(lm.tabs[0].isAiSuggestion, undefined);
            assert.equal(lm.tabs[0].startTime, 780);
            assert.equal(lm.tabs[0].endTime, 830);
            assert.equal(saveCalls, 1);

            const dupImp = lm.importAiTimestampToCapsules({ seconds: 783, tag: '骑乘', note: '邻近去重' });
            assert.equal(dupImp.ok, false);
            assert.equal(dupImp.duplicate, true);

            const batchImp = lm.importAllAiTimestampsToCapsules([
                { seconds: 781, tag: '骑乘', note: '已存在±5s内应跳过' },
                { seconds: 1450, tag: '冲刺', note: '高潮阶段' },
                { seconds: 1452, tag: '冲刺', note: '同批内±5s去重' }
            ]);
            assert.deepEqual(batchImp, { added: 1, skipped: 2 });
            assert.equal(lm.tabs.length, 2);
            assert.ok(dispatched.some((e) => e.type === 'mp_tabs_updated'));

            // 3. CommentPanel: auto-generation on player enter + regenerate/import UI + factual basis & disclaimer
            const panel = Object.create(CommentPanel.prototype);
            panel.videoCode = 'V4-101';
            panel.activeCommentSource = 'ai';
            panel.commentsList = new MockDomEl('div');
            panel.commentsList.innerHTML = '<div id="tm-comment-section-ai"><div class="tm-comment-section-body mp-ai-screen-body"></div></div>';
            panel.sites = {
                jable: { key: 'jable', name: 'Jable', comments: [{ id: 'c1', text: '13:00 高能', timestamps: [{ seconds: 780 }] }] },
                javdb: { key: 'javdb', name: 'JavDB', comments: [] }
            };
            panel.controlManager = { subtitleManager: { cues: [{ start: 10, end: 14, text: '测试台词' }] } };
            panel.playerCore = { controlManager: panel.controlManager, targetVideo: { duration: 3600 } };
            panel.getLoopManager = () => lm;
            panel.getTabs = () => lm.tabs;
            panel.updateTabBar = () => {};
            panel.renderCommentsList = () => {};
            panel._loadCachedAiBrief = async () => { panel._aiBriefData = null; };

            const genCalls = [];
            panel.generateAiBrief = async (opts = {}) => {
                genCalls.push(opts);
                panel._aiBriefData = {
                    fromCache: !opts.forceRefresh,
                    cachedAt: Date.now(),
                    brief: {
                        highlights: '自动生成的卖点',
                        warnings: '无明显雷点',
                        consensus: '节奏佳',
                        timestamps: [{ seconds: 780, note: '骑乘' }, { seconds: 2100, note: '中出收尾' }],
                        basis: {
                            hasMetadata: false,
                            commentsCount: 1,
                            commentSources: ['Jable'],
                            hasSubtitles: true,
                            cueCount: 1
                        }
                    },
                    graph: null,
                    subtitlePendingUpgrade: false
                };
                panel._hydrateAiSectionDom();
            };

            await panel._maybeAutoGenerateOnPlayerEnter();
            assert.equal(genCalls.length, 1);
            assert.equal(genCalls[0].silent, true, '首次进入播放器应静默触发，不弹打扰性 Toast');

            const refreshBtn = panel.commentsList.querySelector('.mp-ai-brief-refresh');
            assert.ok(refreshBtn && refreshBtn.textContent.includes('重新生成'), '应展示明确的「重新生成」文本按钮');
            refreshBtn.click();
            assert.equal(genCalls.length, 2);
            assert.deepEqual(genCalls[1], { forceRefresh: true, silent: false });

            const importAllBtn = panel.commentsList.querySelector('.mp-ai-brief-playlist-btn');
            assert.ok(importAllBtn && importAllBtn.textContent.includes('一键导入 (2)'), '顶部按钮应升级为「一键导入 (N)」');

            const tsImportBtns = panel.commentsList.querySelectorAll('.mp-ai-brief-ts-import-btn');
            assert.equal(tsImportBtns.length, 2, '每个时间点旁应提供独立的「+ 导入」按钮');
            assert.equal(tsImportBtns[0].textContent, '已导入', '780s 已在持久化胶囊中，应实时显示「已导入」');
            assert.equal(tsImportBtns[1].textContent, '+ 导入', '2100s 未导入，应显示「+ 导入」');

            tsImportBtns[1].click();
            assert.equal(lm.tabs.length, 3, '点击单个「+ 导入」应直接写入 LoopManager 胶囊清单');
            assert.equal(tsImportBtns[1].textContent, '已导入');

            const basisEl = panel.commentsList.querySelector('.mp-ai-brief-basis');
            const disclaimerEl = panel.commentsList.querySelector('.mp-ai-brief-disclaimer');
            assert.ok(
                basisEl &&
                basisEl.textContent.includes('生成依据') &&
                basisEl.textContent.includes('采集评论 (1条 · Jable)') &&
                basisEl.textContent.includes('外挂字幕 (1句)'),
                '应展示真实的生成依据摘要'
            );
            assert.ok(disclaimerEl && disclaimerEl.textContent.includes('仅供参考'), '底部必须包含 AI 免责声明');
            assert.ok(toastMessages.some((t) => t.msg.includes('已导入')), '手动点击单个导入应弹出成功提示');
        } finally {
            I18n.setGlobalLang('auto');
            globalThis.CustomEvent = prevCustomEvent;
            globalThis.window.dispatchEvent = prevDispatch;
            globalThis.window.__missPlayerUIManager = prevUiManager;
            globalThis.requestAnimationFrame = prevRaf;
            globalThis.document = prevDoc;
        }
    });

    it('protects REAL-799 opening against premature 02:00 truncation, grounds endSeconds cleanly, softens copy tone, and renders left-aligned UI', async () => {
        LlmService.saveConfig({
            enabled: true,
            baseUrl: 'https://apihub.agnes-ai.com/v1',
            model: 'agnes-3.0-flash',
            apiKey: 'sk-test-v41'
        });

        // Build realistic 2h REAL-799 subtitle track:
        // - 02:10 (130s): isolated verbal threat / preview cue followed by normal dialogue
        // - 03:00 (180s), 03:30 (210s): everyday MT words ("好湿", "好爽")
        // - 10:00..11:10 (600..670s): sustained physical-contact cluster -> grab chest, forced undress, oral/deepthroat
        const real799Cues = [];
        for (let t = 0; t <= 7100; t += 25) {
            let text = `普通办公室剧情对白第 ${Math.floor(t / 25)} 句`;
            if (t === 125) text = '再不听话小心我强行口交你，先把企划书交上来';
            if (t === 175) text = '今天外面下雨好湿啊';
            if (t === 200) text = '这杯冰饮料喝起来好爽';
            if (t === 500) text = '别碰我肩膀，还在谈公事';
            if (t === 600) text = '别抓胸，快放开我';
            if (t === 625) text = '强行脱衣摸臀抠逼真受不了';
            if (t === 650) text = '把肉棒含进嘴里深喉';
            if (t === 750) text = '这里暂时先停下来喘口气';
            real799Cues.push({ start: t, end: t + 5, text });
        }

        // Lookup line index in compressed entries by checking start timestamp around 650 and 750
        const subIdx650 = 650 / 25;
        const subIdx750 = 750 / 25;

        let capturedSystem = '';
        let skipZoneEndFromLlm = 600;
        const prevGm = gmResponder;
        gmResponder = (opts) => {
            const body = JSON.parse(opts.data || '{}');
            capturedSystem = body.messages?.[0]?.content || '';
            return opts.onload?.({
                status: 200,
                statusText: 'OK',
                responseHeaders: 'Content-Type: application/json\r\n',
                responseText: JSON.stringify({
                    choices: [{
                        message: {
                            content: JSON.stringify({
                                skipZones: [
                                    { seconds: 0, endSeconds: skipZoneEndFromLlm, kind: 'dialogue', reason: '实锤：开场纯对话铺垫至接触前' }
                                ],
                                highlights: [
                                    // Ungrounded default +120s endSeconds (endSubLine=null) -> must strip endSeconds to null
                                    { seconds: 650, endSeconds: 770, subLine: subIdx650, endSubLine: null, tag: '深喉口交', reason: '字幕铁证：强制脱衣口交', sources: ['sub'], score: 94 },
                                    // Grounded by explicit comment range 12:00-14:30 -> must preserve endSeconds=870
                                    { seconds: 720, endSeconds: 870, tag: '强制连续', reason: '实锤：观众标注高能连段', sources: ['comment'], score: 92 },
                                    // Grounded by subtitle endSubLine -> resolves endSeconds from sub cue index
                                    { seconds: 600, endSeconds: null, subLine: 600 / 25, endSubLine: subIdx750, tag: '抓胸强吻', reason: '开场肢体接触升级', sources: ['sub'], score: 90 }
                                ],
                                commentTags: [],
                                brief: {
                                    highlights: '字幕铁证：10分钟起出现强制脱衣与深喉交互',
                                    warnings: '实锤：前10分钟多为办公室对话铺垫',
                                    consensus: '整体节奏前慢后快值得参考'
                                }
                            })
                        }
                    }]
                }),
                finalUrl: opts.url
            });
        };

        try {
            const resExact = await buildHighlightGraphWithLlm({
                avcode: 'REAL-799',
                cues: real799Cues,
                comments: [{ id: 'c1', text: '12:00-14:30 深喉连发太顶了，前面铺垫挺长的' }],
                videoDuration: 7200,
                forceRefresh: true
            });
            assert.equal(resExact.ok, true);
            assert.ok(capturedSystem.includes('禁止使用“字幕铁证”') && !capturedSystem.includes('直达开干'));
            assert.equal(resExact.graph.skipZones.length, 1);
            assert.ok(resExact.graph.skipZones[0].endSeconds >= 580 && resExact.graph.skipZones[0].endSeconds <= 600,
                `02:10 孤立威胁句与日常"好湿/好爽"不得误截断为 120s，实际: ${resExact.graph.skipZones[0].endSeconds}`);
            assert.equal(resExact.graph.skipZones[0].reason, '开场纯对话铺垫至接触前');

            // Tone sanitization verified across highlights & brief
            const hOral = resExact.graph.highlights.find((h) => h.seconds === 650);
            assert.ok(hOral, '650s 深喉高光应存在');
            assert.equal(hOral.reason, '字幕提及：强制脱衣口交', '过度肯定的“字幕铁证”应柔化为“字幕提及”');
            assert.equal(hOral.endSeconds, null, '无端猜测的 +120s endSeconds 必须被剥离，只保留开始时间');
            assert.ok(!resExact.graph.brief.highlights.includes('铁证') && !resExact.graph.brief.warnings.includes('实锤'));

            const hCommentRange = resExact.graph.highlights.find((h) => h.seconds === 720);
            assert.equal(hCommentRange?.endSeconds, 870, '评论显式写明 12:00-14:30 区间时应保留 endSeconds');

            const hSubRange = resExact.graph.highlights.find((h) => h.seconds === 600);
            assert.equal(hSubRange?.endSeconds, 750, '提供合法 endSubLine 时应解析出实际字幕结束秒数');

            // Test 2: If LLM overestimates skipZone endSeconds=700 past 10:00 sustained contact:
            // sparse 500s cue (100s gap before 600s) must NOT pull cut back under tightened 40s window, and jump lands directly at 600s (no -10s cushion)
            skipZoneEndFromLlm = 700;
            const resOver = await buildHighlightGraphWithLlm({
                avcode: 'REAL-799-TRIM',
                cues: real799Cues,
                comments: [{ id: 'c1', text: '12:00-14:30 深喉连发太顶了' }],
                videoDuration: 7200,
                forceRefresh: true
            });
            assert.equal(resOver.graph.skipZones.length, 1);
            assert.equal(resOver.graph.skipZones[0].endSeconds, 600, '超出持续接触起点的 skipZone 应直达 40s 密集集群现场 (600s)，不被 100s 前疏远试探拉偏也不回退 10s');

            // Test 3: LoopManager imports start-only as highlight and grounded interval as interval (never coerced to 0)
            const { LoopManager } = await import('../src/player/managers/LoopManager.js');
            const { CommentPanel } = await import('../src/player/controls/CommentPanel.js');

            const prevDoc = globalThis.document;
            const prevDispatch = globalThis.window.dispatchEvent;
            const prevUiManager = globalThis.window.__missPlayerUIManager;
            globalThis.window.dispatchEvent = () => true;
            globalThis.window.__missPlayerUIManager = { showRollingToast: () => {} };

            class UiMockEl {
                constructor(tag = 'div') {
                    this.tagName = tag.toUpperCase();
                    this.className = '';
                    this.id = '';
                    this._textContent = '';
                    this._innerHTML = '';
                    this.dataset = {};
                    this.attributes = {};
                    this.children = [];
                    this.listeners = {};
                    this.classList = {
                        add: (...cls) => {
                            const s = new Set(this.className.split(/\s+/).filter(Boolean));
                            cls.forEach((c) => s.add(c));
                            this.className = Array.from(s).join(' ');
                        },
                        remove: (...cls) => {
                            const s = new Set(this.className.split(/\s+/).filter(Boolean));
                            cls.forEach((c) => s.delete(c));
                            this.className = Array.from(s).join(' ');
                        },
                        toggle: (c, f) => {
                            const next = f !== undefined ? Boolean(f) : !this.classList.contains(c);
                            if (next) this.classList.add(c);
                            else this.classList.remove(c);
                            return next;
                        },
                        contains: (c) => this.className.split(/\s+/).filter(Boolean).includes(c)
                    };
                }
                get textContent() {
                    if (this._textContent) return this._textContent;
                    if (this.children.length > 0) return this.children.map((c) => c.textContent).join('');
                    return this._innerHTML.replace(/<[^>]+>/g, '');
                }
                set textContent(v) { this._textContent = String(v ?? ''); this.children = []; this._innerHTML = ''; }
                get innerHTML() { return this._innerHTML; }
                set innerHTML(v) {
                    const raw = String(v ?? '');
                    this._innerHTML = raw;
                    if (raw.includes('tm-comment-section-body')) {
                        const sec = new UiMockEl('div');
                        sec.id = 'tm-comment-section-ai';
                        const body = new UiMockEl('div');
                        body.className = 'tm-comment-section-body mp-ai-screen-body';
                        sec.appendChild(body);
                        this.children = [sec];
                    } else {
                        this.children = [];
                    }
                }
                setAttribute(k, v) { this.attributes[k] = String(v); }
                appendChild(ch) { this.children.push(ch); return ch; }
                append(...nodes) { nodes.forEach((n) => n && this.appendChild(n)); }
                replaceChildren(...nodes) { this.children = []; this._textContent = ''; this._innerHTML = ''; this.append(...nodes); }
                addEventListener(evt, fn) { (this.listeners[evt] ||= []).push(fn); }
                querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
                querySelectorAll(sel) {
                    const groups = sel.trim().split(/\s+/).filter(Boolean);
                    const matchToken = (node, grp) => grp.startsWith('#') ? node.id === grp.slice(1) : grp.split('.').filter(Boolean).every((c) => node.classList.contains(c));
                    let scope = [this];
                    for (const grp of groups) {
                        const next = [];
                        const walk = (n) => {
                            for (const ch of n.children) {
                                if (matchToken(ch, grp)) next.push(ch);
                                walk(ch);
                            }
                        };
                        scope.forEach(walk);
                        scope = next;
                    }
                    return scope;
                }
            }
            globalThis.document = {
                body: new UiMockEl('body'),
                createElement: (tag) => new UiMockEl(tag),
                querySelector: () => null,
                querySelectorAll: () => []
            };

            try {
                I18n.setGlobalLang('zh-CN');
                const lm = Object.create(LoopManager.prototype);
                lm.videoCode = 'REAL-799';
                lm.tabs = [];
                lm._allocateColorForTime = () => '#8fa399';
                lm._sortTabs = () => { lm.tabs.sort((a, b) => a.startTime - b.startTime); };
                lm._saveTabs = () => {};
                lm.renderTabs = () => {};
                lm._updateBottomSheet = () => {};

                const rPoint = lm.importAiTimestampToCapsules({
                    seconds: hOral.seconds,
                    endSeconds: hOral.endSeconds,
                    tag: hOral.tag,
                    note: hOral.reason
                });
                assert.equal(rPoint.ok, true);
                assert.equal(rPoint.tab.type, 'highlight', '无有效区间时应仅添加单点开始时间高光，不生成默认 2 分钟区间');
                assert.equal(rPoint.tab.endTime, undefined);

                const rInterval = lm.importAiTimestampToCapsules({
                    seconds: hCommentRange.seconds,
                    endSeconds: hCommentRange.endSeconds,
                    tag: hCommentRange.tag,
                    note: hCommentRange.reason
                });
                assert.equal(rInterval.ok, true);
                assert.equal(rInterval.tab.type, 'interval', '评论有明确起止区间时应保存为 interval 区间');
                assert.equal(rInterval.tab.endTime, 870);

                // Test 4: CommentPanel renders left-aligned time pill + description rows and calm skip chip
                const panel = Object.create(CommentPanel.prototype);
                panel.videoCode = 'REAL-799';
                panel.activeCommentSource = 'ai';
                panel.commentsList = new UiMockEl('div');
                panel.commentsList.innerHTML = '<div id="tm-comment-section-ai"><div class="tm-comment-section-body mp-ai-screen-body"></div></div>';
                panel.sites = { jable: { key: 'jable', name: 'Jable', comments: [] } };
                panel.controlManager = { subtitleManager: { cues: real799Cues } };
                panel.playerCore = { controlManager: panel.controlManager, targetVideo: { duration: 7200 } };
                panel.getLoopManager = () => lm;
                panel.getTabs = () => lm.tabs;
                panel.updateTabBar = () => {};
                panel.renderCommentsList = () => {};
                panel._renderAiBriefCard(resOver.graph.brief, resOver.graph, { fromCache: false });

                const skipChip = panel.commentsList.querySelector('.mp-ai-brief-skip-chip');
                assert.ok(skipChip && skipChip.textContent.includes('跳过开场 · 10:00') && !skipChip.textContent.includes('开干') && !skipChip.textContent.includes('跳过开场铺垫'), `skipChip 文案应为简洁「跳过开场 · 10:00」，实际: ${skipChip?.textContent}`);
                assert.ok(skipChip.title.includes('开场'), `skipChip title 应保留详细理由，实际: ${skipChip?.title}`);

                const timeCapsules = panel.commentsList.querySelectorAll('.mp-ai-brief-ts-time');
                const descBlocks = panel.commentsList.querySelectorAll('.mp-ai-brief-ts-desc');
                assert.equal(timeCapsules.length, 3);
                assert.equal(descBlocks.length, 3);
                // Sorted by seconds: 600..750 (10:00–12:30), 650 (10:50 point-only), 720..870 (12:00–14:30)
                assert.equal(timeCapsules[0].textContent, '10:00–12:30');
                assert.equal(timeCapsules[1].textContent, '10:50', '仅开始时间时左侧胶囊只显示开始时间 10:50');
                assert.equal(timeCapsules[2].textContent, '12:00–14:30');
                assert.ok(descBlocks[1].querySelector('.mp-ai-brief-ts-tag')?.textContent === '深喉口交');
                assert.ok(descBlocks[1].querySelector('.mp-ai-brief-ts-note')?.textContent === '字幕提及：强制脱衣口交');
            } finally {
                I18n.setGlobalLang('auto');
                globalThis.document = prevDoc;
                globalThis.window.dispatchEvent = prevDispatch;
                globalThis.window.__missPlayerUIManager = prevUiManager;
            }
        } finally {
            gmResponder = prevGm;
        }
    });

    it('评论去灌水与高信噪比采样应剔除 SPAM/水贴并控制送入 AI 的评论上限', async () => {
        const rawComments = [];
        for (let i = 0; i < 6; i++) {
            rawComments.push({
                id: `spam-dup-${i}`,
                text: '加微信看完整版无码资源 www.spam-link.example 免费领取',
                date: '2026-01-01',
                source: 'Jable'
            });
        }
        rawComments.push(
            { id: 'spam-explicit', text: '普通文本但已打标灌水', spam: { label: 'SPAM', reasons: ['duplicate'] }, source: 'JavDB' },
            { id: 'short-1', text: '好', date: '2026-01-02', source: 'Jable' },
            { id: 'short-2', text: '不错', date: '2026-01-02', source: 'Jable' }
        );
        for (let i = 0; i < 45; i++) {
            const hasTs = i < 25;
            const mm = String(10 + i).padStart(2, '0');
            rawComments.push({
                id: `clean-${i}`,
                text: hasTs
                    ? `${mm}:15 黑丝高跟鞋骑乘位节奏非常稳，后面那段视觉冲击很足 (${i})`
                    : `演员演技和镜头运镜都很到位，服装质感与收音细节都值得推荐 (${i})`,
                date: '2026-01-03',
                source: i % 2 === 0 ? 'Jable' : 'JavDB'
            });
        }

        const filtered = filterNonSpamComments(rawComments);
        assert.ok(!filtered.some((c) => c.id?.startsWith('spam-')), '所有 SPAM 与广告评论必须被彻底过滤');
        assert.equal(filtered.length, 45, 'SPAM 广告与超短水贴「好/不错」均应被过滤，仅保留 45 条有效评论');

        const { CommentPanel } = await import('../src/player/controls/CommentPanel.js');
        const mockPanel = Object.create(CommentPanel.prototype);
        mockPanel.sites = {
            jable: { comments: rawComments.slice(0, 30) },
            javdb: { comments: rawComments.slice(30) }
        };
        const eligible = mockPanel._collectAiEligibleComments();
        assert.ok(!eligible.some((c) => c.id?.startsWith('spam-')), 'CommentPanel._collectAiEligibleComments 必须剔除 SPAM');
        assert.equal(eligible.length, 45);

        let capturedUserPrompt = '';
        const prevGm = gmResponder;
        LlmService.saveConfig({
            enabled: true,
            apiKey: 'sk-spam-test-key',
            baseUrl: 'https://api.openai.com/v1',
            model: 'gpt-4o-mini'
        });
        await LlmCache.clearAll?.();
        gmResponder = (opts) => {
            if (String(opts.url || '').includes('/chat/completions')) {
                const body = JSON.parse(opts.data || '{}');
                capturedUserPrompt = body.messages?.[1]?.content || '';
                opts.onload?.({
                    status: 200,
                    responseText: JSON.stringify({
                        choices: [{
                            message: {
                                content: JSON.stringify({
                                    highlights: '高跟黑丝表现亮眼，10:15 起节奏进入佳境',
                                    warnings: '暂无明显雷点',
                                    consensus: '制作精良，老司机一致好评',
                                    timestamps: [{ seconds: 615, endSeconds: 780, tag: '骑乘位', reason: '10:15 黑丝骑乘位节奏稳' }]
                                })
                            }
                        }]
                    })
                });
                return;
            }
            opts.onload?.({ status: 404, responseText: '' });
        };

        try {
            const summaryRes = await summarizeCommentsWithLlm({
                avcode: 'SPAM-901',
                comments: eligible,
                metadata: { code: 'SPAM-901', title: 'Test Movie' },
                forceRefresh: true
            });
            assert.equal(summaryRes.ok, true);
            assert.equal(summaryRes.brief.basis.commentsCount, 45, 'basis.commentsCount 应记录去灌水后的有效评论数');
            assert.ok(summaryRes.brief.basis.sampledCommentsCount <= 35, `送入 AI 的样本评论数必须受控上限 35 条，实际: ${summaryRes.brief.basis.sampledCommentsCount}`);
            assert.ok(!capturedUserPrompt.includes('www.spam-link.example'), '广告灌水文本绝不能送入 LLM Prompt');
        } finally {
            gmResponder = prevGm;
        }
    });

    it('字幕 AI 批量质检、7天指纹缓存、selectBestQualityCandidate 与 assessAiContextValue 强联动', async () => {
        LlmService.saveConfig({
            enabled: true,
            apiKey: 'sk-sub-audit-key',
            baseUrl: 'https://api.openai.com/v1',
            model: 'gpt-4o-mini'
        });
        await LlmCache.clearAll?.();

        const buildSrt = (lines) => lines.map((line, idx) => {
            const s = idx * 120 + 5;
            const e = s + 6;
            const fmt = (sec) => {
                const hh = String(Math.floor(sec / 3600)).padStart(2, '0');
                const mm = String(Math.floor((sec % 3600) / 60)).padStart(2, '0');
                const ss = String(sec % 60).padStart(2, '0');
                return `${hh}:${mm}:${ss},000`;
            };
            return `${idx + 1}\n${fmt(s)} --> ${fmt(e)}\n${line}\n`;
        }).join('\n');

        const mismatchCues = Array.from({ length: 34 }, (_, i) => ({
            start: i * 150,
            end: i * 150 + 5,
            text: `星际联邦舰长第 ${i + 1} 号命令：全速跃迁避开小行星带。`
        }));
        const highCues = Array.from({ length: 34 }, (_, i) => ({
            start: i * 150,
            end: i * 150 + 5,
            text: i < 4
                ? `部长这次出差酒店安排得不错，先喝一杯再讨论企划 (${i})`
                : `不要在这里脱衣服啦……啊……慢一点，丝袜要被扯破了 (${i})`
        }));

        const sampleLines = sampleSubtitleForQualityAudit(highCues, { maxLines: 9 });
        assert.ok(sampleLines.length > 0 && sampleLines.length <= 9, '微采样应控制在 9 条以内');

        const candidates = [
            {
                id: 'cand-mismatch',
                lang: 'zh',
                title: 'TEST-888 看起来像正常的假字幕',
                content: buildSrt(mismatchCues.map((c) => c.text)),
                cues: mismatchCues,
                quality: { score: 88, usable: true, overlapRatio: 0, effectiveCueCount: 34, coverageMinutes: 80 }
            },
            {
                id: 'cand-high',
                lang: 'zh',
                title: 'TEST-888 精校中文',
                content: buildSrt(highCues.map((c) => c.text)),
                cues: highCues,
                quality: { score: 82, usable: true, overlapRatio: 0, effectiveCueCount: 34, coverageMinutes: 80 }
            }
        ];

        let llmCalls = 0;
        let capturedBlindPrompt = '';
        const prevGm = gmResponder;
        gmResponder = (opts) => {
            if (String(opts.url || '').includes('/chat/completions')) {
                llmCalls += 1;
                const body = JSON.parse(opts.data || '{}');
                capturedBlindPrompt = body.messages?.[1]?.content || '';
                opts.onload?.({
                    status: 200,
                    responseText: JSON.stringify({
                        choices: [{
                            message: {
                                content: JSON.stringify({
                                    results: [
                                        { idx: 'T0', score: 18, tier: 'low', isMismatch: true, mismatchEvidence: '含星际联邦科幻跃迁台词', reason: '明显为科幻电影串台字幕' },
                                        { idx: 'T1', score: 94, tier: 'high', isMismatch: false, mismatchEvidence: '', reason: '翻译自然，符合上司出差剧情' }
                                    ]
                                })
                            }
                        }]
                    })
                });
                return;
            }
            opts.onload?.({ status: 404, responseText: '' });
        };

        try {
            const evalRes1 = await evaluateSubtitleCandidatesWithLlm({
                avcode: 'TEST-888',
                candidates,
                metadata: { code: 'TEST-888', title: '女上司出差同房实录' }
            });
            assert.equal(evalRes1.ok, true);
            assert.equal(llmCalls, 1, '多个候选应在单次 LLM 调用中完成批量评估');
            assert.equal(capturedBlindPrompt.includes('SQI='), false, 'Task 5 盲测不得泄露上游 SQI 评分');
            assert.equal(capturedBlindPrompt.includes('机翻标'), false, 'Task 5 盲测不得泄露机翻标签');
            assert.equal(evalRes1.resultsMap.get('cand-mismatch')?.isMismatch, true);
            assert.equal(evalRes1.resultsMap.get('cand-high')?.tier, 'high');

            // Second call must hit 7d fingerprint cache cleanly
            const evalRes2 = await evaluateSubtitleCandidatesWithLlm({
                avcode: 'TEST-888',
                candidates,
                metadata: { code: 'TEST-888', title: '女上司出差同房实录' }
            });
            assert.equal(evalRes2.ok, true);
            assert.equal(llmCalls, 1, '第二次评估同指纹候选应命中 7 天本地缓存，0 网络请求');
            assert.equal(evalRes2.fromCacheCount, 2);

            const annotated = candidates.map((c) => ({
                ...c,
                parsed: { cues: c.cues },
                aiQuality: evalRes2.resultsMap.get(c.id)
            }));
            const best = selectBestQualityCandidate(annotated);
            assert.equal(best?.id, 'cand-high', 'selectBestQualityCandidate 必须淘汰 AI 判定串台的假字幕，选择 AI 严选字幕');

            const mismatchGate = assessAiContextValue({
                cues: mismatchCues,
                subtitleQuality: candidates[0].quality,
                subtitleAiQuality: evalRes2.resultsMap.get('cand-mismatch'),
                comments: [],
                videoDuration: 5400
            });
            assert.equal(mismatchGate.isSubTrustworthy, false, 'AI 判定串台/低质的字幕不得送入剧情导览 LLM');

            const highGate = assessAiContextValue({
                cues: highCues,
                subtitleQuality: candidates[1].quality,
                subtitleAiQuality: evalRes2.resultsMap.get('cand-high'),
                comments: [],
                videoDuration: 5400
            });
            assert.equal(highGate.isSubTrustworthy, true);
            assert.equal(highGate.subAiTier, 'high');
            assert.equal(highGate.worthHighlightGraph, true, 'AI 严选高质量字幕无评论时也应直接激活剧情图谱分析');

            // Without mismatchEvidence, weak mismatch claim must be downgraded to false
            gmResponder = (opts) => {
                if (String(opts.url || '').includes('/chat/completions')) {
                    opts.onload?.({
                        status: 200,
                        responseText: JSON.stringify({
                            choices: [{
                                message: {
                                    content: JSON.stringify({
                                        results: [
                                            { idx: 0, score: 62, tier: 'medium', isMismatch: true, mismatchEvidence: '', reason: '内容较通用不确定' }
                                        ]
                                    })
                                }
                            }]
                        })
                    });
                    return;
                }
                opts.onload?.({ status: 404, responseText: '' });
            };
            const weakEvRes = await evaluateSubtitleCandidatesWithLlm({
                avcode: 'WEAK-101',
                candidates: [candidates[1]],
                metadata: { code: 'WEAK-101', title: '通用对话' },
                forceRefresh: true
            });
            assert.equal(weakEvRes.ok, true);
            assert.equal(weakEvRes.resultsMap.get('cand-high')?.isMismatch, false, '无 mismatchEvidence 时不得触发误杀');
        } finally {
            gmResponder = prevGm;
        }
    });

    it('v4.3 第一批调优：T0/L12 容错解析、isCountdown 修复、片头密度摘要、副字幕索引与连续微片段采样', async () => {
        assert.equal(AI_PROMPT_VERSION, 'v4.4');
        assert.equal(parseFlexibleIndex('T0'), 0);
        assert.equal(parseFlexibleIndex('L12'), 12);
        assert.equal(parseFlexibleIndex(7), 7);
        assert.equal(parseFlexibleIndex(false), null);

        // Contiguous anchor sampling skips greeting & low-info plea fillers
        const noisyAndReal = [];
        for (let i = 0; i < 60; i++) {
            const isJunk = i % 3 === 0;
            noisyAndReal.push({
                start: i * 30,
                end: i * 30 + 5,
                text: isJunk ? (i % 6 === 0 ? '你好，谢谢，非常感谢' : '好舒服') : `房间里只有我们两个人说话很清楚 (${i})`
            });
        }
        const auditLines = sampleSubtitleForQualityAudit(noisyAndReal, { maxLines: 9 });
        assert.equal(auditLines.length, 9);
        assert.ok(!auditLines.some((l) => l.includes('你好，谢谢') || l.endsWith('好舒服')));

        // Opening signal summary detects soft plea/moan cluster + contact cue in first 25 min
        const openCues = [
            { start: 30, end: 35, text: '先整理一下会议纪要吧。' },
            { start: 180, end: 185, text: '这间温泉旅馆景色真好。' },
            { start: 490, end: 494, text: '别碰那里，先停一下好吗' },
            { start: 510, end: 515, text: '抓胸揉胸别脱我衣服啊……' },
            { start: 530, end: 535, text: '啊……嗯……' }
        ];
        const densitySummary = buildOpeningSignalSummary(openCues);
        assert.ok(densitySummary.includes('00:00-08:00 日常对话'), `应标明平静对话前置区间，实际: ${densitySummary}`);
        assert.ok(densitySummary.includes('08:00-09:00'), `应精准捕获第 8 分钟亲密接触信号，实际: ${densitySummary}`);

        // buildHighlightGraphWithLlm: schema order, alt indexed [A...], L12 subLine & commentInsights.isCountdown
        LlmService.saveConfig({
            enabled: true,
            apiKey: 'sk-v43-key',
            baseUrl: 'https://api.openai.com/v1',
            model: 'gpt-4o-mini'
        });
        await LlmCache.clearAll?.();

        const altCues = Array.from({ length: 12 }, (_, i) => ({
            start: 400 + i * 20,
            end: 410 + i * 20,
            text: `Alt reference dialogue ${i}`
        }));
        const graphCues = [
            ...Array.from({ length: 8 }, (_, i) => ({ start: i * 45, end: i * 45 + 5, text: `正常寒暄谈工作第 ${i} 句` })),
            { start: 480, end: 490, text: '开始抓胸强吻并且深喉口交互动了' },
            { start: 540, end: 550, text: '继续大力抽插互动不停下来' },
            { start: 600, end: 610, text: '持续高潮反应激烈' }
        ];
        const countdownComment = {
            id: 'cd-1',
            text: '还剩10:00时最刺激',
            countdownApplied: true,
            timestamps: [{ seconds: 900, rawSeconds: [600], isCountdown: true }]
        };

        let capturedSystem = '';
        let capturedUser = '';
        const prevGm = gmResponder;
        gmResponder = (opts) => {
            if (String(opts.url || '').includes('/chat/completions')) {
                const body = JSON.parse(opts.data || '{}');
                capturedSystem = body.messages?.[0]?.content || '';
                capturedUser = body.messages?.[1]?.content || '';
                opts.onload?.({
                    status: 200,
                    responseText: JSON.stringify({
                        choices: [{
                            message: {
                                content: JSON.stringify({
                                    skipZones: [{ seconds: 0, endSeconds: 480, kind: 'dialogue', reason: '纯开场寒暄工作铺垫' }],
                                    highlights: [{ seconds: 100, endSeconds: null, subLine: 'L8', endSubLine: 'L10', confidence: 'high', tag: '深喉', reason: '字幕提及深喉口交互动', sources: ['sub'], score: 92 }],
                                    commentTags: [{ idx: 0, sentiment: 'hype', inferredSeconds: 900, note: '倒数转换精确对齐' }],
                                    brief: { highlights: '08:00 后进入高能互动', warnings: '前8分钟为日常对白铺垫', consensus: '口碑不错' }
                                })
                            }
                        }]
                    })
                });
                return;
            }
            opts.onload?.({ status: 404, responseText: '' });
        };

        try {
            const res = await buildHighlightGraphWithLlm({
                avcode: 'V43-101',
                cues: graphCues,
                altCues,
                altTitle: 'JAP Alt',
                comments: [countdownComment],
                videoDuration: 1500,
                forceRefresh: true
            });
            assert.equal(res.ok, true);
            assert.ok(capturedSystem.indexOf('"skipZones"') < capturedSystem.indexOf('"highlights"'), 'JSON 示例必须将 skipZones 放在 highlights 之前');
            assert.ok(capturedUser.includes('[片头信号密度'), '主字幕应前置片头信号密度摘要');
            assert.ok(capturedUser.includes('[A0|t=400s|'), '副字幕必须开启 indexed 并采用 [A...|t=...] 索引隔离');
            assert.equal(res.graph.highlights[0].seconds, 480, '"L8" 字符串行号应成功反查第 8 行时间 480s');
            assert.equal(res.graph.highlights[0].endSeconds, 600, '"L10" 结束行号应成功反查 600s');
            assert.equal(res.graph.commentInsights['cd-1']?.isCountdown, true, 'countdown 评论必须在 commentInsights 中如实标记 isCountdown=true');
        } finally {
            gmResponder = prevGm;
        }
    });

    it('AI简报全量评论排空+优选字幕就绪门控、Section标签就绪提示与正向亮点加粗展示', async () => {
        const { CommentPanel, parseAiPositiveHighlightSegments } = await import('../src/player/controls/CommentPanel.js');

        // 1. Verify positive highlight parser + warning restraint + XSS safety
        const posSegs = parseAiPositiveHighlightSegments('女主演技在线且**反差感拉满**，12:30 后黑丝深喉全程高能，值得收藏 <script>alert(1)</script>', { mode: 'positive' });
        const boldTexts = posSegs.filter((s) => s.bold).map((s) => s.text);
        assert.ok(boldTexts.includes('反差感拉满'), 'LLM 显式 **关键词** 应识别为加粗片段');
        assert.ok(boldTexts.some((t) => t.includes('12:30')), '时间点应高亮加粗');
        assert.ok(boldTexts.some((t) => t.includes('黑丝')) && boldTexts.some((t) => t.includes('演技在线')), `JAV 正向关键词应自动加粗，实际: ${JSON.stringify(boldTexts)}`);

        const warnSegs = parseAiPositiveHighlightSegments('**前8分钟职场对话偏长**，男主颜值一般；暂无明显雷点', { mode: 'warning' });
        const warnBoldTexts = warnSegs.filter((s) => s.bold).map((s) => s.text);
        assert.ok(!warnBoldTexts.some((t) => t.includes('偏长') || t.includes('一般')), '避坑负面吐槽即使带 ** 也不得加粗高亮');
        assert.ok(warnBoldTexts.includes('暂无明显雷点'), '“暂无明显雷点”类正向排雷结论可加粗');

        // 2. Full comment drain (>3 pages) + subtitle readiness before generating brief + tab UI prompt
        class MockNode {
            constructor(tag = 'div') {
                this.tagName = String(tag).toUpperCase();
                this.className = '';
                this.id = '';
                this._text = '';
                this._html = '';
                this.dataset = {};
                this.attributes = {};
                this.children = [];
                this.listeners = {};
                this.classList = {
                    add: (...cls) => {
                        const s = new Set(this.className.split(/\s+/).filter(Boolean));
                        cls.forEach((c) => s.add(c));
                        this.className = Array.from(s).join(' ');
                    },
                    remove: (...cls) => {
                        const s = new Set(this.className.split(/\s+/).filter(Boolean));
                        cls.forEach((c) => s.delete(c));
                        this.className = Array.from(s).join(' ');
                    },
                    toggle: (c, f) => {
                        const next = f !== undefined ? Boolean(f) : !this.classList.contains(c);
                        if (next) this.classList.add(c);
                        else this.classList.remove(c);
                        return next;
                    },
                    contains: (c) => this.className.split(/\s+/).filter(Boolean).includes(c)
                };
            }
            get textContent() {
                if (this._text) return this._text;
                if (this.children.length > 0) return this.children.map((c) => c.textContent).join('');
                return this._html.replace(/<[^>]+>/g, '');
            }
            set textContent(v) { this._text = String(v ?? ''); this.children = []; this._html = ''; }
            get innerHTML() { return this._html; }
            set innerHTML(v) { this._html = String(v ?? ''); this._text = ''; this.children = []; }
            setAttribute(k, v) { this.attributes[k] = String(v); }
            appendChild(c) { this.children.push(c); return c; }
            append(...nodes) { nodes.forEach((n) => n && this.appendChild(n)); }
            replaceChildren(...nodes) { this.children = []; this._text = ''; this._html = ''; this.append(...nodes); }
            addEventListener(e, fn) { (this.listeners[e] ||= []).push(fn); }
            querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
            querySelectorAll(sel) {
                const cls = sel.startsWith('.') ? sel.slice(1) : '';
                const id = sel.startsWith('#') ? sel.slice(1) : '';
                const out = [];
                const walk = (n) => {
                    for (const ch of n.children || []) {
                        if ((cls && ch.classList.contains(cls)) || (id && ch.id === id)) out.push(ch);
                        walk(ch);
                    }
                };
                walk(this);
                return out;
            }
        }

        const prevDoc = globalThis.document;
        const prevUiMgr = globalThis.window.__missPlayerUIManager;
        const prevDispatch = globalThis.window.dispatchEvent;
        const prevIdle = globalThis.window.requestIdleCallback;
        const prevRaf = globalThis.requestAnimationFrame;
        globalThis.document = { createElement: (t) => new MockNode(t), body: new MockNode('body'), head: new MockNode('head') };
        globalThis.window.__missPlayerUIManager = { showRollingToast: () => {} };
        globalThis.window.dispatchEvent = () => true;
        globalThis.window.requestIdleCallback = () => {};
        globalThis.requestAnimationFrame = () => 0;
        LlmService.saveConfig({
            enabled: true,
            apiKey: 'sk-full-flow-key',
            baseUrl: 'https://api.openai.com/v1',
            model: 'gpt-4o-mini',
            featureCommentBrief: true,
            featureHighlightFusion: true
        });
        const { I18n } = await import('../src/constants/i18n.js');
        I18n.setGlobalLang('zh-CN');

        try {
            let subtitleReady = false;
            const fakeSubMgr = {
                cues: [],
                _searchPromise: Promise.resolve(),
                async waitUntilReady() {
                    await new Promise((r) => setTimeout(r, 15));
                    this._searchPromise = null;
                    this.cues = [{ start: 600, end: 605, text: '抓胸强吻然后开始深喉口交互动' }];
                    this.activeItem = { aiQuality: { verified: true, tier: 'high', score: 95, isMismatch: false } };
                    subtitleReady = true;
                    return { ready: true, cueCount: 1, timedOut: false, pending: false };
                },
                getSubtitleQuality: () => ({ sqi: 92, grade: 'high', usable: true })
            };

            const panel = Object.create(CommentPanel.prototype);
            panel.controlManager = { subtitleManager: fakeSubMgr };
            panel.targetVideo = { duration: 3600 };
            panel.playerCore = {
                controlManager: panel.controlManager,
                targetVideo: panel.targetVideo,
                options: { playerState: { settings: { enabledCommentSources: { jable: true, javdb: true, javlibrary: false } } } }
            };
            panel.sites = {};
            panel._inFlightSitePagePromises = new Map();
            panel._autoAiAttemptedCodes = new Set();
            panel._aiBriefUnread = false;
            panel._aiBriefLoading = false;
            panel._aiBriefData = null;
            panel._aiBriefError = '';
            panel.videoCode = 'FULL-555';
            panel.activeCommentSource = 'jable';
            const tabStrip = new MockNode('div');
            tabStrip.className = 'tm-comment-tab-strip';
            panel.commentsPanel = {
                querySelector: (s) => (s === '.tm-comment-tab-strip' ? tabStrip : null)
            };
            const aiSection = new MockNode('div');
            aiSection.id = 'tm-comment-section-ai';
            const aiBody = new MockNode('div');
            aiBody.className = 'tm-comment-section-body mp-ai-screen-body';
            aiSection.appendChild(aiBody);
            panel.commentsList = {
                children: [aiSection],
                querySelector: (sel) => {
                    if (sel === '#tm-comment-section-ai .tm-comment-section-body') return aiBody;
                    if (sel === '.tm-comment-tab-strip') return tabStrip;
                    return null;
                },
                querySelectorAll: () => []
            };
            panel.syncActiveSourceView = () => {};
            panel.renderCommentsList = () => {};

            panel.sites.jable = {
                key: 'jable',
                name: 'Jable',
                status: 'loaded',
                currentPage: 1,
                hasMore: true,
                collectedPages: new Set([1]),
                comments: [{ id: 'j-1', text: '10:00 开干太刺激了，演技和黑丝都很顶' }],
                filteredComments: [{ id: 'j-1', text: '10:00 开干太刺激了，演技和黑丝都很顶' }]
            };
            panel.sites.javdb = {
                key: 'javdb',
                name: 'JavDB',
                status: 'loaded',
                currentPage: 1,
                hasMore: true,
                collectedPages: new Set([1]),
                comments: [{ id: 'd-1', text: '第1页口碑很好值得看' }],
                filteredComments: [{ id: 'd-1', text: '第1页口碑很好值得看' }]
            };

            const fetchedPages = [];
            panel.loadSiteComments = async (siteKey, page) => {
                fetchedPages.push(`${siteKey}:${page}`);
                const st = panel.sites[siteKey];
                st.collectedPages.add(page);
                st.currentPage = page;
                st.comments.push({ id: `${siteKey[0]}-${page}`, text: `${siteKey} 第 ${page} 页评论：高潮迭起非常推荐` });
                st.filteredComments = st.comments;
                st.hasMore = siteKey === 'jable' ? page < 5 : page < 2; // 突破旧 3 页上限直至全部 5 页!
            };

            assert.equal(panel._areContextsSettledForAi(), false, '仍有 hasMore 分页时上下文不应视为就绪');
            await panel._waitForContextsReady({ silent: true, drainTimeoutMs: 5000, subTimeoutMs: 5000 });
            assert.equal(subtitleReady, true, '必须等待优选字幕就绪');
            assert.deepEqual(
                fetchedPages.filter((p) => p.startsWith('jable:')),
                ['jable:2', 'jable:3', 'jable:4', 'jable:5'],
                '必须突破旧 3 页限制，后台拉取全量 Jable 评论至 hasMore=false'
            );
            assert.ok(fetchedPages.includes('javdb:2'), 'JavDB 也必须排空剩余分页');
            assert.equal(panel._areContextsSettledForAi(), true);

            // Loading state -> ready unread prompt -> cleared after viewing AI tab
            panel._aiBriefLoading = true;
            panel.updateTabBar();
            assert.ok(tabStrip.innerHTML.includes('is-ai-loading') && tabStrip.innerHTML.includes('>...</'), '生成中 AI 简报标签应显示 loading 提示');

            panel._aiBriefLoading = false;
            panel._renderAiBriefCard({
                highlights: '**演技在线**且全程高能，10:00 后黑丝深喉值得收藏',
                warnings: '前戏偏慢；暂无明显雷点',
                consensus: '老司机一致好评，**非常推荐**',
                timestamps: [{ seconds: 600, tag: '深喉', note: '10:00 黑丝深喉开始' }]
            }, null, { fromCache: false });

            assert.equal(panel._aiBriefUnread, true, '用户在其他标签页等待时，简报生成后必须置为未读提醒态');
            assert.ok(tabStrip.innerHTML.includes('is-ai-unread') && tabStrip.innerHTML.includes('tm-ai-ready-badge') && tabStrip.innerHTML.includes('可查看 · 1'), 'section 标签 AI 简报必须显示「可查看」与状态圆点提示');

            // Verify DOM positive highlight bolding on rendered AI card
            const strongTags = aiBody.querySelectorAll('.mp-ai-positive-em').map((el) => el.textContent);
            assert.ok(strongTags.includes('演技在线') && strongTags.includes('非常推荐'), `简报正向亮点必须包裹在 .mp-ai-positive-em 加粗渲染，实际: ${strongTags.join(',')}`);
            assert.ok(!strongTags.some((t) => t.includes('前戏偏慢')), '负面避坑词不得加粗高亮');
            assert.equal(aiBody.querySelectorAll('.mp-ai-brief-text')[0].textContent.includes('**'), false, '渲染后文本不应残留 ** 原始符号');

            // Entering AI tab clears unread indicator
            panel.setActiveSource('ai', { animate: false });
            assert.equal(panel._aiBriefUnread, false);
            assert.equal(tabStrip.innerHTML.includes('is-ai-unread'), false, '点击进入 AI 简报后应清除未读提醒');
            await new Promise((r) => setTimeout(r, 20));
        } finally {
            I18n.setGlobalLang('auto');
            globalThis.document = prevDoc;
            globalThis.window.__missPlayerUIManager = prevUiMgr;
            globalThis.window.dispatchEvent = prevDispatch;
            globalThis.window.requestIdleCallback = prevIdle;
            globalThis.requestAnimationFrame = prevRaf;
        }
    });
});
