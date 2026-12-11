import { telemetry } from '../../telemetry';

const DEFAULT_FOCAL_X = 0.5;
const DEFAULT_FOCAL_Y = 0.40;

/**
 * 计算双轴单溢出自适应填充几何参数与对称 Minimap 指标（纯函数）
 * @param {Object} params
 * @returns {Object}
 */
export function computeAdaptiveFillMetrics({
    videoWidth = 0,
    videoHeight = 0,
    containerWidth = 0,
    containerHeight = 0,
    allowVerticalFill = false,
    isLandscapeViewport = false,
    focalX = DEFAULT_FOCAL_X,
    focalY = DEFAULT_FOCAL_Y
} = {}) {
    if (videoWidth <= 0 || videoHeight <= 0 || containerWidth <= 0 || containerHeight <= 0) {
        return {
            valid: false,
            overflowAxis: 'none',
            fitMode: 'fit-height',
            renderedWidth: containerWidth || 0,
            renderedHeight: containerHeight || 0,
            videoScale: 1,
            maxOffsetX: 0,
            maxOffsetY: 0,
            offsetX: 0,
            offsetY: 0,
            minimap: null
        };
    }

    const videoAspect = videoWidth / videoHeight;
    const containerAspect = containerWidth / containerHeight;
    const EPS = 0.01;

    let fitMode = 'fit-height';
    let overflowAxis = 'none';
    let renderedWidth = containerHeight * videoAspect;
    let renderedHeight = containerHeight;
    let videoScale = containerHeight / videoHeight;
    let maxOffsetX = 0;
    let maxOffsetY = 0;

    if (allowVerticalFill && videoAspect < containerAspect - EPS) {
        fitMode = 'fit-width';
        overflowAxis = 'y';
        renderedWidth = containerWidth;
        renderedHeight = containerWidth / videoAspect;
        videoScale = containerWidth / videoWidth;
        maxOffsetY = Math.max(0, (renderedHeight - containerHeight) / 2);
    } else if (videoAspect > containerAspect + EPS) {
        fitMode = 'fit-height';
        overflowAxis = 'x';
        renderedHeight = containerHeight;
        renderedWidth = containerHeight * videoAspect;
        videoScale = containerHeight / videoHeight;
        maxOffsetX = Math.max(0, (renderedWidth - containerWidth) / 2);
    }

    const clampedFocalX = Math.max(0, Math.min(1, Number.isFinite(focalX) ? focalX : DEFAULT_FOCAL_X));
    const clampedFocalY = Math.max(0, Math.min(1, Number.isFinite(focalY) ? focalY : DEFAULT_FOCAL_Y));

    const offsetX = maxOffsetX > 0
        ? Math.max(-maxOffsetX, Math.min((0.5 - clampedFocalX) * renderedWidth, maxOffsetX))
        : 0;
    const offsetY = maxOffsetY > 0
        ? Math.max(-maxOffsetY, Math.min((0.5 - clampedFocalY) * renderedHeight, maxOffsetY))
        : 0;

    const usePortraitBox = !isLandscapeViewport && videoAspect < 1;
    const maxW = usePortraitBox ? 45 : 80;
    const maxH = usePortraitBox ? 80 : 45;
    let miniW = maxW;
    let miniH = Math.round(maxW / videoAspect);
    if (miniH > maxH) {
        miniH = maxH;
        miniW = Math.round(maxH * videoAspect);
    }

    const viewportW = Math.min(miniW, renderedWidth > 0 ? (containerWidth / renderedWidth) * miniW : miniW);
    const viewportH = Math.min(miniH, renderedHeight > 0 ? (containerHeight / renderedHeight) * miniH : miniH);
    const maxTravelX = Math.max(0, miniW - viewportW);
    const maxTravelY = Math.max(0, miniH - viewportH);
    const miniX = maxOffsetX > 0 ? ((maxOffsetX - offsetX) / (2 * maxOffsetX)) * maxTravelX : 0;
    const miniY = maxOffsetY > 0 ? ((maxOffsetY - offsetY) / (2 * maxOffsetY)) * maxTravelY : 0;

    return {
        valid: true,
        overflowAxis,
        fitMode,
        renderedWidth,
        renderedHeight,
        videoScale,
        maxOffsetX,
        maxOffsetY,
        offsetX,
        offsetY,
        minimap: {
            width: miniW,
            height: miniH,
            viewportWidth: viewportW,
            viewportHeight: viewportH,
            maxTravelX,
            maxTravelY,
            x: miniX,
            y: miniY
        }
    };
}

/**
 * 视频双轴自适应平移与微缩图管理器 - 全新模块化设计
 */
