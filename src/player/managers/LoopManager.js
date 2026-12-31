import { getRandomCapsuleColor } from './tagTaxonomy.js';
import { formatTimeWithHours, getValue, setValue, Toast, playTapSound, isImeConfirmEnter } from '../../utils/index.js';
import { getVideoCodeFromUrl, cleanAvCode } from '../../utils/videoCode.js';
import { __, _f } from '../../constants/i18n.js';
import { LOOP_INTERVAL, CLOSE_LINE } from '../../constants/icons.js';
import { telemetry } from '../../telemetry/index.js';
import { MarkerBottomSheet } from './MarkerBottomSheet.js';
import { ClipDownloadPopover } from '../clips/ClipDownloadPopover.js';
import { SyncManager } from '../../sync/index.js';
import { UISurfaceMachine, SURFACE_TYPES, bindActionWithoutBlurShift } from '../state/UISurfaceMachine.js';
import {
    CAPSULE_STATES,
    evaluateCapsuleStates,
    evaluateDraftCapsuleState,
    applyCapsuleStateClasses,
    isHighlightTabWithinWindow
} from './capsuleStateMachine.js';
import {
    capturePendingSharedCapsules,
    consumeSharedCapsulesHandoff,
    dismissSharedCapsulesSession,
    clearSharedCapsulesHashFromUrl,
    isSharedCapsuleDuplicate,
    isVideoCodeMismatch,
    hasDeepLinkEnabled
} from './sharedCapsules.js';

/**
 * LoopManager — Tab-Style Marker & AB Loop controller
 */
export class LoopManager {
    constructor(playerCore, uiElements, controlManager = null) {
        this.playerCore = playerCore;
        this.controlManager = controlManager || (playerCore ? playerCore.controlManager : null);
        this.targetVideo = playerCore?.targetVideo;
        this.uiElements = uiElements;

        // Progress bar markers (unchanged)
        this.loopStartMarker = null;
        this.loopEndMarker = null;
        this.loopRangeElement = null;

        // Tab bar DOM refs
        this.sharedPreviewBar = null;
        this.tabScrollContainer = null;
        this.tabAddBtn = null;
        this.progressMarkersContainer = null;

        // State
        this.tabs = [];             // Array<{id, type, startTime, endTime?, comment}>
        this.sharedPreviewSession = null;
        this.viewScope = 'personal'; // 'shared' | 'personal'
        this._initialDeepLinkTargetTime = null;
        this._pendingSharedToast = null;
        this.activeTabId = null;    // Currently looping/highlighted tab
        this.draftTab = null;       // In-progress draft
        this.loopActive = false;
        this.loopStartTime = null;
        this.loopEndTime = null;

        // Long-press state
        this._longPressTimer = null;
        this._longPressTriggered = false;
        this._suppressPillClickUntil = 0;
        this.clipPopover = null;

        // Storage
        this.videoCode = '';
        this.storageKey = null;

        // Bottom sheet component
        this.bottomSheet = new MarkerBottomSheet(this);

        this.editingTabId = null;   // ID of the tab currently being edited inline
        this.editingTabCopy = null; // Copy of the tab data being edited inline
        this._durationFallbackBound = null;
        this._capsuleStates = new Map();
        this._primaryProximityTabId = null;
        this._lastAutoCenteredTabId = null;
        this._isSeekingHighlightTab = false;
        this._seekHighlightReleaseTimer = null;
        this._onVideoSeekedBound = null;
        this._onDurationChangeBound = null;
        this._onLoadedMetaBound = null;
        this._hasUrlDeepLink = false;

        this.tabColors = [
            '200, 100%, 55%', // Sky Blue
            '145, 80%, 48%', // Emerald Green
            '260, 85%, 62%',  // Purple-Indigo
            '15, 95%, 58%',   // Vibrant Coral
            '330, 90%, 60%',  // Rose Pink
            '170, 85%, 42%'   // Mint/Teal
        ];

        // Bound handlers
        this._handleLoopTimeUpdate = this._handleLoopTimeUpdate.bind(this);
        this._handleOutsideClickForEdit = this._handleOutsideClickForEdit.bind(this);
    }

    get _sheetOverlay() {
        return this.bottomSheet._sheetOverlay;
    }
    set _sheetOverlay(v) {
        this.bottomSheet._sheetOverlay = v;
    }
    get _sheetPanel() {
        return this.bottomSheet._sheetPanel;
    }
    set _sheetPanel(v) {
        this.bottomSheet._sheetPanel = v;
    }
    get _sheetList() {
        return this.bottomSheet._sheetList;
    }
    set _sheetList(v) {
        this.bottomSheet._sheetList = v;
    }
    get _sheetCountBadge() {
        return this.bottomSheet._sheetCountBadge;
    }
    set _sheetCountBadge(v) {
        this.bottomSheet._sheetCountBadge = v;
    }

    setControlManager(controlManager) {
        this.controlManager = controlManager;
    }

    _resolveVideoCode() {
        const raw =
            this.playerCore?.getVideoCode?.() ||
            this.controlManager?.commentPanel?.videoCode ||
            this.playerCore?.options?.videoCode ||
            getVideoCodeFromUrl(this.targetVideo) ||
            getVideoCodeFromUrl();
        return cleanAvCode(raw) || '';
    }

    /**
     * Initialize with DOM refs from ControlManager
     */
    init(elements) {
        this.loopStartMarker = elements.loopStartMarker;
        this.loopEndMarker = elements.loopEndMarker;
        this.loopRangeElement = elements.loopRangeElement;
        this.progressMarkersContainer = elements.progressMarkersContainer;
        this.sharedPreviewBar = elements.sharedPreviewBar || null;
        this.tabScrollContainer = elements.tabScrollContainer;
        this.tabAddBtn = elements.tabAddBtn;

        // Resolve storage key from unified video code resolver
        const videoCode = this._resolveVideoCode();
        this.videoCode = videoCode;
        this.storageKey = videoCode ? `tabs_${videoCode}` : null;

        // Load saved tabs
        this._loadTabs();
        this.checkAndLoadDeepLinkCapsules();

        // Initialize empty draft tab
        this._resetDraftTab();

        // Render tab bar
        this.renderTabs();

        // Bind Twin-Action Capsule events (快速打点 + 列表管理一体化胶囊)
        if (this.tabAddBtn) {
            const plusBtn = this.tabAddBtn.querySelector('.tm-tab-capsule-plus');
            if (plusBtn) {
                plusBtn.addEventListener('click', (e) => {
                    e.stopPropagation();
                    if (this.targetVideo) {
                        if (this.viewScope === 'shared') {
                            this.viewScope = 'personal';
                        }
                        this.draftTab.startTime = this.targetVideo.currentTime;
                        this.draftTab.color = this._allocateDraftColor();
                        this.renderTabs();
                        Toast(_f('loopMarkedCurrent', { time: formatTimeWithHours(this.targetVideo.currentTime) }), 'info');
                        if (window.navigator && window.navigator.vibrate) {
                            window.navigator.vibrate(5);
                        }
                        setTimeout(() => {
                            const selector = '.tm-draft-pill';
                            const el = this.tabScrollContainer?.querySelector(selector);
                            if (el) this._scrollToCenterPill(el, true);
                        }, 50);
                    }
                });
            }

            const listBtn = this.tabAddBtn.querySelector('.tm-tab-capsule-list');
            if (listBtn) {
                listBtn.addEventListener('click', (e) => {
                    e.stopPropagation();
                    this._toggleBottomSheet();
                });
            }

            // 兜底点击胶囊整体边框区域触发列表打开
            this.tabAddBtn.addEventListener('click', (e) => {
                if (e.target.closest('.tm-tab-capsule-plus')) return;
                e.stopPropagation();
                this._toggleBottomSheet();
            });
        }

        // PC 端鼠标滚轮横向平滑阻尼动力学滚动 (Momentum Smooth Wheel)
        if (this.tabScrollContainer) {
            let wheelTarget = null;
            let wheelRafId = null;

            const animateScroll = () => {
                if (!this.tabScrollContainer || wheelTarget === null) return;
                const current = this.tabScrollContainer.scrollLeft;
                const diff = wheelTarget - current;
                if (Math.abs(diff) < 0.5) {
                    this.tabScrollContainer.scrollLeft = wheelTarget;
                    wheelTarget = null;
                    wheelRafId = null;
                    return;
                }
                this.tabScrollContainer.scrollLeft = current + diff * 0.28;
                wheelRafId = requestAnimationFrame(animateScroll);
            };

            this.tabScrollContainer.addEventListener('wheel', (e) => {
                const delta = e.deltaY || e.deltaX;
                if (delta !== 0) {
                    e.preventDefault();
                    this._isUserInteractingWithTabs = true;
                    if (wheelTarget === null) {
                        wheelTarget = this.tabScrollContainer.scrollLeft;
                    }
                    const maxScroll = Math.max(0, this.tabScrollContainer.scrollWidth - this.tabScrollContainer.clientWidth);
                    wheelTarget = Math.max(0, Math.min(maxScroll, wheelTarget + delta * 1.1));
                    if (!wheelRafId) {
                        wheelRafId = requestAnimationFrame(animateScroll);
                    }
                    if (this._userScrollTimer) clearTimeout(this._userScrollTimer);
                    this._userScrollTimer = setTimeout(() => {
                        this._isUserInteractingWithTabs = false;
                    }, 600);
                }
            }, { passive: false });

            // 触控与鼠标拖拽滑动强化支持 (确保移动端触控滑动与 PC 拖拽 100% 灵敏顺畅)
            let isDown = false;
            let startX = 0;
            let startClientX = 0;
            let startClientY = 0;
            let startedOnActiveLoop = false;
            let scrollLeftStart = 0;
            let hasDragged = false;

            this.tabScrollContainer.addEventListener('touchstart', () => {
                this._isUserInteractingWithTabs = true;
                if (this._userScrollTimer) clearTimeout(this._userScrollTimer);
            }, { passive: true });

            this.tabScrollContainer.addEventListener('touchmove', () => {
                this._isUserInteractingWithTabs = true;
            }, { passive: true });

            this.tabScrollContainer.addEventListener('touchend', () => {
                if (this._userScrollTimer) clearTimeout(this._userScrollTimer);
                this._userScrollTimer = setTimeout(() => {
                    this._isUserInteractingWithTabs = false;
                }, 3000);
            }, { passive: true });

            this.tabScrollContainer.addEventListener('mousedown', (e) => {
                if (e.button !== 0) return;
                isDown = true;
                hasDragged = false;
                startX = e.pageX - this.tabScrollContainer.offsetLeft;
                startClientX = e.clientX;
                startClientY = e.clientY;
                startedOnActiveLoop = Boolean(e.target?.closest?.('.tm-tab-pill.is-looping'));
                scrollLeftStart = this.tabScrollContainer.scrollLeft;
                this._isUserInteractingWithTabs = true;
                if (this._userScrollTimer) clearTimeout(this._userScrollTimer);
            });

            this._onWindowMouseMoveBound = (e) => {
                if (!isDown || !this.tabScrollContainer) return;
                if (startedOnActiveLoop) {
                    const dy = e.clientY - startClientY;
                    const dx = Math.abs(e.clientX - startClientX);
                    if (dy > 8 && dy > dx * 1.15) {
                        isDown = false;
                        return;
                    }
                }
                const x = e.pageX - this.tabScrollContainer.offsetLeft;
                const walk = (x - startX) * 1.2;
                if (Math.abs(walk) > 4) {
                    hasDragged = true;
                }
                this.tabScrollContainer.scrollLeft = scrollLeftStart - walk;
            };
            window.addEventListener('mousemove', this._onWindowMouseMoveBound, { passive: true });

            this._onWindowMouseUpBound = () => {
                if (!isDown) return;
                isDown = false;
                if (this._userScrollTimer) clearTimeout(this._userScrollTimer);
                this._userScrollTimer = setTimeout(() => {
                    this._isUserInteractingWithTabs = false;
                }, 1500);
            };
            window.addEventListener('mouseup', this._onWindowMouseUpBound, { passive: true });

            this.tabScrollContainer.addEventListener('click', (e) => {
                if (hasDragged) {
                    e.stopPropagation();
                    e.preventDefault();
                    hasDragged = false;
                }
            }, true);
        }

        // 监听视频进度：胶囊完整状态机评估、邻近高亮与按主焦点切换自动居中
        if (this.targetVideo) {
            this._onVideoTimeUpdateBound = () => this._handleVideoTimeUpdate();
            this.targetVideo.addEventListener('timeupdate', this._onVideoTimeUpdateBound);

            this._onVideoSeekedBound = () => {
                this._isSeekingHighlightTab = false;
                if (this._seekHighlightReleaseTimer) {
                    clearTimeout(this._seekHighlightReleaseTimer);
                    this._seekHighlightReleaseTimer = null;
                }
                this.syncProximityState({ forceCenter: false });
            };
            this.targetVideo.addEventListener('seeked', this._onVideoSeekedBound);
        }

        // Bind swipe-up gesture on tab row
        this._bindSwipeUpGesture();

        // Listen for metadata or duration change to render markers
        if (this.targetVideo) {
            this._onDurationChangeBound = () => {
                this.renderProgressMarkers();
                this.syncProximityState({ skipAutoCenter: true });
            };
            this._onLoadedMetaBound = () => {
                if (!this.storageKey) {
                    const refreshed = this._resolveVideoCode();
                    if (refreshed) {
                        this.videoCode = refreshed;
                        this.storageKey = `tabs_${refreshed}`;
                        this._loadTabs();
                        if (this.hasActiveSharedPreview()) {
                            this.sharedPreviewSession.isCodeMismatch = isVideoCodeMismatch(
                                this.sharedPreviewSession.videoCode,
                                refreshed
                            );
                            if (this.getUnsavedSharedCapsulesCount() === 0) {
                                dismissSharedCapsulesSession();
                                this.sharedPreviewSession = null;
                                this.viewScope = 'personal';
                            }
                        }
                        this.renderTabs();
                    }
                }
                this.renderProgressMarkers();
                this.syncProximityState({ skipAutoCenter: true });
            };
            this.targetVideo.addEventListener('durationchange', this._onDurationChangeBound);
            this.targetVideo.addEventListener('loadedmetadata', this._onLoadedMetaBound);
        }

        // 监听多端云同步落盘与错位番号迁移事件，实时无感刷新当前视频的打点与高光片段
        this._onSyncAppliedBound = () => {
            this._loadTabs();
            if (this.hasActiveSharedPreview() && this.getUnsavedSharedCapsulesCount() === 0) {
                dismissSharedCapsulesSession();
                this.sharedPreviewSession = null;
                this.viewScope = 'personal';
            }
            this.renderTabs();
            if (this.bottomSheet) {
                this.bottomSheet.updateBottomSheet();
            }
        };
        window.addEventListener('mp_sync_applied', this._onSyncAppliedBound);
        window.addEventListener('mp_avcode_migrated', this._onSyncAppliedBound);

        this._onSharedCapsulesArrivedBound = () => this._handleIncomingSharedCapsules();
        window.addEventListener('mp_shared_capsules_arrived', this._onSharedCapsulesArrivedBound);

        // Parse URL hash for backward compatibility and multi-tabs support
        this._parseUrlHashParams();

        return this;
    }

