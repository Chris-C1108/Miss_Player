import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { registerHooks } from 'node:module';

if (typeof registerHooks === 'function') {
    registerHooks({
        resolve(specifier, context, nextResolve) {
            if (specifier.startsWith('.') && context.parentURL?.startsWith('file://')) {
                const parentDir = path.dirname(fileURLToPath(context.parentURL));
                const resolved = path.resolve(parentDir, specifier);
                try {
                    if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
                        const idx = path.join(resolved, 'index.js');
                        if (fs.existsSync(idx)) {
                            return { url: pathToFileURL(idx).href, shortCircuit: true };
                        }
                    }
                } catch (_) {}
            }
            return nextResolve(specifier, context);
        },
        load(url, context, nextLoad) {
            if (url.includes('.css')) {
                return { format: 'module', shortCircuit: true, source: 'export default "";' };
            }
            return nextLoad(url, context);
        }
    });
}

const _storageMap = new Map();
if (!globalThis.localStorage) {
    globalThis.localStorage = {
        getItem: (k) => (_storageMap.has(k) ? _storageMap.get(k) : null),
        setItem: (k, v) => _storageMap.set(k, String(v)),
        removeItem: (k) => _storageMap.delete(k),
        clear: () => _storageMap.clear()
    };
}

const _sessionMap = new Map();
if (!globalThis.sessionStorage) {
    globalThis.sessionStorage = {
        getItem: (k) => (_sessionMap.has(k) ? _sessionMap.get(k) : null),
        setItem: (k, v) => _sessionMap.set(k, String(v)),
        removeItem: (k) => _sessionMap.delete(k),
        clear: () => _sessionMap.clear()
    };
}

class MockHTMLElement {}
if (!globalThis.HTMLElement) {
    globalThis.HTMLElement = MockHTMLElement;
}

class MockHTMLVideoElement extends MockHTMLElement {}
if (!globalThis.HTMLVideoElement) {
    globalThis.HTMLVideoElement = MockHTMLVideoElement;
}

function createMockElement(tag = 'div', initialClass = '') {
    const classes = new Set(String(initialClass).split(/\s+/).filter(Boolean));
    const attrs = new Map();
    const listeners = new Map();
    const styleProps = new Map();

    const style = new Proxy({
        setProperty(k, v) { styleProps.set(k, String(v)); },
        getPropertyValue(k) { return styleProps.get(k) || ''; },
        removeProperty(k) { styleProps.delete(k); }
    }, {
        set(target, prop, value) {
            target[prop] = value;
            return true;
        }
    });

    const el = Object.assign(new MockHTMLElement(), {
        tagName: String(tag).toUpperCase(),
        nodeType: 1,
        children: [],
        parentNode: null,
        isConnected: true,
        style,
        dataset: {},
        value: '',
        checked: false,
        title: '',
        type: '',
        _innerHTML: '',
        _textContent: '',
        scrollLeft: 0,
        scrollWidth: 400,
        clientWidth: 320,
        offsetLeft: 0,
        offsetWidth: 80,
        classList: {
            add: (...names) => names.forEach((n) => n && classes.add(n)),
            remove: (...names) => names.forEach((n) => classes.delete(n)),
            toggle: (name, force) => {
                const next = force === undefined ? !classes.has(name) : Boolean(force);
                if (next) classes.add(name);
                else classes.delete(name);
                return next;
            },
            contains: (name) => classes.has(name)
        },
        setAttribute(k, v) {
            attrs.set(k, String(v));
        },
        getAttribute(k) {
            return attrs.has(k) ? attrs.get(k) : null;
        },
        removeAttribute(k) {
            attrs.delete(k);
        },
        appendChild(child) {
            child.parentNode = el;
            el.children.push(child);
            return child;
        },
        insertBefore(child, refNode) {
            child.parentNode = el;
            const idx = el.children.indexOf(refNode);
            if (idx >= 0) el.children.splice(idx, 0, child);
            else el.children.push(child);
            return child;
        },
        removeChild(child) {
            const idx = el.children.indexOf(child);
            if (idx >= 0) el.children.splice(idx, 1);
            child.parentNode = null;
            return child;
        },
        remove() {
            if (el.parentNode) el.parentNode.removeChild(el);
        },
        contains(target) {
            let cur = target;
            while (cur) {
                if (cur === el) return true;
                cur = cur.parentNode;
            }
            return false;
        },
        closest(sel) {
            const names = String(sel).split(',').map((s) => s.trim().replace(/^\./, ''));
            let cur = el;
            while (cur) {
                if (names.some((n) => cur.classList?.contains(n))) return cur;
                cur = cur.parentNode;
            }
            return null;
        },
        matches(sel) {
            const parts = String(sel).split(',').map((s) => s.trim());
            return parts.some((p) => {
                const attrMatch = p.match(/^(\.[a-z0-9_-]+)?\[data-tab-id\]$/i);
                if (attrMatch) {
                    const cls = attrMatch[1] ? attrMatch[1].slice(1) : null;
                    return (!cls || el.classList.contains(cls)) && el.dataset.tabId !== undefined;
                }
                if (p === '[data-tab-id]') return el.dataset.tabId !== undefined;
                if (p === '*') return true;
                if (p.startsWith('.')) {
                    return p.slice(1).split('.').every((c) => el.classList.contains(c));
                }
                return el.tagName.toLowerCase() === p.toLowerCase();
            });
        },
        querySelector(sel) {
            return el.querySelectorAll(sel)[0] || null;
        },
        querySelectorAll(sel) {
            const out = [];
            const walk = (node) => {
                for (const child of node.children || []) {
                    if (child.matches?.(sel)) out.push(child);
                    walk(child);
                }
            };
            walk(el);
            return out;
        },
        scrollTo() {},
        focus() {},
        blur() {},
        addEventListener(type, fn) {
            if (!listeners.has(type)) listeners.set(type, []);
            listeners.get(type).push(fn);
        },
        removeEventListener(type, fn) {
            const list = listeners.get(type);
            if (!list) return;
            const idx = list.indexOf(fn);
            if (idx >= 0) list.splice(idx, 1);
        },
        dispatch(type, extra = {}) {
            const evt = {
                type,
                target: extra.target || el,
                cancelable: true,
                defaultPrevented: false,
                preventDefault() { this.defaultPrevented = true; },
                stopPropagation() {},
                composedPath() { return [this.target, el]; },
                ...extra
            };
            for (const fn of [...(listeners.get(type) || [])]) {
                fn(evt);
            }
            return evt;
        },
        click() {
            return el.dispatch('click', { target: el });
        }
    });
    Object.defineProperties(el, {
        className: {
            get() { return Array.from(classes).join(' '); },
            set(val) {
                classes.clear();
                String(val || '').split(/\s+/).filter(Boolean).forEach((n) => classes.add(n));
            },
            configurable: true
        },
        innerHTML: {
            get() { return el._innerHTML; },
            set(html) {
                el._innerHTML = String(html || '');
                parseHtmlInto(el, el._innerHTML);
            },
            configurable: true
        },
        textContent: {
            get() {
                if (el._textContent) return el._textContent;
                return el.children.map((c) => c.textContent).join('');
            },
            set(val) {
                el._textContent = String(val ?? '');
                el.children = [];
            },
            configurable: true
        }
    });
    return el;
}