export class VideoSwipeManager {
    constructor(videoElement, containerElement, handleElement, uiElements = null, onClose = null, uiManager = null) {
        // 核心元素引用
        this.video = videoElement;
        this.container = containerElement;
        this.handle = handleElement;
        this.uiElements = uiElements;
        this.onClose = onClose;
        this.uiManager = uiManager;
        this._touchPreventDefault = (e) => {
            // 垂直拖拽下拉关闭时阻止浏览器默认滚动行为；上滑手势（移动端横/竖屏）一律放行穿透，驱动宿主滚动触发 Safari 自动全屏（竖屏视频可纵轴平移且未到底边时优先平移）
            if (this.isDragging && e.touches && e.touches.length > 0) {
                if (this.dragDirection === 'vertical' && this._verticalMode === 'pan-y') {
                    if (e.cancelable) {
                        e.preventDefault();
                    }
                    return;
                }
                const dy = e.touches[0].clientY - this.startY;
                const dx = e.touches[0].clientX - this.startX;
                if (this.dragDirection === null && dy < 0 && Math.abs(dy) >= Math.abs(dx) && this.canPanUp()) {
                    if (e.cancelable) {
                        e.preventDefault();
                    }
                    return;
                }
                if ((this.dragDirection === 'vertical' && this.deltaY < 0) ||
                    (this.dragDirection === null && dy <= 0 && Math.abs(dy) >= Math.abs(dx))) {
                    return;
                }
                if (this.dragDirection === 'vertical' && this.deltaY > 0) {
                    if (e.cancelable) {
                        e.preventDefault();
                    }
                }
            }
        };

        // 状态管理
        this.offset = 0;          // 当前水平偏移量
        this.offsetY = 0;         // 当前垂直偏移量
        this.maxOffset = 0;       // 最大水平偏移量限制
        this.maxOffsetY = 0;      // 最大垂直偏移量限制
        this.overflowAxis = 'none'; // 'x' | 'y' | 'none'
        this.fitMode = 'fit-height'; // 'fit-height' | 'fit-width'
        this.focalX = DEFAULT_FOCAL_X;
        this.focalY = DEFAULT_FOCAL_Y;
        this.isDragging = false;  // 视频拖动状态
        this.isHandleDragging = false; // 手柄拖动状态
        this.startX = 0;          // 拖动起始X坐标
        this.startY = 0;          // 新增：拖动起始Y坐标
        this.dragDirection = null; // 新增：拖动方向锁定 ('horizontal', 'vertical', or null)
        this._verticalMode = null; // 'pan-y' | 'dismiss' | 'safari-scroll' | null
        this.deltaY = 0;          // 新增：当前垂直位移
        this.startOffset = 0;     // 拖动起始水平偏移量
        this.startOffsetY = 0;    // 拖动起始垂直偏移量
        this.lastSnapPosition = null; // 上次吸附位置，用于判断是否需要震动
        this.wasDragging = false;      // 新增：标记是否刚完成拖动操作
        this.dragEndTimestamp = 0;     // 新增：记录拖动结束的时间戳
        this.dragDistance = 0;         // 新增：记录拖动距离
        this.minDragDistance = 10;     // 新增：最小有效拖动距离（像素）

        // 视频尺寸信息
        this.videoWidth = 0;      // 视频自然宽度
        this.videoHeight = 0;     // 视频自然高度
        this.containerWidth = 0;  // 容器宽度
        this.containerHeight = 0; // 容器高度
        this.renderedWidth = 0;   // 实际渲染宽度
        this.renderedHeight = 0;  // 实际渲染高度
        this.videoScale = 1;      // 视频缩放比例
        this.minimapMaxTravel = 0;
        this.minimapMaxTravelX = 0;
        this.minimapMaxTravelY = 0;

        // 惯性滚动相关
        this.velocityTracker = {
            positions: [],       // 存储最近的位置记录
            lastTimestamp: 0,    // 上次记录时间
            currentVelocity: 0   // 当前速度
        };
        this.velocityTrackerY = {
            positions: [],
            lastTimestamp: 0,
            currentVelocity: 0
        };

        // 手柄惯性滚动数据
        this.handleVelocityTracker = {
            positions: [],       // 存储最近的位置记录
            lastTimestamp: 0,    // 上次记录时间
            currentVelocity: 0   // 当前速度
        };

        // 动画状态
        this.animation = {
            active: false,        // 是否有动画正在进行
            rafId: null,          // requestAnimationFrame ID
            targetOffset: 0,      // 动画目标偏移量
            startTime: 0,         // 动画开始时间
            duration: 0           // 动画持续时间
        };

        // 事件处理函数（使用箭头函数绑定this）
        this._pointerDownHandler = this._handlePointerDown.bind(this);
        this._pointerMoveHandler = this._handlePointerMove.bind(this);
        this._pointerUpHandler = this._handlePointerUp.bind(this);

        // 手柄事件处理函数
        this._handlePointerDownHandler = this._handleHandlePointerDown.bind(this);
        this._handlePointerMoveHandler = this._handleHandlePointerMove.bind(this);
        this._handlePointerUpHandler = this._handleHandlePointerUp.bind(this);

        // 初始化
        this._init();
    }

    setUiManager(uiManager) {
        this.uiManager = uiManager;
    }

    _getTransformTarget() {
        const core = this.playerCore || this.uiManager?.playerCore;
        return core?.mediaHostElement || this.video;
    }

    _allowVerticalAdaptiveFill() {
        const uiMgr = this.uiManager || this.playerCore?.uiManager;
        return Boolean(uiMgr && !uiMgr.isLandscape && !uiMgr.isSidebarHidden);
    }

    hasOverflow() {
        return this.maxOffset > 0 || this.maxOffsetY > 0;
    }

    canPanUp() {
        return this.overflowAxis === 'y' && this.maxOffsetY > 0 && this.offsetY > -this.maxOffsetY + 1;
    }

    canPanDown() {
        return this.overflowAxis === 'y' && this.maxOffsetY > 0 && this.offsetY < this.maxOffsetY - 1;
    }

    /**
     * 初始化管理器
     */
    _init() {
        console.log('[VideoSwipeManager] 初始化管理器');
        // 设置视频元素性能相关样式，不修改原始布局样式
        const transformTarget = this._getTransformTarget();
        if (transformTarget) {
            transformTarget.style.willChange = 'transform';
            transformTarget.style.transition = 'transform 0.2s cubic-bezier(0.215, 0.61, 0.355, 1)';
        }

        // 创建并插入微缩指示器 DOM
        if (this.container) {
            this.minimap = document.createElement('div');
            this.minimap.className = 'tm-video-minimap';
            this.minimap.innerHTML = '<div class="tm-video-minimap-viewport"></div>';
            this.container.appendChild(this.minimap);
            this.minimapViewport = this.minimap.querySelector('.tm-video-minimap-viewport');
        }

        // 添加视频事件监听 (如果能用 wrapper 则监听 wrapper)
        const dragTarget = this.uiElements && this.uiElements.videoWrapper ? this.uiElements.videoWrapper : this.video;
        dragTarget.addEventListener('pointerdown', this._pointerDownHandler);

        // 添加手柄事件监听
        if (this.handle) {
            this.handle.style.willChange = 'transform'; // 优化性能，纯 GPU transform 驱动
            this.handle.addEventListener('pointerdown', this._handlePointerDownHandler);
        }

        // 初始更新约束条件 (移入 requestAnimationFrame，避免在 DOM 挂载帧同步强制布局)
        requestAnimationFrame(() => {
            this._updateConstraints();
        });
        
        // 视频加载或尺寸变化时更新约束
        this.video.addEventListener('loadedmetadata', () => {
            console.log('[VideoSwipeManager] 视频元数据加载完成，更新约束');
            this._updateConstraints();
        });
        
        this.video.addEventListener('canplay', () => {
            console.log('[VideoSwipeManager] 视频可播放，更新约束');
            this._updateConstraints();
        });

        // 窗口尺寸变化与屏幕翻转时重新更新拖动约束
        this._windowResizeHandler = () => {
            this._updateConstraints();
        };
        window.addEventListener('resize', this._windowResizeHandler);
        window.addEventListener('orientationchange', this._windowResizeHandler);
    }

    /**
     * 计算视频的有效边界和双轴可移动范围
     * @private
     */
    _updateVideoDimensions() {
        this.videoWidth = this.video.videoWidth || this.video.naturalWidth || 0;
        this.videoHeight = this.video.videoHeight || this.video.naturalHeight || 0;
        this.containerWidth = this.container.offsetWidth;
        this.containerHeight = this.container.offsetHeight;

        const uiMgr = this.uiManager || this.playerCore?.uiManager;
        const metrics = computeAdaptiveFillMetrics({
            videoWidth: this.videoWidth,
            videoHeight: this.videoHeight,
            containerWidth: this.containerWidth,
            containerHeight: this.containerHeight,
            allowVerticalFill: this._allowVerticalAdaptiveFill(),
            isLandscapeViewport: Boolean(uiMgr?.isLandscape),
            focalX: this.focalX,
            focalY: this.focalY
        });

        this._lastMetrics = metrics;
        this.overflowAxis = metrics.overflowAxis;
        this.fitMode = metrics.fitMode;
        this.renderedWidth = metrics.renderedWidth;
        this.renderedHeight = metrics.renderedHeight;
        this.videoScale = metrics.videoScale;
        this.maxOffset = metrics.maxOffsetX;
        this.maxOffsetY = metrics.maxOffsetY;

        if (this.container && this.container.classList) {
            this.container.classList.toggle('is-fit-width', metrics.fitMode === 'fit-width');
        }

        return metrics.valid;
    }