    // =====================================================================
    //  Shared Preview Layer (Ephemeral, Zero-Pollution)
    // =====================================================================
    hasActiveSharedPreview() {
        return Boolean(
            this.sharedPreviewSession &&
            !this.sharedPreviewSession.dismissed &&
            Array.isArray(this.sharedPreviewSession.capsules) &&
            this.sharedPreviewSession.capsules.length > 0
        );
    }

    getSharedPreviewTabs() {
        return this.hasActiveSharedPreview() ? this.sharedPreviewSession.capsules : [];
    }

    getActiveTimelineTabs() {
        if (this.hasActiveSharedPreview() && this.viewScope === 'shared') {
            return this.sharedPreviewSession.capsules;
        }
        return this.tabs || [];
    }

    getUnsavedSharedCapsules() {
        return this.getSharedPreviewTabs().filter((c) => !isSharedCapsuleDuplicate(c, this.tabs, 5));
    }

    getUnsavedSharedCapsulesCount() {
        return this.getUnsavedSharedCapsules().length;
    }

    getInitialDeepLinkTargetTime() {
        return (typeof this._initialDeepLinkTargetTime === 'number' && Number.isFinite(this._initialDeepLinkTargetTime) && this._initialDeepLinkTargetTime >= 0)
            ? this._initialDeepLinkTargetTime
            : null;
    }

    getSharedPreviewPlaybackRate() {
        if (
            this.hasActiveSharedPreview() &&
            !this.sharedPreviewSession.userOverrodeSpeed &&
            typeof this.sharedPreviewSession.speed === 'number' &&
            Number.isFinite(this.sharedPreviewSession.speed)
        ) {
            return this.sharedPreviewSession.speed;
        }
        return null;
    }

    markSharedPreviewSpeedOverridden() {
        if (this.sharedPreviewSession) {
            this.sharedPreviewSession.userOverrodeSpeed = true;
        }
    }

    consumePendingSharedToast() {
        if (!this._pendingSharedToast) return;
        const { msg, duration, type } = this._pendingSharedToast;
        this._pendingSharedToast = null;
        if (msg) {
            Toast(msg, duration || 3000, type || 'info');
        }
    }

    setViewScope(scope) {
        const nextScope = (scope === 'shared' && this.hasActiveSharedPreview()) ? 'shared' : 'personal';
        if (this.viewScope === nextScope) return;

        this.controlManager?.playbackController?.stopCapsulePlayback?.(false);
        const targetTabs = nextScope === 'shared' ? this.getSharedPreviewTabs() : (this.tabs || []);
        const activeStillVisible = this.activeTabId && targetTabs.some((t) => t && t.id === this.activeTabId);
        if (!activeStillVisible) {
            if (this.loopActive) {
                this.disableLoop({ silent: true });
            }
            this.activeTabId = null;
        }

        if (nextScope === 'shared' && this.editingTabId) {
            this.editingTabId = null;
            this.editingTabCopy = null;
            document.removeEventListener('click', this._handleOutsideClickForEdit);
        }

        this.viewScope = nextScope;
        this.renderTabs();
        this.syncProximityState({ skipAutoCenter: true });
    }

    _buildPersonalTabFromShared(sharedTab, now = Date.now()) {
        const startTime = Number(sharedTab.startTime);
        const hasInterval = sharedTab.type === 'interval' && Number.isFinite(sharedTab.endTime) && sharedTab.endTime > startTime;
        return {
            id: this._generateId(),
            type: hasInterval ? 'interval' : 'highlight',
            startTime,
            ...(hasInterval ? { endTime: Number(sharedTab.endTime) } : {}),
            color: this._allocateColorForTime(startTime),
            comment: sharedTab.comment || '',
            createdAt: now,
            updatedAt: now
        };
    }

    saveSingleSharedCapsule(sharedId) {
        const sharedTab = this.getSharedPreviewTabs().find((t) => t && t.id === sharedId);
        if (!sharedTab) {
            return { ok: false, duplicate: false, tab: null };
        }
        if (!this.tabs) this.tabs = [];

        if (isSharedCapsuleDuplicate(sharedTab, this.tabs, 5)) {
            this.renderTabs();
            this.bottomSheet?.updateBottomSheet();
            return { ok: false, duplicate: true, tab: null };
        }

        const newTab = this._buildPersonalTabFromShared(sharedTab, Date.now());
        this.tabs.push(newTab);
        this._saveTabs();
        this._maybeAutoTagNewTab(newTab);

        const remainingCount = this.getUnsavedSharedCapsulesCount();
        if (remainingCount === 0) {
            if (this.activeTabId === sharedId) {
                if (this.loopActive && newTab.type === 'interval') {
                    this.activeTabId = newTab.id;
                } else {
                    if (this.loopActive) this.disableLoop({ silent: true });
                    this.activeTabId = null;
                }
            }
            dismissSharedCapsulesSession();
            this.sharedPreviewSession = null;
            this.viewScope = 'personal';
            Toast(__('sharedPreviewAllSavedToast'), 2200, 'success');
        } else {
            Toast(__('sharedPreviewOneSavedToast'), 1800, 'success');
        }

        this.renderTabs();
        this.bottomSheet?.updateBottomSheet();
        return { ok: true, duplicate: false, tab: newTab };
    }

    saveAllSharedCapsules() {
        const sharedTabs = this.getSharedPreviewTabs();
        if (sharedTabs.length === 0) {
            return { added: 0, skipped: 0 };
        }
        if (!this.tabs) this.tabs = [];

        const unsaved = this.getUnsavedSharedCapsules();
        const skipped = sharedTabs.length - unsaved.length;
        const now = Date.now();
        const addedTabs = [];
        const savedIdMap = new Map();

        for (const item of unsaved) {
            const newTab = this._buildPersonalTabFromShared(item, now);
            this.tabs.push(newTab);
            addedTabs.push(newTab);
            savedIdMap.set(item.id, newTab);
        }

        if (addedTabs.length > 0) {
            this._saveTabs();
            if (addedTabs.length === 1) {
                this._maybeAutoTagNewTab(addedTabs[0]);
            }
        }

        if (this.activeTabId) {
            const mapped = savedIdMap.get(this.activeTabId);
            if (mapped && this.loopActive && mapped.type === 'interval') {
                this.activeTabId = mapped.id;
            } else if (sharedTabs.some((t) => t.id === this.activeTabId)) {
                if (this.loopActive) this.disableLoop({ silent: true });
                this.activeTabId = null;
            }
        }

        dismissSharedCapsulesSession();
        this.sharedPreviewSession = null;
        this.viewScope = 'personal';

        this.renderTabs();
        this.bottomSheet?.updateBottomSheet();

        if (addedTabs.length > 0) {
            Toast(_f('sharedPreviewSavedCountToast', { n: addedTabs.length }), 2200, 'success');
        } else {
            Toast(__('sharedPreviewAlreadySaved'), 2400, 'info');
        }

        return { added: addedTabs.length, skipped };
    }

    dismissSharedPreview({ restoreSpeed = true, silent = false } = {}) {
        const wasOverridden = Boolean(this.sharedPreviewSession?.userOverrodeSpeed);
        const sharedTabs = this.getSharedPreviewTabs();
        const wasActiveShared = this.activeTabId && sharedTabs.some((t) => t.id === this.activeTabId);

        dismissSharedCapsulesSession();
        this.sharedPreviewSession = null;
        this.viewScope = 'personal';

        this.controlManager?.playbackController?.stopCapsulePlayback?.(false);
        if (wasActiveShared) {
            if (this.loopActive) this.disableLoop({ silent: true });
            this.activeTabId = null;
        }

        if (restoreSpeed && !wasOverridden && this.targetVideo) {
            const saved = parseFloat(getValue('preferredPlaybackRate', 1.0));
            const userSpeed = (!isNaN(saved) && saved >= 0.5 && saved <= 4.0) ? saved : 1.0;
            this.targetVideo.playbackRate = userSpeed;
            if (this.playerCore) {
                this.playerCore._activePlaybackRateTarget = userSpeed;
                if (this.playerCore.videoState) {
                    this.playerCore.videoState.playbackRate = userSpeed;
                }
            }
            this.controlManager?.playbackController?.syncPlaybackRateSlider?.(userSpeed);
        }

        this.renderTabs();
        this.bottomSheet?.updateBottomSheet();

        if (!silent) {
            Toast(__('sharedPreviewExitedToast'), 1800, 'info');
        }
    }

    renderSharedPreviewBar() {
        if (!this.sharedPreviewBar) return;
        if (!this.hasActiveSharedPreview()) {
            this.sharedPreviewBar.classList.add('is-hidden');
            this.sharedPreviewBar.innerHTML = '';
            return;
        }

        const session = this.sharedPreviewSession;
        const sharedCount = session.capsules.length;
        const personalCount = (this.tabs || []).length;
        const unsavedCount = this.getUnsavedSharedCapsulesCount();

        this.sharedPreviewBar.classList.remove('is-hidden');
        this.sharedPreviewBar.innerHTML = '';

        const left = document.createElement('div');
        left.className = 'mp-shared-bar-left';

        if (personalCount > 0) {
            const seg = document.createElement('div');
            seg.className = 'mp-shared-scope-segment';

            const sharedScopeBtn = document.createElement('button');
            sharedScopeBtn.type = 'button';
            sharedScopeBtn.className = 'mp-shared-scope-btn';
            if (this.viewScope === 'shared') sharedScopeBtn.classList.add('is-active');
            sharedScopeBtn.textContent = _f('sharedPreviewTabShared', { n: sharedCount });
            sharedScopeBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                this.setViewScope('shared');
            });

