import { getBool } from '../../utils/storage.js';
import { cleanAvCode } from '../../utils/videoCode.js';

export const SHARED_CAPSULE_COLOR = '195, 95%, 56%';
export const SHARED_CAPSULES_HASH_KEY = 'mp_capsules';
const SHARED_SESSION_KEY = '__mp_shared_preview_session';

function getSessionHost() {
    if (typeof window !== 'undefined') return window;
    return globalThis;
}

function decodeBase64Utf8(raw) {
    let b64 = String(raw || '').trim();
    try {
        b64 = decodeURIComponent(b64);
    } catch (_) {}
    b64 = b64.replace(/-/g, '+').replace(/_/g, '/');
    const binary = atob(b64);
    try {
        return decodeURIComponent(escape(binary));
    } catch (_) {
        if (typeof TextDecoder !== 'undefined') {
            const bytes = new Uint8Array(binary.length);
            for (let i = 0; i < binary.length; i++) {
                bytes[i] = binary.charCodeAt(i);
            }
            return new TextDecoder('utf-8').decode(bytes);
        }
        return binary;
    }
}

/**
 * 判断设置项「链接还原 (betaDeepLinking)」是否开启（不依赖 betaMode 总开关）
 * @param {any} [playerState=null]
 * @returns {boolean}
 */
export function hasDeepLinkEnabled(playerState = null) {
    if (playerState?.settings && Object.prototype.hasOwnProperty.call(playerState.settings, 'betaDeepLinking')) {
        return playerState.settings.betaDeepLinking !== false;
    }
    return getBool('betaDeepLinking', true) !== false;
}

/**
 * 解析 URL hash 中的 `#mp_capsules=...` 载荷并归一化为只读试看会话数据
 * @param {string} rawHash
 * @returns {Object | null}
 */