    /**
     * 更新约束条件（使用 rAF 防抖合并，杜绝高频触发 Forced Reflow）
     */
    _updateConstraints() {
        if (this._constraintsRafPending) return;
        this._constraintsRafPending = true;

        requestAnimationFrame(() => {
            this._constraintsRafPending = false;
            this._doUpdateConstraints();
        });
    }

    /**
     * 实际执行约束计算与样式应用
     * @private
     */
    _doUpdateConstraints() {
        if (!this.container || !this.video) return false;

        const dimensionsUpdated = this._updateVideoDimensions();
        const metrics = this._lastMetrics;

        // 无论是否有可平移余地，只要视频宽高比有效，预先计算并固化 Minimap 的基础尺寸与比例
        if (this.minimap && this.videoWidth > 0 && this.videoHeight > 0) {
            if (metrics?.minimap) {
                this.minimap.style.visibility = '';
                const mm = metrics.minimap;
                this.minimap.style.width = `${mm.width}px`;
                this.minimap.style.height = `${mm.height}px`;
                if (this.minimapViewport) {
                    this.minimapViewport.style.width = `${mm.viewportWidth}px`;
                    this.minimapViewport.style.height = `${mm.viewportHeight}px`;
                }
                this.minimapMaxTravelX = mm.maxTravelX;
                this.minimapMaxTravelY = mm.maxTravelY;
                this.minimapMaxTravel = mm.maxTravelX;
            }
        }

        if (!dimensionsUpdated || !this.hasOverflow()) {
            this._applyOffset(0, false, 0);
            this._updateHandleState(false);
            return false;
        }

        const nextOffsetX = metrics ? metrics.offsetX : 0;
        const nextOffsetY = metrics ? metrics.offsetY : 0;
        this._applyOffset(nextOffsetX, false, nextOffsetY);
        this._updateHandleState(this.maxOffset > 0);
        this._updateMinimapViewport();

        return true;
    }

    /**
     * 应用双轴偏移量到媒体目标元素
     * @param {number} offset - 要应用的水平偏移量
     * @param {boolean} animate - 是否使用动画过渡
     * @param {number} [offsetY=this.offsetY] - 要应用的垂直偏移量
     */
    _applyOffset(offset, animate = true, offsetY = this.offsetY) {
        this.offset = this.maxOffset > 0
            ? Math.max(-this.maxOffset, Math.min(offset, this.maxOffset))
            : 0;
        this.offsetY = this.maxOffsetY > 0
            ? Math.max(-this.maxOffsetY, Math.min(offsetY, this.maxOffsetY))
            : 0;

        if (this.maxOffset > 0 && this.renderedWidth > 0) {
            this.focalX = Math.max(0, Math.min(1, 0.5 - (this.offset / this.renderedWidth)));
        }
        if (this.maxOffsetY > 0 && this.renderedHeight > 0) {
            this.focalY = Math.max(0, Math.min(1, 0.5 - (this.offsetY / this.renderedHeight)));
        }

        const target = this._getTransformTarget();
        if (target) {
            target.style.transition = animate
                ? 'transform 0.2s cubic-bezier(0.215, 0.61, 0.355, 1)'
                : 'none';
            target.style.transform = `translate3d(${this.offset}px, ${this.offsetY}px, 0)`;
        }

        this._updateHandlePosition();
        this._updateMinimapViewport();

        return this;
    }

    /**
     * 更新微缩地图中的视口高亮框位置 (使用 GPU translate3d 双轴零延迟跟手)
     * @private
     */
    _updateMinimapViewport() {
        if (!this.minimapViewport) return;
        if (!this.hasOverflow()) {
            this.minimapViewport.style.transform = 'translate3d(0px, 0px, 0)';
            return;
        }

        const miniX = this.maxOffset > 0
            ? ((this.maxOffset - this.offset) / (2 * this.maxOffset)) * (this.minimapMaxTravelX || 0)
            : 0;
        const miniY = this.maxOffsetY > 0
            ? ((this.maxOffsetY - this.offsetY) / (2 * this.maxOffsetY)) * (this.minimapMaxTravelY || 0)
            : 0;
        this.minimapViewport.style.transform = `translate3d(${miniX}px, ${miniY}px, 0)`;
    }

    /**
     * 更新手柄状态与物理可用性
     * @param {boolean} enabled - 画面是否存在可平移溢出空间 (maxOffset > 0)
     */
    _updateHandleState(enabled) {
        if (!this.handle) return;

        // 动态计算并更新手柄物理宽度 (与视口占比及缩放倍数严格关联)
        this._updateHandleWidth();

        const handleContainer = this.handle.parentElement;
        const target = this._getTransformTarget();

        if (enabled && this.maxOffset > 0) {
            // 画面超宽/放大，存在可移动余地：激活水平拖动手柄
            this.handle.classList.remove('is-locked');
            this.handle.classList.add('is-active');

            if (handleContainer) {
                handleContainer.classList.remove('is-locked');
            }
        } else {
            // 画面无左右移动余地 (maxOffset <= 0)：仅锁定水平平移，手柄垂直拉伸放大视频保持 100% 可用！
            this.handle.classList.add('is-locked');
            this.handle.classList.remove('is-active');

            if (handleContainer) {
                handleContainer.classList.add('is-locked');
            }
        }

        if (target) {
            target.style.cursor = this.hasOverflow() ? 'grab' : 'default';
        }

        // 立即更新手柄物理位移
        this._updateHandlePosition();
    }

    /**
     * 动态计算手柄宽度 (Dynamic Viewport-to-Content Ratio)
     * 严格遵循工业级视口滚动模型：
     * 1. 当视频未溢出容器时：手柄居中静止锁定，向用户直观传达“已无移动余地”；
     * 2. 当视频溢出或缩放放大时：手柄宽度等于 可视视口 / 视频物理渲染宽度，放得越大，把手越短，可滑空间越广！
     */
    _updateHandleWidth() {
        if (!this.handle) return;

        // 如果画面无溢出 (无需也不能左右移动)
        if (this.maxOffset <= 0 || !this.containerWidth) {
            // 锁定态：宽度设为轨道固定基准条 72px，居中静止
            this.handle.style.width = '72px';
            return;
        }

        // 视频实际渲染宽度
        const videoAspect = (this.videoWidth && this.videoHeight) ? (this.videoWidth / this.videoHeight) : (16 / 9);
        const renderedVideoWidth = this.renderedWidth || ((this.containerHeight * videoAspect) || this.containerWidth);

        if (renderedVideoWidth <= this.containerWidth) {
            this.handle.style.width = '72px';
            return;
        }

        // 视口占比 (0.0 ~ 1.0)
        const viewportRatio = this.containerWidth / renderedVideoWidth;
        // 限制在 18% ~ 75% 之间，既真实反映视口比例，又确保手指有舒适的操作靶心
        const handleWidthPercent = Math.max(18, Math.min(75, Math.round(viewportRatio * 100)));

        this.handle.style.width = `${handleWidthPercent}%`;
    }

