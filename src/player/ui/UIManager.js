import playerStyles from './style.css?inline';

let cachedShadowStyleSheet = null;
function getCachedShadowStyleSheet() {
    if (cachedShadowStyleSheet) return cachedShadowStyleSheet;
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(playerStyles);
    cachedShadowStyleSheet = sheet;
    return cachedShadowStyleSheet;
}
import { ViewportKeyboardAdapter, mountRootHostToTopLayer } from './ViewportKeyboardAdapter.js';
/**
 * UI管理器类 - 负责创建和管理播放器UI元素
 */
import { delegateEvent } from '../../utils/index.js';
import { LAYOUT_LEFT, LAYOUT_RIGHT, COMMENTS_SHOW, COMMENTS_HIDE } from '../../constants/icons.js';
import {
    createOverlayElement,
    createContainerElement,
    createPlayerContainerElement,
    createResizeHandleElement,
    createCloseButtonElement,
    createSettingsButtonElement,
    createPeachIngestButtonElement,
    createSidebarControlButtons,
    createButtonContainerElement,
    createSettingsPanelElement,
    createSpeedIndicatorElement,
    getVideoTitle
} from './_uiFactories.js';
import { StrmIngestPipeline } from '../../services/StrmIngestPipeline.js';
import { PeachService } from '../../services/PeachService.js';
import { PeachWebBridge } from '../bridge/PeachWebBridge.js';
import { WebDavClient } from '../../sync/WebDavClient.js';
import { Toast } from '../../utils/index.js';
import { __, _f } from '../../constants/i18n.js';
import { getVideoCodeFromUrl } from '../../utils/videoCode.js';
import { enforceInlinePlayback } from '../../utils/iosInline.js';
import { UISurfaceMachine, SURFACE_TYPES } from '../state/UISurfaceMachine.js';


if (typeof customElements !== 'undefined' && !customElements.get('miss-player-root')) {
    customElements.define('miss-player-root', class MissPlayerRoot extends HTMLElement {
        constructor() {
            super();
            this.attachShadow({ mode: 'open' });
        }
    });
}

/**
 * 计算竖屏分栏模式下视频容器的自适应高度边界（单一权威数据源）
 * @param {Object} params
 * @returns {Object}
 */
export function computePortraitHeightBounds({
    viewportWidth = 390,
    viewportHeight = 844,
    videoWidth = 0,
    videoHeight = 0,
    headerHeight = 44,
    handleHeight = 18,
    controlPanelHeight = 0,
    commentPeekHeight = 58,
    safeAreaBottom = 0,
    isFloatingControlPanel = false
} = {}) {
    const w = Math.max(1, Number(viewportWidth) || 390);
    const h = Math.max(1, Number(viewportHeight) || 844);
    const headerH = Number.isFinite(Number(headerHeight)) ? Math.max(0, Number(headerHeight)) : 44;
    const handleH = Number.isFinite(Number(handleHeight)) ? Math.max(0, Number(handleHeight)) : 18;
    const peekBase = Number.isFinite(Number(commentPeekHeight)) ? Number(commentPeekHeight) : 58;
    const peekH = Math.max(48, peekBase) + Math.max(0, Number(safeAreaBottom) || 0);
    const peekMaxHeight = Math.max(180, Math.round(h - headerH - handleH - peekH));
    const maxHeight = isFloatingControlPanel
        ? Math.max(180, Math.round(Math.min(h * 0.85, h - headerH - handleH - 48)))
        : peekMaxHeight;

    const hasValidVideo = videoWidth > 0 && videoHeight > 0;
    const videoAspect = hasValidVideo ? (videoWidth / videoHeight) : (16 / 9);
    const isPortraitOrSquare = videoAspect <= 1.001;
    const isStrictPortraitVideo = hasValidVideo && videoAspect < 0.99;
    const naturalFitWidthHeight = Math.round(w / videoAspect);

    const minHeight = isPortraitOrSquare
        ? Math.round(Math.min(
            naturalFitWidthHeight,
            Math.max(180, Math.round(w * (9 / 16))),
            Math.round(h * 0.34),
            maxHeight
        ))
        : Math.round(Math.min(naturalFitWidthHeight, maxHeight));

    let safeAbovePanelHeight;
    if (isFloatingControlPanel) {
        safeAbovePanelHeight = Math.max(minHeight, Math.min(Math.round(h * 0.62), maxHeight));
    } else {
        const panelH = controlPanelHeight > 0 ? controlPanelHeight : Math.round(Math.min(268, h * 0.36));
        safeAbovePanelHeight = Math.max(minHeight, Math.min(Math.round(h - headerH - handleH - panelH), maxHeight));
    }

    const defaultExpandedHeight = isPortraitOrSquare
        ? Math.round(Math.max(minHeight, Math.min(naturalFitWidthHeight, safeAbovePanelHeight, maxHeight)))
        : Math.round(Math.max(minHeight, Math.min(w * (4 / 5), safeAbovePanelHeight, maxHeight)));

    const compactCommentHeight = isPortraitOrSquare
        ? Math.round(Math.max(minHeight, Math.min(naturalFitWidthHeight, Math.round(h * 0.40), safeAbovePanelHeight)))
        : minHeight;

    const hiddenImmersiveHeight = (isStrictPortraitVideo && !isFloatingControlPanel)
        ? Math.round(Math.max(minHeight, Math.min(naturalFitWidthHeight, peekMaxHeight, maxHeight)))
        : compactCommentHeight;

    const compactOverlayHeight = minHeight;

    return {
        minHeight,
        maxHeight,
        peekMaxHeight,
        commentPeekHeight: peekH,
        naturalFitWidthHeight,
        safeAbovePanelHeight,
        defaultExpandedHeight,
        compactCommentHeight,
        hiddenImmersiveHeight,
        compactOverlayHeight,
        videoAspect,
        isPortraitOrSquare,
        isStrictPortraitVideo
    };
}

export class UIManager {
    static lastKnownKeyboardHeight = 380;

    constructor(playerCore) {
        // 核心播放器引用
        this.playerCore = playerCore;
        this.targetVideo = playerCore.targetVideo;
        this.surfaceMachine = new UISurfaceMachine(this);
        if (this.playerCore) {
            this.playerCore.surfaceMachine = this.surfaceMachine;
            this.playerCore.uiManager = this;
        }
        if (typeof window !== 'undefined') {
            window.__missPlayerUIManager = this;
        }
        
        // UI 元素引用
        this.rootHost = null;
        this.shadowRoot = null;
        this.overlay = null;             // 背景遮罩
        this.container = null;           // 主容器
        this.playerContainer = null;     // 播放器容器
        this.videoWrapper = null;        // 视频包装器
        this.handleContainer = null;     // 句柄容器
        this.handle = null;              // 句柄元素
        this.closeBtn = null;            // 关闭按钮
        this.settingsBtn = null;         // 设置按钮
        this.peachIngestBtn = null;      // Peach 虚拟入库按钮
        this.settingsPanel = null;       // 设置面板
        this.buttonContainer = null;     // 按钮容器
        this.titleEl = null;             // 播放器顶部标题
        this.sidebarPosBtn = null;       // 侧栏位置切换按钮
        this.sidebarToggleBtn = null;    // 侧栏显示隐藏按钮
        
        // 屏幕方向状态
        this.isLandscape = typeof window !== 'undefined' ? (window.innerWidth > window.innerHeight) : false;

        // 侧边栏布局状态
        const state = this.playerCore.options.playerState;
        this.sidebarPosition = state ? state.settings.sidebarPosition : 'right';
        this._userManuallyToggledLandscapeSidebar = false;

        // 严格遵循业务准则设定初始显隐：
        // 1. 竖屏模式：默认展示评论区，且坚决不支持关闭
        // 2. 横屏 < 1024px：默认不展示评论区 (纯净全屏观影)
        // 3. PC 横屏 >= 1024px：默认展示评论区 (根据用户保存偏好或默认显示)
        if (!this.isLandscape) {
            this.isSidebarHidden = false;
        } else if (typeof window !== 'undefined' && window.innerWidth < 1024) {
            this.isSidebarHidden = true;
        } else {
            this.isSidebarHidden = state ? state.settings.sidebarHidden : false;
        }
        
        // 窗口和安全区
        this.safeArea = { top: 44, bottom: 34 };  // 默认安全区域值
        
        // 控制界面状态
        this.controlsVisible = true;
        this.controlsHideTimerId = null; // 使用ID代替timeout引用
        this.isMouseOverControls = false; // 鼠标是否在控制面板上
        
        // 方向感知的手动调整高度标记及数值
        this.isCustomResizedPortrait = false;
        this.isCustomResizedLandscape = false;
        this.customHeightPortrait = null;
        this.customHeightLandscape = null;
        this.customHiddenHeightPortrait = null;
        this.portraitHiddenSubState = 'immersive'; // 'immersive' | 'comments'
        
        // 关联管理器引用
        this.managers = {};
        
        // 导入样式
        this.loadStyles();
    }

    /**
     * 注册相关管理器引用
     * @param {Object} managers 管理器字典
     */
    setManagers(managers) {
        this.managers = Object.assign({}, this.managers, managers);
    }

    get controlManager() {
        return this.managers?.controlManager || this.playerCore?.controlManager;
    }

    get progressManager() {
        return this.managers?.progressManager || this.playerCore?.progressManager;
    }

    get dragManager() {
        return this.managers?.dragManager || this.playerCore?.dragManager;
    }

    get swipeManager() {
        return this.managers?.swipeManager || this.playerCore?.swipeManager;
    }

    /**
     * 手动调整高度标记的方向感知获取器
     */
    get isCustomResized() {
        return this.isLandscape ? this.isCustomResizedLandscape : this.isCustomResizedPortrait;
    }

    /**
     * 手动调整高度标记的方向感知设置器
     */
    set isCustomResized(val) {
        if (this.isLandscape) {
            this.isCustomResizedLandscape = val;
        } else {
            this.isCustomResizedPortrait = val;
        }
    }

    /**
     * 判断当前是否为悬浮控制面板模式（PC横屏或iPad竖屏及以上）
     * 移动端竖屏 (<=600px 竖屏) 为 iOS 键盘底板模式，非悬浮卡片；iPad 竖屏 (>600px) 或横屏下才为悬浮面板
     */
    get isFloatingControlPanel() {
        const isLandscape = this.isLandscape || (window.innerWidth > window.innerHeight);
        if (isLandscape) {
            return window.innerWidth >= 480;
        }
        return window.innerWidth > 600;
    }

