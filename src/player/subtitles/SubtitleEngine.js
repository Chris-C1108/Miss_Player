/**
 * SubtitleEngine — 字幕多源采集引擎（零依赖，可独立复用）
 *
 * 四层管道：
 *   1. SubtitleCode  番号标准化清洗
 *   2. Provider 并发调度 + 独立熔断（单源异常绝不阻塞其他源）
 *   3. 置信度评分 + 去重排序（cid / 直链双维度）
 *   4. SubtitleFormat 解析 + 编码嗅探（decodeSubtitleBuffer）
 */

import { fetchBinaryWithTransport } from '../../utils/http.js';
import { decodeSubtitleBuffer } from './SubtitleDecoder.js';
import { parseSubtitles } from './SubtitleFormat.js';
import { codeMatchesText } from './SubtitleCode.js';
import { detectSubtitleLanguage } from './SubtitleLanguageDetector.js';
import { scoreSubtitleQuality } from './SubtitleQualityScorer.js';
import { SubtitleRepository } from './SubtitleRepository.js';
import { XunleiSubtitleProvider } from './providers/XunleiSubtitleProvider.js';
import { SubtitleCatProvider } from './providers/SubtitleCatProvider.js';

const PROVIDER_TIMEOUT_MS = 15000;

function withTimeout(promise, ms, tag = 'TIMEOUT') {
    let timer = null;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(tag)), ms);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * 基于下载直链文件名纠正上游候选的真实目标语言（不覆盖 -orig 原始底本）
 * @param {Object} candidate
 * @returns {string}
 */
export function inferCandidateTargetLang(candidate) {
    const url = String(candidate?.downloadUrl || '').split('?')[0].toLowerCase();
    if (url && !/-orig\.(?:srt|ass|ssa|vtt)$/i.test(url)) {
        if (/[-_.]zh[-_.]?(?:tw|hk|hant)\.(?:srt|ass|ssa|vtt)$|[-_.]cht\.(?:srt|ass|ssa|vtt)$/i.test(url)) {
            return 'zh-TW';
        }
        if (/[-_.]zh(?:[-_.]?(?:cn|hans))?\.(?:srt|ass|ssa|vtt)$|[-_.]chs\.(?:srt|ass|ssa|vtt)$/i.test(url)) {
            return 'zh';
        }
    }
    return candidate?.lang || '';
}

export class SubtitleEngine {
    constructor() {
        this.providers = [new XunleiSubtitleProvider(), new SubtitleCatProvider()];
        this._inFlightSearches = new Map();
    }

    /**
     * 多源并发检索（单源失败独立熔断；默认命中 7 天本地搜索结果缓存，支持 forceRefresh 强制穿透）
     * @param {string} code 标准化番号
     * @param {{ forceRefresh?: boolean }} [options]
     * @returns {Promise<{candidates: Array<Object>, errors: Array<{provider:string,message:string}>, fromCache?: boolean, cachedAt?: number}>}
     */
    async search(code, { forceRefresh = false } = {}) {
        const cacheKey = String(code || '').trim().toUpperCase();
        if (!forceRefresh && cacheKey) {
            const cached = await SubtitleRepository.getSearchCache(cacheKey);
            if (cached.hit) {
                return {
                    candidates: cached.candidates,
                    errors: [],
                    fromCache: true,
                    cachedAt: cached.updatedAt || 0
                };
            }
            if (this._inFlightSearches.has(cacheKey)) {
                return this._inFlightSearches.get(cacheKey);
            }
        }

        const run = (async () => {
            const errors = [];
            const results = await Promise.allSettled(
                this.providers.map(async (provider) => {
                    try {
                        const list = await withTimeout(provider.search(code), PROVIDER_TIMEOUT_MS, `${provider.id}_TIMEOUT`);
                        return Array.isArray(list) ? list : [];
                    } catch (err) {
                        errors.push({ provider: provider.id, message: err?.message || 'UNKNOWN' });
                        return [];
                    }
                })
            );

            const flat = results
                .filter((r) => r.status === 'fulfilled' && Array.isArray(r.value))
                .flatMap((r) => r.value);

            const ranked = this._rank(flat, code);
            if (cacheKey && (ranked.length > 0 || errors.length === 0)) {
                await SubtitleRepository.setSearchCache(cacheKey, ranked);
            }
            return { candidates: ranked, errors, fromCache: false, cachedAt: Date.now() };
        })().finally(() => {
            if (cacheKey && this._inFlightSearches.get(cacheKey) === run) {
                this._inFlightSearches.delete(cacheKey);
            }
        });

        if (cacheKey) {
            this._inFlightSearches.set(cacheKey, run);
        }
        return run;
    }