    /**
     * 更新手柄位置 (基于中心点相对偏移，绝对几何居中，零抖动零闪动)
     */
    _updateHandlePosition() {
        if (!this.handle) return;

        // 若用户当前正在拖拽手柄，跳过由 ResizeObserver 带来的异步重绘覆盖，防抖动
        if (this.isHandleDragging) return;

        // 若无水平移动余地，手柄绝对锁死在正中央，零像素闪动！
        if (this.maxOffset <= 0) {
            this.handle.style.transform = 'translate3d(-50%, -50%, 0)';
            return;
        }

        const handleContainer = this.handle.parentElement;
        const containerW = handleContainer ? handleContainer.offsetWidth : 0;
        const handleW = this.handle.offsetWidth;
        const halfTravel = Math.max(0, (containerW - handleW) / 2);

        if (halfTravel <= 0) {
            this.handle.style.transform = 'translate3d(-50%, -50%, 0)';
            return;
        }

        const ratio = this.maxOffset > 0 ? (this.offset / this.maxOffset) : 0;
        // 视频向右移动 (offset > 0)，手柄向左移动 (-offsetX)
        const offsetX = Math.round(-ratio * halfTravel);
        this.handle.style.transform = `translate3d(calc(-50% + ${offsetX}px), -50%, 0)`;
    }

    /**
     * 辅助方法：更新速度跟踪器
     * @private
     */
    _updateVelocityTracker(tracker, val) {
        const now = Date.now();
        tracker.positions.push({ val, time: now });
        while (tracker.positions.length > 1 && now - tracker.positions[0].time > 100) {
            tracker.positions.shift();
        }
        if (tracker.positions.length > 1) {
            const first = tracker.positions[0];
            const last = tracker.positions[tracker.positions.length - 1];
            const deltaTime = last.time - first.time;
            if (deltaTime > 0) {
                tracker.currentVelocity = (last.val - first.val) / deltaTime;
            }
        }
        tracker.lastTimestamp = now;
    }

    /**
     * 记录速度数据
     * @param {number} x - 当前x坐标
     */
    _trackVelocity(x) {
        this._updateVelocityTracker(this.velocityTracker, x);
    }

    _computeInertiaTarget(velocity, currentOffset, maxOffset) {
        if (Math.abs(velocity) < 0.1 || maxOffset <= 0) return null;
        const deceleration = 0.002;
        const distance = (velocity * velocity) / (2 * deceleration) * Math.sign(velocity);
        const targetOffset = Math.max(-maxOffset, Math.min(currentOffset + distance, maxOffset));
        const duration = Math.min(Math.abs(velocity / deceleration) * 0.8, 400);
        return { targetOffset, duration };
    }

    /**
     * 应用水平惯性滚动
     */
    _applyInertia() {
        const res = this._computeInertiaTarget(this.velocityTracker.currentVelocity, this.offset, this.maxOffset);
        if (!res) return;
        this._animateTo(res.targetOffset, res.duration, this.offsetY);
    }

    /**
     * 应用垂直惯性滚动
     */
    _applyInertiaY() {
        const res = this._computeInertiaTarget(this.velocityTrackerY.currentVelocity, this.offsetY, this.maxOffsetY);
        if (!res) return;
        this._animateTo(this.offset, res.duration, res.targetOffset);
    }

    /**
     * 动画滚动到指定偏移量 (使用 CSS 原生 Transition 替代 rAF 手写帧动画，降低 CPU/GPU 功耗)
     * @param {number} targetOffset - 目标水平偏移量
     * @param {number} duration - 动画持续时间(毫秒)
     * @param {number} [targetOffsetY=this.offsetY] - 目标垂直偏移量
     */
    _animateTo(targetOffset, duration = 300, targetOffsetY = this.offsetY) {
        if (this.animation.rafId) {
            cancelAnimationFrame(this.animation.rafId);
            this.animation.rafId = null;
        }
        this._applyOffset(targetOffset, true, targetOffsetY);
    }

    /**
     * 处理指针按下事件 (视频/容器元素)
     * @param {PointerEvent} e - 指针事件
     */
    _handlePointerDown(e) {
        // 只处理主指针
        if (!e.isPrimary) return;

        // 若存在活动浮层/模态框或关闭余波冷却，严禁视频层开始滑动拖拽
        const uiManager = this.uiManager || (this.playerCore && this.playerCore.uiManager);
        if (uiManager?.surfaceMachine?.isInteractionBlocked?.()) {
            return;
        }
        if (e.target?.closest?.('.tm-control-panel, .tm-control-buttons, .tm-button-container, .tm-control-button, .tm-close-button, .tm-settings-button, .mp-s2-panel, .mp-batch-float, .tm-settings-panel, .tm-bottom-sheet-panel, .tm-bottom-sheet-overlay, .tm-comment-submit-bar-wrapper, .tm-inline-remark-popover, .tm-custom-modal-overlay, .tm-custom-modal, .tm-report-modal-dialog, .jc-code-preview-popover, .tm-surface-event-sink')) {
            return;
        }
        
        // 停止可能正在进行的动画
        if (this.animation.active) {
            cancelAnimationFrame(this.animation.rafId);
            this.animation.active = false;
        }

        // 初始化拖动状态
        this.isDragging = true;
        this.startX = e.clientX;
        this.startY = e.clientY;
        this.dragDirection = null; // 重置拖动方向
        this._verticalMode = null; // 重置纵轴交互分支
        this.deltaY = 0;          // 重置垂直位移
        this.startOffset = this.offset;
        this.startOffsetY = this.offsetY;
        this.dragDistance = 0;  // 重置拖动距离
        this._startWindowScrollY = typeof window !== 'undefined' ? (window.scrollY || 0) : 0;
        
        // 重置速度追踪器
        this.velocityTracker.positions = [];
        this.velocityTracker.lastTimestamp = Date.now();
        this.velocityTracker.currentVelocity = 0;
        this.velocityTrackerY.positions = [];
        this.velocityTrackerY.lastTimestamp = Date.now();
        this.velocityTrackerY.currentVelocity = 0;

        // 记录初始位置
        this._trackVelocity(e.clientX);
        this._updateVelocityTracker(this.velocityTrackerY, e.clientY);
        
        // 更新视觉状态
        const target = this._getTransformTarget();
        if (target) {
            target.style.cursor = 'grabbing';
            target.style.transition = 'none';
        }

        const dragTarget = this.uiElements && this.uiElements.videoWrapper ? this.uiElements.videoWrapper : this.video;

        // 如果支持指针捕获，捕获指针。此处注释以防止 Safari 自动滚动原始网页以对齐固定元素
        // if (dragTarget.setPointerCapture) {
        //     dragTarget.setPointerCapture(e.pointerId);
        // }

        // 添加事件监听 (绑定到 window 确保拖拽不从元素上滑落，且规避 Safari setPointerCapture 带来的副作用)
        window.addEventListener('pointermove', this._pointerMoveHandler);
        window.addEventListener('pointerup', this._pointerUpHandler);
        window.addEventListener('pointercancel', this._pointerUpHandler);
        
        // 动态绑定 touchmove 并设置为非 passive，以强制阻止浏览器默认的下拉刷新手势
        dragTarget.addEventListener('touchmove', this._touchPreventDefault, { passive: false });

        // 触觉反馈 (如果设备支持)
        if (window.navigator.vibrate) {
            window.navigator.vibrate(5);
        }

        // 阻止默认行为，如文本选择 (此处注释以允许原生滚动穿透开始)
        // e.preventDefault();
    }

