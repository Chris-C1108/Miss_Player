import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { registerHooks } from 'node:module';

registerHooks({
    resolve(specifier, context, nextResolve) {
        if ((specifier.startsWith('./') || specifier.startsWith('../')) && !path.extname(specifier.split('?')[0]) && context.parentURL) {
            const parentDir = path.dirname(fileURLToPath(context.parentURL));
            const candidate = path.resolve(parentDir, specifier);
            if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory() && fs.existsSync(path.join(candidate, 'index.js'))) {
                return { shortCircuit: true, url: pathToFileURL(path.join(candidate, 'index.js')).href };
            }
        }
        return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
        if (url.split('?')[0].endsWith('.css')) {
            return { format: 'module', shortCircuit: true, source: 'export default "";' };
        }
        return nextLoad(url, context);
    }
});

class FakeClassList {
    constructor() {
        this.set = new Set();
    }
    add(...names) {
        names.forEach((n) => this.set.add(n));
    }
    remove(...names) {
        names.forEach((n) => this.set.delete(n));
    }
    toggle(name, force) {
        const next = force === undefined ? !this.set.has(name) : Boolean(force);
        if (next) this.set.add(name);
        else this.set.delete(name);
        return next;
    }
    contains(name) {
        return this.set.has(name);
    }
}

class FakeElement {
    constructor(tag = 'div') {
        this.tagName = String(tag).toUpperCase();
        this.children = [];
        this.parentNode = null;
        this.classList = new FakeClassList();
        this.style = {
            setProperty(name, value) {
                this[name] = value;
            },
            removeProperty(name) {
                delete this[name];
            }
        };
        this.dataset = {};
        this.attributes = {};
        this.textContent = '';
        this.innerHTML = '';
        this._listeners = {};
        this.offsetWidth = 393;
        this.offsetHeight = 418;
        this._rect = { left: 0, top: 0, width: 393, height: 418, right: 393, bottom: 418 };
    }
    set className(value) {
        this._className = value;
        this.classList = new FakeClassList();
        String(value || '').split(/\s+/).filter(Boolean).forEach((n) => this.classList.add(n));
    }
    get className() {
        return this._className || '';
    }
    get parentElement() {
        return this.parentNode;
    }
    set innerHTML(html) {
        this._innerHTML = html;
        if (html && html.includes('tm-video-minimap-viewport')) {
            const vp = new FakeElement('div');
            vp.className = 'tm-video-minimap-viewport';
            this.children = [vp];
            vp.parentNode = this;
            this._viewportEl = vp;
        } else if (html && html.includes('tm-comment-nav-bar')) {
            this.children = [];
            const mk = (tag, cls) => {
                const el = new FakeElement(tag);
                el.className = cls;
                return el;
            };
            const navBar = mk('div', 'tm-comment-nav-bar');
            const tabStrip = mk('div', 'tm-comment-tab-strip');
            const tabBtn = mk('button', 'tm-comment-tab-item is-active');
            tabBtn.setAttribute = (k, v) => { tabBtn.attributes[k] = String(v); };
            tabBtn.getAttribute = (k) => tabBtn.attributes[k];
            tabBtn.setAttribute('data-site', 'javdb');
            tabStrip.appendChild(tabBtn);

            const navActions = mk('div', 'tm-comment-nav-actions');
            const filterPill = mk('button', 'tm-comment-filter-pill');
            const peekControlsBtn = mk('button', 'tm-comment-peek-controls-btn');
            navActions.appendChild(filterPill);
            navActions.appendChild(peekControlsBtn);
            navBar.appendChild(tabStrip);
            navBar.appendChild(navActions);

            const listEl = mk('div', 'tm-comments-list tm-comments-panel-list');
            const loadingEl = mk('div', 'tm-comment-loading tm-comments-panel-loading is-hidden');
            const errorEl = mk('div', 'tm-comment-error tm-comments-panel-error is-hidden');
            const fabBtn = mk('button', 'tm-comment-fab-btn');
            const showFloatBtn = mk('button', 'tm-show-controls-float-btn');

            [navBar, listEl, loadingEl, errorEl, fabBtn, showFloatBtn].forEach((c) => this.appendChild(c));
        }
    }
    get innerHTML() {
        return this._innerHTML || '';
    }
    _matchesSingle(part) {
        const s = part.trim();
        if (!s) return false;
        if (s.startsWith('.')) {
            return this.classList.contains(s.slice(1));
        }
        return this.tagName === s.toUpperCase();
    }
    matches(sel) {
        if (!sel) return false;
        return String(sel).split(',').some((part) => this._matchesSingle(part));
    }
    closest(sel) {
        let cur = this;
        while (cur) {
            if (typeof cur.matches === 'function' && cur.matches(sel)) return cur;
            cur = cur.parentNode;
        }
        return null;
    }
    querySelector(sel) {
        if (sel === '.tm-video-minimap-viewport' && this._viewportEl) return this._viewportEl;
        const walk = (node) => {
            for (const child of node.children || []) {
                if (typeof child.matches === 'function' && child.matches(sel)) return child;
                const nested = walk(child);
                if (nested) return nested;
            }
            return null;
        };
        return walk(this);
    }
    querySelectorAll(sel) {
        const out = [];
        const walk = (node) => {
            for (const child of node.children || []) {
                if (typeof child.matches === 'function' && child.matches(sel)) out.push(child);
                walk(child);
            }
        };
        walk(this);
        return out;
    }
    appendChild(el) {
        el.parentNode = this;
        this.children.push(el);
        return el;
    }
    removeChild(el) {
        this.children = this.children.filter((c) => c !== el);
        el.parentNode = null;
    }
    addEventListener(type, fn) {
        (this._listeners[type] = this._listeners[type] || []).push(fn);
    }
    removeEventListener(type, fn) {
        this._listeners[type] = (this._listeners[type] || []).filter((f) => f !== fn);
    }
    dispatchEvent(type, eventObj = {}) {
        let stopped = false;
        const ev = Object.assign({
            type,
            target: this,
            cancelable: true,
            preventDefault() {},
            stopPropagation() { stopped = true; }
        }, eventObj);
        let cur = this;
        while (cur && !stopped) {
            for (const fn of cur._listeners?.[type] || []) {
                fn(ev);
            }
            cur = cur.parentNode;
        }
    }
    getBoundingClientRect() {
        return this._rect;
    }
}