function parseHtmlInto(parent, html) {
    parent.children = [];
    const stack = [parent];
    const tokenRe = /<\/([a-z0-9-]+)\s*>|<([a-z0-9-]+)([^>]*)>/gi;
    let match;
    while ((match = tokenRe.exec(html)) !== null) {
        if (match[1]) {
            if (stack.length > 1) stack.pop();
        } else {
            const tag = match[2].toLowerCase();
            const attrsStr = match[3] || '';
            const clsMatch = attrsStr.match(/class\s*=\s*["']([^"']*)["']/i);
            const node = createMockElement(tag, clsMatch ? clsMatch[1] : '');
            stack[stack.length - 1].appendChild(node);
            if (!/\/\s*$/.test(attrsStr) && tag !== 'input' && tag !== 'br' && tag !== 'img') {
                stack.push(node);
            }
        }
    }
}

function createMockVideo({ duration = 4200, currentTime = 0, readyState = 2, playbackRate = 1.0 } = {}) {
    const listeners = new Map();
    return Object.assign(createMockElement('video'), {
        tagName: 'VIDEO',
        duration,
        currentTime,
        readyState,
        playbackRate,
        paused: true,
        seeking: false,
        muted: false,
        volume: 1,
        dataset: {},
        setAttribute() {},
        getAttribute() { return null; },
        play() {
            this.paused = false;
            return Promise.resolve();
        },
        pause() {
            this.paused = true;
        },
        addEventListener(type, fn) {
            if (!listeners.has(type)) listeners.set(type, new Set());
            listeners.get(type).add(fn);
        },
        removeEventListener(type, fn) {
            listeners.get(type)?.delete(fn);
        },
        emit(type) {
            for (const fn of [...(listeners.get(type) || [])]) {
                fn({ target: this, type });
            }
        }
    });
}

async function withMockEnv({
    href = 'https://missav.ai/cn/mism-388-uncensored-leak',
    playerSettings = {},
    hasRootHost = true,
    hasHead = true,
    hasDocumentElement = true,
    visibilityState = 'visible',
    readyState = 'complete'
} = {}, fn) {
    const prevWin = Object.getOwnPropertyDescriptor(globalThis, 'window');
    const prevDoc = Object.getOwnPropertyDescriptor(globalThis, 'document');
    const prevCustomEvent = Object.getOwnPropertyDescriptor(globalThis, 'CustomEvent');
    const prevRaf = Object.getOwnPropertyDescriptor(globalThis, 'requestAnimationFrame');
    const prevMO = Object.getOwnPropertyDescriptor(globalThis, 'MutationObserver');
    const prevXHR = Object.getOwnPropertyDescriptor(globalThis, 'XMLHttpRequest');

    _storageMap.clear();
    _sessionMap.clear();
    const urlObj = new URL(href);
    const replacedUrls = [];
    const dispatchedEvents = [];
    const toasts = [];
    const winListeners = new Map();
    const docListeners = new Map();

    const body = createMockElement('body');
    const head = hasHead ? createMockElement('head') : null;
    const htmlEl = hasDocumentElement ? createMockElement('html') : null;
    if (htmlEl && head) htmlEl.appendChild(head);
    if (htmlEl) htmlEl.appendChild(body);
    const playerContainer = createMockElement('div', 'tm-player-container');
    const rootHost = createMockElement('miss-player-root');
    const shadowRoot = createMockElement('div');
    shadowRoot.appendChild(playerContainer);
    rootHost.shadowRoot = shadowRoot;

    const findInBodyAndHead = (sel) => {
        const res = [];
        if (doc.head) res.push(...doc.head.querySelectorAll(sel));
        if (doc.body) res.push(...doc.body.querySelectorAll(sel));
        return res;
    };

    const doc = {
        body,
        head,
        documentElement: htmlEl,
        activeElement: body,
        visibilityState,
        readyState,
        createElement: (tag) => createMockElement(tag),
        getElementById: (id) => {
            const check = (node) => {
                if (!node) return null;
                if (node.id === id) return node;
                for (const c of node.children || []) {
                    const hit = check(c);
                    if (hit) return hit;
                }
                return null;
            };
            return check(doc.head) || check(doc.body) || check(doc.documentElement);
        },
        querySelector: (sel) => {
            if (sel === 'miss-player-root') {
                return hasRootHost ? rootHost : doc.body?.querySelector('miss-player-root') || null;
            }
            if (sel === '.tm-player-container') return playerContainer;
            if (sel === 'video' || sel === 'iframe') {
                return findInBodyAndHead(sel)[0] || null;
            }
            if (sel === '.tm-floating-button') {
                return doc.body?.querySelector('.tm-floating-button') || null;
            }
            return findInBodyAndHead(sel)[0] || null;
        },
        querySelectorAll: (sel) => {
            if (sel === 'video' || sel === 'iframe' || sel === '.tm-floating-button' || sel === '*') {
                return findInBodyAndHead(sel);
            }
            return [];
        },
        addEventListener(type, fnListener) {
            if (!docListeners.has(type)) docListeners.set(type, new Set());
            docListeners.get(type).add(fnListener);
        },
        removeEventListener(type, fnListener) {
            docListeners.get(type)?.delete(fnListener);
        },
        dispatchEvent(evt) {
            for (const listener of [...(docListeners.get(evt?.type) || [])]) {
                listener(evt);
            }
            return true;
        }
    };

    const win = {
        __missPlayerUIManager: {
            showRollingToast(msg, duration, type) {
                toasts.push({ msg, duration, type });
            }
        },
        __mp_shared_preview_session: null,
        navigator: { userAgent: 'Mozilla/5.0' },
        innerWidth: 390,
        innerHeight: 844,
        scrollX: 0,
        scrollY: 0,
        scrollTo() {},
        requestIdleCallback: () => 0,
        location: {
            get href() { return urlObj.href; },
            set href(val) {
                const next = new URL(val, urlObj.origin);
                urlObj.href = next.href;
            },
            get hostname() { return urlObj.hostname; },
            get pathname() { return urlObj.pathname; },
            get search() { return urlObj.search; },
            get hash() { return urlObj.hash; },
            set hash(v) { urlObj.hash = v; },
            replace(val) {
                replacedUrls.push(val);
                const next = new URL(val, urlObj.origin);
                urlObj.href = next.href;
            }
        },
        history: {
            replaceState(_state, _title, nextUrl) {
                replacedUrls.push(nextUrl);
                const next = new URL(nextUrl, urlObj.origin);
                urlObj.href = next.href;
            }
        },
        addEventListener(type, listener) {
            if (!winListeners.has(type)) winListeners.set(type, new Set());
            winListeners.get(type).add(listener);
        },
        removeEventListener(type, listener) {
            winListeners.get(type)?.delete(listener);
        },
        dispatchEvent(evt) {
            dispatchedEvents.push(evt);
            for (const listener of [...(winListeners.get(evt?.type) || [])]) {
                listener(evt);
            }
            return true;
        }
    };

    if (!globalThis.CustomEvent) {
        globalThis.CustomEvent = class MockCustomEvent {
            constructor(type, init = {}) {
                this.type = type;
                this.detail = init.detail;
            }
        };
    }

    globalThis.requestAnimationFrame = (cb) => {
        if (typeof cb === 'function') cb(0);
        return 0;
    };
    globalThis.MutationObserver = class MockMutationObserver {
        observe() {}
        disconnect() {}
        takeRecords() { return []; }
    };
    globalThis.XMLHttpRequest = class MockXHR {
        open() {}
        send() {}
    };

    Object.defineProperty(globalThis, 'window', { value: win, configurable: true });
    Object.defineProperty(globalThis, 'document', { value: doc, configurable: true });

    try {
        return await fn({ win, doc, body, head, playerContainer, replacedUrls, dispatchedEvents, toasts, playerSettings });
    } finally {
        if (prevWin) Object.defineProperty(globalThis, 'window', prevWin);
        else delete globalThis.window;
        if (prevDoc) Object.defineProperty(globalThis, 'document', prevDoc);
        else delete globalThis.document;
        if (prevCustomEvent) Object.defineProperty(globalThis, 'CustomEvent', prevCustomEvent);
        else delete globalThis.CustomEvent;
        if (prevRaf) Object.defineProperty(globalThis, 'requestAnimationFrame', prevRaf);
        else delete globalThis.requestAnimationFrame;
        if (prevMO) Object.defineProperty(globalThis, 'MutationObserver', prevMO);
        else delete globalThis.MutationObserver;
        if (prevXHR) Object.defineProperty(globalThis, 'XMLHttpRequest', prevXHR);
        else delete globalThis.XMLHttpRequest;
        _storageMap.clear();
        _sessionMap.clear();
    }
}