    /**
     * 加载所需的样式文件
     */

    /**
     * 向 Shadow Root 注入播放器强隔离样式 (优先采用 adoptedStyleSheets，降级为 style 标签)
     * @param {ShadowRoot} shadowRoot
     */
    injectShadowStyles(shadowRoot) {
        if (!shadowRoot) return;
        try {
            if (shadowRoot.adoptedStyleSheets && typeof CSSStyleSheet !== 'undefined') {
                shadowRoot.adoptedStyleSheets = [getCachedShadowStyleSheet()];
                return;
            }
        } catch (_) {}

        if (!shadowRoot.querySelector('#tm-shadow-player-styles')) {
            const styleEl = document.createElement('style');
            styleEl.id = 'tm-shadow-player-styles';
            styleEl.textContent = playerStyles;
            shadowRoot.appendChild(styleEl);
        }
    }

    loadStyles() {
        // 不需要内联样式，样式已迁移到 style.css 文件中
        console.log('[UIManager] 样式已从外部 CSS 文件加载');
    }

    /**
     * 创建UI界面
     */
    createUI() {
        console.log('[UIManager] createUI started.');
        // 创建遮罩和视频容器
        this.createOverlayAndContainer();

        // 创建播放器容器
        this.createPlayerContainer();

        // 创建视频包装器
        this.createVideoWrapper();

        // 创建调整手柄
        this.createResizeHandle();

        // 创建关闭按钮
        this.createCloseButton();

        // 创建顶部标题
        this.createTitle();

        // 创建设置按钮
        this.createSettingsButton();
        
        // 创建 Peach 虚拟入库按钮
        this.createPeachIngestButton();
        
        // 创建侧边栏控制按钮
        this.createSidebarControls();
        
        // 创建按钮容器
        this.createButtonContainer();

        // 创建设置面板
        this.createSettingsPanel();
        
        // 添加屏幕方向变化监听（只设置window事件，overlay相关事件在组装DOM后设置）
        this.setupOrientationListener();

        if (this.surfaceMachine) {
            this.surfaceMachine.init();
        }

        console.log('[UIManager] UI基础元素创建完成');
        
        return {
            overlay: this.overlay,
            container: this.container,
            playerContainer: this.playerContainer,
            videoWrapper: this.videoWrapper,
            handleContainer: this.handleContainer,
            handle: this.handle,
            closeBtn: this.closeBtn,
            titleEl: this.titleEl,
            sidebarPosBtn: this.sidebarPosBtn,
            sidebarToggleBtn: this.sidebarToggleBtn,
            settingsBtn: this.settingsBtn,
            settingsPanel: this.settingsPanel,
            buttonContainer: this.buttonContainer
        };
    }

    /**
     * 创建遮罩和容器
     */
    createOverlayAndContainer() {
        this.overlay = createOverlayElement();
        this.container = createContainerElement();
        
        console.log('[UIManager] Container element created:', this.container);
        console.log('[UIManager] createOverlayAndContainer finished.');
    }

    /**
     * 创建播放器容器
     */
    createPlayerContainer() {
        this.playerContainer = createPlayerContainerElement(this.isSidebarHidden, this.sidebarPosition);
        const handPos = this.playerCore?.options?.playerState?.settings?.singleHandPosition || 'right';
        this.playerContainer.classList.toggle('tm-hand-left', handPos === 'left');
        this.playerContainer.classList.toggle('tm-hand-right', handPos !== 'left');

        // 核心滚动守卫：playerContainer 作为全屏固定视口，绝对禁止任何纵向或横向位移滚动
        this.playerContainer.addEventListener('scroll', () => {
            if (this.playerContainer.scrollTop !== 0) {
                this.playerContainer.scrollTop = 0;
            }
            if (this.playerContainer.scrollLeft !== 0) {
                this.playerContainer.scrollLeft = 0;
            }
        }, { passive: true });

        console.log('[UIManager] Player container created:', this.playerContainer);
    }

    /**
     * 创建视频包装器
     */
    createVideoWrapper() {
        this.videoWrapper = document.createElement('div');
        this.videoWrapper.className = 'tm-video-wrapper';

        // 获取待挂载的媒体节点 (若托管在自定义组件如 hlsjs-video 内，整装迁移容器以维持 slot 绑定与流引擎)
        const nodeToMount = this.playerCore?.mediaHostElement || this.targetVideo;

        // 如果节点已经在其他父容器中，从其父节点中迁移 (保持内部 slot 结构与子节点完整)
        if (nodeToMount && nodeToMount.parentNode && nodeToMount.parentNode !== this.videoWrapper) {
            nodeToMount.parentNode.removeChild(nodeToMount);
        }

        // 禁用原生视频控件并移除 controls 属性
        if (this.targetVideo) {
            this.targetVideo.controls = false;
            this.targetVideo.removeAttribute('controls');

            // 移除非标准子节点 (如原站播放器注入在 video 内部的 div 控制/封面节点)
            Array.from(this.targetVideo.children).forEach(child => {
                const tag = child.tagName ? child.tagName.toLowerCase() : '';
                if (tag !== 'track' && tag !== 'source') {
                    try { child.remove(); } catch (e) {}
                }
            });
        }

        enforceInlinePlayback(this.targetVideo);

        // 若处于 Safari 原生系统全屏中，主动退出
        if (this.targetVideo.webkitDisplayingFullscreen && typeof this.targetVideo.webkitExitFullscreen === 'function') {
            try { this.targetVideo.webkitExitFullscreen(); } catch (_) {}
        }

        // 添加视频或自定义媒体宿主容器到包装器
        this.videoWrapper.appendChild(nodeToMount);
        
        // 添加视频元数据加载事件，用于检测视频比例并动态更新标题与番号
        this.targetVideo.addEventListener('loadedmetadata', () => {
            this.updateVideoAspectRatio();
            this.updateTitle();
        });
        
        // 长按检测变量
        let longPressTimer = null;
        let isLongPress = false;
        let originalPlaybackRate = 1.0;
        this.isLongPress = false; // 挂载到实例上，暴露给外部模块如 VideoSwipeManager
        this._justFinishedLongPress = false;
        this.longPressStartX = 0;
        this.longPressStartY = 0;
        
        // 鼠标/触摸按下事件 - 开始检测长按
        const handlePointerDown = (e) => {
            // 1. 若当前存在任何打开的互斥浮层/模态框或刚关闭后的冷却窗口，严禁触发长按 3 倍速！
            if (this.surfaceMachine && this.surfaceMachine.isInteractionBlocked()) {
                return;
            }

            // 2. 确保点击事件不是从控制按钮、浮层面板或模态框冒泡上来的
            const nonVideoOverlaySelector = '.tm-control-panel, .tm-control-buttons, .tm-button-container, .tm-control-button, .tm-close-button, .tm-settings-button, .mp-s2-panel, .tm-bottom-sheet-panel, .tm-bottom-sheet-overlay, .tm-comment-submit-bar-wrapper, .tm-inline-remark-popover, .tm-custom-modal-overlay, .tm-custom-modal, .tm-report-modal-dialog, .jc-code-preview-popover, .tm-subtitle-sheet, .tm-subtitle-panel, .tm-subtitle-button, .tm-surface-event-sink';
            if (e.target.closest(nonVideoOverlaySelector)) {
                return;
            }
            
            // 清除可能存在的定时器
            if (longPressTimer) {
                clearTimeout(longPressTimer);
            }
            
            // 记录原始播放速度
            originalPlaybackRate = this.playerCore.targetVideo.playbackRate;
            isLongPress = false;
            this.isLongPress = false;
            
            // 记录初始触摸/指针位置
            const touch = e.type.includes('touch');
            const touchObj = touch && e.touches ? e.touches[0] : null;
            this.longPressStartX = touchObj ? touchObj.clientX : e.clientX;
            this.longPressStartY = touchObj ? touchObj.clientY : e.clientY;
            
            // 设置长按定时器 (380ms 灵敏启动，符合人机工学)
            longPressTimer = setTimeout(() => {
                // 触发长按事件
                isLongPress = true;
                this.isLongPress = true;
                // 保存当前播放速度
                originalPlaybackRate = this.playerCore.targetVideo.playbackRate;
                // 设置为3倍速
                this.playerCore.targetVideo.playbackRate = 3.0;
                
                // 添加视觉提示
                const speedIndicator = createSpeedIndicatorElement('3x');
                this.videoWrapper.appendChild(speedIndicator);
                
                // 触觉反馈
                if (window.navigator.vibrate) {
                    window.navigator.vibrate(40);
                }
                
                // 如果视频当前是暂停的，清除用户暂停意图锁并开始播放
                if (this.playerCore.targetVideo.paused) {
                    this.playerCore.userPauseIntent = false;
                    if (this.controlManager?.playbackController) {
                        this.controlManager.playbackController._userPauseIntent = false;
                    }
                    this.playerCore.targetVideo.play().catch(() => {});
                }
            }, 380);
        };
        
        // 指针/触摸移动事件 - 解决与拖拽/滑动的冲突 (放宽移动容差至 25px 防生理微颤)
        const handlePointerMove = (e) => {
            if (longPressTimer && !isLongPress) {
                const touch = e.type.includes('touch');
                const touchObj = touch && e.touches ? e.touches[0] : null;
                if (touch && !touchObj) return;
                
                const currentX = touchObj ? touchObj.clientX : e.clientX;
                const currentY = touchObj ? touchObj.clientY : e.clientY;
                
                const deltaX = currentX - this.longPressStartX;
                const deltaY = currentY - this.longPressStartY;
                const dist = Math.hypot(deltaX, deltaY);
                
                if (dist > 25) {
                    // 滑动距离大于 25px，取消长按 3 倍速检测，防止与左右拖拽/向下滑动冲突
                    clearTimeout(longPressTimer);
                    longPressTimer = null;
                }
            }
        };

        // 鼠标/触摸释放事件 - 结束长按
        const handlePointerUp = (e) => {
            // 清除长按定时器
            if (longPressTimer) {
                clearTimeout(longPressTimer);
                longPressTimer = null;
            }
            
            // 如果是长按状态，恢复原始播放速度并阻止冒泡
            if (isLongPress) {
                // 恢复原始播放速度
                this.playerCore.targetVideo.playbackRate = originalPlaybackRate;
                
                // 移除速度指示器
                const speedIndicator = this.videoWrapper.querySelector('.tm-speed-indicator');
                if (speedIndicator) {
                    speedIndicator.remove();
                }
                
                // 防止触发点击事件并加上时间窗保护
                e.preventDefault();
                e.stopPropagation();
                isLongPress = false;
                this.isLongPress = false;
                this._justFinishedLongPress = true;
                setTimeout(() => {
                    this._justFinishedLongPress = false;
                }, 240);
                return;
            }
        };
        
        // 鼠标/触摸移动离开事件 - 结束长按
        const handlePointerLeave = (e) => {
            // 在鼠标/触摸离开视频区域时也要清除长按
            if (longPressTimer) {
                clearTimeout(longPressTimer);
                longPressTimer = null;
            }
            
            // 如果是长按状态，恢复原始播放速度
            if (isLongPress) {
                this.playerCore.targetVideo.playbackRate = originalPlaybackRate;
                
                // 移除速度指示器
                const speedIndicator = this.videoWrapper.querySelector('.tm-speed-indicator');
                if (speedIndicator) {
                    speedIndicator.remove();
                }
                
                isLongPress = false;
                this.isLongPress = false;
            }
        };
        
        // 阻止移动端长按弹出系统上下文菜单或放大镜导致的 touchcancel 中断
        this.videoWrapper.addEventListener('contextmenu', (e) => {
            if (isLongPress || longPressTimer || this._justFinishedLongPress) {
                e.preventDefault();
                e.stopPropagation();
            }
        });

        // 添加鼠标事件监听
        this.videoWrapper.addEventListener('mousedown', handlePointerDown);
        this.videoWrapper.addEventListener('mouseup', handlePointerUp);
        this.videoWrapper.addEventListener('mousemove', handlePointerMove);
        this.videoWrapper.addEventListener('mouseleave', handlePointerLeave);
        
        // 添加触摸事件监听
        this.videoWrapper.addEventListener('touchstart', handlePointerDown, { passive: true });
        this.videoWrapper.addEventListener('touchend', handlePointerUp);
        this.videoWrapper.addEventListener('touchmove', handlePointerMove, { passive: true });
        this.videoWrapper.addEventListener('touchcancel', handlePointerLeave);
        
        // 添加点击事件用于显示/隐藏控制界面（横竖屏均有效）
        this.videoWrapper.addEventListener('click', (e) => {
            // 阻止冒泡至宿主页面，防止触发宿主站点的广告弹窗监听
            e.stopPropagation();

            // 如果是长按触发的或刚结束长按，绝对不执行点击操作
            if (isLongPress || this._justFinishedLongPress) {
                return;
            }
            
            // 检查是否刚完成拖动/左右滑动操作，如果是则不触发暂停/播放或控制栏切换
            if (this.swipeManager && typeof this.swipeManager.wasRecentlyDragging === 'function' 
                && this.swipeManager.wasRecentlyDragging()) {
                return;
            }
            
            // 确保点击事件不是从控制按钮、浮层或预览弹窗冒泡上来的
            if (e.target.closest('.tm-control-panel, .tm-control-buttons, .tm-button-container, .tm-control-button, .tm-close-button, .tm-settings-button, .mp-s2-panel, .tm-inline-remark-popover, .tm-bottom-sheet-panel, .tm-bottom-sheet-overlay, .tm-comment-submit-bar-wrapper, .tm-custom-modal-overlay, .tm-custom-modal, .tm-report-modal-dialog, .jc-code-preview-popover, .tm-surface-event-sink')) {
                return;
            }

            // 若刚关闭模态框或浮层（处于 380ms 余波冷却期），直接吞噬幽灵点击，绝不误触发视频暂停/播放！
            if (this.surfaceMachine && this.surfaceMachine.isWithinDismissCooldown()) {
                return;
            }

            // 若当前存在打开的浮层面板或模态框（如设置面板、评论发表栏、高光列表抽屉、打点备注框），点击视频画面优先干净收起浮层，绝不误触发视频暂停/播放！
            if (this.surfaceMachine && this.surfaceMachine.hasAnySurfaceOpen()) {
                this.surfaceMachine.dismissTopmost();
                return;
            }

            // 兼容性双保险：若评论发评底栏或高光片段列表仍处于展开态，点击视频区域无条件关闭抽屉！
            const commentComposer = this.controlManager?.commentPanel?.composer;
            if (commentComposer) {
                let handled = false;
                if (commentComposer.tagSelectModal && commentComposer.tagSelectModal.classList.contains('visible')) {
                    commentComposer.closeTagSelectModal();
                    handled = true;
                }
                if (commentComposer.submitBarWrapper && !commentComposer.submitBarWrapper.classList.contains('is-collapsed')) {
                    commentComposer.closeComposer();
                    handled = true;
                }
                if (handled) return;
            }
            
            // 播放/暂停切换函数（与 PlaybackController 的 userPauseIntent 状态机强同步）
            const togglePlayPause = () => {
                if (!this.playerCore.targetVideo) return;
                const playbackCtrl = this.controlManager?.playbackController;
                
                if (this.playerCore.targetVideo.paused) {
                    this.playerCore.userPauseIntent = false;
                    if (playbackCtrl) playbackCtrl._userPauseIntent = false;
                    this.playerCore.targetVideo.play().catch(() => {});
                    Toast(__('playbackResumed'), 1000, 'info');
                } else {
                    this.playerCore.userPauseIntent = true;
                    if (playbackCtrl) playbackCtrl._userPauseIntent = true;
                    this.playerCore.targetVideo.pause();
                    Toast(__('playbackPaused'), 1000, 'info');
                    if (this.controlManager) {
                        this.controlManager.showPauseIndicator();
                    }
                }
                
                if (this.controlManager) {
                    this.controlManager.updatePlayPauseButton();
                }
            };
            
            // 控制面板未展示时：严格仅唤醒显示控制面板，严禁点击穿透触发播放/暂停！
            if (!this.controlsVisible) {
                this.showControls();
                if (this.isLandscape) {
                    this.autoHideControls();
                }
                return;
            }
            
            // 仅当控制面板当前已经处于展示状态时，点击才切换播放/暂停状态
            togglePlayPause();
            if (this.isLandscape) {
                this.autoHideControls();
            }
        });
    }

