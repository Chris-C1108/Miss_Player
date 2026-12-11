import { BlurPlaybackManager } from './BlurPlaybackManager.js';
import { enforceInlinePlayback } from '../../utils/iosInline.js';
import { UISurfaceMachine } from '../state/UISurfaceMachine.js';

/**
 * 事件管理器类 - 负责事件监听和处理
 */
export class EventManager {
    constructor(playerCore, uiElements, managers, onClose = null) {
        // 核心引用
        this.playerCore = playerCore;
        this.targetVideo = playerCore.targetVideo;
        
        // UI元素引用
        this.uiElements = uiElements;
        
        // 管理器引用
        this.managers = managers;

        // 统一关闭回调 (优先调用 CustomVideoPlayer.close() 执行完整注销)
        this.onClose = onClose;
        
        // 状态变量
        this.resizeObserver = null;      // ResizeObserver 实例
        this.clickLock = false;          // 防止快速多次点击视频区域
        this.clickLockTimeout = null;    // 点击锁定计时器
    }
    
    /**
     * 初始化事件管理器
     */
    init() {
        console.log('[EventManager] 初始化事件管理器');
        
        // 初始化调试日志窗口并挂载到 window 上 (已关闭)
        // window.tmDebugLogger = new DebugLogger();
        // window.tmDebugLogger.init();
        
        // 绑定基本方法
        this.handleWindowResizeBound = this.handleWindowResize.bind(this);
        this.handleContainerResizeBound = this.handleContainerResize.bind(this);
        
        // 调试窗口滚动事件 (已关闭，不绑定以优化滚动性能)
        this.handleWindowScrollDebugBound = null;

        // 追踪触碰起始坐标与视频区上滑穿透手势决策
        this._touchStartX = 0;
        this._touchStartY = 0;
        this._touchStartInVideo = false;
        this._touchScrollGestureDecided = null; // 'allow-up' | 'block' | null
        const findNodeInEventPath = (e, selector) => {
            const path = typeof e.composedPath === 'function' ? e.composedPath() : [];
            const targetEl = path[0] || e.target;
            if (targetEl && typeof targetEl.closest === 'function') {
                const match = targetEl.closest(selector);
                if (match) return match;
            }
            for (const node of path) {
                if (node && node.nodeType === 1 && typeof node.matches === 'function' && node.matches(selector)) {
                    return node;
                }
            }
            return null;
        };

        this.handleTouchStartBound = (e) => {
            if (e.touches && e.touches.length > 0) {
                this._touchStartX = e.touches[0].clientX;
                this._touchStartY = e.touches[0].clientY;
                this._touchScrollGestureDecided = null;
                const inVideo = Boolean(findNodeInEventPath(e, '.tm-video-container'));
                const inNonScrollVideoChild = Boolean(findNodeInEventPath(
                    e,
                    '.tm-control-button, .tm-button-container, .tm-control-buttons, .tm-control-panel, .tm-video-minimap, .tm-subtitle-overlay'
                ));
                const uiMgr = this.managers?.uiManager;
                const blockedByOverlay = Boolean(uiMgr?.surfaceMachine?.isInteractionBlocked?.());
                this._touchStartInVideo = inVideo && !inNonScrollVideoChild && !blockedByOverlay;
                if (inVideo && window.tmDebugLogger) {
                    window.tmDebugLogger.log(`touchStart video. Y: ${this._touchStartY}, scrollY: ${window.scrollY}`);
                }
            }
        };

        // 阻止右键/长按菜单（输入框除外，使用 composedPath 穿透 Shadow DOM 放行原生复制粘贴菜单）
        this.handleContextMenuBound = (e) => {
            const realTarget = (typeof e.composedPath === 'function' ? e.composedPath()[0] : null) || e.target;
            if (UISurfaceMachine.isEditableElement(realTarget) || UISurfaceMachine.isEditableEvent(e)) {
                return;
            }
            e.preventDefault();
            e.stopPropagation();
        };

        // 阻止穿透滚动逻辑：视频区仅放行上滑手势穿透驱动宿主滚动（触发 Safari 自动全屏），其余手势与组件精确拦截
        this.handleScrollPreventionBound = (e) => {
            const findInPath = (selector) => findNodeInEventPath(e, selector);

            const inVideoContainer = findInPath('.tm-video-container');
            if (inVideoContainer) {
                if (e.type === 'touchmove' && this._touchStartInVideo && e.touches && e.touches.length > 0) {
                    const uiMgr = this.managers?.uiManager;
                    if (uiMgr?.isLongPress || uiMgr?.surfaceMachine?.isInteractionBlocked?.()) {
                        this._touchScrollGestureDecided = 'block';
                    }

                    if (this._touchScrollGestureDecided === 'allow-up') {
                        // 上滑手势已锁定穿透，禁止调用 preventDefault()，让 iOS Safari 原生滚动折叠工具栏
                        return;
                    }
                    if (this._touchScrollGestureDecided !== 'block') {
                        const dx = e.touches[0].clientX - this._touchStartX;
                        const dy = e.touches[0].clientY - this._touchStartY;
                        const absX = Math.abs(dx);
                        const absY = Math.abs(dy);

                        if (dy < 0 && absY >= absX) {
                            const swipeMgr = this.managers?.swipeManager;
                            const canPanUp = Boolean(swipeMgr && typeof swipeMgr.canPanUp === 'function' && swipeMgr.canPanUp());
                            if (canPanUp) {
                                if (absY > 2) {
                                    this._touchScrollGestureDecided = 'block';
                                }
                            } else {
                                if (absY > 2) {
                                    this._touchScrollGestureDecided = 'allow-up';
                                }
                                return;
                            }
                        }
                        if (dy === 0 && absX <= 4) {
                            return;
                        }
                        // 明显向下、横向拖拽或竖屏视频纵轴可上移时锁定拦截，保留下拉关闭与横/纵向平移手势
                        if (dy > 3 || (absX > absY && absX > 4) || this._touchScrollGestureDecided === 'block') {
                            this._touchScrollGestureDecided = 'block';
                        } else {
                            return;
                        }
                    }
                }

                if (e.cancelable) {
                    e.preventDefault();
                }
                return;
            }

            // 针对水平滚动容器（标签页栏与评论源选项卡），只允许水平滑动，阻止垂直滑动以防穿透
            const horizontalScrollContainer = findInPath('.tm-tab-scroll-container');
            if (horizontalScrollContainer) {
                if (e.type === 'touchmove') {
                    if (e.touches && e.touches.length > 0) {
                        const currentX = e.touches[0].clientX;
                        const currentY = e.touches[0].clientY;
                        const diffX = Math.abs(currentX - this._touchStartX);
                        const diffY = Math.abs(currentY - this._touchStartY);
                        
                        if (diffY > diffX) {
                            if (e.cancelable) {
                                e.preventDefault();
                            }
                            if (window.tmDebugLogger) {
                                window.tmDebugLogger.log(`horizontal touchmove vertical block. diffY: ${currentY - this._touchStartY}`);
                            }
                        } else {
                            if (window.tmDebugLogger) {
                                window.tmDebugLogger.log(`horizontal touchmove allow. diffX: ${currentX - this._touchStartX}`);
                            }
                        }
                    }
                }
                return;
            }
            
            // 允许设置菜单面板、快进滑动条、评论区、高光选择抽屉及弹窗内部滚动容器正常在组件内自由滚动，配合 overscroll-behavior: contain 防止边界穿透
            const scrollableSelector = '.mp-s2-panel, .mp-s2-scroll, .mp-batch-float, .mp-batch-float-body, .mp-batch-float-log, .tm-comment-section-body, .tm-bottom-sheet-panel, .tm-bottom-sheet-list, .tm-tag-select-list, .tm-comment-submit-bar-wrapper, .tm-custom-modal-content';
            const inScrollable = typeof findInPath === 'function' ? findInPath(scrollableSelector) : e.target.closest(scrollableSelector);
            if (inScrollable) {
                return;
            }
            
            // 阻止其他所有组件的穿透滚动
            if (e.cancelable) {
                e.preventDefault();
            }
        };
        
        // 初始化点击状态锁
        this.clickLock = false;
        this.clickLockTimeout = null;
        
        // 注释绑定视频包装器点击，由UIManager统一处理
        // this.handleVideoWrapperClickBound = this.handleVideoWrapperClick.bind(this);
        // this.uiElements.videoWrapper.addEventListener('click', this.handleVideoWrapperClickBound);
        
        // 绑定按钮事件
        this.handleCloseButtonClickBound = this.handleCloseButtonClick.bind(this);
        if (this.uiElements.closeBtn) {
            this.uiElements.closeBtn.addEventListener('click', this.handleCloseButtonClickBound);
        }
        
        this.handleSettingsButtonClickBound = this.handleSettingsButtonClick.bind(this);
        if (this.uiElements.settingsBtn) {
            this.uiElements.settingsBtn.addEventListener('click', this.handleSettingsButtonClickBound);
        }
        
        // 添加窗口大小变化事件
        window.addEventListener('resize', this.handleWindowResizeBound);
        
        // 设置容器大小观察器
        if (this.uiElements.container && typeof ResizeObserver !== 'undefined') {
            this.resizeObserver = new ResizeObserver(this.handleContainerResizeBound);
            this.resizeObserver.observe(this.uiElements.container);
        }
        
        // 阻止穿透滚动：除视频画面区域和可滚动评论内容外，阻止默认的 touchmove/wheel 事件以防止穿透到原始网页
        this._toggleScrollListeners(true);
        
        // 设置视频事件监听器
        this.initVideoEventListeners();
    }

