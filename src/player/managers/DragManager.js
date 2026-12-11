/**
 * 拖动管理器类 - 负责拖动和大小调整功能
 */
export class DragManager {
    constructor(playerCore, uiElements, uiManager = null, controlManager = null) {
        // 核心引用
        this.playerCore = playerCore;
        this.uiManager = uiManager || (playerCore ? playerCore.uiManager : null);
        this.controlManager = controlManager || (playerCore ? playerCore.controlManager : null);
        this.targetVideo = playerCore?.targetVideo;
        
        // UI元素引用
        this.uiElements = uiElements;
        this.container = uiElements.container;
        this.handle = uiElements.handle;
        
        // 拖动状态管理
        this.isDraggingHandle = false;   // 是否正在拖动句柄
        this.startX = 0;
        this.startY = 0;
        this.startWidth = 0;
        this.startHeight = 0;
        this.handleMoveHandler = null;   // 句柄移动事件处理函数
        this.handleEndHandler = null;    // 句柄释放事件处理函数
        
        // 悬浮控制面板拖拽状态管理
        this.controlButtonsContainer = null;
        this.dragHandle = null;
        this.isDraggingControlPanel = false;
        this.ctrlStartX = 0;
        this.ctrlStartY = 0;
        this.ctrlStartLeft = 0;
        this.ctrlStartTop = 0;
        this.ctrlMoveHandler = null;
        this.ctrlEndHandler = null;
    }

    setManagers(managers = {}) {
        if (managers.uiManager) this.uiManager = managers.uiManager;
        if (managers.controlManager) this.controlManager = managers.controlManager;
    }
    
    /**
     * 初始化拖动管理器
     */
    init() {
        // 设置拖动处理事件
        this.handle.addEventListener('mousedown', this.startHandleDrag.bind(this));
        this.handle.addEventListener('touchstart', this.startHandleDrag.bind(this), { passive: false });
        
        // 初始化控制面板悬浮窗拖拽
        this.initControlPanelDrag();
        
        return this;
    }
    
    updateHandlePosition() {
        // 在 Flex 布局下，手柄位置由浏览器自动流式排版，无需手动计算 top
    }
    
    startHandleDrag(e) {
        this.isDraggingHandle = true;
        this._autoHidControlsThisDrag = false;
        this._activeDetent = null;
        this.handle.classList.add('dragging');
        if (this.container) {
            this.container.classList.add('is-resizing');
        }

        const isCollapsed = !this.uiManager?.controlsVisible || (this.container && this.container.classList.contains('is-collapsed-ratio'));
        const currentVisibleHeight = this.container ? this.container.offsetHeight : 0;

        if (isCollapsed && currentVisibleHeight > 0) {
            // 用户在收缩态下拖动手柄：保持当前看到的大小状态作为基准调整，绝不瞬移跳回历史展开大小
            this.startHeight = currentVisibleHeight;
            if (this.uiManager) {
                if (this.uiManager.controlsVisible) {
                    this.uiManager.customHeightPortrait = `${currentVisibleHeight}px`;
                } else {
                    this.uiManager.customHiddenHeightPortrait = `${currentVisibleHeight}px`;
                }
                this.uiManager.isCustomResized = true;
                this.uiManager.isCustomResizedPortrait = true;
            }
            if (this.container) {
                this.container.classList.remove('is-collapsed-ratio');
                this.container.style.height = `${currentVisibleHeight}px`;
            }
        } else {
            this.startHeight = this.container ? this.container.offsetHeight : 0;
        }

        // 核心同步：拖动手柄时即时更新 SwipeManager 约束，并按需唤醒 Minimap 微缩指示器
        const swipeManager = this.uiManager?.swipeManager || this.playerCore?.swipeManager;
        if (swipeManager) {
            swipeManager._doUpdateConstraints();
            if ((swipeManager.maxOffset > 0 || swipeManager.maxOffsetY > 0) && swipeManager.container) {
                swipeManager.container.classList.add('is-swiping');
            }
        }

        // 添加震动反馈
        if (window.navigator && window.navigator.vibrate) {
            window.navigator.vibrate(5);
        }

        const touch = e.type.includes('touch');
        this.startY = touch ? e.touches[0].clientY : e.clientY;

        const moveHandler = this._handleDragMove.bind(this);
        const endHandler = this._handleDragEnd.bind(this);

        if (touch) {
            document.addEventListener('touchmove', moveHandler, { passive: false });
            document.addEventListener('touchend', endHandler);
            document.addEventListener('touchcancel', endHandler);
        } else {
            document.addEventListener('mousemove', moveHandler);
            document.addEventListener('mouseup', endHandler);
        }

        // 存储事件处理函数以便移除
        this.handleMoveHandler = moveHandler;
        this.handleEndHandler = endHandler;

        e.preventDefault();
    }

