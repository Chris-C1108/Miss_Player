import { collectQuickChipCandidates, recordQuickChipUsage } from './tagTaxonomy.js';
import { copyToClipboard, Toast, createModal, isImeConfirmEnter, formatCompactTime } from '../../utils/index.js';
import { SyncManager } from '../../sync/index.js';
import { __, _f } from '../../constants/i18n.js';
import { LOOP_INTERVAL, CLOSE_LINE, ICON_TRASH, ICON_SHARE_LINK, ICON_UNDO, ICON_DOWNLOAD } from '../../constants/icons.js';
import { UIManager } from '../ui/UIManager.js';
import { SURFACE_TYPES, bindKeepFocusAction, bindActionWithoutBlurShift } from '../state/UISurfaceMachine.js';
import { applyCapsuleStateClasses } from './capsuleStateMachine.js';
import { isSharedCapsuleDuplicate, SHARED_CAPSULE_COLOR } from './sharedCapsules.js';

/**
 * MarkerBottomSheet — 循环片段与时间戳标签管理底部浮层面板
 */
export class MarkerBottomSheet {
    /**
     * @param {import('./LoopManager.js').LoopManager} loopManager
     */
    constructor(loopManager) {
        this.loopManager = loopManager;
        this._sheetOverlay = null;
        this._sheetPanel = null;
        this._sheetList = null;
        this._sheetCountBadge = null;
        this._selectAllCheckbox = null;
        this._shareBtn = null;
        this._undoBtn = null;
        this._undoTimer = null;
        this._deletedHistory = [];
        this._selectedTabIds = new Set();
        this._lastInputTouchTime = 0;
        this._accessoryBar = null;
        this._accessoryStrip = null;
        this._accessoryExtra = null;
        this._activeNoteContext = null;
        this._accessoryBlurTimer = null;
        this._accessoryTouchActive = false;
        this._accessoryExtraOpen = false;
    }

    get tabs() {
        return this.loopManager.tabs;
    }

    get activeTabId() {
        return this.loopManager.activeTabId;
    }

    get tabColors() {
        return this.loopManager.tabColors;
    }

    get tabAddBtn() {
        return this.loopManager.tabAddBtn;
    }

    get tabScrollContainer() {
        return this.loopManager.tabScrollContainer;
    }

    get targetVideo() {
        return this.loopManager.targetVideo;
    }

    get uiElements() {
        return this.loopManager.uiElements;
    }

    bindSwipeUpGesture() {
        const el = this.tabScrollContainer?.parentElement; // .tm-loop-control-row
        if (!el) return;

        let startY = 0;
        let startX = 0;
        let tracking = false;

        el.addEventListener('touchstart', (e) => {
            const touch = e.touches[0];
            startY = touch.clientY;
            startX = touch.clientX;
            tracking = true;
        }, { passive: true });

        el.addEventListener('touchend', (e) => {
            if (!tracking) return;
            tracking = false;
            const touch = e.changedTouches[0];
            const dy = touch.clientY - startY;
            const dx = Math.abs(touch.clientX - startX);
            // Swipe up: dy < -40 and more vertical than horizontal
            if (dy < -40 && Math.abs(dy) > dx) {
                e.stopPropagation();
                this.open();
            }
        });
    }

    toggle() {
        if (this._sheetPanel && this._sheetPanel.classList.contains('visible')) {
            this.close();
        } else {
            this.open();
        }
    }

    updatePanelPosition() {
        if (!this._sheetPanel) return;
        const isLandscape = (typeof window !== 'undefined' && window.innerWidth > window.innerHeight);
        if (!isLandscape) {
            // 移动端竖屏下：作为标准的顶级全宽 BottomSheet，清空所有行内绝对坐标，完全交由纯 CSS 规则与键盘自适应调度
            this._sheetPanel.style.bottom = '';
            this._sheetPanel.style.maxHeight = '';
            return;
        }

        const parentContainer = this.tabAddBtn?.closest('.tm-control-buttons') ||
                                this.loopManager?.controlManager?.controlButtonsContainer ||
                                this.uiElements?.controlButtons ||
                                document.querySelector('.tm-control-buttons');
        const loopRow = this.tabAddBtn?.closest('.tm-loop-control-row') || this.tabAddBtn?.parentElement;
        const handleContainer = this.uiElements?.handleContainer || document.querySelector('.tm-handle-container');
        
        if (parentContainer && loopRow) {
            const parentRect = parentContainer.getBoundingClientRect();
            const loopRect = loopRow.getBoundingClientRect();
            // 计算从 parentContainer 底部到 loopRow 底部的距离，作为 bottom 偏移量
            const bottomOffset = Math.max(0, parentRect.bottom - loopRect.bottom);
            this._sheetPanel.style.bottom = `${bottomOffset}px`;

            if (handleContainer) {
                const handleRect = handleContainer.getBoundingClientRect();
                // 顶部低于 handleContainer
                const availableHeight = loopRect.bottom - handleRect.bottom - 10;
                if (availableHeight > 80) {
                    this._sheetPanel.style.maxHeight = `${availableHeight}px`;
                    return;
                }
            }
        }
        this._sheetPanel.style.maxHeight = 'calc(100vh - 120px)';
    }

    open() {
        const surfaceMachine = this.loopManager?.playerCore?.surfaceMachine || this.loopManager?.controlManager?.uiManager?.surfaceMachine;
        if (surfaceMachine) {
            surfaceMachine.activate(SURFACE_TYPES.MARKER_SHEET, () => this.close());
        }
        if (!this._sheetOverlay || !this._sheetPanel) this.createBottomSheet();
        this.updateBottomSheet();
        this.updatePanelPosition();
        if (this._sheetOverlay) this._sheetOverlay.classList.add('visible');
        if (this._sheetPanel) this._sheetPanel.classList.add('visible');
        const playerContainer = this._sheetPanel?.closest?.('.tm-player-container') ||
            document.querySelector('miss-player-root')?.shadowRoot?.querySelector('.tm-player-container');
        if (playerContainer) {
            playerContainer.classList.add('has-sheet-open');
        }
    }

