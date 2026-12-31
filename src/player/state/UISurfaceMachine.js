/**
 * UISurfaceMachine — 播放器显式 UI 层级、互斥浮层状态机与 iOS 虚拟键盘焦点守卫
 *
 * 解决历史迭代中各组件各自为政导致的“隐式状态机 (Implicit State Machines)”问题：
 * 1. 统一协调四大互斥浮层 ('comment-composer' | 'marker-sheet' | 'inline-remark' | 'settings') 与顶层模态栈 ('modal')
 * 2. 提供穿透 Shadow DOM 的捕获阶段 (Capture Phase + composedPath) 外部点击收起与 Escape 栈式关闭
 * 3. 提供 iOS Safari 虚拟键盘防失焦 (bindKeepFocusAction) 与防键盘塌陷误触 (bindActionWithoutBlurShift) 原语
 */

export const SURFACE_TYPES = Object.freeze({
    NONE: 'none',
    COMMENT_COMPOSER: 'comment-composer',
    MARKER_SHEET: 'marker-sheet',
    INLINE_REMARK: 'inline-remark',
    CODE_PREVIEW: 'code-preview',
    SUBTITLE_PANEL: 'subtitle-panel',
    CLIP_DOWNLOAD: 'clip-download',
    SETTINGS: 'settings'
});

const SURFACE_CLASS_MAP = Object.freeze({
    [SURFACE_TYPES.COMMENT_COMPOSER]: 'has-composer-active',
    [SURFACE_TYPES.MARKER_SHEET]: 'has-sheet-open',
    [SURFACE_TYPES.INLINE_REMARK]: 'has-inline-remark-open',
    [SURFACE_TYPES.CODE_PREVIEW]: 'has-code-preview-open',
    [SURFACE_TYPES.SUBTITLE_PANEL]: 'has-subtitle-panel-open',
    [SURFACE_TYPES.CLIP_DOWNLOAD]: 'has-clip-download-open',
    [SURFACE_TYPES.SETTINGS]: 'tm-settings-active'
});

const NON_TYPING_INPUT_TYPES = new Set([
    'checkbox', 'radio', 'button', 'submit', 'reset', 'file', 'image', 'color', 'range'
]);

const _activeSurfaceMachines = new Set();

export class UISurfaceMachine {
    static registerInstance(instance) {
        if (instance) _activeSurfaceMachines.add(instance);
    }

    static unregisterInstance(instance) {
        if (instance) _activeSurfaceMachines.delete(instance);
    }

    static getActiveInstance() {
        let latest = null;
        for (const inst of _activeSurfaceMachines) {
            if (inst?.playerContainer?.isConnected) {
                latest = inst;
            }
        }
        return latest || (_activeSurfaceMachines.size > 0 ? Array.from(_activeSurfaceMachines).pop() : null);
    }

    static getForContainer(container) {
        if (container && container.__mpSurfaceMachine) {
            return container.__mpSurfaceMachine;
        }
        return UISurfaceMachine.getActiveInstance();
    }

    /**
     * 判定 DOM 节点是否为可打字编辑控件（覆盖 INPUT 文本/数字类、TEXTAREA、SELECT 与 contenteditable）
     * @param {EventTarget|null} el
     * @returns {boolean}
     */
    static isEditableElement(el) {
        if (!el || el.nodeType !== 1) return false;
        if (el.isContentEditable) return true;
        const tag = el.tagName?.toLowerCase?.();
        if (tag === 'textarea' || tag === 'select') return true;
        if (tag === 'input') {
            const type = (el.getAttribute?.('type') || el.type || 'text').toLowerCase();
            return !NON_TYPING_INPUT_TYPES.has(type);
        }
        return false;
    }

    /**
     * 穿透 Shadow DOM 边界判定键盘/上下文事件是否源自内部可编辑控件
     * @param {Event|null} e
     * @returns {boolean}
     */
    static isEditableEvent(e) {
        if (!e) return false;
        const path = typeof e.composedPath === 'function' ? e.composedPath() : null;
        if (Array.isArray(path) && path.length > 0) {
            for (const node of path) {
                if (!node || node === document || node === window) break;
                if (node.nodeType === 1 && node.tagName?.toLowerCase?.() === 'miss-player-root') break;
                if (UISurfaceMachine.isEditableElement(node)) return true;
            }
        }
        if (UISurfaceMachine.isEditableElement(e.target)) return true;
        if (typeof document !== 'undefined') {
            let active = document.activeElement;
            while (active?.shadowRoot?.activeElement) {
                active = active.shadowRoot.activeElement;
            }
            if (UISurfaceMachine.isEditableElement(active)) return true;
        }
        return false;
    }