    /**
     * 切换穿透滚动与上下文菜单监听器
     * @private
     */
    _toggleScrollListeners(add = true) {
        const method = add ? 'addEventListener' : 'removeEventListener';
        const scrollElements = [
            this.uiElements.playerContainer,
            this.uiElements.rootHost,
            this.uiElements.overlay
        ];
        scrollElements.forEach(el => {
            if (!el) return;
            el[method]('touchstart', this.handleTouchStartBound, { passive: true });
            el[method]('touchmove', this.handleScrollPreventionBound, { passive: false });
            el[method]('wheel', this.handleScrollPreventionBound, { passive: false });
        });

        // 在捕获阶段坚决拦截右键与长按菜单，覆盖全屏容器、覆盖层与视频层
        const contextElements = [
            this.uiElements.playerContainer,
            this.uiElements.rootHost,
            this.uiElements.overlay,
            this.uiElements.videoWrapper,
            this.targetVideo
        ];
        contextElements.forEach(el => {
            if (!el) return;
            el[method]('contextmenu', this.handleContextMenuBound, true);
        });
    }
    
    /**
     * 初始化视频事件监听器
     */
    initVideoEventListeners() {
        // 视频元数据加载完成监听
        this.handleMetadataLoadedBound = () => {
            if (this.managers.progressManager) this.managers.progressManager.updateProgressBar();
            if (this.managers.loopManager) {
                this.managers.loopManager.updateLoopTimeDisplay();
                this.managers.loopManager.updateLoopMarkers();
            }
            this._notifyLayoutChanged();
        };
        this.targetVideo.addEventListener('loadedmetadata', this.handleMetadataLoadedBound);
        
        // 视频可以播放时也更新容器高度
        this.handleCanPlayBound = () => {
            if (this.managers.uiManager) {
                this.managers.uiManager.updateContainerMinHeight();
            }
            
            // 更新SwipeManager以处理动态视频宽度
            if (this.managers.swipeManager) {
                this.managers.swipeManager.updateSize();
            }

            // 初始大小确定，更新评论区初始位置
            if (this.managers.controlManager && this.managers.controlManager.commentPanel) {
                this.managers.controlManager.commentPanel.updatePosition();
            }
        };
        this.targetVideo.addEventListener('canplay', this.handleCanPlayBound);
        
        // 视频尺寸变化时更新
        this.handleVideoResizeBound = () => {
            if (this.managers.uiManager) {
                this.managers.uiManager.updateContainerMinHeight();
            }
            
            // 更新SwipeManager以处理动态视频宽度
            if (this.managers.swipeManager) {
                this.managers.swipeManager.updateSize();
            }

            // 视频尺寸变化时更新评论区位置
            if (this.managers.controlManager && this.managers.controlManager.commentPanel) {
                this.managers.controlManager.commentPanel.updatePosition();
            }
        };
        this.targetVideo.addEventListener('resize', this.handleVideoResizeBound);
        
        // 监听视频播放状态变化
        this.handlePlayBound = () => {
            // 每次播放时二次强化 inline 播放属性，防止宿主脚本动态移除或重构导致 iOS 进入默认全屏
            if (this.targetVideo) {
                enforceInlinePlayback(this.targetVideo);
            }

            if (this.managers.controlManager) {
                this.managers.controlManager.updatePlayPauseButton();
            }
            // 播放时如果处于横屏，设置定时隐藏控制界面
            if (this.managers.uiManager && this.managers.uiManager.isLandscape) {
                this.managers.uiManager.autoHideControls();
            }
        };
        this.targetVideo.addEventListener('play', this.handlePlayBound);
        
        this.handlePauseBound = () => {
            if (this.managers.controlManager) {
                this.managers.controlManager.updatePlayPauseButton();
                this.managers.controlManager.showPauseIndicator();
            }
        };
        this.targetVideo.addEventListener('pause', this.handlePauseBound);

        // 挂载失焦控制与后台播放状态管理
        BlurPlaybackManager.attachPlayer(this.targetVideo, this.playerCore);
    }
    

    
    /**
     * 处理关闭按钮点击事件
     */
    handleCloseButtonClick() {
        console.log('[EventManager] 处理关闭按钮点击');

        // 通知父页面折叠 iframe 全屏
        try {
            if (window.self !== window.top) {
                window.top.postMessage({ type: 'MP_IFRAME_COLLAPSE' }, '*');
            }
        } catch (_) {}

        if (typeof this.onClose === 'function') {
            this.onClose();
        } else {
            // 降级兜底：先移除所有事件监听器，再关闭播放器核心并完整传递 rootHost
            this.cleanup();
            this.playerCore.close(
                this.uiElements.overlay, 
                this.uiElements.container,
                this.uiElements.playerContainer,
                this.uiElements.rootHost
            );
        }
    }
    