    close() {
        this._deactivateNoteAccessory({ immediate: true });
        if (this._sheetPanel) {
            const root = this._sheetPanel.getRootNode?.();
            const active = (root && root.activeElement) ? root.activeElement : document.activeElement;
            if (active && this._sheetPanel.contains(active) && typeof active.blur === 'function') {
                active.blur();
            }
            this._sheetPanel.classList.remove('visible');
        }
        if (this._sheetOverlay) this._sheetOverlay.classList.remove('visible');
        const playerContainer = this._sheetPanel?.closest?.('.tm-player-container') ||
            document.querySelector('miss-player-root')?.shadowRoot?.querySelector('.tm-player-container');
        if (playerContainer) {
            playerContainer.classList.remove('has-sheet-open');
        }
        const surfaceMachine = this.loopManager?.playerCore?.surfaceMachine || this.loopManager?.controlManager?.uiManager?.surfaceMachine;
        if (surfaceMachine) {
            surfaceMachine.deactivate(SURFACE_TYPES.MARKER_SHEET);
        }
    }

    createBottomSheet() {
        const parentContainer = this.tabAddBtn?.closest('.tm-control-buttons') ||
                                this.loopManager?.controlManager?.controlButtonsContainer ||
                                this.uiElements?.controlButtons ||
                                document.querySelector('.tm-control-buttons');
        if (!parentContainer) return;

        if (this._sheetOverlay) this._sheetOverlay.remove();
        if (this._sheetPanel) this._sheetPanel.remove();

        // 蒙版背景
        this._sheetOverlay = document.createElement('div');
        this._sheetOverlay.className = 'tm-bottom-sheet-overlay';
        this._sheetOverlay.addEventListener('click', (e) => {
            e.stopPropagation();
            // 幽灵误触防御 (Ghost Click Guard): 若 450ms 内触碰过输入框或面板刚刚位移，严禁意外关闭高光底栏
            if (Date.now() - (this._lastInputTouchTime || 0) < 450) {
                return;
            }
            this.close();
        });

        this._sheetOverlay.addEventListener('touchmove', (e) => {
            if (e.cancelable) {
                e.preventDefault();
            }
        }, { passive: false });

        // 模态框面板
        this._sheetPanel = document.createElement('div');
        this._sheetPanel.className = 'tm-bottom-sheet-panel';
        this._sheetPanel.addEventListener('click', (e) => e.stopPropagation());
        this._sheetPanel.addEventListener('touchstart', () => {
            this._lastInputTouchTime = Date.now();
        }, { passive: true });
        this._sheetPanel.addEventListener('pointerdown', () => {
            this._lastInputTouchTime = Date.now();
        }, { passive: true });

        const stopContextMenu = (e) => {
            const tag = e.target?.tagName?.toLowerCase();
            if (tag === 'input' || tag === 'textarea' || Boolean(e.target?.isContentEditable)) {
                return;
            }
            e.preventDefault();
            e.stopPropagation();
        };
        this._sheetOverlay.addEventListener('contextmenu', stopContextMenu, true);
        this._sheetPanel.addEventListener('contextmenu', stopContextMenu, true);

        // 统一单行顶栏：全选 + 标题 + 数量徽标 | 撤销 + 分享 + 关闭
        const header = document.createElement('div');
        header.className = 'tm-sheet-header';

        const titleWrapper = document.createElement('div');
        titleWrapper.className = 'mp-sheet-title-wrap';

        const selectAllCheckbox = document.createElement('input');
        selectAllCheckbox.type = 'checkbox';
        selectAllCheckbox.className = 'tm-sheet-select-all tm-tag-checkbox';
        selectAllCheckbox.title = __('markerSelectAllTitle');
        this._selectAllCheckbox = selectAllCheckbox;

        selectAllCheckbox.addEventListener('change', (e) => {
            e.stopPropagation();
            e.target.indeterminate = false;
            const checked = e.target.checked;
            this._selectedTabIds.clear();
            if (checked) {
                this.tabs.forEach(t => this._selectedTabIds.add(t.id));
            }
            this.updateBottomSheet();
        });

        const title = document.createElement('div');
        title.className = 'tm-bottom-sheet-title';
        title.textContent = __('sheetTitle') || '高光片段';

        const countBadge = document.createElement('span');
        countBadge.className = 'tm-sheet-count-badge';
        this._sheetCountBadge = countBadge;

        titleWrapper.appendChild(selectAllCheckbox);
        titleWrapper.appendChild(title);
        titleWrapper.appendChild(countBadge);

        const headerActions = document.createElement('div');
        headerActions.className = 'mp-sheet-header-actions';

        const undoBtn = document.createElement('button');
        undoBtn.className = 'tm-sheet-undo-btn mp-sheet-undo-btn';
        undoBtn.title = __('undoDelete') || '撤销删除';
        this._undoBtn = undoBtn;

        bindActionWithoutBlurShift(undoBtn, () => {
            const item = this._deletedHistory.pop();
            if (item && item.tab) {
                if (item.tab.id) {
                    SyncManager.clearTombstone('markers', item.tab.id);
                }
                this.loopManager.tabs.splice(item.index, 0, item.tab);
                this.loopManager._saveTabs();
                this.loopManager.renderTabs();
                this.updateBottomSheet();
                Toast(__('undoRestored') || '已恢复片段', 1200, 'success');
            }
            if (this._deletedHistory.length === 0) {
                undoBtn.classList.remove('is-active');
                if (this._undoTimer) clearInterval(this._undoTimer);
            }
        }, (t) => { this._lastInputTouchTime = t; });

        const shareBtn = document.createElement('button');
        shareBtn.className = 'tm-sheet-share-btn mp-sheet-share-btn';
        shareBtn.title = __('shareSelected') || '分享高光片段';
        this._shareBtn = shareBtn;
        this._syncShareBtnLabel();

        bindActionWithoutBlurShift(shareBtn, () => {
            if (this.tabs.length === 0) {
                Toast(__('markerNoShareToast'), 1400, 'info');
                return;
            }
            const selected = this._selectedTabIds.size > 0
                ? this.tabs.filter(t => this._selectedTabIds.has(t.id))
                : [...this.tabs];
            if (selected.length === 0) {
                Toast(__('selectToShare') || '请先勾选需要分享的片段', 1500, 'info');
                return;
            }
            this._showShareModal(selected);
        }, (t) => { this._lastInputTouchTime = t; });

        const closeBtn = document.createElement('button');
        closeBtn.className = 'tm-sheet-close-btn';
        closeBtn.innerHTML = CLOSE_LINE;
        closeBtn.title = __('cancel') || '关闭';
        bindActionWithoutBlurShift(closeBtn, () => this.close(), (t) => { this._lastInputTouchTime = t; });

        headerActions.appendChild(undoBtn);
        headerActions.appendChild(shareBtn);
        headerActions.appendChild(closeBtn);

        header.appendChild(titleWrapper);
        header.appendChild(headerActions);

        // 滚动列表容器
        this._sheetList = document.createElement('div');
        this._sheetList.className = 'tm-bottom-sheet-list';

        // 备注输入聚焦时自动激活的极简快捷词 Accessory Bar（紧贴键盘上沿，不增加行内按钮与列表挤压）
        this._buildAccessoryBar();

        this._sheetPanel.appendChild(header);
        this._sheetPanel.appendChild(this._sheetList);
        if (this._accessoryBar) {
            this._sheetPanel.appendChild(this._accessoryBar);
        }

        const rootHost = document.querySelector('miss-player-root');
        const shadow = rootHost?.shadowRoot;
        const playerContainer = shadow?.querySelector('.tm-player-container') ||
                                this.loopManager?.controlManager?.playerCore?.uiManager?.playerContainer ||
                                shadow;
        if (!playerContainer) return;
        playerContainer.appendChild(this._sheetOverlay);

        // 统一直接挂载到 Shadow DOM 内部顶级容器，彻底阻断挂在宿主 document.body 导致的 Safari 原生滚动暴走
        playerContainer.appendChild(this._sheetPanel);
    }

