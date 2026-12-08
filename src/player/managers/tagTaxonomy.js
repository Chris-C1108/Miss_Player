import { getValue, setValue } from '../../utils/storage.js';
import { I18n } from '../../constants/i18n.js';

export const MARKER_QUICK_FREQ_KEY = 'mp_marker_quick_tag_freq';
const MAX_STORED_FREQ_ENTRIES = 40;
const TIMESTAMP_TOKEN_RE = /^\d{1,2}:\d{2}(?::\d{2})?$/;
const URL_TOKEN_RE = /^https?:\/\//i;
const PURE_PUNCT_OR_NUM_RE = /^[\p{P}\p{S}\d_]+$/u;

/**
 * 面向片段时间点备注的第一性原理高频核心词（紧扣当前画面动作与高光瞬间）
 */
export const QUICK_MOMENT_TAGS_BY_LANG = {
    'zh-CN': ['#前戏', '#口交', '#深喉', '#骑乘', '#后入', '#口爆', '#内射', '#潮吹', '#高潮', '#特写'],
    'zh-TW': ['#前戲', '#口交', '#深喉', '#騎乘', '#後入', '#口爆', '#內射', '#潮吹', '#高潮', '#特寫'],
    en: ['#Foreplay', '#Oral', '#Deepthroat', '#Cowgirl', '#Doggy', '#Cumshot', '#Creampie', '#Squirt', '#Climax', '#Closeup'],
    ja: ['#前戯', '#フェラ', '#イラマ', '#騎乗位', '#バック', '#口内射精', '#中出し', '#潮吹き', '#絶頂', '#接写'],
    vi: ['#KhoiDau', '#Mut', '#SauHong', '#CuoiNgua', '#TuSau', '#BanMieng', '#BanTrong', '#PhunNuoc', '#LenDinh', '#CanCanh']
};

/**
 * 按需展开的补充场景词（默认折叠，95% 场景无需浏览）
 */
export const EXTRA_SCENE_TAGS_BY_LANG = {
    'zh-CN': ['#黑丝', '#制服', '#玩具', '#乳交', '#足交', '#多P', '#对白', '#换装'],
    'zh-TW': ['#黑絲', '#制服', '#玩具', '#乳交', '#足交', '#多P', '#對白', '#換裝'],
    en: ['#Stockings', '#Uniform', '#Toys', '#Paizuri', '#Footjob', '#Group', '#Dialogue', '#Outfit'],
    ja: ['#黒スト', '#制服', '#玩具', '#パイズリ', '#足コキ', '#複数', '#セリフ', '#着替え'],
    vi: ['#TatDen', '#DongPhuc', '#DoChoi', '#KepNguc', '#Chan', '#NhieuNguoi', '#Thoai', '#ThayDo']
};

function resolveQuickLang(lang = '') {
    const raw = String(lang || I18n.userLang || 'zh-CN').trim();
    if (QUICK_MOMENT_TAGS_BY_LANG[raw]) return raw;
    if (raw.startsWith('zh-TW') || raw.startsWith('zh-HK') || raw.startsWith('zh-MO')) return 'zh-TW';
    if (raw.startsWith('zh')) return 'zh-CN';
    if (raw.startsWith('ja')) return 'ja';
    if (raw.startsWith('vi')) return 'vi';
    return 'en';
}

export function getQuickMomentTags(lang = '') {
    return [...QUICK_MOMENT_TAGS_BY_LANG[resolveQuickLang(lang)]];
}

export function getExtraSceneTags(lang = '') {
    return [...EXTRA_SCENE_TAGS_BY_LANG[resolveQuickLang(lang)]];
}

/**
 * 从片段备注中提取适合作为一键复用快捷词的紧凑 Token
 * @param {string} comment
 * @returns {string[]}
 */
export function extractNoteTokens(comment = '') {
    const raw = String(comment || '').trim();
    if (!raw) return [];
    const seen = new Set();
    const out = [];
    for (const part of raw.split(/\s+/)) {
        const token = part.trim();
        if (!token || seen.has(token)) continue;
        if (TIMESTAMP_TOKEN_RE.test(token) || URL_TOKEN_RE.test(token)) continue;
        if (token.startsWith('#')) {
            const body = token.slice(1);
            if (body.length >= 1 && body.length <= 12 && !PURE_PUNCT_OR_NUM_RE.test(body)) {
                seen.add(token);
                out.push(token);
            }
            continue;
        }
        if (token.length >= 2 && token.length <= 8 && !PURE_PUNCT_OR_NUM_RE.test(token)) {
            seen.add(token);
            out.push(token);
        }
    }
    return out;
}

function readFrequencyMap() {
    try {
        const raw = getValue(MARKER_QUICK_FREQ_KEY, {});
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
        return raw;
    } catch (_) {
        return {};
    }
}

/**
 * 记录用户真实使用或手动写入的备注快捷词频次，用于个人高频自动置顶
 * @param {string|string[]} tokensOrComment
 */