    /**
     * 手柄移动处理 (只处理Y轴)
     */
    _handleDragMove(e) {
        if (!this.isDraggingHandle) return;
        e.preventDefault();

        const touch = e.type.includes('touch');
        const currentY = touch ? e.touches[0].clientY : e.clientY;
        const deltaY = currentY - this.startY;

        // 统一从 UIManager 竖屏高度边界引擎读取上下限与安全区阈值
        const bounds = this.uiManager?.getPortraitHeightBounds?.();
        const maxAllowedHeight = bounds ? bounds.maxHeight : Math.round(window.innerHeight * 0.85);
        const minHeight = bounds
            ? bounds.minHeight
            : Math.min(parseFloat(this.container.style.minHeight) || window.innerWidth * (9 / 16), maxAllowedHeight);
        const safeAbovePanelHeight = bounds ? bounds.safeAbovePanelHeight : maxAllowedHeight;
        const naturalFitWidthHeight = bounds ? bounds.naturalFitWidthHeight : minHeight;

        const rawHeight = this.startHeight + deltaY;

        // 过线自动收起控制栏接力：在手机控制栏显示态继续向下拖拽越过控制栏上沿时，自动收起控制栏释放大屏空间
        if (
            this.uiManager &&
            !this.uiManager.isLandscape &&
            !this.uiManager.isFloatingControlPanel &&
            this.uiManager.controlsVisible &&
            !this._autoHidControlsThisDrag &&
            rawHeight > safeAbovePanelHeight + 24
        ) {
            this._autoHidControlsThisDrag = true;
            this.uiManager.hideControls(true);
            if (window.navigator && window.navigator.vibrate) {
                window.navigator.vibrate(5);
            }
        }

        // 轻磁吸停靠点（±10px）：控制面板上沿贴合线 / 满宽无裁切自然高度 / 隐藏态大屏沉浸高度
        let targetHeight = rawHeight;
        const detents = [];
        if (this.uiManager && !this.uiManager.isLandscape && !this.uiManager.isFloatingControlPanel) {
            detents.push({ key: 'safe-above-panel', value: safeAbovePanelHeight });
            const hiddenImmersive = bounds?.hiddenImmersiveHeight;
            if (
                !this.uiManager.controlsVisible &&
                bounds?.isStrictPortraitVideo &&
                hiddenImmersive >= minHeight + 16 &&
                hiddenImmersive <= maxAllowedHeight - 16
            ) {
                detents.push({ key: 'hidden-immersive', value: hiddenImmersive });
            }
        }
        if (naturalFitWidthHeight >= minHeight + 16 && naturalFitWidthHeight <= maxAllowedHeight - 16) {
            detents.push({ key: 'natural-fit-width', value: naturalFitWidthHeight });
        }

        let matchedDetent = null;
        let bestDist = 11;
        for (const d of detents) {
            const dist = Math.abs(rawHeight - d.value);
            if (dist <= 10 && dist < bestDist) {
                bestDist = dist;
                matchedDetent = d;
            }
        }
        if (matchedDetent) {
            targetHeight = matchedDetent.value;
            if (this._activeDetent !== matchedDetent.key) {
                this._activeDetent = matchedDetent.key;
                if (window.navigator && window.navigator.vibrate) {
                    window.navigator.vibrate(8);
                }
            }
        } else {
            this._activeDetent = null;
        }

        const newHeight = Math.min(Math.max(minHeight, targetHeight), maxAllowedHeight);
        this.container.style.height = newHeight + 'px';

        // 标记用户手动调整了高度，防止被 resize 事件重置，同时区分控制栏显隐两态保存
        if (this.uiManager) {
            this.uiManager.isCustomResized = true;
            this.uiManager.isCustomResizedPortrait = true;
            if (!this.uiManager.isLandscape) {
                if (!this.uiManager.controlsVisible) {
                    this.uiManager.customHiddenHeightPortrait = newHeight + 'px';
                    if (bounds?.isStrictPortraitVideo) {
                        this.uiManager.portraitHiddenSubState = newHeight > safeAbovePanelHeight ? 'immersive' : 'comments';
                    }
                    if (this.uiManager.customHeightPortrait) {
                        const existing = parseFloat(this.uiManager.customHeightPortrait);
                        if (!isNaN(existing) && existing > safeAbovePanelHeight) {
                            this.uiManager.customHeightPortrait = safeAbovePanelHeight + 'px';
                        }
                    }
                } else {
                    this.uiManager.customHeightPortrait = newHeight + 'px';
                }
            } else {
                this.uiManager.customHeightLandscape = newHeight + 'px';
            }
            this.uiManager.syncCommentsPeekState?.(newHeight);
        }

        // 随着手柄垂直拉伸高度，视频有效渲染尺寸动态发生变化，即时同步 SwipeManager 双轴几何约束并刷新 Minimap
        const swipeManager = this.uiManager?.swipeManager || this.playerCore?.swipeManager;
        if (swipeManager) {
            swipeManager._doUpdateConstraints();
            if (swipeManager.container) {
                if (swipeManager.maxOffset > 0 || swipeManager.maxOffsetY > 0) {
                    swipeManager.container.classList.add('is-swiping');
                    swipeManager._updateMinimapViewport();
                } else {
                    swipeManager.container.classList.remove('is-swiping');
                }
            }
        }

        // updateHandlePosition会被ResizeObserver自动调用
     }