    _syncShareBtnLabel() {
        const totalCount = this.tabs.length;
        const selectedCount = this.tabs.filter(t => this._selectedTabIds.has(t.id)).length;
        if (this._sheetCountBadge) {
            this._sheetCountBadge.textContent = (selectedCount > 0 && selectedCount < totalCount)
                ? `${selectedCount}/${totalCount}`
                : `${totalCount}`;
            this._sheetCountBadge.classList.toggle('has-selection', selectedCount > 0);
        }
        if (this._shareBtn) {
            const label = selectedCount > 0 ? _f('markerShareBtnCount', { n: selectedCount }) : __('markerShareBtn');
            this._shareBtn.innerHTML = `${ICON_SHARE_LINK}<span>${label}</span>`;
            this._shareBtn.classList.toggle('is-disabled', totalCount === 0);
            this._shareBtn.classList.toggle('has-selection', selectedCount > 0);
        }
        if (this._selectAllCheckbox) {
            const hasTabs = totalCount > 0;
            this._selectAllCheckbox.classList.toggle('is-hidden', !hasTabs);
            this._selectAllCheckbox.checked = hasTabs && selectedCount === totalCount;
            this._selectAllCheckbox.indeterminate = hasTabs && selectedCount > 0 && selectedCount < totalCount;
        }
    }