function setupDomEnv({ innerWidth = 393, innerHeight = 740 } = {}) {
    const winListeners = {};
    const docListeners = {};
    const storageMap = new Map();

    globalThis.localStorage = {
        getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
        setItem: (k, v) => storageMap.set(k, String(v)),
        removeItem: (k) => storageMap.delete(k),
        clear: () => storageMap.clear()
    };

    const body = new FakeElement('body');
    const docEl = new FakeElement('html');
    globalThis.document = {
        body,
        documentElement: docEl,
        createElement: (tag) => new FakeElement(tag),
        querySelector: () => null,
        querySelectorAll: () => [],
        addEventListener(type, fn) {
            (docListeners[type] = docListeners[type] || []).push(fn);
        },
        removeEventListener(type, fn) {
            docListeners[type] = (docListeners[type] || []).filter((f) => f !== fn);
        }
    };

    globalThis.window = {
        innerWidth,
        innerHeight,
        scrollY: 0,
        missPlayerLogs: [],
        navigator: { vibrate: () => {} },
        scrollBy: () => {},
        matchMedia: () => ({ matches: false }),
        getComputedStyle: () => ({ marginTop: '44px' }),
        location: { hostname: 'missav.ws', href: 'https://missav.ws/cn/test-001' },
        addEventListener(type, fn) {
            (winListeners[type] = winListeners[type] || []).push(fn);
        },
        removeEventListener(type, fn) {
            winListeners[type] = (winListeners[type] || []).filter((f) => f !== fn);
        }
    };
    globalThis.requestAnimationFrame = (cb) => {
        cb();
        return 1;
    };
    globalThis.cancelAnimationFrame = () => {};
    globalThis.ResizeObserver = undefined;

    return { winListeners, docListeners, body };
}

setupDomEnv();

const { UIManager, computePortraitHeightBounds } = await import('../src/player/ui/UIManager.js');
const { computeAdaptiveFillMetrics, VideoSwipeManager } = await import('../src/player/managers/videoSwipeManager.js');
const { DragManager } = await import('../src/player/managers/DragManager.js');
const { EventManager } = await import('../src/player/managers/EventManager.js');
const { SubtitleManager } = await import('../src/player/subtitles/SubtitleManager.js');
const { CommentPanel } = await import('../src/player/controls/CommentPanel.js');

test('1. computePortraitHeightBounds：全设备 × 全视频比例高度边界', () => {
    // iPhone 15 Pro (393x740, 控制面板实测 260px)
    const phone916 = computePortraitHeightBounds({
        viewportWidth: 393,
        viewportHeight: 740,
        videoWidth: 720,
        videoHeight: 1280,
        controlPanelHeight: 260
    });
    assert.equal(phone916.naturalFitWidthHeight, 699);
    assert.equal(phone916.safeAbovePanelHeight, 418);
    assert.equal(phone916.defaultExpandedHeight, 418, '9:16 竖屏默认展开态贴合控制栏上沿，绝不埋手柄');
    assert.equal(phone916.minHeight, 221, '9:16 最小拖拽下限不再锁死在 80vh');
    assert.equal(phone916.compactCommentHeight, 296, '评论浏览态收紧为 ~40% 视口高');
    assert.equal(phone916.compactOverlayHeight, 221);
    assert.ok(phone916.maxHeight >= 600, '允许隐藏控制栏后下拉至 ~85% 视口');

    const phone34 = computePortraitHeightBounds({
        viewportWidth: 393,
        viewportHeight: 740,
        videoWidth: 750,
        videoHeight: 1000,
        controlPanelHeight: 260
    });
    assert.equal(phone34.naturalFitWidthHeight, 524);
    assert.equal(phone34.defaultExpandedHeight, 418);

    const phone11 = computePortraitHeightBounds({
        viewportWidth: 393,
        viewportHeight: 740,
        videoWidth: 1080,
        videoHeight: 1080,
        controlPanelHeight: 260
    });
    assert.equal(phone11.naturalFitWidthHeight, 393);
    assert.equal(phone11.defaultExpandedHeight, 393, '1:1 视频默认完美 393x393 无裁切无黑边');

    const phone169 = computePortraitHeightBounds({
        viewportWidth: 393,
        viewportHeight: 740,
        videoWidth: 1920,
        videoHeight: 1080,
        controlPanelHeight: 260
    });
    assert.equal(phone169.minHeight, 221);
    assert.equal(phone169.defaultExpandedHeight, 314, '16:9 横屏视频保持 4:5 舒展高度');
    assert.equal(phone169.compactCommentHeight, 221);

    // iPhone SE (375x560, 控制面板 250px)
    const se169 = computePortraitHeightBounds({
        viewportWidth: 375,
        viewportHeight: 560,
        videoWidth: 1920,
        videoHeight: 1080,
        controlPanelHeight: 250
    });
    assert.equal(se169.safeAbovePanelHeight, 248);
    assert.equal(se169.defaultExpandedHeight, 248, '小屏 16:9 默认高自动避让底部控制栏，不再掩埋手柄');

    // iPad 竖屏 (768x1024, 悬浮控制面板)
    const ipad916 = computePortraitHeightBounds({
        viewportWidth: 768,
        viewportHeight: 1024,
        videoWidth: 720,
        videoHeight: 1280,
        isFloatingControlPanel: true
    });
    assert.equal(ipad916.minHeight, 348);
    assert.equal(ipad916.defaultExpandedHeight, 635);
    assert.equal(ipad916.maxHeight, 870);
});