export function recordQuickChipUsage(tokensOrComment) {
    const tokens = Array.isArray(tokensOrComment)
        ? tokensOrComment.flatMap((item) => extractNoteTokens(item))
        : extractNoteTokens(tokensOrComment);
    if (!tokens.length) return;

    const map = { ...readFrequencyMap() };
    const now = Date.now();
    for (const token of tokens.slice(0, 6)) {
        const prev = map[token];
        const prevCount = Number(prev?.count) || 0;
        map[token] = {
            count: prevCount + 1,
            lastUsedAt: now
        };
    }

    const trimmed = Object.entries(map)
        .sort((a, b) => {
            const diff = (Number(b[1]?.count) || 0) - (Number(a[1]?.count) || 0);
            if (diff !== 0) return diff;
            return (Number(b[1]?.lastUsedAt) || 0) - (Number(a[1]?.lastUsedAt) || 0);
        })
        .slice(0, MAX_STORED_FREQ_ENTRIES);

    try {
        setValue(MARKER_QUICK_FREQ_KEY, Object.fromEntries(trimmed));
    } catch (_) {}
}

/**
 * 汇总个人高频常用词（自动置顶）+ 精简核心动作词 + 可选补充场景词（三段严格去重）
 */
export function collectQuickChipCandidates({ currentTabs = [], lang = '', maxPersonal = 5 } = {}) {
    const freqMap = readFrequencyMap();
    const scores = new Map();

    const bump = (token, weight, lastUsedAt = 0) => {
        if (!token) return;
        const prev = scores.get(token) || { score: 0, lastUsedAt: 0 };
        scores.set(token, {
            score: prev.score + weight,
            lastUsedAt: Math.max(prev.lastUsedAt, Number(lastUsedAt) || 0)
        });
    };

    for (const [token, meta] of Object.entries(freqMap)) {
        const count = Number(meta?.count) || 0;
        if (count > 0) bump(token, count * 10, meta?.lastUsedAt || 0);
    }

    if (Array.isArray(currentTabs)) {
        currentTabs.forEach((tab) => {
            if (!tab || typeof tab.comment !== 'string' || !tab.comment.trim()) return;
            const ts = Number(tab.updatedAt || tab.createdAt || 0);
            extractNoteTokens(tab.comment).forEach((token) => bump(token, 12, ts));
        });
    }

    const personalTokens = Array.from(scores.entries())
        .sort((a, b) => {
            const diff = b[1].score - a[1].score;
            if (diff !== 0) return diff;
            return b[1].lastUsedAt - a[1].lastUsedAt;
        })
        .slice(0, Math.max(0, maxPersonal))
        .map(([token]) => token);

    const usedInPrimary = new Set(personalTokens);
    const coreTokens = getQuickMomentTags(lang).filter((t) => {
        if (usedInPrimary.has(t)) return false;
        usedInPrimary.add(t);
        return true;
    });
    const extraTokens = getExtraSceneTags(lang).filter((t) => !usedInPrimary.has(t));

    return {
        personalTokens,
        coreTokens,
        extraTokens
    };
}

/**
 * 兼容既有 LLM 标签白名单的多维语义词典（供 LlmTasks 与既有单测引用）
 */
export const SEMANTIC_TAG_TAXONOMY = [
    {
        category: '体位姿势',
        tags: ['#仰面深喉', '#双管齐下', '#后背突入', '#骑乘上位', '#侧卧漫插', '#站立悬空', '#面对面抱坐', '#火车便当']
    },
    {
        category: '相貌身材',
        tags: ['#极品颜值', '#傲人丰胸', '#纤细蜂腰', '#白皙美腿', '#肉感微胖', '#苗条白虎', '#童颜巨乳']
    },
    {
        category: '行为特征',
        tags: ['#极致前戏', '#深喉干呕', '#绝顶抽搐', '#潮吹失禁', '#深层内射', '#口爆吞精', '#足交漫游', '#乳交夹心']
    },
    {
        category: '服装道具',
        tags: ['#清纯制服', '#性感丝袜', '#情趣死库水', '#拘束调教', '#跳蛋玩具', '#皮衣网袜']
    },
    {
        category: '激烈程度',
        tags: ['#温柔慢调', '#狂暴疾风', '#渐进高潮', '#粗暴打桩', '#窒息深喉']
    },
    {
        category: '主观剧情',
        tags: ['#剧情神回', '#封面欺诈', '#演技逼真', '#全程高能', '#纯爱催泪', '#反差绝顶']
    }
];

export const RANDOM_CAPSULE_COLORS = [
    '200, 100%, 55%', // Sky Blue
    '145, 80%, 48%',  // Emerald Green
    '260, 85%, 62%',  // Purple-Indigo
    '15, 95%, 58%',   // Vibrant Coral
    '330, 90%, 60%',  // Rose Pink
    '170, 85%, 42%',  // Mint/Teal
    '45, 95%, 52%',   // Warm Amber
    '280, 85%, 65%',  // Lavender
    '190, 90%, 45%',  // Cyan
    '350, 85%, 60%'   // Crimson
];

export function getRandomCapsuleColor() {
    return RANDOM_CAPSULE_COLORS[Math.floor(Math.random() * RANDOM_CAPSULE_COLORS.length)];
}