    _renderSharedPreviewSection(session) {
        const section = document.createElement('div');
        section.className = 'mp-sheet-shared-section';

        const header = document.createElement('div');
        header.className = 'mp-sheet-shared-header';

        const titleGroup = document.createElement('div');
        titleGroup.className = 'mp-sheet-shared-title-group';

        const dot = document.createElement('span');
        dot.className = 'mp-shared-bar-dot';
        dot.setAttribute('aria-hidden', 'true');

        const titleEl = document.createElement('span');
        titleEl.className = 'mp-sheet-shared-title';
        titleEl.textContent = __('sharedPreviewSheetTitle');

        const unsavedTag = document.createElement('span');
        unsavedTag.className = 'mp-sheet-shared-unsaved-tag';
        unsavedTag.textContent = __('sharedPreviewUnsavedTag');

        titleGroup.appendChild(dot);
        titleGroup.appendChild(titleEl);
        titleGroup.appendChild(unsavedTag);

        if (typeof session.speed === 'number' && Number.isFinite(session.speed)) {
            const speedBadge = document.createElement('span');
            speedBadge.className = 'mp-shared-speed-badge';
            speedBadge.textContent = `${session.speed.toFixed(1)}x`;
            titleGroup.appendChild(speedBadge);
        }

        const actions = document.createElement('div');
        actions.className = 'mp-sheet-shared-header-actions';

        const unsavedCount = this.loopManager.getUnsavedSharedCapsulesCount();
        const saveAllBtn = document.createElement('button');
        saveAllBtn.type = 'button';
        saveAllBtn.className = 'mp-sheet-shared-save-all-btn';
        saveAllBtn.textContent = unsavedCount === session.capsules.length
            ? __('sharedPreviewSaveAll')
            : _f('sharedPreviewSaveRemaining', { n: unsavedCount });
        bindActionWithoutBlurShift(saveAllBtn, () => {
            this.loopManager.saveAllSharedCapsules();
        }, (t) => { this._lastInputTouchTime = t; });

        const exitBtn = document.createElement('button');
        exitBtn.type = 'button';
        exitBtn.className = 'mp-sheet-shared-exit-btn';
        exitBtn.textContent = __('sharedPreviewExit');
        bindActionWithoutBlurShift(exitBtn, () => {
            this.loopManager.dismissSharedPreview();
        }, (t) => { this._lastInputTouchTime = t; });

        actions.appendChild(saveAllBtn);
        actions.appendChild(exitBtn);

        header.appendChild(titleGroup);
        header.appendChild(actions);
        section.appendChild(header);

        if (session.isCodeMismatch) {
            const mismatchEl = document.createElement('div');
            mismatchEl.className = 'mp-sheet-shared-mismatch';
            mismatchEl.textContent = _f('sharedPreviewCodeMismatchDesc', {
                sharedCode: session.videoCode,
                currentCode: this.loopManager.videoCode || ''
            });
            section.appendChild(mismatchEl);
        }

        const list = document.createElement('div');
        list.className = 'mp-sheet-shared-list';

        session.capsules.forEach((sharedTab) => {
            const color = sharedTab.color || SHARED_CAPSULE_COLOR;
            const row = document.createElement('div');
            row.className = 'mp-sheet-shared-item';
            row.dataset.tabId = sharedTab.id || '';

            const timeContainer = document.createElement('div');
            timeContainer.className = 'tm-sheet-item-time-container';

            if (sharedTab.type === 'highlight') {
                const pill = document.createElement('button');
                pill.type = 'button';
                pill.className = 'tm-sheet-time-pill is-shared-preview';
                pill.style.setProperty('--tab-color', color);
                pill.textContent = formatCompactTime(sharedTab.startTime);
                pill.title = __('markerJumpPillTitle');
                pill.addEventListener('click', () => {
                    this.loopManager.setViewScope('shared');
                    this.loopManager._handleTabClick(sharedTab);
                });
                timeContainer.appendChild(pill);
            } else {
                const pill = document.createElement('div');
                pill.className = 'tm-sheet-time-pill interval is-shared-preview';
                pill.style.setProperty('--tab-color', color);

                const startSpan = document.createElement('span');
                startSpan.className = 'tm-time-part start';
                startSpan.textContent = formatCompactTime(sharedTab.startTime);
                startSpan.title = __('markerJumpStartTitle');
                startSpan.addEventListener('click', (e) => {
                    e.stopPropagation();
                    this.loopManager.setViewScope('shared');
                    this.loopManager._handleTabClick(sharedTab);
                });

                const sepSpan = document.createElement('span');
                sepSpan.className = 'tm-time-sep';
                sepSpan.textContent = '~';

                const endSpan = document.createElement('span');
                endSpan.className = 'tm-time-part end';
                endSpan.textContent = formatCompactTime(sharedTab.endTime);
                endSpan.title = __('markerJumpEndTitle');
                endSpan.addEventListener('click', (e) => {
                    e.stopPropagation();
                    if (this.targetVideo) {
                        this.targetVideo.currentTime = sharedTab.endTime;
                    }
                });

                pill.appendChild(startSpan);
                pill.appendChild(sepSpan);
                pill.appendChild(endSpan);

                if (this.loopManager.activeTabId === sharedTab.id && this.loopManager.loopActive) {
                    pill.classList.add('looping');
                    const badge = document.createElement('span');
                    badge.className = 'tm-tab-loop-badge';
                    badge.setAttribute('aria-hidden', 'true');
                    badge.innerHTML = LOOP_INTERVAL;
                    pill.insertBefore(badge, startSpan);
                }

                pill.addEventListener('click', () => {
                    this.loopManager.setViewScope('shared');
                    this.loopManager._handleTabClick(sharedTab);
                });

                timeContainer.appendChild(pill);
            }

            const noteEl = document.createElement('div');
            noteEl.className = 'mp-sheet-shared-note';
            if (sharedTab.comment) {
                noteEl.textContent = sharedTab.comment;
            }

            row.appendChild(timeContainer);
            row.appendChild(noteEl);

            const isSaved = isSharedCapsuleDuplicate(sharedTab, this.tabs, 5);
            if (isSaved) {
                const badge = document.createElement('span');
                badge.className = 'mp-sheet-shared-saved-badge';
                badge.textContent = __('sharedPreviewSavedBadge');
                row.appendChild(badge);
            } else {
                const saveBtn = document.createElement('button');
                saveBtn.type = 'button';
                saveBtn.className = 'mp-sheet-shared-save-btn';
                saveBtn.textContent = __('sharedPreviewSaveOne');
                bindActionWithoutBlurShift(saveBtn, () => {
                    this.loopManager.saveSingleSharedCapsule(sharedTab.id);
                }, (t) => { this._lastInputTouchTime = t; });
                row.appendChild(saveBtn);
            }

            list.appendChild(row);
        });

        section.appendChild(list);
        return section;
    }

    _buildAccessoryBar() {
        if (this._accessoryBar) this._accessoryBar.remove();

        const bar = document.createElement('div');
        bar.className = 'mp-sheet-accessory-bar';
        bar.setAttribute('aria-label', __('markerQuickTagTitle'));

        const strip = document.createElement('div');
        strip.className = 'mp-sheet-accessory-strip';

        const extra = document.createElement('div');
        extra.className = 'mp-sheet-accessory-extra';

        bar.appendChild(strip);
        bar.appendChild(extra);

        bar.addEventListener('mousedown', (e) => {
            this._lastInputTouchTime = Date.now();
            if (e.cancelable) e.preventDefault();
        });
        bar.addEventListener('touchstart', () => {
            this._lastInputTouchTime = Date.now();
            this._accessoryTouchActive = true;
            if (this._accessoryBlurTimer) {
                clearTimeout(this._accessoryBlurTimer);
                this._accessoryBlurTimer = null;
            }
        }, { passive: true, capture: true });
        const releaseTouch = () => {
            setTimeout(() => {
                this._accessoryTouchActive = false;
            }, 180);
        };
        bar.addEventListener('touchend', releaseTouch, { passive: true, capture: true });
        bar.addEventListener('touchcancel', releaseTouch, { passive: true, capture: true });

        this._accessoryBar = bar;
        this._accessoryStrip = strip;
        this._accessoryExtra = extra;
    }