export function parseSharedCapsulesFromHash(rawHash) {
    const str = typeof rawHash === 'string' ? rawHash : '';
    const match = str.match(/(?:^|[#&])mp_capsules=([^&]+)/);
    if (!match || !match[1]) return null;

    try {
        const jsonStr = decodeBase64Utf8(match[1]);
        const data = JSON.parse(jsonStr);
        if (!data || !Array.isArray(data.t)) return null;

        const capsules = [];
        data.t.forEach((item, idx) => {
            const startTime = Number(item?.a);
            if (!Number.isFinite(startTime) || startTime < 0) return;

            let endTime = (item?.b !== null && item?.b !== undefined && item?.b !== '')
                ? Number(item.b)
                : null;
            if (endTime !== null && (!Number.isFinite(endTime) || endTime <= startTime)) {
                endTime = null;
            }

            const type = (endTime !== null && endTime > startTime) ? 'interval' : 'highlight';
            const comment = typeof item?.m === 'string' ? item.m.trim() : '';

            capsules.push({
                id: `shared_${idx}_${Math.round(startTime * 100)}`,
                type,
                startTime,
                ...(type === 'interval' ? { endTime } : {}),
                comment,
                color: SHARED_CAPSULE_COLOR,
                isSharedPreview: true
            });
        });

        if (capsules.length === 0) return null;

        capsules.sort((a, b) => a.startTime - b.startTime);

        const rawSpeed = Number(data.s);
        const speed = (Number.isFinite(rawSpeed) && rawSpeed >= 0.5 && rawSpeed <= 4.0)
            ? Math.round(rawSpeed * 100) / 100
            : null;
        const videoCode = data.c ? (cleanAvCode(String(data.c)) || '') : '';

        return {
            videoCode,
            speed,
            capsules,
            rawHash: match[1],
            capturedAt: Date.now(),
            dismissed: false,
            appliedInitialSeek: false,
            userOverrodeSpeed: false,
            toasted: false
        };
    } catch (_) {
        return null;
    }
}

/**
 * 获取当前标签页内存中仍有效的分享试看会话
 * @returns {Object | null}
 */
export function getActiveSharedCapsulesSession() {
    const host = getSessionHost();
    const session = host?.[SHARED_SESSION_KEY];
    if (!session || session.dismissed || !Array.isArray(session.capsules) || session.capsules.length === 0) {
        return null;
    }
    return session;
}

/**
 * 尽早捕获并锁存 URL hash 中的分享片段（不立即清除 hash，以免阻塞站内/无码重定向透传）
 * @param {{ hash?: string } | null} [loc]
 * @returns {Object | null}
 */
export function capturePendingSharedCapsules(loc = (typeof window !== 'undefined' ? window.location : null)) {
    const host = getSessionHost();
    const parsed = parseSharedCapsulesFromHash(loc?.hash || '');
    if (parsed) {
        const existing = host?.[SHARED_SESSION_KEY];
        if (
            existing &&
            !existing.dismissed &&
            existing.rawHash === parsed.rawHash &&
            Array.isArray(existing.capsules) &&
            existing.capsules.length > 0
        ) {
            return existing;
        }
        host[SHARED_SESSION_KEY] = parsed;
        return parsed;
    }
    return getActiveSharedCapsulesSession();
}

/**
 * 清空当前标签页内存中的分享试看会话（零存储写入、零同步墓碑）
 */
export function dismissSharedCapsulesSession() {
    const host = getSessionHost();
    if (host) {
        host[SHARED_SESSION_KEY] = null;
    }
}

/**
 * 仅移除 URL hash 中的 `mp_capsules=...` 参数，保留其余 hash 片段
 * @param {Window | null} [win]
 * @returns {boolean}
 */
export function clearSharedCapsulesHashFromUrl(win = (typeof window !== 'undefined' ? window : null)) {
    if (!win || !win.location) return false;
    const hash = win.location.hash || '';
    if (!hash.includes(`${SHARED_CAPSULES_HASH_KEY}=`)) return false;

    const hashBody = hash.startsWith('#') ? hash.slice(1) : hash;
    const remainingParts = hashBody
        .split('&')
        .filter((part) => part && !part.startsWith(`${SHARED_CAPSULES_HASH_KEY}=`));
    const nextHash = remainingParts.length > 0 ? `#${remainingParts.join('&')}` : '';

    if (win.history && typeof win.history.replaceState === 'function') {
        try {
            let nextUrl = '';
            if (win.location.href) {
                const url = new URL(win.location.href);
                url.hash = nextHash;
                nextUrl = url.pathname + url.search + url.hash;
            } else {
                nextUrl = `${win.location.pathname || ''}${win.location.search || ''}${nextHash}`;
            }
            win.history.replaceState(null, '', nextUrl);
            return true;
        } catch (_) {
            try {
                const fallbackUrl = `${win.location.pathname || ''}${win.location.search || ''}${nextHash}`;
                win.history.replaceState(null, '', fallbackUrl);
                return true;
            } catch (_) {}
        }
    }
    return false;
}

/**
 * 判断分享片段是否已存在于用户个人列表（±toleranceSec 秒容差，忽略 AI 建议与试看项）
 * @param {Object} sharedTab
 * @param {Array<Object>} [personalTabs=[]]
 * @param {number} [toleranceSec=5]
 * @returns {boolean}
 */
export function isSharedCapsuleDuplicate(sharedTab, personalTabs = [], toleranceSec = 5) {
    if (!sharedTab || !Array.isArray(personalTabs)) return false;
    const sharedType = sharedTab.type || 'highlight';
    return personalTabs.some((t) => {
        if (!t || t.isAiSuggestion || t.isSharedPreview) return false;
        const tabType = t.type || 'highlight';
        if (tabType !== sharedType) return false;
        if (Math.abs(Number(t.startTime) - Number(sharedTab.startTime)) > toleranceSec) {
            return false;
        }
        if (sharedType === 'interval') {
            return Math.abs(Number(t.endTime || 0) - Number(sharedTab.endTime || 0)) <= toleranceSec;
        }
        return true;
    });
}

/**
 * 判断分享链接番号与当前影片番号是否冲突（仅双方均存在非空合法番号且不同才判定冲突）
 * @param {string} sharedCode
 * @param {string} currentCode
 * @returns {boolean}
 */
export function isVideoCodeMismatch(sharedCode, currentCode) {
    const s = sharedCode ? (cleanAvCode(String(sharedCode)) || '') : '';
    const c = currentCode ? (cleanAvCode(String(currentCode)) || '') : '';
    return Boolean(s && c && s !== c);
}
