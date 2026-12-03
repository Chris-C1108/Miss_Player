/**
 * LlmTasks — 面向 Miss Player 业务场景的 AI Prompt 编排、提示词压缩与结构化校验层
 *
 * 任务覆盖：
 * 1. compressCuesForLlm: 字幕去重、短句合并与均匀抽样压缩
 * 2. summarizeCommentsWithLlm: 跨站评论 3 秒扫雷简报与时间戳提炼
 * 3. autoTagMarkerWithLlm: 局部时间窗语境下的合规语义标签自动打标
 * 4. buildHighlightGraphWithLlm: 评论扫雷 · 片头跳过 · XP 玩法精准捞点选片导览
 */

import { LlmService, LlmCache } from './LlmService.js';
import { SEMANTIC_TAG_TAXONOMY } from '../player/managers/tagTaxonomy.js';
import { analyzeSubtitlePlot } from '../player/subtitles/SubtitlePlotAnalyzer.js';
import { formatMetadataForLlm } from './AvMetadataService.js';
import { AiDebugLogger } from './AiDebugLogger.js';
import { scoreSubtitleQuality, computeTrackContentFingerprint } from '../player/subtitles/SubtitleQualityScorer.js';
import { classifyComment } from '../player/comments/CommentDataPipeline.js';
import { I18n, __, _f } from '../constants/i18n.js';

export const AI_PROMPT_VERSION = 'v4.5';

const AI_OUTPUT_LANG_PROFILES = {
    en: {
        nativeDirective: (fields) =>
            `STRICT OUTPUT LANGUAGE (CRITICAL): Write ALL natural-language text values (${fields}) STRICTLY in natural, idiomatic English ONLY. Do NOT copy source Japanese/Chinese words, titles, or prompt Chinese text into your JSON values. Keep JSON keys in English exactly as shown.`,
        userReminder: 'FINAL REMINDER: Output strictly valid JSON only; every human-readable text value MUST be in English.',
        briefExample: '{ "highlights": "1-sentence core appeal", "warnings": "1-sentence caveats (or \'No major caveats\' if none)", "consensus": "1-sentence viewer verdict", "timestamps": [{ "seconds": 123, "note": "concise note (<=6 words)" }] }',
        autoTagExample: '{ "tags": ["#ExactTagFromList"], "comment": "concise English remark (<=8 words)" }',
        autoTagFieldRule: 'Keep `tags` verbatim from ALL_SEMANTIC_TAGS above, and write `comment` strictly in English (<=8 words).',
        graphLengthRule: 'tag = concise 1-3 word English label (no slashes), reason <= 14 words, skipZones.reason <= 12 words, commentTags.note <= 8 words',
        graphExampleSub: '{ "skipZones": [{ "seconds": 0, "endSeconds": 420, "kind": "dialogue", "reason": "Intro office dialogue" }], "highlights": [{ "seconds": 430, "endSeconds": null, "subLine": 12, "endSubLine: null, "confidence": "high", "tag": "Blowjob", "reason": "Intense oral scene starts", "sources": ["comment","sub"], "score": 92 }], "commentTags": [{ "idx": 0, "sentiment": "hype", "inferredSeconds": 430, "note": "Praised chemistry" }], "brief": { "highlights": "1-sentence key appeal", "warnings": "1-sentence caveats & pacing", "consensus": "1-sentence overall verdict" } }',
        graphExampleNoSub: '{ "skipZones": [], "highlights": [{ "seconds": 720, "endSeconds": null, "confidence": "high", "tag": "Climax", "reason": "Timestamped viewer pick", "sources": ["comment"], "score": 92 }], "commentTags": [{ "idx": 0, "sentiment": "hype", "inferredSeconds": null, "note": "Short praise" }], "brief": { "highlights": "1-sentence key appeal", "warnings": "1-sentence caveats", "consensus": "1-sentence overall verdict" } }',
        subExample: '{ "results": [{ "idx": 0, "tier": "high|medium|low", "score": 88, "isNatural": true, "isMismatch": false, "mismatchEvidence": "", "reason": "Natural colloquial translation (<=10 words)" }] }',
        limits: { tsNote: 44, autoTagComment: 52, highlightTag: 22, highlightReason: 88, skipReason: 72, commentNote: 44, subReason: 60, subMismatch: 76 }
    },
    'zh-TW': {
        nativeDirective: (fields) =>
            `嚴格輸出語言約束：所有面向用戶的文字欄位（${fields}）必須全程使用道地「繁體中文（台灣正體用字）」輸出，嚴禁出現簡體字或直接照抄日文／英文原句。JSON 鍵名維持英文。`,
        userReminder: '最終提醒：僅輸出合法 JSON，所有面向用戶的文字欄位必須全程使用「繁體中文」。',
        briefExample: '{ "highlights": "真實賣點／狀態一句話", "warnings": "勸退雷點一句話（無則寫暫無明顯雷點）", "consensus": "值不值得看口碑結論一句話", "timestamps": [{ "seconds": 123, "note": "10字內說明" }] }',
        autoTagExample: '{ "tags": ["#標籤1"], "comment": "14字內繁體短評" }',
        autoTagFieldRule: 'tags 必須從上方允許列表原樣選用；comment 必須嚴格使用「繁體中文」輸出（14字以內）。',
        graphLengthRule: 'tag 用 2-4 字繁體中文無斜線，reason<=18字完整短句，skipZones.reason<=16字，commentTags.note<=12字',
        graphExampleSub: '{ "skipZones": [{ "seconds": 0, "endSeconds": 420, "kind": "dialogue", "reason": "16字內片頭鋪墊" }], "highlights": [{ "seconds": 430, "endSeconds": null, "subLine": 12, "endSubLine": null, "confidence": "high", "tag": "標籤", "reason": "18字內客觀短句", "sources": ["comment","sub"], "score": 92 }], "commentTags": [{ "idx": 0, "sentiment": "hype", "inferredSeconds": 430, "note": "12字內短評" }], "brief": { "highlights": "看點總結一句話", "warnings": "注意事項與開場鋪墊一句話", "consensus": "口碑評價一句話" } }',
        graphExampleNoSub: '{ "skipZones": [], "highlights": [{ "seconds": 720, "endSeconds": null, "confidence": "high", "tag": "標籤", "reason": "18字內客觀短句", "sources": ["comment"], "score": 92 }], "commentTags": [{ "idx": 0, "sentiment": "hype", "inferredSeconds": null, "note": "12字內短評" }], "brief": { "highlights": "看點總結一句話", "warnings": "注意事項一句話", "consensus": "口碑評價一句話" } }',
        subExample: '{ "results": [{ "idx": 0, "tier": "high|medium|low", "score": 88, "isNatural": true, "isMismatch": false, "mismatchEvidence": "", "reason": "16字內繁體短評" }] }',
        limits: { tsNote: 18, autoTagComment: 22, highlightTag: 6, highlightReason: 42, skipReason: 32, commentNote: 18, subReason: 24, subMismatch: 32 }
    },
    ja: {
        nativeDirective: (fields) =>
            `厳格な出力言語ルール（最重要）：JSONのキー名は英語のまま維持し、すべての説明テキスト値（${fields}）は必ず自然で読みやすい「日本語」のみで出力してください。字幕やコメント・プロンプト指示が中国語や英語であっても、出力文面は絶対に中国語を混ぜず日本語に統一すること。`,
        userReminder: '最終確認：有効なJSONのみを返し、すべての説明テキスト値は必ず「日本語」で記述してください。',
        briefExample: '{ "highlights": "見どころの1文要約", "warnings": "注意点1文（なければ「特に大きな欠点なし」）", "consensus": "総合評価1文", "timestamps": [{ "seconds": 123, "note": "簡潔な補足" }] }',
        autoTagExample: '{ "tags": ["#リストから選択"], "comment": "15文字以内の日本語コメント" }',
        autoTagFieldRule: 'tags は上記リストのタグ文字列をそのまま選び、comment は必ず「日本語」で15文字以内の短評を出力すること。',
        graphLengthRule: 'tag は2〜8文字の日本語タグ（スラッシュ不可）、reason は25文字以内、skipZones.reason は20文字以内、commentTags.note は16文字以内',
        graphExampleSub: '{ "skipZones": [{ "seconds": 0, "endSeconds": 420, "kind": "dialogue", "reason": "序盤の会話パート" }], "highlights": [{ "seconds": 430, "endSeconds": null, "subLine": 12, "endSubLine": null, "confidence": "high", "tag": "フェラ", "reason": "濃厚な絡みが始まる場面", "sources": ["comment","sub"], "score": 92 }], "commentTags": [{ "idx": 0, "sentiment": "hype", "inferredSeconds": 430, "note": "高評価シーン" }], "brief": { "highlights": "見どころ1文", "warnings": "注意点と導入の長さ1文", "consensus": "視聴者の総合評価1文" } }',
        graphExampleNoSub: '{ "skipZones": [], "highlights": [{ "seconds": 720, "endSeconds": null, "confidence": "high", "tag": "見せ場", "reason": "コメント推薦タイムスタンプ", "sources": ["comment"], "score": 92 }], "commentTags": [{ "idx": 0, "sentiment": "hype", "inferredSeconds": null, "note": "短い要約" }], "brief": { "highlights": "見どころ1文", "warnings": "注意点1文", "consensus": "視聴者の総合評価1文" } }',
        subExample: '{ "results": [{ "idx": 0, "tier": "high|medium|low", "score": 88, "isNatural": true, "isMismatch": false, "mismatchEvidence": "", "reason": "自然で違和感のない会話訳" }] }',
        limits: { tsNote: 26, autoTagComment: 30, highlightTag: 10, highlightReason: 56, skipReason: 44, commentNote: 26, subReason: 36, subMismatch: 46 }
    },
    vi: {
        nativeDirective: (fields) =>
            `QUY TẮC NGÔN NGỮ BẮT BUỘC: Giữ nguyên tên khóa JSON bằng tiếng Anh, nhưng TẤT CẢ giá trị văn bản (${fields}) BẮT BUỘC phải viết hoàn toàn bằng tiếng Việt tự nhiên. Không lặp lại tiếng Trung hay tiếng Nhật từ tiêu đề, phụ đề hoặc hướng dẫn.`,
        userReminder: 'NHẮC LẠI: Chỉ trả về JSON hợp lệ, mọi nội dung mô tả BẮT BUỘC phải viết bằng tiếng Việt.',
        briefExample: '{ "highlights": "Điểm nổi bật chính (1 câu)", "warnings": "Điểm cần lưu ý (hoặc \'Không có điểm trừ rõ rệt\')", "consensus": "Đánh giá chung (1 câu)", "timestamps": [{ "seconds": 123, "note": "ghi chú ngắn" }] }',
        autoTagExample: '{ "tags": ["#ChọnTừDanhSách"], "comment": "nhận xét ngắn bằng tiếng Việt (<=8 từ)" }',
        autoTagFieldRule: 'Giữ nguyên `tags` từ danh sách cho sẵn, còn `comment` BẮT BUỘC viết bằng tiếng Việt (<=8 từ).',
        graphLengthRule: 'tag = nhãn tiếng Việt ngắn 1-3 từ (không gạch chéo), reason <= 14 từ, skipZones.reason <= 12 từ, commentTags.note <= 8 từ',
        graphExampleSub: '{ "skipZones": [{ "seconds": 0, "endSeconds": 420, "kind": "dialogue", "reason": "Mở đầu hội thoại" }], "highlights": [{ "seconds": 430, "endSeconds": null, "subLine": 12, "endSubLine": null, "confidence": "high", "tag": "Oral", "reason": "Bắt đầu cảnh tương tác chính", "sources": ["comment","sub"], "score": 92 }], "commentTags": [{ "idx": 0, "sentiment": "hype", "inferredSeconds": 430, "note": "Khen diễn xuất" }], "brief": { "highlights": "Tóm tắt điểm hay (1 câu)", "warnings": "Lưu ý & mở đầu (1 câu)", "consensus": "Đánh giá tổng quan (1 câu)" } }',
        graphExampleNoSub: '{ "skipZones": [], "highlights": [{ "seconds": 720, "endSeconds": null, "confidence": "high", "tag": "Cao trào", "reason": "Mốc được bình luận khen", "sources": ["comment"], "score": 92 }], "commentTags": [{ "idx": 0, "sentiment": "hype", "inferredSeconds": null, "note": "Ghi chú ngắn" }], "brief": { "highlights": "Tóm tắt điểm hay (1 câu)", "warnings": "Lưu ý (1 câu)", "consensus": "Đánh giá tổng quan (1 câu)" } }',
        subExample: '{ "results": [{ "idx": 0, "tier": "high|medium|low", "score": 88, "isNatural": true, "isMismatch": false, "mismatchEvidence": "", "reason": "Dịch tự nhiên, mạch lạc (<=10 từ)" }] }',
        limits: { tsNote: 44, autoTagComment: 52, highlightTag: 22, highlightReason: 88, skipReason: 72, commentNote: 44, subReason: 60, subMismatch: 76 }
    },
    'zh-CN': {
        nativeDirective: (fields) =>
            `严格输出语言约束：所有面向用户的文字字段（${fields}）必须全程使用自然地道的「简体中文」输出，严禁直接照抄外文对白或繁体片段。JSON 键名保持英文。`,
        userReminder: '最终提醒：仅返回合法 JSON，所有文字字段必须全程使用「简体中文」。',
        briefExample: '{ "highlights": "真实卖点/状态1句话", "warnings": "劝退雷点1句话(无则写暂无明显雷点)", "consensus": "值不值得看口碑结论1句话", "timestamps": [{ "seconds": 123, "note": "10字内说明" }] }',
        autoTagExample: '{ "tags": ["#标签1"], "comment": "14字内短评" }',
        autoTagFieldRule: 'tags 必须从上方允许列表原样选用；comment 必须严格使用「简体中文」输出（14字以内）。',
        graphLengthRule: 'tag用2-4字无斜杠，reason<=18字完整短句，skipZones.reason<=16字，commentTags.note<=12字',
        graphExampleSub: '{ "skipZones": [{ "seconds": 0, "endSeconds": 420, "kind": "dialogue", "reason": "16字内片头铺垫" }], "highlights": [{ "seconds": 430, "endSeconds": null, "subLine": 12, "endSubLine": null, "confidence": "high", "tag": "标签", "reason": "18字内客观短句", "sources": ["comment","sub"], "score": 92 }], "commentTags": [{ "idx": 0, "sentiment": "hype", "inferredSeconds": 430, "note": "12字内短评" }], "brief": { "highlights": "看点总结1句话", "warnings": "注意事项与开场铺垫1句话", "consensus": "口碑评价1句话" } }',
        graphExampleNoSub: '{ "skipZones": [], "highlights": [{ "seconds": 720, "endSeconds": null, "confidence": "high", "tag": "标签", "reason": "18字内客观短句", "sources": ["comment"], "score": 92 }], "commentTags": [{ "idx": 0, "sentiment": "hype", "inferredSeconds": null, "note": "12字内短评" }], "brief": { "highlights": "看点总结1句话", "warnings": "注意事项1句话", "consensus": "口碑评价1句话" } }',
        subExample: '{ "results": [{ "idx": 0, "tier": "high|medium|low", "score": 88, "isNatural": true, "isMismatch": false, "mismatchEvidence": "", "reason": "16字内短评" }] }',
        limits: { tsNote: 18, autoTagComment: 20, highlightTag: 6, highlightReason: 42, skipReason: 32, commentNote: 18, subReason: 24, subMismatch: 32 }
    }
};