    /**
     * 为任意浮层/弹窗容器绑定统一防穿透事件隔离守卫
     * @param {HTMLElement} el
     * @param {{ stopMove?: boolean, stopWheel?: boolean }} [options]
     */
    static bindOverlayGuard(el, options = {}) {
        if (!el || typeof el.addEventListener !== 'function') return;
        if (el.dataset && el.dataset.mpOverlayGuarded === '1') return;
        if (el.dataset) el.dataset.mpOverlayGuarded = '1';

        const { stopMove = false, stopWheel = true } = options;
        const stopBubble = (e) => {
            e.stopPropagation();
        };
        const stopEditableKeyBubble = (e) => {
            if (UISurfaceMachine.isEditableEvent(e)) {
                e.stopPropagation();
            }
        };

        const activeEvents = [
            'click', 'dblclick',
            'mousedown', 'mouseup',
            'pointerdown', 'pointerup', 'pointercancel',
            'contextmenu', 'dragstart'
        ];
        activeEvents.forEach((evt) => el.addEventListener(evt, stopBubble));

        ['keydown', 'keyup', 'keypress'].forEach((evt) => {
            el.addEventListener(evt, stopEditableKeyBubble);
        });

        ['touchstart', 'touchend', 'touchcancel', 'gesturestart', 'gesturechange', 'gestureend'].forEach((evt) => {
            el.addEventListener(evt, stopBubble, { passive: true });
        });

        if (stopWheel) {
            el.addEventListener('wheel', stopBubble, { passive: true });
        }
        if (stopMove) {
            el.addEventListener('touchmove', stopBubble, { passive: true });
            el.addEventListener('pointermove', stopBubble, { passive: true });
            el.addEventListener('mousemove', stopBubble);
        }
    }

    constructor(uiManager = null) {
        this.uiManager = uiManager;
        this.activeSurface = SURFACE_TYPES.NONE;
        this._surfaceClosers = new Map();
        this._modalStack = [];
        this._keyDownHandler = this._handleGlobalKeyDown.bind(this);
        this._initialized = false;

        // 系统级焦点转移锁与输入交互时间戳 (Focus Staging Machine)
        this.isFocusLocked = false;
        this._focusLockTimer = null;
        this._lastInputInteractionTime = 0;
        this._dismissCooldownUntil = 0;
        this._cooldownTimer = null;
        this._eventSinkEl = null;

        this._handleContainerCaptureTouch = this._handleContainerCaptureTouch.bind(this);
        this._handleContainerKeyBubble = this._handleContainerKeyBubble.bind(this);
        this._handleFocusIn = this._handleFocusIn.bind(this);
        this._handleFocusOut = this._handleFocusOut.bind(this);
        this._keyGuardRoot = null;
    }

    init() {
        if (this._initialized || typeof document === 'undefined') return;
        this._initialized = true;
        UISurfaceMachine.registerInstance(this);
        document.addEventListener('keydown', this._keyDownHandler, true);

        // 系统级挂载全局事件黑洞与手势阻断壁垒
        const container = this.playerContainer;
        if (container) {
            container.__mpSurfaceMachine = this;
            container.addEventListener('touchstart', this._handleContainerCaptureTouch, true);
            container.addEventListener('pointerdown', this._handleContainerCaptureTouch, true);
            container.addEventListener('contextmenu', this._handleContainerCaptureTouch, true);
            container.addEventListener('focusin', this._handleFocusIn, true);
            container.addEventListener('focusout', this._handleFocusOut, true);
            // 全局 Shadow DOM 键盘隔离盾：任何内部输入框的按键事件严禁冒泡越过 <miss-player-root> 触发宿主快捷键
            container.addEventListener('keydown', this._handleContainerKeyBubble);
            container.addEventListener('keyup', this._handleContainerKeyBubble);
            container.addEventListener('keypress', this._handleContainerKeyBubble);

            const rootNode = typeof container.getRootNode === 'function' ? container.getRootNode() : null;
            if (rootNode && rootNode !== document && rootNode !== container && typeof rootNode.addEventListener === 'function') {
                this._keyGuardRoot = rootNode;
                rootNode.addEventListener('keydown', this._handleContainerKeyBubble);
                rootNode.addEventListener('keyup', this._handleContainerKeyBubble);
                rootNode.addEventListener('keypress', this._handleContainerKeyBubble);
            }
            this._ensureEventSink();
        }
    }