    /**
     * 处理指针移动事件 (视频/容器元素)
     * @param {PointerEvent} e - 指针事件
     */
    _handlePointerMove(e) {
        if (!this.isDragging || !e.isPrimary) return;
        
        // 如果当前处于 3 倍速长按状态下，不响应任何滑动拖拽操作
        const uiManager = this.uiManager || (this.playerCore && this.playerCore.uiManager);
        if (uiManager && uiManager.isLongPress) {
            return;
        }
        
        // 处于横屏模式且控制面板悬浮时，滑动/拖拽视频立即隐藏控制面板
        if (uiManager && uiManager.isLandscape) {
            const isDocked = !!(uiManager.playerContainer && uiManager.playerContainer.className.match(/tm-controls-docked-/));
            const isFloating = uiManager.isSidebarHidden || !isDocked;
            if (isFloating && uiManager.controlsVisible) {
                uiManager.hideControls();
            }
        }
        
        // 计算位移
        const deltaX = e.clientX - this.startX;
        const deltaY = e.clientY - this.startY;
        
        // 判断并锁定拖动方向 (超过5px开始锁定)
        if (this.dragDirection === null) {
            const absX = Math.abs(deltaX);
            const absY = Math.abs(deltaY);
            if (absX > 5 || absY > 5) {
                if (absY > absX) {
                    this.dragDirection = 'vertical';
                } else {
                    this.dragDirection = 'horizontal';
                }
            }
        }
        
        if (this.dragDirection === 'horizontal') {
            // 标记正在左右滑动画面，供 CSS 高亮/显示 Minimap
            const dragTarget = this.uiElements && this.uiElements.videoWrapper ? this.uiElements.videoWrapper : this.video;
            if (this.hasOverflow() && dragTarget && dragTarget.classList) {
                dragTarget.classList.add('is-swiping');
            }
            
            // 水平移动：只有在视频宽度超过容器时才进行位移
            if (this.maxOffset > 0) {
                this.dragDistance = Math.max(this.dragDistance, Math.abs(deltaX));  // 更新最大拖动距离
                const newOffset = Math.max(
                    -this.maxOffset,
                    Math.min(this.startOffset + deltaX, this.maxOffset)
                );
                
                // 应用新偏移量（保持当前纵轴偏移）
                this._applyOffset(newOffset, false, this.offsetY);
                // 记录位置用于计算速度
                this._trackVelocity(e.clientX);
            }
        } else if (this.dragDirection === 'vertical') {
            // 判定纵轴模式（在一次拖拽中仅锁定一次）：纵轴平移 vs 顶边下拉关闭 vs 底边上滑折叠地址栏
            if (this._verticalMode === null) {
                if (this.overflowAxis === 'y' && this.maxOffsetY > 0) {
                    if (deltaY < 0) {
                        this._verticalMode = (this.startOffsetY > -this.maxOffsetY + 1) ? 'pan-y' : 'safari-scroll';
                    } else if (deltaY > 0) {
                        this._verticalMode = (this.startOffsetY < this.maxOffsetY - 1) ? 'pan-y' : 'dismiss';
                    }
                } else {
                    this._verticalMode = deltaY > 0 ? 'dismiss' : 'safari-scroll';
                }
            }

            this.deltaY = deltaY;

            if (this._verticalMode === 'pan-y') {
                this.dragDistance = Math.max(this.dragDistance, Math.abs(deltaY));
                const dragTarget = this.uiElements && this.uiElements.videoWrapper ? this.uiElements.videoWrapper : this.video;
                if (dragTarget && dragTarget.classList) {
                    dragTarget.classList.add('is-swiping');
                }
                const newOffsetY = Math.max(-this.maxOffsetY, Math.min(this.startOffsetY + deltaY, this.maxOffsetY));
                this._applyOffset(this.offset, false, newOffsetY);
                this._updateVelocityTracker(this.velocityTrackerY, e.clientY);
            } else if (this._verticalMode === 'dismiss') {
                this.dragDistance = Math.max(this.dragDistance, Math.abs(deltaY));
                if (deltaY > 0) {
                    // 向下滑动：添加正在下滑的标志 class 到 body，隐藏所有控制和面板组件
                    document.body.classList.add('tm-swiping-down');
                    
                    // 向下滑动：仅平移 playerContainer 并保持 opacity=1（防止视频硬件合成层因半透明或移出屏幕被提前挂起），由底层 overlay 渐隐透出宿主原页面
                    if (this.uiElements && this.uiElements.playerContainer) {
                        this.uiElements.playerContainer.style.transform = `translate3d(0, ${deltaY}px, 0)`;
                        this.uiElements.playerContainer.style.opacity = '1';
                        this.uiElements.playerContainer.style.transition = 'none';
                    }
                    if (this.uiElements && this.uiElements.overlay) {
                        this.uiElements.overlay.style.opacity = Math.max(0.1, 1 - deltaY / 280);
                        this.uiElements.overlay.style.transition = 'none';
                    }
                } else {
                    document.body.classList.remove('tm-swiping-down');
                    if (this.uiElements && this.uiElements.playerContainer) {
                        this.uiElements.playerContainer.style.transform = 'translate3d(0, 0, 0)';
                        this.uiElements.playerContainer.style.opacity = '1';
                        this.uiElements.playerContainer.style.transition = 'none';
                    }
                    if (this.uiElements && this.uiElements.overlay) {
                        this.uiElements.overlay.style.opacity = '1';
                        this.uiElements.overlay.style.transition = 'none';
                    }
                }
            } else {
                this.dragDistance = Math.max(this.dragDistance, Math.abs(deltaY));
                // 向上滑动/拉回：移除正在下滑的标志 class
                document.body.classList.remove('tm-swiping-down');
                
                // 向上滑动：不允许整体播放器向上拉起位移，直接归零以防止破坏与视口的视觉对齐
                if (this.uiElements && this.uiElements.playerContainer) {
                    this.uiElements.playerContainer.style.transform = 'translate3d(0, 0, 0)';
                    this.uiElements.playerContainer.style.opacity = '1';
                    this.uiElements.playerContainer.style.transition = 'none';
                }
                if (this.uiElements && this.uiElements.overlay) {
                    this.uiElements.overlay.style.opacity = '1';
                    this.uiElements.overlay.style.transition = 'none';
                }

                // 移动端上滑穿透（横竖屏通用）：若原生触摸滚动未产生位移且为触摸指针，兜底轻微滚动宿主窗口以触发 Safari 工具栏折叠
                if (e.pointerType === 'touch' && typeof window !== 'undefined' && (window.scrollY || 0) === (this._startWindowScrollY || 0)) {
                    const scrollStep = Math.min(25, Math.round(Math.abs(deltaY - (this._lastScrollDeltaY || 0))));
                    this._lastScrollDeltaY = deltaY;
                    if (scrollStep > 0) {
                        try {
                            window.scrollBy(0, scrollStep);
                        } catch (_) {}
                    }
                }
            }
        }

        // 阻止默认行为，如页面滚动 (仅在底边上滑穿透时放行原生滚动，纵轴平移/下拉关闭均消费手势)
        const isUpwardSafariScroll = this.dragDirection === 'vertical' && this._verticalMode === 'safari-scroll' && deltaY < 0;
        const isUndeterminedUpward = this.dragDirection === null && deltaY <= 0 && Math.abs(deltaX) <= 5 && !this.canPanUp();

        if (!isUpwardSafariScroll && !isUndeterminedUpward) {
            if (e.cancelable) {
                e.preventDefault();
            }
        }
    }