function getPromptLangProfile(aiLang) {
    return AI_OUTPUT_LANG_PROFILES[aiLang?.code] || AI_OUTPUT_LANG_PROFILES.en;
}

function pickScriptBudget(str, cjkLimit, latinLimit, langCode = 'en') {
    if (langCode === 'zh-CN' || langCode === 'zh-TW') return cjkLimit;
    if (/[\u4e00-\u9fff\u3040-\u30ff]/.test(String(str || ''))) {
        return langCode === 'ja' ? Math.max(cjkLimit, Math.round(cjkLimit * 1.3)) : cjkLimit;
    }
    return latinLimit;
}

/**
 * 计算带 Prompt 版本、全局语言总控与当前模型 ID 的确定性缓存摘要，保证调优或切换模型/语言后旧缓存自动失效
 * @param {string} taskType
 * @param {string} payloadStr
 * @returns {string}
 */
export function buildVersionedTaskHash(taskType, payloadStr) {
    const model = LlmService.getConfig().model || '';
    const langCode = I18n.getAiLanguageSpec().code;
    return LlmCache.hashContent(`${AI_PROMPT_VERSION}|${langCode}|${model}|${taskType}|${payloadStr}`);
}

const MOAN_FILLER_RE = /^[啊嗯哦哈呜唔呀呐噢唉呀啊哈\.…!！?？\s~～、，,]+$/;
const LOW_INFO_PLEA_RE = /^(?:[嗯啊哦哈呜唔呀呐嘿呃喂]+|[不别停等算]+(?:了吧|了|啊|呀|哦)?|等等|停下来|不要|别碰我|好舒服|我做不到|对不起|没关系|是的|我知道了)[,，.。!！?？\s…~～]*$/;
const WHISPER_NOISE_LINE_RE = /谢谢观看|感谢(?:您|大家)?的?(?:观看|收看|收听|支持)|请订阅|欢迎订阅|优优独播|WhisperJAV|字幕由/i;
const WHISPER_GREETING_TOKEN_RE = /(?:你好|谢谢|非常感谢|你太棒了|干得好|女士[，,]?\s*你好吗|我很好|Chico|奇科)/g;
const EROTIC_CUE_RE = /(?:乳头|乳頭|奶头|奶頭|阴茎|陰莖|肉棒|鸡巴|雞巴|龟头|龜頭|小穴|骚穴|騷穴|阴户|陰戶|阴蒂|陰蒂|淫水|爱液|愛液|潮吹|颜射|顏射|内射|內射|射精|要射了|快要射了|不行射了|射出来|射出來|勃起|深喉|口交|插进来|插進來|用力插|高潮了|舔鸡巴|舔老二|玩弄老二)/;
const CONTACT_CUE_RE = /(?:抓胸|摸胸|揉胸|摸臀|抠逼|摳逼|脱衣|脫衣|脱掉|脫掉|舔我|含住|含着|别摸|別摸|别碰|別碰|吸奶|舌吻|强吻)/;
const isIntimateOrContactCue = (txt) => EROTIC_CUE_RE.test(txt) || CONTACT_CUE_RE.test(txt);

/**
 * 容错提取非负整数编号：兼容 12、"12"、"L12"、"T0" 等模型常见输出变体
 * @param {unknown} raw
 * @returns {number|null}
 */