    /**
     * 创建拖动调整手柄
     */
    createResizeHandle() {
        const { handleContainer, handle } = createResizeHandleElement();
        this.handleContainer = handleContainer;
        this.handle = handle;

        // 触觉反馈 (交互状态与视觉样式由 CSS :hover, :active, .dragging 纯粹接管)
        this.handle.addEventListener('mousedown', () => { 
            if (window.navigator.vibrate) {
                window.navigator.vibrate(5);
            }
        });

        this.handle.addEventListener('touchstart', () => {
            if (window.navigator.vibrate) {
                window.navigator.vibrate(5);
            }
        }, { passive: true });
    }

    /**
     * 创建关闭按钮
     */
    createCloseButton() {
        this.closeBtn = createCloseButtonElement();
    }

    /**
     * 创建设置按钮
     */
    createSettingsButton() {
        this.settingsBtn = createSettingsButtonElement();
    }

    /**
     * 创建 Peach STRM 虚拟入库快捷按钮与事件绑定
     */
    createPeachIngestButton() {
        this.peachIngestBtn = createPeachIngestButtonElement();
        this.peachIngestBtn.addEventListener('click', async (e) => {
            e.stopPropagation();
            if (this.peachIngestBtn.classList.contains('is-busy')) return;

            // 统一收敛权威番号获取漏斗：PlayerCore -> commentPanel -> URL/video元素
            const avcode = this.playerCore?.getVideoCode?.() ||
                this.controlManager?.commentPanel?.videoCode ||
                this.playerCore?.options?.videoCode ||
                getVideoCodeFromUrl(this.targetVideo) ||
                '';

            // 1. 场景 A: 运行在用户自托管的 Peach Web 实例页面内部
            if (typeof PeachWebBridge !== 'undefined' && PeachWebBridge.isPeachInstance()) {
                const badge = this.peachIngestBtn.querySelector('.tm-peach-badge');
                this.peachIngestBtn.classList.add('is-ingested');
                if (badge) badge.classList.remove('is-hidden');
                if (avcode) {
                    this.peachIngestBtn.title = _f('uiPeachHubTitle', { code: avcode });
                    Toast(_f('uiPeachInHubCurrent', { code: avcode }), 1500, 'info');
                    try {
                        await PeachService.triggerScan();
                    } catch (_) {}
                } else {
                    Toast(__('uiPeachHubMode'), 1500, 'info');
                }
                return;
            }

            // 2. 场景 B: 运行在外部视频源网站 (Jable / MissAV / JavDB 等)
            if (!avcode) {
                Toast(__('uiPeachNoCode'), 1500, 'error');
                return;
            }

            // 若已经处于 is-ingested 状态，点击直观提示当前在库状态
            if (this.peachIngestBtn.classList.contains('is-ingested')) {
                Toast(_f('uiPeachWebdavReady', { code: avcode }), 1500, 'success');
                return;
            }

            // 执行入库流水线
            this.peachIngestBtn.classList.add('is-busy');
            try {
                const res = await StrmIngestPipeline.ingest({
                    avcode,
                    videoEl: this.targetVideo
                });
                if (res && res.success) {
                    const badge = this.peachIngestBtn.querySelector('.tm-peach-badge');
                    this.peachIngestBtn.classList.remove('is-busy');
                    this.peachIngestBtn.classList.add('is-ingested');
                    if (badge) badge.classList.remove('is-hidden');
                    this.peachIngestBtn.title = _f('uiPeachInscribedTitle', { path: res.path });
                    Toast(res.message, 1800, 'success');
                }
            } catch (err) {
                this.peachIngestBtn.classList.remove('is-busy');
                Toast(err.message || __('uiPeachIngestFailed'), 2500, 'error');
            }
        });

        // 异步检查当前番号在 WebDAV 或 Peach 馆藏状态
        const avcode = this.playerCore?.getVideoCode?.() || this.controlManager?.commentPanel?.videoCode || getVideoCodeFromUrl(this.targetVideo) || '';
        if (avcode) {
            setTimeout(() => this.checkPeachStatus(avcode), 1000);
        }

        // 初始显隐状态同步 & 监听云同步完成事件即时刷新 Peach/AI 入口状态
        this.updatePeachButtonVisibility();
        if (!this._onSyncApplied) {
            this._onSyncApplied = () => {
                this.updatePeachButtonVisibility();
                this.controlManager?.commentPanel?.refreshAiBriefVisibility?.();
            };
            window.addEventListener('mp_sync_applied', this._onSyncApplied);
        }
    }

