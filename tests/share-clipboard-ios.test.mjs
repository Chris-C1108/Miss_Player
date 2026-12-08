import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { registerHooks } from 'node:module';
import parser from '@babel/parser';

// 拦截 .css / .css?inline 导入以便在纯 Node ESM 中直接测试 UI 组件逻辑
if (typeof registerHooks === 'function') {
    registerHooks({
        load(url, context, nextLoad) {
            if (url.includes('.css')) {
                return { format: 'module', shortCircuit: true, source: 'export default "";' };
            }
            return nextLoad(url, context);
        }
    });
}

// 初始化最小化本地存储桩，避免导入模块时触发浏览器 API 警告
const _storageMap = new Map();
if (!globalThis.localStorage) {
    globalThis.localStorage = {
        getItem: (k) => (_storageMap.has(k) ? _storageMap.get(k) : null),
        setItem: (k, v) => _storageMap.set(k, String(v)),
        removeItem: (k) => _storageMap.delete(k),
        clear: () => _storageMap.clear()
    };
}

const {
    copyToClipboard,
    copyViaExecCommand,
    isIOSWebKit
} = await import('../src/utils/clipboard.js');
const { logger } = await import('../src/utils/logger.js');
const { MarkerBottomSheet } = await import('../src/player/managers/MarkerBottomSheet.js');
const { UISurfaceMachine } = await import('../src/player/state/UISurfaceMachine.js');
const { __, _f } = await import('../src/constants/i18n.js');

const IOS_SAFARI_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';
const DESKTOP_CHROME_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

function createMockElement(tag = 'div', initialClass = '') {
    const classes = new Set(String(initialClass).split(/\s+/).filter(Boolean));
    const attrs = new Map();
    const listeners = new Map();

    const el = {
        tagName: String(tag).toUpperCase(),
        nodeType: 1,
        children: [],
        parentNode: null,
        isConnected: true,
        style: {},
        dataset: {},
        value: '',
        readOnly: false,
        contentEditable: 'inherit',
        _innerHTML: '',
        _focused: false,
        _selected: false,
        _selectionRange: null,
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
        get className() {
            return Array.from(classes).join(' ');
        },
        set className(val) {
            classes.clear();
            String(val || '').split(/\s+/).filter(Boolean).forEach((n) => classes.add(n));
        },
        get innerHTML() {
            return el._innerHTML;
        },
        set innerHTML(html) {
            el._innerHTML = String(html || '');
            parseHtmlInto(el, el._innerHTML);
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
        querySelector(sel) {
            const cls = String(sel).startsWith('.') ? String(sel).slice(1) : null;
            for (const child of el.children) {
                if (cls ? child.classList?.contains(cls) : child.tagName?.toLowerCase() === sel.toLowerCase()) {
                    return child;
                }
                const nested = child.querySelector?.(sel);
                if (nested) return nested;
            }
            return null;
        },
        focus() {
            el._focused = true;
            if (globalThis.document) globalThis.document.activeElement = el;
        },
        blur() {
            el._focused = false;
            if (globalThis.document && globalThis.document.activeElement === el) {
                globalThis.document.activeElement = globalThis.document.body || null;
            }
        },
        select() {
            el._selected = true;
        },
        setSelectionRange(start, end) {
            el._selectionRange = [start, end];
        },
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
                propagationStopped: false,
                preventDefault() { this.defaultPrevented = true; },
                stopPropagation() { this.propagationStopped = true; },
                composedPath() { return [this.target, el]; },
                ...extra
            };
            for (const fn of (listeners.get(type) || [])) {
                fn(evt);
            }
            return evt;
        },
        click() {
            return el.dispatch('click', { target: el });
        }
    };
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
            if (/\breadonly\b/i.test(attrsStr)) node.readOnly = true;
            stack[stack.length - 1].appendChild(node);
            if (!/\/\s*$/.test(attrsStr) && tag !== 'input' && tag !== 'br' && tag !== 'img') {
                stack.push(node);
            }
        }
    }
}