    /**
     * 处理设置按钮点击事件
     */
    handleSettingsButtonClick(e) {
        if (e) e.stopPropagation();
        if (this.managers.settingsV2Manager) {
            this.managers.settingsV2Manager.toggle();
        } else if (this.managers.settingsManager) {
            this.managers.settingsManager.toggleSettingsPanel();
        }
    }
    
    /**
     * 处理窗口大小变化
     */
    handleWindowResize() {
        // 更新视频大小和位置
        if (this.managers.uiManager) {
            this.managers.uiManager.updateContainerMinHeight();
        }
        
        if (this.managers.dragManager) {
            this.managers.dragManager.updateHandlePosition();
            this.managers.dragManager.restoreControlPanelPosition();
        }
        
        // 更新SwipeManager以处理动态视频宽度
        if (this.managers.swipeManager) {
            this.managers.swipeManager.updateSize();
        }

        // 同步更新评论区全屏面板的 Top 偏移量
        if (this.managers.controlManager && this.managers.controlManager.commentPanel) {
            this.managers.controlManager.commentPanel.updatePosition();
        }
    }
    
    /**
     * 处理容器大小变化 (由 ResizeObserver 触发)
     */
    /**
     * 统一通知相关 Manager 布局和尺寸发生改变
     * @private
     */
    _notifyLayoutChanged() {
        if (this.managers.dragManager) this.managers.dragManager.updateHandlePosition();
        if (this.managers.uiManager) this.managers.uiManager.updateContainerMinHeight();
        if (this.managers.swipeManager) this.managers.swipeManager.updateSize();
        if (this.managers.controlManager?.commentPanel) this.managers.controlManager.commentPanel.updatePosition();
    }

