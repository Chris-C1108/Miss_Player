import { cleanAvCode, getVideoCodeFromUrl } from '../../utils/videoCode.js';

export const SHARED_CAPSULE_COLOR = '195, 95%, 56%';
export const SHARED_CAPSULES_HASH_KEY = 'mp_capsules';
const SHARED_SESSION_KEY = '__mp_shared_preview_session';
const SHARED_HANDOFF_STORAGE_KEY = '__mp_shared_preview_handoff_v1';
const SHARED_HANDOFF_TTL_MS = 60 * 1000;
const CONSUMED_RECOVERED_HASHES_KEY = '__mp_consumed_recovered_hashes';
const RECOVERED_HASH_ATTR = 'data-mp-recovered-hash';

function getSessionHost() {
    if (typeof window !== 'undefined') return window;
    return globalThis;
}

function getConsumedRecoveredHashSet() {
    const host = getSessionHost();
    if (!host) return new Set();
    if (!(host[CONSUMED_RECOVERED_HASHES_KEY] instanceof Set)) {
        host[CONSUMED_RECOVERED_HASHES_KEY] = new Set();
    }
    return host[CONSUMED_RECOVERED_HASHES_KEY];
}

function markRecoveredSharedHashConsumed(rawHash) {
    if (!rawHash) return;
    getConsumedRecoveredHashSet().add(String(rawHash));
}

function getSafeSessionStorage() {
    try {
        if (typeof sessionStorage !== 'undefined' && sessionStorage) {
            return sessionStorage;
        }
    } catch (_) {}
    return null;
}