    /**
     * 手柄拖动结束
     */
    _handleDragEnd(e) {
        if (!this.isDraggingHandle) return;
        this.isDraggingHandle = false;
        this._autoHidControlsThisDrag = false;
        this._activeDetent = null;
        this.handle.classList.remove('dragging');
        if (this.container) {
            this.container.classList.remove('is-resizing');
        }

        // 移除监听器
        document.removeEventListener('touchmove', this.handleMoveHandler);
        document.removeEventListener('touchend', this.handleEndHandler);
        document.removeEventListener('touchcancel', this.handleEndHandler);
        document.removeEventListener('mousemove', this.handleMoveHandler);
        document.removeEventListener('mouseup', this.handleEndHandler);

        // 清理存储的引用
        this.handleMoveHandler = null;
        this.handleEndHandler = null;

        const subMgr = this.uiManager?.managers?.subtitleManager || this.uiManager?.controlManager?.subtitleManager;
        subMgr?._syncOverlayGeometry?.();

        // 拖动结束：平滑淡出 Minimap
        const swipeManager = this.uiManager?.swipeManager || this.playerCore?.swipeManager;
        if (swipeManager && swipeManager.container) {
            setTimeout(() => {
                if (!this.isDraggingHandle && !swipeManager.isDragging && !swipeManager.isHandleDragging) {
                    swipeManager.container.classList.remove('is-swiping');
                }
            }, 600);
        }

        if (e.type.startsWith('touch')) {
            e.preventDefault();
        }
    }



    /**
     * 初始化悬浮控制面板拖拽逻辑
     */
    initControlPanelDrag() {
        // 等待一小段时间以确保 controlManager 已经完全创建了 DOM 结构
        setTimeout(() => {
            if (!this.controlManager) return;
            
            this.controlButtonsContainer = this.controlManager.controlButtonsContainer;
            this.dragHandle = this.controlManager.dragHandle;
            
            if (!this.controlButtonsContainer || !this.dragHandle) return;
            
            // 绑定拖拽事件
            this.dragHandle.addEventListener('mousedown', this.startControlPanelDrag.bind(this));
            this.dragHandle.addEventListener('touchstart', this.startControlPanelDrag.bind(this), { passive: false });
            
            // 双击句柄重置位置
            this.dragHandle.addEventListener('dblclick', this.resetControlPanelPosition.bind(this));
            
            // 如果处于悬浮控制面板模式下，尝试恢复已记忆的位置
            if (this.uiManager && this.uiManager.isFloatingControlPanel) {
                this.restoreControlPanelPosition();
            }
        }, 100);
    }
    