    /**
     * 置信度评分 + 双维度去重排序
     * @param {Array<Object>} list
     * @param {string} code
     * @returns {Array<Object>}
     */
    _rank(list, code) {
        const byUrl = new Set();
        const byTitle = new Set();
        const ranked = [];
        for (const candidate of list) {
            if (!candidate?.downloadUrl) continue;
            // 硬性番号守卫：标题不含目标番号的一律丢弃（杜绝无关影片混入列表）
            const titleText = String(candidate.title || '');
            if (titleText && !codeMatchesText(titleText, code)) {
                byUrl.add(candidate.downloadUrl.split('?')[0]);
                continue;
            }
            const resolvedLang = inferCandidateTargetLang(candidate);
            const resolvedLangLabel = resolvedLang === 'zh-TW'
                ? '繁體'
                : (resolvedLang === 'zh' ? (candidate.langLabel && /双语|简体|中文/.test(candidate.langLabel) ? candidate.langLabel : '中文') : candidate.langLabel);

            const urlKey = candidate.downloadUrl.split('?')[0];
            if (byUrl.has(urlKey)) continue;
            // 同名同格式同语言视为同一份字幕的不同哈希副本，只保留排序靠前一条
            const titleKey = `${candidate.provider}|${String(candidate.title || '').toLowerCase().replace(/\s+/g, '')}|${candidate.format}|${resolvedLang}`;
            if (byTitle.has(titleKey)) continue;
            byUrl.add(urlKey);
            byTitle.add(titleKey);

            let score = Number(candidate.baseScore) || 60;
            if (candidate.format === 'ass') score += 6;
            if (codeMatchesText(`${candidate.title || ''}`, code)) score += 4;
            if (candidate.machineTranslated) score -= 8;
            // 二道英转中净网机翻语义失真明显（ja -> en -> zh），显著低于日转中直译（ja -> zh）
            if (candidate.machineTranslated && candidate.originLang === 'en' && (resolvedLang === 'zh' || resolvedLang === 'zh-TW')) {
                score -= 14;
            }
            if (resolvedLang === 'zh' || resolvedLang === 'zh-TW') score += 3;

            ranked.push({
                ...candidate,
                lang: resolvedLang || candidate.lang,
                langLabel: resolvedLangLabel || candidate.langLabel,
                rating: Math.max(1, Math.min(99, Math.round(score)))
            });
        }
        return ranked.sort((a, b) => b.rating - a.rating);
    }

    /**
     * 下载并标准化候选字幕
     * @param {Object} candidate
     * @returns {Promise<{content:string, format:string, cues:Array<Object>, encoding:string}>}
     */
    async download(candidate) {
        if (!candidate?.downloadUrl) throw new Error('SUBTITLE_URL_MISSING');
        const res = await fetchBinaryWithTransport(candidate.downloadUrl, {
            timeout: 20000,
            headers: { Accept: '*/*' }
        });
        if (res.status < 200 || res.status >= 400) throw new Error(`SUBTITLE_HTTP_${res.status}`);

        const { text, encoding } = decodeSubtitleBuffer(res.buffer);
        const { format, cues } = parseSubtitles(text, candidate.format || candidate.downloadUrl);
        if (!cues.length) throw new Error('SUBTITLE_EMPTY');
        const langInfo = detectSubtitleLanguage(cues, candidate.lang || '');
        const quality = scoreSubtitleQuality(cues, { langInfo });
        return { content: text, format, cues, encoding, langInfo, quality };
    }
}