test('2. computeAdaptiveFillMetrics：双轴单溢出、连续跨轴过渡与对称 Minimap', () => {
    // 9:16 视频在 393x418 容器：以宽定高、纵轴溢出、默认 0.40 偏上构图、对称 45x80 Minimap
    const m916 = computeAdaptiveFillMetrics({
        videoWidth: 720,
        videoHeight: 1280,
        containerWidth: 393,
        containerHeight: 418,
        allowVerticalFill: true,
        isLandscapeViewport: false
    });
    assert.equal(m916.fitMode, 'fit-width');
    assert.equal(m916.overflowAxis, 'y');
    assert.equal(m916.renderedWidth, 393);
    assert.ok(Math.abs(m916.renderedHeight - 698.67) < 0.2);
    assert.equal(m916.maxOffsetX, 0);
    assert.ok(m916.maxOffsetY > 139 && m916.maxOffsetY < 141);
    assert.ok(m916.offsetY > 0, '默认 focalY = 0.40 应略微偏上显示（视频下移保留人物头部）');
    assert.equal(m916.minimap.width, 45);
    assert.equal(m916.minimap.height, 80);
    assert.ok(m916.minimap.y < m916.minimap.maxTravelY * 0.5);

    // 3:4 视频 (750x1000) 在 393px 宽屏随高度变化跨轴连续过渡 (y -> none -> x)
    const m34Short = computeAdaptiveFillMetrics({
        videoWidth: 750,
        videoHeight: 1000,
        containerWidth: 393,
        containerHeight: 418,
        allowVerticalFill: true
    });
    assert.equal(m34Short.overflowAxis, 'y');
    assert.equal(m34Short.fitMode, 'fit-width');

    const m34Exact = computeAdaptiveFillMetrics({
        videoWidth: 750,
        videoHeight: 1000,
        containerWidth: 393,
        containerHeight: 524,
        allowVerticalFill: true
    });
    assert.equal(m34Exact.overflowAxis, 'none');
    assert.equal(m34Exact.maxOffsetX, 0);
    assert.equal(m34Exact.maxOffsetY, 0);

    const m34Tall = computeAdaptiveFillMetrics({
        videoWidth: 750,
        videoHeight: 1000,
        containerWidth: 393,
        containerHeight: 620,
        allowVerticalFill: true
    });
    assert.equal(m34Tall.overflowAxis, 'x');
    assert.equal(m34Tall.fitMode, 'fit-height');
    assert.ok(m34Tall.maxOffsetX > 30);
    assert.equal(m34Tall.maxOffsetY, 0);

    // 横屏/无侧栏纯全屏保护：不暴力裁切竖屏视频
    const mLandscape = computeAdaptiveFillMetrics({
        videoWidth: 720,
        videoHeight: 1280,
        containerWidth: 844,
        containerHeight: 390,
        allowVerticalFill: false,
        isLandscapeViewport: true
    });
    assert.equal(mLandscape.fitMode, 'fit-height');
    assert.equal(mLandscape.overflowAxis, 'none');
    assert.ok(mLandscape.minimap.height <= 45, '横屏矮视口下 Minimap 高度必须受限 <= 45px');
});