    get playerContainer() {
        return (
            this.uiManager?.playerContainer ||
            document.querySelector('miss-player-root')?.shadowRoot?.querySelector('.tm-player-container') ||
            document.querySelector('.tm-player-container')
        );
    }

    /**
     * 判定当前 Shadow DOM 或宿主环境中是否有可编辑输入框处于活动状态
     * @returns {HTMLElement|null}
     */
    getActiveEditableElement() {
        const root = this.playerContainer?.getRootNode?.() || document;
        let active = (root && root.activeElement) ? root.activeElement : document.activeElement;
        while (active?.shadowRoot?.activeElement) {
            active = active.shadowRoot.activeElement;
        }
        return UISurfaceMachine.isEditableElement(active) ? active : null;
    }

    /**
     * 申请系统级焦点转移锁定 (进入防抖保护态，锁死键盘高度与面板物理坐标)
     */
    acquireFocusLock() {
        this.isFocusLocked = true;
        this._lastInputInteractionTime = Date.now();
        if (this._focusLockTimer) {
            clearTimeout(this._focusLockTimer);
            this._focusLockTimer = null;
        }
    }

    /**
     * 释放系统级焦点转移锁定 (等待 350ms 焦点交接缓冲窗口)
     * @param {number} [delay=350]
     */
    releaseFocusLock(delay = 350) {
        if (this._focusLockTimer) {
            clearTimeout(this._focusLockTimer);
        }
        this._focusLockTimer = setTimeout(() => {
            this._focusLockTimer = null;
            const active = this.getActiveEditableElement();
            if (!active) {
                this.isFocusLocked = false;
                if (this.uiManager && typeof this.uiManager.collapseKeyboardLayout === 'function') {
                    this.uiManager.collapseKeyboardLayout();
                }
            }
        }, delay);
    }

    _handleContainerCaptureTouch(e) {
        if (!this.hasAnySurfaceOpen()) return;

        const target = e.target;
        const isEditable = UISurfaceMachine.isEditableElement(target) || UISurfaceMachine.isEditableEvent(e);
        if (isEditable) {
            this.acquireFocusLock();
        }

        // 核心防护：针对当前活动面板内部元素（发评抽屉、底栏、标签抽屉、设置面板、模态框、番号预览浮窗）的交互放行
        // 确保子元素正常接收 touchstart/pointerdown 以触发 iOS Safari 原生触摸聚焦与软键盘唤起
        const isInsideActiveSurface = Boolean(
            target?.closest?.('.tm-comment-submit-bar-wrapper, .tm-bottom-sheet-panel, .mp-s2-panel, .tm-custom-modal-overlay, .tm-custom-modal-dialog, .tm-report-modal-dialog, .tm-custom-modal-content, .tm-inline-remark-popover, .tm-tag-select-modal, .jc-code-preview-popover, .tm-subtitle-sheet, .tm-subtitle-panel, .mp-clip-popover, .mp-clip-mini-pill')
        );
        if (isInsideActiveSurface || isEditable) {
            if (!isEditable && e.type === 'contextmenu') {
                e.preventDefault();
            }
            return;
        }

        // 仅在点击背景遮罩或底层非活动区域时阻断事件冒泡穿透，杜绝 Stay App 或外部长按下载
        e.stopPropagation();
        if (e.type === 'contextmenu') {
            e.preventDefault();
        }
    }

    _handleFocusIn(e) {
        if (UISurfaceMachine.isEditableElement(e.target) || UISurfaceMachine.isEditableEvent(e)) {
            this.acquireFocusLock();
        }
    }

    _handleFocusOut() {
        // 当输入框失焦时，绝不立即收起布局，给予 350ms 焦点交接缓冲窗口 (Focus Transition Window)
        this.releaseFocusLock(350);
    }