    /**
     * 根据用户配置动态更新 Peach 虚拟入库按钮显隐
     * 未开启 Peach 入库总开关时不显示，彻底免除非 Peach 用户的视觉干扰
     */
    updatePeachButtonVisibility() {
        if (!this.peachIngestBtn) return;
        const config = PeachService.getConfig();
        const isEnabled = Boolean(config.enabled);
        this.peachIngestBtn.classList.toggle('is-hidden', !isEnabled);
    }

    /**
     * 异步检测番号在 Peach / WebDAV 馆藏状态
     * 统一策略：
     * 1. 自托管 Peach 站点：直接判定为已入库，点亮右下角 ✅ 角标；
     * 2. 非自托管站点：通过 WebDAV 检查对应的 .strm 文件是否存在，存在即点亮右下角 ✅ 角标。
     */
    async checkPeachStatus(avcodeParam = '') {
        if (!this.peachIngestBtn) return;
        const avcode = avcodeParam || this.playerCore?.getVideoCode?.() || this.controlManager?.commentPanel?.videoCode || getVideoCodeFromUrl(this.targetVideo) || '';
        if (!avcode) return;

        const badge = this.peachIngestBtn.querySelector('.tm-peach-badge');

        // 1. 自托管 Peach 站点：自身就是用户的媒体库，直接判定为已入库
        if (typeof PeachWebBridge !== 'undefined' && PeachWebBridge.isPeachInstance()) {
            this.peachIngestBtn.classList.add('is-ingested');
            if (badge) badge.classList.remove('is-hidden');
            this.peachIngestBtn.title = _f('uiPeachHubTitle', { code: avcode });
            return;
        }

        // 2. 非自托管站点：通过 WebDAV 检查是否有对应的 .strm 文件存在来判断状态
        try {
            const effectiveWebDav = PeachService.getEffectiveWebDavConfig();
            const webDavConfig = effectiveWebDav?.config;
            if (WebDavClient.hasValidEndpoint(webDavConfig) && webDavConfig.user) {
                const targetFilePath = `${effectiveWebDav.targetDir}${avcode}.strm`;
                const exists = await WebDavClient.checkFileExists(webDavConfig, targetFilePath, 3500);

                if (exists) {
                    this.peachIngestBtn.classList.add('is-ingested');
                    if (badge) badge.classList.remove('is-hidden');
                    this.peachIngestBtn.title = _f('uiPeachInWebdavTitle', { code: avcode });
                    return;
                }
            }
        } catch (_) {}

        // 若未探测到存在，保持未入库状态
        this.peachIngestBtn.classList.remove('is-ingested');
        if (badge) badge.classList.add('is-hidden');
    }

    /**
     * 获取视频标题 (支持多策略提取与自托管 Peach 站适配)
     */
    getVideoTitle() {
        return getVideoTitle(this.targetVideo);
    }

    /**
     * 动态刷新播放器顶部标题
     */
    updateTitle() {
        if (!this.titleEl) return;
        const newTitle = this.getVideoTitle();
        if (newTitle) {
            if (this.titleTextSpan) {
                this.titleTextSpan.textContent = newTitle;
            } else {
                this.titleEl.textContent = newTitle;
            }
            this.triggerTitlePeekScroll();
        }
    }

    /**
     * 进入播放器或标题更新时，检测标题是否超长发生截断；
     * 若超长，先停留 800ms 展示番号，然后向左平滑匀速滚动展示全名，滚到底后停留 1.2 秒平滑归位至左对齐
     */
    triggerTitlePeekScroll() {
        if (!this.titleTextSpan || !this.titleMainSlot) return;

        if (this._peekScrollTimer) {
            clearTimeout(this._peekScrollTimer);
            this._peekScrollTimer = null;
        }

        this.titleTextSpan.style.transition = 'none';
        this.titleTextSpan.style.transform = 'translateX(0)';

        requestAnimationFrame(() => {
            if (!this.titleTextSpan || !this.titleMainSlot) return;
            const textWidth = this.titleTextSpan.scrollWidth;
            const containerWidth = this.titleMainSlot.clientWidth;

            if (textWidth <= containerWidth + 6) return;

            const overflowDistance = textWidth - containerWidth + 12;
            const scrollDuration = Math.max(2, Math.min(7, overflowDistance / 30));

            this._peekScrollTimer = setTimeout(() => {
                if (!this.titleTextSpan) return;

                this.titleTextSpan.style.transition = `transform ${scrollDuration}s linear`;
                this.titleTextSpan.style.transform = `translateX(-${overflowDistance}px)`;

                this._peekScrollTimer = setTimeout(() => {
                    if (!this.titleTextSpan) return;

                    this.titleTextSpan.style.transition = 'transform 0.55s cubic-bezier(0.16, 1, 0.3, 1)';
                    this.titleTextSpan.style.transform = 'translateX(0)';

                    this._peekScrollTimer = setTimeout(() => {
                        if (this.titleTextSpan) {
                            this.titleTextSpan.style.transition = 'none';
                        }
                        this._peekScrollTimer = null;
                    }, 600);
                }, scrollDuration * 1000 + 1200);
            }, 800);
        });
    }

    /**
     * 在顶栏标题区域以广告翻滚方式临时展示 Toast 消息 1 秒，随后平滑翻转还原为原始标题
     * @param {string} msg - 提示文案
     * @param {number} [duration=1800] - 停留时间 (默认按前端最佳实践计算)
     * @param {'normal'|'success'|'error'|'info'} [type='normal'] - 消息类型
     */
    showRollingToast(msg, duration = 1800, type = 'normal') {
        if (!this.titleEl || !this.titleMainSlot || !this.titleToastSlot) return;

        if (this._rollingToastTimer) {
            clearTimeout(this._rollingToastTimer);
            this._rollingToastTimer = null;
        }

        this.titleToastContent.textContent = msg;
        this.titleToastSlot.className = `tm-title-slot tm-title-slot--toast is-active tm-toast--${type}`;

        this.titleMainSlot.classList.remove('is-active');
        this.titleMainSlot.classList.add('is-exiting');

        this._rollingToastTimer = setTimeout(() => {
            this.titleToastSlot.classList.remove('is-active');
            this.titleToastSlot.classList.add('is-exiting');

            this.titleMainSlot.classList.remove('is-exiting');
            this.titleMainSlot.classList.add('is-active');

            setTimeout(() => {
                this.titleToastSlot.classList.remove('is-exiting');
                this._rollingToastTimer = null;
            }, 300);
        }, duration);
    }

    /**
     * 创建播放器顶部标题 (双轨广告翻滚跑马灯结构)
     */
    createTitle() {
        this.titleEl = document.createElement('span');
        this.titleEl.className = 'tm-player-title';

        this.titleMainSlot = document.createElement('span');
        this.titleMainSlot.className = 'tm-title-slot tm-title-slot--main is-active';
        this.titleTextSpan = document.createElement('span');
        this.titleTextSpan.className = 'tm-player-title-text';
        this.titleTextSpan.textContent = this.getVideoTitle();
        this.titleMainSlot.appendChild(this.titleTextSpan);

        this.titleToastSlot = document.createElement('span');
        this.titleToastSlot.className = 'tm-title-slot tm-title-slot--toast';
        
        const dot = document.createElement('span');
        dot.className = 'tm-toast-indicator-dot';
        this.titleToastSlot.appendChild(dot);

        this.titleToastContent = document.createElement('span');
        this.titleToastContent.className = 'tm-toast-content';
        this.titleToastSlot.appendChild(this.titleToastContent);

        this.titleEl.appendChild(this.titleMainSlot);
        this.titleEl.appendChild(this.titleToastSlot);

        // 初始化时触发一次超长向左平滑巡航
        this.triggerTitlePeekScroll();
    }
    