test('3. VideoSwipeManager + EventManager：纵轴平移、焦点保持、边界接力关闭与上滑仲裁', () => {
    const { winListeners } = setupDomEnv({ innerWidth: 393, innerHeight: 740 });
    const playerContainer = new FakeElement('div');
    playerContainer.className = 'tm-player-container';
    const overlay = new FakeElement('div');
    const videoWrapper = new FakeElement('div');
    videoWrapper.className = 'tm-video-wrapper';
    videoWrapper.offsetWidth = 393;
    videoWrapper.offsetHeight = 418;

    const video = new FakeElement('video');
    video.videoWidth = 720;
    video.videoHeight = 1280;
    videoWrapper.appendChild(video);

    const handleContainer = new FakeElement('div');
    const handle = new FakeElement('div');
    handleContainer.offsetWidth = 393;
    handle.offsetWidth = 72;
    handleContainer.appendChild(handle);

    const uiManager = {
        isLandscape: false,
        isSidebarHidden: false,
        controlsVisible: true,
        isLongPress: false,
        playerContainer,
        overlay,
        videoWrapper,
        surfaceMachine: { isInteractionBlocked: () => false }
    };

    let restoreCalled = 0;
    let closeCalled = 0;
    const playerCore = {
        targetVideo: video,
        uiManager,
        restoreMediaToHost: () => { restoreCalled += 1; }
    };

    const swipeManager = new VideoSwipeManager(
        video,
        videoWrapper,
        handle,
        { playerContainer, overlay, videoWrapper, handle },
        () => { closeCalled += 1; },
        uiManager
    );
    swipeManager.playerCore = playerCore;
    swipeManager._doUpdateConstraints();

    assert.equal(swipeManager.overflowAxis, 'y');
    assert.equal(videoWrapper.classList.contains('is-fit-width'), true);
    assert.equal(swipeManager.minimap.style.width, '45px');
    assert.equal(swipeManager.minimap.style.height, '80px');
    assert.ok(video.style.transform.includes('translate3d(0px,'));
    assert.equal(swipeManager.canPanUp(), true, '默认偏上锚点下，上方仍有余量可供上滑查看底部画面');

    // 验证 EventManager：未到底边上滑应被拦截给 VideoSwipeManager 平移
    const rootHost = new FakeElement('miss-player-root');
    const emListeners = {};
    const makeEvtTarget = (id) => ({
        addEventListener(t, fn) { (emListeners[id] = emListeners[id] || {})[t] = fn; },
        removeEventListener() {}
    });
    const emPlayerContainer = makeEvtTarget('pc');
    const emRootHost = makeEvtTarget('rh');
    const emOverlay = makeEvtTarget('ov');
    const videoContainerNode = {
        nodeType: 1,
        matches: (sel) => sel === '.tm-video-container',
        closest: (sel) => (sel === '.tm-video-container' ? videoContainerNode : null)
    };
    const em = new EventManager(
        { targetVideo: null },
        { playerContainer: emPlayerContainer, rootHost: emRootHost, overlay: emOverlay },
        { uiManager, swipeManager }
    );
    em.initVideoEventListeners = () => {};
    em.init();

    const triggerEmUp = () => {
        let prevented = false;
        const startEvt = { touches: [{ clientX: 100, clientY: 300 }], target: videoContainerNode, composedPath: () => [videoContainerNode] };
        emListeners.pc.touchstart(startEvt);
        emListeners.pc.touchmove({
            type: 'touchmove',
            cancelable: true,
            touches: [{ clientX: 100, clientY: 260 }],
            target: videoContainerNode,
            composedPath: () => [videoContainerNode],
            preventDefault: () => { prevented = true; }
        });
        return prevented;
    };

    assert.equal(triggerEmUp(), true, '未到底边时上滑应由纵轴平移消费，拦截原生滚动');

    // 模拟用户持续上滑到底边 (offsetY = -maxOffsetY)
    swipeManager._applyOffset(0, false, -swipeManager.maxOffsetY);
    assert.equal(swipeManager.canPanUp(), false, '滑到底边后 canPanUp 变为 false');
    assert.equal(triggerEmUp(), false, '已在底边时上滑应放行原生滚动，保留 Safari 地址栏折叠能力');

    // 验证缩放高度时焦点保持（1: 中段非边界取景精确保焦；2: 底边极值放大仍紧贴底边绝不露黑边）
    swipeManager._applyOffset(0, false, -56);
    const interiorFocal = swipeManager.focalY;
    videoWrapper.offsetHeight = 520;
    swipeManager._doUpdateConstraints();
    assert.ok(Math.abs(swipeManager.focalY - interiorFocal) < 0.005, '非边界区域放大容器时归一化焦点应精确保持');

    videoWrapper.offsetHeight = 418;
    swipeManager._doUpdateConstraints();
    swipeManager._applyOffset(0, false, -swipeManager.maxOffsetY);
    videoWrapper.offsetHeight = 520;
    swipeManager._doUpdateConstraints();
    assert.ok(Math.abs(swipeManager.offsetY + swipeManager.maxOffsetY) < 1.5, '底边极限处拉高容器后应贴合新底边，严禁露出黑边');

    // 验证下拉边界接力关闭：
    // 1) 起手未到顶边 (在底边)，大幅下拉 180px 仅做纵轴平移，绝不误触发关闭影院
    swipeManager._handlePointerDown({ isPrimary: true, clientX: 150, clientY: 200, pointerType: 'touch', target: videoWrapper });
    winListeners.pointermove.forEach((fn) => fn({ isPrimary: true, clientX: 150, clientY: 380, cancelable: true, pointerType: 'touch', preventDefault() {} }));
    winListeners.pointerup.forEach((fn) => fn({ isPrimary: true, type: 'pointerup', cancelable: true, pointerType: 'touch', preventDefault() {} }));
    assert.equal(restoreCalled, 0, '未到顶边起手下拉只做纵轴看图，绝不误关影院');

    // 2) 起手已在顶边 (offsetY === maxOffsetY)，下拉 > 120px 触发瞬时归还并关闭影院
    swipeManager._applyOffset(0, false, swipeManager.maxOffsetY);
    swipeManager._handlePointerDown({ isPrimary: true, clientX: 150, clientY: 200, pointerType: 'touch', target: videoWrapper });
    winListeners.pointermove.forEach((fn) => fn({ isPrimary: true, clientX: 150, clientY: 360, cancelable: true, pointerType: 'touch', preventDefault() {} }));
    winListeners.pointerup.forEach((fn) => fn({ isPrimary: true, type: 'pointerup', cancelable: true, pointerType: 'touch', preventDefault() {} }));
    assert.equal(restoreCalled, 1, '起手已位于顶边且下拉 > 120px 应立即执行无损归还视频');

    swipeManager.destroy();
    assert.equal(closeCalled, 0); // closeCalled 会在 120ms 淡出定时器后触发，此处校验不抛错且正常清理
});