    /**
     * 处理容器大小调整事件
     */
    handleContainerResize() {
        this._notifyLayoutChanged();
    }
    
    /**
     * 清理所有事件监听器
     */
    cleanup() {
        console.log('[EventManager] 清理所有事件监听器');
        
        // 移除窗口事件
        window.removeEventListener('resize', this.handleWindowResizeBound);
        
        // 停止ResizeObserver
        if (this.resizeObserver) {
            this.resizeObserver.disconnect();
            this.resizeObserver = null;
        }
        
        // 清除计时器
        if (this.clickLockTimeout) {
            clearTimeout(this.clickLockTimeout);
            this.clickLockTimeout = null;
        }
        
        // 视频包装器点击事件已由UIManager统一处理，此处不需要移除
        
        // 移除关闭按钮事件
        if (this.uiElements.closeBtn) {
            this.uiElements.closeBtn.removeEventListener('click', this.handleCloseButtonClickBound);
        }
        
        // 移除设置按钮事件
        if (this.uiElements.settingsBtn) {
            this.uiElements.settingsBtn.removeEventListener('click', this.handleSettingsButtonClickBound);
        }
        
        // 移除视频事件监听器
        if (this.targetVideo) {
            this.targetVideo.removeEventListener('loadedmetadata', this.handleMetadataLoadedBound);
            this.targetVideo.removeEventListener('canplay', this.handleCanPlayBound);
            this.targetVideo.removeEventListener('resize', this.handleVideoResizeBound);
            this.targetVideo.removeEventListener('play', this.handlePlayBound);
            this.targetVideo.removeEventListener('pause', this.handlePauseBound);
        }
        
        // 移除穿透滚动阻止事件
        this._toggleScrollListeners(false);
        if (this.handleWindowScrollDebugBound) {
            window.removeEventListener('scroll', this.handleWindowScrollDebugBound);
        }
        if (window.tmDebugLogger) {
            window.tmDebugLogger.destroy();
            window.tmDebugLogger = null;
        }
    }
} 