function decodeBase64Utf8(raw) {
    let b64 = String(raw || '').trim();
    try {
        b64 = decodeURIComponent(b64);
    } catch (_) {}
    b64 = b64.replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/');
    while (b64.length % 4 !== 0) {
        b64 += '=';
    }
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
 * 链接还原 (Deep Linking) 已转正为默认内置能力，始终启用，不再受历史 betaDeepLinking=false 开关锁死
 * @returns {boolean}
 */
export function hasDeepLinkEnabled() {
    return true;
}

/**
 * 解析 URL hash 或 query 中的 `mp_capsules=...` 载荷并归一化为只读试看会话数据
 * @param {string} rawHash
 * @returns {Object | null}
 */
export function parseSharedCapsulesFromHash(rawHash) {
    const str = typeof rawHash === 'string' ? rawHash : '';
    const match = str.match(/(?:^|[#?&])mp_capsules=([^&#]+)/);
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

function extractSharedParamFromLocation(loc) {
    if (!loc) return '';
    if (typeof loc.hash === 'string' && loc.hash.includes(`${SHARED_CAPSULES_HASH_KEY}=`)) {
        return loc.hash;
    }
    if (typeof loc.search === 'string' && loc.search.includes(`${SHARED_CAPSULES_HASH_KEY}=`)) {
        return loc.search;
    }
    return '';
}

function saveHandoffToSessionStorage(session, loc) {
    const ss = getSafeSessionStorage();
    if (!ss || !session?.rawHash) return;
    try {
        ss.setItem(SHARED_HANDOFF_STORAGE_KEY, JSON.stringify({
            rawHash: session.rawHash,
            videoCode: session.videoCode || '',
            pathname: loc?.pathname || '',
            capturedAt: Date.now()
        }));
    } catch (_) {}
}

/**
 * 消费并销毁同标签页短时 sessionStorage 接力记录（单次消费，防止后续刷新反复弹出）
 */
export function consumeSharedCapsulesHandoff() {
    const host = getSessionHost();
    const activeRawHash = host?.[SHARED_SESSION_KEY]?.rawHash;
    if (activeRawHash) {
        markRecoveredSharedHashConsumed(activeRawHash);
    }
    const ss = getSafeSessionStorage();
    if (!ss) return;
    try {
        ss.removeItem(SHARED_HANDOFF_STORAGE_KEY);
    } catch (_) {}
}

function probePageWorldWindowHash() {
    if (typeof document === 'undefined' || typeof document.createElement !== 'function') {
        return '';
    }
    const root = document.documentElement;
    const mount = document.head || root;
    if (!mount || typeof mount.appendChild !== 'function') {
        return '';
    }
    try {
        const probe = document.createElement('script');
        probe.textContent = "try{if(typeof window.hash==='string'&&window.hash.indexOf('mp_capsules=')!==-1){document.documentElement.setAttribute('data-mp-recovered-hash',window.hash);}}catch(_){}";
        mount.appendChild(probe);
        if (typeof probe.remove === 'function') {
            probe.remove();
        } else if (probe.parentNode && typeof probe.parentNode.removeChild === 'function') {
            probe.parentNode.removeChild(probe);
        }
        const val = root && typeof root.getAttribute === 'function'
            ? (root.getAttribute(RECOVERED_HASH_ATTR) || '')
            : '';
        if (root && typeof root.removeAttribute === 'function') {
            root.removeAttribute(RECOVERED_HASH_ATTR);
        }
        return val;
    } catch (_) {
        try {
            root?.removeAttribute?.(RECOVERED_HASH_ATTR);
        } catch (_) {}
        return '';
    }
}

function extractNavigationTimingParam() {
    try {
        if (typeof performance === 'undefined' || typeof performance.getEntriesByType !== 'function') {
            return '';
        }
        const navEntries = performance.getEntriesByType('navigation');
        const navName = navEntries && navEntries[0] ? String(navEntries[0].name || '') : '';
        if (!navName || !navName.includes(`${SHARED_CAPSULES_HASH_KEY}=`)) {
            return '';
        }
        const hashIdx = navName.indexOf('#');
        if (hashIdx >= 0) {
            const hashPart = navName.slice(hashIdx);
            if (hashPart.includes(`${SHARED_CAPSULES_HASH_KEY}=`)) return hashPart;
        }
        const queryIdx = navName.indexOf('?');
        if (queryIdx >= 0) {
            const queryPart = navName.slice(queryIdx);
            if (queryPart.includes(`${SHARED_CAPSULES_HASH_KEY}=`)) return queryPart;
        }
        return navName;
    } catch (_) {
        return '';
    }
}

function recoverHostWipedSharedParam() {
    const candidates = [];
    try {
        if (typeof unsafeWindow !== 'undefined' && typeof unsafeWindow?.hash === 'string' && unsafeWindow.hash.includes(`${SHARED_CAPSULES_HASH_KEY}=`)) {
            candidates.push(unsafeWindow.hash);
        }
    } catch (_) {}
    try {
        if (typeof window !== 'undefined' && typeof window?.hash === 'string' && window.hash.includes(`${SHARED_CAPSULES_HASH_KEY}=`)) {
            candidates.push(window.hash);
        }
    } catch (_) {}
    const probed = probePageWorldWindowHash();
    if (probed && probed.includes(`${SHARED_CAPSULES_HASH_KEY}=`)) {
        candidates.push(probed);
    }
    const navParam = extractNavigationTimingParam();
    if (navParam && navParam.includes(`${SHARED_CAPSULES_HASH_KEY}=`)) {
        candidates.push(navParam);
    }

    const consumed = getConsumedRecoveredHashSet();
    for (const rawCandidate of candidates) {
        const parsed = parseSharedCapsulesFromHash(rawCandidate);
        if (!parsed) continue;
        if (consumed.has(parsed.rawHash)) {
            continue;
        }
        return parsed;
    }
    return null;
}

function isHandoffMatchingLocation(handoff, loc) {
    if (!handoff) return false;
    const handoffCode = handoff.videoCode ? (cleanAvCode(String(handoff.videoCode)) || '') : '';
    const rawPathname = String(loc?.pathname || '');
    const probeUrl = loc?.href || (rawPathname ? `https://local.invalid${rawPathname.startsWith('/') ? '' : '/'}${rawPathname}` : '');

    let currentCode = '';
    try {
        const fromLoc = probeUrl ? getVideoCodeFromUrl(probeUrl) : '';
        currentCode = fromLoc ? (cleanAvCode(fromLoc) || '') : '';
    } catch (_) {}

    if (handoffCode) {
        if (currentCode && handoffCode === currentCode) return true;
        if (rawPathname && rawPathname.toUpperCase().includes(handoffCode)) return true;
        if (currentCode && handoffCode !== currentCode) return false;
        return false;
    }

    if (handoff.pathname && rawPathname && handoff.pathname === rawPathname) {
        return true;
    }
    return false;
}

function restoreHandoffFromSessionStorage(loc) {
    const ss = getSafeSessionStorage();
    if (!ss) return null;
    try {
        const raw = ss.getItem(SHARED_HANDOFF_STORAGE_KEY);
        if (!raw) return null;
        const handoff = JSON.parse(raw);
        if (!handoff || !handoff.rawHash || !handoff.capturedAt || (Date.now() - Number(handoff.capturedAt)) > SHARED_HANDOFF_TTL_MS) {
            ss.removeItem(SHARED_HANDOFF_STORAGE_KEY);
            return null;
        }
        if (!isHandoffMatchingLocation(handoff, loc)) {
            return null;
        }
        const restored = parseSharedCapsulesFromHash(`#${SHARED_CAPSULES_HASH_KEY}=${handoff.rawHash}`);
        if (!restored) {
            ss.removeItem(SHARED_HANDOFF_STORAGE_KEY);
            return null;
        }
        return restored;
    } catch (_) {
        return null;
    }
}

/**
 * 尽早捕获并锁存 URL hash/query 中的分享片段（不立即清除 hash，以免阻塞站内/无码重定向透传）
 * 若整页跳转/登录刷新导致 hash 丢失，则在 60 秒内通过同标签 sessionStorage 接力恢复（零持久化污染）
 * @param {{ hash?: string, search?: string, pathname?: string, href?: string } | null} [loc]
 * @returns {Object | null}
 */
export function capturePendingSharedCapsules(loc = (typeof window !== 'undefined' ? window.location : null)) {
    const host = getSessionHost();
    const rawParam = extractSharedParamFromLocation(loc);
    const parsed = rawParam ? parseSharedCapsulesFromHash(rawParam) : null;
    if (parsed) {
        const existing = host?.[SHARED_SESSION_KEY];
        if (
            existing &&
            !existing.dismissed &&
            existing.rawHash === parsed.rawHash &&
            Array.isArray(existing.capsules) &&
            existing.capsules.length > 0
        ) {
            saveHandoffToSessionStorage(existing, loc);
            return existing;
        }
        host[SHARED_SESSION_KEY] = parsed;
        saveHandoffToSessionStorage(parsed, loc);
        return parsed;
    }

    const active = getActiveSharedCapsulesSession();
    if (active) return active;

    const restored = restoreHandoffFromSessionStorage(loc);
    if (restored) {
        host[SHARED_SESSION_KEY] = restored;
        return restored;
    }

    const recovered = recoverHostWipedSharedParam();
    if (recovered) {
        host[SHARED_SESSION_KEY] = recovered;
        saveHandoffToSessionStorage(recovered, loc);
        return recovered;
    }
    return null;
}

/**
 * 清空当前标签页内存与 sessionStorage 中的分享试看会话（零存储写入、零同步墓碑）
 */
export function dismissSharedCapsulesSession() {
    const host = getSessionHost();
    const activeRawHash = host?.[SHARED_SESSION_KEY]?.rawHash;
    if (activeRawHash) {
        markRecoveredSharedHashConsumed(activeRawHash);
    }
    if (host) {
        host[SHARED_SESSION_KEY] = null;
    }
    consumeSharedCapsulesHandoff();
}

/**
 * 仅移除 URL hash/query 中的 `mp_capsules=...` 参数，保留其余 hash 与 query 参数
 * @param {Window | null} [win]
 * @returns {boolean}
 */
export function clearSharedCapsulesHashFromUrl(win = (typeof window !== 'undefined' ? window : null)) {
    if (!win || !win.location) return false;
    const hash = win.location.hash || '';
    const search = win.location.search || '';
    const hasInHash = hash.includes(`${SHARED_CAPSULES_HASH_KEY}=`);
    const hasInSearch = search.includes(`${SHARED_CAPSULES_HASH_KEY}=`);
    if (!hasInHash && !hasInSearch) return false;

    let nextHash = hash;
    if (hasInHash) {
        const hashBody = hash.startsWith('#') ? hash.slice(1) : hash;
        const remainingParts = hashBody
            .split('&')
            .filter((part) => part && !part.startsWith(`${SHARED_CAPSULES_HASH_KEY}=`));
        nextHash = remainingParts.length > 0 ? `#${remainingParts.join('&')}` : '';
    }

    let nextSearch = search;
    if (hasInSearch) {
        try {
            const params = new URLSearchParams(search);
            params.delete(SHARED_CAPSULES_HASH_KEY);
            const serialized = params.toString();
            nextSearch = serialized ? `?${serialized}` : '';
        } catch (_) {}
    }

    if (win.history && typeof win.history.replaceState === 'function') {
        try {
            let nextUrl = '';
            if (win.location.href) {
                const url = new URL(win.location.href);
                url.hash = nextHash;
                if (hasInSearch) {
                    url.searchParams.delete(SHARED_CAPSULES_HASH_KEY);
                }
                nextUrl = url.pathname + url.search + url.hash;
            } else {
                nextUrl = `${win.location.pathname || ''}${nextSearch}${nextHash}`;
            }
            win.history.replaceState(null, '', nextUrl);
            return true;
        } catch (_) {
            try {
                const fallbackUrl = `${win.location.pathname || ''}${nextSearch}${nextHash}`;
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