test('4. DragManager：隐藏态不强弹控制栏、越线自动收起控制栏、磁吸与双轴 Minimap 联动', () => {
    const { docListeners } = setupDomEnv({ innerWidth: 393, innerHeight: 740 });
    const container = new FakeElement('div');
    container.offsetWidth = 393;
    container.offsetHeight = 296;
    const videoWrapper = new FakeElement('div');
    videoWrapper.className = 'tm-video-wrapper';
    videoWrapper.offsetWidth = 393;
    videoWrapper.offsetHeight = 296;
    const video = new FakeElement('video');
    video.videoWidth = 720;
    video.videoHeight = 1280;
    const handleContainer = new FakeElement('div');
    const handle = new FakeElement('div');
    handleContainer.offsetWidth = 393;
    handle.offsetWidth = 72;
    handleContainer.appendChild(handle);

    let showCalled = 0;
    let hideCalled = 0;
    const uiManager = {
        isLandscape: false,
        isFloatingControlPanel: false,
        isSidebarHidden: false,
        controlsVisible: false,
        customHeightPortrait: null,
        customHiddenHeightPortrait: null,
        getPortraitHeightBounds: () => computePortraitHeightBounds({
            viewportWidth: 393,
            viewportHeight: 740,
            videoWidth: 720,
            videoHeight: 1280,
            controlPanelHeight: 260
        }),
        showControls: () => { showCalled += 1; uiManager.controlsVisible = true; },
        hideControls: () => { hideCalled += 1; uiManager.controlsVisible = false; }
    };

    const swipeManager = new VideoSwipeManager(
        video,
        videoWrapper,
        handle,
        { videoWrapper, handle },
        null,
        uiManager
    );
    uiManager.swipeManager = swipeManager;

    const dragManager = new DragManager(
        { targetVideo: video, uiManager },
        { container, handle },
        uiManager,
        null
    );

    // 1) 在控制栏隐藏态下拖动手柄：严禁强弹控制栏，同时允许向下拉大视频并唤醒竖向 Minimap
    dragManager.startHandleDrag({ type: 'touchstart', touches: [{ clientY: 300 }], preventDefault() {} });
    assert.equal(showCalled, 0, '控制栏隐藏态下拖拽手柄不得强弹控制栏');
    assert.equal(videoWrapper.classList.contains('is-swiping'), true, '拖拽竖屏视频手柄应唤醒 Minimap');

    docListeners.touchmove.forEach((fn) => fn({ type: 'touchmove', touches: [{ clientY: 550 }], preventDefault() {} }));
    assert.equal(container.style.height, '546px');
    assert.equal(uiManager.customHiddenHeightPortrait, '546px');
    docListeners.touchend.forEach((fn) => fn({ type: 'touchend', preventDefault() {} }));

    // 2) 在控制栏展开态下：测试磁吸至 safeAbovePanelHeight (418px) 及越线自动收起控制栏
    uiManager.controlsVisible = true;
    container.offsetHeight = 400;
    dragManager.startHandleDrag({ type: 'touchstart', touches: [{ clientY: 400 }], preventDefault() {} });

    // 拖到 414px (落在 418 ± 10 磁吸范围内)
    docListeners.touchmove.forEach((fn) => fn({ type: 'touchmove', touches: [{ clientY: 414 }], preventDefault() {} }));
    assert.equal(container.style.height, '418px', '经过控制栏上沿 418±10px 时应轻磁吸贴合');
    assert.equal(hideCalled, 0);

    // 继续下拉到 580px (> 418 + 24)：自动触发收起控制栏接力并释放空间
    docListeners.touchmove.forEach((fn) => fn({ type: 'touchmove', touches: [{ clientY: 580 }], preventDefault() {} }));
    assert.equal(hideCalled, 1, '拖拽越过控制栏上沿 +24px 后必须自动收起控制栏释放大屏');
    assert.equal(container.style.height, '580px');
    assert.equal(uiManager.customHiddenHeightPortrait, '580px');
    assert.equal(uiManager.customHeightPortrait, '418px', '控制态记忆高度保持钳制在安全线内，后续唤醒控制栏不埋手柄');

    docListeners.touchend.forEach((fn) => fn({ type: 'touchend', preventDefault() {} }));
    swipeManager.destroy();
});

test('5. SubtitleManager._syncOverlayGeometry：竖屏溢出时裁剪至视频可视窗口', () => {
    setupDomEnv({ innerWidth: 393, innerHeight: 740 });
    const playerContainer = new FakeElement('div');
    playerContainer._rect = { left: 0, top: 0, width: 393, height: 740, right: 393, bottom: 740 };

    const videoWrapper = new FakeElement('div');
    videoWrapper._rect = { left: 0, top: 44, width: 393, height: 418, right: 393, bottom: 462 };

    const video = new FakeElement('video');
    video.videoWidth = 720;
    video.videoHeight = 1280;
    // 视频满宽渲染高度 699px，向上下溢出可视容器 [44, 462]
    video._rect = { left: 0, top: -35, width: 393, height: 699, right: 393, bottom: 664 };
    videoWrapper.appendChild(video);
    playerContainer.appendChild(videoWrapper);

    const subMgr = new SubtitleManager(
        { targetVideo: video, options: { videoCode: 'PORTRAIT-1', playerState: { settings: {} } } },
        { playerContainer, videoWrapper, topActionsContainer: new FakeElement('div'), settingsBtn: new FakeElement('button') },
        null
    );
    subMgr.overlayLayer = new FakeElement('div');
    subMgr.overlayText = new FakeElement('div');
    subMgr._syncOverlayGeometry();

    assert.equal(subMgr.overlayLayer.style.left, '0px');
    assert.equal(subMgr.overlayLayer.style.top, '44px', '字幕层顶部必须被裁剪对齐可视区上沿');
    assert.equal(subMgr.overlayLayer.style.width, '393px');
    assert.equal(subMgr.overlayLayer.style.height, '418px', '字幕层底边必须被裁剪对齐可视区下沿，绝不掉入控制栏背后');
});