const {
    SHARED_CAPSULE_COLOR,
    parseSharedCapsulesFromHash,
    capturePendingSharedCapsules,
    consumeSharedCapsulesHandoff,
    dismissSharedCapsulesSession,
    clearSharedCapsulesHashFromUrl,
    hasDeepLinkEnabled,
    isVideoCodeMismatch
} = await import('../src/player/managers/sharedCapsules.js');
const { LoopManager } = await import('../src/player/managers/LoopManager.js');
const { PlaybackController } = await import('../src/player/controls/PlaybackController.js');
const { PlayerCore } = await import('../src/player/core/PlayerCore.js');
const { PlayerState } = await import('../src/player/state/PlayerState.js');
const { SettingsManager } = await import('../src/player/managers/SettingsManager.js');
const { SyncManager } = await import('../src/sync/SyncManager.js');
const { FloatingButton } = await import('../src/player/ui/FloatingButton.js');
const { default: AdBlocker } = await import('../src/adblock/index.js');
const { navigateToUncensoredUrl } = await import('../src/userExperienceEnhancer/UncensoredSwitcher.js');
const { __ } = await import('../src/constants/i18n.js');

const USER_MISM_388_URL =
    'https://missav.ai/cn/mism-388-uncensored-leak#mp_capsules=eyJjIjoiTUlTTS0zODgiLCJzIjoxLjUsInQiOlt7InQiOiJpbnRlcnZhbCIsImEiOjI5ODEuNjY1MTM3NDQzLCJiIjozMTY0LjQ2MDA1MjcsIm0iOiIifV19';

function createLoopHarness(video, { videoCode = 'MISM-388', settings = {} } = {}) {
    let syncedRate = null;
    const playerCore = {
        targetVideo: video,
        options: {
            videoCode,
            playerState: {
                settings: { betaDeepLinking: true, ...settings },
                updateSetting() {}
            }
        },
        getVideoCode() { return videoCode; },
        cancelInitialSeekGuard() {},
        _activePlaybackRateTarget: null,
        videoState: { currentTime: 0, playbackRate: 1.0 }
    };
    const playbackController = {
        stopped: 0,
        stopCapsulePlayback() { this.stopped += 1; },
        syncPlaybackRateSlider(rate) { syncedRate = rate; },
        getLastSyncedRate() { return syncedRate; }
    };
    const controlManager = {
        playbackController,
        updatePlayPauseButton() {},
        showJumpHint() {}
    };
    const sharedPreviewBar = createMockElement('div', 'mp-shared-preview-bar is-hidden');
    const tabScrollContainer = createMockElement('div', 'tm-tab-scroll-container');
    const tabAddBtn = createMockElement('div', 'tm-tab-actions-capsule');
    tabAddBtn.innerHTML = '<button class="tm-tab-capsule-plus"></button><button class="tm-tab-capsule-list"></button>';
    const progressMarkersContainer = createMockElement('div', 'tm-progress-markers-container');
    const loopStartMarker = createMockElement('div', 'tm-loop-start-marker');
    const loopEndMarker = createMockElement('div', 'tm-loop-end-marker');
    const loopRangeElement = createMockElement('div', 'tm-loop-range');
    const uiElements = { controlButtons: createMockElement('div', 'tm-control-buttons') };

    const lm = new LoopManager(playerCore, uiElements, controlManager);
    controlManager.loopManager = lm;
    lm.init({
        loopStartMarker,
        loopEndMarker,
        loopRangeElement,
        progressMarkersContainer,
        sharedPreviewBar,
        tabScrollContainer,
        tabAddBtn
    });

    return { lm, playerCore, controlManager, playbackController, sharedPreviewBar, tabScrollContainer, tabAddBtn, progressMarkersContainer };
}