    /**
     * 确保系统级全局事件黑洞网 (Event Sink Backdrop) 存在并挂载
     */
    _ensureEventSink() {
        const container = this.playerContainer;
        if (!container) return null;
        let sink = container.querySelector('.tm-surface-event-sink');
        if (!sink) {
            sink = document.createElement('div');
            sink.className = 'tm-surface-event-sink';

            // 系统级黑洞吞噬：捕获阶段拦截并吞噬所有不需要的手势与长按穿透
            const swallow = (e) => {
                e.stopPropagation();
                if (e.cancelable && e.type !== 'click') {
                    e.preventDefault();
                }
            };

            const events = [
                'touchstart', 'touchmove', 'touchend', 'touchcancel',
                'pointerdown', 'pointermove', 'pointerup', 'pointercancel',
                'mousedown', 'mousemove', 'mouseup',
                'contextmenu', 'gesturestart', 'gesturechange', 'gestureend'
            ];
            events.forEach(evt => {
                sink.addEventListener(evt, swallow, true);
            });

            sink.addEventListener('click', (e) => {
                e.stopPropagation();
                if (Date.now() - (this._lastInputInteractionTime || 0) < 350) return;
                this.dismissTopmost();
            }, true);

            const firstPanel = container.querySelector('.mp-s2-panel, .tm-bottom-sheet-panel, .tm-comment-submit-bar-wrapper, .tm-custom-modal-overlay, .jc-code-preview-popover');
            if (firstPanel) {
                container.insertBefore(sink, firstPanel);
            } else {
                container.appendChild(sink);
            }
        }
        this._eventSinkEl = sink;
        return sink;
    }

    /**
     * 激活指定互斥浮层，自动关闭此前处于打开状态的其他互斥浮层
     * @param {string} surfaceId - SURFACE_TYPES 枚举值
     * @param {Function} [closeFn] - 该浮层的关闭回调
     */
    activate(surfaceId, closeFn = null) {
        if (!surfaceId || surfaceId === SURFACE_TYPES.NONE) return;

        if (typeof closeFn === 'function') {
            this._surfaceClosers.set(surfaceId, closeFn);
        }

        // 若当前已有其他互斥浮层处于激活态，先干净关闭旧浮层
        if (this.activeSurface !== SURFACE_TYPES.NONE && this.activeSurface !== surfaceId) {
            const prevSurface = this.activeSurface;
            const prevCloser = this._surfaceClosers.get(prevSurface);
            this.activeSurface = surfaceId;
            this._syncContainerState();
            if (typeof prevCloser === 'function') {
                try {
                    prevCloser();
                } catch (_) {}
            }
        } else {
            this.activeSurface = surfaceId;
        }

        this._syncContainerState();
    }

    /**
     * 判断当前是否有任何互斥浮层或弹窗处于打开状态
     * @returns {boolean}
     */
    hasAnySurfaceOpen() {
        return this.activeSurface !== SURFACE_TYPES.NONE || (Array.isArray(this._modalStack) && this._modalStack.length > 0);
    }

    /**
     * 停用指定浮层并同步容器状态
     * @param {string} surfaceId
     */
    deactivate(surfaceId) {
        const hadSurface = this.activeSurface === surfaceId;
        if (hadSurface) {
            this.activeSurface = SURFACE_TYPES.NONE;
            this.markDismissCooldown(380);
        }
        this._syncContainerState();
    }

    /**
     * 关闭当前激活的互斥浮层
     */
    closeActiveSurface() {
        if (this.activeSurface === SURFACE_TYPES.NONE) return false;
        const current = this.activeSurface;
        const closer = this._surfaceClosers.get(current);
        this.activeSurface = SURFACE_TYPES.NONE;
        this.markDismissCooldown(380);
        this._syncContainerState();
        if (typeof closer === 'function') {
            try {
                closer();
            } catch (_) {}
        }
        return true;
    }

    /**
     * 顶层模态框入栈 (createModal)
     * @param {HTMLElement} modalEl
     * @param {Function} closeFn
     */
    pushModal(modalEl, closeFn) {
        this._modalStack = this._modalStack.filter(item => item.modalEl !== modalEl);
        this._modalStack.push({ modalEl, closeFn });
        this._syncContainerState();
    }

    /**
     * 顶层模态框出栈
     * @param {HTMLElement} modalEl
     */
    popModal(modalEl) {
        const prevLen = this._modalStack.length;
        this._modalStack = this._modalStack.filter(item => item.modalEl !== modalEl);
        if (this._modalStack.length < prevLen) {
            this.markDismissCooldown(380);
        }
        this._syncContainerState();
    }