test('6. computePortraitHeightBounds：隐藏控制栏大屏沉浸高度（3:4 零裁切 / 9:16 露标签栏）', () => {
    // 9:16 常规 Safari (393x740)：peekMaxHeight = 620，hiddenImmersiveHeight = 620
    const p916Normal = computePortraitHeightBounds({
        viewportWidth: 393,
        viewportHeight: 740,
        videoWidth: 720,
        videoHeight: 1280,
        controlPanelHeight: 260,
        commentPeekHeight: 58
    });
    assert.equal(p916Normal.isStrictPortraitVideo, true);
    assert.equal(p916Normal.peekMaxHeight, 620);
    assert.equal(p916Normal.maxHeight, 620);
    assert.equal(p916Normal.hiddenImmersiveHeight, 620, '9:16 隐藏控制栏应自动变高至评论标签栏上方');

    // 9:16 Safari 地址栏折叠后 (393x810)：peekMaxHeight = 690
    const p916Tall = computePortraitHeightBounds({
        viewportWidth: 393,
        viewportHeight: 810,
        videoWidth: 720,
        videoHeight: 1280,
        controlPanelHeight: 260,
        commentPeekHeight: 58
    });
    assert.equal(p916Tall.peekMaxHeight, 690);
    assert.equal(p916Tall.hiddenImmersiveHeight, 690);

    // 9:16 超长全面屏 (393x844)：peekMaxHeight = 724，但 naturalFitWidthHeight = 699，封顶 699 零黑边零裁切
    const p916Full = computePortraitHeightBounds({
        viewportWidth: 393,
        viewportHeight: 844,
        videoWidth: 720,
        videoHeight: 1280,
        controlPanelHeight: 260,
        commentPeekHeight: 58
    });
    assert.equal(p916Full.peekMaxHeight, 724);
    assert.equal(p916Full.hiddenImmersiveHeight, 699, '不超过自然满宽高度，严禁在超长屏产生上下黑边或强拉裁切');

    // 3:4 竖屏视频 (393x740)：naturalFitWidthHeight = 524 < peekMaxHeight (620)
    const p34 = computePortraitHeightBounds({
        viewportWidth: 393,
        viewportHeight: 740,
        videoWidth: 750,
        videoHeight: 1000,
        controlPanelHeight: 260,
        commentPeekHeight: 58
    });
    assert.equal(p34.isStrictPortraitVideo, true);
    assert.equal(p34.hiddenImmersiveHeight, 524, '3:4 竖屏应精准停在无黑边无裁切自然高 524px');

    // 1:1 方形视频与 16:9 横屏视频、iPad 竖屏维持原缩小看评论策略
    const p11 = computePortraitHeightBounds({
        viewportWidth: 393,
        viewportHeight: 740,
        videoWidth: 1080,
        videoHeight: 1080,
        controlPanelHeight: 260
    });
    assert.equal(p11.isStrictPortraitVideo, false);
    assert.equal(p11.hiddenImmersiveHeight, p11.compactCommentHeight);

    const p169 = computePortraitHeightBounds({
        viewportWidth: 393,
        viewportHeight: 740,
        videoWidth: 1920,
        videoHeight: 1080,
        controlPanelHeight: 260
    });
    assert.equal(p169.isStrictPortraitVideo, false);
    assert.equal(p169.hiddenImmersiveHeight, 221);

    const ipad916 = computePortraitHeightBounds({
        viewportWidth: 768,
        viewportHeight: 1024,
        videoWidth: 720,
        videoHeight: 1280,
        isFloatingControlPanel: true
    });
    assert.equal(ipad916.hiddenImmersiveHeight, ipad916.compactCommentHeight);
});