describe('Shared Capsules Zero-Pollution Ephemeral Preview', () => {
    it('1. 精准解析用户分享的 MISM-388 深链载荷、排序、校验与部分清理 Hash', () => {
        const parsed = parseSharedCapsulesFromHash(new URL(USER_MISM_388_URL).hash);
        assert.ok(parsed);
        assert.equal(parsed.videoCode, 'MISM-388');
        assert.equal(parsed.speed, 1.5);
        assert.equal(parsed.capsules.length, 1);
        assert.equal(parsed.capsules[0].type, 'interval');
        assert.ok(Math.abs(parsed.capsules[0].startTime - 2981.665137443) < 0.001);
        assert.ok(Math.abs(parsed.capsules[0].endTime - 3164.4600527) < 0.001);
        assert.equal(parsed.capsules[0].isSharedPreview, true);
        assert.equal(parsed.capsules[0].color, SHARED_CAPSULE_COLOR);

        // 非法或越界载荷防错处理
        assert.equal(parseSharedCapsulesFromHash('#mp_capsules=invalid_base64!!!'), null);
        const badPayload = encodeURIComponent(btoa(JSON.stringify({ c: 'SSIS-001', s: 9.9, t: [{ a: -1 }, { a: 500 }, { a: 100, b: 80 }] })));
        const normalized = parseSharedCapsulesFromHash(`#mp_capsules=${badPayload}`);
        assert.ok(normalized);
        assert.equal(normalized.speed, null);
        assert.equal(normalized.capsules.length, 2);
        assert.equal(normalized.capsules[0].startTime, 100);
        assert.equal(normalized.capsules[0].type, 'highlight');
        assert.equal(normalized.capsules[1].startTime, 500);

        assert.equal(isVideoCodeMismatch('MISM-388', 'SSIS-001'), true);
        assert.equal(isVideoCodeMismatch('MISM-388', 'MISM-388'), false);
        assert.equal(isVideoCodeMismatch('', 'MISM-388'), false);
    });

    it('2. 零污染试看隔离：不写本地存储、退出试看复原倍速且不产生同步墓碑', async () => {
        await withMockEnv({ href: USER_MISM_388_URL }, async () => {
            localStorage.setItem('mp_preferredPlaybackRate', '1.2');
            const video = createMockVideo({ duration: 5000 });
            const { lm, sharedPreviewBar, tabScrollContainer, progressMarkersContainer, playbackController } = createLoopHarness(video);

            assert.equal(lm.tabs.length, 0);
            assert.equal(localStorage.getItem('mp_tabs_MISM-388'), null);
            assert.equal(lm.hasActiveSharedPreview(), true);
            assert.equal(lm.viewScope, 'shared');
            assert.equal(lm.getActiveTimelineTabs().length, 1);
            assert.equal(lm._hasUrlDeepLink, true);
            assert.ok(Math.abs(lm.getInitialDeepLinkTargetTime() - 2981.665137443) < 0.001);
            assert.equal(lm.getSharedPreviewPlaybackRate(), 1.5);
            assert.equal(sharedPreviewBar.classList.contains('is-hidden'), false);
            assert.ok(sharedPreviewBar.querySelector('.mp-shared-save-all-btn'));
            assert.ok(sharedPreviewBar.querySelector('.mp-shared-exit-btn'));

            const sharedPills = tabScrollContainer.querySelectorAll('.tm-tab-pill.is-shared-preview');
            assert.equal(sharedPills.length, 1);
            assert.equal(tabScrollContainer.querySelectorAll('.tm-draft-pill').length, 0);
            assert.equal(progressMarkersContainer.querySelectorAll('.tm-progress-marker-range.is-shared-preview').length, 1);

            // 打开底部管理面板：个人角标保持 0，不混入个人列表
            lm.bottomSheet.open();
            assert.equal(lm.bottomSheet._sheetCountBadge.textContent, '0');
            assert.ok(lm.bottomSheet._sheetList.querySelector('.mp-sheet-shared-section'));
            assert.ok(lm.bottomSheet._sheetList.querySelector('.tm-bottom-sheet-empty'));

            // 模拟带其他 hash 参数的清理仅移除 mp_capsules
            const mockWinForHash = {
                location: { href: 'https://missav.ai/cn/mism-388#foo=1&mp_capsules=abc&bar=2', pathname: '/cn/mism-388', search: '', hash: '#foo=1&mp_capsules=abc&bar=2' },
                history: { replaceState(_s, _t, u) { this.lastUrl = u; } }
            };
            clearSharedCapsulesHashFromUrl(mockWinForHash);
            assert.equal(mockWinForHash.history.lastUrl, '/cn/mism-388#foo=1&bar=2');

            // 退出试看：零写入、还原用户倍速 1.2x
            lm.dismissSharedPreview();
            assert.equal(lm.hasActiveSharedPreview(), false);
            assert.equal(lm.viewScope, 'personal');
            assert.equal(localStorage.getItem('mp_tabs_MISM-388'), null);
            assert.equal(localStorage.getItem('mp_sync_tombstones'), null);
            assert.equal(video.playbackRate, 1.2);
            assert.equal(playbackController.getLastSyncedRate(), 1.2);
            assert.equal(sharedPreviewBar.classList.contains('is-hidden'), true);
            assert.equal(tabScrollContainer.querySelectorAll('.tm-draft-pill').length, 1);
        });
    });

    it('3. 双场景视图隔离：[分享 | 我的] 独立切换、PlaybackController 作用域对齐与 + 号切回个人打点', async () => {
        const twoShared = encodeURIComponent(btoa(JSON.stringify({
            c: 'MISM-388',
            s: 1.5,
            t: [
                { t: 'highlight', a: 1200, m: 'scene1' },
                { t: 'interval', a: 2400, b: 2520, m: 'scene2' }
            ]
        })));
        await withMockEnv({ href: `https://missav.ai/cn/mism-388#mp_capsules=${twoShared}` }, async () => {
            localStorage.setItem('mp_tabs_MISM-388', JSON.stringify([
                { id: 'mine_1', type: 'highlight', startTime: 120, comment: 'own1' },
                { id: 'mine_2', type: 'highlight', startTime: 600, comment: 'own2' }
            ]));

            const video = createMockVideo({ duration: 4000 });
            const { lm, sharedPreviewBar, tabScrollContainer, tabAddBtn } = createLoopHarness(video);

            const scopeBtns = sharedPreviewBar.querySelectorAll('.mp-shared-scope-btn');
            assert.equal(scopeBtns.length, 2);
            assert.equal(lm.viewScope, 'shared');
            assert.deepEqual(lm.getActiveTimelineTabs().map((t) => t.startTime), [1200, 2400]);

            // PlaybackController 读取当前视图作用域
            const pc = new PlaybackController(lm.playerCore, lm.controlManager);
            pc.getPlayMode = () => 'preview';
            pc.startCapsulePlayback(0);
            assert.equal(video.currentTime, 1200);
            pc.stopCapsulePlayback(false);

            // 点击「我的 2」切换至个人视图
            scopeBtns[1].click();
            assert.equal(lm.viewScope, 'personal');
            assert.deepEqual(lm.getActiveTimelineTabs().map((t) => t.id), ['mine_1', 'mine_2']);
            assert.equal(tabScrollContainer.querySelectorAll('.tm-draft-pill').length, 1);

            // 切回分享视图后点击 + 快速打点，自动切到个人视图且不销毁试看会话
            lm.setViewScope('shared');
            assert.equal(lm.viewScope, 'shared');
            video.currentTime = 333;
            tabAddBtn.querySelector('.tm-tab-capsule-plus').click();
            assert.equal(lm.viewScope, 'personal');
            assert.equal(lm.hasActiveSharedPreview(), true);
            assert.equal(lm.draftTab.startTime, 333);
        });
    });

    it('4. 单条精选与批量全收（±5s 去重），以及全重复分享直达无试看干扰', async () => {
        const twoShared = encodeURIComponent(btoa(JSON.stringify({
            c: 'MISM-388',
            s: 1.5,
            t: [
                { t: 'highlight', a: 1000, m: 'dup' },
                { t: 'interval', a: 2000, b: 2060, m: 'keep' }
            ]
        })));

        // 4a. 单条保存（含 ±5s 去重 & 保存最后一条自动退出试看）
        await withMockEnv({ href: `https://missav.ai/cn/mism-388#mp_capsules=${twoShared}` }, async () => {
            localStorage.setItem('mp_tabs_MISM-388', JSON.stringify([
                { id: 'mine_dup', type: 'highlight', startTime: 1003, comment: 'existing' }
            ]));
            const video = createMockVideo({ duration: 4000 });
            const { lm } = createLoopHarness(video);

            assert.equal(lm.getUnsavedSharedCapsulesCount(), 1);
            const sharedList = lm.getSharedPreviewTabs();
            const dupRes = lm.saveSingleSharedCapsule(sharedList[0].id);
            assert.equal(dupRes.duplicate, true);
            assert.equal(lm.tabs.length, 1);

            const saveRes = lm.saveSingleSharedCapsule(sharedList[1].id);
            assert.equal(saveRes.ok, true);
            assert.equal(saveRes.tab.isSharedPreview, undefined);
            assert.equal(lm.tabs.length, 2);
            assert.equal(lm.hasActiveSharedPreview(), false);
            assert.equal(lm.viewScope, 'personal');

            const stored = JSON.parse(localStorage.getItem('mp_tabs_MISM-388'));
            assert.equal(stored.length, 2);
            assert.ok(stored.every((t) => !t.isSharedPreview));
        });

        // 4b. 批量全部保存
        const threeShared = encodeURIComponent(btoa(JSON.stringify({
            c: 'MISM-388',
            s: 1.5,
            t: [
                { t: 'highlight', a: 100, m: 'a' },
                { t: 'highlight', a: 400, m: 'b' },
                { t: 'interval', a: 900, b: 960, m: 'c' }
            ]
        })));
        await withMockEnv({ href: `https://missav.ai/cn/mism-388#mp_capsules=${threeShared}` }, async () => {
            localStorage.setItem('mp_tabs_MISM-388', JSON.stringify([
                { id: 'mine_1', type: 'highlight', startTime: 102, comment: 'dup' }
            ]));
            const video = createMockVideo({ duration: 4000 });
            const { lm } = createLoopHarness(video);

            const batchRes = lm.saveAllSharedCapsules();
            assert.deepEqual(batchRes, { added: 2, skipped: 1 });
            assert.equal(lm.tabs.length, 3);
            assert.equal(lm.hasActiveSharedPreview(), false);
        });

        // 4c. 全重复分享：直接定位、不弹未保存试看、不覆盖倍速
        await withMockEnv({ href: USER_MISM_388_URL }, async () => {
            localStorage.setItem('mp_tabs_MISM-388', JSON.stringify([
                { id: 'mine_interval', type: 'interval', startTime: 2982, endTime: 3164, comment: 'already' }
            ]));
            const video = createMockVideo({ duration: 4500 });
            const { lm, sharedPreviewBar } = createLoopHarness(video);

            assert.equal(lm.hasActiveSharedPreview(), false);
            assert.equal(lm._hasUrlDeepLink, true);
            assert.ok(Math.abs(lm.getInitialDeepLinkTargetTime() - 2981.665137443) < 0.001);
            assert.equal(lm.getSharedPreviewPlaybackRate(), null);
            assert.equal(lm._pendingSharedToast?.msg, __('sharedPreviewAlreadySaved'));
            assert.equal(sharedPreviewBar.classList.contains('is-hidden'), true);
        });
    });

    it('5. 历史 betaDeepLinking=false 全链路自愈、无码跳转 Hash 透传、临时倍速与评论区死代码清理', async () => {
        await withMockEnv({ href: USER_MISM_388_URL }, async () => {
            assert.equal(hasDeepLinkEnabled({ settings: { betaDeepLinking: false } }), true);

            // PlayerState & SettingsManager 自动将历史 betaDeepLinking=false 自愈为 true
            localStorage.setItem('mp_betaDeepLinking', 'false');
            const ps = new PlayerState();
            ps.loadSettings();
            assert.equal(ps.settings.betaDeepLinking, true);
            assert.equal(localStorage.getItem('mp_betaDeepLinking'), 'true');

            localStorage.setItem('mp_betaDeepLinking', 'false');
            const sm = new SettingsManager({ options: { playerState: null } }, {}, null, null);
            assert.equal(sm.settings.betaDeepLinking, true);
            assert.equal(localStorage.getItem('mp_betaDeepLinking'), 'true');

            // SyncManager 合并与本地应用也会自愈历史 betaDeepLinking=false
            const merged = SyncManager.mergeData(
                { settings: { betaDeepLinking: false }, settingTimestamps: { betaDeepLinking: 9999 }, lastModified: 9999, tombstones: { markers: {}, customSeekSteps: {}, videos: {} } },
                { settings: { betaDeepLinking: false }, settingTimestamps: { betaDeepLinking: 9999 }, lastModified: 9999, tombstones: { markers: {}, customSeekSteps: {}, videos: {} } },
                'c1'
            );
            assert.equal(merged.settings.betaDeepLinking, true);
            localStorage.setItem('mp_betaDeepLinking', 'false');
            SyncManager.applyDataToLocal({ settings: { betaDeepLinking: false } }, ps);
            assert.equal(ps.settings.betaDeepLinking, true);
            assert.equal(localStorage.getItem('mp_betaDeepLinking'), 'true');

            // LoopManager 即使遇到传入 false 也照常还原分享试看
            const video = createMockVideo({ duration: 4500 });
            const { lm } = createLoopHarness(video, { settings: { betaDeepLinking: false } });
            assert.equal(lm.hasActiveSharedPreview(), true);
            assert.equal(lm._hasUrlDeepLink, true);
        });

        // UncensoredSwitcher 跳转保留 hash
        let replacedTarget = '';
        navigateToUncensoredUrl(
            {
                location: {
                    hash: '#mp_capsules=xyz123',
                    replace: (u) => { replacedTarget = u; }
                }
            },
            'https://missav.ai/cn/mism-388-uncensored-leak'
        );
        assert.equal(replacedTarget, 'https://missav.ai/cn/mism-388-uncensored-leak#mp_capsules=xyz123');

        // PlayerCore.restoreVideoState 临时倍速不覆盖用户设置，且在 canplay 时保持临时倍速
        await withMockEnv({ href: USER_MISM_388_URL }, async () => {
            localStorage.setItem('mp_preferredPlaybackRate', '1.0');
            const video = createMockVideo({ readyState: 0, duration: 4000, playbackRate: 1.0 });
            const core = new PlayerCore({});
            core.targetVideo = video;
            core.videoState = { currentTime: 50, playbackRate: 1.0 };

            core.restoreVideoState({ skipTimeRestore: true, overridePlaybackRate: 1.5 });
            assert.equal(video.playbackRate, 1.5);
            video.playbackRate = 1.0;
            video.emit('canplay');
            assert.equal(video.playbackRate, 1.5);
            assert.equal(localStorage.getItem('mp_preferredPlaybackRate'), '1.0');
        });

        // 确认 CommentPanel 已清理废弃的未渲染 importedCardHtml / tm-import-deep-link-btn
        const commentPanelSrc = fs.readFileSync(path.join(process.cwd(), 'src/player/controls/CommentPanel.js'), 'utf8');
        assert.equal(commentPanelSrc.includes('importedCardHtml'), false);
        assert.equal(commentPanelSrc.includes('tm-import-deep-link-btn'), false);
    });

    it('6. BottomSheet 独立试看区 UI、番号不一致提醒与单条/退出交互', async () => {
        await withMockEnv({ href: USER_MISM_388_URL }, async () => {
            const video = createMockVideo({ duration: 4500 });
            // 故意以不同番号打开以触发番号冲突提示
            const { lm } = createLoopHarness(video, { videoCode: 'SSIS-001' });

            lm.bottomSheet.open();
            const list = lm.bottomSheet._sheetList;
            const section = list.querySelector('.mp-sheet-shared-section');
            assert.ok(section, 'BottomSheet 顶部应渲染独立分享试看区块');
            assert.ok(section.querySelector('.mp-sheet-shared-mismatch'), '番号不一致时应提示来源番号');
            assert.ok(list.querySelector('.mp-sheet-personal-divider'), '应包含我的片段分隔条');

            // 点击单条 + 保存
            const saveOneBtn = section.querySelector('.mp-sheet-shared-save-btn');
            assert.ok(saveOneBtn);
            saveOneBtn.click();

            assert.equal(lm.tabs.length, 1);
            assert.equal(lm.hasActiveSharedPreview(), false);
            assert.equal(list.querySelector('.mp-sheet-shared-section'), null);
            assert.equal(lm.bottomSheet._sheetCountBadge.textContent, '1');
        });

        // 再测退出按钮
        await withMockEnv({ href: USER_MISM_388_URL }, async () => {
            const video = createMockVideo({ duration: 4500 });
            const { lm } = createLoopHarness(video);
            lm.bottomSheet.open();
            const exitBtn = lm.bottomSheet._sheetList.querySelector('.mp-sheet-shared-exit-btn');
            assert.ok(exitBtn);
            exitBtn.click();
            assert.equal(lm.hasActiveSharedPreview(), false);
            assert.equal(lm.tabs.length, 0);
        });
    });

    it('7. 提前捕获与同页重入：入口锁存 hash 后，重入不再抢跳并保留试看', async () => {
        await withMockEnv({ href: USER_MISM_388_URL }, async ({ win }) => {
            const captured = capturePendingSharedCapsules(win.location);
            assert.ok(captured);
            // hash 在此阶段尚未被清除，以便站点域名重定向器透传
            assert.ok(win.location.hash.includes('mp_capsules='));

            const video = createMockVideo({ duration: 4500 });
            const first = createLoopHarness(video);
            assert.ok(Math.abs(first.lm.getInitialDeepLinkTargetTime() - 2981.665137443) < 0.001);
            // 进入影院后 URL hash 已被清理
            assert.equal(win.location.hash, '');

            // 模拟关闭影院后再点浮钮重新进入（构建新 LoopManager）
            first.lm.cleanup();
            const second = createLoopHarness(video);
            assert.equal(second.lm.hasActiveSharedPreview(), true);
            assert.equal(second.lm.getInitialDeepLinkTargetTime(), null);
        });
    });

    it('8. FloatingButton 自动进影院状态机：缺失导入回归、广告 iframe 不烧锁、空 src 等待水合、后台恢复与重入', async () => {
        // 8a. 验证 FloatingButton.js 显式导入了 Toast 与 __
        const fbSrc = fs.readFileSync(path.join(process.cwd(), 'src/player/ui/FloatingButton.js'), 'utf8');
        assert.ok(fbSrc.includes('Toast'), 'FloatingButton.js 必须导入 Toast');
        assert.ok(fbSrc.includes("from '../../constants/i18n.js'"), 'FloatingButton.js 必须导入 __');

        // 8b. 广告 iframe 先挂载、随后替换为未水合 <video>、再注入 src：应完整等待并成功自动拉起
        await withMockEnv({ href: USER_MISM_388_URL, hasRootHost: false }, async ({ body }) => {
            const adIframe = createMockElement('iframe');
            adIframe.setAttribute('src', 'https://ads.example.com/embed/video-banner');
            body.appendChild(adIframe);

            let initCalls = 0;
            class MockPlayer {
                constructor(opts) {
                    this.opts = opts;
                    this.initialized = false;
                }
                init() {
                    initCalls += 1;
                    this.initialized = true;
                    body.classList.add('tm-player-active');
                    const root = createMockElement('miss-player-root');
                    body.appendChild(root);
                }
            }

            const fb = new FloatingButton({
                autoTriggerTheater: true,
                playerClass: MockPlayer,
                autoTriggerHydrationGraceMs: 400,
                autoTriggerCompleteGraceMs: 400,
                autoTriggerIframeGraceMs: 600,
                autoTriggerMaxWaitMs: 3000
            });
            try {
                fb.init();

                // 150ms 后广告 iframe 被清除，空 <video> 挂载
                await new Promise((r) => setTimeout(r, 150));
                assert.equal(initCalls, 0, '广告 iframe 在宽限期内不应烧锁自动拉起');
                adIframe.remove();
                const video = createMockVideo({ readyState: 0, duration: 4000 });
                body.appendChild(video);
                fb.handleDomMutations();

                // 再过 120ms 仍在等待流 src，此时尚未启动
                await new Promise((r) => setTimeout(r, 120));
                assert.equal(initCalls, 0, '空 src 视频在水合宽限期内应先等待');

                // 注入流 src，紧接着应自动进入影院
                video.src = 'https://cdn.example.com/mism-388/playlist.m3u8';
                video.readyState = 1;
                await new Promise((r) => setTimeout(r, 260));
                assert.equal(initCalls, 1, '视频流就绪后应立即自动拉起影院模式');
                assert.equal(fb._autoTriggered, true);

                // 模拟用户手动退出影院：不应自动弹回
                body.classList.remove('tm-player-active');
                body.querySelector('miss-player-root')?.remove();
                fb.button.style.display = 'flex';
                fb.handleDomMutations();
                await new Promise((r) => setTimeout(r, 320));
                assert.equal(initCalls, 1, '用户退出影院后不应反复自动弹回');

                // 模拟同页粘贴新分享链接：requestAutoTriggerTheater({ resetGuard: true }) 应再次自动拉起
                fb.requestAutoTriggerTheater({ resetGuard: true });
                await new Promise((r) => setTimeout(r, 220));
                assert.equal(initCalls, 2, '同页收到新分享链接应重置守卫并自动拉起影院');
            } finally {
                fb.remove();
            }
        });

        // 8c. 后台标签页打开时延后至切回 visible 再触发，且无视频手动点击弹出 Toast 不抛 ReferenceError
        await withMockEnv({ href: USER_MISM_388_URL, hasRootHost: false, visibilityState: 'hidden' }, async ({ body, doc }) => {
            const video = createMockVideo({ readyState: 2, duration: 4000 });
            video.src = 'https://cdn.example.com/ready.m3u8';
            body.appendChild(video);

            let initCalls = 0;
            class MockPlayer {
                constructor() { this.initialized = false; }
                init() { this.initialized = true; initCalls += 1; }
            }

            const fb = new FloatingButton({
                autoTriggerTheater: true,
                playerClass: MockPlayer
            });
            try {
                fb.init();
                await new Promise((r) => setTimeout(r, 220));
                assert.equal(initCalls, 0, '后台标签页不可见时暂不触发自动拉起');

                doc.visibilityState = 'visible';
                doc.dispatchEvent({ type: 'visibilitychange' });
                await new Promise((r) => setTimeout(r, 220));
                assert.equal(initCalls, 1, '切回前台可见后应自动恢复拉起');

                // 验证无视频时手动点击调用 Toast(__('loadingVideo')) 不会抛出 ReferenceError
                video.remove();
                assert.doesNotThrow(() => fb.handleButtonClick());
            } finally {
                fb.remove();
            }
        });
    });

    it('9. document-start 空 head 容错、sessionStorage 单次接力防失联与 Base64/Query 兼容', async () => {
        // 9a. AdBlocker 在 document.head === null 时不抛错，DOMContentLoaded 后补挂样式
        await withMockEnv({ href: USER_MISM_388_URL, hasHead: false, hasDocumentElement: false, readyState: 'loading' }, async ({ doc, body }) => {
            const ab = new AdBlocker();
            assert.doesNotThrow(() => ab.init(), 'document.head 与 documentElement 为 null 时 AdBlocker 不得崩溃');
            const lateHead = createMockElement('head');
            doc.head = lateHead;
            doc.documentElement = createMockElement('html');
            doc.documentElement.appendChild(lateHead);
            doc.documentElement.appendChild(body);
            doc.dispatchEvent({ type: 'DOMContentLoaded' });
            assert.ok(doc.getElementById('adblock-styles'), 'DOMContentLoaded 后应补挂 adblock 样式');
        });

        // 9b. 无 '=' padding 的 Base64 与 ?mp_capsules= 查询参数兼容
        const rawJson = JSON.stringify({ c: 'MISM-388', s: 1.5, t: [{ t: 'highlight', a: 600, m: 'no-pad' }] });
        const unpaddedB64 = btoa(unescape(encodeURIComponent(rawJson))).replace(/=+$/, '');
        const parsedQuery = parseSharedCapsulesFromHash(`?foo=bar&mp_capsules=${unpaddedB64}`);
        assert.ok(parsedQuery);
        assert.equal(parsedQuery.capsules[0].startTime, 600);
        assert.equal(parsedQuery.capsules[0].comment, 'no-pad');

        // 9c. sessionStorage 60s 单次接力：整页刷新丢 hash 恢复、跨番号不串台、消费后销毁且零 localStorage 写入
        await withMockEnv({ href: USER_MISM_388_URL }, async ({ win }) => {
            const firstCapture = capturePendingSharedCapsules(win.location);
            assert.ok(firstCapture);
            assert.equal(localStorage.getItem('mp_tabs_MISM-388'), null);
            assert.ok(sessionStorage.getItem('__mp_shared_preview_handoff_v1'));

            // 模拟 Cloudflare/登录重载后 URL hash 被剥离，内存会话被清空
            win.__mp_shared_preview_session = null;
            const reloadedSameLoc = { href: 'https://missav.ai/cn/mism-388-uncensored-leak', pathname: '/cn/mism-388-uncensored-leak', search: '', hash: '' };
            const restored = capturePendingSharedCapsules(reloadedSameLoc);
            assert.ok(restored, '同番号页丢失 hash 重载后应在 60s 内通过 sessionStorage 接力恢复');
            assert.equal(restored.videoCode, 'MISM-388');

            // 切换到不同番号影片时不串台恢复
            win.__mp_shared_preview_session = null;
            const otherCodeLoc = { href: 'https://missav.ai/cn/ssis-001', pathname: '/cn/ssis-001', search: '', hash: '' };
            assert.equal(capturePendingSharedCapsules(otherCodeLoc), null, '不同番号页面不得恢复旧影片试看接力');

            // 消费后再次刷新不再弹出
            consumeSharedCapsulesHandoff();
            assert.equal(capturePendingSharedCapsules(reloadedSameLoc), null, '消费接力记录后刷新不再重复触发');
            dismissSharedCapsulesSession();
            assert.equal(sessionStorage.getItem('__mp_shared_preview_handoff_v1'), null);
        });
    });

    it('10. 影院已开启时同页收到 mp_shared_capsules_arrived 事件应热装载新片段并跳转起播位与倍速', async () => {
        await withMockEnv({ href: 'https://missav.ai/cn/mism-388-uncensored-leak' }, async ({ win, toasts }) => {
            localStorage.setItem('mp_tabs_MISM-388', JSON.stringify([
                { id: 'mine_1', type: 'highlight', startTime: 120, comment: 'own' }
            ]));
            const video = createMockVideo({ readyState: 2, duration: 5000, currentTime: 80, playbackRate: 1.0 });
            const { lm, sharedPreviewBar, playbackController } = createLoopHarness(video);

            assert.equal(lm.hasActiveSharedPreview(), false);
            assert.equal(lm.viewScope, 'personal');

            // 模拟用户在影院激活状态粘贴了分享链接
            win.location.href = USER_MISM_388_URL;
            const incoming = capturePendingSharedCapsules(win.location);
            assert.ok(incoming);
            win.dispatchEvent(new CustomEvent('mp_shared_capsules_arrived', { detail: incoming }));

            assert.equal(lm.hasActiveSharedPreview(), true);
            assert.equal(lm.viewScope, 'shared');
            assert.ok(Math.abs(video.currentTime - 2981.665137443) < 0.001, '热装载后应跳转至首个分享片段起点');
            assert.equal(video.playbackRate, 1.5, '热装载后应应用分享链接推荐倍速');
            assert.equal(playbackController.getLastSyncedRate(), 1.5);
            assert.equal(sharedPreviewBar.classList.contains('is-hidden'), false);
            assert.equal(win.location.hash, '', '热装载完成后应清理 URL hash');
            assert.ok(toasts.length >= 1, '热装载后应弹出试看提示');
            lm.cleanup();
        });
    });

    it('11. Stay 晚注入宿主擦除 Hash 后四层恢复与防复活守卫（Page World / Isolated World / Nav Timing）', async () => {
        const rawCapsulesParam = USER_MISM_388_URL.split('#')[1];

        // 11a. Page World 直接恢复：模拟 MissAV 内联脚本已擦除 location.hash，仅残留 window.hash / unsafeWindow.hash
        await withMockEnv({ href: 'https://missav.ai/cn/mism-388-uncensored-leak' }, async ({ win }) => {
            win.hash = rawCapsulesParam;
            const prevUnsafe = Object.getOwnPropertyDescriptor(globalThis, 'unsafeWindow');
            Object.defineProperty(globalThis, 'unsafeWindow', { value: { hash: rawCapsulesParam }, configurable: true });
            try {
                const captured = capturePendingSharedCapsules();
                assert.ok(captured, 'location.hash 被 MissAV 擦除后应从 window.hash/unsafeWindow.hash 恢复');
                assert.equal(captured.videoCode, 'MISM-388');
                assert.equal(hasDeepLinkEnabled(), true);

                // 进入 LoopManager 后再退出试看，验证不会从残留 window.hash 诈尸复活
                const video = createMockVideo({ duration: 5000 });
                const { lm } = createLoopHarness(video);
                assert.equal(lm.hasActiveSharedPreview(), true);
                lm.dismissSharedPreview();
                assert.equal(lm.hasActiveSharedPreview(), false);
                lm.cleanup();

                // 模拟关闭影院后再次重入（不携带新 hash）
                assert.equal(capturePendingSharedCapsules(), null, '退出试看后不得从页面残留 window.hash 复活');
                const second = createLoopHarness(video);
                assert.equal(second.lm.hasActiveSharedPreview(), false);
                second.lm.cleanup();
            } finally {
                if (prevUnsafe) Object.defineProperty(globalThis, 'unsafeWindow', prevUnsafe);
                else delete globalThis.unsafeWindow;
            }
        });

        // 11b. Isolated World 穿透恢复：win.hash 与 unsafeWindow 均不可见，通过同步 <script> 读取页面主世界 window.hash
        await withMockEnv({ href: 'https://missav.ai/cn/mism-388-uncensored-leak' }, async ({ win, doc, head }) => {
            const origAppend = head.appendChild.bind(head);
            let scriptExecuted = false;
            head.appendChild = (child) => {
                const res = origAppend(child);
                if (child?.tagName === 'SCRIPT' && String(child.textContent || '').includes('window.hash')) {
                    scriptExecuted = true;
                    doc.documentElement.setAttribute('data-mp-recovered-hash', rawCapsulesParam);
                }
                return res;
            };

            const recovered = capturePendingSharedCapsules();
            assert.equal(scriptExecuted, true, 'Isolated World 应注入同步探针脚本读取页面主世界 window.hash');
            assert.ok(recovered, '应成功通过 DOM 临时属性桥接恢复试看载荷');
            assert.equal(recovered.videoCode, 'MISM-388');
            assert.equal(doc.documentElement.getAttribute('data-mp-recovered-hash'), null, '读取后必须立即清理临时 DOM 属性');

            // 退出试看后旧主世界 hash 不会复活，但用户主动在地址栏粘贴同一链接仍可激活
            dismissSharedCapsulesSession();
            assert.equal(capturePendingSharedCapsules(), null, '退出后 Isolated 桥接不得复活已消费试看');
            win.location.href = USER_MISM_388_URL;
            const pastedAgain = capturePendingSharedCapsules(win.location);
            assert.ok(pastedAgain, '用户主动在地址栏重贴同一分享链接必须继续生效');
        });

        // 11c. Navigation Timing 兜底恢复
        await withMockEnv({ href: 'https://missav.ai/cn/mism-388-uncensored-leak' }, async () => {
            const prevPerf = Object.getOwnPropertyDescriptor(globalThis, 'performance');
            Object.defineProperty(globalThis, 'performance', {
                value: {
                    getEntriesByType(type) {
                        return type === 'navigation' ? [{ name: USER_MISM_388_URL }] : [];
                    }
                },
                configurable: true
            });
            try {
                const recovered = capturePendingSharedCapsules();
                assert.ok(recovered, '当 location.hash 与 window.hash 均不可用时应从 navigation entry 恢复');
                assert.equal(recovered.videoCode, 'MISM-388');
            } finally {
                if (prevPerf) Object.defineProperty(globalThis, 'performance', prevPerf);
                else delete globalThis.performance;
            }
        });
    });
});