    /**
     * 处理指针抬起/取消事件 (视频/容器元素)
     * @param {PointerEvent} e - 指针事件
     */
    _handlePointerUp(e) {
        if (!this.isDragging || !e.isPrimary) return;
        
        // 更新状态
        this.isDragging = false;
        
        // 只有当拖动距离超过最小值时才设置拖动标记
        if (this.dragDistance > this.minDragDistance) {
            this.wasDragging = true;
            this.dragEndTimestamp = Date.now();
            if (this.dragDirection) {
                telemetry.track('gesture_swipe', {
                    direction: this.dragDirection,
                    distance: Math.round(this.dragDistance)
                });
            }

            // 移动端上滑结束时若原生未接管滚动且处于 Safari 上滑穿透分支，平滑滚动微调巩固 Safari 工具栏折叠态
            if (e.type !== 'pointercancel' && e.pointerType === 'touch' && this.dragDirection === 'vertical' && this._verticalMode === 'safari-scroll' && this.deltaY < -20) {
                if (typeof window !== 'undefined' && (window.scrollY || 0) === (this._startWindowScrollY || 0)) {
                    try {
                        window.scrollBy({ top: 50, behavior: 'smooth' });
                    } catch (_) {
                        try { window.scrollBy(0, 50); } catch (_) {}
                    }
                }
            }
        } else {
            this.wasDragging = false;
        }
        this._lastScrollDeltaY = 0;
        
        // 拖动结束时在横屏模式下触发自动隐藏
        const uiMgr = this.uiManager || (this.playerCore && this.playerCore.uiManager);
        if (uiMgr && uiMgr.isLandscape) {
            uiMgr.autoHideControls();
        }
        
        const dragTarget = this.uiElements && this.uiElements.videoWrapper ? this.uiElements.videoWrapper : this.video;
        if (dragTarget && dragTarget.classList) {
            // 延迟 600ms 移除 is-swiping 类，让 Minimap 在手势/滑动停止后平滑淡出隐藏，而不是立即消失
            setTimeout(() => {
                const dragManager = uiMgr?.dragManager || this.playerCore?.dragManager;
                const isStillResizing = Boolean(dragManager && dragManager.isDraggingHandle);
                if (!this.isDragging && !this.isHandleDragging && !isStillResizing && dragTarget && dragTarget.classList) {
                    dragTarget.classList.remove('is-swiping');
                }
            }, 600);
        }

        // 释放指针捕获
        // if (dragTarget.releasePointerCapture) {
        //     dragTarget.releasePointerCapture(e.pointerId);
        // }

        // 移除事件监听
        window.removeEventListener('pointermove', this._pointerMoveHandler);
        window.removeEventListener('pointerup', this._pointerUpHandler);
        window.removeEventListener('pointercancel', this._pointerUpHandler);

        // 移除 touchmove 阻止默认事件的监听器
        dragTarget.removeEventListener('touchmove', this._touchPreventDefault);

        // 恢复视觉状态
        const transformTarget = this._getTransformTarget();
        if (transformTarget) {
            transformTarget.style.cursor = 'grab';
        }
        
        if (this.dragDirection === 'vertical') {
            if (this._verticalMode === 'pan-y') {
                if (this.maxOffsetY > 0) {
                    this._applyInertiaY();
                }
                const subMgr = uiMgr?.managers?.subtitleManager || uiMgr?.controlManager?.subtitleManager;
                if (subMgr && typeof subMgr._syncOverlayGeometry === 'function') {
                    subMgr._syncOverlayGeometry();
                    setTimeout(() => subMgr._syncOverlayGeometry?.(), 240);
                }
            } else if (this._verticalMode === 'dismiss' && this.deltaY > 120) {
                // 拖动距离超过120px，立即在第 0 帧将视频无损归还至宿主原位，彻底消除 1 秒空白期
                console.log('[VideoSwipeManager] 触发下拉关闭视频（0ms 瞬时归位）');
                document.body.classList.remove('tm-swiping-down');
                
                if (this.playerCore && typeof this.playerCore.restoreMediaToHost === 'function') {
                    this.playerCore.restoreMediaToHost();
                }

                if (this.uiElements && this.uiElements.playerContainer) {
                    this.uiElements.playerContainer.style.transition = 'opacity 0.12s cubic-bezier(0.16, 1, 0.3, 1)';
                    this.uiElements.playerContainer.style.opacity = '0';
                }
                if (this.uiElements && this.uiElements.overlay) {
                    this.uiElements.overlay.style.transition = 'opacity 0.12s cubic-bezier(0.16, 1, 0.3, 1)';
                    this.uiElements.overlay.style.opacity = '0';
                }
                
                // 极速淡出残余 UI 壳层后完成清理
                setTimeout(() => {
                    if (this.uiElements && this.uiElements.playerContainer) {
                        this.uiElements.playerContainer.style.transform = '';
                        this.uiElements.playerContainer.style.opacity = '';
                        this.uiElements.playerContainer.style.transition = '';
                    }
                    if (transformTarget) {
                        transformTarget.style.transform = '';
                        transformTarget.style.opacity = '';
                        transformTarget.style.transition = '';
                    }
                    if (this.onClose) {
                        this.onClose();
                    }
                }, 120);
            } else {
                // 拖动距离不足，回弹复位
                document.body.classList.remove('tm-swiping-down');
                
                if (this.uiElements && this.uiElements.playerContainer) {
                    this.uiElements.playerContainer.style.transition = 'transform 0.35s cubic-bezier(0.175, 0.885, 0.32, 1.275), opacity 0.3s ease';
                    this.uiElements.playerContainer.style.transform = 'translate3d(0, 0, 0)';
                    this.uiElements.playerContainer.style.opacity = '1';
                }
                if (this.uiElements && this.uiElements.overlay) {
                    this.uiElements.overlay.style.transition = 'opacity 0.3s ease';
                    this.uiElements.overlay.style.opacity = '1';
                }
            }
        } else if (this.dragDirection === 'horizontal') {
            // 水平移动：应用惯性滚动
            if (this.maxOffset > 0) {
                this._applyInertia();
            }
        }
        
        const wasUpwardSafariScroll = this.dragDirection === 'vertical' && this._verticalMode === 'safari-scroll' && this.deltaY < 0;
        this.dragDirection = null; // 重置方向
        this._verticalMode = null;

        // 阻止默认行为 (上滑穿透与 cancel 事件不阻止)
        if (e.cancelable && !wasUpwardSafariScroll) {
            e.preventDefault();
        }
    }