    _createAccessoryChip(token, { isPersonal = false } = {}) {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = isPersonal
            ? 'mp-sheet-accessory-chip is-personal'
            : 'mp-sheet-accessory-chip';
        chip.dataset.tag = token;
        chip.textContent = token;
        if (isPersonal) {
            chip.title = __('markerAccessoryPersonalBadge');
        }
        bindKeepFocusAction(chip, () => {
            this._toggleTokenOnActiveNote(token);
        }, () => this._activeNoteContext?.input, {
            alwaysFocus: true,
            allowScroll: true,
            getScrollContainer: () => this._accessoryStrip,
            onTouchTimestamp: (ts) => { this._lastInputTouchTime = ts; }
        });
        return chip;
    }

    _renderAccessoryChips() {
        if (!this._accessoryStrip || !this._accessoryExtra) return;
        this._accessoryStrip.innerHTML = '';
        this._accessoryExtra.innerHTML = '';

        const { personalTokens, coreTokens, extraTokens } = collectQuickChipCandidates({
            currentTabs: this.tabs,
            maxPersonal: 5
        });

        personalTokens.forEach((token) => {
            this._accessoryStrip.appendChild(this._createAccessoryChip(token, { isPersonal: true }));
        });
        coreTokens.forEach((token) => {
            this._accessoryStrip.appendChild(this._createAccessoryChip(token));
        });

        if (extraTokens.length > 0) {
            const moreBtn = document.createElement('button');
            moreBtn.type = 'button';
            moreBtn.className = 'mp-sheet-accessory-more-btn';
            moreBtn.textContent = '···';
            moreBtn.title = __('markerMoreTagsTitle');
            moreBtn.classList.toggle('is-active', Boolean(this._accessoryExtraOpen));
            bindKeepFocusAction(moreBtn, () => {
                this._accessoryExtraOpen = !this._accessoryExtraOpen;
                this._accessoryExtra?.classList.toggle('is-open', this._accessoryExtraOpen);
                moreBtn.classList.toggle('is-active', this._accessoryExtraOpen);
            }, () => this._activeNoteContext?.input, {
                alwaysFocus: true,
                allowScroll: true,
                getScrollContainer: () => this._accessoryStrip,
                onTouchTimestamp: (ts) => { this._lastInputTouchTime = ts; }
            });
            this._accessoryStrip.appendChild(moreBtn);

            extraTokens.forEach((token) => {
                this._accessoryExtra.appendChild(this._createAccessoryChip(token));
            });
            this._accessoryExtra.classList.toggle('is-open', Boolean(this._accessoryExtraOpen));
        } else {
            this._accessoryExtraOpen = false;
            this._accessoryExtra.classList.remove('is-open');
        }
    }

    _syncAccessorySelectedState() {
        if (!this._accessoryBar) return;
        const raw = this._activeNoteContext?.input?.value || '';
        const currentTokens = new Set(raw.split(/\s+/).filter(Boolean));
        this._accessoryBar.querySelectorAll('.mp-sheet-accessory-chip').forEach((chipEl) => {
            chipEl.classList.toggle('is-selected', currentTokens.has(chipEl.dataset.tag));
        });
    }

    _toggleTokenOnActiveNote(token) {
        const ctx = this._activeNoteContext;
        if (!ctx || !ctx.input || !ctx.tab) return;
        const tokens = (ctx.input.value || '').split(/\s+/).filter(Boolean);
        const idx = tokens.indexOf(token);
        const added = idx < 0;
        if (idx >= 0) {
            tokens.splice(idx, 1);
        } else {
            tokens.push(token);
        }
        ctx.input.value = tokens.join(' ');
        ctx.tab.comment = ctx.input.value;
        ctx.tab.isAiSuggestion = false;
        ctx.tab.updatedAt = Date.now();
        this.loopManager._saveTabs();
        this.loopManager.renderTabs();
        this._syncAccessorySelectedState();
        ctx.flashSaved?.();
        if (added) {
            recordQuickChipUsage(token);
        }
    }

    _activateNoteAccessory(ctx) {
        if (this._accessoryBlurTimer) {
            clearTimeout(this._accessoryBlurTimer);
            this._accessoryBlurTimer = null;
        }
        const prevRow = this._activeNoteContext?.row;
        if (prevRow && prevRow !== ctx?.row) {
            prevRow.classList.remove('is-editing');
        }
        this._activeNoteContext = ctx;
        if (ctx?.row) {
            ctx.row.classList.add('is-editing');
        }
        if (!this._accessoryBar) return;
        this._renderAccessoryChips();
        this._syncAccessorySelectedState();
        this._accessoryBar.classList.add('is-visible');
    }

    _deactivateNoteAccessory({ immediate = false } = {}) {
        if (this._accessoryBlurTimer) {
            clearTimeout(this._accessoryBlurTimer);
            this._accessoryBlurTimer = null;
        }
        const hideNow = () => {
            if (this._activeNoteContext?.row) {
                this._activeNoteContext.row.classList.remove('is-editing');
            }
            this._activeNoteContext = null;
            this._accessoryExtraOpen = false;
            if (this._accessoryExtra) {
                this._accessoryExtra.classList.remove('is-open');
            }
            if (this._accessoryBar) {
                this._accessoryBar.classList.remove('is-visible');
            }
        };
        if (immediate) {
            hideNow();
            return;
        }
        this._accessoryBlurTimer = setTimeout(() => {
            this._accessoryBlurTimer = null;
            if (this._accessoryTouchActive) {
                this._deactivateNoteAccessory({ immediate: false });
                return;
            }
            const root = this._sheetPanel?.getRootNode?.();
            const active = (root && root.activeElement) ? root.activeElement : (typeof document !== 'undefined' ? document.activeElement : null);
            if (active && this._sheetPanel?.contains?.(active) && active.classList?.contains?.('tm-sheet-item-comment-input')) {
                return;
            }
            hideNow();
        }, 150);
    }