    /**
     * 开始拖动悬浮控制面板
     */
    startControlPanelDrag(e) {
        // 仅在悬浮控制面板模式下允许拖拽定位
        if (!this.uiManager || !this.uiManager.isFloatingControlPanel) {
            return;
        }
        
        // 仅允许鼠标左键拖拽
        if (e.type === 'mousedown' && e.button !== 0) return;
        
        this.isDraggingControlPanel = true;
        this.controlButtonsContainer.classList.add('dragging');
        
        // 拖动开始时，清除 docking 状态以保证平滑过渡
        this.updateDockedState(null, false);
        
        const touch = e.type.includes('touch');
        this.ctrlStartX = touch ? e.touches[0].clientX : e.clientX;
        this.ctrlStartY = touch ? e.touches[0].clientY : e.clientY;
        
        // 获取当前悬浮窗的位置
        const rect = this.controlButtonsContainer.getBoundingClientRect();
        this.ctrlStartLeft = rect.left;
        this.ctrlStartTop = rect.top;
        
        const moveHandler = this._handleControlPanelMove.bind(this);
        const endHandler = this._handleControlPanelEnd.bind(this);
        
        if (touch) {
            document.addEventListener('touchmove', moveHandler, { passive: false });
            document.addEventListener('touchend', endHandler);
            document.addEventListener('touchcancel', endHandler);
        } else {
            document.addEventListener('mousemove', moveHandler);
            document.addEventListener('mouseup', endHandler);
        }
        
        this.ctrlMoveHandler = moveHandler;
        this.ctrlEndHandler = endHandler;
        
        e.preventDefault();
        e.stopPropagation();
    }
    
    /**
     * 控制面板拖拽移动
     */
    _handleControlPanelMove(e) {
        if (!this.isDraggingControlPanel) return;
        e.preventDefault();
        
        const touch = e.type.includes('touch');
        const currentX = touch ? e.touches[0].clientX : e.clientX;
        const currentY = touch ? e.touches[0].clientY : e.clientY;
        
        const deltaX = currentX - this.ctrlStartX;
        const deltaY = currentY - this.ctrlStartY;
        
        let newLeft = this.ctrlStartLeft + deltaX;
        let newTop = this.ctrlStartTop + deltaY;
        
        // 边界限制，确保控制栏留在安全可视区域内（考虑 16px 安全边距和 44px 顶部栏）
        const rect = this.controlButtonsContainer.getBoundingClientRect();
        const margin = 16;
        const headerHeight = 44;
        
        const minLeft = margin;
        const maxLeft = window.innerWidth - rect.width - margin;
        const minTop = headerHeight + margin;
        const maxTop = window.innerHeight - rect.height - margin;
        
        // 允许拖动时微弱溢出安全区，以获得更好的拖拽弹性手感
        newLeft = Math.max(minLeft - 10, Math.min(newLeft, maxLeft + 10));
        newTop = Math.max(minTop - 10, Math.min(newTop, maxTop + 10));
        
        this.controlButtonsContainer.style.left = newLeft + 'px';
        this.controlButtonsContainer.style.top = newTop + 'px';
        this.controlButtonsContainer.style.bottom = 'auto';
        this.controlButtonsContainer.style.right = 'auto';
        this.controlButtonsContainer.style.transform = 'none';
    }
    