    /**
     * 标记浮层/弹窗刚刚关闭后的防穿透余波冷却期 (覆盖 iOS Safari 300ms 触摸-点击合成周期)
     * @param {number} [durationMs=380]
     */
    markDismissCooldown(durationMs = 380) {
        const until = Date.now() + Math.max(0, durationMs);
        if (until > this._dismissCooldownUntil) {
            this._dismissCooldownUntil = until;
        }
        const container = this.playerContainer;
        if (container) {
            container.classList.add('is-overlay-cooldown');
        }
        if (this._cooldownTimer) {
            clearTimeout(this._cooldownTimer);
        }
        const delay = Math.max(0, this._dismissCooldownUntil - Date.now()) + 16;
        this._cooldownTimer = setTimeout(() => {
            this._cooldownTimer = null;
            if (Date.now() >= this._dismissCooldownUntil) {
                const currentContainer = this.playerContainer;
                if (currentContainer) {
                    currentContainer.classList.remove('is-overlay-cooldown');
                }
            }
        }, delay);
    }

    isWithinDismissCooldown() {
        return Date.now() < (this._dismissCooldownUntil || 0);
    }

    isInteractionBlocked() {
        return this.hasAnySurfaceOpen() || this.isWithinDismissCooldown();
    }

    /**
     * 按 LIFO 顺序关闭最顶层弹窗或浮层 (用于 Escape 键或手势返回)
     * @returns {boolean} 是否消费了关闭动作
     */
    dismissTopmost() {
        // 1. 优先关闭最顶层 Modal
        while (this._modalStack.length > 0) {
            const top = this._modalStack.pop();
            if (top && top.modalEl && top.modalEl.isConnected) {
                this.markDismissCooldown(380);
                if (typeof top.closeFn === 'function') {
                    top.closeFn();
                    return true;
                }
            }
        }

        // 2. 若评论发表栏内的高光选择子抽屉打开，先收起子抽屉
        if (this.activeSurface === SURFACE_TYPES.COMMENT_COMPOSER) {
            const composer = this.uiManager?.controlManager?.commentPanel?.composer;
            if (composer?.tagSelectModal?.classList?.contains('visible')) {
                composer.closeTagSelectModal();
                return true;
            }
        }

        // 3. 关闭当前互斥浮层
        if (this.activeSurface !== SURFACE_TYPES.NONE) {
            return this.closeActiveSurface();
        }

        return false;
    }

    _handleContainerKeyBubble(e) {
        if (UISurfaceMachine.isEditableEvent(e)) {
            e.stopPropagation();
        }
    }

    _handleGlobalKeyDown(e) {
        if (e.key !== 'Escape') return;
        if (e.isComposing || e.keyCode === 229) return;
        if (!document.body?.classList.contains('tm-player-active')) return;
        if (this._modalStack.length > 0 || this.activeSurface !== SURFACE_TYPES.NONE) {
            e.preventDefault();
            e.stopPropagation();
            this.dismissTopmost();
        }
    }

    _syncContainerState() {
        const container = this.playerContainer;
        const hasAny = this.hasAnySurfaceOpen();
        if (container) {
            container.dataset.activeSurface = this.activeSurface;
            container.dataset.hasOverlay = hasAny ? 'true' : 'false';
            for (const [surface, cls] of Object.entries(SURFACE_CLASS_MAP)) {
                container.classList.toggle(cls, this.activeSurface === surface);
            }
            container.classList.toggle('has-modal-open', this._modalStack.length > 0);
            container.classList.toggle('has-any-surface-open', hasAny);

            const sink = this._ensureEventSink();
            if (sink) {
                sink.classList.toggle('visible', hasAny);
            }
        }
        const videoWrapper = this.uiManager?.videoWrapper;
        if (videoWrapper) {
            videoWrapper.inert = hasAny;
            if (hasAny) videoWrapper.setAttribute('aria-hidden', 'true');
            else videoWrapper.removeAttribute('aria-hidden');
        }
        if (typeof document !== 'undefined' && document.body) {
            document.body.classList.toggle('tm-settings-active', this.activeSurface === SURFACE_TYPES.SETTINGS);
        }
        if (!hasAny) {
            this.isFocusLocked = false;
            if (this._focusLockTimer) {
                clearTimeout(this._focusLockTimer);
                this._focusLockTimer = null;
            }
        }
        if (this.uiManager && typeof this.uiManager.updatePortraitVideoHeight === 'function') {
            this.uiManager.updatePortraitVideoHeight();
        }
    }