    updateBottomSheet() {
        if (!this._sheetList) return;
        this._deactivateNoteAccessory({ immediate: true });
        this._sheetList.innerHTML = '';

        // 清理已不存在的选中 ID
        const validIds = new Set(this.tabs.map(t => t.id));
        for (const id of this._selectedTabIds) {
            if (!validIds.has(id)) this._selectedTabIds.delete(id);
        }

        if (this._sheetCountBadge) {
            this._sheetCountBadge.textContent = `${this.tabs.length}`;
        }
        this._syncShareBtnLabel();

        const hasShared = Boolean(this.loopManager?.hasActiveSharedPreview?.());
        if (hasShared) {
            this._sheetList.appendChild(this._renderSharedPreviewSection(this.loopManager.sharedPreviewSession));
            const divider = document.createElement('div');
            divider.className = 'mp-sheet-personal-divider';
            divider.textContent = _f('sharedPreviewMySectionTitle', { n: this.tabs.length });
            this._sheetList.appendChild(divider);
        }

        if (this.tabs.length === 0) {
            const empty = document.createElement('div');
            empty.className = 'tm-bottom-sheet-empty';
            empty.textContent = __('markerEmptyHint');
            this._sheetList.appendChild(empty);
            return;
        }

        this.tabs.forEach((tab, index) => {
            const color = tab.color || this.tabColors[index % this.tabColors.length];
            const isInterval = tab.type !== 'highlight';
            const isSelected = this._selectedTabIds.has(tab.id);
            const row = document.createElement('div');
            row.className = 'tm-sheet-item';
            if (isInterval) row.classList.add('is-interval');
            if (isSelected) row.classList.add('is-selected');
            row.dataset.tabId = tab.id || '';
            const stateEntry = this.loopManager?._capsuleStates?.get(tab.id) || null;
            if (stateEntry) {
                applyCapsuleStateClasses(row, stateEntry, { includeCompatActive: true });
            } else if (this.activeTabId === tab.id) {
                row.classList.add('active', 'is-active');
            }

            const mainRow = document.createElement('div');
            mainRow.className = isInterval ? 'tm-sheet-item-main is-interval' : 'tm-sheet-item-main';

            // 1. 圆形复选框
            const rowCheckbox = document.createElement('input');
            rowCheckbox.type = 'checkbox';
            rowCheckbox.className = 'tm-sheet-row-checkbox mp-sheet-row-checkbox tm-tag-checkbox';
            rowCheckbox.checked = isSelected;
            rowCheckbox.addEventListener('mousedown', (e) => {
                e.stopPropagation();
                this._lastInputTouchTime = Date.now();
                if (e.cancelable) e.preventDefault();
            });
            rowCheckbox.addEventListener('change', (e) => {
                e.stopPropagation();
                this._lastInputTouchTime = Date.now();
                if (e.target.checked) {
                    this._selectedTabIds.add(tab.id);
                } else {
                    this._selectedTabIds.delete(tab.id);
                }
                row.classList.toggle('is-selected', e.target.checked);
                this._syncShareBtnLabel();
            });

            // 2. 时间胶囊按钮容器
            const timeContainer = document.createElement('div');
            timeContainer.className = 'tm-sheet-item-time-container';

            if (!isInterval) {
                const pill = document.createElement('button');
                pill.type = 'button';
                pill.className = 'tm-sheet-time-pill';
                pill.style.setProperty('--tab-color', color);
                pill.textContent = formatCompactTime(tab.startTime);
                pill.title = __('markerJumpPillTitle');
                pill.addEventListener('click', () => {
                    this.loopManager._handleTabClick(tab);
                });
                timeContainer.appendChild(pill);
            } else {
                const pill = document.createElement('div');
                pill.className = 'tm-sheet-time-pill interval';
                pill.style.setProperty('--tab-color', color);

                const startSpan = document.createElement('span');
                startSpan.className = 'tm-time-part start';
                startSpan.textContent = formatCompactTime(tab.startTime);
                startSpan.title = __('markerJumpStartTitle');
                startSpan.addEventListener('click', (e) => {
                    e.stopPropagation();
                    this.loopManager._handleTabClick(tab);
                });

                const sepSpan = document.createElement('span');
                sepSpan.className = 'tm-time-sep';
                sepSpan.textContent = '~';

                const endSpan = document.createElement('span');
                endSpan.className = 'tm-time-part end';
                endSpan.textContent = formatCompactTime(tab.endTime);
                endSpan.title = __('markerJumpEndTitle');
                endSpan.addEventListener('click', (e) => {
                    e.stopPropagation();
                    if (this.targetVideo) {
                        this.targetVideo.currentTime = tab.endTime;
                    }
                });

                pill.appendChild(startSpan);
                pill.appendChild(sepSpan);
                pill.appendChild(endSpan);

                if (this.loopManager.activeTabId === tab.id && this.loopManager.loopActive) {
                    pill.classList.add('looping');
                    const badge = document.createElement('span');
                    badge.className = 'tm-tab-loop-badge';
                    badge.setAttribute('aria-hidden', 'true');
                    badge.innerHTML = LOOP_INTERVAL;
                    pill.insertBefore(badge, startSpan);
                }

                pill.addEventListener('click', () => {
                    this.loopManager._handleTabClick(tab);
                });

                timeContainer.appendChild(pill);
            }

            // 3. 备注输入框与独立右侧操作簇 (避免绝对定位覆盖输入框与时间胶囊)
            const inputRow = document.createElement('div');
            inputRow.className = 'mp-sheet-input-row';

            const input = document.createElement('input');
            input.type = 'text';
            input.className = 'tm-sheet-item-comment-input';
            input.placeholder = __('markerNotePlaceholder');
            input.value = tab.comment || '';

            const stopKeyProp = (e) => {
                e.stopPropagation();
                if (e.type === 'keydown' && isImeConfirmEnter(e)) {
                    e.preventDefault();
                    input.blur();
                }
            };
            input.addEventListener('keydown', stopKeyProp);
            input.addEventListener('keyup', stopKeyProp);
            input.addEventListener('keypress', stopKeyProp);

            input.addEventListener('touchstart', () => {
                this._lastInputTouchTime = Date.now();
            }, { passive: true });
            input.addEventListener('mousedown', () => {
                this._lastInputTouchTime = Date.now();
            });
            let saveFeedbackTimer = null;
            const flashSaved = () => {
                input.classList.add('is-saved');
                if (saveFeedbackTimer) clearTimeout(saveFeedbackTimer);
                saveFeedbackTimer = setTimeout(() => input.classList.remove('is-saved'), 650);
            };

            input.addEventListener('focus', () => {
                this._lastInputTouchTime = Date.now();
                this._activateNoteAccessory({ tab, input, row, flashSaved });
                setTimeout(() => {
                    if (this._sheetPanel?.classList.contains('visible')) {
                        this._scrollToRow(row);
                    }
                }, 160);
            });

            input.addEventListener('blur', () => {
                this._deactivateNoteAccessory({ immediate: false });
            });

            input.addEventListener('input', (e) => {
                tab.comment = e.target.value;
                tab.isAiSuggestion = false;
                this.loopManager._saveTabs();
                this.loopManager.renderTabs();
                if (this._activeNoteContext?.input === input) {
                    this._syncAccessorySelectedState();
                }
            });

            input.addEventListener('change', () => {
                tab.comment = input.value.trim();
                tab.isAiSuggestion = false;
                this.loopManager._saveTabs();
                this.loopManager.renderTabs();
                if (tab.comment) {
                    recordQuickChipUsage(tab.comment);
                }
                if (this._activeNoteContext?.input === input) {
                    this._syncAccessorySelectedState();
                }
                flashSaved();
            });

            inputRow.appendChild(input);

            const actionsGroup = document.createElement('div');
            actionsGroup.className = 'mp-sheet-row-actions';

            // 仅对区间条目提供视频/音频片段下载入口
            if (isInterval) {
                const downloadBtn = document.createElement('button');
                downloadBtn.type = 'button';
                downloadBtn.className = 'tm-sheet-download-btn';
                downloadBtn.innerHTML = ICON_DOWNLOAD;
                downloadBtn.title = __('clipDownloadBtnTitle');
                bindActionWithoutBlurShift(downloadBtn, () => {
                    this.loopManager.openClipDownload(tab);
                }, (t) => { this._lastInputTouchTime = t; });
                actionsGroup.appendChild(downloadBtn);
            }

            // 删除按钮 (精炼矢量图标，移除 AI/标签冗余按钮)
            const deleteBtn = document.createElement('button');
            deleteBtn.type = 'button';
            deleteBtn.className = 'tm-sheet-delete-btn';
            deleteBtn.innerHTML = ICON_TRASH;
            deleteBtn.title = __('markerDeleteTitle');
            bindActionWithoutBlurShift(deleteBtn, () => {
                const removedIndex = this.loopManager.tabs.findIndex(t => t.id === tab.id);
                this._deletedHistory.push({ tab: { ...tab }, index: removedIndex, expireAt: Date.now() + 60000 });
                this._selectedTabIds.delete(tab.id);

                if (tab && tab.id) {
                    SyncManager.recordTombstone('markers', tab.id, this.loopManager.storageKey);
                }
                this.loopManager.tabs = this.loopManager.tabs.filter(t => t.id !== tab.id);
                this._showUndoNotification();
                if (this.loopManager.activeTabId === tab.id) {
                    this.loopManager.disableLoop();
                    this.loopManager.activeTabId = null;
                }
                this.loopManager._saveTabs();
                this.loopManager.renderTabs();
                this.updateBottomSheet();
            }, (t) => { this._lastInputTouchTime = t; });
            actionsGroup.appendChild(deleteBtn);

            mainRow.appendChild(rowCheckbox);
            mainRow.appendChild(timeContainer);
            mainRow.appendChild(inputRow);
            mainRow.appendChild(actionsGroup);

            row.appendChild(mainRow);
            this._sheetList.appendChild(row);
        });
    }