    /**
     * 创建侧边栏控制按钮
     */
    createSidebarControls() {
        const { sidebarPosBtn, sidebarToggleBtn } = createSidebarControlButtons(this.sidebarPosition, this.isSidebarHidden);
        this.sidebarPosBtn = sidebarPosBtn;
        this.sidebarToggleBtn = sidebarToggleBtn;

        this.sidebarPosBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            this.toggleSidebarPosition();
        });

        this.sidebarToggleBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            this.toggleSidebarVisibility();
        });

        // 根据 showCommentsSection 设置状态初始化按钮可见性
        this.updateSidebarButtonsVisibility();
    }

    /**
     * 更新侧栏控制按钮 (位置与显隐按钮) 的可见性
     * - 当 showCommentsSection 为 false 时完全隐藏
     * - 侧栏显隐切换按钮 (sidebarToggleBtn)：仅在横屏模式下显示；竖屏坚决隐藏 (不支持关闭)
     * - 侧栏位置切换按钮 (sidebarPosBtn)：仅在 PC 大屏横屏分栏模式 (isLandscape && innerWidth >= 1024 且未隐藏侧栏) 下显示
     * - 在所有竖屏模式 (手机、iPad) 及小屏横屏下坚决隐藏
     */
    updateSidebarButtonsVisibility() {
        const state = this.playerCore?.options?.playerState;
        const showCommentsSection = state?.settings?.showCommentsSection ?? true;

        if (this.sidebarToggleBtn) {
            // 竖屏下坚决不显示（不支持关闭）；仅横屏模式下允许切换显隐
            const shouldShowToggle = showCommentsSection && this.isLandscape;
            this.sidebarToggleBtn.style.display = shouldShowToggle ? 'flex' : 'none';
        }

        if (this.sidebarPosBtn) {
            const isPcLandscape = this.isLandscape && window.innerWidth >= 1024;
            const shouldShowPosBtn = showCommentsSection && isPcLandscape && !this.isSidebarHidden;
            this.sidebarPosBtn.style.display = shouldShowPosBtn ? 'flex' : 'none';
        }
    }

    /**
     * 更新侧栏位置按钮的图标
     */
    updateSidebarPosButtonIcon() {
        if (!this.sidebarPosBtn) return;
        this.sidebarPosBtn.innerHTML = this.sidebarPosition === 'right' ? LAYOUT_LEFT : LAYOUT_RIGHT;
    }

    /**
     * 更新侧栏隐藏按钮的图标与提示文案
     */
    updateSidebarToggleButtonIcon() {
        if (!this.sidebarToggleBtn) return;
        this.sidebarToggleBtn.innerHTML = this.isSidebarHidden ? COMMENTS_SHOW : COMMENTS_HIDE;
        this.sidebarToggleBtn.title = this.isSidebarHidden ? __('uiSidebarShow') : __('uiSidebarHide');
    }

    /**
     * 切换侧栏位置 (Left/Right)
     */
    toggleSidebarPosition() {
        this.sidebarPosition = this.sidebarPosition === 'right' ? 'left' : 'right';
        
        // 更新容器类名
        if (this.sidebarPosition === 'left') {
            this.playerContainer.classList.add('tm-sidebar-left');
        } else {
            this.playerContainer.classList.remove('tm-sidebar-left');
        }
        
        // 更新图标与 title
        this.updateSidebarPosButtonIcon();
        this.sidebarPosBtn.title = this.sidebarPosition === 'right' ? __('uiSidebarLeft') : __('uiSidebarRight');
        
        // 保存状态
        const state = this.playerCore.options.playerState;
        if (state) {
            state.updateSetting('sidebarPosition', this.sidebarPosition);
        }

        // 如果当前控制面板是吸附停靠状态，则自动变换吸附锚点（TL <-> TR, BL <-> BR），携带其一同切换
        const dragManager = this.dragManager;
        if (dragManager) {
            const saved = localStorage.getItem('tm-control-panel-pos');
            if (saved) {
                try {
                    const savedData = JSON.parse(saved);
                    if (savedData.didSnap && savedData.anchorName) {
                        let newAnchor = savedData.anchorName;
                        if (this.sidebarPosition === 'left') {
                            if (newAnchor === 'TR') newAnchor = 'TL';
                            if (newAnchor === 'BR') newAnchor = 'BL';
                        } else {
                            if (newAnchor === 'TL') newAnchor = 'TR';
                            if (newAnchor === 'BL') newAnchor = 'BR';
                        }
                        
                        if (newAnchor !== savedData.anchorName) {
                            savedData.anchorName = newAnchor;
                            localStorage.setItem('tm-control-panel-pos', JSON.stringify(savedData));
                            dragManager.restoreControlPanelPosition();
                        }
                    }
                } catch (e) {
                    console.error('[UIManager] 切换侧栏位置连动控制面板吸附出错:', e);
                }
            }
        }
        
        console.log('[UIManager] 切换侧栏位置:', this.sidebarPosition);
    }

    /**
     * 响应式屏幕形态评估与侧栏显隐状态自适应机
     * 严格遵守规则：
     * 1. 竖屏 (Portrait): 默认展示评论区，且坚决不支持关闭；
     * 2. 横屏 < 1024px: 默认隐藏评论区 (纯净观影)；
     * 3. PC 横屏 >= 1024px: 默认展示侧边栏 (双分栏模式)。
     */
    evaluateSidebarVisibilityOnLayout() {
        const isLandscapeNow = typeof window !== 'undefined' ? (window.innerWidth > window.innerHeight) : false;
        const width = typeof window !== 'undefined' ? window.innerWidth : 1024;
        this.isLandscape = isLandscapeNow;

        if (!this.isLandscape) {
            // 竖屏模式：默认展示评论区，且坚决不支持关闭！
            this.isSidebarHidden = false;
            if (this.playerContainer) {
                this.playerContainer.classList.remove('tm-sidebar-hidden');
            }
        } else {
            // 横屏模式
            if (width < 1024) {
                // 横屏 < 1024px (手机/平板小屏横屏)：默认不要展示评论区 (纯净全屏观影)
                if (!this._userManuallyToggledLandscapeSidebar) {
                    this.isSidebarHidden = true;
                    if (this.playerContainer) {
                        this.playerContainer.classList.add('tm-sidebar-hidden');
                    }
                }
            } else {
                // PC 大屏横屏 >= 1024px：默认展示侧边栏
                if (!this._userManuallyToggledLandscapeSidebar) {
                    const saved = this.playerCore?.options?.playerState?.settings?.sidebarHidden ?? false;
                    this.isSidebarHidden = saved;
                    if (this.playerContainer) {
                        this.playerContainer.classList.toggle('tm-sidebar-hidden', this.isSidebarHidden);
                    }
                }
            }
        }

        // 统一更新按钮可见性与图标
        this.updateSidebarButtonsVisibility();
        this.updateSidebarToggleButtonIcon();
    }

    /**
     * 切换侧栏显示/隐藏
     */
    toggleSidebarVisibility() {
        // 核心红线：竖屏模式下坚决不支持关闭/隐藏评论区！
        if (!this.isLandscape) {
            console.log('[UIManager] 竖屏模式不支持关闭评论区');
            return;
        }

        this._userManuallyToggledLandscapeSidebar = true;
        this.isSidebarHidden = !this.isSidebarHidden;
        
        // 更新容器类名
        if (this.isSidebarHidden) {
            this.playerContainer.classList.add('tm-sidebar-hidden');
            // 隐藏评论区时，如果之前是吸附状态，需要清理吸附高度排版影响
            this.playerContainer.classList.remove('tm-controls-docked-tr', 'tm-controls-docked-br');
            this.playerContainer.style.removeProperty('--docked-controls-height');
            
            // 图标与 title 更新
            this.updateSidebarToggleButtonIcon();
            
            // 连动：开启 3 秒自动隐藏控制面板计时器 (仅在横屏悬浮面板模式下)
            if (this.isLandscape) {
                this.autoHideControls();
            }
        } else {
            this.playerContainer.classList.remove('tm-sidebar-hidden');
            
            // 图标与 title 更新
            this.updateSidebarToggleButtonIcon();
            
            // 连动：开启 3 秒自动隐藏控制面板计时器 (若属于横屏悬浮面板)
            this.showControls();
            if (this.isLandscape) {
                this.autoHideControls();
            }
            
            // 连动：重新应用吸附排版状态
            if (this.dragManager) {
                this.dragManager.reapplyDockedState();
            }
        }
        
        // 维护顶栏结构一致性
        this.updateButtonContainerParent();

        // 统一更新侧栏按钮可见性 (PC 横屏下隐藏侧栏时同步隐藏位置切换按钮)
        this.updateSidebarButtonsVisibility();

        // 触发自适应重绘
        this.updateContainerMinHeight();
        this.updateVideoAspectRatio();
        if (this.progressManager) {
            this.progressManager.updateProgressBar();
            this.progressManager.updateCurrentTimeDisplay();
        }
        
        // 仅在 >= 1024px 的 PC 大屏横屏模式下保存用户偏好到存储
        if (this.isLandscape && window.innerWidth >= 1024) {
            const state = this.playerCore.options.playerState;
            if (state) {
                state.updateSetting('sidebarHidden', this.isSidebarHidden);
            }
        }
        
        console.log('[UIManager] 切换侧栏显示状态:', this.isSidebarHidden ? '隐藏' : '显示');
    }

    /**
     * 维护顶栏与标题的结构一致性 (顶栏始终稳固作为主容器直接子项，彻底消灭跨父节点拔插 DOM)
     */
    updateButtonContainerParent() {
        if (!this.buttonContainer) return;
        
        // 确保标题稳定在顶栏内部居中 (左: closeBtn, 中: titleEl, 右: topActionsContainer)
        if (this.titleEl && this.titleEl.parentNode !== this.buttonContainer) {
            if (this.topActionsContainer && this.buttonContainer.contains(this.topActionsContainer)) {
                this.buttonContainer.insertBefore(this.titleEl, this.topActionsContainer);
            } else {
                this.buttonContainer.appendChild(this.titleEl);
            }
        }

        // 确保顶栏稳定挂载在 playerContainer 顶部 (位于 container 之前)
        if (this.playerContainer && this.buttonContainer.parentNode !== this.playerContainer) {
            if (this.container && this.container.parentNode === this.playerContainer) {
                this.playerContainer.insertBefore(this.buttonContainer, this.container);
            } else {
                this.playerContainer.appendChild(this.buttonContainer);
            }
        }

        this.updateSidebarButtonsVisibility();
    }
    
    /**
     * 创建设置面板
     */
    createSettingsPanel() {
        this.settingsPanel = createSettingsPanelElement();
    }
    
    /**
     * 创建按钮容器
     */
    createButtonContainer() {
        this.buttonContainer = createButtonContainerElement();
    }

    /**
     * 设置屏幕方向变化监听器
     */
    setupOrientationListener() {
        // 检测当前屏幕方向
        this.checkOrientation();
        
        // 定义强制布局更新辅助函数，确保任何方向/大小变化时 UI 不错位
        const triggerLayoutUpdate = () => {
            this.checkOrientation();
            // 无论 orientation 状态是否改变，都强制刷新关键布局和高度，防止 iOS Safari 延迟获取尺寸导致布局失效
            this.updateContainerMinHeight();
            this.updateVideoAspectRatio();
            if (this.progressManager) {
                this.progressManager.updateProgressBar();
                this.progressManager.updateCurrentTimeDisplay();
            }
            this.updateButtonContainerParent();
            this.updateSidebarButtonsVisibility();
        };

        // 使用 requestAnimationFrame 和 debounce 合并/去重更新请求
        let pendingUpdate = false;
        let rafId = null;
        let resizeTimer = null;

        const scheduleLayoutUpdate = (delay = 0) => {
            if (delay > 0) {
                setTimeout(() => scheduleLayoutUpdate(0), delay);
                return;
            }
            if (pendingUpdate) return;
            pendingUpdate = true;
            rafId = requestAnimationFrame(() => {
                pendingUpdate = false;
                triggerLayoutUpdate();
            });
        };

        // 1. screen.orientation API (现代浏览器优先)
        if (screen && screen.orientation) {
            this.screenOrientationListener = () => {
                scheduleLayoutUpdate(0);
            };
            screen.orientation.addEventListener('change', this.screenOrientationListener);
        }
        
        // 2. orientationchange 监听 (iOS Safari 兼容)
        this.orientationListener = () => {
            UIManager.lastKnownKeyboardHeight = this.isLandscape ? 0 : 380;
            // 在旋转完成后单次延迟更新，确保能捕获到 iOS Safari 最终稳定的尺寸
            scheduleLayoutUpdate(200);
        };
        window.addEventListener('orientationchange', this.orientationListener);
        
        // 3. ResizeObserver 监听容器尺寸 (更精准，替代一般的 resize 乱发事件)
        if (typeof ResizeObserver !== 'undefined') {
            this.resizeObserver = new ResizeObserver(() => {
                scheduleLayoutUpdate(0);
            });
            this.resizeObserver.observe(document.documentElement);
        }
        
        // 4. window resize 监听 (最后兜底 + 100ms debounce)
        this.resizeListener = () => {
            clearTimeout(resizeTimer);
            resizeTimer = setTimeout(() => {
                scheduleLayoutUpdate(0);
            }, 100);
        };
        window.addEventListener('resize', this.resizeListener);

        // 5. iOS visualViewport 监听 (由 ViewportKeyboardAdapter 统一管理软键盘物理避让)
        if (!this.viewportKeyboardAdapter) {
            this.viewportKeyboardAdapter = new ViewportKeyboardAdapter(this);
        }
        this.viewportKeyboardAdapter.attach();

        // 存储清理引用，以防多次初始化或在 cleanup() 中调用
        this._cleanupLayoutSchedulers = () => {
            if (rafId) cancelAnimationFrame(rafId);
            if (resizeTimer) clearTimeout(resizeTimer);
        };
    }

    /**
     * 清理所有屏幕/大小监听器和定时器
     */
    cleanup() {
        if (this._onSyncApplied) {
            window.removeEventListener('mp_sync_applied', this._onSyncApplied);
            this._onSyncApplied = null;
        }
        if (this.surfaceMachine) {
            this.surfaceMachine.cleanup();
        }
        if (this._cleanupLayoutSchedulers) {
            this._cleanupLayoutSchedulers();
        }
        if (this.viewportKeyboardAdapter) {
            this.viewportKeyboardAdapter.detach();
            this.viewportKeyboardAdapter = null;
        }
        if (this.resizeObserver) {
            this.resizeObserver.disconnect();
            this.resizeObserver = null;
        }
        if (this.orientationListener) {
            window.removeEventListener('orientationchange', this.orientationListener);
            this.orientationListener = null;
        }
        if (this.resizeListener) {
            window.removeEventListener('resize', this.resizeListener);
            this.resizeListener = null;
        }
        if (this.screenOrientationListener && screen && screen.orientation) {
            screen.orientation.removeEventListener('change', this.screenOrientationListener);
            this.screenOrientationListener = null;
        }
        if (this.controlsHideTimerId) {
            clearTimeout(this.controlsHideTimerId);
            this.controlsHideTimerId = null;
        }
        if (typeof document !== 'undefined') {
            document.body?.classList.remove('controls-hidden');
            document.documentElement?.style.removeProperty('--keyboard-height');
            document.documentElement?.style.removeProperty('--visual-viewport-height');
        }
    }
    
    /**
     * 设置交互事件监听器（在DOM组装后调用）
     */
    setupInteractionListeners() {
        console.log('[UIManager] 设置交互事件监听器');
        
        // 确保overlay已创建
        if (!this.overlay) return;
        
        const nonControlOverlaySelector = '.tm-handle-container, .tm-resize-handle, .tm-comments-panel, .tm-comment-submit-bar-wrapper, .tm-comment-backdrop, .tm-bottom-sheet-panel, .tm-bottom-sheet-overlay, .tm-custom-modal-overlay, .tm-report-modal-dialog, .mp-s2-panel, .tm-inline-remark-popover, .jc-code-preview-popover, .mp-clip-popover, .mp-clip-mini-pill, .tm-surface-event-sink';

        // 使用事件委托处理鼠标移动和触摸移动，绑定到整个 playerContainer 以支持隐藏侧栏或竖屏模式下的控制恢复
        this._lastMouseX = null;
        this._lastMouseY = null;
        this._lastHideAt = 0;

        const isMoveAutoShowBlocked = (e) => {
            // 竖屏下禁止 touchmove/mousemove 自动拉起控制栏；拖拽手柄或平移视频期间一律禁止唤醒
            if (!this.isLandscape) return true;
            if (this.dragManager?.isDraggingHandle) return true;
            if (this.swipeManager?.isDragging || this.swipeManager?.isHandleDragging) return true;
            if (this.surfaceMachine && this.surfaceMachine.isInteractionBlocked()) return true;
            if (e && e.target && e.target.closest && e.target.closest(nonControlOverlaySelector)) return true;
            return false;
        };

        this.playerContainer.addEventListener('mousemove', (e) => {
            if (isMoveAutoShowBlocked(e)) {
                return;
            }
            // 过滤浏览器因布局变化/光标切换触发的同坐标合成 mousemove 及隐藏后 160ms 内微抖动，防止控制栏与鼠标闪烁
            const cx = typeof e.clientX === 'number' ? e.clientX : null;
            const cy = typeof e.clientY === 'number' ? e.clientY : null;
            if (cx !== null && cy !== null) {
                const samePoint = cx === this._lastMouseX && cy === this._lastMouseY;
                const dx = this._lastMouseX !== null ? Math.abs(cx - this._lastMouseX) : 999;
                const dy = this._lastMouseY !== null ? Math.abs(cy - this._lastMouseY) : 999;
                this._lastMouseX = cx;
                this._lastMouseY = cy;
                if (samePoint) {
                    return;
                }
                if (!this.controlsVisible && Date.now() - (this._lastHideAt || 0) < 160 && dx < 3 && dy < 3) {
                    return;
                }
            }
            this.showControls();
            if (this.isLandscape) {
                this.autoHideControls();
            }
        });

        this.playerContainer.addEventListener('touchmove', (e) => {
            if (isMoveAutoShowBlocked(e)) {
                return;
            }
            this.showControls();
            if (this.isLandscape) {
                this.autoHideControls();
            }
        }, { passive: true });
        
        // 使用事件委托处理触摸事件
        this.playerContainer.addEventListener('touchstart', (e) => {
            if (e.target.closest('.tm-control-button, .tm-time-control-button, .tm-close-button, .tm-settings-button, .tm-sidebar-toggle-button')) {
                // 触摸控制按钮时重置自动隐藏计时器
                this.showControls();
                if (this.isLandscape) {
                    this.autoHideControls();
                }
                e.stopPropagation(); // 阻止冒泡到视频包装器
            }
        }, { passive: false });
        
        // 使用事件委托处理mouseenter事件
        delegateEvent(this.playerContainer, 'mouseenter', '.tm-control-panel, .tm-control-buttons, .tm-settings-button, .tm-button-container, .mp-s2-panel', () => {
            this.isMouseOverControls = true;
            if (this.controlsHideTimerId) {
                clearTimeout(this.controlsHideTimerId);
                this.controlsHideTimerId = null;
            }
        });
        
        // 使用事件委托处理mouseleave事件
        delegateEvent(this.playerContainer, 'mouseleave', '.tm-control-panel, .tm-control-buttons, .tm-settings-button, .tm-button-container, .mp-s2-panel', () => {
            this.isMouseOverControls = false;
            if (this.isLandscape) {
                this.autoHideControls();
            }
        });
        
    }
    
    /**
     * 检测并处理屏幕方向
     */
    checkOrientation() {
        const w = window.innerWidth;
        const h = window.innerHeight;
        
        // 1. 虚拟键盘激活状态下，忽略方向变更（防止键盘弹起高度骤降误判为横屏，兼容 Shadow DOM activeElement）
        const isKeyboardActive = () => {
            const el = this.shadowRoot?.activeElement || document.activeElement;
            if (!el || !el.tagName) return false;
            const tagName = el.tagName.toLowerCase();
            return tagName === 'textarea' || (tagName === 'input' && ['text', 'search', 'url', 'email', 'number', 'password'].includes(el.type));
        };
        
        if (isKeyboardActive()) {
            console.log('[UIManager] 键盘激活中，忽略屏幕方向检测');
            return;
        }

        // 2. 宽高比死区保护（防止在 1:1 分屏等临界比例下快速抖动）
        const ratio = w / h;
        const PORTRAIT_THRESHOLD = 0.85;
        const LANDSCAPE_THRESHOLD = 1.18;
        
        let isLandscapeNow = this.isLandscape;
        if (ratio < PORTRAIT_THRESHOLD) {
            isLandscapeNow = false;
        } else if (ratio > LANDSCAPE_THRESHOLD) {
            isLandscapeNow = true;
        }
        
        // 3. 移动端环境下，如果 screen.orientation 存在，与其物理方向保持一致（除非在分屏等极大冲突情况）
        const hasTouch = 'ontouchstart' in window || navigator.maxTouchPoints > 0;
        if (hasTouch && screen && screen.orientation && screen.orientation.type) {
            const screenType = screen.orientation.type;
            const screenIsLandscape = screenType.includes('landscape');
            if (ratio < PORTRAIT_THRESHOLD && screenIsLandscape) {
                isLandscapeNow = false; // 分屏模式尊重窗口比例
            } else if (ratio > LANDSCAPE_THRESHOLD && !screenIsLandscape) {
                isLandscapeNow = true;
            }
        }
        
        // 方向发生变化时处理
        if (this.isLandscape !== isLandscapeNow) {
            this.isLandscape = isLandscapeNow;
            this.handleOrientationChange();
        } else {
            // 无论方向是否变化，统一维护侧栏评估与按钮规则 (视口宽度可能变化)
            this.evaluateSidebarVisibilityOnLayout();
        }
    }
    
    /**
     * 处理屏幕方向变化
     */
    handleOrientationChange() {
        console.log('[UIManager] 屏幕方向变化:', this.isLandscape ? '横屏' : '竖屏');
        
        // 重新评估侧栏显隐状态自适应机 (保证竖屏强制常驻，横屏 < 1024 默认隐藏)
        this.evaluateSidebarVisibilityOnLayout();

        // 恢复或清除对应方向下的高度
        if (!this.isLandscape) {
            if (this.isSidebarHidden) {
                this.container.style.minHeight = '';
                this.container.style.height = '';
            } else if (this.isCustomResizedPortrait && this.customHeightPortrait) {
                this.container.style.height = this.customHeightPortrait;
                console.log('[UIManager] 恢复用户手动调整的竖屏高度:', this.customHeightPortrait);
            }
        } else {
            // 横屏高度完全由 CSS 样式控制，清空行内 height 与 minHeight
            this.container.style.height = '';
            this.container.style.minHeight = '';
        }
        
        // 方向变化时更新容器最小高度
        this.updateContainerMinHeight();
        
        // 更新视频比例相关样式
        this.updateVideoAspectRatio();
        
        // 如果存在进度管理器，通知其刷新UI
        if (this.progressManager) {
            this.progressManager.updateProgressBar();
            this.progressManager.updateCurrentTimeDisplay();
        }
        
        // 如果存在控制管理器，通知其刷新UI
        if (this.controlManager) {
            // 更新控制面板显示
            this.updateControlPanelVisibility();
        }
        
        // 旋转后控制面板重新计算并恢复位置，防止超出视口边界
        if (this.dragManager) {
            this.dragManager.restoreControlPanelPosition();
        }
        
        // 横屏模式下自动隐藏控制界面（如果是小屏横屏，即宽 < 1024px），或显示并定时隐藏（PC大屏 >= 1024px）
        if (this.isLandscape) {
            if (window.innerWidth < 1024) {
                this.hideControls(true);
            } else {
                this.showControls();
                this.autoHideControls();
            }
        } else {
            // 竖屏模式下始终显示控制界面
            this.showControls();
            // 清除任何可能存在的定时器
            if (this.controlsHideTimerId) {
                clearTimeout(this.controlsHideTimerId);
                this.controlsHideTimerId = null;
            }
        }
        
        // 维护顶栏结构
        this.updateButtonContainerParent();
    }
    
    /**
     * 更新控制面板各行的可见性
     */
    updateControlPanelVisibility() {
        if (!this.controlManager) return;
        
        const controlButtons = this.controlManager.controlButtonsContainer;
        if (!controlButtons) return;
        
        // 查找各控制行
        const progressRow = controlButtons.querySelector('.tm-progress-row');
        const seekControlRow = controlButtons.querySelector('.tm-seek-control-row');
        const loopControlRow = controlButtons.querySelector('.tm-loop-control-row');
        const playbackControlRow = controlButtons.querySelector('.tm-playback-control-row');

        // 控制面板核心四行（进度条 / 快进退 / 高光片段 / 播放控制）已取消隐藏开关，始终常驻显示
        if (progressRow) progressRow.classList.remove('is-hidden');
        if (seekControlRow) seekControlRow.classList.remove('is-hidden');
        if (loopControlRow) loopControlRow.classList.remove('is-hidden');
        if (playbackControlRow) playbackControlRow.classList.remove('is-hidden');

        // 恢复设置按钮样式（纯由 CSS 掌控）
        if (this.settingsBtn) {
            this.settingsBtn.classList.remove('is-hidden');
            this.settingsBtn.style.backgroundColor = '';
            this.settingsBtn.style.backdropFilter = '';
        }
    }
    
    /**
     * 更新视频纵横比相关样式
     */
    updateVideoAspectRatio() {
        if (!this.videoWrapper || !this.targetVideo) return;
        
        const videoWidth = this.targetVideo.videoWidth;
        const videoHeight = this.targetVideo.videoHeight;
        
        if (videoWidth && videoHeight) {
            const videoRatio = videoWidth / videoHeight;
            const isVideoPortrait = videoRatio < 1; // 视频是否为竖屏比例
            
            // 根据视频比例调整视频包装器样式
            if (isVideoPortrait) {
                this.videoWrapper.classList.add('video-portrait');
            } else {
                this.videoWrapper.classList.remove('video-portrait');
            }
            this.videoWrapper.style.setProperty('--mp-video-aspect', `${videoWidth} / ${videoHeight}`);
            this.updatePortraitVideoHeight();
            this.swipeManager?.updateSize?.();
            
            console.log('[UIManager] 视频比例更新:', videoRatio, isVideoPortrait ? '竖屏视频' : '横屏视频');
        }
    }
    
    /**
     * 显示控制界面
     */
    showControls() {
        if (!this.overlay) return;

        // 当评论发表栏处于激活态时：若刚刚在评论输入栏内发生触控（500ms内），忽略误触发；否则自动收起评论发表栏以实现与控制面板的干净互斥
        if (this.playerContainer && this.playerContainer.classList.contains('has-composer-active')) {
            const composer = this.controlManager?.commentPanel?.composer;
            if (composer) {
                if (Date.now() - (composer._lastInputTouchTime || 0) < 500) {
                    return;
                }
                if (typeof composer.closeComposer === 'function') {
                    composer.closeComposer();
                }
            }
        }
        
        this.overlay.classList.remove('controls-hidden');
        if (this.playerContainer) this.playerContainer.classList.remove('controls-hidden');
        if (this.rootHost) this.rootHost.classList.remove('controls-hidden');
        document.body.classList.remove('controls-hidden');
        this.controlsVisible = true;
        
        // 清除可能存在的隐藏定时器
        if (this.controlsHideTimerId) {
            clearTimeout(this.controlsHideTimerId);
            this.controlsHideTimerId = null;
        }

        // 手机竖屏场景下：控制面板显示时 评论区与拖动手柄同步变暗，并还原舒展/用户定制视频高度
        if (!this.isLandscape) {
            if (!(this.dragManager && this.dragManager.isDraggingHandle)) {
                this.customHiddenHeightPortrait = null;
            }
            const commentPanel = this.controlManager && this.controlManager.commentPanel;
            if (commentPanel && commentPanel.commentsPanel) {
                commentPanel.commentsPanel.classList.add('is-dimmed');
            }
            if (this.handleContainer) {
                this.handleContainer.classList.add('is-dimmed');
            }
            if (!this.isSidebarHidden) {
                this.updatePortraitVideoHeight();
            }
        }
    }
    
    /**
     * 隐藏控制界面
     * @param {boolean} force - 是否强制隐藏 (绕过横屏/吸附状态判断)
     * @param {Object} [options] - 附加隐藏上下文，如 { reason: 'comments' }
     */
    hideControls(force = false, options = {}) {
        if (!this.overlay) return;
        if (!this.isLandscape && !force) return;
        
        // 控制面板吸附嵌入到侧边栏时保持常驻，非强制指令不隐藏
        const isDocked = !!(this.playerContainer && this.playerContainer.className.match(/tm-controls-docked-/));
        if (isDocked && !force) {
            return;
        }

        this._lastHideAt = Date.now();
        this.overlay.classList.add('controls-hidden');
        if (this.playerContainer) this.playerContainer.classList.add('controls-hidden');
        if (this.rootHost) this.rootHost.classList.add('controls-hidden');
        document.body.classList.add('controls-hidden');
        this.controlsVisible = false;

        // 手机竖屏场景下：控制面板隐藏时评论区与手柄同步变亮 (解除变暗)，并切换至大屏沉浸态或评论阅读态
        if (!this.isLandscape) {
            if (!(this.dragManager && this.dragManager.isDraggingHandle)) {
                this.customHiddenHeightPortrait = null;
                this.portraitHiddenSubState = options?.reason === 'comments' ? 'comments' : 'immersive';
            }
            const commentPanel = this.controlManager && this.controlManager.commentPanel;
            if (commentPanel && commentPanel.commentsPanel) {
                commentPanel.commentsPanel.classList.remove('is-dimmed');
            }
            if (this.handleContainer) {
                this.handleContainer.classList.remove('is-dimmed');
            }
            if (!this.isSidebarHidden) {
                this.updatePortraitVideoHeight();
            }
        }
    }

    /**
     * 切换竖屏控制栏隐藏状态下的子态（大屏沉浸观影态 vs 评论阅读态）
     * @param {'immersive'|'comments'} subState
     */
    setPortraitHiddenSubState(subState) {
        this.portraitHiddenSubState = subState === 'comments' ? 'comments' : 'immersive';
        this.customHiddenHeightPortrait = null;
        if (!this.isLandscape && !this.isSidebarHidden && !this.controlsVisible) {
            this.updatePortraitVideoHeight();
        }
    }
    
    /**
     * 切换控制界面显示/隐藏
     */
    toggleControlsVisibility() {
        if (this.controlsVisible) {
            this.hideControls();
        } else {
            this.showControls();
            // 显示后设置自动隐藏
            this.autoHideControls();
        }
    }
    
    /**
     * 设置自动隐藏控制界面
     */
    autoHideControls() {
        // 只在横屏模式下设置自动隐藏
        if (!this.isLandscape) {
            return;
        }
        
        // 如果鼠标在控制面板上，不设置自动隐藏
        if (this.isMouseOverControls) {
            return;
        }
        
        // 控制面板吸附嵌入到侧边栏后，常驻展示，不自动隐藏
        const isDocked = !!(this.playerContainer && this.playerContainer.className.match(/tm-controls-docked-/));
        if (isDocked) {
            return;
        }

        if (this.controlsHideTimerId) {
            clearTimeout(this.controlsHideTimerId);
        }
        
        // 设置3秒后自动隐藏
        this.controlsHideTimerId = setTimeout(() => {
            this.hideControls();
        }, 3000);
    }

    _getPortraitChromeMetrics() {
        const viewportWidth = typeof window !== 'undefined' ? window.innerWidth : 390;
        const containerHeight = (this.playerContainer && this.playerContainer.clientHeight > 0)
            ? this.playerContainer.clientHeight
            : 0;
        const viewportHeight = containerHeight || (typeof window !== 'undefined' ? window.innerHeight : 844);
        let headerHeight = 44;
        if (this.container && typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
            const marginTop = parseFloat(window.getComputedStyle(this.container).marginTop);
            if (Number.isFinite(marginTop) && marginTop >= 0) {
                headerHeight = marginTop;
            }
        }
        const handleHeight = this.handleContainer?.offsetHeight || 18;
        return { viewportWidth, viewportHeight, headerHeight, handleHeight };
    }

    _hasActiveOverlayOrKeyboard() {
        return Boolean(
            this.playerContainer && (
                this.playerContainer.classList.contains('tm-ios-keyboard-open') ||
                this.playerContainer.classList.contains('has-composer-active') ||
                this.playerContainer.classList.contains('has-sheet-open') ||
                // 字幕抽屉与评论区共用同一套竖屏双态视口机：展开时视频收缩至紧凑比例，释放阅读空间
                this.playerContainer.classList.contains('has-subtitle-panel-open')
            )
        );
    }

    /**
     * 同步评论区窥视态（底部仅露标签栏时隐藏右下角堆叠悬浮圆钮，由标签栏右侧小键盘按钮承接唤醒）
     * @param {number} videoHeightPx
     */
    syncCommentsPeekState(videoHeightPx) {
        const commentsPanel = this.controlManager?.commentPanel?.commentsPanel;
        if (!commentsPanel) return;

        if (
            this.isLandscape ||
            this.isSidebarHidden ||
            this.isFloatingControlPanel ||
            this.controlsVisible ||
            this._hasActiveOverlayOrKeyboard()
        ) {
            commentsPanel.classList.remove('is-comments-peek');
            return;
        }

        const { viewportHeight, headerHeight, handleHeight } = this._getPortraitChromeMetrics();
        const remaining = viewportHeight - headerHeight - handleHeight - (Number(videoHeightPx) || 0);
        commentsPanel.classList.toggle('is-comments-peek', remaining < 128);
    }

    /**
     * 计算竖屏模式下各阶段视频容器高度边界（统一供 UIManager 与 DragManager 使用）
     * @returns {Object}
     */
    getPortraitHeightBounds() {
        const { viewportWidth, viewportHeight, headerHeight, handleHeight } = this._getPortraitChromeMetrics();
        const videoWidth = this.targetVideo?.videoWidth || this.targetVideo?.naturalWidth || 0;
        const videoHeight = this.targetVideo?.videoHeight || this.targetVideo?.naturalHeight || 0;

        const isFloating = this.isFloatingControlPanel;
        const controlPanelEl = this.controlManager?.controlPanel;
        const controlPanelHeight = !isFloating && controlPanelEl ? (controlPanelEl.offsetHeight || 0) : 0;
        const navBarH = this.controlManager?.commentPanel?.commentNavBar?.offsetHeight || 0;
        const commentPeekHeight = navBarH > 0 ? Math.max(58, navBarH + 8) : 58;

        return computePortraitHeightBounds({
            viewportWidth,
            viewportHeight,
            videoWidth,
            videoHeight,
            headerHeight,
            handleHeight,
            controlPanelHeight,
            commentPeekHeight,
            isFloatingControlPanel: isFloating
        });
    }

    /**
     * 计算视频容器最小高度
     * @returns {number}
     */
    getNaturalVideoHeight() {
        return this.getPortraitHeightBounds().minHeight;
    }

    /**
     * 计算控制态下的舒展/用户定制视频高度
     * @returns {number}
     */
    getExpandedVideoHeight() {
        const bounds = this.getPortraitHeightBounds();
        if (this.customHeightPortrait) {
            const current = parseFloat(this.customHeightPortrait);
            if (!isNaN(current) && current >= bounds.minHeight) {
                const upperLimit = (this.controlsVisible && !this.isFloatingControlPanel)
                    ? bounds.safeAbovePanelHeight
                    : bounds.maxHeight;
                return Math.round(Math.max(bounds.minHeight, Math.min(current, upperLimit)));
            }
        }
        return bounds.defaultExpandedHeight;
    }

    /**
     * 响应式调度竖屏视频高度 (三态自适应：覆盖态紧凑 / 大屏沉浸或评论阅读 / 控制态舒展)
     */
    updatePortraitVideoHeight() {
        if (!this.container) return;

        // 正在拖拽手柄调整大小时，高度由手柄手势完全控制，绝对不在此处进行重置或覆盖
        if (this.dragManager && this.dragManager.isDraggingHandle) {
            return;
        }

        // 横屏模式或侧栏隐藏（纯视频全屏模式）时，容器高度完全由 CSS 规则（Grid 100% / Flex 100%）接管，清空所有行内高度与最小高度限制
        if (this.isLandscape || this.isSidebarHidden) {
            if (this.container.style.height || this.container.style.minHeight) {
                this.container.style.height = '';
                this.container.style.minHeight = '';
            }
            this.container.classList.remove('is-collapsed-ratio');
            this.controlManager?.commentPanel?.commentsPanel?.classList?.remove('is-comments-peek');
            return;
        }

        const bounds = this.getPortraitHeightBounds();
        this.container.style.minHeight = `${bounds.minHeight}px`;

        if (this._hasActiveOverlayOrKeyboard()) {
            this.container.style.height = `${bounds.compactOverlayHeight}px`;
            this.container.classList.add('is-collapsed-ratio');
            this.syncCommentsPeekState(bounds.compactOverlayHeight);
            console.log('[UIManager] 竖屏遮罩/键盘态：缩小视频高度到最小安全值:', bounds.compactOverlayHeight);
        } else if (!this.controlsVisible) {
            const customHidden = this.customHiddenHeightPortrait ? parseFloat(this.customHiddenHeightPortrait) : NaN;
            if (!isNaN(customHidden) && customHidden >= bounds.minHeight) {
                const clampedHidden = Math.round(Math.min(customHidden, bounds.maxHeight));
                this.container.style.height = `${clampedHidden}px`;
                this.container.classList.remove('is-collapsed-ratio');
                this.syncCommentsPeekState(clampedHidden);
            } else if (
                bounds.isStrictPortraitVideo &&
                !this.isFloatingControlPanel &&
                this.portraitHiddenSubState === 'immersive'
            ) {
                this.container.style.height = `${bounds.hiddenImmersiveHeight}px`;
                this.container.classList.remove('is-collapsed-ratio');
                this.syncCommentsPeekState(bounds.hiddenImmersiveHeight);
                console.log('[UIManager] 竖屏沉浸态：视频自动变高并保留底部评论标签栏:', bounds.hiddenImmersiveHeight);
            } else {
                this.container.style.height = `${bounds.compactCommentHeight}px`;
                this.container.classList.add('is-collapsed-ratio');
                this.syncCommentsPeekState(bounds.compactCommentHeight);
                console.log('[UIManager] 竖屏评论紧凑态：视频高度设为:', bounds.compactCommentHeight);
            }
        } else {
            // 控制面板显示：平滑还原用户之前手动调整或默认舒展比例高度（钳制在控制栏上方，不埋手柄）
            const expandedHeight = this.getExpandedVideoHeight();
            this.container.style.height = `${expandedHeight}px`;
            this.container.classList.remove('is-collapsed-ratio');
            this.syncCommentsPeekState(expandedHeight);
            console.log('[UIManager] 竖屏控制态：还原视频高度为舒展比例:', expandedHeight);
        }

        if (this.swipeManager && typeof this.swipeManager.updateSize === 'function') {
            this.swipeManager.updateSize();
        }
    }

    /**
     * 更新视频容器的最小高度与自适应高度
     */
    updateContainerMinHeight() {
        this.updatePortraitVideoHeight();
    }

    /**
     * 组装DOM结构
     */
    assembleDOM() {
        // 确保先将视频包装器添加到容器
        this.container.appendChild(this.videoWrapper);
        
        // 创建顶部功能操作按键组 (右侧紧凑对齐，杜绝与居中标题物理重叠)
        this.topActionsContainer = document.createElement('div');
        this.topActionsContainer.className = 'tm-top-actions';
        if (this.sidebarPosBtn) {
            this.topActionsContainer.appendChild(this.sidebarPosBtn);
        }
        if (this.sidebarToggleBtn) {
            this.topActionsContainer.appendChild(this.sidebarToggleBtn);
        }
        if (this.peachIngestBtn) {
            this.updatePeachButtonVisibility();
            this.topActionsContainer.appendChild(this.peachIngestBtn);
        }
        this.topActionsContainer.appendChild(this.settingsBtn);

        // 将控制/侧栏按钮与居中标题组装到统合 Flex 顶栏容器 (.tm-button-container)
        this.buttonContainer.appendChild(this.closeBtn);
        if (this.titleEl) {
            this.buttonContainer.appendChild(this.titleEl);
        }
        this.buttonContainer.appendChild(this.topActionsContainer);
        
        // 1. 将全局统合顶栏挂载到主播放器容器顶部 (稳定独立拓扑)
        this.playerContainer.appendChild(this.buttonContainer);

        // 2. 将视频容器添加到播放器容器
        this.playerContainer.appendChild(this.container);
        
        // 3. 将手柄容器添加到播放器容器 (仅竖屏使用)
        this.playerContainer.appendChild(this.handleContainer);
        
        // 4. 将评论区挂载到播放器容器 (纯粹侧栏/下栏)
        const commentPanel = this.controlManager && this.controlManager.commentPanel;
        if (commentPanel && commentPanel.commentsPanel) {
            this.playerContainer.appendChild(commentPanel.commentsPanel);

            // 4.1 分层解耦：将发评底栏与遮罩从评论内容容器拍平外移至 playerContainer，彻底摆脱 overflow:hidden 裁剪与空间限制
            const commentSubmitBar = commentPanel.commentsPanel.querySelector('.tm-comment-submit-bar-wrapper');
            const commentBackdrop = commentPanel.commentsPanel.querySelector('.tm-comment-backdrop');
            if (commentBackdrop) this.playerContainer.appendChild(commentBackdrop);
            if (commentSubmitBar) this.playerContainer.appendChild(commentSubmitBar);
            
            // 手机竖屏场景下，初始化且控制面板显示时，评论区应是变暗的
            if (!this.isLandscape && this.controlsVisible) {
                commentPanel.commentsPanel.classList.add('is-dimmed');
            }
        }
        this.updateButtonContainerParent();
        
        // 5. 添加统一设置面板到播放器容器
        if (this.settingsPanel) {
            this.playerContainer.appendChild(this.settingsPanel);
        }
        
        // 6. 挂载控制面板：优先挂载外层总组件 tm-control-panel (包含 tm-single-hand-gutter 与 tm-control-buttons)，兼容降级至 controlButtonsContainer
        const controlPanelEl = this.controlManager?.controlPanel || this.controlManager?.controlButtonsContainer;
        if (controlPanelEl) {
            this.playerContainer.appendChild(controlPanelEl);
            if (this.resizeObserver) {
                this.resizeObserver.observe(controlPanelEl);
            }
        }
        
        // 创建或复用 Shadow DOM 宿主自定义元素 <miss-player-root>
        if (!this.rootHost) {
            this.rootHost = document.createElement("miss-player-root");
            this.rootHost.style.display = "contents";
            this.shadowRoot = this.rootHost.shadowRoot;
            this.injectShadowStyles(this.shadowRoot);
        }

        // 将 overlay 与 playerContainer 封装进 ShadowRoot 强隔离环境
        this.shadowRoot.appendChild(this.overlay);
        this.shadowRoot.appendChild(this.playerContainer);
        
        // 智能挂载：如果页面存在处于 Top Layer 顶层的原生模态 <dialog open>，继承 Top Layer 渲染层级
        mountRootHostToTopLayer(this.rootHost);
        
        // 同步已就绪的视频比例，再立即更新容器最小高度与自适应尺寸
        this.updateVideoAspectRatio();
        this.updateContainerMinHeight();

        // 在DOM组装完成后设置交互监听器
        this.setupInteractionListeners();
        
        console.log('[UIManager] DOM组装完成', {
            overlay: this.overlay.isConnected,
            playerContainer: this.playerContainer.isConnected,
            container: this.container.isConnected,
            videoWrapper: this.videoWrapper.isConnected,
            video: this.targetVideo.isConnected
        });
    }
} 