    cleanup() {
        if (typeof document !== 'undefined') {
            document.removeEventListener('keydown', this._keyDownHandler, true);
            document.body?.classList.remove('tm-settings-active');
        }
        const container = this.playerContainer;
        if (container) {
            container.removeEventListener('touchstart', this._handleContainerCaptureTouch, true);
            container.removeEventListener('pointerdown', this._handleContainerCaptureTouch, true);
            container.removeEventListener('contextmenu', this._handleContainerCaptureTouch, true);
            container.removeEventListener('focusin', this._handleFocusIn, true);
            container.removeEventListener('focusout', this._handleFocusOut, true);
            container.removeEventListener('keydown', this._handleContainerKeyBubble);
            container.removeEventListener('keyup', this._handleContainerKeyBubble);
            container.removeEventListener('keypress', this._handleContainerKeyBubble);
            container.classList.remove('is-overlay-cooldown');
            if (container.__mpSurfaceMachine === this) {
                delete container.__mpSurfaceMachine;
            }
        }
        if (this._keyGuardRoot) {
            this._keyGuardRoot.removeEventListener('keydown', this._handleContainerKeyBubble);
            this._keyGuardRoot.removeEventListener('keyup', this._handleContainerKeyBubble);
            this._keyGuardRoot.removeEventListener('keypress', this._handleContainerKeyBubble);
            this._keyGuardRoot = null;
        }
        if (this._focusLockTimer) {
            clearTimeout(this._focusLockTimer);
            this._focusLockTimer = null;
        }
        if (this._cooldownTimer) {
            clearTimeout(this._cooldownTimer);
            this._cooldownTimer = null;
        }
        this._dismissCooldownUntil = 0;
        this.isFocusLocked = false;
        this._modalStack = [];
        this._surfaceClosers.clear();
        this.activeSurface = SURFACE_TYPES.NONE;
        this._initialized = false;
        UISurfaceMachine.unregisterInstance(this);
    }
}

/**
 * 绑定保持输入框焦点的辅助按钮（防止 iOS Safari 点击按钮时触发 input blur 导致虚拟键盘闪退收起）
 * @param {HTMLElement} btn - 按钮或可点击元素
 * @param {Function} handler - 点击执行逻辑 (e) => void
 * @param {Function} getInputFn - 返回当前应保持焦点的输入框元素 () => HTMLInputElement|null
 * @param {Object} [options]
 * @param {boolean} [options.alwaysFocus=false] - 若为 true，即使按压前未聚焦也强制聚焦输入框；若为 false，仅在按压前已聚焦时恢复焦点
 * @param {Function} [options.onTouchTimestamp] - 记录触控时间戳的回调
 */