    /**
     * 控制面板拖拽结束 (带有吸附定位算法)
     */
    _handleControlPanelEnd(e) {
        if (!this.isDraggingControlPanel) return;
        this.isDraggingControlPanel = false;
        this.controlButtonsContainer.classList.remove('dragging');
        
        const touch = e.type.startsWith('touch');
        if (touch) {
            document.removeEventListener('touchmove', this.ctrlMoveHandler);
            document.removeEventListener('touchend', this.ctrlEndHandler);
            document.removeEventListener('touchcancel', this.ctrlEndHandler);
        } else {
            document.removeEventListener('mousemove', this.ctrlMoveHandler);
            document.removeEventListener('mouseup', this.ctrlEndHandler);
        }
        
        this.ctrlMoveHandler = null;
        this.ctrlEndHandler = null;
        
        // 获取释放时的最终坐标
        const rect = this.controlButtonsContainer.getBoundingClientRect();
        const w = rect.width;
        const h = rect.height;
        const W = window.innerWidth;
        const H = window.innerHeight;
        const margin = 16;
        const headerHeight = 44;
        
        let targetX = rect.left;
        let targetY = rect.top;
        
        // 8 个吸附锚点：4个角落、上下左右居中位置
        const anchors = [
            { name: 'TL', x: margin, y: headerHeight + margin },
            { name: 'TC', x: (W - w) / 2, y: headerHeight + margin },
            { name: 'TR', x: W - w - margin, y: headerHeight + margin },
            
            { name: 'LC', x: margin, y: (H - h) / 2 },
            { name: 'RC', x: W - w - margin, y: (H - h) / 2 },
            
            { name: 'BL', x: margin, y: H - h - margin },
            { name: 'BC', x: (W - w) / 2, y: H - h - margin },
            { name: 'BR', x: W - w - margin, y: H - h - margin }
        ];
        
        // 寻找距离最近的吸附锚点
        let closestAnchor = anchors[0];
        let minDist = Math.hypot(targetX - closestAnchor.x, targetY - closestAnchor.y);
        
        for (let i = 1; i < anchors.length; i++) {
            const dist = Math.hypot(targetX - anchors[i].x, targetY - anchors[i].y);
            if (dist < minDist) {
                minDist = dist;
                closestAnchor = anchors[i];
            }
        }
        
        // 磁性吸附半径为 90px，超过半径则不吸附，让用户可放在任意位置；否则吸附到最邻近锚点
        const snapRadius = 90;
        let didSnap = false;
        
        if (minDist < snapRadius) {
            targetX = closestAnchor.x;
            targetY = closestAnchor.y;
            didSnap = true;
        } else {
            // 如未吸附，也需要强制约束在安全区边界内
            const minLeft = margin;
            const maxLeft = W - w - margin;
            const minTop = headerHeight + margin;
            const maxTop = H - h - margin;
            targetX = Math.max(minLeft, Math.min(targetX, maxLeft));
            targetY = Math.max(minTop, Math.min(targetY, maxTop));
        }
        
        // 如果触发了吸附，使用平滑的过渡动画吸附归位
        if (didSnap) {
            // 触觉反馈 (如设备支持)
            if (window.navigator.vibrate) {
                window.navigator.vibrate(10);
            }
            
            // 临时添加过渡动画样式
            this.controlButtonsContainer.style.transition = 'left 0.25s cubic-bezier(0.25, 1, 0.5, 1), top 0.25s cubic-bezier(0.25, 1, 0.5, 1), opacity 0.3s ease, transform 0.3s ease';
            this.controlButtonsContainer.style.left = targetX + 'px';
            this.controlButtonsContainer.style.top = targetY + 'px';
            
            // 过渡完成后清除临时过渡样式，恢复到原始状态（避免下次拖动时出现卡顿）
            setTimeout(() => {
                if (this.controlButtonsContainer) {
                    this.controlButtonsContainer.style.transition = '';
                }
            }, 260);
        } else {
            this.controlButtonsContainer.style.left = targetX + 'px';
            this.controlButtonsContainer.style.top = targetY + 'px';
        }
        
        // 将坐标及吸附信息存储到 localStorage
        const position = {
            left: targetX,
            top: targetY,
            anchorName: didSnap ? closestAnchor.name : null,
            didSnap: didSnap
        };
        const key = this.getControlPanelStorageKey();
        localStorage.setItem(key, JSON.stringify(position));
        localStorage.setItem('tm-control-panel-pos', JSON.stringify(position));
        
        // 更新 docking 状态
        this.updateDockedState(didSnap ? closestAnchor.name : null, didSnap);
        
        if (touch) {
            e.preventDefault();
        }
        e.stopPropagation();
    }

    /**
     * 获取当前屏幕方向对应的位置存储键
     */
    getControlPanelStorageKey() {
        const isLandscape = this.uiManager ? this.uiManager.isLandscape : (window.innerWidth > window.innerHeight);
        return isLandscape ? 'tm-control-panel-pos-landscape' : 'tm-control-panel-pos-portrait';
    }
    