            const mineScopeBtn = document.createElement('button');
            mineScopeBtn.type = 'button';
            mineScopeBtn.className = 'mp-shared-scope-btn';
            if (this.viewScope === 'personal') mineScopeBtn.classList.add('is-active');
            mineScopeBtn.textContent = _f('sharedPreviewTabMine', { n: personalCount });
            mineScopeBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                this.setViewScope('personal');
            });

            seg.appendChild(sharedScopeBtn);
            seg.appendChild(mineScopeBtn);
            left.appendChild(seg);
        } else {
            const label = document.createElement('span');
            label.className = 'mp-shared-bar-label';
            const dot = document.createElement('span');
            dot.className = 'mp-shared-bar-dot';
            dot.setAttribute('aria-hidden', 'true');
            const labelText = document.createElement('span');
            labelText.textContent = _f('sharedPreviewLabelCount', { n: sharedCount });
            label.appendChild(dot);
            label.appendChild(labelText);
            left.appendChild(label);
        }

        if (typeof session.speed === 'number' && Number.isFinite(session.speed)) {
            const speedBadge = document.createElement('span');
            speedBadge.className = 'mp-shared-speed-badge';
            speedBadge.textContent = `${session.speed.toFixed(1)}x`;
            left.appendChild(speedBadge);
        }

        if (session.isCodeMismatch) {
            const mismatchBadge = document.createElement('span');
            mismatchBadge.className = 'mp-shared-mismatch-badge';
            mismatchBadge.textContent = __('sharedPreviewCodeMismatchShort');
            mismatchBadge.title = _f('sharedPreviewCodeMismatchDesc', {
                sharedCode: session.videoCode,
                currentCode: this.videoCode
            });
            left.appendChild(mismatchBadge);
        }

        const actions = document.createElement('div');
        actions.className = 'mp-shared-bar-actions';

        const saveAllBtn = document.createElement('button');
        saveAllBtn.type = 'button';
        saveAllBtn.className = 'mp-shared-save-all-btn';
        saveAllBtn.textContent = unsavedCount === sharedCount
            ? __('sharedPreviewSaveAll')
            : _f('sharedPreviewSaveRemaining', { n: unsavedCount });
        saveAllBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            this.saveAllSharedCapsules();
        });

        const exitBtn = document.createElement('button');
        exitBtn.type = 'button';
        exitBtn.className = 'mp-shared-exit-btn';
        exitBtn.title = __('sharedPreviewExit');
        exitBtn.setAttribute('aria-label', __('sharedPreviewExit'));
        exitBtn.innerHTML = CLOSE_LINE;
        exitBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            this.dismissSharedPreview();
        });

        actions.appendChild(saveAllBtn);
        actions.appendChild(exitBtn);

        this.sharedPreviewBar.appendChild(left);
        this.sharedPreviewBar.appendChild(actions);
    }

    // =====================================================================
    //  Tab Rendering
    // =====================================================================
    renderTabs() {
        if (!this.tabScrollContainer) return;
        this.tabScrollContainer.innerHTML = '';

        // Render shared preview context bar & progress markers
        this.renderSharedPreviewBar();
        this.renderProgressMarkers();

        // 1. 确保 draftTab 已初始化
        if (!this.draftTab) {
            this._resetDraftTab();
        }

        const isSharedScope = this.hasActiveSharedPreview() && this.viewScope === 'shared';
        const visibleTabs = this.getActiveTimelineTabs();

        const isDraftActive = !isSharedScope && this.draftTab && (this.draftTab.startTime !== null || this.draftTab.endTime !== null);
        const draftStartTime = isDraftActive ? (this.draftTab.startTime ?? this.draftTab.endTime) : null;
        let draftInserted = false;

        const draftPill = !isSharedScope ? this._createDraftPill() : null;

        visibleTabs.forEach(tab => {
            const currentTabStartTime = (!isSharedScope && this.editingTabId === tab.id && this.editingTabCopy?.startTime !== null)
                ? this.editingTabCopy.startTime
                : tab.startTime;

            // 当活跃草稿的起始时间戳早于当前切片的时间戳时，按照真实时序在当前切片前插入草稿胶囊
            if (draftPill && isDraftActive && !draftInserted && draftStartTime < currentTabStartTime) {
                this.tabScrollContainer.appendChild(draftPill);
                draftInserted = true;
            }

            const pill = (!isSharedScope && this.editingTabId === tab.id)
                ? this._createEditPill(tab)
                : this._createTabPill(tab);
            this.tabScrollContainer.appendChild(pill);
        });

        // 若草稿尚未插入（时间戳在所有切片之后，或草稿为未打点的占位态），自然放置在序列末尾
        if (draftPill && !draftInserted) {
            this.tabScrollContainer.appendChild(draftPill);
        }

        // 同步胶囊完整状态机（高亮、进度填充、主焦点及进度条锚点），避免重建清空态
        this.syncProximityState({ skipAutoCenter: true });
    }

    _createTabPill(tab) {
        if (!tab) return document.createElement('div');
        const visibleTabs = this.getActiveTimelineTabs();
        const index = visibleTabs.findIndex(t => t && t.id === tab.id);
        const color = tab.color || (index !== -1 ? this.tabColors[index % this.tabColors.length] : this.tabColors[0]);

        const pill = document.createElement('div');
        pill.className = 'tm-tab-pill';
        if (tab.isAiSuggestion) pill.classList.add('is-ai-suggested');
        if (tab.isSharedPreview) {
            pill.classList.add('is-shared-preview');
            const dot = document.createElement('span');
            dot.className = 'mp-shared-pill-dot';
            dot.setAttribute('aria-hidden', 'true');
            pill.appendChild(dot);
        }
        pill.dataset.tabId = tab.id || '';
        pill.style.setProperty('--tab-color', color);

        if (tab.type === 'interval') {
            const progressFill = document.createElement('span');
            progressFill.className = 'tm-tab-progress-fill';
            progressFill.setAttribute('aria-hidden', 'true');
            pill.appendChild(progressFill);
        }

        if (tab.type === 'highlight') {
            const timeSpan = document.createElement('span');
            timeSpan.className = 'tm-tab-time-text';
            timeSpan.textContent = formatTimeWithHours(tab.startTime);
            pill.appendChild(timeSpan);
        } else {
            if (this.activeTabId === tab.id && this.loopActive) {
                const badge = document.createElement('span');
                badge.className = 'tm-tab-loop-badge';
                badge.setAttribute('aria-hidden', 'true');
                badge.innerHTML = LOOP_INTERVAL;
                pill.appendChild(badge);
            }
            const timeSpan = document.createElement('span');
            timeSpan.className = 'tm-tab-time-text';
            timeSpan.textContent = `${formatTimeWithHours(tab.startTime)} ~ ${formatTimeWithHours(tab.endTime)}`;
            pill.appendChild(timeSpan);
        }

        const existingEntry = this._capsuleStates?.get(tab.id) || null;
        applyCapsuleStateClasses(pill, existingEntry, { syncProgressVar: tab.type === 'interval' });

        // Click handler
        pill.addEventListener('click', (e) => {
            if (Date.now() < (this._suppressPillClickUntil || 0)) {
                e.stopPropagation();
                e.preventDefault();
                return;
            }
            if (this._longPressTriggered) {
                this._longPressTriggered = false;
                return;
            }
            this._handleTabClick(tab);
        });

        // Long-press handlers with horizontal swipe distance threshold to avoid conflict
        // + 方案 B：仅对当前循环激活态区间胶囊开放下滑触发片段下载手势
        let startX = 0;
        let startY = 0;
        let pullState = 'idle'; // 'idle' | 'pending' | 'pulling' | 'blocked'
        let pullArmed = false;
        let armedVibrated = false;
        const PULL_ACTIVATE_PX = 8;
        const PULL_ARM_PX = 38;
        const isPullDownloadEligible = () => (
            tab.type === 'interval' &&
            this.activeTabId === tab.id &&
            this.loopActive &&
            this.editingTabId !== tab.id
        );
        const resetPullVisual = () => {
            pill.style.transform = '';
            pill.classList.remove('is-pull-pulling', 'is-pull-armed');
            pullArmed = false;
            armedVibrated = false;
        };
        const updatePullGesture = (e, clientX, clientY) => {
            if (pullState === 'idle' || pullState === 'blocked') return;
            const dx = clientX - startX;
            const dy = clientY - startY;
            const absX = Math.abs(dx);
            const absY = Math.abs(dy);

            if (pullState === 'pending') {
                if (absX > PULL_ACTIVATE_PX && absX >= absY) {
                    pullState = 'blocked';
                    return;
                }
                if (dy < -PULL_ACTIVATE_PX && absY > absX) {
                    pullState = 'blocked';
                    return;
                }
                if (dy > PULL_ACTIVATE_PX && dy > absX * 1.15) {
                    pullState = 'pulling';
                    cancelLongPress();
                    this._isUserInteractingWithTabs = true;
                    pill.classList.add('is-pull-pulling');
                }
            }

            if (pullState === 'pulling') {
                e.stopPropagation();
                if (e.cancelable) e.preventDefault();
                const damped = Math.min(24, (dy - PULL_ACTIVATE_PX) * 0.45);
                pill.style.transform = `translate3d(0, ${damped.toFixed(1)}px, 0)`;
                const nowArmed = dy >= PULL_ARM_PX;
                if (nowArmed !== pullArmed) {
                    pullArmed = nowArmed;
                    pill.classList.toggle('is-pull-armed', pullArmed);
                    if (pullArmed && !armedVibrated) {
                        armedVibrated = true;
                        if (window.navigator?.vibrate) window.navigator.vibrate(8);
                    }
                }
            }
        };
        const finishPullGesture = (cancelled = false) => {
            const wasPulling = pullState === 'pulling';
            const shouldOpen = wasPulling && pullArmed && !cancelled;
            pullState = 'idle';
            resetPullVisual();
            if (wasPulling) {
                this._suppressPillClickUntil = Date.now() + 400;
            }
            if (shouldOpen) {
                if (window.navigator?.vibrate) window.navigator.vibrate(12);
                this.openClipDownload(tab);
            }
        };

        const startLongPress = (e) => {
            this._longPressTriggered = false;
            const touch = e.touches ? e.touches[0] : e;
            startX = touch.clientX;
            startY = touch.clientY;
            if (e.type === 'touchstart' && isPullDownloadEligible()) {
                pullState = 'pending';
                pullArmed = false;
                armedVibrated = false;
            } else if (e.type === 'touchstart') {
                pullState = 'idle';
            }

            this._longPressTimer = setTimeout(() => {
                this._longPressTriggered = true;
                this._handleTabLongPress(tab);
                // Haptic feedback
                if (window.navigator.vibrate) window.navigator.vibrate(15);
            }, 500);
        };
        const cancelLongPress = () => {
            if (this._longPressTimer) {
                clearTimeout(this._longPressTimer);
                this._longPressTimer = null;
            }
        };
        const moveLongPress = (e) => {
            const touch = e.touches ? e.touches[0] : e;
            const dx = Math.abs(touch.clientX - startX);
            const dy = Math.abs(touch.clientY - startY);
            // 只要产生微小位移趋势 (> 5px)，立即认定为滑动意图，瞬间释放拖拽手势
            if (dx > 5 || dy > 5) {
                cancelLongPress();
                this._isUserInteractingWithTabs = true;
            }
            if (e.type === 'touchmove') {
                updatePullGesture(e, touch.clientX, touch.clientY);
            }
        };

        const handleTouchEnd = (e) => {
            cancelLongPress();
            finishPullGesture(e?.type === 'touchcancel');
            if (this._userScrollTimer) clearTimeout(this._userScrollTimer);
            this._userScrollTimer = setTimeout(() => {
                this._isUserInteractingWithTabs = false;
            }, 800);
        };

        // 桌面端非触控指针下拉支持 (临时挂载 window 监听，抬手即卸载)
        const handlePointerDown = (e) => {
            if (e.pointerType === 'touch' || e.button !== 0) return;
            if (!isPullDownloadEligible()) return;
            startX = e.clientX;
            startY = e.clientY;
            pullState = 'pending';
            pullArmed = false;
            armedVibrated = false;

            const onWinMove = (me) => updatePullGesture(me, me.clientX, me.clientY);
            const onWinEnd = (ue) => {
                window.removeEventListener('pointermove', onWinMove);
                window.removeEventListener('pointerup', onWinEnd);
                window.removeEventListener('pointercancel', onWinEnd);
                cancelLongPress();
                finishPullGesture(ue?.type === 'pointercancel');
            };
            window.addEventListener('pointermove', onWinMove, { passive: false });
            window.addEventListener('pointerup', onWinEnd, { passive: true });
            window.addEventListener('pointercancel', onWinEnd, { passive: true });
        };

        pill.addEventListener('mousedown', startLongPress);
        pill.addEventListener('touchstart', startLongPress, { passive: true });
        pill.addEventListener('pointerdown', handlePointerDown, { passive: true });
        pill.addEventListener('mousemove', moveLongPress);
        pill.addEventListener('touchmove', moveLongPress, { passive: false });
        pill.addEventListener('mouseup', cancelLongPress);
        pill.addEventListener('mouseleave', cancelLongPress);
        pill.addEventListener('touchend', handleTouchEnd);
        pill.addEventListener('touchcancel', handleTouchEnd);

        return pill;
    }

    /**
     * 统一创建 AB 时间点按钮容器 DOM
     * @private
     */
    _createABTimeContainer(labelChar, timeVal, isDisabled, onClick) {
        const container = document.createElement('span');
        container.style.display = 'flex';
        container.style.alignItems = 'center';
        container.style.gap = '3px';
        container.style.padding = '2px 5px';
        container.style.borderRadius = '4px';
        container.style.backgroundColor = 'rgba(0, 0, 0, 0.25)';
        container.style.fontSize = '11px';

        if (isDisabled) {
            container.style.opacity = '0.4';
            container.style.cursor = 'not-allowed';
            container.style.pointerEvents = 'none';
        } else {
            container.style.opacity = '1';
            container.style.cursor = 'pointer';
            container.style.pointerEvents = 'auto';
        }

        const label = document.createElement('span');
        label.className = `tm-draft-label ${labelChar.toLowerCase()}`;
        label.style.color = 'white';
        label.style.fontWeight = '600';
        label.textContent = labelChar;

        const time = document.createElement('span');
        time.className = `tm-draft-time${timeVal === null ? ' placeholder' : ''}`;
        time.style.color = timeVal !== null ? '#fff' : 'rgba(255,255,255,0.3)';
        time.textContent = timeVal !== null ? formatTimeWithHours(timeVal) : '--:--:--';

        container.appendChild(label);
        container.appendChild(time);
        container.addEventListener('click', (e) => {
            e.stopPropagation();
            if (onClick) onClick();
        });

        return container;
    }

    _createDraftPill() {
        const isPlaceholder = (this.draftTab.startTime === null && this.draftTab.endTime === null);
        const color = isPlaceholder 
            ? '0, 0%, 55%' 
            : (this.draftTab.color || (this.draftTab.color = this._allocateDraftColor()));

        const pill = document.createElement('div');
        pill.className = 'tm-tab-pill draft tm-draft-pill';
        if (isPlaceholder) {
            pill.classList.add('placeholder');
        }
        pill.dataset.draftState = evaluateDraftCapsuleState(this.draftTab, { isEditing: false });
        pill.style.setProperty('--tab-color', color);
        pill.style.gap = '5px';

        // Clicking anywhere on the empty placeholder pill sets start time (A)
        if (isPlaceholder) {
            pill.style.cursor = 'pointer';
            pill.addEventListener('click', () => {
                if (this.targetVideo) {
                    // Cancel active loop when starting a new draft
                    this.disableLoop();
                    this.activeTabId = null;

                    this.draftTab.startTime = this.targetVideo.currentTime;
                    this.renderTabs();
                    if (window.navigator.vibrate) window.navigator.vibrate(10);
                }
            });
        }

        // A & B containers
        const aContainer = this._createABTimeContainer('A', this.draftTab.startTime, false, () => {
            if (!this.targetVideo) return;
            this.draftTab.startTime = this.targetVideo.currentTime;
            this.draftTab.color = this._allocateDraftColor();
            this.renderTabs();
            Toast(_f('loopMarkedA', { time: formatTimeWithHours(this.draftTab.startTime) }), 'info');
            if (window.navigator.vibrate) window.navigator.vibrate(10);
        });

        const bContainer = this._createABTimeContainer('B', this.draftTab.endTime, this.draftTab.startTime === null, () => {
            if (!this.targetVideo) return;
            this.draftTab.endTime = this.targetVideo.currentTime;
            this.draftTab.color = this._allocateDraftColor();
            this.renderTabs();
            Toast(_f('loopMarkedB', { time: formatTimeWithHours(this.draftTab.endTime) }), 'info');
            if (window.navigator.vibrate) window.navigator.vibrate(10);
        });

        pill.appendChild(aContainer);
        pill.appendChild(bContainer);

        // SVGs
        const SVG_CHECK = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>`;
        const SVG_CROSS = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>`;

        // Save button
        const saveBtn = document.createElement('button');
        saveBtn.className = 'tm-draft-action save';
        saveBtn.innerHTML = SVG_CHECK;
        saveBtn.title = __('loopSaveBtnTitle');
        saveBtn.addEventListener('click', (e) => {
            e.stopPropagation();

            if (this.draftTab.startTime === null && this.draftTab.endTime === null) {
                Toast(__('loopNeedPointErr'), 2000, 'error');
                return;
            }

            // Normalise the draft tab configuration
            if (this.draftTab.startTime !== null && this.draftTab.endTime !== null) {
                if (this.draftTab.endTime <= this.draftTab.startTime) {
                    Toast(__('loopEndBeforeStartErr'), 2000, 'error');
                    return;
                }
                this.draftTab.type = 'interval';
            } else {
                this.draftTab.type = 'highlight';
                if (this.draftTab.startTime === null) {
                    this.draftTab.startTime = this.draftTab.endTime;
                    this.draftTab.endTime = null;
                }
            }

            this._showCommentDialog();
        });
        pill.appendChild(saveBtn);

        // Cancel button
        const cancelBtn = document.createElement('button');
        cancelBtn.className = 'tm-draft-action cancel';
        cancelBtn.innerHTML = SVG_CROSS;
        cancelBtn.title = __('cancel') || '取消';
        cancelBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            this._resetDraftTab();
            this.renderTabs();
            Toast(__('loopDraftCancelled'), 'info');
        });
        pill.appendChild(cancelBtn);

        return pill;
    }

    _createEditPill(tab) {
        const index = this.tabs.findIndex(t => t.id === tab.id);
        const color = tab.color || (index !== -1 ? this.tabColors[index % this.tabColors.length] : this.tabColors[0]);

        const pill = document.createElement('div');
        pill.className = 'tm-tab-pill draft editing';
        pill.dataset.tabId = tab.id;
        pill.style.setProperty('--tab-color', color);
        pill.style.gap = '5px';

        const copy = this.editingTabCopy;

        // A & B containers
        const aContainer = this._createABTimeContainer('A', copy.startTime, false, () => {
            if (!this.targetVideo) return;
            copy.startTime = this.targetVideo.currentTime;
            this.renderTabs();
            if (window.navigator.vibrate) window.navigator.vibrate(10);
        });

        const bContainer = this._createABTimeContainer('B', copy.endTime, copy.startTime === null, () => {
            if (!this.targetVideo || copy.startTime === null) return;
            copy.endTime = this.targetVideo.currentTime;
            this.renderTabs();
            if (window.navigator.vibrate) window.navigator.vibrate(10);
        });

        pill.appendChild(aContainer);
        pill.appendChild(bContainer);

        // SVGs
        const SVG_EDIT = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 1 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>`;
        const SVG_CHECK = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>`;
        const SVG_CROSS = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>`;

        // Edit Comment button (✏️)
        const editCommentBtn = document.createElement('button');
        editCommentBtn.className = 'tm-draft-action edit-comment';
        editCommentBtn.innerHTML = SVG_EDIT;
        editCommentBtn.title = __('loopEditNoteTitle');
        editCommentBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            this._showCommentDialog(copy);
        });
        pill.appendChild(editCommentBtn);

        // Save button (✔)
        const saveBtn = document.createElement('button');
        saveBtn.className = 'tm-draft-action save';
        saveBtn.innerHTML = SVG_CHECK;
        saveBtn.title = __('loopSaveEditTitle');
        saveBtn.addEventListener('click', (e) => {
            e.stopPropagation();

            if (copy.startTime === null && copy.endTime === null) {
                Toast(__('loopNeedPointErr'), 2000, 'error');
                return;
            }

            if (copy.startTime !== null && copy.endTime !== null) {
                if (copy.endTime <= copy.startTime) {
                    Toast(__('loopEndBeforeStartErr'), 2000, 'error');
                    return;
                }
                copy.type = 'interval';
            } else {
                copy.type = 'highlight';
                if (copy.startTime === null) {
                    copy.startTime = copy.endTime;
                    copy.endTime = null;
                }
            }

            // Save changes
            const idx = this.tabs.findIndex(t => t.id === tab.id);
            if (idx !== -1) {
                this.tabs[idx] = { ...copy, updatedAt: Date.now() };
                SyncManager.clearTombstone('markers', tab.id);
                this._saveTabs();
            }
            this._exitEditMode();
        });
        pill.appendChild(saveBtn);

        // Delete button (✕)
        const deleteBtn = document.createElement('button');
        deleteBtn.className = 'tm-draft-action cancel';
        deleteBtn.innerHTML = SVG_CROSS;
        deleteBtn.title = __('loopDeleteTitle');
        deleteBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            if (tab && tab.id) {
                SyncManager.recordTombstone('markers', tab.id, this.storageKey);
            }
            this.tabs = this.tabs.filter(t => t.id !== tab.id);
            if (this.activeTabId === tab.id) {
                this.disableLoop();
                this.activeTabId = null;
            }
            this._saveTabs();
            this._exitEditMode();
        });
        pill.appendChild(deleteBtn);

        return pill;
    }

    _enterEditMode(tab) {
        this.editingTabId = tab.id;
        this.editingTabCopy = { ...tab };
        this._resetDraftTab(); // Reset draft back to empty placeholder
        
        // Cancel active loop when entering edit mode
        this.disableLoop();
        this.activeTabId = null;
        
        this.renderTabs();

        // Bind outside click listener to close edit mode
        setTimeout(() => {
            document.addEventListener('click', this._handleOutsideClickForEdit);
        }, 0);
    }

    _exitEditMode() {
        this.editingTabId = null;
        this.editingTabCopy = null;
        document.removeEventListener('click', this._handleOutsideClickForEdit);
        this.renderTabs();
    }

    _handleOutsideClickForEdit(e) {
        if (!this.editingTabId) return;

        // 获取包含 Shadow DOM 穿透的真实事件路径，杜绝事件冒泡至 document 时被重定向为 miss-player-root 导致误判退出
        const path = typeof e.composedPath === 'function' ? e.composedPath() : [];

        // 1. 若点击在正在编辑的胶囊内部，保持编辑态
        const isClickInsideEditingPill = path.some(el =>
            el instanceof HTMLElement && el.classList?.contains('editing') && el.classList?.contains('tm-tab-pill')
        );
        if (isClickInsideEditingPill) return;

        // 2. 若点击在播放器控制条、进度条、时间轴、快进退、模态弹窗等任何播放器组件内部，坚决不退出编辑态
        const isClickInsidePlayerOrControls = path.some(el => {
            if (!(el instanceof HTMLElement)) return false;
            const cls = typeof el.className === 'string' ? el.className : '';
            const tag = el.tagName ? el.tagName.toLowerCase() : '';
            return (
                tag === 'miss-player-root' ||
                cls.includes('tm-player-container') ||
                cls.includes('tm-control-panel') ||
                cls.includes('tm-control-buttons') ||
                cls.includes('tm-progress-controls') ||
                cls.includes('tm-progress-bar') ||
                cls.includes('tm-progress-markers-container') ||
                cls.includes('tm-seek-control-row') ||
                cls.includes('tm-loop-control-row') ||
                cls.includes('tm-playback-control-row') ||
                cls.includes('tm-tab-scroll-container') ||
                cls.includes('tm-modal-overlay') ||
                cls.includes('tm-comment-modal') ||
                cls.includes('tm-bottom-sheet-panel') ||
                cls.includes('tm-bottom-sheet-overlay') ||
                cls.includes('mp-clip-popover') ||
                cls.includes('mp-clip-mini-pill')
            );
        });

        if (isClickInsidePlayerOrControls) {
            return;
        }

        // 仅当用户真正点击了播放器完全外部的网页空白区域时，才退出编辑态
        this._exitEditMode();
    }

    // =====================================================================
    //  Tab Interactions
    // =====================================================================
    _handleTabClick(tab) {
        this.playerCore?.cancelInitialSeekGuard?.();
        playTapSound();
        telemetry.track('tag_jump', {
            type: tab.type,
            has_comment: !!tab.comment
        });
        telemetry.trackTimestampClick({
            secs: tab.type === 'interval' ? [tab.startTime, tab.endTime] : tab.startTime,
            comment: tab.comment || '',
            source: 'tab_marker'
        });

        if (tab.type === 'highlight') {
            // Trigger flashing hint on the progress bar
            if (this.controlManager && typeof this.controlManager.showJumpHint === 'function') {
                this.controlManager.showJumpHint(tab.startTime);
            }
            // 防异步 seeking 时序闪退选中态
            this._isSeekingHighlightTab = true;
            if (this._seekHighlightReleaseTimer) clearTimeout(this._seekHighlightReleaseTimer);
            this._seekHighlightReleaseTimer = setTimeout(() => {
                this._isSeekingHighlightTab = false;
            }, 500);

            // Jump to timestamp
            this.targetVideo.currentTime = tab.startTime;
            if (this.targetVideo.paused) {
                if (this.playerCore) this.playerCore.userPauseIntent = false;
                if (this.controlManager?.playbackController) this.controlManager.playbackController._userPauseIntent = false;
                this.targetVideo.play().catch(() => {});
            }
            // Deactivate any current loop
            this.disableLoop();
            this.activeTabId = tab.id;
            this.renderTabs();
            this.syncProximityState({ targetTime: tab.startTime, forceCenter: true });
        } else {
            // Interval tab: toggle / switch loop
            if (this.activeTabId === tab.id && this.loopActive) {
                // 3. 若当前片段正在循环播放，则取消循环
                this.disableLoop();
                this.activeTabId = null;
                this.renderTabs();
                this.syncProximityState({ skipAutoCenter: true });
            } else {
                // 1. 若有其他片段正在循环播放，终止那个循环，切换到当前tab循环
                this.disableLoop(); // 清除之前的循环状态

                this.activeTabId = tab.id;
                this.loopStartTime = tab.startTime;
                this.loopEndTime = tab.endTime;

                const ct = this.targetVideo ? this.targetVideo.currentTime : 0;
                const isInRange = ct >= tab.startTime && ct < tab.endTime;

                // 2. 若当前进度不在当前时间片段内，跳转到片段起点并显示提示；
                //    若在片段内，则启用循环播放，但不打断当前进度（不跳转到起点）
                if (!isInRange) {
                    if (this.controlManager && typeof this.controlManager.showJumpHint === 'function') {
                        this.controlManager.showJumpHint(tab.startTime);
                    }
                    if (this.targetVideo) {
                        this.targetVideo.currentTime = tab.startTime;
                    }
                }

                this.enableLoop();

                if (this.targetVideo && this.targetVideo.paused) {
                    if (this.playerCore) this.playerCore.userPauseIntent = false;
                    if (this.controlManager?.playbackController) this.controlManager.playbackController._userPauseIntent = false;
                    this.targetVideo.play().catch(() => {});
                }
                this.renderTabs();
                this.syncProximityState({ targetTime: isInRange ? ct : tab.startTime, forceCenter: true });
            }
        }
    }

    openClipDownload(tab) {
        if (!tab || tab.type === 'highlight') return;
        if (!this.clipPopover) {
            this.clipPopover = new ClipDownloadPopover(this);
        }
        this.clipPopover.open(tab);
    }

    _handleTabLongPress(tab) {
        if (tab?.isSharedPreview) {
            this.bottomSheet?.open?.();
            return;
        }
        this._enterEditMode(tab);
    }

    // =====================================================================
    //  Draft Mode
    // =====================================================================
    _resetDraftTab() {
        this.draftTab = {
            id: this._generateId(),
            type: 'interval',
            startTime: null,
            endTime: null,
            comment: '',
            color: null
        };
    }

    /**
     * 智能分配草稿与新切片专属色彩：
     * 1. 探测其在时间轴上的物理插入位置 (insertIndex)
     * 2. 提取其前后相邻胶囊的颜色，形成避让黑名单，确保绝对不与相邻胶囊撞色
     * 3. 统计整个列表中各颜色的使用频次，优先挑选使用频次最少的莫兰迪色
     */
    _allocateDraftColor() {
        const draftTime = this.draftTab?.startTime ?? this.draftTab?.endTime ?? 0;
        return this._allocateColorForTime(draftTime);
    }

    _allocateColorForTime(timeInSec) {
        const tabs = this.tabs || [];
        let insertIndex = tabs.length;
        for (let i = 0; i < tabs.length; i++) {
            if (tabs[i] && tabs[i].startTime !== null && timeInSec < tabs[i].startTime) {
                insertIndex = i;
                break;
            }
        }

        const prevColor = insertIndex > 0 ? (tabs[insertIndex - 1]?.color || this.tabColors[(insertIndex - 1) % this.tabColors.length]) : null;
        const nextColor = insertIndex < tabs.length ? (tabs[insertIndex]?.color || this.tabColors[insertIndex % this.tabColors.length]) : null;

        const colorUsage = {};
        this.tabColors.forEach(c => { colorUsage[c] = 0; });
        tabs.forEach((t, i) => {
            const c = t?.color || this.tabColors[i % this.tabColors.length];
            if (colorUsage[c] !== undefined) colorUsage[c]++;
        });

        let candidates = this.tabColors.filter(c => c !== prevColor && c !== nextColor);
        if (candidates.length === 0) {
            candidates = this.tabColors.filter(c => c !== prevColor);
        }
        if (candidates.length === 0) {
            candidates = [...this.tabColors];
        }

        candidates.sort((a, b) => (colorUsage[a] || 0) - (colorUsage[b] || 0));
        return candidates[0] || this.tabColors[0];
    }

    _ensureDraftColor() {
        if (!this.draftTab) return;
        if (!this.draftTab.color) {
            this.draftTab.color = this._allocateDraftColor();
        }
    }

    /**
     * 外部注入或填充临时草稿胶囊 (draft pill) 并自动渲染更新控制栏
     * @param {number|number[]} secs - 时间戳秒数或 [start, end] 时间区间
     */
    setDraftTabFromTime(secs) {
        if (this.viewScope === 'shared') {
            this.viewScope = 'personal';
        }
        if (!this.draftTab) {
            this._resetDraftTab();
        }
        if (this.editingTabId) {
            this._exitEditMode();
        }

        if (Array.isArray(secs) && secs.length >= 2) {
            const start = Math.min(secs[0], secs[1]);
            const end = Math.max(secs[0], secs[1]);
            this.draftTab.startTime = start;
            this.draftTab.endTime = end;
            this.draftTab.type = 'interval';
        } else {
            const t = Array.isArray(secs) ? secs[0] : secs;
            this.draftTab.startTime = t;
            this.draftTab.endTime = null;
            this.draftTab.type = 'highlight';
        }

        this.renderTabs();

        // 自动平滑滚动到最右侧草稿胶囊处
        if (this.tabScrollContainer) {
            this.tabScrollContainer.scrollTo({
                left: this.tabScrollContainer.scrollWidth,
                behavior: 'smooth'
            });
        }
    }

    /**
     * 直接从时间戳/时间区间添加正式 Tab 片段标记至控制面板
     * @param {number|number[]} secs - 时间戳秒数或 [start, end] 时间区间
     * @param {string} comment - 备注文本
     * @returns {Object} 新创建的 Tab 对象
     */
    addTabFromTime(secs, comment = '') {
        if (!this.tabs) this.tabs = [];
        const id = this._generateId();
        const now = Date.now();
        let newTab = null;

        if (Array.isArray(secs) && secs.length >= 2) {
            const startTime = Math.min(secs[0], secs[1]);
            const endTime = Math.max(secs[0], secs[1]);
            newTab = {
                id,
                type: 'interval',
                startTime,
                endTime,
                color: this._allocateColorForTime(startTime),
                comment,
                createdAt: now,
                updatedAt: now
            };
        } else {
            const startTime = Array.isArray(secs) ? secs[0] : secs;
            newTab = {
                id,
                type: 'highlight',
                startTime,
                color: this._allocateColorForTime(startTime),
                comment,
                createdAt: now,
                updatedAt: now
            };
        }

        this.tabs.push(newTab);
        this._saveTabs();
        this._sortTabs();
        this.renderTabs();
        this._maybeAutoTagNewTab(newTab);

        if (this.tabScrollContainer) {
            setTimeout(() => {
                const selector = '[data-tab-id="' + id + '"]';
                const pill = this.tabScrollContainer.querySelector(selector);
                if (pill) {
                    this._scrollToCenterPill(pill, true);
                }
            }, 60);
        }

        return newTab;
    }

    /**
     * 载入 AI 融合推荐片单作为轻量临时胶囊，直接配合「快览 / 连播」播放；不会污染持久化收藏，用户可转存
     * @param {Array<{ seconds: number, endSeconds?: number|null, tag?: string, reason?: string }>} highlights
     * @returns {number} 实际注入数量
     */
    loadAiVirtualPlaylist(highlights = []) {
        if (!Array.isArray(highlights) || highlights.length === 0) return 0;
        if (!this.tabs) this.tabs = [];

        this.tabs = this.tabs.filter((t) => !t?.isAiSuggestion);
        const now = Date.now();
        let added = 0;

        for (const h of highlights) {
            const sec = Number(h?.seconds);
            if (!Number.isFinite(sec) || sec < 0) continue;
            if (this.tabs.some((t) => !t.isAiSuggestion && Math.abs(t.startTime - sec) <= 15)) continue;
            const endSec = (h?.endSeconds !== null && h?.endSeconds !== undefined && h?.endSeconds !== '')
                ? Number(h.endSeconds)
                : NaN;
            const hasInterval = Number.isFinite(endSec) && endSec > sec + 3;
            const comment = `${h.tag ? `#${h.tag} ` : ''}${h.reason || ''}`.trim();
            this.tabs.push({
                id: `ai_${sec}_${added}_${now.toString(36)}`,
                type: hasInterval ? 'interval' : 'highlight',
                startTime: sec,
                ...(hasInterval ? { endTime: endSec } : {}),
                color: '#ff9f0a',
                comment,
                isAiSuggestion: true,
                createdAt: now,
                updatedAt: now
            });
            added += 1;
        }

        if (added > 0) {
            this._sortTabs();
            this.renderTabs();
            this._updateBottomSheet();
        }
        return added;
    }

    /**
     * 规范化拼接 AI 建议标签与短评备注，避免重复前缀
     * @param {string} [tag]
     * @param {string} [note]
     * @returns {string}
     */
    _formatAiImportComment(tag = '', note = '') {
        const cleanTag = String(tag || '').trim().replace(/^#+/, '').trim();
        let cleanNote = String(note || '').trim();
        if (cleanTag && cleanNote.startsWith(`${cleanTag} · `)) {
            cleanNote = cleanNote.slice(cleanTag.length + 3).trim();
        }
        return `${cleanTag ? `#${cleanTag} ` : ''}${cleanNote}`.trim();
    }

    /**
     * 将单条 AI 推荐时间点真实持久化导入用户高光胶囊清单（支持 ±5s 去重）
     * @param {{ seconds: number, endSeconds?: number|null, tag?: string, note?: string }} [item]
     * @returns {{ ok: boolean, duplicate: boolean, tab: Object|null }}
     */
    importAiTimestampToCapsules({ seconds, endSeconds = null, tag = '', note = '' } = {}) {
        const sec = Number(seconds);
        if (!Number.isFinite(sec) || sec < 0) {
            return { ok: false, duplicate: false, tab: null };
        }
        if (!this.tabs) this.tabs = [];

        const existing = this.tabs.find((t) => t && !t.isAiSuggestion && Math.abs(t.startTime - sec) <= 5);
        if (existing) {
            return { ok: false, duplicate: true, tab: existing };
        }

        this.tabs = this.tabs.filter((t) => !(t?.isAiSuggestion && Math.abs(t.startTime - sec) <= 5));
        const endNum = (endSeconds !== null && endSeconds !== undefined && endSeconds !== '')
            ? Number(endSeconds)
            : NaN;
        const hasInterval = Number.isFinite(endNum) && endNum > sec + 3;
        const comment = this._formatAiImportComment(tag, note);
        const tab = this.addTabFromTime(hasInterval ? [sec, endNum] : sec, comment);
        this._updateBottomSheet?.();
        return { ok: true, duplicate: false, tab };
    }

    /**
     * 批量将 AI 推荐时间点持久化导入用户高光胶囊清单（±5s 去重，单次统一落盘与同步）
     * @param {Array<{ seconds: number, endSeconds?: number|null, tag?: string, note?: string, reason?: string }>} [items]
     * @returns {{ added: number, skipped: number }}
     */
    importAllAiTimestampsToCapsules(items = []) {
        if (!Array.isArray(items) || items.length === 0) {
            return { added: 0, skipped: 0 };
        }
        if (!this.tabs) this.tabs = [];

        const now = Date.now();
        let added = 0;
        let skipped = 0;

        for (const item of items) {
            const sec = Number(item?.seconds);
            if (!Number.isFinite(sec) || sec < 0) {
                skipped += 1;
                continue;
            }
            if (this.tabs.some((t) => t && !t.isAiSuggestion && Math.abs(t.startTime - sec) <= 5)) {
                skipped += 1;
                continue;
            }

            this.tabs = this.tabs.filter((t) => !(t?.isAiSuggestion && Math.abs(t.startTime - sec) <= 5));
            const endNum = (item?.endSeconds !== null && item?.endSeconds !== undefined && item?.endSeconds !== '')
                ? Number(item.endSeconds)
                : NaN;
            const hasInterval = Number.isFinite(endNum) && endNum > sec + 3;
            const comment = this._formatAiImportComment(item?.tag, item?.note ?? item?.reason ?? '');
            this.tabs.push({
                id: this._generateId(),
                type: hasInterval ? 'interval' : 'highlight',
                startTime: sec,
                ...(hasInterval ? { endTime: endNum } : {}),
                color: this._allocateColorForTime(sec),
                comment,
                createdAt: now,
                updatedAt: now
            });
            added += 1;
        }

        if (added > 0) {
            this._saveTabs();
            this._sortTabs();
            this.renderTabs();
            this._updateBottomSheet?.();
        }
        return { added, skipped };
    }

    async _maybeAutoTagNewTab(_tab) {
        // 已下线 AI 自动写备注（不准确则宁缺勿滥），保留空钩子兼容历史调用
    }

    // =====================================================================
    //  Comment Dialog
    // =====================================================================
    _showCommentDialog(existingTab = null) {
        const isEdit = existingTab !== null;
        const tab = isEdit ? existingTab : this.draftTab;
        if (!tab) return;

        // 获取顶级挂载容器，优先挂载于 playerContainer，确保居中在视频下方黄金区，彻底摆脱控制栏单手紧凑宽度限制
        const shadow = this.playerCore?.uiManager?.shadowRoot || document.querySelector('miss-player-root')?.shadowRoot;
        const playerContainer = shadow?.querySelector('.tm-player-container') || document.querySelector('.tm-player-container');
        const parentContainer = playerContainer || 
                                this.controlManager?.controlButtonsContainer || 
                                document.querySelector('.tm-control-buttons') ||
                                document.body;
        if (!parentContainer) return;

        // 移除已存在的嵌入式弹窗
        if (this._activeRemarkClose) {
            this._activeRemarkClose();
        }
        const existingPopover = parentContainer.querySelector('.tm-inline-remark-popover');
        if (existingPopover) existingPopover.remove();

        const popover = document.createElement('div');
        popover.className = 'tm-inline-remark-popover';

        popover.innerHTML = `
            <div class="tm-inline-remark-body">
                <input type="text" class="tm-inline-remark-input" placeholder="${__('addRemarkPlaceholder') || '输入高光备注...'}" value="${tab.comment || ''}" />
                <div class="tm-inline-remark-footer">
                    <button type="button" class="tm-inline-remark-btn cancel">SKIP</button>
                    <button type="button" class="tm-inline-remark-btn submit">SAVE</button>
                </div>
            </div>
        `;

        const input = popover.querySelector('.tm-inline-remark-input');
        const skipBtn = popover.querySelector('.tm-inline-remark-btn.cancel');
        const saveBtn = popover.querySelector('.tm-inline-remark-btn.submit');

        // 阻止播放快捷键冒泡，放行原生打字与手势链路
        const stopKeyProp = (e) => e.stopPropagation();
        input.addEventListener('keydown', stopKeyProp);
        input.addEventListener('keyup', stopKeyProp);
        input.addEventListener('keypress', stopKeyProp);

        const stopProp = (e) => e.stopPropagation();
        popover.addEventListener('click', stopProp);
        popover.addEventListener('touchend', stopProp);
        popover.addEventListener('pointerdown', stopProp);

        parentContainer.appendChild(popover);

        // 移动端竖屏预留软键盘高度，使输入框初始渲染在安全高位，杜绝 iOS Safari 唤起键盘时误判距离底边过近而自动滚屏
        const isMobilePortrait = window.innerWidth <= 600 || (window.matchMedia && window.matchMedia('(orientation: portrait)').matches);
        const estimatedKb = (typeof UIManager !== 'undefined' && UIManager.lastKnownKeyboardHeight) ? UIManager.lastKnownKeyboardHeight : (isMobilePortrait ? 280 : 0);
        if (isMobilePortrait && estimatedKb > 0) {
            popover.style.bottom = `${estimatedKb + 12}px`;
        }

        // 锁定视口与播放器容器零偏移
        if (playerContainer) {
            playerContainer.scrollTop = 0;
            playerContainer.scrollLeft = 0;
        }
        if (window.scrollY !== 0 || window.scrollX !== 0) {
            window.scrollTo(0, 0);
        }

        // 同步立即聚焦：iOS Safari 必须在用户直接点击手势同步调用栈内执行 focus，光标直接进入输入框，减少用户点击
        try {
            input.focus({ preventScroll: true });
        } catch (_) {
            input.focus();
        }
        input.select();

        UISurfaceMachine.bindOverlayGuard(popover, { stopMove: true, stopWheel: true });

        requestAnimationFrame(() => {
            popover.classList.add('visible');
        });

        let isClosed = false;
        const close = () => {
            if (isClosed) return;
            isClosed = true;
            this._activeRemarkClose = null;
            this.playerCore?.surfaceMachine?.deactivate(SURFACE_TYPES.INLINE_REMARK);
            document.removeEventListener('click', handleOutsideClick, true);
            try {
                input.blur();
            } catch (_) {}
            popover.classList.remove('visible');
            let removed = false;
            const cleanup = () => {
                if (!removed) {
                    removed = true;
                    popover.remove();
                }
                if (playerContainer) {
                    playerContainer.scrollTop = 0;
                    playerContainer.scrollLeft = 0;
                }
                if (window.scrollY !== 0 || window.scrollX !== 0) {
                    window.scrollTo(0, 0);
                }
            };
            popover.addEventListener('transitionend', cleanup, { once: true });
            setTimeout(cleanup, 250);
        };

        this._activeRemarkClose = close;
        this.playerCore?.surfaceMachine?.activate(SURFACE_TYPES.INLINE_REMARK, () => {
            if (!isClosed) {
                if (!isEdit) {
                    save(input.value.trim());
                } else {
                    close();
                }
            }
        });

        const handleOutsideClick = (e) => {
            const path = e.composedPath ? e.composedPath() : [];
            if (path.length > 0) {
                if (path.includes(popover)) return;
            } else if (popover.contains(e.target)) {
                return;
            }
            if (!isEdit) {
                save(input.value.trim());
            } else {
                close();
            }
        };
        setTimeout(() => {
            if (!isClosed) {
                document.addEventListener('click', handleOutsideClick, true);
            }
        }, 150);

        const save = (comment) => {
            tab.comment = comment;
            tab.updatedAt = Date.now();
            if (isEdit) {
                if (tab.id) {
                    SyncManager.clearTombstone('markers', tab.id);
                }
                if (existingTab === this.editingTabCopy) {
                    this.renderTabs();
                } else {
                    this._saveTabs();
                    this.renderTabs();
                    this._updateBottomSheet();
                }
            } else {
                telemetry.track('tag_create', {
                    type: this.draftTab.type || (this.draftTab.endTime !== null ? 'interval' : 'highlight'),
                    has_comment: !!comment,
                    duration_sec: (this.draftTab.endTime && this.draftTab.startTime) ? Math.round(this.draftTab.endTime - this.draftTab.startTime) : 0
                });
                const now = Date.now();
                const tabColor = this.draftTab.color || this._allocateDraftColor();
                const newTab = { ...this.draftTab, color: tabColor, comment, createdAt: now, updatedAt: now };
                this.tabs.push(newTab);
                if (newTab.id) {
                    SyncManager.clearTombstone('markers', newTab.id);
                }
                this._resetDraftTab();
                this._saveTabs();
                this._sortTabs();
                this.renderTabs();
                this._maybeAutoTagNewTab(newTab);
                Toast(__('loopSavedToast'), 1500, 'success');
                if (this.tabScrollContainer) {
                    setTimeout(() => {
                        const selector = '[data-tab-id="' + newTab.id + '"]';
                        const pill = this.tabScrollContainer.querySelector(selector);
                        if (pill) {
                            this._scrollToCenterPill(pill, true);
                        }
                    }, 60);
                }
            }
            close();
        };

        bindActionWithoutBlurShift(saveBtn, (e) => {
            e.stopPropagation();
            save(input.value.trim());
        });

        bindActionWithoutBlurShift(skipBtn, (e) => {
            e.stopPropagation();
            if (!isEdit) {
                // 跳过备注：直接保存新标签
                save('');
            } else {
                // 取消修改
                close();
            }
        });

        input.addEventListener('keydown', (e) => {
            if (isImeConfirmEnter(e)) {
                e.preventDefault();
                e.stopPropagation();
                save(input.value.trim());
            } else if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                if (!isEdit) {
                    this._resetDraftTab();
                    this.renderTabs();
                }
                close();
            }
        });
    }

    // =====================================================================
    //  Loop Engine (reused from original)
    // =====================================================================
    enableLoop() {
        if (!this.targetVideo || this.loopStartTime === null || this.loopEndTime === null) return;

        this.loopActive = true;
        telemetry.recordFeatureAction('ab_loop_set');
        telemetry.track('loop_toggle', {
            enabled: true,
            interval_sec: Math.round((this.loopEndTime - this.loopStartTime) * 10) / 10
        });

        this.targetVideo.removeEventListener('timeupdate', this._handleLoopTimeUpdate);
        this.targetVideo.addEventListener('timeupdate', this._handleLoopTimeUpdate);

        if (this.targetVideo.currentTime < this.loopStartTime || this.targetVideo.currentTime > this.loopEndTime) {
            this.targetVideo.currentTime = this.loopStartTime;
        }

        this.updateLoopMarkers();
        this.renderProgressMarkers();

        if (window.navigator.vibrate) window.navigator.vibrate([10, 30, 10]);
        this.controlManager?.updatePlayPauseButton();
    }

    disableLoop({ silent = false } = {}) {
        if (!this.loopActive) return;
        this.targetVideo.removeEventListener('timeupdate', this._handleLoopTimeUpdate);
        this.loopActive = false;
        this.loopStartTime = null;
        this.loopEndTime = null;
        this._clearAllTabProgress();
        this.updateLoopMarkers();
        this.renderProgressMarkers();
        this.controlManager?.updatePlayPauseButton();
        if (!silent) {
            Toast(__('loopExitedToast'), 'info');
        }
    }

    /**
     * 检查目标时间是否超出当前循环区间；若超出则自动跳出循环播放
     * @param {number} targetTime 目标跳转时间（秒）
     * @returns {boolean} 是否跳出了循环播放
     */
    checkAndExitLoopIfOutside(targetTime) {
        this.playerCore?.cancelInitialSeekGuard?.();
        // 关键守卫：若当前正处于胶囊编辑状态，严禁因时间跳转超出区间而打断或退出编辑！
        if (this.editingTabId) {
            return false;
        }

        const duration = this.targetVideo && !Number.isNaN(this.targetVideo.duration) ? this.targetVideo.duration : 0;
        const visibleTabs = this.getActiveTimelineTabs();

        // 1. 若存在单点高光选中态且已跳转到邻近窗口外，释放陈旧选中态
        if (!this.loopActive && this.activeTabId && typeof targetTime === 'number' && !Number.isNaN(targetTime)) {
            const activeTab = visibleTabs.find(t => t && t.id === this.activeTabId);
            if (activeTab && activeTab.type === 'highlight' && !isHighlightTabWithinWindow(activeTab, targetTime, duration)) {
                this.activeTabId = null;
            }
        }

        if (!this.loopActive || this.loopStartTime === null || this.loopEndTime === null) {
            // 非循环态手动 Seek（含暂停拖动进度条/评论时间戳跳转）也要即时更新邻近高亮并居中焦点胶囊
            this.syncProximityState({ targetTime, forceCenter: true });
            return false;
        }

        // 允许极小的浮点误差容限（0.05 秒）
        const isOutside = targetTime < (this.loopStartTime - 0.05) || targetTime > (this.loopEndTime + 0.05);
        if (isOutside) {
            this.disableLoop();
            this.activeTabId = null;
            this.renderTabs();
            this.syncProximityState({ targetTime, forceCenter: true });
            if (this.bottomSheet && typeof this.bottomSheet.updateBottomSheet === 'function') {
                this.bottomSheet.updateBottomSheet();
            }
            return true;
        }
        this.syncProximityState({ targetTime, forceCenter: true });
        return false;
    }

    _handleLoopTimeUpdate() {
        if (!this.loopActive || this.loopStartTime === null || this.loopEndTime === null) return;
        const ct = this.targetVideo.currentTime;
        if (ct >= this.loopEndTime || ct < this.loopStartTime) {
            this.totalLoopDurationSec = (this.totalLoopDurationSec || 0) + Math.max(0, this.loopEndTime - this.loopStartTime);
            this.targetVideo.currentTime = this.loopStartTime;
        }
        this.renderProgressMarkers();
        this._updateActiveTabProgress();
    }

    /**
     * 监听视频播放进度：触发状态机评估、邻近高亮与主焦点居中
     * @private
     */
    _handleVideoTimeUpdate() {
        if (!this.targetVideo || !this.tabScrollContainer) return;
        if (this.targetVideo.seeking || this._isSeekingHighlightTab) return;

        const now = Date.now();
        if (this._lastNearCheckTime && now - this._lastNearCheckTime < 120) return;
        this._lastNearCheckTime = now;

        this.syncProximityState({ forceCenter: false });
    }

    /**
     * 统一胶囊状态机同步：
     * 1. 评估全部胶囊互斥主状态 (editing > looping > inside > near > idle) 与唯一主焦点 (isPrimary)
     * 2. 自动清理离开邻近窗口的单点高光粘滞 activeTabId
     * 3. 原子同步胶囊栏、进度条锚点 (.tm-progress-marker-*) 与 BottomSheet 列表行
     * 4. 仅在主焦点切换或 forceCenter=true 时平滑居中目标胶囊，避免连续滚动抖动
     */
    syncProximityState({ targetTime = null, forceCenter = false, skipAutoCenter = false } = {}) {
        if (!this.targetVideo) return null;
        const curTime = (typeof targetTime === 'number' && !Number.isNaN(targetTime))
            ? targetTime
            : this.targetVideo.currentTime;
        if (typeof curTime !== 'number' || Number.isNaN(curTime)) return null;

        const duration = !Number.isNaN(this.targetVideo.duration) ? this.targetVideo.duration : 0;
        const visibleTabs = this.getActiveTimelineTabs();

        // 若单点高光选中态已经远离当前进度且非 seek 过渡态，自动释放
        if (!this.loopActive && this.activeTabId && !this._isSeekingHighlightTab && !this.editingTabId) {
            const activeTab = visibleTabs.find(t => t && t.id === this.activeTabId);
            if (activeTab && activeTab.type === 'highlight' && !isHighlightTabWithinWindow(activeTab, curTime, duration)) {
                this.activeTabId = null;
            }
        }

        const evalResult = evaluateCapsuleStates({
            tabs: visibleTabs,
            curTime,
            duration,
            activeTabId: this.activeTabId,
            loopActive: this.loopActive,
            editingTabId: this.editingTabId,
            prevStates: this._capsuleStates,
            prevPrimaryTabId: this._primaryProximityTabId
        });

        this._capsuleStates = evalResult.byId;
        const prevPrimaryId = this._primaryProximityTabId;
        this._primaryProximityTabId = evalResult.primaryTabId;

        // 1. 同步胶囊滚动条 DOM
        if (this.tabScrollContainer) {
            const pills = this.tabScrollContainer.querySelectorAll('.tm-tab-pill[data-tab-id]');
            pills.forEach((pill) => {
                const id = pill.dataset.tabId;
                const entry = evalResult.byId.get(id) || null;
                applyCapsuleStateClasses(pill, entry, {
                    includeCompatActive: true,
                    syncProgressVar: entry?.type === 'interval'
                });
            });
        }

        // 2. 同步进度条锚点 DOM (tick / range)
        if (this.progressMarkersContainer) {
            const markers = this.progressMarkersContainer.querySelectorAll('[data-tab-id]');
            markers.forEach((marker) => {
                const id = marker.dataset.tabId;
                const entry = evalResult.byId.get(id) || null;
                applyCapsuleStateClasses(marker, entry, {
                    includeCompatActive: false,
                    syncProgressVar: false
                });
            });
        }

        // 3. 同步 BottomSheet 列表行（若已展开或渲染）
        if (this.bottomSheet && this.bottomSheet._sheetList) {
            const rows = this.bottomSheet._sheetList.querySelectorAll('.tm-sheet-item[data-tab-id], .mp-sheet-shared-item[data-tab-id]');
            rows.forEach((row) => {
                const id = row.dataset.tabId;
                const entry = evalResult.byId.get(id) || null;
                applyCapsuleStateClasses(row, entry, {
                    includeCompatActive: true,
                    syncProgressVar: false
                });
            });
        }

        // 4. 仅在主焦点切换或强制居中时触发纯横向居中滚动
        if (!skipAutoCenter && this.tabScrollContainer && evalResult.primaryTabId) {
            const primaryChanged = evalResult.primaryTabId !== prevPrimaryId || evalResult.primaryTabId !== this._lastAutoCenteredTabId;
            if (forceCenter || (primaryChanged && !this._isUserInteractingWithTabs)) {
                const primaryPill = this.tabScrollContainer.querySelector(`.tm-tab-pill[data-tab-id="${evalResult.primaryTabId}"]`);
                if (primaryPill) {
                    this._scrollToCenterPill(primaryPill, forceCenter);
                    this._lastAutoCenteredTabId = evalResult.primaryTabId;
                }
            }
        } else if (!evalResult.primaryTabId) {
            this._lastAutoCenteredTabId = null;
        }

        return evalResult;
    }

    /**
     * 将指定胶囊居中滚动到视口中央 (纯横向动力学计算，绝对不触碰纵向轴与祖先容器，杜绝 Safari 视口错位)
     */
    _scrollToCenterPill(pill, force = false) {
        if (!pill || !this.tabScrollContainer) return;
        if (!force && this._isUserInteractingWithTabs) return;
        const container = this.tabScrollContainer;
        const pillLeft = pill.offsetLeft;
        const pillWidth = pill.offsetWidth;
        const containerWidth = container.clientWidth;
        const targetScrollLeft = pillLeft - (containerWidth / 2) + (pillWidth / 2);

        container.scrollTo({
            left: Math.max(0, targetScrollLeft),
            behavior: 'smooth'
        });
    }

    _clearAllTabProgress() {
        if (!this.tabScrollContainer) return;
        const pills = this.tabScrollContainer.querySelectorAll('.tm-tab-pill');
        pills.forEach(p => p.style.setProperty('--tab-progress', '0'));
    }

    _updateActiveTabProgress() {
        if (!this.targetVideo || !this.tabScrollContainer) return;
        const ct = this.targetVideo.currentTime;
        if (typeof ct !== 'number' || Number.isNaN(ct)) return;

        const visibleTabs = this.getActiveTimelineTabs();
        const pills = this.tabScrollContainer.querySelectorAll('.tm-tab-pill[data-tab-id]');
        pills.forEach((pill) => {
            const id = pill.dataset.tabId;
            const tab = visibleTabs.find(t => t && t.id === id);
            if (!tab || tab.type !== 'interval') return;

            const entry = this._capsuleStates?.get(id);
            const isActiveInterval = (this.loopActive && this.activeTabId === id)
                || entry?.state === CAPSULE_STATES.LOOPING
                || entry?.state === CAPSULE_STATES.INSIDE;

            if (isActiveInterval) {
                const minT = Math.min(tab.startTime, tab.endTime);
                const maxT = Math.max(tab.startTime, tab.endTime);
                const span = maxT - minT;
                const ratio = span > 0 ? Math.max(0, Math.min(1, (ct - minT) / span)) : 0;
                pill.style.setProperty('--tab-progress', ratio.toFixed(4));
            } else {
                pill.style.setProperty('--tab-progress', '0');
            }
        });
    }



    // =====================================================================
    //  Progress Bar Markers (preserved)
    // =====================================================================
    updateLoopMarkers() {
        if (!this.targetVideo || !this.loopStartMarker || !this.loopEndMarker) return;

        const progressBarElement = this.controlManager?.progressBarElement ||
                                   this.loopStartMarker?.parentElement ||
                                   this.playerCore?.uiManager?.shadowRoot?.querySelector('.tm-progress-bar') ||
                                   this.uiElements?.progressBar ||
                                   document.querySelector('.tm-progress-bar');
        if (!progressBarElement) return;

        const duration = this.targetVideo.duration;
        if (duration <= 0) return;

        const updateMarker = (time, marker, isActive) => {
            if (time !== null && !isNaN(time) && time >= 0 && time <= duration) {
                marker.style.left = `${(time / duration) * 100}%`;
                marker.style.display = 'block';
                if (isActive) marker.classList.add('active');
                else marker.classList.remove('active');
            } else {
                marker.style.display = 'none';
                marker.classList.remove('active');
            }
        };

        updateMarker(this.loopStartTime, this.loopStartMarker, this.loopActive);
        updateMarker(this.loopEndTime, this.loopEndMarker, this.loopActive);

        if (this.loopRangeElement) {
            if (this.loopActive && this.loopStartTime !== null && this.loopEndTime !== null) {
                const startPos = (this.loopStartTime / duration) * 100;
                const endPos = (this.loopEndTime / duration) * 100;
                const width = endPos - startPos;
                if (width > 0) {
                    this.loopRangeElement.style.left = `${startPos}%`;
                    this.loopRangeElement.style.width = `${width}%`;
                    this.loopRangeElement.style.display = 'block';
                    this.loopRangeElement.classList.add('active');
                } else {
                    this.loopRangeElement.style.display = 'none';
                }
            } else {
                this.loopRangeElement.classList.remove('active');
                this.loopRangeElement.style.display = 'none';
            }
        }
    }

    // Compat shim: called by EventManager on metadata load
    updateLoopTimeDisplay() {
        // No-op: tab pills show the times directly
    }

    // Compat shim: called by CustomVideoPlayer
    _updateUI() {
        this.renderTabs();
        this.updateLoopMarkers();
    }

    // =====================================================================
    //  URL Hash Backward Compat & Multi-Tabs Parsing
    // =====================================================================
    _parseUrlHashParams() {
        let paramsToParse = [];

        // 1. Parse window.location.hash
        if (window.location.hash) {
            let hash = window.location.hash.substring(1);
            if (hash.startsWith('t=')) hash = hash.substring(2);
            const segments = hash.split(',').map(s => {
                let clean = s.trim();
                if (clean.startsWith('t=')) clean = clean.substring(2);
                return clean;
            }).filter(seg => Boolean(seg) && !seg.includes('mp_capsules='));
            paramsToParse.push(...segments);
        }

        // 2. Parse query parameters in window.location.search (e.g. ?t=75-90 or ?start=10&end=20)
        if (window.location.search) {
            const urlParams = new URLSearchParams(window.location.search);
            const tParam = urlParams.get('t');
            if (tParam) {
                const segments = tParam.split(',').map(s => {
                    let clean = s.trim();
                    if (clean.startsWith('t=')) clean = clean.substring(2);
                    return clean;
                }).filter(Boolean);
                paramsToParse.push(...segments);
            }
            const startParam = urlParams.get('start');
            const endParam = urlParams.get('end');
            if (startParam) {
                if (endParam) {
                    paramsToParse.push(`${startParam}-${endParam}`);
                } else {
                    paramsToParse.push(startParam);
                }
            }
        }

        if (paramsToParse.length === 0) return;
        this._hasUrlDeepLink = true;

        // 3. 清理 URL 中的时间戳/参数，避免 missav 站自带的循环播放与脚本冲突
        try {
            const url = new URL(window.location.href);
            let urlChanged = false;
            if (url.hash) {
                url.hash = '';
                urlChanged = true;
            }
            if (url.searchParams.has('t')) {
                url.searchParams.delete('t');
                urlChanged = true;
            }
            if (url.searchParams.has('start')) {
                url.searchParams.delete('start');
                urlChanged = true;
            }
            if (url.searchParams.has('end')) {
                url.searchParams.delete('end');
                urlChanged = true;
            }
            if (urlChanged) {
                window.history.replaceState(null, '', url.pathname + url.search + url.hash);
            }
        } catch (e) {
            console.error('[MissPlayer] Failed to clear URL query/hash params:', e);
        }

        const handleMeta = () => {
            if (!this.targetVideo) return;
            let firstTabToActivate = null;

            paramsToParse.forEach(segment => {
                if (segment.includes('-')) {
                    const [startStr, endStr] = segment.split('-');
                    const startSec = this._parseTimeString(startStr);
                    const endSec = this._parseTimeString(endStr);
                    if (startSec !== null && endSec !== null) {
                        let existingTab = this.tabs.find(t =>
                            t.type === 'interval' &&
                            Math.abs(t.startTime - startSec) < 1 &&
                            Math.abs(t.endTime - endSec) < 1
                        );
                        if (!existingTab) {
                            existingTab = {
                                id: this._generateId(),
                                type: 'interval',
                                startTime: startSec,
                                endTime: endSec,
                                comment: 'From URL'
                            };
                            this.tabs.push(existingTab);
                        }
                        if (!firstTabToActivate) {
                            firstTabToActivate = existingTab;
                        }
                    }
                } else {
                    const sec = this._parseTimeString(segment);
                    if (sec !== null) {
                        let existingTab = this.tabs.find(t =>
                            t.type === 'highlight' && Math.abs(t.startTime - sec) < 1
                        );
                        if (!existingTab) {
                            existingTab = {
                                id: this._generateId(),
                                type: 'highlight',
                                startTime: sec,
                                comment: 'From URL'
                            };
                            this.tabs.push(existingTab);
                        }
                        if (!firstTabToActivate) {
                            firstTabToActivate = existingTab;
                        }
                    }
                }
            });

            // Save, sort, and render all converted tabs
            this._saveTabs();
            this._sortTabs();
            this.renderTabs();

            // Activate the first tab
            if (firstTabToActivate) {
                if (firstTabToActivate.type === 'highlight') {
                    this.targetVideo.currentTime = firstTabToActivate.startTime;
                    if (this.targetVideo.paused) {
                        if (this.playerCore) this.playerCore.userPauseIntent = false;
                        if (this.controlManager?.playbackController) this.controlManager.playbackController._userPauseIntent = false;
                        this.targetVideo.play().catch(() => {});
                    }
                    this.disableLoop();
                    this.activeTabId = firstTabToActivate.id;
                } else {
                    this.disableLoop();
                    this.activeTabId = firstTabToActivate.id;
                    this.loopStartTime = firstTabToActivate.startTime;
                    this.loopEndTime = firstTabToActivate.endTime;
                    this.enableLoop();
                }
                this.renderTabs();
            }

            if (this.targetVideo) {
                this.targetVideo.removeEventListener('loadedmetadata', handleMeta);
            }
        };

        if (this.targetVideo.readyState >= 1) handleMeta();
        else this.targetVideo.addEventListener('loadedmetadata', handleMeta);
    }

    _parseTimeString(timeString) {
        if (!timeString) return null;
        const clean = timeString.trim();

        // 1. Check hh:mm:ss
        const matchHms = clean.match(/^(\d{2}):(\d{2}):(\d{2})$/);
        if (matchHms) {
            return parseInt(matchHms[1], 10) * 3600 + parseInt(matchHms[2], 10) * 60 + parseInt(matchHms[3], 10);
        }

        // 2. Check mm:ss
        const matchMs = clean.match(/^(\d{1,2}):(\d{2})$/);
        if (matchMs) {
            return parseInt(matchMs[1], 10) * 60 + parseInt(matchMs[2], 10);
        }

        // 3. Check pure number (seconds)
        if (clean.match(/^\d+(\.\d+)?$/)) {
            return parseFloat(clean);
        }

        return null;
    }

    // =====================================================================
    //  Bottom Sheet (delegated to MarkerBottomSheet)
    // =====================================================================
    _bindSwipeUpGesture() {
        return this.bottomSheet.bindSwipeUpGesture();
    }

    _toggleBottomSheet() {
        return this.bottomSheet.toggle();
    }

    _updatePanelPosition() {
        return this.bottomSheet.updatePanelPosition();
    }

    _openBottomSheet() {
        return this.bottomSheet.open();
    }

    _closeBottomSheet() {
        return this.bottomSheet.close();
    }

    _createBottomSheet() {
        return this.bottomSheet.createBottomSheet();
    }

    _updateBottomSheet() {
        return this.bottomSheet.updateBottomSheet();
    }

    renderProgressMarkers() {
        if (!this.progressMarkersContainer || !this.targetVideo) return;
        this.progressMarkersContainer.innerHTML = '';

        // Hide legacy markers so they don't interfere
        if (this.loopStartMarker) this.loopStartMarker.style.display = 'none';
        if (this.loopEndMarker) this.loopEndMarker.style.display = 'none';
        if (this.loopRangeElement) this.loopRangeElement.style.display = 'none';

        const duration = this.targetVideo.duration;
        if (duration <= 0 || isNaN(duration)) {
            // Robust retry fallback: if duration is not loaded yet, listen to timeupdate to render when ready
            if (!this._durationFallbackBound) {
                this._durationFallbackBound = () => {
                    if (!this.targetVideo) return;
                    const dur = this.targetVideo.duration;
                    if (dur > 0 && !isNaN(dur)) {
                        this.renderProgressMarkers();
                        if (this.targetVideo) {
                            this.targetVideo.removeEventListener('timeupdate', this._durationFallbackBound);
                        }
                        this._durationFallbackBound = null;
                    }
                };
                this.targetVideo.addEventListener('timeupdate', this._durationFallbackBound);
            }
            return;
        }

        const visibleTabs = this.getActiveTimelineTabs();
        visibleTabs.forEach((tab, index) => {
            const color = tab.color || this.tabColors[index % this.tabColors.length];
            const startPct = (tab.startTime / duration) * 100;

            if (tab.type === 'highlight') {
                // Highlight point: little vertical tick directly inside the progress bar
                const tick = document.createElement('div');
                tick.className = 'tm-progress-marker-tick';
                if (tab.isAiSuggestion) tick.classList.add('is-ai-suggested');
                if (tab.isSharedPreview) tick.classList.add('is-shared-preview');
                tick.dataset.tabId = tab.id || '';
                tick.style.left = `${startPct}%`;
                tick.style.setProperty('--tab-color', color);
                applyCapsuleStateClasses(tick, this._capsuleStates?.get(tab.id) || null, { includeCompatActive: false });
                tick.addEventListener('click', (e) => {
                    e.stopPropagation();
                    if (this.editingTabId) {
                        if (this.targetVideo) this.targetVideo.currentTime = tab.startTime;
                        return;
                    }
                    this._handleTabClick(tab);
                });
                this.progressMarkersContainer.appendChild(tick);
            } else if (tab.type === 'interval') {
                const endPct = (tab.endTime / duration) * 100;
                const widthPct = endPct - startPct;
                if (widthPct <= 0) return;

                if (this.loopActive && this.activeTabId === tab.id) {
                    // 1. Base active loop range (full width from start to end, light color)
                    const baseRange = document.createElement('div');
                    baseRange.className = 'tm-active-loop-unplayed';
                    baseRange.style.left = `${startPct}%`;
                    baseRange.style.width = `${widthPct}%`;
                    baseRange.style.setProperty('--tab-color', color);
                    this.progressMarkersContainer.appendChild(baseRange);

                    // 2. Played active loop progress (from start to current time, darker color)
                    const clampedCurrent = Math.max(tab.startTime, Math.min(tab.endTime, this.targetVideo.currentTime));
                    const playedPct = ((clampedCurrent - tab.startTime) / duration) * 100;
                    if (playedPct > 0) {
                        const played = document.createElement('div');
                        played.className = 'tm-active-loop-played';
                        played.style.left = `${startPct}%`;
                        played.style.width = `${playedPct}%`;
                        played.style.setProperty('--tab-color', color);
                        this.progressMarkersContainer.appendChild(played);
                    }

                    // Start boundary tick
                    const startTick = document.createElement('div');
                    startTick.className = 'tm-active-loop-boundary start';
                    startTick.style.left = `${startPct}%`;
                    startTick.style.setProperty('--tab-color', color);
                    this.progressMarkersContainer.appendChild(startTick);

                    // End boundary tick
                    const endTick = document.createElement('div');
                    endTick.className = 'tm-active-loop-boundary end';
                    endTick.style.left = `${endPct}%`;
                    endTick.style.setProperty('--tab-color', color);
                    this.progressMarkersContainer.appendChild(endTick);
                } else {
                    // Inactive loop range: thin translucent bar below bottom edge
                    const range = document.createElement('div');
                    range.className = 'tm-progress-marker-range';
                    if (tab.isSharedPreview) range.classList.add('is-shared-preview');
                    range.dataset.tabId = tab.id || '';
                    range.style.left = `${startPct}%`;
                    range.style.width = `${widthPct}%`;
                    range.style.setProperty('--tab-color', color);
                    applyCapsuleStateClasses(range, this._capsuleStates?.get(tab.id) || null, { includeCompatActive: false });
                    range.addEventListener('click', (e) => {
                        e.stopPropagation();
                        if (this.editingTabId) {
                            if (this.targetVideo) this.targetVideo.currentTime = tab.startTime;
                            return;
                        }
                        this._handleTabClick(tab);
                    });
                    this.progressMarkersContainer.appendChild(range);
                }
            }
        });
    }

    // =====================================================================
    //  Persistence
    // =====================================================================
    _sortTabs() {
        this.tabs.sort((a, b) => a.startTime - b.startTime);
    }

    _saveTabs() {
        if (!this.storageKey) return;
        const now = Date.now();
        const persistable = this.tabs
            .filter((t) => t && !t.isAiSuggestion)
            .map(t => {
                const copy = { ...t };
                if (!copy.createdAt) copy.createdAt = now;
                if (!copy.updatedAt) copy.updatedAt = now;
                return copy;
            });
        this._sortTabs();
        setValue(this.storageKey, persistable);

        // 广播标签更新事件，通知评论区同步更新已收藏角标 (✓)
        try {
            window.dispatchEvent(new CustomEvent('mp_tabs_updated', { detail: this.tabs }));
        } catch (_) {}

        // 触发自动智能合并同步 (数据变更，防抖 5 秒)
        try {
            SyncManager.triggerAutoSync(this.playerCore?.options?.playerState, 'change');
        } catch (_) {}

        // 遥测上报：收集/标记的时间戳与时间片段
        try {
            if (Array.isArray(this.tabs) && this.tabs.length > 0) {
                const latest = this.tabs[this.tabs.length - 1];
                if (latest) {
                    telemetry.trackTimestampCollect({
                        type: latest.type || 'point',
                        startTime: latest.startTime,
                        endTime: latest.endTime,
                        comment: latest.comment || ''
                    });
                }
            }
        } catch (_) {}
    }

    _loadTabs() {
        if (!this.storageKey) {
            this.tabs = [];
            return;
        }
        const saved = getValue(this.storageKey, []);
        const now = Date.now();
        this.tabs = (Array.isArray(saved) ? saved : [])
            .filter(t => t && typeof t === 'object')
            .map((t, index) => {
                const item = { ...t };
                if (!item.id) item.id = this._generateId();
                if (!item.createdAt) item.createdAt = now;
                if (!item.updatedAt) item.updatedAt = item.createdAt;
                if (!item.color) item.color = this.tabColors[index % this.tabColors.length];
                return item;
            });
        this._sortTabs();
    }

    _generateId() {
        return Date.now().toString(36) + Math.random().toString(36).substr(2, 5);
    }

    // =====================================================================
    //  Lifecycle
    // =====================================================================
    cleanup() {
        this.disableLoop();
        if (this._activeRemarkClose) {
            this._activeRemarkClose();
            this._activeRemarkClose = null;
        }
        document.removeEventListener('click', this._handleOutsideClickForEdit);
        if (this._onSyncAppliedBound) {
            window.removeEventListener('mp_sync_applied', this._onSyncAppliedBound);
            window.removeEventListener('mp_avcode_migrated', this._onSyncAppliedBound);
            this._onSyncAppliedBound = null;
        }
        if (this._onSharedCapsulesArrivedBound) {
            window.removeEventListener('mp_shared_capsules_arrived', this._onSharedCapsulesArrivedBound);
            this._onSharedCapsulesArrivedBound = null;
        }
        if (this._onWindowMouseMoveBound) {
            window.removeEventListener('mousemove', this._onWindowMouseMoveBound);
            this._onWindowMouseMoveBound = null;
        }
        if (this._onWindowMouseUpBound) {
            window.removeEventListener('mouseup', this._onWindowMouseUpBound);
            this._onWindowMouseUpBound = null;
        }
        if (this.targetVideo && this._onVideoTimeUpdateBound) {
            this.targetVideo.removeEventListener('timeupdate', this._onVideoTimeUpdateBound);
            this._onVideoTimeUpdateBound = null;
        }
        if (this.targetVideo && this._onVideoSeekedBound) {
            this.targetVideo.removeEventListener('seeked', this._onVideoSeekedBound);
            this._onVideoSeekedBound = null;
        }
        if (this.targetVideo && this._onDurationChangeBound) {
            this.targetVideo.removeEventListener('durationchange', this._onDurationChangeBound);
            this._onDurationChangeBound = null;
        }
        if (this.targetVideo && this._onLoadedMetaBound) {
            this.targetVideo.removeEventListener('loadedmetadata', this._onLoadedMetaBound);
            this._onLoadedMetaBound = null;
        }
        this._hasUrlDeepLink = false;
        if (this.targetVideo && this._durationFallbackBound) {
            this.targetVideo.removeEventListener('timeupdate', this._durationFallbackBound);
            this._durationFallbackBound = null;
        }
        if (this.bottomSheet) {
            this.bottomSheet.cleanup();
        }
        if (this.clipPopover) {
            this.clipPopover.cleanup();
            this.clipPopover = null;
        }
        if (this._userScrollTimer) {
            clearTimeout(this._userScrollTimer);
            this._userScrollTimer = null;
        }
        if (this._seekHighlightReleaseTimer) {
            clearTimeout(this._seekHighlightReleaseTimer);
            this._seekHighlightReleaseTimer = null;
        }
        if (this._longPressTimer) {
            clearTimeout(this._longPressTimer);
            this._longPressTimer = null;
        }
        this.sharedPreviewBar = null;
        this._pendingSharedToast = null;
        this._initialDeepLinkTargetTime = null;
    }

    _handleIncomingSharedCapsules() {
        this._initialDeepLinkTargetTime = null;
        this.checkAndLoadDeepLinkCapsules();
        this.renderTabs();
        this.bottomSheet?.updateBottomSheet();

        const targetTime = this.getInitialDeepLinkTargetTime();
        const progressMgr = this.playerCore?.uiManager?.progressManager || this.playerCore?.progressManager;
        if (targetTime !== null && this.targetVideo) {
            this.playerCore?.cancelInitialSeekGuard?.();
            if ((this.targetVideo.readyState || 0) >= 1) {
                try {
                    this.targetVideo.currentTime = targetTime;
                } catch (_) {}
                progressMgr?.updateProgressBar?.();
                progressMgr?.updateCurrentTimeDisplay?.();
                this.syncProximityState({ targetTime, forceCenter: true });
            } else {
                this.playerCore?.armInitialHighlightSeek?.(targetTime, {
                    progressManager: progressMgr,
                    loopManager: this
                });
            }
        }

        const previewSpeed = this.getSharedPreviewPlaybackRate();
        if (previewSpeed !== null && this.targetVideo) {
            try {
                this.targetVideo.playbackRate = previewSpeed;
            } catch (_) {}
            if (this.playerCore) {
                this.playerCore._activePlaybackRateTarget = previewSpeed;
                if (this.playerCore.videoState) {
                    this.playerCore.videoState.playbackRate = previewSpeed;
                }
            }
            this.controlManager?.playbackController?.syncPlaybackRateSlider?.(previewSpeed);
        }

        this.consumePendingSharedToast();
    }

    checkAndLoadDeepLinkCapsules() {
        if (!hasDeepLinkEnabled(this.playerCore?.options?.playerState)) {
            return;
        }

        const session = capturePendingSharedCapsules();
        if (!session) return;

        clearSharedCapsulesHashFromUrl();
        consumeSharedCapsulesHandoff();

        const firstTarget = session.capsules[0]?.startTime;
        if (!session.appliedInitialSeek && typeof firstTarget === 'number' && Number.isFinite(firstTarget)) {
            this._hasUrlDeepLink = true;
            this._initialDeepLinkTargetTime = firstTarget;
            session.appliedInitialSeek = true;
        }

        const unsaved = session.capsules.filter((c) => !isSharedCapsuleDuplicate(c, this.tabs, 5));
        if (unsaved.length === 0) {
            dismissSharedCapsulesSession();
            this.sharedPreviewSession = null;
            this.viewScope = 'personal';
            this._pendingSharedToast = {
                msg: __('sharedPreviewAlreadySaved'),
                duration: 2600,
                type: 'info'
            };
            return;
        }

        session.isCodeMismatch = isVideoCodeMismatch(session.videoCode, this.videoCode);
        this.sharedPreviewSession = session;
        this.viewScope = 'shared';

        if (!session.toasted) {
            session.toasted = true;
            this._pendingSharedToast = {
                msg: _f('loopExternalDetectedToast', { n: session.capsules.length }),
                duration: 3200,
                type: 'info'
            };
        }
    }

}