    cleanup() {
        this._deactivateNoteAccessory({ immediate: true });
        if (this._undoTimer) {
            clearInterval(this._undoTimer);
            this._undoTimer = null;
        }
        if (this._sheetOverlay) {
            this._sheetOverlay.remove();
            this._sheetOverlay = null;
        }
        if (this._sheetPanel) {
            this._sheetPanel.remove();
            this._sheetPanel = null;
            this._sheetList = null;
            this._accessoryBar = null;
            this._accessoryStrip = null;
            this._accessoryExtra = null;
            this._sheetCountBadge = null;
            this._selectAllCheckbox = null;
            this._shareBtn = null;
            this._undoBtn = null;
        }
    }

    _showUndoNotification() {
        if (!this._undoBtn) return;
        if (this._undoTimer) clearInterval(this._undoTimer);
        const updateText = () => {
            const latest = this._deletedHistory[this._deletedHistory.length - 1];
            if (!latest) {
                this._undoBtn.classList.remove('is-active');
                if (this._undoTimer) clearInterval(this._undoTimer);
                return;
            }
            const remaining = Math.max(0, Math.ceil((latest.expireAt - Date.now()) / 1000));
            if (remaining <= 0) {
                this._deletedHistory.pop();
                this._undoBtn.classList.remove('is-active');
                if (this._undoTimer) clearInterval(this._undoTimer);
            } else {
                this._undoBtn.classList.add('is-active');
                this._undoBtn.innerHTML = `${ICON_UNDO}<span>${_f('markerUndoSec', { sec: remaining })}</span>`;
            }
        };
        updateText();
        this._undoTimer = setInterval(updateText, 1000);
    }