    /**
     * 处理手柄的指针按下事件 (支持与 DragManager 垂直拉伸双轴并行协同)
     * @param {PointerEvent} e - 指针事件
     */
    _handleHandlePointerDown(e) {
        if (!e.isPrimary) return;

        // 停止可能正在进行的动画
        if (this.animation.active) {
            cancelAnimationFrame(this.animation.rafId);
            this.animation.active = false;
        }

        // 初始化手柄拖拽状态
        this.isHandleDragging = true;
        this.startX = e.clientX;
        this.startY = e.clientY;
        this.startOffset = this.offset;
        this.dragDistance = 0;

        // 确保使用当前最新的视口几何约束计算 maxOffset
        this._doUpdateConstraints();

        // 一次性读取并固化几何尺寸，杜绝高频 pointermove 中读取触发强制重排
        const handleContainer = this.handle.parentElement;
        const containerW = handleContainer ? handleContainer.offsetWidth : 0;
        const handleW = this.handle.offsetWidth;
        this._cachedHalfTravel = Math.max(0, (containerW - handleW) / 2);

        // 更新视觉状态与硬件加速模式
        const target = this._getTransformTarget();
        this.handle.style.cursor = 'grabbing';
        this.handle.style.transition = 'none';
        if (target) {
            target.style.transition = 'none';
        }

        // 若当前有可移动溢出空间，唤醒小窗 Minimap
        if (this.hasOverflow() && this.container) {
            this.container.classList.add('is-swiping');
        }

        // 向 window 注册全局移动与释放监听，保证斜向大范围划动时永不丢帧，且不破坏 Touch 事件流
        window.addEventListener('pointermove', this._handlePointerMoveHandler);
        window.addEventListener('pointerup', this._handlePointerUpHandler);
        window.addEventListener('pointercancel', this._handlePointerUpHandler);
    }

    /**
     * 处理手柄的指针移动事件 (双轴独立解耦，防闪动居中锁定)
     * @param {PointerEvent} e - 指针事件
     */
    _handleHandlePointerMove(e) {
        if (!this.isHandleDragging || !e.isPrimary) return;

        // 核心防闪动锁死：画面无平移余地时 (maxOffset <= 0)，手柄绝对保持居中锁定，零像素抖动！
        if (this.maxOffset <= 0 || !this._cachedHalfTravel || this._cachedHalfTravel <= 0) {
            this.handle.style.transform = 'translate3d(-50%, -50%, 0)';
            return;
        }

        const deltaX = e.clientX - this.startX;
        this.dragDistance = Math.max(this.dragDistance, Math.abs(deltaX));

        // 手指滑动映射到视频位移
        const offsetDelta = -(deltaX / this._cachedHalfTravel) * this.maxOffset;
        const newOffset = Math.max(-this.maxOffset, Math.min(this.maxOffset, this.startOffset + offsetDelta));

        this.offset = newOffset;
        const target = this._getTransformTarget();
        if (target) {
            target.style.transform = `translate3d(${newOffset}px, ${this.offsetY}px, 0)`;
        }
        if (this.maxOffset > 0 && this.renderedWidth > 0) {
            this.focalX = Math.max(0, Math.min(1, 0.5 - (this.offset / this.renderedWidth)));
        }

        const ratio = newOffset / this.maxOffset;
        const offsetX = Math.round(-ratio * this._cachedHalfTravel);
        this.handle.style.transform = `translate3d(calc(-50% + ${offsetX}px), -50%, 0)`;

        if (this.container && !this.container.classList.contains('is-swiping')) {
            this.container.classList.add('is-swiping');
        }

        this._updateMinimapViewport();
    }

    /**
     * 处理手柄的指针抬起/取消事件
     * @param {PointerEvent} e - 指针事件
     */
    _handleHandlePointerUp(e) {
        if (!this.isHandleDragging) return;

        this.isHandleDragging = false;
        if (this.dragDistance > this.minDragDistance) {
            this.wasDragging = true;
            this.dragEndTimestamp = Date.now();
        } else {
            this.wasDragging = false;
        }

        window.removeEventListener('pointermove', this._handlePointerMoveHandler);
        window.removeEventListener('pointerup', this._handlePointerUpHandler);
        window.removeEventListener('pointercancel', this._handlePointerUpHandler);

        this.handle.style.cursor = 'row-resize';

        if (this.maxOffset <= 0) {
            this.handle.style.transform = 'translate3d(-50%, -50%, 0)';
        }

        // 延迟 400ms 移除 is-swiping，使小窗平滑淡出隐藏 (需确认手柄高度拉伸也已结束)
        setTimeout(() => {
            const dragManager = this.uiManager?.dragManager || this.playerCore?.dragManager;
            const isStillResizing = Boolean(dragManager && dragManager.isDraggingHandle);
            if (!this.isDragging && !this.isHandleDragging && !isStillResizing && this.container) {
                this.container.classList.remove('is-swiping');
            }
        }, 400);
    }

    /**
     * 记录手柄速度数据
     * @param {number} position - 当前手柄位置
     */
    _trackHandleVelocity(position) {
        this._updateVelocityTracker(this.handleVelocityTracker, position);
    }