test('7. UIManager：三态流转（控制态 ↔ 沉浸观影态 ↔ 评论阅读态）与窥视态自动同步', () => {
    setupDomEnv({ innerWidth: 393, innerHeight: 740 });
    const overlay = new FakeElement('div');
    const rootHost = new FakeElement('miss-player-root');
    const playerContainer = new FakeElement('div');
    playerContainer.className = 'tm-player-container';
    const container = new FakeElement('div');
    container.className = 'tm-video-container';
    const handleContainer = new FakeElement('div');
    handleContainer.offsetHeight = 18;
    const controlPanel = new FakeElement('div');
    controlPanel.offsetHeight = 260;
    const commentsPanel = new FakeElement('div');
    commentsPanel.className = 'tm-comments-panel';
    const commentNavBar = new FakeElement('div');
    commentNavBar.offsetHeight = 50;
    const targetVideo = new FakeElement('video');
    targetVideo.videoWidth = 720;
    targetVideo.videoHeight = 1280;

    const ui = Object.create(UIManager.prototype);
    ui.overlay = overlay;
    ui.rootHost = rootHost;
    ui.playerContainer = playerContainer;
    ui.container = container;
    ui.handleContainer = handleContainer;
    ui.targetVideo = targetVideo;
    ui.isLandscape = false;
    ui.isSidebarHidden = false;
    ui.controlsVisible = true;
    ui.customHeightPortrait = null;
    ui.customHiddenHeightPortrait = null;
    ui.portraitHiddenSubState = 'immersive';
    ui.managers = {
        controlManager: {
            controlPanel,
            commentPanel: { commentsPanel, commentNavBar }
        },
        swipeManager: { updateSize() {} }
    };
    ui.playerCore = null;
    ui.autoHideControls = () => {};

    // 1) 控制态初始：418px，不启用窥视态
    ui.updatePortraitVideoHeight();
    assert.equal(container.style.height, '418px');
    assert.equal(commentsPanel.classList.contains('is-comments-peek'), false);

    // 2) 收起控制面板：9:16 自动变高至 620px（大屏沉浸态），并启用 .is-comments-peek
    ui.hideControls(true);
    assert.equal(ui.portraitHiddenSubState, 'immersive');
    assert.equal(container.style.height, '620px');
    assert.equal(container.classList.contains('is-collapsed-ratio'), false);
    assert.equal(commentsPanel.classList.contains('is-comments-peek'), true);

    // 3) 点击/展开评论：切到评论阅读态，平滑退至 296px 并解除窥视态
    ui.setPortraitHiddenSubState('comments');
    assert.equal(container.style.height, '296px');
    assert.equal(container.classList.contains('is-collapsed-ratio'), true);
    assert.equal(commentsPanel.classList.contains('is-comments-peek'), false);

    // 4) 从评论区下切回大屏沉浸态
    ui.setPortraitHiddenSubState('immersive');
    assert.equal(container.style.height, '620px');
    assert.equal(commentsPanel.classList.contains('is-comments-peek'), true);

    // 5) 键盘/发评抽屉弹起：强制收紧至 minHeight (221px) 并解除 peek
    playerContainer.classList.add('has-composer-active');
    ui.updatePortraitVideoHeight();
    assert.equal(container.style.height, '221px');
    assert.equal(commentsPanel.classList.contains('is-comments-peek'), false);
    playerContainer.classList.remove('has-composer-active');

    // 6) 主动从评论区触发 hideControls(true, { reason: 'comments' })：直接进评论阅读态不盖死评论
    ui.showControls();
    assert.equal(container.style.height, '418px');
    ui.hideControls(true, { reason: 'comments' });
    assert.equal(ui.portraitHiddenSubState, 'comments');
    assert.equal(container.style.height, '296px');
    assert.equal(commentsPanel.classList.contains('is-comments-peek'), false);

    // 7) 3:4 竖屏隐藏控制栏到 524px（底部余 154px >= 128px）：不启用 .is-comments-peek
    targetVideo.videoWidth = 750;
    targetVideo.videoHeight = 1000;
    ui.showControls();
    ui.hideControls(true);
    assert.equal(container.style.height, '524px');
    assert.equal(commentsPanel.classList.contains('is-comments-peek'), false);
});

test('8. CommentPanel：标签栏点击展开、上滑/下滑切换沉浸态、紧凑键盘唤醒与 Peek 防误触', () => {
    setupDomEnv({ innerWidth: 393, innerHeight: 740 });
    const subStates = [];
    let showCount = 0;
    let hideReasons = [];

    const uiManager = {
        isLandscape: false,
        isFloatingControlPanel: false,
        controlsVisible: false,
        portraitHiddenSubState: 'immersive',
        getPortraitHeightBounds: () => ({ isStrictPortraitVideo: true }),
        setPortraitHiddenSubState: (state) => {
            uiManager.portraitHiddenSubState = state;
            subStates.push(state);
        },
        showControls: () => {
            showCount += 1;
            uiManager.controlsVisible = true;
        },
        hideControls: (force, opts) => {
            hideReasons.push(opts?.reason || 'default');
            uiManager.controlsVisible = false;
        },
        autoHideControls: () => {}
    };

    const panel = Object.create(CommentPanel.prototype);
    panel.uiManager = uiManager;
    panel.playerCore = { getVideoCode: () => 'TEST-916' };
    panel.initCommentSubmitBar = () => {};
    panel.applySettingsState = () => {};
    panel.updatePosition = () => {};
    panel.loadComments = () => {};
    panel.setActiveSource = () => {};
    panel.toggleHighlightFilter = () => {};
    panel.setDimmed = (d) => panel.commentsPanel.classList.toggle('is-dimmed', d);
    panel.createCommentRow();

    // 模拟处于 peek 沉浸态
    panel.commentsPanel.classList.add('is-comments-peek');
    const floatBtn = panel.commentsPanel.querySelector('.tm-show-controls-float-btn');
    floatBtn._rect = { left: 335, top: 0, width: 42, height: 42, right: 377, bottom: 42 };
    globalThis.window.getComputedStyle = (el) => {
        if (el === floatBtn) return { display: 'flex', visibility: 'hidden' };
        return { marginTop: '44px' };
    };

    // 1) Peek 态下触摸到已隐藏的 floatBtn 坐标范围：严禁误唤醒控制栏！
    panel.commentsPanel.dispatchEvent('touchstart', {
        target: panel.commentNavBar,
        touches: [{ clientX: 350, clientY: 20 }]
    });
    assert.equal(showCount, 0, 'Peek 态下隐藏悬浮圆钮坐标兜底不得误唤醒控制栏');

    // 2) 点击标签栏或标签按钮：从沉浸态平滑切到评论阅读态
    const tabBtn = panel.commentsPanel.querySelector('.tm-comment-tab-item');
    tabBtn.dispatchEvent('click', { target: tabBtn });
    assert.deepEqual(subStates, ['comments'], 'Peek 态点击标签栏应展开评论阅读态');

    // 3) 在标签栏向下轻滑：从评论阅读态回到大屏沉浸态
    panel.commentsPanel.classList.remove('is-comments-peek');
    panel.commentNavBar.dispatchEvent('touchstart', {
        target: panel.commentNavBar,
        touches: [{ clientX: 160, clientY: 200 }]
    });
    panel.commentNavBar.dispatchEvent('touchend', {
        target: panel.commentNavBar,
        changedTouches: [{ clientX: 160, clientY: 245 }]
    });
    assert.deepEqual(subStates, ['comments', 'immersive'], '标签栏向下滑应切回大屏沉浸态');

    // 4) 在标签栏向上轻滑：再次展开评论阅读态
    panel.commentNavBar.dispatchEvent('touchstart', {
        target: panel.commentNavBar,
        touches: [{ clientX: 160, clientY: 245 }]
    });
    panel.commentNavBar.dispatchEvent('touchend', {
        target: panel.commentNavBar,
        changedTouches: [{ clientX: 160, clientY: 200 }]
    });
    assert.deepEqual(subStates, ['comments', 'immersive', 'comments'], '标签栏向上滑应展开评论阅读态');

    // 5) 点击标签栏最右侧紧凑键盘唤醒钮：立即唤醒控制栏
    panel.peekShowControlsBtn.dispatchEvent('click', { target: panel.peekShowControlsBtn });
    assert.equal(showCount, 1);
    assert.equal(uiManager.controlsVisible, true);

    // 6) 控制栏打开时点击评论区空白：传入 { reason: 'comments' }
    panel.commentsList.dispatchEvent('click', { target: panel.commentsList });
    assert.deepEqual(hideReasons, ['comments']);
});