export function parseFlexibleIndex(raw) {
    if (raw === null || raw === undefined || raw === '' || typeof raw === 'boolean') return null;
    if (typeof raw === 'number') {
        return Number.isInteger(raw) && raw >= 0 ? raw : null;
    }
    const str = String(raw).trim();
    if (!str) return null;
    const match = str.match(/^(?:[LTlt]#?\s*)?(\d+)$/);
    if (!match) return null;
    const n = Number(match[1]);
    return Number.isInteger(n) && n >= 0 ? n : null;
}

const ALL_SEMANTIC_TAGS = SEMANTIC_TAG_TAXONOMY.flatMap((group) =>
    Array.isArray(group?.tags) ? group.tags : []
);
const ALLOWED_TAG_SET = new Set(ALL_SEMANTIC_TAGS);

function formatMmSs(totalSeconds) {
    const s = Math.max(0, Math.floor(Number(totalSeconds) || 0));
    if (s >= 3600) {
        const h = Math.floor(s / 3600);
        const m = Math.floor((s % 3600) / 60);
        const rem = s % 60;
        return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
    }
    const m = Math.floor(s / 60);
    const rem = s % 60;
    return `${String(m).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
}

function formatLegacyMmSs(totalSeconds) {
    const s = Math.max(0, Math.floor(Number(totalSeconds) || 0));
    const m = Math.floor(s / 60);
    const rem = s % 60;
    return `${String(m).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
}

function normalizeInlineText(raw) {
    return String(raw || '')
        .replace(/\r?\n+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

function balanceMarkdownBold(text) {
    const clean = String(text || '');
    const count = (clean.match(/\*\*/g) || []).length;
    if (count % 2 !== 0) {
        const lastIdx = clean.lastIndexOf('**');
        return `${clean.slice(0, lastIdx)}${clean.slice(lastIdx + 2)}`.trim();
    }
    return clean;
}

function trimSentence(raw, maxLen) {
    const clean = normalizeInlineText(raw);
    if (clean.length <= maxLen) return balanceMarkdownBold(clean);
    const win = clean.slice(0, maxLen);
    const cut = Math.max(win.lastIndexOf('。'), win.lastIndexOf('，'), win.lastIndexOf('；'), win.lastIndexOf(','), win.lastIndexOf(' '));
    const trimmed = (cut >= Math.floor(maxLen * 0.55) ? win.slice(0, cut) : win).replace(/[，,；;、\s]+$/, '');
    return balanceMarkdownBold(trimmed);
}

function humanizeRawSecondsInBrief(text) {
    return normalizeInlineText(text)
        .replace(/(\d{3,5})\s*[-~～至到]\s*(\d{3,5})\s*秒/g, (_, a, b) => `${formatMmSs(Number(a))}-${formatMmSs(Number(b))}`)
        .replace(/(\d{3,5})\s*秒(?:处)?/g, (_, s) => `${formatMmSs(Number(s))}`);
}

/**
 * 柔化 AI 文案中过度肯定或夸张的表述（如“字幕铁证/实锤”）为客观克制的参考笔记口吻
 * @param {string} text
 * @returns {string}
 */
function sanitizeAiCopyTone(text) {
    return normalizeInlineText(
        String(text || '')
            .replace(/字幕铁证\s*[：:]\s*/g, '字幕提及：')
            .replace(/字幕铁证/g, '字幕提及')
            .replace(/(?:评论|台词|画面)?(?:铁证|实锤)\s*[：:]\s*/g, '')
            .replace(/(?:^|[，,；;、\s])(?:铁证|实锤)(?=[，,；;、\s。]|$)/g, '')
            .replace(/^[，,；;、：\s]+/, '')
    );
}

function sampleLinesToBudget(lines, maxChars) {
    if (!Array.isArray(lines) || lines.length === 0 || maxChars <= 0) return '';
    const full = lines.join('\n');
    if (full.length <= maxChars) return full;
    if (lines.length === 1) return lines[0].slice(0, maxChars);

    const buildSample = (count) => {
        if (count <= 1) return lines[0].slice(0, maxChars);
        const picked = [];
        let prevIdx = -1;
        for (let i = 0; i < count; i++) {
            const idx = Math.round((i * (lines.length - 1)) / (count - 1));
            if (idx !== prevIdx) {
                picked.push(lines[idx]);
                prevIdx = idx;
            }
        }
        return picked.join('\n');
    };

    const twoEnds = buildSample(2);
    if (twoEnds.length > maxChars) {
        return lines[0].slice(0, maxChars);
    }

    let lo = 2;
    let hi = lines.length;
    let best = twoEnds;

    while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const candidate = buildSample(mid);
        if (candidate.length <= maxChars) {
            best = candidate;
            lo = mid + 1;
        } else {
            hi = mid - 1;
        }
    }

    return best;
}

function selectCompressedEntries(cues, { maxChars = 13000, indexed = false, linePrefix = 'L' } = {}) {
    if (!Array.isArray(cues) || cues.length === 0 || maxChars <= 0) {
        return { text: '', lineSeconds: new Map() };
    }

    const deduped = [];
    for (const cue of cues) {
        const text = normalizeInlineText(cue?.primaryText || cue?.text || '');
        if (!text || WHISPER_NOISE_LINE_RE.test(text)) continue;

        const start = Math.max(0, Number(cue?.start) || 0);
        const rawEnd = Number(cue?.end);
        const end = Number.isFinite(rawEnd) && rawEnd >= start ? rawEnd : start;

        const last = deduped[deduped.length - 1];
        if (last && last.text === text) {
            last.end = Math.max(last.end, end);
            continue;
        }
        // 连续重复低信息求饶/喘息短句（45s 内同文本直接去重），防止挤占后续真正场景切换台词预算
        if (LOW_INFO_PLEA_RE.test(text) && text.length <= 16) {
            const recentSame = deduped.slice(-4).some((prev) => prev.text === text && (start - prev.start) <= 45);
            if (recentSame) continue;
        }
        deduped.push({ start, end, text });
    }

    if (deduped.length === 0) return { text: '', lineSeconds: new Map() };

    const merged = [];
    for (const item of deduped) {
        const prev = merged[merged.length - 1];
        if (prev) {
            const gap = item.start - prev.end;
            const combined = `${prev.text} ${item.text}`;
            if (gap <= 5 && combined.length <= 60) {
                prev.text = combined;
                prev.end = Math.max(prev.end, item.end);
                continue;
            }
        }
        merged.push({ ...item });
    }

    const prefix = String(linePrefix || 'L').trim() || 'L';
    const lineSeconds = new Map();
    const lines = merged.map((item, idx) => {
        const sec = Math.round(item.start);
        lineSeconds.set(idx, sec);
        if (indexed) {
            return `[${prefix}${idx}|t=${sec}s|${formatMmSs(sec)}] ${item.text}`;
        }
        return `[${formatLegacyMmSs(sec)}] ${item.text}`;
    });

    const fullText = lines.join('\n');
    if (fullText.length <= maxChars) return { text: fullText, lineSeconds };
    if (lines.length <= 2) return { text: sampleLinesToBudget(lines, maxChars), lineSeconds };

    let highlightStarts = [];
    try {
        const plot = analyzeSubtitlePlot(cues);
        if (plot?.highlightCueIndices?.size) {
            for (const cueIdx of plot.highlightCueIndices) {
                const s = Number(cues[cueIdx]?.start);
                if (Number.isFinite(s)) highlightStarts.push(s);
            }
        }
        for (const anchor of plot?.anchors || []) {
            const s = Number(anchor?.start);
            if (Number.isFinite(s)) highlightStarts.push(s);
        }
    } catch (_) {}

    const isNearHighlight = (sec) => highlightStarts.some((hs) => Math.abs(hs - sec) <= 10);
    const firstStart = merged[0]?.start || 0;
    const totalSpan = Math.max(1, (merged[merged.length - 1]?.start || 0) - firstStart);
    const bucketCount = 10;

    const scored = merged.map((item, idx) => {
        const isMoan = MOAN_FILLER_RE.test(item.text) && item.text.length <= 10;
        const isLowPlea = LOW_INFO_PLEA_RE.test(item.text) && item.text.length <= 16;
        const greetingHits = (item.text.match(WHISPER_GREETING_TOKEN_RE) || []).length;
        let density = 1;
        if (isMoan) {
            density = 0.05;
        } else if (greetingHits >= 2) {
            density = 0.08;
        } else if (isLowPlea) {
            density = 0.12;
        } else {
            if (isNearHighlight(item.start)) density += 3;
            density += Math.min(item.text.length / 42, 1.8);
            const prevGap = idx > 0 ? (item.start - merged[idx - 1].end) : 0;
            // 超过 30 秒静默间隔后出现的首句对白极可能是新场景开场，显著提权
            if (prevGap >= 30 && item.text.length >= 6) {
                density += 2.6;
            }
        }
        const rel = (item.start - firstStart) / totalSpan;
        const bucket = Math.min(bucketCount - 1, Math.max(0, Math.floor(rel * bucketCount)));
        return { idx, line: lines[idx], density, bucket, start: item.start };
    });

    const selectedIdx = new Set();

    // 1. 专属片头高保真采样窗口：覆盖前 5~20 分钟，确保准确分辨纯剧情铺垫与持续亲密接触起点
    const openingSpan = Math.min(1200, Math.max(300, Math.floor(totalSpan * 0.25)));
    const openingBudget = Math.min(1100, Math.floor(maxChars * 0.16));
    let openingChars = 0;
    if (openingBudget >= 80) {
        const openingCandidates = scored.filter((s) => (s.start - firstStart) <= openingSpan && s.density >= 0.5);
        if (openingCandidates.length > 0) {
            const openingText = sampleLinesToBudget(openingCandidates.map((s) => s.line), openingBudget);
            const openingSet = new Set(openingText.split('\n').filter(Boolean));
            for (const cand of openingCandidates) {
                if (openingSet.has(cand.line)) {
                    selectedIdx.add(cand.idx);
                    openingChars += cand.line.length + (openingChars > 0 ? 1 : 0);
                }
            }
        }
    }

    // 2. 全片分桶高密度对白采样
    const denseBudget = Math.floor(Math.max(0, maxChars - openingChars) * 0.68);
    let denseChars = 0;

    const buckets = Array.from({ length: bucketCount }, (_, b) =>
        scored.filter((s) => s.bucket === b && s.density >= 1.15 && !selectedIdx.has(s.idx)).sort((a, b2) => b2.density - a.density)
    );
    let round = 0;
    let progressed = true;
    while (progressed && denseChars < denseBudget) {
        progressed = false;
        const roundCandidates = [];
        for (let b = 0; b < bucketCount; b++) {
            const candidate = buckets[b][round];
            if (candidate) roundCandidates.push(candidate);
        }
        roundCandidates.sort((a, b) => b.density - a.density);
        for (const candidate of roundCandidates) {
            progressed = true;
            if (selectedIdx.has(candidate.idx)) continue;
            const addLen = candidate.line.length + (selectedIdx.size > 0 ? 1 : 0);
            if (denseChars + addLen > denseBudget) continue;
            selectedIdx.add(candidate.idx);
            denseChars += addLen;
        }
        round += 1;
    }

    // 3. 全局时间骨架兜底采样
    const skeletonBudget = Math.max(0, maxChars - openingChars - denseChars);
    if (skeletonBudget >= 80) {
        const skeletonText = sampleLinesToBudget(lines, skeletonBudget);
        const skeletonSet = new Set(skeletonText.split('\n'));
        scored.forEach((item) => {
            if (skeletonSet.has(item.line)) {
                selectedIdx.add(item.idx);
            }
        });
    }

    const orderedLines = Array.from(selectedIdx)
        .sort((a, b) => a - b)
        .map((idx) => lines[idx]);

    return {
        text: sampleLinesToBudget(orderedLines, maxChars),
        lineSeconds
    };
}

/**
 * 统计前 25 分钟按分钟分桶的喘息/求饶/接触词信号，生成一行确定性摘要供片头 skipZones 参考，避免因片头采样过滤短句而丢失信号起点
 * @param {Array<{ start?: number, text?: string, primaryText?: string }>} cues
 * @param {number} [maxWindowSec=1500]
 * @returns {string}
 */
export function buildOpeningSignalSummary(cues = [], maxWindowSec = 1500) {
    if (!Array.isArray(cues) || cues.length === 0) return '';
    const intimateBuckets = new Map();
    const softSignalBuckets = new Map();
    let maxMinuteSeen = -1;

    for (const cue of cues) {
        const sec = Number(cue?.start);
        if (!Number.isFinite(sec) || sec < 0 || sec > maxWindowSec) continue;
        const txt = normalizeInlineText(cue?.primaryText || cue?.text || '');
        if (!txt || WHISPER_NOISE_LINE_RE.test(txt)) continue;
        const minute = Math.floor(sec / 60);
        if (minute > maxMinuteSeen) maxMinuteSeen = minute;

        if (isIntimateOrContactCue(txt)) {
            intimateBuckets.set(minute, (intimateBuckets.get(minute) || 0) + 1);
        } else if ((MOAN_FILLER_RE.test(txt) && txt.length <= 12) || (LOW_INFO_PLEA_RE.test(txt) && txt.length <= 16)) {
            softSignalBuckets.set(minute, (softSignalBuckets.get(minute) || 0) + 1);
        }
    }

    if (maxMinuteSeen < 0) return '';
    const activeMinutes = [];
    for (let m = 0; m <= maxMinuteSeen; m++) {
        const intimate = intimateBuckets.get(m) || 0;
        const soft = softSignalBuckets.get(m) || 0;
        if (intimate >= 1 || soft >= 3) {
            activeMinutes.push({ minute: m, intimate, soft });
        }
    }
    if (activeMinutes.length === 0) return '';

    const firstSignalMin = activeMinutes[0].minute;
    const ranges = [];
    let cur = { start: activeMinutes[0].minute, end: activeMinutes[0].minute, intimate: activeMinutes[0].intimate, soft: activeMinutes[0].soft };
    for (let i = 1; i < activeMinutes.length; i++) {
        const item = activeMinutes[i];
        if (item.minute <= cur.end + 1) {
            cur.end = item.minute;
            cur.intimate += item.intimate;
            cur.soft += item.soft;
        } else {
            ranges.push(cur);
            cur = { start: item.minute, end: item.minute, intimate: item.intimate, soft: item.soft };
        }
    }
    ranges.push(cur);

    const parts = [];
    if (firstSignalMin > 0) {
        parts.push(`00:00-${formatMmSs(firstSignalMin * 60)} 日常对话`);
    }
    ranges.slice(0, 3).forEach((r) => {
        const label = r.intimate > 0 ? `接触/喘息密集(${r.intimate + r.soft}句)` : `喘息/求饶密集(${r.soft}句)`;
        parts.push(`${formatMmSs(r.start * 60)}-${formatMmSs((r.end + 1) * 60)} ${label}`);
    });
    return `[片头信号密度(前${Math.min(25, maxMinuteSeen + 1)}分): ${parts.join(' | ')}]`;
}

/**
 * 压缩字幕条目为紧凑时间轴文本：
 * 去重 Whisper 重复行 -> 合并短句 -> 超出预算时优先保留高密度对白与场景切换开场 + 全片均匀时间骨架
 * @param {Array<{ start: number, end?: number, text?: string, primaryText?: string }>} cues
 * @param {{ maxChars?: number }} [options]
 * @returns {string}
 */
export function compressCuesForLlm(cues, { maxChars = 13000 } = {}) {
    return selectCompressedEntries(cues, { maxChars, indexed: false }).text;
}

const BAD_SUB_TRUST_REASONS = new Set([
    'corrupted_or_empty',
    'truncated',
    'high_repetition',
    'giant_gap_or_sparse',
    'whisper_hallucination'
]);

/**
 * 第一性原理上下文可信度与信息价值评估门禁：
 * 结合 SQI 与 AI 字幕质检结果，过滤灌水评论后评估高信噪比锚点价值
 */
export function assessAiContextValue({ cues = [], subtitleQuality = null, subtitleAiQuality = null, comments = [], crowdPeaks = [], videoDuration = 0 } = {}) {
    const cueCount = Array.isArray(cues) ? cues.length : 0;
    const quality = subtitleQuality || (cueCount >= 40 ? scoreSubtitleQuality(cues, { videoDurationSec: videoDuration }) : null);
    const subSqi = quality ? (Number(quality.sqi) || 0) : (cueCount > 0 ? 85 : 0);
    const subReasons = Array.isArray(quality?.reasons) ? quality.reasons.slice() : [];
    const hasBadSubFlag = subReasons.some((r) => BAD_SUB_TRUST_REASONS.has(r));

    let isSubTrustworthy = cueCount > 0 && (!quality || (subSqi >= 75 && !hasBadSubFlag));
    if (cueCount > 0 && subtitleAiQuality?.verified) {
        if (subtitleAiQuality.isMismatch || (subtitleAiQuality.tier === 'low' && (Number(subtitleAiQuality.score) || 0) < 50)) {
            isSubTrustworthy = false;
            if (!subReasons.includes('ai_quality_rejected')) subReasons.push('ai_quality_rejected');
        } else if (subtitleAiQuality.tier === 'high' && !hasBadSubFlag && quality?.grade !== 'broken') {
            isSubTrustworthy = true;
        }
    }

    const balanced = selectBalancedComments(comments, 35, videoDuration);
    const tsCommentCount = balanced.filter((c) => Array.isArray(c.resolvedTs) && c.resolvedTs.length > 0).length;
    const crowdPeakCount = Array.isArray(crowdPeaks) ? crowdPeaks.length : 0;

    return {
        cueCount,
        subSqi,
        subReasons,
        subAiVerified: Boolean(subtitleAiQuality?.verified),
        subAiTier: subtitleAiQuality?.tier || '',
        isSubTrustworthy,
        tsCommentCount,
        crowdPeakCount,
        commentsCount: balanced.length,
        worthHighlightGraph: isSubTrustworthy || tsCommentCount >= 1
    };
}

function extractResolvedSecondsForComment(commentObj, rawText, videoDuration = 0) {
    const dur = Math.max(0, Number(videoDuration) || 0);
    const out = [];
    const pushSec = (sec, isCountdown = false, endSec = null) => {
        const rounded = Math.round(Number(sec));
        if (!Number.isFinite(rounded) || rounded < 0) return;
        if (dur > 0 && rounded > dur) return;
        const endRounded = (endSec !== null && endSec !== undefined && endSec !== '')
            ? Math.round(Number(endSec))
            : NaN;
        const validEnd = Number.isFinite(endRounded) &&
            endRounded > rounded + 3 &&
            (endRounded - rounded) <= 1800 &&
            (!dur || endRounded <= dur)
            ? endRounded
            : null;
        const existingIdx = out.findIndex((item) => item.seconds === rounded);
        if (existingIdx >= 0) {
            if (validEnd !== null && !Number.isFinite(out[existingIdx].endSeconds)) {
                out[existingIdx].endSeconds = validEnd;
            }
            return;
        }
        out.push(validEnd !== null
            ? { seconds: rounded, isCountdown, endSeconds: validEnd }
            : { seconds: rounded, isCountdown });
    };

    const tsList = typeof commentObj === 'object' && Array.isArray(commentObj?.timestamps)
        ? commentObj.timestamps
        : [];
    const appliedCountdown = Boolean(typeof commentObj === 'object' && commentObj?.countdownApplied);

    const hmsReplacements = new Map();
    const hmsWordMatches = [];
    {
        const text = String(rawText || '');
        const cnDigitMap = { 一: 1, 二: 2, 两: 2, 兩: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
        const parseCnNum = (token) => {
            const raw = String(token || '').trim();
            if (!raw) return 0;
            if (/^\d+$/.test(raw)) return Number(raw);
            const map = { 零: 0, 一: 1, 二: 2, 两: 2, 兩: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
            if (raw === '十') return 10;
            const tenIdx = raw.indexOf('十');
            if (tenIdx >= 0) {
                const tens = tenIdx === 0 ? 1 : (map[raw.slice(0, tenIdx)] ?? 0);
                const ones = tenIdx === raw.length - 1 ? 0 : (map[raw.slice(tenIdx + 1)] ?? 0);
                return tens * 10 + ones;
            }
            return map[raw] ?? 0;
        };
        const hmsWordRe = /(?:([一二两兩三四五六七八九]|\d{1,2})\s*(?:[个個]\s*)?(?:h|小時|小时))(?:\s*(?:[零又]\s*)?([一二两兩三四五六七八九十]+|\d{1,2})\s*(?:m|分鐘|分钟|分))?(?:\s*([一二两兩三四五六七八九十]+|\d{1,2})\s*(?:s|秒)?)?|(?:(\d{1,3})\s*(?:m|分鐘|分钟|分)\s*([一二两兩三四五六七八九十]+|\d{1,2})\s*(?:s|秒)?)/gi;
        let hm;
        while ((hm = hmsWordRe.exec(text)) !== null) {
            if (hm[1] !== undefined) {
                const hours = cnDigitMap[hm[1]] !== undefined ? cnDigitMap[hm[1]] : Number(hm[1]);
                const mins = parseCnNum(hm[2]);
                const secs = parseCnNum(hm[3]);
                const total = hours * 3600 + mins * 60 + secs;
                hmsWordMatches.push(total);
                if (hours > 0 && mins > 0) {
                    const partial = mins * 60 + secs;
                    if (!dur || total <= dur) hmsReplacements.set(partial, total);
                }
            } else if (hm[4] !== undefined) {
                const baseMinSec = Number(hm[4]) * 60;
                const mTotal = baseMinSec + parseCnNum(hm[5]);
                hmsWordMatches.push(mTotal);
                if (mTotal > baseMinSec && (!dur || mTotal <= dur)) {
                    hmsReplacements.set(baseMinSec, mTotal);
                }
            }
        }
    }

    if (tsList.length > 0) {
        for (const t of tsList) {
            const rawStr = String(t?.raw || '');
            const isExplicitNeg = /^\s*-\s*\d/.test(rawStr);
            const rawSec = Array.isArray(t?.rawSeconds) ? t.rawSeconds[0] : (t?.rawSeconds ?? (Array.isArray(t?.seconds) ? t.seconds[0] : t?.seconds));
            const curSec = Array.isArray(t?.seconds) ? t.seconds[0] : t?.seconds;
            const curEndSec = (Array.isArray(t?.seconds) && t.seconds.length >= 2) ? t.seconds[1] : (t?.endSeconds ?? null);

            if (appliedCountdown && Number.isFinite(Number(curSec))) {
                pushSec(curSec, true, curEndSec);
            } else if (isExplicitNeg && dur > 0 && Number.isFinite(Number(rawSec)) && rawSec > 0 && rawSec < dur) {
                pushSec(dur - rawSec, true);
            } else if (Number.isFinite(Number(curSec))) {
                const roundedCur = Math.round(Number(curSec));
                const upgraded = !t?.isCountdown && hmsReplacements.has(roundedCur) ? hmsReplacements.get(roundedCur) : curSec;
                pushSec(upgraded, Boolean(t?.isCountdown), curEndSec);
            }
        }
    } else {
        // 兜底解析文本中的时间戳格式 (-H:MM:SS, H:MM:SS, MM:SS, 2h18m, 28m30, 015215)
        const text = String(rawText || '');
        const colonRe = /(^|[^\d])(-\s*)?(?:(\d{1,2})[:.])?(\d{1,2})[:.](\d{2})(?!\d)/g;
        let m;
        while ((m = colonRe.exec(text)) !== null) {
            const neg = Boolean(m[2]);
            const a = Number(m[3]);
            const b = Number(m[4]);
            const c = Number(m[5]);
            if (b >= 60 && m[3] === undefined && a !== undefined) continue;
            if (c >= 60) continue;
            const total = m[3] !== undefined ? (a * 3600 + b * 60 + c) : (b * 60 + c);
            if (neg && dur > 0 && total < dur) {
                pushSec(dur - total, true);
            } else {
                pushSec(total, false);
            }
        }
        for (const hmsSec of hmsWordMatches) {
            pushSec(hmsSec, false);
        }
        const compactSixRe = /(?:^|[^\d])([0-4]\d)([0-5]\d)([0-5]\d)(?:$|[^\d])/g;
        while ((m = compactSixRe.exec(text)) !== null) {
            const total = Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
            if (total > 0 && (!dur || total <= dur)) {
                pushSec(total, false);
            }
        }
    }

    // 显式起止时间区间识别（如 "30:00-35:00"、"1:02:10~1:05:30"），仅当评论写明起止点时保留区间
    if (!appliedCountdown) {
        const rangeRe = /(?:^|[^\d])(?:(\d{1,2}):)?(\d{1,2}):(\d{2})\s*[-~～至到]\s*(?:(\d{1,2}):)?(\d{1,2}):(\d{2})(?!\d)/g;
        let rm;
        while ((rm = rangeRe.exec(String(rawText || ''))) !== null) {
            const sH = rm[1] !== undefined ? Number(rm[1]) : null;
            const sM = Number(rm[2]);
            const sS = Number(rm[3]);
            const eH = rm[4] !== undefined ? Number(rm[4]) : null;
            const eM = Number(rm[5]);
            const eS = Number(rm[6]);
            if ((sH !== null && sM >= 60) || sS >= 60 || sM > 300) continue;
            if ((eH !== null && eM >= 60) || eS >= 60 || eM > 300) continue;
            const startTotal = (sH !== null ? sH * 3600 : 0) + sM * 60 + sS;
            const endTotal = (eH !== null ? eH * 3600 : 0) + eM * 60 + eS;
            if (endTotal > startTotal + 3 && (endTotal - startTotal) <= 1800 && (!dur || endTotal <= dur)) {
                pushSec(startTotal, false, endTotal);
            }
        }
    }

    return out;
}

/**
 * 双池配额选取高信息量评论（带时间戳评论 <=30 条 + 无时间戳长评 >=12字 <=20 条），并预注入精确整数秒标注
 * @param {Array} comments
/**
 * 过滤灌水 / 广告 / 无意义水帖评论（复用 CommentDataPipeline.classifyComment），杜绝噪声污染 AI 上下文
 * @param {Array} comments
 * @returns {Array}
 */
export function filterNonSpamComments(comments = []) {
    if (!Array.isArray(comments) || comments.length === 0) return [];
    return comments.filter((c) => {
        if (!c) return false;
        if (typeof c === 'object' && c.spam?.label === 'SPAM') return false;
        const text = normalizeInlineText(typeof c === 'string' ? c : (c.rawText || c.text || c.content || ''));
        if (text.length < 3) return false;
        if (classifyComment(text).label === 'SPAM') return false;
        return true;
    });
}

/**
 * 双池配额选取高信噪比评论（过滤灌水后仅取带时间戳评论 <=20 条 + 有实质评价长评 <=15 条，不代入全量水评）
 * @param {Array} comments
 * @param {number} [maxItems=35]
 * @param {number} [videoDuration=0]
 * @returns {Array<{ id: string, text: string, hasTs: boolean, resolvedTs: Array }>}
 */
function selectBalancedComments(comments = [], maxItems = 35, videoDuration = 0, { preFiltered = false } = {}) {
    const cleanList = preFiltered ? (Array.isArray(comments) ? comments : []) : filterNonSpamComments(comments);
    if (cleanList.length === 0) return [];
    const seen = new Set();
    const tsPool = [];
    const longPool = [];
    const fillerPool = [];

    for (const c of cleanList) {
        const text = normalizeInlineText(typeof c === 'string' ? c : (c.rawText || c.text || c.content || ''));
        const dedupKey = text.toLowerCase().slice(0, 120);
        if (seen.has(dedupKey)) continue;
        seen.add(dedupKey);

        const resolvedTs = extractResolvedSecondsForComment(c, text, videoDuration);
        const hasTs = resolvedTs.length > 0 || Boolean(
            typeof c === 'object' && (
                c.hasTimestamps ||
                (Array.isArray(c.timestamps) && c.timestamps.length > 0) ||
                /\b\d{1,2}:\d{2}(?::\d{2})?\b/.test(text)
            )
        );
        const likesBonus = Number(c?.likes) > 0 ? 30 : 0;
        const entry = {
            id: typeof c === 'object' && c.id !== undefined && c.id !== null ? String(c.id) : '',
            text,
            hasTs,
            resolvedTs,
            rankScore: Math.min(text.length, 200) + likesBonus + (resolvedTs.length > 0 ? 15 : 0)
        };
        if (hasTs) {
            tsPool.push(entry);
        } else if (text.length >= 10) {
            longPool.push(entry);
        } else {
            fillerPool.push({ ...entry, rankScore: entry.rankScore - 25 });
        }
    }

    tsPool.sort((a, b) => b.rankScore - a.rankScore);
    longPool.sort((a, b) => b.rankScore - a.rankScore);
    fillerPool.sort((a, b) => b.rankScore - a.rankScore);

    const substantiveTotal = tsPool.length + longPool.length;
    const pickedTs = tsPool.slice(0, Math.min(20, maxItems));
    const remainingCap = Math.max(0, maxItems - pickedTs.length);
    const longCap = Math.min(15, remainingCap);
    const pickedLong = longPool.slice(0, longCap);
    const selected = [...pickedTs, ...pickedLong];

    // 仅当高信噪比评论极少（<5条）时，才补入少量 6~9 字短评；样本充足时彻底丢弃无信息短水评
    if (substantiveTotal < 5 && selected.length < maxItems && fillerPool.length > 0) {
        for (const f of fillerPool) {
            if (selected.length >= maxItems) break;
            selected.push(f);
        }
    }

    return selected.slice(0, maxItems);
}

function formatCommentTsPrefix(entry, idxLabel = '') {
    const tsTags = (entry.resolvedTs || [])
        .slice(0, 4)
        .map((t) => {
            if (Number.isFinite(t.endSeconds) && t.endSeconds > t.seconds + 3) {
                return `t=${t.seconds}s..${t.endSeconds}s(${formatMmSs(t.seconds)}-${formatMmSs(t.endSeconds)}${t.isCountdown ? ',倒数已转正' : ''})`;
            }
            return `t=${t.seconds}s(${formatMmSs(t.seconds)}${t.isCountdown ? ',倒数已转正' : ''})`;
        });
    const idxPart = idxLabel ? `[${idxLabel}] ` : '';
    if (tsTags.length > 0) {
        return `${idxPart}[含时间点] [${tsTags.join(', ')}] `;
    }
    if (entry.hasTs) {
        return `${idxPart}[含时间点] `;
    }
    return idxPart;
}

/**
 * 构建评论去重采样文本及版本化缓存哈希
 * @param {Array} comments
 * @param {Object|null} [metadata]
 * @param {number} [videoDuration=0]
 * @returns {{ digest: string, metaText: string, contentHash: string, envSig: string, filteredCommentsCount: number, sampledCommentsCount: number } | null}
 */
function buildCommentsDigest(comments = [], metadata = null, videoDuration = 0) {
    const cleanComments = filterNonSpamComments(comments);
    const selected = selectBalancedComments(cleanComments, 35, videoDuration, { preFiltered: true });
    if (selected.length === 0) return null;

    const selectedLines = [];
    let totalChars = 0;
    const MAX_CHARS = 5800;
    const commentTsSet = new Set();

    for (const item of selected) {
        for (const t of item.resolvedTs || []) {
            if (Number.isFinite(t?.seconds)) commentTsSet.add(t.seconds);
        }
        const prefix = formatCommentTsPrefix(item, '');
        const line = `${prefix}${item.text.slice(0, 220)}`;
        const addedLen = line.length + (selectedLines.length > 0 ? 1 : 0);
        if (totalChars + addedLen > MAX_CHARS) {
            if (selectedLines.length === 0) {
                selectedLines.push(line.slice(0, MAX_CHARS));
            }
            break;
        }
        selectedLines.push(line);
        totalChars += addedLen;
    }

    const digest = selectedLines.join('\n');
    const metaText = formatMetadataForLlm(metadata);
    return {
        digest,
        metaText,
        commentTsList: Array.from(commentTsSet),
        filteredCommentsCount: cleanComments.length,
        sampledCommentsCount: selected.length,
        contentHash: buildVersionedTaskHash('comment_brief', `${digest}\n---\n${metaText}`),
        envSig: buildVersionedTaskHash('comment_brief_env', 'comments')
    };
}

/**
 * 静默读取已缓存的评论简报（不触发模型调用）
 * @param {{ avcode: string, comments: Array, videoDuration?: number, metadata?: Object|null }} params
 * @returns {Promise<{ hit: boolean, brief?: Object, cachedAt?: number }>}
 */
export async function getCachedCommentBrief({ avcode, comments, videoDuration = 0, metadata = null } = {}) {
    const code = normalizeInlineText(avcode).toUpperCase();
    const built = buildCommentsDigest(comments, metadata, videoDuration);
    if (!code || !built?.contentHash) return { hit: false };
    const cached = await LlmCache.getCached(code, 'comment_brief', built.contentHash, { envSig: built.envSig });
    if (cached.hit && cached.data) {
        return { hit: true, brief: cached.data, cachedAt: cached.updatedAt || 0 };
    }
    return { hit: false };
}

/**
 * 提炼跨站评论口碑简报与高能时刻时间戳
 * @param {{ avcode: string, comments: Array, commentSources?: string[], videoDuration?: number, metadata?: Object|null, forceRefresh?: boolean }} params
 * @returns {Promise<{ ok: boolean, fromCache?: boolean, cachedAt?: number, brief?: Object, refused?: boolean, error?: string }>}
 */
export async function summarizeCommentsWithLlm({ avcode, comments, commentSources = [], videoDuration = 0, metadata = null, forceRefresh = false } = {}) {
    const startedAt = Date.now();
    const built = buildCommentsDigest(comments, metadata, videoDuration);
    if (!built) {
        return { ok: false, refused: false, error: __('aiErrNoComments') };
    }

    const { digest, metaText, contentHash, envSig } = built;
    const durationNum = Math.max(0, Number(videoDuration) || 0);
    const inputContext = {
        hasMetadata: Boolean(metaText),
        metaText,
        commentsTotal: Array.isArray(comments) ? comments.length : 0,
        commentsDigestLength: digest.length,
        commentsDigestPreview: digest,
        videoDurationSec: Math.round(durationNum)
    };

    if (!forceRefresh) {
        const cached = await LlmCache.getCached(avcode, 'comment_brief', contentHash, { envSig });
        if (cached.hit && cached.data) {
            AiDebugLogger.recordAiExecution(avcode, {
                taskType: 'comment_brief',
                promptVersion: AI_PROMPT_VERSION,
                forceRefresh,
                durationMs: Date.now() - startedAt,
                outcome: 'success_cache',
                cache: { status: 'hit', source: cached.source || 'local', contentHash },
                inputContext,
                llmResponse: { parsedOutput: cached.data }
            });
            return {
                ok: true,
                fromCache: true,
                cachedAt: cached.updatedAt || 0,
                brief: cached.data
            };
        }
    }

    const safeCode = normalizeInlineText(avcode).toUpperCase();

    const aiLang = I18n.getAiLanguageSpec();
    const langProfile = getPromptLangProfile(aiLang);
    const messages = [
        {
            role: 'system',
            content: [
                '你是直接客观的 JAV 选片扫雷助手，结合作品元数据与观众真实短评，帮用户快速判断值不值得看：提炼看点、注意事项（男优/颜值落差/打码/前戏过长/避坑点）、口碑共识与评论提及的时间点。',
                `必须严格全程使用「${aiLang.promptName}」输出所有文字字段。`,
                langProfile.nativeDirective('highlights, warnings, consensus, timestamps[].note'),
                '评论中 `[含时间点] [t=XXXs(...)]` 已由本地解析器精确换算为视频整数秒（倒数时间亦已校准），输出 `timestamps` 时请直接采用该 `t` 值；严禁自行心算时间格式或编造未提及的时间点。',
                '语气与措辞规范：使用客观克制、平实的观影笔记口吻，禁止使用“铁证”“实锤”“绝对”“百分百”等过度肯定或夸张修辞；在 highlights（看点）、consensus（共识）与正面推荐 note 中，可用 **关键词** 精准加粗 1-2 处对选片最有帮助的正向亮点（如玩法优势、颜值演技或强烈推荐结论），warnings 与负面槽点不要加粗。',
                '仅返回严格合法的 JSON，不要输出额外解释或 Markdown 围栏：',
                langProfile.briefExample
            ].join('\n')
        },
        {
            role: 'user',
            content: [
                safeCode ? `Work Code: ${safeCode}` : '',
                metaText,
                durationNum > 0 ? `Duration: ${Math.round(durationNum)}s (${formatMmSs(durationNum)})` : '',
                'Viewer comments sample:',
                digest,
                langProfile.userReminder
            ].filter(Boolean).join('\n')
        }
    ];

    try {
        const res = await LlmService.chatCompletion({
            messages,
            temperature: 0.2,
            maxTokens: 1100
        });
        const parsed = LlmService.parseJsonFromLlm(res.content);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            AiDebugLogger.recordAiExecution(avcode, {
                taskType: 'comment_brief',
                model: res?.model,
                promptVersion: AI_PROMPT_VERSION,
                forceRefresh,
                durationMs: Date.now() - startedAt,
                outcome: 'error',
                error: 'INVALID_JSON_FORMAT',
                cache: { status: forceRefresh ? 'bypassed' : 'miss', contentHash },
                inputContext,
                llmResponse: { responseModel: res?.model || '', usage: res?.usage || null, rawContent: res?.content || '' }
            });
            return { ok: false, refused: false, error: __('aiErrBadBriefFormat') };
        }

        const commentTsList = Array.isArray(built.commentTsList) ? built.commentTsList : [];
        const rawTs = Array.isArray(parsed.timestamps) ? parsed.timestamps : [];
        const timestamps = rawTs
            .map((ts) => {
                const secRaw = Number(ts?.seconds ?? ts?.time);
                if (!Number.isFinite(secRaw) || secRaw < 0) return null;
                const seconds = durationNum > 0
                    ? Math.round(Math.min(durationNum, secRaw))
                    : Math.round(secRaw);
                if (commentTsList.length === 0 || !commentTsList.some((cts) => Math.abs(cts - seconds) <= 25)) {
                    return null;
                }
                const rawTsNote = sanitizeAiCopyTone(ts?.note || ts?.label || ts?.desc || '');
                const note = trimSentence(rawTsNote, pickScriptBudget(rawTsNote, 16, langProfile.limits.tsNote, aiLang.code));
                if (!note) return null;
                return { seconds, note };
            })
            .filter(Boolean)
            .sort((a, b) => a.seconds - b.seconds)
            .slice(0, 10);

        const generatedAt = Date.now();
        const brief = {
            highlights: sanitizeAiCopyTone(parsed.highlights || '') || __('aiFallbackNoHighlights'),
            warnings: sanitizeAiCopyTone(parsed.warnings || '') || __('aiFallbackNoWarnings'),
            consensus: sanitizeAiCopyTone(parsed.consensus || '') || __('aiFallbackNoConsensus'),
            timestamps,
            basis: {
                hasMetadata: Boolean(metaText),
                commentsCount: built.filteredCommentsCount,
                sampledCommentsCount: built.sampledCommentsCount,
                commentSources: Array.isArray(commentSources) ? commentSources.filter(Boolean) : [],
                hasSubtitles: false,
                cueCount: 0,
                generatedAt
            }
        };

        await LlmCache.setCached(avcode, 'comment_brief', contentHash, brief, { envSig });

        AiDebugLogger.recordAiExecution(avcode, {
            taskType: 'comment_brief',
            model: res?.model,
            promptVersion: AI_PROMPT_VERSION,
            forceRefresh,
            durationMs: Date.now() - startedAt,
            outcome: 'success_llm',
            cache: { status: forceRefresh ? 'bypassed' : 'miss', contentHash },
            inputContext,
            llmResponse: {
                responseModel: res?.model || '',
                usage: res?.usage || null,
                rawContent: res?.content || '',
                parsedOutput: brief,
                validationStats: { rawTimestampsCount: rawTs.length, validTimestampsCount: timestamps.length }
            }
        });

        return {
            ok: true,
            fromCache: false,
            cachedAt: generatedAt,
            brief
        };
    } catch (err) {
        const isRefused = Boolean(err?.refused || err?.message === 'LLM_REFUSED');
        const safeErr = isRefused ? __('aiErrRefused') : LlmService.redactSecrets(err?.message || __('aiErrBriefFailed'));
        AiDebugLogger.recordAiExecution(avcode, {
            taskType: 'comment_brief',
            promptVersion: AI_PROMPT_VERSION,
            forceRefresh,
            durationMs: Date.now() - startedAt,
            outcome: isRefused ? 'refused' : 'error',
            error: safeErr,
            cache: { status: forceRefresh ? 'bypassed' : 'miss', contentHash },
            inputContext
        });
        if (isRefused) {
            return { ok: false, refused: true, error: safeErr };
        }
        return {
            ok: false,
            refused: false,
            error: safeErr
        };
    }
}

/**
 * 基于高光起点前后时间窗字幕与元数据，从固定语义标签矩阵中自动推荐标签与短评
 * @param {{ avcode: string, startTime: number, cues: Array, title?: string, metadata?: Object|null }} params
 * @returns {Promise<{ ok: boolean, tags: string[], comment: string, refused?: boolean, error?: string }>}
 */
export async function autoTagMarkerWithLlm({ avcode, startTime, cues, title = '', metadata = null } = {}) {
    const startedAt = Date.now();
    const targetStart = Math.max(0, Number(startTime) || 0);
    const winStart = Math.max(0, targetStart - 60);
    const winEnd = targetStart + 30;

    const windowCues = (Array.isArray(cues) ? cues : []).filter((cue) => {
        const s = Number(cue?.start);
        const e = Number.isFinite(Number(cue?.end)) ? Number(cue.end) : s;
        if (!Number.isFinite(s)) return false;
        return e >= winStart && s <= winEnd;
    });

    const windowText = compressCuesForLlm(windowCues, { maxChars: 2400 });
    const safeCode = normalizeInlineText(avcode).toUpperCase();
    const safeTitle = normalizeInlineText(title).slice(0, 100);
    const metaText = formatMetadataForLlm(metadata);
    const inputContext = {
        hasMetadata: Boolean(metaText),
        metaText,
        startTime: targetStart,
        winStart,
        winEnd,
        windowCueCount: windowCues.length,
        windowText: windowText || ''
    };

    const aiLang = I18n.getAiLanguageSpec();
    const langProfile = getPromptLangProfile(aiLang);
    const messages = [
        {
            role: 'system',
            content: [
                `你是影片片段标签标注助手。请根据作品元数据及给定时间点前后的字幕语境，从下方允许标签列表中选择最贴切的 1 到 2 个标签，并附带一句简短点评。`,
                langProfile.nativeDirective('comment'),
                `允许标签列表（tags 必须原样选用，禁止自造标签）：${ALL_SEMANTIC_TAGS.join(' ')}`,
                langProfile.autoTagFieldRule,
                `仅返回严格合法的 JSON：${langProfile.autoTagExample}`
            ].join('\n')
        },
        {
            role: 'user',
            content: [
                safeCode ? `Work Code: ${safeCode}` : '',
                metaText || (safeTitle ? `Title: ${safeTitle}` : ''),
                `Target Timestamp: ${formatMmSs(targetStart)} (${Math.round(targetStart)}s)`,
                `Subtitle Context [${formatMmSs(winStart)} - ${formatMmSs(winEnd)}]:`,
                windowText || '(No dialogue in this window)',
                langProfile.userReminder
            ].filter(Boolean).join('\n')
        }
    ];

    try {
        const res = await LlmService.chatCompletion({
            messages,
            temperature: 0.2,
            maxTokens: 600
        });
        const parsed = LlmService.parseJsonFromLlm(res.content);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            AiDebugLogger.recordAiExecution(avcode, {
                taskType: 'auto_tag',
                model: res?.model,
                promptVersion: AI_PROMPT_VERSION,
                durationMs: Date.now() - startedAt,
                outcome: 'error',
                error: 'INVALID_JSON_FORMAT',
                inputContext,
                llmResponse: { responseModel: res?.model || '', usage: res?.usage || null, rawContent: res?.content || '' }
            });
            return { ok: false, refused: false, error: __('aiErrBadTagFormat'), tags: [], comment: '' };
        }

        const rawTags = Array.isArray(parsed.tags) ? parsed.tags : [];
        const validTags = [];
        for (const rawTag of rawTags) {
            const clean = normalizeInlineText(rawTag);
            if (!clean) continue;
            const normalizedTag = clean.startsWith('#') ? clean : `#${clean}`;
            if (ALLOWED_TAG_SET.has(normalizedTag) && !validTags.includes(normalizedTag)) {
                validTags.push(normalizedTag);
                if (validTags.length >= 2) break;
            }
        }

        const rawComment = normalizeInlineText(parsed.comment || '');
        const comment = trimSentence(rawComment, pickScriptBudget(rawComment, 20, langProfile.limits.autoTagComment, aiLang.code));
        AiDebugLogger.recordAiExecution(avcode, {
            taskType: 'auto_tag',
            model: res?.model,
            promptVersion: AI_PROMPT_VERSION,
            durationMs: Date.now() - startedAt,
            outcome: 'success_llm',
            inputContext,
            llmResponse: {
                responseModel: res?.model || '',
                usage: res?.usage || null,
                rawContent: res?.content || '',
                parsedOutput: { tags: validTags, comment },
                validationStats: { rawTagsCount: rawTags.length, acceptedTagsCount: validTags.length }
            }
        });

        return {
            ok: true,
            tags: validTags,
            comment
        };
    } catch (err) {
        const isRefused = Boolean(err?.refused || err?.message === 'LLM_REFUSED');
        const safeErr = isRefused ? __('aiErrRefused') : LlmService.redactSecrets(err?.message || __('aiErrAutoTagFailed'));
        AiDebugLogger.recordAiExecution(avcode, {
            taskType: 'auto_tag',
            promptVersion: AI_PROMPT_VERSION,
            durationMs: Date.now() - startedAt,
            outcome: isRefused ? 'refused' : 'error',
            error: safeErr,
            inputContext
        });
        if (isRefused) {
            return { ok: false, refused: true, error: safeErr, tags: [], comment: '' };
        }
        return {
            ok: false,
            refused: false,
            error: safeErr,
            tags: [],
            comment: ''
        };
    }
}

/**
 * 将 AI 返回的语义标签与短评无损合并进现有高光备注中
 * @param {string} existingComment
 * @param {string[]} [tags]
 * @param {string} [aiComment]
 * @returns {string}
 */
export function mergeAutoTagsIntoComment(existingComment = '', tags = [], aiComment = '') {
    const base = String(existingComment || '').trim();
    const parts = base ? [base] : [];
    const existingSet = new Set(base.split(/\s+/).filter(Boolean));

    for (const tag of Array.isArray(tags) ? tags : []) {
        const cleanTag = normalizeInlineText(tag);
        if (cleanTag && !existingSet.has(cleanTag)) {
            existingSet.add(cleanTag);
            parts.push(cleanTag);
        }
    }

    const cleanComment = normalizeInlineText(aiComment);
    if (cleanComment && !base.includes(cleanComment)) {
        parts.push(cleanComment);
    }

    return parts.join(' ').trim();
}

/**
 * 从 120 槽位社区全网热度数据中提取波峰时间戳（局部极大值 + 25s 邻峰合并）
 * @param {Uint8Array|number[]} crowd120
 * @param {number} durationSec
 * @param {number} [topK]
 * @returns {Array<{ seconds: number, intensity: number }>}
 */
export function extractCrowdPeaks(crowd120, durationSec, topK = 6) {
    const len = crowd120?.length || 0;
    const dur = Number(durationSec) || 0;
    if (!len || dur <= 10) return [];

    let sum = 0;
    let maxVal = 0;
    for (let i = 0; i < len; i++) {
        const v = Number(crowd120[i]) || 0;
        sum += v;
        if (v > maxVal) maxVal = v;
    }
    if (maxVal <= 0) return [];

    const mean = sum / len;
    let varSum = 0;
    for (let i = 0; i < len; i++) {
        const d = (Number(crowd120[i]) || 0) - mean;
        varSum += d * d;
    }
    const std = Math.sqrt(varSum / len);
    const threshold = Math.max(mean + 0.35 * std, maxVal * 0.25);

    const rawPeaks = [];
    for (let i = 0; i < len; i++) {
        const cur = Number(crowd120[i]) || 0;
        if (cur < threshold) continue;
        const left = i > 0 ? (Number(crowd120[i - 1]) || 0) : 0;
        const right = i + 1 < len ? (Number(crowd120[i + 1]) || 0) : 0;
        if (cur >= left && cur >= right) {
            const seconds = Math.max(1, Math.min(Math.floor(dur - 1), Math.round(((i + 0.5) / len) * dur)));
            rawPeaks.push({ seconds, intensity: Number((cur / maxVal).toFixed(2)) });
        }
    }

    rawPeaks.sort((a, b) => b.intensity - a.intensity);
    const merged = [];
    for (const peak of rawPeaks) {
        if (merged.some((m) => Math.abs(m.seconds - peak.seconds) < 25)) continue;
        merged.push(peak);
        if (merged.length >= topK) break;
    }
    return merged.sort((a, b) => a.seconds - b.seconds);
}

const COUNTDOWN_TEXT_RE = /倒数|倒計時|倒计时|还剩|還剩|还有\s*\d+|countdown|remaining/i;

/**
 * 启发式识别“剩余时间倒数型”评论 ID（单条多点严格递减或含显式倒数语义）
 * @param {Array} comments
 * @param {number} [videoDuration]
 * @returns {Set<string>}
 */
export function detectCountdownComments(comments = [], videoDuration = 0) {
    const hits = new Set();
    const dur = Number(videoDuration) || 0;
    for (const c of Array.isArray(comments) ? comments : []) {
        if (!c || c.countdownApplied || !Array.isArray(c.timestamps) || c.timestamps.length === 0) continue;
        const raw = String(c.rawText || c.text || '');
        const hasKeyword = COUNTDOWN_TEXT_RE.test(raw);
        const points = c.timestamps
            .map((t) => Number(Array.isArray(t.rawSeconds ?? t.seconds) ? (t.rawSeconds ?? t.seconds)[0] : (t.rawSeconds ?? t.seconds)))
            .filter((n) => Number.isFinite(n) && n >= 0 && (!dur || n <= dur));

        let isStrictDescending = false;
        if (points.length >= 2) {
            isStrictDescending = points.every((val, idx) => idx === 0 || (points[idx - 1] - val) >= 15);
        }
        if (hasKeyword || isStrictDescending) {
            if (c.id !== undefined && c.id !== null) hits.add(String(c.id));
        }
    }
    return hits;
}

function buildFusionInputs({ cues = [], comments = [], crowdPeaks = [], videoDuration = 0, vibeTags = [], metadata = null }) {
    const indexedSub = Array.isArray(cues) && cues.length > 0
        ? selectCompressedEntries(cues, { maxChars: 7500, indexed: true, linePrefix: 'L' })
        : { text: '', lineSeconds: new Map() };
    const openingSummary = indexedSub.text ? buildOpeningSignalSummary(cues) : '';
    const compressedSub = openingSummary && indexedSub.text
        ? `${openingSummary}\n${indexedSub.text}`
        : indexedSub.text;

    const cleanComments = filterNonSpamComments(comments);
    const topComments = selectBalancedComments(cleanComments, 35, videoDuration, { preFiltered: true });
    const commentLines = topComments.map((item, idx) => `${formatCommentTsPrefix(item, `C${idx}`)}${item.text.slice(0, 180)}`);

    const vibeKey = (Array.isArray(vibeTags) ? vibeTags : []).join(',');
    const metaText = formatMetadataForLlm(metadata);
    const contentHash = buildVersionedTaskHash(
        'highlight_graph',
        `${compressedSub}\n---\n${commentLines.join('\n')}\n---\n${vibeKey}\n---\n${metaText}`
    );
    const envSig = buildVersionedTaskHash('highlight_env', `${vibeKey}|${compressedSub ? 'sub' : 'nosub'}`);

    return {
        compressedSub,
        lineSeconds: indexedSub.lineSeconds,
        filteredCommentsCount: cleanComments.length,
        topComments,
        commentLines,
        crowdSig: '',
        vibeKey,
        metaText,
        contentHash,
        envSig
    };
}

/**
 * 静默读取缓存的 AI 选片导览图谱（0 请求消耗）
 * @param {Object} params
 * @returns {Promise<{ hit: boolean, graph?: Object, cachedAt?: number }>}
 */
export async function getCachedHighlightGraph({ avcode, cues = [], subtitleQuality = null, subtitleAiQuality = null, comments = [], crowdPeaks = [], videoDuration = 0, vibeTags = [], metadata = null } = {}) {
    const code = normalizeInlineText(avcode).toUpperCase();
    const ctxValue = assessAiContextValue({ cues, subtitleQuality, subtitleAiQuality, comments, crowdPeaks, videoDuration });
    if (!code || !ctxValue.worthHighlightGraph) {
        return { hit: false };
    }
    const effectiveCues = ctxValue.isSubTrustworthy ? cues : [];
    const { topComments, compressedSub, contentHash, envSig } = buildFusionInputs({ cues: effectiveCues, comments, videoDuration, vibeTags, metadata });
    if (!compressedSub && topComments.length === 0) {
        return { hit: false };
    }
    const cached = await LlmCache.getCached(code, 'highlight_graph', contentHash, { envSig });
    if (cached.hit && cached.data) {
        return { hit: true, graph: cached.data, cachedAt: cached.updatedAt || 0 };
    }
    return { hit: false };
}

/**
 * 选片导览引擎 (v4.2)：
 * 聚焦高信噪比评论筛选 + AI 质检质量字幕上下文 + 开场直达互动起点 + 克制参考时间点
 * @param {Object} params
 * @returns {Promise<{ ok: boolean, skipped?: boolean, fromCache?: boolean, cachedAt?: number, graph?: Object, refused?: boolean, error?: string }>}
 */
export async function buildHighlightGraphWithLlm({
    avcode,
    cues = [],
    subtitleQuality = null,
    subtitleAiQuality = null,
    altCues = null,
    altTitle = '',
    comments = [],
    commentSources = [],
    crowdPeaks = [],
    videoDuration = 0,
    vibeTags = null,
    metadata = null,
    forceRefresh = false
} = {}) {
    const startedAt = Date.now();
    const safeCode = normalizeInlineText(avcode).toUpperCase();
    const dur = Math.max(0, Number(videoDuration) || 0);
    const ctxValue = assessAiContextValue({ cues, subtitleQuality, subtitleAiQuality, comments, crowdPeaks, videoDuration: dur });

    if (!ctxValue.worthHighlightGraph) {
        const skipReason = ctxValue.cueCount > 0 && !ctxValue.isSubTrustworthy
            ? _f('aiErrBadSubLowSignal', { sqi: ctxValue.subSqi })
            : __('aiErrLowSignal');
        AiDebugLogger.recordAiExecution(safeCode, {
            taskType: 'highlight_graph',
            promptVersion: AI_PROMPT_VERSION,
            forceRefresh,
            durationMs: Date.now() - startedAt,
            outcome: 'skipped_low_signal',
            error: 'LOW_SIGNAL_NO_ANCHOR',
            inputContext: {
                cueCount: ctxValue.cueCount,
                subSqi: ctxValue.subSqi,
                subReasons: ctxValue.subReasons,
                commentsTotal: ctxValue.commentsCount,
                tsCommentCount: ctxValue.tsCommentCount,
                crowdPeaksCount: 0
            }
        });
        return { ok: false, skipped: true, refused: false, error: skipReason };
    }

    const effectiveCues = ctxValue.isSubTrustworthy ? cues : [];
    const effectiveAltCues = ctxValue.isSubTrustworthy ? altCues : null;
    const effectiveVibes = Array.isArray(vibeTags)
        ? vibeTags
        : (Array.isArray(LlmService.getConfig().vibeTags) ? LlmService.getConfig().vibeTags : []);
    const built = buildFusionInputs({ cues: effectiveCues, comments, videoDuration: dur, vibeTags: effectiveVibes, metadata });
    const altCompressed = Array.isArray(effectiveAltCues) && effectiveAltCues.length > 0
        ? selectCompressedEntries(effectiveAltCues, { maxChars: 2000, indexed: true, linePrefix: 'A' }).text
        : '';
    if (!built.compressedSub && built.topComments.length === 0) {
        return { ok: false, skipped: true, refused: false, error: __('aiErrNoFusionData') };
    }
    const inputContext = {
        hasMetadata: Boolean(built.metaText),
        metaText: built.metaText,
        cueCount: Array.isArray(effectiveCues) ? effectiveCues.length : 0,
        compressedSubLength: built.compressedSub.length,
        compressedSubPreview: built.compressedSub,
        commentsTotal: Array.isArray(comments) ? comments.length : 0,
        sampledCommentsCount: built.topComments.length,
        commentsDigestLength: built.commentLines.join('\n').length,
        commentsDigestPreview: built.commentLines.join('\n'),
        crowdPeaksCount: 0,
        crowdPeaks: [],
        vibeTags: effectiveVibes,
        videoDurationSec: Math.round(dur)
    };

    if (!forceRefresh && safeCode) {
        const cached = await LlmCache.getCached(safeCode, 'highlight_graph', built.contentHash, { envSig: built.envSig });
        if (cached.hit && cached.data) {
            AiDebugLogger.recordAiExecution(safeCode, {
                taskType: 'highlight_graph',
                promptVersion: AI_PROMPT_VERSION,
                forceRefresh,
                durationMs: Date.now() - startedAt,
                outcome: 'success_cache',
                cache: { status: 'hit', source: cached.source || 'local', contentHash: built.contentHash },
                inputContext,
                llmResponse: { parsedOutput: cached.data }
            });
            return { ok: true, fromCache: true, cachedAt: cached.updatedAt || 0, graph: cached.data };
        }
    }

    const vibePromptText = effectiveVibes.length > 0
        ? `用户偏好参考（请优先识别命中的对应场景节点，未命中勿硬凑）: 【${effectiveVibes.join('、')}】`
        : '用户未设特定偏好：优先取评论提及时间点与字幕明确出现的亲密/玩法节点（如深喉口交、NTR 冲突、羞辱调教、潮吹内射）';

    const hasSub = Boolean(built.compressedSub);
    const commentTsSet = new Set();
    const commentIntervals = [];
    for (const c of built.topComments) {
        for (const t of c.resolvedTs || []) {
            if (Number.isFinite(t?.seconds)) commentTsSet.add(t.seconds);
            if (Number.isFinite(t?.seconds) && Number.isFinite(t?.endSeconds) && t.endSeconds > t.seconds + 3) {
                commentIntervals.push({ start: t.seconds, end: t.endSeconds });
            }
        }
    }
    const commentTsList = Array.from(commentTsSet);

    const groundingRule = !hasSub
        ? '无字幕：highlights 禁填 sub/subLine 或按简介编造，仅取评论 `[t=...s]` 提及的时间点（无则 []）；skipZones 必须填 []（不知开场对白严禁臆测）；commentTags.inferredSeconds 填 null。'
        : '时间点必须直接复用字幕 `[L行|t=秒s]` 或评论 `t=...s`，严禁心算或篡改时间；仅当评论存在 `t=A..Bs` 明确范围或字幕确有明确的结束行号 `endSubLine` 时才填写 `endSeconds`，无法确定具体时长时 `endSeconds` 必须填 `null`。';

    const userWantsPlot = effectiveVibes.some((v) => /剧情|对白|情绪/.test(v));
    const actionVsPlainRubric = userWantsPlot
        ? '片头跳过与选片定位（用户勾选剧情偏好）：仅当片头确有>=30秒毫无关联的开场序言才可入 skipZones（严禁标中段与片尾）；有戏剧冲突或玩法特征的对白段保留在 highlights。'
        : [
            '分类边界（宁缺毋滥，严禁靠片头预告或孤立言语挑逗提前截断）：',
            'A. skipZones（最多 1 条，仅限片头纯剧情/非亲密铺垫区间，绝不标中段或片尾）：',
            '   - 仅识别从片头 0s 起、持续进入实质亲密互动（抓胸/摸臀/脱衣/爱抚/口交等）之前的日常对话与职场/校园铺垫，`endSeconds` 应直达持续亲密互动现场起点（无需留缓冲，想回看铺垫的用户会自行点快退）；',
            '   - 严防误截断：0~3 分钟内的片头预告、采访口播、或单句言语威胁/调情（随后仍持续普通对话）绝不能作为正片起点，必须延续至持续亲密接触密集发生处再截止；若有观众评论指出正片起点则优先对齐；若 45 秒内已进入持续亲密行为则直接填 []；',
            '   - 严禁标注任何中段(seconds>60)或片尾区间进 skipZones！',
            'B. highlights（0-6 条，仅收录两类明确参考跳转点）：',
            '   ① 评论明确提及/推荐的时间点；',
            '   ② 字幕对白能明显看出玩法倾向或命中用户偏好的场景节点（如口交/深喉、NTR 冲突、羞辱调教、舔肛、潮吹/内射等；命中有几个给几个，无法确定时不强凑）；',
            '   ③ 若片尾存在丈夫回家/撞破等 NTR 终幕冲突，保留至少 1 个结尾节点。'
        ].join('\n');

    const aiLang = I18n.getAiLanguageSpec();
    const langProfile = getPromptLangProfile(aiLang);
    const schemaJsonExample = hasSub ? langProfile.graphExampleSub : langProfile.graphExampleNoSub;

    const messages = [
        {
            role: 'system',
            content: [
                '<role>你是客观务实的 AV 选片导览助手：结合观众评论与字幕信息，梳理看点与避坑提示、定位片头纯剧情跳过位置，并提取可参考的跳转时间点，宁缺毋滥。</role>',
                `<language>必须严格全程使用「${aiLang.promptName}」输出所有自然语言字段。\n${langProfile.nativeDirective('skipZones[].reason, highlights[].tag, highlights[].reason, commentTags[].note, brief.highlights, brief.warnings, brief.consensus')}</language>`,
                '<rubric>',
                effectiveVibes.length > 0
                    ? `偏好匹配：优先关注【${effectiveVibes.join('、')}】；仅 score>=75 且有明确依据时收录。`
                    : '筛选标尺：按评论提及与字幕场景信号(score 0-100)筛选，仅 score>=75 且有合理依据时收录。',
                actionVsPlainRubric,
                '</rubric>',
                '<grounding>',
                groundingRule,
                '反幻觉硬约束：1) 结合片名/标签定基调（纯口交禁脑补内射，仅含舔屁眼/舐肛禁脑补肛交/双穴，无肛交标签禁写肛交）；2) 挑逗/威胁/否定句禁当正在发生；3) 严禁把评论后半段的体位名称强套到前半段普通字幕上；4) 严格区分男女生理结构与施受角色（舔阴/舔小穴/阴蒂/湿润阴户是男方舔女方私处，绝禁写成“女方舔男方阴部/阴户”；口交/深喉/龟头/肉棒则是舔弄男方）；5) highlights 仅输出 0-6 条高相关节点，严禁拿开场闲聊凑数；6) endSeconds 默认填 null（只保留开始时间），绝禁止默认补 +60s/+120s 伪区间。',
                '</grounding>',
                '<output_contract>',
                '请严格按【先判断片头 skipZones → 再定位参考 highlights → 再标注 commentTags → 最后基于前三项客观总结 brief】的因果顺序输出合法 JSON（禁止 Markdown 围栏，禁止半截截断句子）：',
                `1. highlights: 0-6条(${langProfile.graphLengthRule}；endSeconds 默认 null，仅当评论显式给出起止时间范围或字幕有明确结束行号 endSubLine 时填写；绝禁把片头纯剧情铺垫放进 highlights);`,
                '2. skipZones: 0-1条且仅限片头(seconds<=60，kind="dialogue"，描述开场铺垫且不与highlights重叠；需直达持续亲密互动现场起点，无明显铺垫或无字幕时填 []);',
                '3. commentTags: 最多8条(泛评 inferredSeconds 填 null);',
                '4. brief: 简明观影参考，必须与上面 highlights/skipZones 一致；禁用原始秒数；warnings 只能写真实注意事项（男优/颜值/打码/开头铺垫时长等），严禁提及未在 skipZones 中出现的中段或片尾过场；',
                '5. 语气与措辞规范：使用克制、客观、平实的笔记口吻描述参考线索，禁止使用“字幕铁证”“实锤”“绝对”“百分百”等过度肯定或夸张字眼；在 brief.highlights、brief.consensus 及正向节点 reason 中，可用 **关键词** 精准加粗 1-2 处对 JAV 观影最实用加分的正向亮点（如高能体位、颜值演技优势、强推结论），brief.warnings 负面吐槽与 skipZones.reason 不要加粗。',
                schemaJsonExample,
                langProfile.userReminder,
                '</output_contract>'
            ].join('\n')
        },
        {
            role: 'user',
            content: [
                safeCode ? `<work code="${safeCode}">` : '<work>',
                built.metaText,
                dur > 0 ? `Duration: ${Math.round(dur)}s (${formatMmSs(dur)})` : '',
                vibePromptText,
                '</work>',
                built.compressedSub ? `<subtitles>\n${built.compressedSub}\n</subtitles>` : '<subtitles>(none)</subtitles>',
                altCompressed ? `<alt_subtitles label="副字幕交叉参考" title="${normalizeInlineText(altTitle).slice(0, 40) || 'alt'}">\n${altCompressed}\n</alt_subtitles>` : '',
                built.commentLines.length > 0 ? `<comments>\n${built.commentLines.join('\n')}\n</comments>` : '<comments>(none)</comments>',
                langProfile.userReminder
            ].filter(Boolean).join('\n\n')
        }
    ];

    try {
        const res = await LlmService.chatCompletion({
            messages,
            temperature: 0.15,
            maxTokens: 3200
        });
        const parsed = LlmService.parseJsonFromLlm(res.content);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            AiDebugLogger.recordAiExecution(safeCode, {
                taskType: 'highlight_graph',
                model: res?.model,
                promptVersion: AI_PROMPT_VERSION,
                forceRefresh,
                durationMs: Date.now() - startedAt,
                outcome: 'error',
                error: 'INVALID_JSON_FORMAT',
                cache: { status: forceRefresh ? 'bypassed' : 'miss', contentHash: built.contentHash },
                inputContext,
                llmResponse: { responseModel: res?.model || '', usage: res?.usage || null, rawContent: res?.content || '' }
            });
            return { ok: false, refused: false, error: __('aiErrBadGraphFormat') };
        }

        const clampSec = (val) => {
            if (val === null || val === undefined || val === '') return null;
            const n = Math.round(Number(val));
            if (!Number.isFinite(n) || n < 0) return null;
            return dur > 0 ? Math.min(Math.floor(dur), n) : n;
        };

        const rawHighlights = [];
        for (const item of Array.isArray(parsed.highlights) ? parsed.highlights : []) {
            const conf = String(item?.confidence || '').trim().toLowerCase();
            if (conf === 'low') continue;
            const rawSources = Array.isArray(item?.sources)
                ? Array.from(new Set(item.sources.map((s) => {
                    const norm = String(s || '').trim().toLowerCase();
                    if (norm === 'wave' || norm === 'peak' || norm === 'heatmap' || norm === 'crowd') return 'crowd';
                    if (norm === 'comment' || norm === 'comments') return 'comment';
                    if (norm === 'sub' || norm === 'subtitle' || norm === 'subs') return 'sub';
                    return '';
                }).filter(Boolean)))
                : [];
            // 停用低样本热度来源；无字幕时禁止伪造 'sub' 来源高光
            const sources = rawSources.filter((s) => (hasSub || s !== 'sub') && s !== 'crowd');
            if (!hasSub && rawSources.includes('sub') && sources.length === 0) {
                continue;
            }
            const parsedSubLine = parseFlexibleIndex(item?.subLine);
            const subLineNum = parsedSubLine !== null ? parsedSubLine : NaN;
            const rawItemSec = clampSec(item?.seconds);
            // 仅当来源明确包含 sub 且 subLine 为有效整数行号时才用字幕行时间反查（严防 Number(null)===0 覆写所有评论高光）
            let fromSubLine = (hasSub && sources.includes('sub') && Number.isInteger(subLineNum) && built.lineSeconds?.has(subLineNum))
                ? built.lineSeconds.get(subLineNum)
                : null;
            if (fromSubLine !== null && subLineNum === 0 && rawItemSec !== null && Math.abs(rawItemSec - fromSubLine) > 180) {
                fromSubLine = null;
            }
            if (fromSubLine !== null && rawItemSec !== null && Math.abs(rawItemSec - fromSubLine) > 60 && sources.includes('comment')) {
                const anchored = commentTsList.some((cts) => Math.abs(cts - rawItemSec) <= 15);
                if (anchored) fromSubLine = null;
            }
            const sec = fromSubLine !== null ? clampSec(fromSubLine) : rawItemSec;
            if (sec === null) continue;
            // 无字幕时，高光必须有真实评论时间戳支撑（<= 120s 容差）；有字幕仅 sub 来源时，时间不得早于首条字幕前 10s
            if (!hasSub) {
                const backedByComment = commentTsList.some((cts) => Math.abs(cts - sec) <= 120);
                if (!backedByComment) continue;
            } else if (!sources.includes('comment') && effectiveCues.length > 0) {
                const firstCueStart = Number(effectiveCues[0]?.start);
                if (Number.isFinite(firstCueStart) && sec < firstCueStart - 10) continue;
            }
            const tagAndReason = `${item?.tag || ''}${item?.reason || ''}`;
            const isActionOrNtrClimax = /(?:口交|深喉|口爆|颜射|内射|潮吹|插入|高潮|NTR|ntr|当面|撞破|无视丈夫|偷情)/.test(tagAndReason);
            if (/未开干|纯对话|纯文戏|纯铺垫/.test(tagAndReason) || (!isActionOrNtrClimax && /前戏铺垫|职场对话|日常寒暄/.test(tagAndReason))) {
                continue;
            }
            if (dur >= 600 && sec >= dur - 90 && !sources.includes('comment') && !isActionOrNtrClimax && /(?:结局|片尾|收尾|尾声|定格)/.test(tagAndReason)) {
                continue;
            }
            const endSecRaw = clampSec(item?.endSeconds);
            const parsedEndSubLine = parseFlexibleIndex(item?.endSubLine);
            const endSubLineNum = parsedEndSubLine !== null ? parsedEndSubLine : NaN;
            const fromEndSubLine = (hasSub && sources.includes('sub') && Number.isInteger(endSubLineNum) && built.lineSeconds?.has(endSubLineNum))
                ? clampSec(built.lineSeconds.get(endSubLineNum))
                : null;
            const matchedCommentInterval = (sources.includes('comment') && endSecRaw !== null && endSecRaw > sec + 3 && (endSecRaw - sec) <= 1800)
                ? commentIntervals.some((ci) => Math.abs(ci.start - sec) <= 15 && Math.abs(ci.end - endSecRaw) <= 20)
                : false;

            let endSeconds = null;
            if (fromEndSubLine !== null && fromEndSubLine > sec + 3 && (fromEndSubLine - sec) <= 1800) {
                endSeconds = fromEndSubLine;
            } else if (matchedCommentInterval) {
                endSeconds = endSecRaw;
            }
            const rawCleanTag = normalizeInlineText(item?.tag || '').replace(/\*\*/g, '').replace(/[/|、]+$/, '');
            const tagCap = pickScriptBudget(rawCleanTag, 6, langProfile.limits.highlightTag, aiLang.code);
            const tag = (tagCap <= 10 ? rawCleanTag.slice(0, tagCap) : trimSentence(rawCleanTag, tagCap)) || __('aiFallbackHighlightTag');
            const rawReason = String(item?.reason || '');
            let reason = sanitizeAiCopyTone(trimSentence(rawReason, pickScriptBudget(rawReason, 42, langProfile.limits.highlightReason, aiLang.code)));
            if (/(?:舔阴|舔陰|舔穴|阴户|小穴|阴蒂|陰戶|陰蒂)/.test(tag + reason) && /(?:男方|男生|男性|男子)(?:的)?(?:阴部|阴户|小穴|阴蒂|私处|下体)/.test(reason)) {
                const toMale = { '女方': '男方', '女生': '男生', '女性': '男性', '女子': '男子', '她': '他' };
                const toFemale = { '男方': '女方', '男生': '女生', '男性': '女性', '男子': '女子' };
                reason = reason
                    .replace(/(女方|女生|女性|女子|她)([^。；，]*?)(男方|男生|男性|男子)(?:的)?(阴部|阴户|小穴|阴蒂|私处|下体)/g, (_, subF, mid, subM, organ) => `${toMale[subF] || '男方'}${mid}${toFemale[subM] || '女方'}${organ}`)
                    .replace(/(男方|男生|男性|男子)(?:的)?(阴户|小穴|阴蒂|阴部|私处|下体)/g, (_, subM, organ) => `${toFemale[subM] || '女方'}${organ}`);
            }
            const score = Math.max(1, Math.min(100, Math.round(Number(item?.score) || 80)));
            if (score < 50) continue;
            rawHighlights.push({ seconds: sec, endSeconds, tag, reason, sources, score });
        }
        // 邻近 40 秒内去重合并，保留高分节点（宁缺毋滥，上限 6 条）
        rawHighlights.sort((a, b) => b.score - a.score);
        const dedupedHighlights = [];
        for (const h of rawHighlights) {
            if (dedupedHighlights.some((kept) => Math.abs(kept.seconds - h.seconds) < 40)) continue;
            dedupedHighlights.push(h);
        }
        const highlights = dedupedHighlights.slice(0, 6).sort((a, b) => a.seconds - b.seconds);

        const skipZones = [];
        const droppedActionSkipZones = [];
        // 聚焦片头纯剧情跳过定位：仅允许有高可信字幕时标注 1 条片头纯铺垫区间，且仅在出现持续亲密接触集群时截断
        const SKIP_ACTION_NOISE_RE = /(?:口交|深喉|调教|抽插|插入|做爱|性爱|性交|潮吹|颜射|内射|高潮|轮奸|串刺|吞精|口爆|羞辱|便器)/;
        for (const z of Array.isArray(parsed.skipZones) ? parsed.skipZones : []) {
            const rawStart = clampSec(z?.seconds);
            if (rawStart === null) continue;
            let endRaw = clampSec(z?.endSeconds);
            if (endRaw === null || endRaw <= rawStart) continue;
            if (!hasSub || skipZones.length >= 1 || rawStart > 60) {
                droppedActionSkipZones.push({ seconds: rawStart, endSeconds: endRaw });
                continue;
            }
            const sec = rawStart <= 30 ? 0 : rawStart;
            if (dur > 0 && endRaw >= Math.floor(dur) - 60) continue;
            const rawSkipReason = String(z?.reason || '').replace(/\*\*/g, '');
            const reason = sanitizeAiCopyTone(trimSentence(rawSkipReason, pickScriptBudget(rawSkipReason, 32, langProfile.limits.skipReason, aiLang.code)));
            if (!reason || /(?:字幕|L\d+|跳跃|推测|若无)/i.test(reason)) {
                droppedActionSkipZones.push({ seconds: sec, endSeconds: endRaw });
                continue;
            }
            // 严禁把正在口交/深喉/调教/插入/羞辱的实战段误标入 skipZones
            if (SKIP_ACTION_NOISE_RE.test(reason)) {
                droppedActionSkipZones.push({ seconds: sec, endSeconds: endRaw });
                continue;
            }
            // 原字幕持续亲密接触核查：收紧相邻集群窗口至 40s，且直接落点在持续接触起点（直达现场，无需 -10s 前摇缓冲）
            if (Array.isArray(effectiveCues) && effectiveCues.length > 0) {
                const CLUSTER_GAP_SEC = 40;
                const sustainedHits = effectiveCues.filter((c) => {
                    const cs = Number(c?.start);
                    const ce = Number(c?.end);
                    if (!Number.isFinite(cs)) return false;
                    const cueText = String(c?.text || '').trim();
                    if (cs < 30 && /^[(（【\[]/.test(cueText)) return false;
                    const cEnd = Number.isFinite(ce) && ce > cs ? ce : cs + 4;
                    if (cs > endRaw + 5 || cEnd < sec - 5) return false;
                    if (!isIntimateOrContactCue(cueText)) return false;

                    const hasFollowupInWindow = effectiveCues.some((c2) => {
                        const s2 = Number(c2?.start);
                        return Number.isFinite(s2) &&
                            s2 > cs + 1 &&
                            s2 <= cs + CLUSTER_GAP_SEC &&
                            isIntimateOrContactCue(String(c2?.text || ''));
                    });
                    const nearEndBoundary = (endRaw - cs) <= 60 && EROTIC_CUE_RE.test(cueText);
                    return hasFollowupInWindow || nearEndBoundary;
                });
                if (sustainedHits.length > 0) {
                    const firstSustainedStart = Math.min(...sustainedHits.map((c) => Number(c.start)));
                    endRaw = Math.floor(firstSustainedStart);
                }
            }
            if ((endRaw - sec) < 30) {
                droppedActionSkipZones.push({ seconds: sec, endSeconds: clampSec(z?.endSeconds) || endRaw });
                continue;
            }
            const overlapsHighlight = highlights.some((h) => {
                const hEnd = h.endSeconds || (h.seconds + 30);
                // 仅当高光起点实质落在跳过区间内部（距结尾 > 5 秒）时判定冲突；紧邻跳过终点衔接的首个高光不误删
                return h.seconds < endRaw - 5 && hEnd > sec + 5;
            });
            if (overlapsHighlight) continue;
            skipZones.push({ seconds: sec, endSeconds: endRaw, kind: 'dialogue', reason });
        }

        const normalizeSentiment = (rawSent) => {
            const s = String(rawSent || '').trim().toLowerCase();
            if (s === 'hype' || s === 'positive' || s === 'like') return 'hype';
            if (s === 'warn' || s === 'critique' || s === 'negative' || s === 'dislike' || s === 'diss') return 'warn';
            return 'neutral';
        };

        const commentInsights = {};
        for (const ct of Array.isArray(parsed.commentTags) ? parsed.commentTags : []) {
            const idx = Number(ct?.idx);
            const target = Number.isInteger(idx) ? built.topComments[idx] : null;
            if (!target?.id) continue;
            const sentiment = normalizeSentiment(ct?.sentiment);
            let inferredSeconds = clampSec(ct?.inferredSeconds);
            const hasExplicitTs = Array.isArray(target.resolvedTs) && target.resolvedTs.length > 0;
            if (hasExplicitTs) {
                if (inferredSeconds !== null) {
                    const matchesKnownTs = target.resolvedTs.some((ts) => Math.abs(ts.seconds - inferredSeconds) <= 15);
                    if (!matchesKnownTs) {
                        inferredSeconds = clampSec(target.resolvedTs[0].seconds);
                    }
                }
            } else if (!hasSub || (inferredSeconds !== null && inferredSeconds <= 5)) {
                inferredSeconds = null;
            }
            const rawNote = String(ct?.note || '');
            const note = trimSentence(rawNote, pickScriptBudget(rawNote, 18, langProfile.limits.commentNote, aiLang.code));
            commentInsights[target.id] = {
                sentiment,
                isCountdown: Boolean(target.resolvedTs?.some((ts) => ts.isCountdown)),
                inferredSeconds,
                note
            };
        }

        const rawBrief = parsed.brief && typeof parsed.brief === 'object' ? parsed.brief : {};
        let normalizedWarnings = sanitizeAiCopyTone(humanizeRawSecondsInBrief(rawBrief.warnings || ''));
        if (normalizedWarnings && droppedActionSkipZones.length > 0) {
            const mentionedSec = [];
            normalizedWarnings.replace(/(?:(\d{1,2}):)?(\d{1,2}):(\d{2})/g, (_, hh, mm, ss) => {
                const total = (hh ? Number(hh) * 3600 : 0) + Number(mm) * 60 + Number(ss);
                if (Number.isFinite(total)) mentionedSec.push(total);
                return _;
            });
            const hitsDroppedZone = mentionedSec.some((t) => droppedActionSkipZones.some((dz) => t >= dz.seconds - 30 && t <= dz.endSeconds + 30));
            if (hitsDroppedZone) {
                normalizedWarnings = skipZones.length > 0
                    ? `${skipZones.map((z) => `${formatMmSs(z.seconds)}-${formatMmSs(z.endSeconds)} ${z.reason}`).join('；')}`
                    : __('aiFallbackNoWarnings');
            }
        }
        const rawConsensus = sanitizeAiCopyTone(rawBrief.consensus || '');
        const consensus = (built.topComments.length === 0 && (!rawConsensus || /^(?:无|暂无|無|暫無|none|n\/a|nil|なし|ない|không có|chưa có)$/i.test(rawConsensus) || /纯口交无插入前情|肛交\/双穴/.test(rawConsensus)))
            ? aiLang.noCommentConsensus
            : (rawConsensus || __('aiFallbackFollowProgress'));
        const generatedAt = Date.now();
        const graph = {
            highlights,
            skipZones,
            commentInsights,
            brief: {
                highlights: sanitizeAiCopyTone(humanizeRawSecondsInBrief(rawBrief.highlights || '')) || __('aiFallbackHighlightSummary'),
                warnings: normalizedWarnings || __('aiFallbackNoWarnings'),
                consensus,
                timestamps: highlights.map((h) => ({ seconds: h.seconds, endSeconds: h.endSeconds ?? null, tag: h.tag, note: `${h.tag}${h.reason ? ' · ' + h.reason : ''}` }))
            },
            basis: {
                hasMetadata: Boolean(built.metaText),
                commentsCount: built.filteredCommentsCount,
                sampledCommentsCount: built.topComments.length,
                commentSources: Array.isArray(commentSources) ? commentSources.filter(Boolean) : [],
                hasSubtitles: hasSub,
                cueCount: Array.isArray(effectiveCues) ? effectiveCues.length : 0,
                subAiVerified: Boolean(subtitleAiQuality?.verified),
                subAiTier: subtitleAiQuality?.tier || '',
                hasVibeTags: effectiveVibes.length > 0,
                generatedAt
            }
        };

        if (safeCode) {
            await LlmCache.setCached(safeCode, 'highlight_graph', built.contentHash, graph, { envSig: built.envSig });
        }

        AiDebugLogger.recordAiExecution(safeCode, {
            taskType: 'highlight_graph',
            model: res?.model,
            promptVersion: AI_PROMPT_VERSION,
            forceRefresh,
            durationMs: Date.now() - startedAt,
            outcome: 'success_llm',
            cache: { status: forceRefresh ? 'bypassed' : 'miss', contentHash: built.contentHash },
            inputContext,
            llmResponse: {
                responseModel: res?.model || '',
                usage: res?.usage || null,
                rawContent: res?.content || '',
                parsedOutput: graph,
                validationStats: {
                    highlightsCount: highlights.length,
                    skipZonesCount: skipZones.length,
                    commentInsightsCount: Object.keys(commentInsights).length
                }
            }
        });

        return { ok: true, fromCache: false, cachedAt: generatedAt, graph };
    } catch (err) {
        const isRefused = Boolean(err?.refused || err?.message === 'LLM_REFUSED');
        const safeErr = isRefused ? __('aiErrRefused') : LlmService.redactSecrets(err?.message || __('aiErrBriefFailed'));
        AiDebugLogger.recordAiExecution(safeCode, {
            taskType: 'highlight_graph',
            promptVersion: AI_PROMPT_VERSION,
            forceRefresh,
            durationMs: Date.now() - startedAt,
            outcome: isRefused ? 'refused' : 'error',
            error: safeErr,
            cache: { status: forceRefresh ? 'bypassed' : 'miss', contentHash: built.contentHash },
            inputContext
        });
        if (isRefused) {
            return { ok: false, refused: true, error: safeErr };
        }
        return {
            ok: false,
            refused: false,
            error: safeErr
        };
    }
}

/**
 * 连续微片段采样（前/中/后 3 处锚点各连续取 3 句，最多 <=9 句有效对白），保留对话上下文以准确甄别机翻味与连贯度
 * @param {Array<{ start?: number, text?: string, primaryText?: string }>} cues
 * @param {{ maxLines?: number }} [options]
 * @returns {string[]}
 */
export function sampleSubtitleForQualityAudit(cues = [], { maxLines = 9 } = {}) {
    if (!Array.isArray(cues) || cues.length === 0 || maxLines <= 0) return [];
    const informative = cues.filter((c) => {
        const txt = normalizeInlineText(c?.primaryText || c?.text || '');
        if (!txt || WHISPER_NOISE_LINE_RE.test(txt)) return false;
        if (MOAN_FILLER_RE.test(txt) && txt.length <= 12) return false;
        if (LOW_INFO_PLEA_RE.test(txt) && txt.length <= 16) return false;
        const greetingHits = (txt.match(WHISPER_GREETING_TOKEN_RE) || []).length;
        if (greetingHits >= 2) return false;
        return true;
    });
    const pool = informative.length >= Math.min(3, cues.length) ? informative : cues;
    const formatSampleLine = (cue) => {
        const txt = normalizeInlineText(cue?.primaryText || cue?.text || '').slice(0, 60);
        return txt ? `[${formatLegacyMmSs(cue?.start || 0)}] ${txt}` : '';
    };
    if (pool.length <= maxLines) {
        return pool.map(formatSampleLine).filter(Boolean);
    }

    const anchors = [0.15, 0.50, 0.82];
    const windowSize = Math.max(1, Math.min(3, Math.floor(maxLines / anchors.length) || 1));
    const pickedIndices = [];
    const seen = new Set();

    for (const frac of anchors) {
        if (pickedIndices.length >= maxLines) break;
        const center = Math.round(frac * (pool.length - 1));
        const half = Math.floor(windowSize / 2);
        const maxStart = Math.max(0, pool.length - windowSize);
        let start = Math.max(0, Math.min(maxStart, center - half));
        for (let offset = 0; offset < windowSize && pickedIndices.length < maxLines; offset++) {
            const idx = start + offset;
            if (idx >= 0 && idx < pool.length && !seen.has(idx)) {
                seen.add(idx);
                pickedIndices.push(idx);
            }
        }
    }

    return pickedIndices
        .sort((a, b) => a - b)
        .map((idx) => formatSampleLine(pool[idx]))
        .filter(Boolean);
}

/**
 * 单次批量 AI 字幕质量甄别：一次请求盲测最多 5 条候选字幕，按指纹独立走 7 天 LlmCache 缓存
 * @param {Object} params
 * @returns {Promise<{ ok: boolean, resultsMap: Map<string, Object>, fromCacheCount?: number, error?: string }>}
 */
export async function evaluateSubtitleCandidatesWithLlm({
    avcode = '',
    candidates = [],
    metadata = null,
    forceRefresh = false
} = {}) {
    const startedAt = Date.now();
    const resultsMap = new Map();
    if (!Array.isArray(candidates) || candidates.length === 0 || !LlmService.isEnabled()) {
        return { ok: false, resultsMap };
    }

    const safeCode = normalizeInlineText(avcode).toUpperCase();
    const metaText = formatMetadataForLlm(metadata);
    const aiLang = I18n.getAiLanguageSpec();
    const langProfile = getPromptLangProfile(aiLang);
    const uncached = [];
    let fromCacheCount = 0;

    for (const entry of candidates.slice(0, 5)) {
        const cues = Array.isArray(entry?.cues) ? entry.cues : [];
        if (cues.length < 8 || entry?.quality?.grade === 'broken') continue;
        const fp = computeTrackContentFingerprint(cues);
        const sampleLines = sampleSubtitleForQualityAudit(cues, { maxLines: 9 });
        if (!sampleLines.length) continue;

        const cacheKey = `${fp}|${metaText.slice(0, 120)}`;
        const cacheHash = buildVersionedTaskHash('sub_quality', cacheKey);
        const taskType = `sub_quality:${LlmCache.hashContent(fp)}`;
        if (!forceRefresh && safeCode) {
            const cached = await LlmCache.getCached(safeCode, taskType, cacheHash);
            if (cached.hit && cached.data?.verified) {
                if (entry.id) resultsMap.set(String(entry.id), cached.data);
                resultsMap.set(fp, cached.data);
                fromCacheCount += 1;
                continue;
            }
        }
        uncached.push({ entry, fp, sampleLines, cacheHash, taskType });
    }

    if (uncached.length === 0) {
        if (fromCacheCount > 0 && safeCode) {
            AiDebugLogger.recordAiExecution(safeCode, {
                taskType: 'sub_quality',
                promptVersion: AI_PROMPT_VERSION,
                forceRefresh,
                durationMs: Date.now() - startedAt,
                outcome: 'success_cache',
                cache: { status: 'hit', source: 'local' },
                inputContext: { candidatesCount: candidates.length, cachedCount: fromCacheCount }
            });
        }
        return { ok: true, resultsMap, fromCacheCount };
    }

    // 彻底盲测：严禁注入上游 SQI 或机翻标记，防止快捷路径偏见
    const trackBlocks = uncached.map((u, idx) => {
        const it = u.entry || {};
        const lang = it.lang || it.detectedLang || 'unknown';
        return [
            `[T${idx}] 语言=${lang} | 句数=${it.cues.length}`,
            u.sampleLines.join('\n')
        ].join('\n');
    }).join('\n---\n');

    const inputContext = {
        candidatesEvaluated: uncached.length,
        cachedCount: fromCacheCount,
        metaText,
        trackBlocksPreview: trackBlocks
    };

    const messages = [
        {
            role: 'system',
            content: [
                '你是高精度字幕质量盲测鉴定助手，根据每条候选字幕前/中/后 3 组连续对话片段，横向盲测并选出译文最自然地道、语意最连贯的版本。',
                `必须严格全程使用「${aiLang.promptName}」输出 reason 与 mismatchEvidence；tier 必须保留英文枚举 high/medium/low。`,
                langProfile.nativeDirective('results[].reason, results[].mismatchEvidence'),
                '评判维度：1) 口语自然度与译文准确度（人工润色/自然口语 vs 生硬机翻/语序错乱）；2) 语义连贯度；3) high(>=80) 仅授予语言自然通顺且前后文衔接流畅的轨道。',
                '关于 isMismatch 的严格约定：仅当采样中出现明确的跨题材/错片铁证（例如明显无关剧名、新闻播报、风马牛不相及的人名地名）时才填 true 且必须在 mismatchEvidence 写出原文依据；通用日常/情色对话或片面信息不足时一律填 false。',
                '严格返回合法 JSON，不要 Markdown 围栏：',
                langProfile.subExample
            ].join('\n')
        },
        {
            role: 'user',
            content: [
                safeCode ? `Work Code: ${safeCode}` : '',
                metaText,
                'Subtitle candidate samples:',
                trackBlocks,
                langProfile.userReminder
            ].filter(Boolean).join('\n\n')
        }
    ];

    try {
        const res = await LlmService.chatCompletion({
            messages,
            temperature: 0.1,
            maxTokens: 1500
        });
        const parsed = LlmService.parseJsonFromLlm(res.content);
        const list = Array.isArray(parsed?.results) ? parsed.results : (Array.isArray(parsed) ? parsed : null);
        if (!Array.isArray(list)) {
            if (safeCode) {
                AiDebugLogger.recordAiExecution(safeCode, {
                    taskType: 'sub_quality',
                    model: res?.model,
                    promptVersion: AI_PROMPT_VERSION,
                    forceRefresh,
                    durationMs: Date.now() - startedAt,
                    outcome: 'error',
                    error: 'INVALID_JSON_FORMAT',
                    inputContext,
                    llmResponse: { responseModel: res?.model || '', usage: res?.usage || null, rawContent: res?.content || '' }
                });
            }
            return { ok: false, resultsMap, fromCacheCount, error: 'INVALID_JSON_FORMAT' };
        }

        const now = Date.now();
        const highLabel = __('subtitleAiHighBadge') || 'AI严选';
        const mismatchLabel = __('subtitleAiMismatchBadge') || '内容存疑';

        for (const row of list) {
            const idx = parseFlexibleIndex(row?.idx);
            const target = idx !== null ? uncached[idx] : null;
            if (!target) continue;

            const rawScore = Math.max(0, Math.min(100, Math.round(Number(row?.score) || 60)));
            const rawMismatch = String(row?.mismatchEvidence || '');
            const mismatchEvidence = trimSentence(rawMismatch, pickScriptBudget(rawMismatch, 32, langProfile.limits.subMismatch, aiLang.code));
            const isMismatch = Boolean(row?.isMismatch && mismatchEvidence.length >= 4);
            const rawTier = String(row?.tier || '').trim().toLowerCase();
            let tier = (rawTier === 'high' || rawTier === 'medium' || rawTier === 'low')
                ? rawTier
                : (rawScore >= 80 ? 'high' : (rawScore < 55 ? 'low' : 'medium'));
            if (isMismatch) tier = 'low';

            const rawSubReason = String(row?.reason || '');
            const reason = sanitizeAiCopyTone(trimSentence(rawSubReason, pickScriptBudget(rawSubReason, 24, langProfile.limits.subReason, aiLang.code))) || (
                tier === 'high' ? __('subtitleAiHighReasonDefault') : (isMismatch ? __('subtitleAiMismatchReasonDefault') : __('subtitleAiOkReasonDefault'))
            );
            const aiQuality = {
                verified: true,
                tier,
                score: isMismatch ? Math.min(rawScore, 35) : rawScore,
                isNatural: Boolean(row?.isNatural ?? (tier === 'high')),
                isMismatch,
                mismatchEvidence: isMismatch ? mismatchEvidence : '',
                label: tier === 'high' ? highLabel : (isMismatch ? mismatchLabel : (tier === 'low' ? (__('subtitleAiWeakBadge') || 'AI偏弱') : (__('subtitleAiOkBadge') || 'AI可用'))),
                reason,
                model: res?.model || LlmService.getConfig().model || '',
                evaluatedAt: now
            };

            if (target.entry?.id) resultsMap.set(String(target.entry.id), aiQuality);
            resultsMap.set(target.fp, aiQuality);
            if (safeCode) {
                await LlmCache.setCached(safeCode, target.taskType, target.cacheHash, aiQuality);
            }
        }

        if (safeCode) {
            AiDebugLogger.recordAiExecution(safeCode, {
                taskType: 'sub_quality',
                model: res?.model,
                promptVersion: AI_PROMPT_VERSION,
                forceRefresh,
                durationMs: Date.now() - startedAt,
                outcome: 'success_llm',
                inputContext,
                llmResponse: {
                    responseModel: res?.model || '',
                    usage: res?.usage || null,
                    rawContent: res?.content || '',
                    parsedOutput: Array.from(resultsMap.entries()).map(([k, v]) => ({ key: k, tier: v.tier, score: v.score, isMismatch: v.isMismatch }))
                }
            });
        }
        return { ok: true, resultsMap, fromCacheCount };
    } catch (err) {
        const isRefused = Boolean(err?.refused || err?.message === 'LLM_REFUSED');
        const safeErr = isRefused ? 'LLM_REFUSED' : LlmService.redactSecrets(err?.message || 'SUB_QUALITY_FAILED');
        if (safeCode) {
            AiDebugLogger.recordAiExecution(safeCode, {
                taskType: 'sub_quality',
                promptVersion: AI_PROMPT_VERSION,
                forceRefresh,
                durationMs: Date.now() - startedAt,
                outcome: isRefused ? 'refused' : 'error',
                error: safeErr,
                inputContext
            });
        }
        return { ok: false, resultsMap, fromCacheCount, error: safeErr };
    }
}