    /**
     * 应用手柄惯性滚动
     */
    _applyHandleInertia() {
        if (Math.abs(this.handleVelocityTracker.currentVelocity) < 0.1) return;

        const handleContainer = this.handle.parentElement;
        if (!handleContainer) return;

        const containerWidth = handleContainer.offsetWidth;
        const handleWidth = this.handle.offsetWidth;
        const maxHandleLeft = containerWidth - handleWidth;

        // 获取当前手柄位置（像素）
        const handleRect = this.handle.getBoundingClientRect();
        const containerRect = handleContainer.getBoundingClientRect();
        const currentHandleLeft = handleRect.left - containerRect.left;

        // 计算最终位置
        const velocity = this.handleVelocityTracker.currentVelocity; // 像素/毫秒
        const deceleration = 0.002; // 减速率
        const distance = (velocity * velocity) / (2 * deceleration) * Math.sign(velocity);
        
        // 计算目标手柄位置（考虑边界）
        let targetHandleLeft = currentHandleLeft + distance;
        targetHandleLeft = Math.max(0, Math.min(targetHandleLeft, maxHandleLeft));

        // 检查最终位置是否需要吸附
        const snapPositions = [
            0,                  // 左侧
            maxHandleLeft / 2,  // 中间
            maxHandleLeft       // 右侧
        ];
        const snapThreshold = 30; // 惯性滚动的吸附阈值更大

        // 寻找最近的吸附点
        let closestSnapPos = targetHandleLeft;
        let minDistance = Number.MAX_VALUE;
        
        for (const snapPos of snapPositions) {
            const distance = Math.abs(targetHandleLeft - snapPos);
            if (distance < snapThreshold && distance < minDistance) {
                closestSnapPos = snapPos;
                minDistance = distance;
            }
        }

        // 应用吸附
        if (minDistance < Number.MAX_VALUE) {
            targetHandleLeft = closestSnapPos;
        }

        // 计算手柄位置百分比
        const targetHandleLeftPercent = (targetHandleLeft / containerWidth) * 100;
        
        // 计算对应的视频偏移量 - 反向映射
        const handleRatio = maxHandleLeft > 0 ? targetHandleLeft / maxHandleLeft : 0;
        const targetOffset = ((1 - handleRatio) * 2 * this.maxOffset) - this.maxOffset;

        // 设置过渡效果
        this.handle.style.transition = 'left 0.3s cubic-bezier(0.25, 0.46, 0.45, 0.94)';
        this.video.style.transition = 'transform 0.3s cubic-bezier(0.25, 0.46, 0.45, 0.94)';
        
        // 应用最终位置
        this.handle.style.left = `${targetHandleLeftPercent}%`;
        this.video.style.transform = `translateX(${targetOffset}px)`;
        this.offset = targetOffset;

        // 触觉反馈 (如果设备支持且吸附到某个位置)
        if (minDistance < Number.MAX_VALUE && window.navigator.vibrate) {
            window.navigator.vibrate(10);
        }

        // 重置速度追踪器
        this.handleVelocityTracker.positions = [];
        this.handleVelocityTracker.currentVelocity = 0;
    }

    /**
     * 设置视频偏移量
     * @param {number} offset - 要设置的偏移量
     * @param {boolean} animate - 是否使用动画过渡
     */
    setOffset(offset, animate = true) {
        return this._applyOffset(offset, animate);
    }

    /**
     * 重置管理器到初始状态
     * @param {boolean} animate - 是否使用动画
     * @returns {VideoSwipeManager} 当前实例，支持链式调用
     */
    reset(animate = true) {
        this.focalX = DEFAULT_FOCAL_X;
        this.focalY = DEFAULT_FOCAL_Y;
        const metrics = this._updateVideoDimensions() ? this._lastMetrics : null;
        this._applyOffset(metrics ? metrics.offsetX : 0, animate, metrics ? metrics.offsetY : 0);
        this.wasDragging = false; // 重置拖动标记
        return this;
    }

    /**
     * 更新尺寸和约束
     * @returns {VideoSwipeManager} 当前实例，支持链式调用
     */
    updateSize() {
        console.log('[VideoSwipeManager] 更新尺寸和约束');
        // 强制获取视频和容器的最新尺寸
        if (this.video && this.container) {
            // 输出诊断信息
            const videoRect = this.video.getBoundingClientRect();
            const containerRect = this.container.getBoundingClientRect();
            console.log(`[VideoSwipeManager] 视频尺寸: ${videoRect.width}x${videoRect.height}, 容器尺寸: ${containerRect.width}x${containerRect.height}`);
            
            // 更新约束
            const result = this._updateConstraints();
            console.log(`[VideoSwipeManager] 约束更新结果: ${result}, 最大偏移量: ${this.maxOffset}`);
        } else {
            console.error('[VideoSwipeManager] 视频或容器元素不存在');
        }
        return this;
    }

    /**
     * 销毁管理器并清理资源
     */
    destroy() {
        // 移除事件监听
        if (this._windowResizeHandler) {
            window.removeEventListener('resize', this._windowResizeHandler);
            window.removeEventListener('orientationchange', this._windowResizeHandler);
            this._windowResizeHandler = null;
        }

        if (this.container && this.container.classList) {
            this.container.classList.remove('is-fit-width', 'is-swiping');
        }
        const dragTarget = this.uiElements && this.uiElements.videoWrapper ? this.uiElements.videoWrapper : this.video;
        if (dragTarget) {
            dragTarget.removeEventListener('pointerdown', this._pointerDownHandler);
        }
        if (this.video) {
            this.video.style.transform = '';
            this.video.style.willChange = '';
            this.video.style.transition = '';
            this.video.style.cursor = '';
        }
        if (this.playerCore?.mediaHostElement && this.playerCore.mediaHostElement !== this.video) {
            this.playerCore.mediaHostElement.style.transform = '';
            this.playerCore.mediaHostElement.style.willChange = '';
            this.playerCore.mediaHostElement.style.transition = '';
            this.playerCore.mediaHostElement.style.cursor = '';
        }
        
        if (this.handle) {
            this.handle.removeEventListener('pointerdown', this._handlePointerDownHandler);
            window.removeEventListener('pointermove', this._handlePointerMoveHandler);
            window.removeEventListener('pointerup', this._handlePointerUpHandler);
            window.removeEventListener('pointercancel', this._handlePointerUpHandler);
            this.handle.style.willChange = '';
            this.handle.style.transition = '';
            this.handle.style.left = '';
            this.handle.style.width = '';
            this.handle.style.cursor = '';
        }
        
        // 取消可能正在进行的动画
        if (this.animation.active) {
            cancelAnimationFrame(this.animation.rafId);
            this.animation.active = false;
        }

        // 移除微缩地图 DOM
        if (this.minimap && this.minimap.parentNode) {
            this.minimap.parentNode.removeChild(this.minimap);
            this.minimap = null;
            this.minimapViewport = null;
        }

        // 重置标记
        this.wasDragging = false;
    }

    /**
     * 检查是否刚完成拖动操作
     * @param {number} threshold - 时间阈值（毫秒）
     * @returns {boolean} 是否刚完成拖动
     */
    wasRecentlyDragging(threshold = 150) {
        if (!this.wasDragging) return false;
        
        const timeSinceDragEnd = Date.now() - this.dragEndTimestamp;
        
        // 如果超过阈值，重置标记
        if (timeSinceDragEnd > threshold) {
            this.wasDragging = false;
            return false;
        }
        
        return true;
    }
} 