test('9. 回归：拖手柄越线自动收起控制栏后，后续 touchmove 气泡绝不把控制栏拉回原位', () => {
    const { docListeners } = setupDomEnv({ innerWidth: 393, innerHeight: 740 });
    const overlay = new FakeElement('div');
    const rootHost = new FakeElement('miss-player-root');
    const playerContainer = new FakeElement('div');
    playerContainer.className = 'tm-player-container';
    playerContainer.clientHeight = 740;

    const container = new FakeElement('div');
    container.className = 'tm-video-container';
    container.offsetWidth = 393;
    container.offsetHeight = 418;

    const videoWrapper = new FakeElement('div');
    videoWrapper.className = 'tm-video-wrapper';
    const video = new FakeElement('video');
    video.videoWidth = 720;
    video.videoHeight = 1280;
    videoWrapper.appendChild(video);
    container.appendChild(videoWrapper);

    const handleContainer = new FakeElement('div');
    handleContainer.className = 'tm-handle-container';
    handleContainer.offsetHeight = 18;
    const handle = new FakeElement('div');
    handle.className = 'tm-resize-handle';
    handleContainer.appendChild(handle);

    const controlPanel = new FakeElement('div');
    controlPanel.offsetHeight = 260;
    const commentsPanel = new FakeElement('div');
    commentsPanel.className = 'tm-comments-panel';
    const commentNavBar = new FakeElement('div');
    commentNavBar.offsetHeight = 50;

    playerContainer.appendChild(container);
    playerContainer.appendChild(handleContainer);
    playerContainer.appendChild(commentsPanel);

    const ui = Object.create(UIManager.prototype);
    ui.overlay = overlay;
    ui.rootHost = rootHost;
    ui.playerContainer = playerContainer;
    ui.container = container;
    ui.handleContainer = handleContainer;
    ui.targetVideo = video;
    ui.isLandscape = false;
    ui.isSidebarHidden = false;
    ui.controlsVisible = true;
    ui.customHeightPortrait = null;
    ui.customHiddenHeightPortrait = null;
    ui.portraitHiddenSubState = 'immersive';
    ui.surfaceMachine = { isInteractionBlocked: () => false };
    ui.autoHideControls = () => {};

    const dragManager = new DragManager({ targetVideo: video, uiManager: ui }, { container, handle }, ui, null);
    ui.managers = {
        dragManager,
        controlManager: {
            controlPanel,
            commentPanel: { commentsPanel, commentNavBar }
        }
    };

    ui.setupInteractionListeners();

    let showCalls = 0;
    const origShow = ui.showControls.bind(ui);
    ui.showControls = () => {
        showCalls += 1;
        return origShow();
    };

    // 开始从 418px 向下拖动手柄
    dragManager.startHandleDrag({ type: 'touchstart', touches: [{ clientY: 400 }], preventDefault() {} });

    const fireTouchMoveFrame = (targetEl, clientY) => {
        const moveEvt = { type: 'touchmove', target: targetEl, touches: [{ clientX: 180, clientY }], preventDefault() {} };
        targetEl.dispatchEvent('touchmove', moveEvt);
        (docListeners.touchmove || []).forEach((fn) => fn(moveEvt));
    };

    // 第 1 帧越过安全线 +16px (418 + 60 = 478 > 434)：触发 hideControls(true)
    fireTouchMoveFrame(handle, 460);
    assert.equal(ui.controlsVisible, false, '越线第 1 帧应自动隐藏控制面板');
    assert.equal(playerContainer.classList.contains('controls-hidden'), true);
    assert.equal(showCalls, 0);

    // 第 2 帧继续下拉 (558px)：handle -> playerContainer 冒泡绝不能唤醒控制栏
    fireTouchMoveFrame(handle, 540);
    assert.equal(showCalls, 0, '拖动手柄越线后的后续 touchmove 严禁调用 showControls() 拉回控制栏');
    assert.equal(ui.controlsVisible, false);
    assert.equal(playerContainer.classList.contains('controls-hidden'), true);
    assert.equal(container.style.height, '558px');

    (docListeners.touchend || []).forEach((fn) => fn({ type: 'touchend', preventDefault() {} }));

    // 隐藏态下直接在视频区滑动也不得误唤醒控制栏
    videoWrapper.dispatchEvent('touchmove', { type: 'touchmove', target: videoWrapper, touches: [{ clientX: 180, clientY: 300 }] });
    assert.equal(showCalls, 0, '竖屏隐藏态下视频区 touchmove 严禁误唤醒控制栏');
    assert.equal(ui.controlsVisible, false);
});