    _showShareModal(selectedTabs) {
        if (this._sheetPanel && typeof document !== 'undefined') {
            const root = this._sheetPanel.getRootNode?.();
            const active = (root && root.activeElement) ? root.activeElement : document.activeElement;
            if (active && typeof this._sheetPanel.contains === 'function' && this._sheetPanel.contains(active) && typeof active.blur === 'function') {
                active.blur();
            }
        }

        const videoCode = this.loopManager.videoCode || (typeof window !== 'undefined' ? window.location.pathname.split('/').filter(Boolean).pop() : 'VIDEO');
        const currentSpeed = this.targetVideo?.playbackRate || 1.0;
        const currentUrl = (typeof window !== 'undefined') ? window.location.href.split('#')[0] : '';
        const posterUrl = this.targetVideo?.poster || '';

        const payload = {
            c: videoCode,
            s: currentSpeed,
            t: selectedTabs.map(tab => ({
                t: tab.type,
                a: tab.startTime,
                b: tab.endTime || null,
                m: tab.comment || ''
            }))
        };

        const jsonStr = JSON.stringify(payload);
        const encoded = encodeURIComponent(btoa(unescape(encodeURIComponent(jsonStr))));
        const deepLinkUrl = `${currentUrl}#mp_capsules=${encoded}`;

        let mdText = `${_f('markerMdTitle', { code: videoCode })}\n\n`;
        if (posterUrl) mdText += `![${__('markerMdCover')}](${posterUrl})\n\n`;
        mdText += `${_f('markerMdSpeed', { speed: currentSpeed })}\n\n`;
        selectedTabs.forEach((tab, i) => {
            const timeStr = (tab.type === 'interval')
                ? `[${formatCompactTime(tab.startTime)} ~ ${formatCompactTime(tab.endTime)}]`
                : `[${formatCompactTime(tab.startTime)}]`;
            mdText += `${i + 1}. **${timeStr}** ${tab.comment || __('markerDefaultClipComment')}\n`;
        });
        mdText += `\n[${__('markerMdImportLink')}](${deepLinkUrl})\n`;
        mdText += `${__('markerMdFooter')}\n`;

        const modalTitle = _f('markerShareModalTitle', { n: selectedTabs.length });
        const { modal, close } = createModal(`
            <div class="tm-custom-modal-content mp-sheet-share-modal">
                <div class="tm-custom-modal-title">${modalTitle}</div>
                <div class="mp-sheet-share-desc">${__('markerShareModalDesc')}</div>
                <div class="tm-modal-buttons mp-sheet-share-actions">
                    <button type="button" class="tm-custom-modal-copy-url-btn mp-sheet-share-btn-copy-url">${__('markerCopyDeepLinkBtn')}</button>
                    <button type="button" class="tm-custom-modal-copy-md-btn mp-sheet-share-btn-copy-md">${__('markerCopyMarkdownBtn')}</button>
                    <button type="button" class="tm-custom-modal-close-btn mp-sheet-share-btn-close">${__('cancel')}</button>
                </div>
            </div>
        `);

        const copyUrlBtn = modal.querySelector('.tm-custom-modal-copy-url-btn');
        const copyMdBtn = modal.querySelector('.tm-custom-modal-copy-md-btn');
        const closeBtn = modal.querySelector('.tm-custom-modal-close-btn');

        let isCopying = false;
        const handleCopyAction = async (text, successMsg) => {
            if (isCopying) return;
            isCopying = true;
            try {
                const ok = await copyToClipboard(text);
                if (ok) {
                    Toast(successMsg, 2000, 'success');
                    close();
                } else {
                    Toast(__('copyFailedToast'), 2500, 'error');
                }
            } finally {
                isCopying = false;
            }
        };

        copyUrlBtn?.addEventListener('click', () => {
            handleCopyAction(deepLinkUrl, __('markerDeepLinkCopied'));
        });

        copyMdBtn?.addEventListener('click', () => {
            handleCopyAction(mdText, __('markerMarkdownCopied'));
        });

        closeBtn?.addEventListener('click', close);
    }

    /**
     * 将指定项目行平滑滚动至抽屉列表视口中央 (局部列表滚动，绝不触发祖先容器滚动)
     */
    _scrollToRow(row) {
        if (!row || !this._sheetList) return;
        const list = this._sheetList;
        const relativeTop = row.offsetParent === list ? row.offsetTop : (row.offsetTop - list.offsetTop);
        const centeredTop = relativeTop - (list.clientHeight / 2) + (row.clientHeight / 2);
        // 当行因展开语义标签抽屉较高时，确保主行与输入框顶部不会被滚动裁出视口上方
        const targetTop = Math.max(0, Math.min(Math.max(0, relativeTop - 4), centeredTop));
        list.scrollTo({
            top: targetTop,
            behavior: 'smooth'
        });
        const shadow = this.loopManager?.playerCore?.uiManager?.shadowRoot || document.querySelector('miss-player-root')?.shadowRoot;
        const container = shadow?.querySelector('.tm-player-container');
        if (container && (container.scrollTop !== 0 || container.scrollLeft !== 0)) {
            container.scrollTop = 0;
            container.scrollLeft = 0;
        }
        if (window.scrollY !== 0 || window.scrollX !== 0) {
            window.scrollTo(0, 0);
        }
    }

}