export function bindKeepFocusAction(btn, handler, getInputFn, options = {}) {
    if (!btn || typeof handler !== 'function') return;
    const {
        alwaysFocus = false,
        onTouchTimestamp = null,
        allowScroll = false,
        getScrollContainer = null,
        moveThresholdPx = 8
    } = options;
    let lastTouchExecTime = 0;
    let lastTouchSuppressClickTime = 0;
    let focusedInputBeforePress = null;
    let touchState = null;

    const captureFocusState = () => {
        if (typeof onTouchTimestamp === 'function') onTouchTimestamp(Date.now());
        const candidate = typeof getInputFn === 'function' ? getInputFn() : null;
        if (!candidate) {
            focusedInputBeforePress = null;
            return;
        }
        if (alwaysFocus) {
            focusedInputBeforePress = candidate;
            return;
        }
        const root = candidate.getRootNode?.();
        const active = (root && root.activeElement) ? root.activeElement : document.activeElement;
        focusedInputBeforePress = (active === candidate) ? candidate : null;
    };

    const restoreFocusIfNeeded = () => {
        const target = focusedInputBeforePress || (alwaysFocus && typeof getInputFn === 'function' ? getInputFn() : null);
        if (target && typeof target.focus === 'function') {
            try {
                target.focus({ preventScroll: true });
            } catch (_) {
                target.focus();
            }
        }
    };

    btn.addEventListener('mousedown', (e) => {
        e.stopPropagation();
        captureFocusState();
        if (e.cancelable) e.preventDefault();
    });

    btn.addEventListener('pointerdown', (e) => {
        e.stopPropagation();
        captureFocusState();
        if (e.pointerType === 'mouse' && e.cancelable) {
            e.preventDefault();
        }
    });

    btn.addEventListener('touchstart', (e) => {
        if (!allowScroll) {
            e.stopPropagation();
        }
        captureFocusState();
        const t = e.touches?.[0] || e.changedTouches?.[0] || null;
        const scroller = typeof getScrollContainer === 'function' ? getScrollContainer() : null;
        touchState = {
            x: Number(t?.clientX) || 0,
            y: Number(t?.clientY) || 0,
            moved: false,
            cancelled: false,
            scrollLeft: Number(scroller?.scrollLeft) || 0,
            scrollTop: Number(scroller?.scrollTop) || 0
        };
        if (!allowScroll && e.cancelable) {
            e.preventDefault();
        }
    }, { passive: allowScroll });

    if (allowScroll) {
        btn.addEventListener('touchmove', (e) => {
            if (!touchState) return;
            const t = e.touches?.[0] || e.changedTouches?.[0] || null;
            if (!t) return;
            if (Math.abs(t.clientX - touchState.x) > moveThresholdPx || Math.abs(t.clientY - touchState.y) > moveThresholdPx) {
                touchState.moved = true;
            }
        }, { passive: true });

        btn.addEventListener('touchcancel', () => {
            if (touchState) {
                touchState.cancelled = true;
            }
            lastTouchSuppressClickTime = Date.now();
        }, { passive: true });
    }

    btn.addEventListener('touchend', (e) => {
        if (!allowScroll) {
            e.stopPropagation();
        }
        if (typeof onTouchTimestamp === 'function') onTouchTimestamp(Date.now());

        if (allowScroll) {
            const t = e.changedTouches?.[0] || e.touches?.[0] || null;
            const scroller = typeof getScrollContainer === 'function' ? getScrollContainer() : null;
            const movedByDelta = Boolean(
                touchState && t &&
                (Math.abs(t.clientX - touchState.x) > moveThresholdPx || Math.abs(t.clientY - touchState.y) > moveThresholdPx)
            );
            const movedByScroll = Boolean(
                touchState && scroller &&
                (Math.abs((Number(scroller.scrollLeft) || 0) - touchState.scrollLeft) > 2 ||
                 Math.abs((Number(scroller.scrollTop) || 0) - touchState.scrollTop) > 2)
            );
            const isSwipeOrCancelled = Boolean(touchState && (touchState.moved || touchState.cancelled || movedByDelta || movedByScroll));
            touchState = null;

            if (isSwipeOrCancelled) {
                lastTouchSuppressClickTime = Date.now();
                restoreFocusIfNeeded();
                return;
            }
        }

        if (e.cancelable) e.preventDefault();
        lastTouchExecTime = Date.now();
        handler(e);
        restoreFocusIfNeeded();
    }, { passive: false });

    btn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (typeof onTouchTimestamp === 'function') onTouchTimestamp(Date.now());
        const now = Date.now();
        if (now - lastTouchExecTime < 450 || now - lastTouchSuppressClickTime < 450) return;
        handler(e);
        restoreFocusIfNeeded();
    });
}

/**
 * 绑定底部浮层内的提交/关闭按钮（防止 iOS Safari 在 touchstart 阶段提前触发 input blur 导致底栏瞬间下沉 336px 丢失点击）
 * @param {HTMLElement} btn
 * @param {Function} handler
 * @param {Function} [onTouchTimestamp]
 */
export function bindActionWithoutBlurShift(btn, handler, onTouchTimestamp = null) {
    if (!btn || typeof handler !== 'function') return;
    let lastTouchExecTime = 0;

    btn.addEventListener('mousedown', (e) => {
        e.stopPropagation();
        if (typeof onTouchTimestamp === 'function') onTouchTimestamp(Date.now());
        if (e.cancelable) e.preventDefault();
    });

    btn.addEventListener('touchstart', (e) => {
        e.stopPropagation();
        if (typeof onTouchTimestamp === 'function') onTouchTimestamp(Date.now());
        if (e.cancelable) e.preventDefault();
    }, { passive: false });

    btn.addEventListener('touchend', (e) => {
        e.stopPropagation();
        if (typeof onTouchTimestamp === 'function') onTouchTimestamp(Date.now());
        if (e.cancelable) e.preventDefault();
        lastTouchExecTime = Date.now();
        handler(e);
    }, { passive: false });

    btn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (typeof onTouchTimestamp === 'function') onTouchTimestamp(Date.now());
        if (Date.now() - lastTouchExecTime < 450) return;
        handler(e);
    });
}