async function withMockBrowserEnv(config, fn) {
    const prevNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    const prevWin = Object.getOwnPropertyDescriptor(globalThis, 'window');
    const prevDoc = Object.getOwnPropertyDescriptor(globalThis, 'document');
    const prevGmSync = Object.getOwnPropertyDescriptor(globalThis, 'GM_setClipboard');
    const prevGmObj = Object.getOwnPropertyDescriptor(globalThis, 'GM');
    const prevRaf = Object.getOwnPropertyDescriptor(globalThis, 'requestAnimationFrame');
    const prevClipboardItem = Object.getOwnPropertyDescriptor(globalThis, 'ClipboardItem');

    const body = createMockElement('body');
    const docEl = createMockElement('html');
    const selectionState = {
        ranges: [],
        get rangeCount() { return this.ranges.length; },
        getRangeAt(i) { return this.ranges[i]; },
        removeAllRanges() { this.ranges = []; },
        addRange(r) { this.ranges.push(r); }
    };

    const doc = {
        body,
        documentElement: docEl,
        activeElement: body,
        createElement: (tag) => createMockElement(tag),
        createRange: () => ({
            selectedNode: null,
            selectNodeContents(node) { this.selectedNode = node; }
        }),
        querySelector: (sel) => config.querySelector?.(sel) ?? null,
        querySelectorAll: () => [],
        addEventListener() {},
        removeEventListener() {},
        execCommand: config.execCommand || (() => false)
    };

    const win = {
        isSecureContext: config.isSecureContext ?? true,
        location: { href: 'https://missav.ai/dm1/zh/abc-123', pathname: '/dm1/zh/abc-123' },
        getSelection: () => selectionState,
        addEventListener() {},
        removeEventListener() {},
        ...(config.windowExtra || {})
    };

    const nav = {
        userAgent: config.userAgent ?? IOS_SAFARI_UA,
        platform: config.platform ?? 'iPhone',
        maxTouchPoints: config.maxTouchPoints ?? 5,
        clipboard: config.clipboard,
        share: config.share
    };

    Object.defineProperty(globalThis, 'navigator', { value: nav, configurable: true, writable: true });
    Object.defineProperty(globalThis, 'window', { value: win, configurable: true, writable: true });
    Object.defineProperty(globalThis, 'document', { value: doc, configurable: true, writable: true });
    Object.defineProperty(globalThis, 'requestAnimationFrame', { value: (cb) => { cb(); return 0; }, configurable: true, writable: true });

    if (config.GM_setClipboard !== undefined) {
        Object.defineProperty(globalThis, 'GM_setClipboard', { value: config.GM_setClipboard, configurable: true, writable: true });
    } else {
        delete globalThis.GM_setClipboard;
    }

    if (config.GM !== undefined) {
        Object.defineProperty(globalThis, 'GM', { value: config.GM, configurable: true, writable: true });
    } else {
        delete globalThis.GM;
    }

    if (config.ClipboardItem !== undefined) {
        Object.defineProperty(globalThis, 'ClipboardItem', { value: config.ClipboardItem, configurable: true, writable: true });
    } else {
        delete globalThis.ClipboardItem;
    }

    try {
        return await fn({ doc, win, nav, body, selectionState });
    } finally {
        const restoreProp = (key, desc) => {
            if (desc) Object.defineProperty(globalThis, key, desc);
            else delete globalThis[key];
        };
        restoreProp('navigator', prevNav);
        restoreProp('window', prevWin);
        restoreProp('document', prevDoc);
        restoreProp('GM_setClipboard', prevGmSync);
        restoreProp('GM', prevGmObj);
        restoreProp('requestAnimationFrame', prevRaf);
        restoreProp('ClipboardItem', prevClipboardItem);
    }
}