    /**
     * 恢复控制面板已存储的位置
     */
    restoreControlPanelPosition() {
        if (!this.controlButtonsContainer) return;
        
        // 如果当前非悬浮控制面板模式（例如手机竖屏下），则直接清理所有行内样式以将控制权交还给 CSS
        if (this.uiManager && !this.uiManager.isFloatingControlPanel) {
            this.clearControlPanelInlineStyles();
            return;
        }
        
        const key = this.getControlPanelStorageKey();
        let saved = localStorage.getItem(key);
        if (!saved) {
            saved = localStorage.getItem('tm-control-panel-pos');
        }
        if (saved) {
            try {
                const savedData = JSON.parse(saved);
                let left = savedData.left;
                let top = savedData.top;
                const anchorName = savedData.anchorName;
                const didSnap = savedData.didSnap;
                
                // 边界安全性验证 (考虑安全间距和顶部标题栏)
                const rect = this.controlButtonsContainer.getBoundingClientRect();
                const w = rect.width || 348;
                const h = rect.height || 180;
                const W = window.innerWidth;
                const H = window.innerHeight;
                const margin = 16;
                const headerHeight = 44;
                
                if (didSnap && anchorName) {
                    // 重新计算吸附位置以适应当前窗口尺寸
                    const anchors = {
                        'TL': { x: margin, y: headerHeight + margin },
                        'TC': { x: (W - w) / 2, y: headerHeight + margin },
                        'TR': { x: W - w - margin, y: headerHeight + margin },
                        'LC': { x: margin, y: (H - h) / 2 },
                        'RC': { x: W - w - margin, y: (H - h) / 2 },
                        'BL': { x: margin, y: H - h - margin },
                        'BC': { x: (W - w) / 2, y: H - h - margin },
                        'BR': { x: W - w - margin, y: H - h - margin }
                    };
                    if (anchors[anchorName]) {
                        left = anchors[anchorName].x;
                        top = anchors[anchorName].y;
                    }
                }
                
                const minLeft = margin;
                const maxLeft = W - w - margin;
                const minTop = headerHeight + margin;
                const maxTop = H - h - margin;
                
                const finalLeft = Math.max(minLeft, Math.min(left, maxLeft));
                const finalTop = Math.max(minTop, Math.min(top, maxTop));
                
                this.controlButtonsContainer.style.left = finalLeft + 'px';
                this.controlButtonsContainer.style.top = finalTop + 'px';
                this.controlButtonsContainer.style.bottom = 'auto';
                this.controlButtonsContainer.style.right = 'auto';
                this.controlButtonsContainer.style.transform = 'none';
                
                // 更新 docking 状态 (若判定为侧栏吸附，会在内部清空行内定位样式)
                this.updateDockedState(anchorName, didSnap);
                return;
            } catch (err) {
                console.error('[DragManager] 恢复控制面板位置出错:', err);
            }
        }
        
        // 默认无存储位置时：
        // 若处于 PC 大屏横屏分栏模式，默认直接吸附嵌入在侧边栏底端
        const isPC = window.innerWidth >= 930 && window.matchMedia('(orientation: landscape)').matches;
        if (isPC) {
            const playerContainer = this.controlButtonsContainer.closest('.tm-player-container');
            const isSidebarHidden = playerContainer?.classList.contains('tm-sidebar-hidden');
            if (!isSidebarHidden) {
                const sidebarPosition = this.playerCore?.options?.playerState?.settings?.sidebarPosition || 'right';
                const defaultAnchor = sidebarPosition === 'left' ? 'BL' : 'BR';
                this.updateDockedState(defaultAnchor, true);
                return;
            }
        }
        this.clearControlPanelInlineStyles();
    }
    
