import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

// Minimal mock browser environment before importing I18n / LlmTasks
const storageMap = new Map();
globalThis.localStorage = {
    getItem(k) { return storageMap.has(k) ? storageMap.get(k) : null; },
    setItem(k, v) { storageMap.set(k, String(v)); },
    removeItem(k) { storageMap.delete(k); },
    clear() { storageMap.clear(); }
};
globalThis.GM_getValue = (k, d) => (storageMap.has(k) ? storageMap.get(k) : d);
globalThis.GM_setValue = (k, v) => { storageMap.set(k, v); };
globalThis.GM_xmlhttpRequest = () => ({ abort() {} });

const { I18n, __, _f } = await import('../src/constants/i18n.js');
const { LlmService, getAiProviderLabel, AI_PROVIDER_PRESETS } = await import('../src/services/LlmService.js');
const { summarizeCommentsWithLlm, buildHighlightGraphWithLlm, buildVersionedTaskHash } = await import('../src/services/LlmTasks.js');
const { scoreSubtitleQuality } = await import('../src/player/subtitles/SubtitleQualityScorer.js');

const SUPPORTED_LOCALES = ['en', 'zh-CN', 'zh-TW', 'ja', 'vi'];

describe('I18n Global Language Master & 5-Locale Audit', () => {
    it('enforces 100% key parity, non-empty strings, and consistent {var} placeholders across all 5 locales', () => {
        const enKeys = Object.keys(I18n.strings.en).sort();
        assert.ok(enKeys.length >= 550, `Expected full dictionary (>=550 keys), got ${enKeys.length}`);

        const extractVars = (str) => Array.from(String(str).matchAll(/\{([a-zA-Z0-9_]+)\}/g)).map((m) => m[1]).sort();

        for (const locale of SUPPORTED_LOCALES) {
            const dict = I18n.strings[locale];
            assert.ok(dict && typeof dict === 'object', `Missing locale table: ${locale}`);
            const localeKeys = Object.keys(dict).sort();

            const missing = enKeys.filter((k) => !(k in dict));
            const extra = localeKeys.filter((k) => !('en' in I18n.strings && k in I18n.strings.en));
            assert.deepEqual(missing, [], `${locale} missing keys: ${missing.join(', ')}`);
            assert.deepEqual(extra, [], `${locale} unexpected extra keys: ${extra.join(', ')}`);

            for (const key of enKeys) {
                const val = dict[key];
                assert.equal(typeof val, 'string', `${locale}.${key} must be a string`);
                assert.ok(val.trim().length > 0, `${locale}.${key} must be non-empty`);
                assert.deepEqual(
                    extractVars(val),
                    extractVars(I18n.strings.en[key]),
                    `Template variable mismatch at ${locale}.${key}`
                );
            }
        }
    });

    it('detects browser language accurately under globalLang=auto and falls back to en for unsupported locales', () => {
        const prevNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
        const setNav = (navObj) => Object.defineProperty(globalThis, 'navigator', {
            value: navObj,
            configurable: true,
            writable: true
        });

        try {
            I18n.setGlobalLang('auto');
            const cases = [
                [{ languages: ['zh-Hans-CN', 'en-US'], language: 'zh-Hans-CN' }, 'zh-CN'],
                [{ languages: ['zh-Hant-TW'], language: 'zh-Hant-TW' }, 'zh-TW'],
                [{ languages: ['zh-HK'], language: 'zh-HK' }, 'zh-TW'],
                [{ languages: ['ja-JP'], language: 'ja-JP' }, 'ja'],
                [{ languages: ['vi-VN'], language: 'vi-VN' }, 'vi'],
                [{ languages: ['en-GB'], language: 'en-GB' }, 'en'],
                [{ languages: ['fr-FR'], language: 'fr-FR' }, 'en'],
                [undefined, 'en']
            ];

            for (const [navVal, expected] of cases) {
                setNav(navVal);
                assert.equal(I18n.browserLang, navVal?.languages?.[0] || navVal?.language || 'en');
                assert.equal(I18n.userLang, expected, `Browser ${JSON.stringify(navVal)} should resolve to ${expected}`);
            }

            // Explicit globalLang overrides browser language
            setNav({ languages: ['zh-Hans-CN'], language: 'zh-CN' });
            I18n.setGlobalLang('ja');
            assert.equal(I18n.userLang, 'ja');
            assert.equal(__('play'), '再生');
            assert.equal(_f('seekToast', { delta: '+10' }), 'シーク +10秒');

            I18n.setGlobalLang('en');
            assert.equal(I18n.userLang, 'en');
            assert.equal(__('play'), 'Play');
            assert.equal(getAiProviderLabel(AI_PROVIDER_PRESETS[0]), 'Agnes CN');
        } finally {
            I18n.setGlobalLang('auto');
            if (prevNav) Object.defineProperty(globalThis, 'navigator', prevNav);
            else delete globalThis.navigator;
        }
    });

    it('routes AI fallbacks, errors, prompts, cache hashes, and SQI labels through Global Language Master without leaking Chinese under en/ja/vi', async () => {
        const hasCjk = (str) => /[\u4e00-\u9fff]/.test(String(str || ''));

        try {
            LlmService.saveConfig({
                enabled: true,
                baseUrl: 'https://api.example.com/v1',
                model: 'test-flash',
                apiKeys: ['sk-test-123']
            });

            for (const locale of ['en', 'ja', 'vi']) {
                I18n.setGlobalLang(locale);
                const spec = I18n.getAiLanguageSpec();
                assert.equal(spec.code, locale);
                if (locale === 'ja') {
                    assert.match(spec.noCommentConsensus, /[\u3040-\u30ff]/, 'Japanese AI fallback should use Japanese script');
                } else {
                    assert.equal(hasCjk(spec.noCommentConsensus), false, `AI spec fallback should not contain Chinese for ${locale}`);
                }

                // LlmTasks early-return error localization
                const emptyBrief = await summarizeCommentsWithLlm({ avcode: 'TEST-001', comments: [] });
                assert.equal(emptyBrief.ok, false);
                if (locale === 'ja') {
                    assert.match(emptyBrief.error, /[\u3040-\u30ff]/, `summarizeCommentsWithLlm error should be Japanese: ${emptyBrief.error}`);
                } else {
                    assert.equal(hasCjk(emptyBrief.error), false, `summarizeCommentsWithLlm error leaked Chinese under ${locale}: ${emptyBrief.error}`);
                }

                const skipGraph = await buildHighlightGraphWithLlm({ avcode: 'TEST-001', cues: [], comments: [] });
                assert.equal(skipGraph.ok, false);
                if (locale === 'ja') {
                    assert.match(skipGraph.error, /[\u3040-\u30ff]/, `buildHighlightGraphWithLlm skip should be Japanese: ${skipGraph.error}`);
                } else {
                    assert.equal(hasCjk(skipGraph.error), false, `buildHighlightGraphWithLlm skip leaked Chinese under ${locale}: ${skipGraph.error}`);
                }

                // SQI quality labels localize without Chinese leaks
                const badSub = scoreSubtitleQuality([], { videoDurationSec: 1200 });
                if (locale === 'ja') {
                    assert.notEqual(badSub.label, '异常', 'Japanese SQI broken label should not fall back to zh-CN');
                } else {
                    assert.equal(hasCjk(badSub.label), false, `SQI broken label leaked Chinese under ${locale}: ${badSub.label}`);
                }

                // LlmService validation errors localize
                const noUrl = await LlmService.testConnection({ baseUrl: '', model: 'm' });
                assert.equal(noUrl.ok, false);
                if (locale === 'ja') {
                    assert.match(noUrl.message, /[\u3040-\u30ff]/, `LlmService error should be Japanese: ${noUrl.message}`);
                } else {
                    assert.equal(hasCjk(noUrl.message), false, `LlmService error leaked Chinese under ${locale}: ${noUrl.message}`);
                }
            }

            // Verify buildVersionedTaskHash isolates caches per global language
            I18n.setGlobalLang('en');
            const hashEn = buildVersionedTaskHash('highlight_graph', 'payload');
            I18n.setGlobalLang('ja');
            const hashJa = buildVersionedTaskHash('highlight_graph', 'payload');
            assert.notEqual(hashEn, hashJa, 'Switching global language must isolate AI cache keys');
        } finally {
            I18n.setGlobalLang('auto');
            storageMap.clear();
        }
    });

    it('guards core UI, Settings V2, Services, and AI modules against reintroduced hardcoded Chinese UI literals', () => {
        const filesToCheck = [
            'src/player/controls/CommentPanel.js',
            'src/player/controls/CommentComposer.js',
            'src/player/comments/CommentCodePreview.js',
            'src/player/managers/settings_v2/sections/S2AdvancedSection.js',
            'src/player/managers/settings_v2/sections/S2AiSectionBuilder.js',
            'src/player/managers/settings_v2/sections/S2ConnectionsSection.js',
            'src/player/managers/settings_v2/sections/S2PlaybackSection.js',
            'src/player/controls/PlaybackController.js',
            'src/player/controls/SeekController.js',
            'src/player/controls/VideoStateSwitcher.js',
            'src/player/controls/VolumeController.js',
            'src/player/managers/ControlManager.js',
            'src/player/managers/LoopManager.js',
            'src/player/managers/MarkerBottomSheet.js',
            'src/player/ui/_uiFactories.js',
            'src/player/ui/BatchTestFloatModal.js',
            'src/services/LlmService.js',
            'src/services/PeachService.js',
            'src/sync/SyncManager.js',
            'src/autologin/JableLoginProvider.js',
            'src/autologin/MissavLoginProvider.js'
        ];

        const root = process.cwd();
        for (const rel of filesToCheck) {
            const content = fs.readFileSync(path.join(root, rel), 'utf8');
            const directToastHits = content.match(/Toast\s*\(\s*['"`][^'"`\n]*[\u4e00-\u9fff]/g) || [];
            assert.deepEqual(directToastHits, [], `Found untranslated direct Toast Chinese literal in ${rel}: ${directToastHits.join('; ')}`);

            const directPlaceholderHits = content.match(/\.placeholder\s*=\s*['"`][^'"`\n]*[\u4e00-\u9fff]/g) || [];
            assert.deepEqual(directPlaceholderHits, [], `Found untranslated direct placeholder Chinese literal in ${rel}: ${directPlaceholderHits.join('; ')}`);
        }
    });
});