describe('iOS Safari Clipboard & MarkerBottomSheet Share Flow', () => {
    it('1. iPhone Safari HTTPS + 空壳 GM_setClipboard 场景：优先调用 navigator.clipboard.writeText，不误短路假成功', async () => {
        let gmCalled = false;
        let clipboardWritten = null;

        await withMockBrowserEnv({
            userAgent: IOS_SAFARI_UA,
            isSecureContext: true,
            GM_setClipboard: () => {
                gmCalled = true;
                return undefined;
            },
            clipboard: {
                writeText: async (txt) => {
                    clipboardWritten = txt;
                }
            }
        }, async () => {
            assert.equal(isIOSWebKit(), true);
            const ok = await copyToClipboard('https://missav.ai/abc-123#mp_capsules=test');
            assert.equal(ok, true);
            assert.equal(clipboardWritten, 'https://missav.ai/abc-123#mp_capsules=test');
            assert.equal(gmCalled, false, '不应先调用空壳 GM_setClipboard 造成假成功短路');
        });
    });

    it('2. iPhone Safari writeText 拒答 / HTTP 场景：严格 readonly + Range + setSelectionRange + execCommand（挂载至 dialog[open]）', async () => {
        const openDialog = createMockElement('dialog');
        openDialog.setAttribute('open', '');
        const appendedParents = [];
        const origAppend = openDialog.appendChild.bind(openDialog);
        openDialog.appendChild = (child) => {
            appendedParents.push({
                parent: openDialog,
                tag: child.tagName,
                fontSize: child.style.fontSize,
                left: child.style.left,
                opacity: child.style.opacity,
                readOnly: child.readOnly,
                readonlyAttr: child.getAttribute('readonly')
            });
            return origAppend(child);
        };

        let execAttempts = 0;
        let rangeSelectedNode = null;
        let capturedSelectionRange = null;
        let readOnlyWhenExec = null;
        let focusedWhenExec = null;

        await withMockBrowserEnv({
            userAgent: IOS_SAFARI_UA,
            isSecureContext: true,
            clipboard: {
                writeText: async () => {
                    throw new Error('NotAllowedError');
                }
            },
            querySelector: (sel) => (sel === 'dialog[open]' ? openDialog : null),
            execCommand: (cmd) => {
                if (cmd !== 'copy') return false;
                execAttempts += 1;
                const ta = openDialog.children.find((c) => c.tagName === 'TEXTAREA');
                if (ta) {
                    capturedSelectionRange = ta._selectionRange;
                    readOnlyWhenExec = ta.readOnly;
                    focusedWhenExec = ta._focused;
                }
                return true;
            }
        }, async ({ doc, body, selectionState }) => {
            const origCreateRange = doc.createRange;
            doc.createRange = () => {
                const r = origCreateRange();
                const origSelect = r.selectNodeContents.bind(r);
                r.selectNodeContents = (node) => {
                    rangeSelectedNode = node;
                    origSelect(node);
                };
                return r;
            };

            const ok = await copyToClipboard('https://missav.ai/abc-123#mp_capsules=fallback');
            assert.equal(ok, true);
            assert.equal(execAttempts, 1);
            assert.equal(body.children.length, 0, '存在 dialog[open] 时不应挂载到 inert 的 document.body');
            assert.equal(appendedParents.length, 1);
            assert.equal(appendedParents[0].fontSize, '16px');
            assert.equal(appendedParents[0].left, '-9999px');
            assert.equal(appendedParents[0].opacity, '0');
            assert.equal(appendedParents[0].readOnly, true);
            assert.equal(appendedParents[0].readonlyAttr, '');
            assert.equal(readOnlyWhenExec, true, 'iOS 下必须保持 readonly 防止软键盘闪烁');
            assert.equal(focusedWhenExec, false, 'iOS 下不应调用 focus() 避免拉起软键盘');
            assert.ok(rangeSelectedNode && rangeSelectedNode.tagName === 'TEXTAREA', 'iOS 应通过 Range.selectNodeContents 选中 textarea');
            assert.deepEqual(capturedSelectionRange, [0, 'https://missav.ai/abc-123#mp_capsules=fallback'.length]);
            assert.equal(openDialog.children.length, 0, '复制完成后应清理临时 textarea');
            assert.equal(selectionState.rangeCount, 0, '复制完成后应清理/还原选区');
        });

        // HTTP 非安全上下文下，若 execCommand 失败，iOS 不应把 readOnly 改为 false 或二次聚焦拉起软键盘
        let httpExecCalls = 0;
        let sawMutableOrFocus = false;
        await withMockBrowserEnv({
            userAgent: IOS_SAFARI_UA,
            isSecureContext: false,
            clipboard: {
                writeText: async () => {
                    throw new Error('Should not run on insecure context');
                }
            },
            execCommand: () => {
                httpExecCalls += 1;
                return false;
            }
        }, async ({ doc, body }) => {
            const origCreateEl = doc.createElement.bind(doc);
            doc.createElement = (tag) => {
                const el = origCreateEl(tag);
                const origFocus = el.focus.bind(el);
                el.focus = () => {
                    sawMutableOrFocus = true;
                    origFocus();
                };
                return el;
            };
            const ok = copyViaExecCommand('http://192.168.1.10/video');
            const leftover = body.children.find((c) => c.tagName === 'TEXTAREA');
            assert.equal(ok, false);
            assert.equal(httpExecCalls, 1, 'iOS execCommand 失败应直接返回 false，不进行会触发键盘的二次聚焦重试');
            assert.equal(sawMutableOrFocus, false);
            assert.equal(leftover, undefined);
        });
    });

    it('3. iPhone Safari 所有静默 API 失败 + 空壳 GM_setClipboard：诚实返回 false', async () => {
        let gmCalled = false;

        await withMockBrowserEnv({
            userAgent: IOS_SAFARI_UA,
            isSecureContext: true,
            GM_setClipboard: () => {
                gmCalled = true;
                return undefined;
            },
            clipboard: {
                writeText: async () => {
                    throw new Error('NotAllowedError');
                }
            },
            execCommand: () => false
        }, async () => {
            const ok = await copyToClipboard('blocked-text');
            assert.equal(gmCalled, true);
            assert.equal(ok, false, 'iOS 下空壳 GM_setClipboard 不得伪造成功');
        });
    });

    it('4. iPhone Safari Promise 型 GM_setClipboard 与 iPadOS 桌面 UA 识别', async () => {
        // Promise.resolve(false) / reject -> false
        await withMockBrowserEnv({
            userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15',
            platform: 'MacIntel',
            maxTouchPoints: 5,
            isSecureContext: true,
            clipboard: { writeText: async () => { throw new Error('blocked'); } },
            execCommand: () => false,
            GM_setClipboard: async () => false
        }, async () => {
            assert.equal(isIOSWebKit(), true, 'iPadOS 桌面模式应被识别为 iOS WebKit');
            assert.equal(await copyToClipboard('ipad-false'), false);
        });

        await withMockBrowserEnv({
            userAgent: IOS_SAFARI_UA,
            isSecureContext: true,
            clipboard: { writeText: async () => { throw new Error('blocked'); } },
            execCommand: () => false,
            GM_setClipboard: async () => { throw new Error('denied'); }
        }, async () => {
            assert.equal(await copyToClipboard('ipad-reject'), false);
        });

        // Promise.resolve(true) -> true
        await withMockBrowserEnv({
            userAgent: IOS_SAFARI_UA,
            isSecureContext: true,
            clipboard: { writeText: async () => { throw new Error('blocked'); } },
            execCommand: () => false,
            GM_setClipboard: async () => true
        }, async () => {
            assert.equal(await copyToClipboard('ipad-true'), true);
        });
    });

    it('5. 桌面非 iOS HTTP 场景：保留 GM_setClipboard 同步兜底能力并返回 true', async () => {
        let gmReceived = null;
        let execCalled = false;

        await withMockBrowserEnv({
            userAgent: DESKTOP_CHROME_UA,
            platform: 'MacIntel',
            maxTouchPoints: 0,
            isSecureContext: false,
            GM_setClipboard: (txt) => {
                gmReceived = txt;
            },
            execCommand: () => {
                execCalled = true;
                return false;
            }
        }, async () => {
            assert.equal(isIOSWebKit(), false);
            const ok = await copyToClipboard('http://localhost:8900/watch/ABC-123');
            assert.equal(ok, true);
            assert.equal(gmReceived, 'http://localhost:8900/watch/ABC-123');
            assert.equal(execCalled, false);
        });
    });

    it('6. MarkerBottomSheet._showShareModal：卡片包裹、输入失焦、等待复制与无手动选中框失败提示', async () => {
        const sheetSrc = fs.readFileSync('src/player/managers/MarkerBottomSheet.js', 'utf8');
        assert.ok(sheetSrc.includes('tm-custom-modal-content mp-sheet-share-modal'), '分享弹窗必须包裹 .tm-custom-modal-content');
        assert.ok(sheetSrc.includes('await copyToClipboard(text)'), '分享按钮必须等待 copyToClipboard 真实结果后再关闭弹窗');
        assert.equal(sheetSrc.includes('mp-sheet-share-fallback'), false, '不应保留手动选中文字拷贝兜底框');

        // Case A: 复制成功 —— 必须先 await 完成，再弹成功 Toast 并关闭弹窗
        {
            const toasts = [];
            let resolveCopy;
            const copyPromise = new Promise((resolve) => { resolveCopy = resolve; });

            const playerContainer = createMockElement('div', 'tm-player-container');
            const shadowRoot = {
                querySelector: (sel) => (sel === '.tm-player-container' ? playerContainer : null)
            };
            const shadowHost = { shadowRoot };

            const sheetPanel = createMockElement('div', 'tm-bottom-sheet-panel');
            const noteInput = createMockElement('input', 'tm-sheet-item-comment-input');
            let blurred = false;
            noteInput.blur = () => { blurred = true; };
            sheetPanel.appendChild(noteInput);
            sheetPanel.getRootNode = () => ({ activeElement: noteInput });

            await withMockBrowserEnv({
                userAgent: IOS_SAFARI_UA,
                isSecureContext: true,
                windowExtra: {
                    __missPlayerUIManager: {
                        showRollingToast: (msg, duration, type) => toasts.push({ msg, duration, type })
                    }
                },
                clipboard: {
                    writeText: () => copyPromise
                },
                querySelector: (sel) => {
                    if (sel === 'miss-player-root') return shadowHost;
                    if (sel === '.tm-player-container') return playerContainer;
                    return null;
                }
            }, async ({ doc }) => {
                doc.activeElement = noteInput;
                const machine = new UISurfaceMachine({ uiElements: { playerContainer } });
                machine.init();

                const sheet = new MarkerBottomSheet({
                    videoCode: 'ABC-123',
                    tabs: [],
                    targetVideo: { playbackRate: 1.5, poster: '' }
                });
                sheet._sheetPanel = sheetPanel;

                sheet._showShareModal([{ id: 't1', type: 'highlight', startTime: 65, endTime: null, comment: '高光时刻' }]);

                assert.equal(blurred, true, '打开分享弹窗前必须先 blur 底栏内的活跃输入框以收起 iOS 键盘');

                const modal = playerContainer.querySelector('.tm-custom-modal-overlay');
                assert.ok(modal, '应创建分享弹窗');
                assert.ok(modal.querySelector('.tm-custom-modal-content'), '弹窗内部必须存在 .tm-custom-modal-content 卡片');
                assert.equal(modal.querySelector('.mp-sheet-share-fallback'), null, '弹窗内不应存在手动选中拷贝容器');

                const urlBtn = modal.querySelector('.tm-custom-modal-copy-url-btn');
                urlBtn.click();

                // Promise 尚未完成时，严禁提前关闭弹窗或误报成功 Toast
                assert.equal(modal.classList.contains('active'), true, '异步剪贴板未落盘前不得提前关闭弹窗');
                assert.equal(toasts.length, 0, '异步剪贴板未落盘前不得提前弹出成功 Toast');

                resolveCopy();
                await new Promise((r) => setTimeout(r, 0));

                assert.equal(modal.classList.contains('active'), false, '复制确认成功后应关闭弹窗');
                assert.equal(toasts.length, 1);
                assert.equal(toasts[0].msg, __('markerDeepLinkCopied'));
                assert.equal(toasts[0].type, 'success');

                machine.cleanup();
            });
        }

        // Case B: 复制失败 —— 保持弹窗打开并弹出 copyFailedToast（type === 'error'），绝不误报成功
        {
            const toasts = [];
            const playerContainer = createMockElement('div', 'tm-player-container');
            const shadowRoot = {
                querySelector: (sel) => (sel === '.tm-player-container' ? playerContainer : null)
            };
            const shadowHost = { shadowRoot };

            await withMockBrowserEnv({
                userAgent: IOS_SAFARI_UA,
                isSecureContext: true,
                windowExtra: {
                    __missPlayerUIManager: {
                        showRollingToast: (msg, duration, type) => toasts.push({ msg, duration, type })
                    }
                },
                clipboard: {
                    writeText: async () => { throw new Error('NotAllowedError'); }
                },
                execCommand: () => false,
                GM_setClipboard: () => undefined,
                querySelector: (sel) => {
                    if (sel === 'miss-player-root') return shadowHost;
                    if (sel === '.tm-player-container') return playerContainer;
                    return null;
                }
            }, async () => {
                const machine = new UISurfaceMachine({ uiElements: { playerContainer } });
                machine.init();

                const sheet = new MarkerBottomSheet({
                    videoCode: 'XYZ-888',
                    tabs: [],
                    targetVideo: { playbackRate: 1.0, poster: '' }
                });

                sheet._showShareModal([{ id: 't1', type: 'interval', startTime: 10, endTime: 25, comment: '片段A' }]);

                const modal = playerContainer.querySelector('.tm-custom-modal-overlay');
                const mdBtn = modal.querySelector('.tm-custom-modal-copy-md-btn');
                assert.equal(modal.querySelector('.mp-sheet-share-fallback'), null);

                mdBtn.click();
                await new Promise((r) => setTimeout(r, 0));

                assert.equal(modal.classList.contains('active'), true, '复制失败时必须保持弹窗打开');
                assert.equal(toasts.length, 1);
                assert.equal(toasts[0].msg, __('copyFailedToast'));
                assert.equal(toasts[0].type, 'error');

                machine.cleanup();
            });
        }
    });

    it('7. iPhone Safari Promise<string> 场景：同步栈内 ClipboardItem(Promise) 传递及降级兜底', async () => {
        class MockClipboardItem {
            constructor(data) {
                this.data = data;
            }
        }

        // 7a. 支持 ClipboardItem + navigator.clipboard.write：必须在 Promise resolve 前同步调用 write([item])
        let resolveText;
        const pendingText = new Promise((resolve) => { resolveText = resolve; });
        let writtenItems = null;
        let writeCalledBeforeResolve = false;

        await withMockBrowserEnv({
            userAgent: IOS_SAFARI_UA,
            isSecureContext: true,
            ClipboardItem: MockClipboardItem,
            clipboard: {
                write: async (items) => {
                    writtenItems = items;
                    const blob = await items[0].data['text/plain'];
                    return blob;
                }
            }
        }, async () => {
            const copyTask = copyToClipboard(pendingText);
            // 同步执行栈检查：clipboard.write 必须已被调用，抢占 User Activation
            writeCalledBeforeResolve = Array.isArray(writtenItems) && writtenItems.length === 1;
            assert.equal(writeCalledBeforeResolve, true, 'ClipboardItem 必须在同步栈内立即传给 navigator.clipboard.write');

            resolveText('https://missav.ai/async-share#mp_capsules=xyz');
            const ok = await copyTask;
            assert.equal(ok, true);
            const blob = await writtenItems[0].data['text/plain'];
            assert.equal(blob.type, 'text/plain');
            assert.equal(await blob.text(), 'https://missav.ai/async-share#mp_capsules=xyz');
        });

        // 7b. 低版本 Safari 对 ClipboardItem(Promise) 抛错：等待 Promise 解析后降级走 copyViaExecCommand
        let fallbackCopiedRange = null;
        let execCalled = false;
        await withMockBrowserEnv({
            userAgent: IOS_SAFARI_UA,
            isSecureContext: true,
            ClipboardItem: MockClipboardItem,
            clipboard: {
                write: async () => {
                    throw new Error('ClipboardItem Promise unsupported');
                }
            },
            execCommand: (cmd) => {
                if (cmd !== 'copy') return false;
                execCalled = true;
                const ta = globalThis.document.body.children.find((c) => c.tagName === 'TEXTAREA');
                if (ta) fallbackCopiedRange = [ta.value, ta._selectionRange];
                return true;
            }
        }, async () => {
            const ok = await copyToClipboard(Promise.resolve('https://missav.ai/legacy-fallback'));
            assert.equal(ok, true);
            assert.equal(execCalled, true);
            assert.deepEqual(fallbackCopiedRange, [
                'https://missav.ai/legacy-fallback',
                [0, 'https://missav.ai/legacy-fallback'.length]
            ]);
        });
    });

    it('8. 全项目剪贴板单一入口、零手动选区兜底及 logger.copyLogs 统一路径校验', async () => {
        const collectJsFiles = (dir) => {
            const list = [];
            for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
                const full = path.join(dir, entry.name);
                if (entry.isDirectory()) list.push(...collectJsFiles(full));
                else if (entry.name.endsWith('.js')) list.push(full);
            }
            return list;
        };

        const stripComments = (source) => {
            const ast = parser.parse(source, { sourceType: 'unambiguous', plugins: ['topLevelAwait'] });
            const comments = Array.isArray(ast.comments) ? ast.comments : [];
            let out = '';
            let cursor = 0;
            for (const c of comments) {
                if (typeof c.start === 'number' && typeof c.end === 'number' && c.start >= cursor) {
                    out += source.slice(cursor, c.start) + ' ';
                    cursor = c.end;
                }
            }
            out += source.slice(cursor);
            return out;
        };

        const forbidden = [
            /\bGM_setClipboard\b/,
            /\bGM\s*\??\.\s*setClipboard\b/,
            /\bnavigator\s*\??\.\s*clipboard\s*\??\.\s*write(?:Text)?\b/,
            /\bexecCommand\s*\(\s*['"]copy['"]\s*\)/
        ];

        for (const file of collectJsFiles(path.resolve('src'))) {
            const rel = path.relative(process.cwd(), file).replace(/\\/g, '/');
            if (rel === 'src/utils/clipboard.js') continue;
            const stripped = stripComments(fs.readFileSync(file, 'utf8'));
            for (const re of forbidden) {
                assert.equal(re.test(stripped), false, `${rel} 不得绕开 copyToClipboard 直接调用底层剪贴板 (${re})`);
            }
        }

        // 校验 MarkerBottomSheet / PeachStreamHUD / ViewportDebugHUD 已移除手动选区兜底与独立系统拷贝按钮
        for (const rel of [
            'src/player/managers/MarkerBottomSheet.js',
            'src/player/ui/PeachStreamHUD.js',
            'src/player/ui/ViewportDebugHUD.js'
        ]) {
            const src = fs.readFileSync(rel, 'utf8');
            for (const token of ['_showExportTextarea', 'tm-hud-export-wrap', 'mp-sheet-share-fallback', 'triggerNativeShareCopy']) {
                assert.equal(src.includes(token), false, `${rel} 不应再残留手动选中拷贝代码: ${token}`);
            }
        }

        // 验证 logger.copyLogs 走统一 copyToClipboard：iOS 空壳 GM_setClipboard 不短路假成功，且 writeText 成功返回 Promise<true>
        await withMockBrowserEnv({
            userAgent: IOS_SAFARI_UA,
            isSecureContext: true,
            windowExtra: {
                missPlayerLogs: [{ time: '12:00:00', level: 'info', msg: 'javlib probe ok' }]
            },
            GM_setClipboard: () => undefined,
            clipboard: {
                writeText: async () => { throw new Error('blocked'); }
            },
            execCommand: () => false
        }, async () => {
            const ok = await logger.copyLogs(['javlib']);
            assert.equal(ok, false, 'iOS 下 logger.copyLogs 遇空壳 GM_setClipboard 且原生失败时应诚实返回 false');
        });

        let capturedLogText = null;
        await withMockBrowserEnv({
            userAgent: IOS_SAFARI_UA,
            isSecureContext: true,
            windowExtra: {
                missPlayerLogs: [{ time: '12:00:01', level: 'info', msg: 'jable ok' }]
            },
            GM_setClipboard: () => undefined,
            clipboard: {
                writeText: async (t) => { capturedLogText = t; }
            }
        }, async () => {
            const ok = await logger.copyLogs(['jable']);
            assert.equal(ok, true);
            assert.ok(capturedLogText && capturedLogText.includes('jable ok'));
        });
    });
});