    /**
     * 更新控制栏吸附在评论区侧栏时的排版状态
     */
    updateDockedState(anchorName, didSnap) {
        if (!this.controlButtonsContainer) return;
        
        // 确保只在 PC 宽屏及大屏设备自适应环境下应用（min-width: 930px 且 landscape）
        const isPC = window.innerWidth >= 930 && window.matchMedia('(orientation: landscape)').matches;
        
        const playerContainer = this.controlButtonsContainer.closest('.tm-player-container');
        if (!playerContainer) return;
        
        // 移除之前的类
        playerContainer.classList.remove(
            'tm-controls-docked-tr', 'tm-controls-docked-br',
            'tm-controls-docked-tl', 'tm-controls-docked-bl'
        );
        
        // 检查评论区侧边栏是否被隐藏了
        const isSidebarHidden = playerContainer.classList.contains('tm-sidebar-hidden');
        const sidebarPosition = this.playerCore.options.playerState ? this.playerCore.options.playerState.settings.sidebarPosition : 'right';
        
        // 判定吸附是否属于 docked (侧边栏吸附)
        const isRightDock = sidebarPosition === 'right' && (anchorName === 'TR' || anchorName === 'BR');
        const isLeftDock = sidebarPosition === 'left' && (anchorName === 'TL' || anchorName === 'BL');
        const isDocked = isPC && didSnap && (isRightDock || isLeftDock) && !isSidebarHidden;
        
        if (isDocked) {
            // 一旦吸附停靠，彻底清空行内绝对像素定位，交由 CSS docked 规则实现 100% 满铺贴合
            this.controlButtonsContainer.style.left = '';
            this.controlButtonsContainer.style.top = '';
            this.controlButtonsContainer.style.bottom = '';
            this.controlButtonsContainer.style.right = '';
            this.controlButtonsContainer.style.transform = '';

            const rect = this.controlButtonsContainer.getBoundingClientRect();
            const h = rect.height || 220;
            // 停靠后100%填满无边距，因此间距仅为控制面板高度本身
            playerContainer.style.setProperty('--docked-controls-height', h + 'px');
            playerContainer.classList.add(`tm-controls-docked-${anchorName.toLowerCase()}`);
        } else {
            playerContainer.style.removeProperty('--docked-controls-height');
        }
    }
    
    /**
     * 重新应用当前的吸附排版状态
     */
    reapplyDockedState() {
        const key = this.getControlPanelStorageKey();
        let saved = localStorage.getItem(key);
        if (!saved) {
            saved = localStorage.getItem('tm-control-panel-pos');
        }
        if (saved) {
            try {
                const savedData = JSON.parse(saved);
                if (savedData.didSnap && savedData.anchorName) {
                    this.updateDockedState(savedData.anchorName, savedData.didSnap);
                    return;
                }
            } catch (e) {
                console.error('[DragManager] 重新应用吸附排版状态出错:', e);
            }
        }
        
        // 若无保存记录，但在 PC 大屏横屏模式下，默认应用侧边栏底端吸附
        const isPC = window.innerWidth >= 930 && window.matchMedia('(orientation: landscape)').matches;
        if (isPC) {
            const playerContainer = this.controlButtonsContainer ? this.controlButtonsContainer.closest('.tm-player-container') : null;
            const isSidebarHidden = playerContainer?.classList.contains('tm-sidebar-hidden');
            if (!isSidebarHidden) {
                const sidebarPosition = this.playerCore?.options?.playerState?.settings?.sidebarPosition || 'right';
                const defaultAnchor = sidebarPosition === 'left' ? 'BL' : 'BR';
                this.updateDockedState(defaultAnchor, true);
                return;
            }
        }
        this.updateDockedState(null, false);
    }
    
    /**
     * 清理行内样式以将控制权交还给 CSS (常在切出 PC 横屏时调用)
     */
    clearControlPanelInlineStyles() {
        if (!this.controlButtonsContainer) return;
        
        this.controlButtonsContainer.style.left = '';
        this.controlButtonsContainer.style.top = '';
        this.controlButtonsContainer.style.bottom = '';
        this.controlButtonsContainer.style.right = '';
        this.controlButtonsContainer.style.transform = '';
        
        // 清理 docking 状态
        this.updateDockedState(null, false);
    }
    
    /**
     * 重置控制面板位置且清空 localStorage
     */
    resetControlPanelPosition() {
        localStorage.removeItem('tm-control-panel-pos');
        localStorage.removeItem('tm-control-panel-pos-portrait');
        localStorage.removeItem('tm-control-panel-pos-landscape');
        this.clearControlPanelInlineStyles();
        
        const isPC = window.innerWidth >= 930 && window.matchMedia('(orientation: landscape)').matches;
        if (isPC) {
            const sidebarPosition = this.playerCore?.options?.playerState?.settings?.sidebarPosition || 'right';
            const defaultAnchor = sidebarPosition === 'left' ? 'BL' : 'BR';
            this.updateDockedState(defaultAnchor, true);
        }
        console.log('[DragManager] 悬浮窗位置已重置并恢复默认侧边栏停靠');
    }
} 