/**
 * 非模态区间片段下载悬浮窗与可最小化圆形小进度提示 (ClipDownloadPopover)
 * - 无全屏模态遮罩，不冻结底层视频与控制栏交互，下载期间 100% 正常观影
 * - 自身与圆形进度提示均接入 UISurfaceMachine.bindOverlayGuard，防止点击穿透到底层视频
 * - 4 个视图状态：choose (选格式) -> working (获取/封装中) -> ready (已就绪/保存) / error (失败重试)
 * - 零模板内联样式属性，进度条与圆环进度均由 CSS 变量与 GPU transform 驱动
 */

import { __, _f } from '../../constants/i18n.js';
import {
    CLOSE_LINE,
    ICON_VIDEO_CLIP,
    ICON_AUDIO_CLIP,
    ICON_MINIMIZE,
    ICON_CHECK
} from '../../constants/icons.js';
import { Toast, formatTimeWithHours, playTapSound } from '../../utils/index.js';
import { UISurfaceMachine, SURFACE_TYPES } from '../state/UISurfaceMachine.js';
import { resolveHlsSource } from './HlsPlaylistParser.js';
import {
    HlsClipDownloader,
    formatBytes,
    formatClipDuration,
    isLikelyMobileShareEnv,
    saveClipBlob
} from './HlsClipDownloader.js';

const LONG_CLIP_WARNING_SEC = 180;

function mapErrorCodeToMessage(code) {
    switch (code) {
        case 'CLIP_NON_HLS': return __('clipErrNonHls');
        case 'CLIP_ENCRYPTED': return __('clipErrEncrypted');
        case 'CLIP_CODEC': return __('clipErrCodec');
        case 'CLIP_TOO_LARGE': return __('clipErrTooLarge');
        case 'CLIP_EMPTY': return __('clipErrEmpty');
        case 'CLIP_INVALID_RANGE': return __('clipErrInvalidRange');
        case 'CLIP_NETWORK':
        default:
            return __('clipErrNetwork');
    }
}

export class ClipDownloadPopover {
    /**
     * @param {import('../managers/LoopManager.js').LoopManager} loopManager
     */
    constructor(loopManager) {
        this.loopManager = loopManager;
        this.downloader = new HlsClipDownloader();
        this._popoverEl = null;
        this._miniPillEl = null;
        this._activeTab = null;
        this._activeColor = '210, 80%, 60%';
        this._mode = 'video';
        this._state = 'choose'; // 'choose' | 'working' | 'ready' | 'error'
        this._abortController = null;
        this._result = null;
        this._errorMessage = '';
        this._progressInfo = { stage: 'resolving', percent: 0, done: 0, total: 0 };
        this._isOpen = false;
        this._isMinimized = false;
        this._removeTimer = null;
        this._miniRemoveTimer = null;
    }

    _getMountContainer() {
        const shadow = this.loopManager?.playerCore?.uiManager?.shadowRoot
            || (typeof document !== 'undefined' ? document.querySelector('miss-player-root')?.shadowRoot : null);
        return (
            shadow?.querySelector('.tm-player-container') ||
            (typeof document !== 'undefined' ? document.querySelector('.tm-player-container') : null)
        );
    }

    _getSurfaceMachine() {
        return (
            this.loopManager?.playerCore?.surfaceMachine ||
            this.loopManager?.controlManager?.uiManager?.surfaceMachine ||
            UISurfaceMachine.getForContainer(this._getMountContainer())
        );
    }

    _closeMarkerSheetIfOpen() {
        const sm = this._getSurfaceMachine();
        if (sm && sm.activeSurface === SURFACE_TYPES.MARKER_SHEET) {
            sm.closeActiveSurface();
        }
    }

    open(tab) {
        if (!tab || tab.type === 'highlight') return;
        const startTime = Number(tab.startTime);
        const endTime = Number(tab.endTime);
        if (!Number.isFinite(startTime) || !Number.isFinite(endTime) || endTime <= startTime) {
            Toast(__('clipErrInvalidRange'), 2200, 'error');
            return;
        }

        const container = this._getMountContainer();
        if (!container) return;

        // 若从高光列表抽屉触发，先收起抽屉，立即恢复无遮罩全互动观影态
        this._closeMarkerSheetIfOpen();

        // 若当前已有进行中的下载任务，绝不误杀进度：直接展开并提示
        if (this._state === 'working' && this._abortController) {
            const isSameTab = this._activeTab && this._activeTab.id === tab.id;
            this.expand();
            if (!isSameTab) {
                Toast(__('clipBusyToast'), 2400, 'info');
            }
            return;
        }

        this._abortInFlight();
        this._clearResult();
        this._removeMiniPillImmediate();
        this._activeTab = tab;
        const visibleTabs = this.loopManager?.getActiveTimelineTabs?.() || [];
        const idx = visibleTabs.findIndex((t) => t && t.id === tab.id);
        const fallbackPalette = this.loopManager?.tabColors || ['210, 80%, 60%'];
        this._activeColor = tab.color || (idx !== -1 ? fallbackPalette[idx % fallbackPalette.length] : fallbackPalette[0]);
        this._state = 'choose';
        this._errorMessage = '';
        this._progressInfo = { stage: 'resolving', percent: 0, done: 0, total: 0 };
        this._isMinimized = false;

        if (this._removeTimer) {
            clearTimeout(this._removeTimer);
            this._removeTimer = null;
        }

        this._ensurePopoverEl(container);
        this._render();

        this._isOpen = true;
        if (typeof requestAnimationFrame === 'function') {
            requestAnimationFrame(() => {
                this._popoverEl?.classList.add('is-visible');
            });
        } else {
            this._popoverEl?.classList.add('is-visible');
        }
    }

    minimize() {
        if (!this._isOpen && !this._popoverEl) return;
        const container = this._getMountContainer();
        if (!container) return;

        this._isMinimized = true;
        this._popoverEl?.classList.remove('is-visible');

        if (this._miniRemoveTimer) {
            clearTimeout(this._miniRemoveTimer);
            this._miniRemoveTimer = null;
        }

        this._ensureMiniPillEl(container);
        this._syncMiniPill();
        if (typeof requestAnimationFrame === 'function') {
            requestAnimationFrame(() => {
                this._miniPillEl?.classList.add('is-visible');
            });
        } else {
            this._miniPillEl?.classList.add('is-visible');
        }
    }

    expand() {
        const container = this._getMountContainer();
        if (!container || !this._activeTab) return;

        this._isMinimized = false;
        this._isOpen = true;
        this._hideMiniPill();

        if (this._removeTimer) {
            clearTimeout(this._removeTimer);
            this._removeTimer = null;
        }

        this._ensurePopoverEl(container);
        this._render();
        if (typeof requestAnimationFrame === 'function') {
            requestAnimationFrame(() => {
                this._popoverEl?.classList.add('is-visible');
            });
        } else {
            this._popoverEl?.classList.add('is-visible');
        }
    }

    close() {
        if (!this._isOpen && !this._popoverEl && !this._miniPillEl) return;
        this._isOpen = false;
        this._isMinimized = false;
        this._abortInFlight();
        this._clearResult();
        this._hideMiniPill();

        const el = this._popoverEl;
        this._popoverEl = null;
        if (el) {
            el.classList.remove('is-visible');
            this._removeTimer = setTimeout(() => {
                this._removeTimer = null;
                try { el.remove(); } catch (_) {}
            }, 220);
        }
    }

    cleanup() {
        this.close();
        if (this._removeTimer) {
            clearTimeout(this._removeTimer);
            this._removeTimer = null;
        }
        this._removeMiniPillImmediate();
        this._activeTab = null;
    }

    _abortInFlight() {
        if (this._abortController) {
            try { this._abortController.abort(); } catch (_) {}
            this._abortController = null;
        }
    }

    _clearResult() {
        this._result = null;
    }

    _hideMiniPill() {
        const pill = this._miniPillEl;
        this._miniPillEl = null;
        if (pill) {
            pill.classList.remove('is-visible');
            if (this._miniRemoveTimer) clearTimeout(this._miniRemoveTimer);
            this._miniRemoveTimer = setTimeout(() => {
                this._miniRemoveTimer = null;
                try { pill.remove(); } catch (_) {}
            }, 220);
        }
    }

    _removeMiniPillImmediate() {
        if (this._miniRemoveTimer) {
            clearTimeout(this._miniRemoveTimer);
            this._miniRemoveTimer = null;
        }
        if (this._miniPillEl) {
            try { this._miniPillEl.remove(); } catch (_) {}
            this._miniPillEl = null;
        }
    }

    _ensurePopoverEl(container) {
        if (this._popoverEl && this._popoverEl.parentElement === container) {
            return this._popoverEl;
        }
        const stale = container.querySelector('.mp-clip-popover');
        if (stale) stale.remove();

        const popover = document.createElement('div');
        popover.className = 'mp-clip-popover';
        popover.setAttribute('role', 'dialog');
        popover.setAttribute('aria-label', __('clipDownloadTitle'));

        UISurfaceMachine.bindOverlayGuard(popover, { stopMove: true, stopWheel: true });
        container.appendChild(popover);
        this._popoverEl = popover;
        return popover;
    }

    _ensureMiniPillEl(container) {
        if (this._miniPillEl && this._miniPillEl.parentElement === container) {
            return this._miniPillEl;
        }
        const stale = container.querySelector('.mp-clip-mini-pill');
        if (stale) stale.remove();

        const pill = document.createElement('button');
        pill.type = 'button';
        pill.className = 'mp-clip-mini-pill';
        pill.title = __('clipMiniPillTitle');
        pill.setAttribute('aria-label', __('clipMiniPillTitle'));
        pill.innerHTML =
            '<svg class="mp-clip-ring-svg" viewBox="0 0 38 38" aria-hidden="true">' +
            '<circle class="mp-clip-ring-track" cx="19" cy="19" r="15.5"></circle>' +
            '<circle class="mp-clip-ring-progress" cx="19" cy="19" r="15.5"></circle>' +
            '</svg>' +
            '<span class="mp-clip-mini-center"></span>';

        UISurfaceMachine.bindOverlayGuard(pill, { stopMove: true, stopWheel: true });
        pill.addEventListener('click', (e) => {
            e.stopPropagation();
            playTapSound();
            this.expand();
        });
        container.appendChild(pill);
        this._miniPillEl = pill;
        return pill;
    }

    _syncMiniPill() {
        const pill = this._miniPillEl;
        if (!pill) return;

        pill.classList.remove('is-working', 'is-ready', 'is-error');
        const center = pill.querySelector('.mp-clip-mini-center');
        const pct = Math.max(0, Math.min(100, Number(this._progressInfo?.percent) || 0));

        if (this._state === 'ready') {
            pill.classList.add('is-ready');
            pill.style.setProperty('--clip-progress', '1');
            if (center) center.innerHTML = ICON_CHECK;
            return;
        }

        if (this._state === 'error') {
            pill.classList.add('is-error');
            pill.style.setProperty('--clip-progress', '1');
            if (center) center.textContent = '!';
            return;
        }

        pill.classList.add('is-working');
        pill.style.setProperty('--clip-progress', (pct / 100).toFixed(4));
        if (center) center.textContent = `${Math.round(pct)}%`;
    }

    _startDownload(mode) {
        const tab = this._activeTab;
        if (!tab) return;
        playTapSound();

        this._mode = mode;
        this._abortInFlight();
        this._clearResult();

        const videoEl = this.loopManager?.targetVideo || this.loopManager?.playerCore?.targetVideo || null;
        const sourceInfo = resolveHlsSource(videoEl);
        if (!sourceInfo.ok || !sourceInfo.url) {
            this._state = 'error';
            this._errorMessage = mapErrorCodeToMessage(sourceInfo.code === 'NON_HLS_STREAM' ? 'CLIP_NON_HLS' : 'CLIP_NETWORK');
            this._render();
            this._syncMiniPill();
            return;
        }

        const avcode = this.loopManager?.videoCode || this.loopManager?.playerCore?.getVideoCode?.() || '';
        const controller = new AbortController();
        this._abortController = controller;
        this._state = 'working';
        this._progressInfo = { stage: 'resolving', percent: 5, done: 0, total: 0 };
        this._render();
        this._syncMiniPill();

        this.downloader.download({
            source: sourceInfo.url,
            masterUrl: sourceInfo.masterUrl || null,
            candidates: sourceInfo.candidates || [],
            liveMedia: sourceInfo.liveMedia || null,
            liveAudioMedia: sourceInfo.liveAudioMedia || null,
            startTime: Number(tab.startTime),
            endTime: Number(tab.endTime),
            mode,
            avcode,
            preferredHeight: sourceInfo.preferredHeight || 0,
            signal: controller.signal,
            onProgress: (info) => {
                if (this._abortController !== controller || !this._isOpen) return;
                this._progressInfo = info;
                this._updateWorkingProgress();
            }
        }).then((result) => {
            if (this._abortController !== controller || !this._isOpen) return;
            this._abortController = null;
            this._result = result;
            this._progressInfo = { ...this._progressInfo, stage: 'ready', percent: 100 };
            this._state = 'ready';
            this._render();
            this._syncMiniPill();

            if (!isLikelyMobileShareEnv()) {
                saveClipBlob({
                    blob: result.blob,
                    filename: result.filename,
                    mimeType: result.mimeType,
                    preferShare: false
                }).then((saved) => {
                    if (saved.ok) {
                        Toast(__('clipSavedToast'), 2000, 'success');
                    }
                }).catch(() => {});
            } else if (this._isMinimized) {
                Toast(__('clipReadyTapRingToast'), 3000, 'success');
            }
        }).catch((err) => {
            if (this._abortController !== controller) return;
            this._abortController = null;
            if (err?.code === 'CLIP_ABORTED') {
                if (this._isOpen) {
                    this._state = 'choose';
                    this._isMinimized = false;
                    this._hideMiniPill();
                    this._render();
                }
                return;
            }
            if (!this._isOpen) return;
            this._state = 'error';
            this._errorMessage = mapErrorCodeToMessage(err?.code);
            this._render();
            this._syncMiniPill();
            if (this._isMinimized) {
                Toast(this._errorMessage, 2800, 'error');
            }
        });
    }

    _getStageText() {
        const info = this._progressInfo || {};
        switch (info.stage) {
            case 'fetching':
                return _f('clipStageFetching', { done: info.done || 0, total: info.total || 0 });
            case 'muxingVideo':
                return __('clipStageMuxingVideo');
            case 'muxingAudio':
                return __('clipStageMuxingAudio');
            case 'resolving':
            default:
                return __('clipStageResolving');
        }
    }

    _updateWorkingProgress() {
        if (this._popoverEl && this._state === 'working') {
            const pct = Math.max(0, Math.min(100, Number(this._progressInfo?.percent) || 0));
            const labelEl = this._popoverEl.querySelector('.mp-clip-stage-text');
            const pctEl = this._popoverEl.querySelector('.mp-clip-stage-pct');
            const fillEl = this._popoverEl.querySelector('.mp-clip-progress-fill');
            if (labelEl) labelEl.textContent = this._getStageText();
            if (pctEl) pctEl.textContent = `${Math.round(pct)}%`;
            if (fillEl) fillEl.style.transform = `scaleX(${(pct / 100).toFixed(4)})`;
        }
        this._syncMiniPill();
    }

    _renderHeader() {
        const tab = this._activeTab;
        const header = document.createElement('div');
        header.className = 'mp-clip-header';

        const titleWrap = document.createElement('div');
        titleWrap.className = 'mp-clip-title-wrap';

        const dot = document.createElement('span');
        dot.className = 'mp-clip-color-dot';
        dot.style.setProperty('--clip-color', this._activeColor);

        const title = document.createElement('span');
        title.className = 'mp-clip-title';
        title.textContent = __('clipDownloadTitle');

        titleWrap.append(dot, title);

        const headerActions = document.createElement('div');
        headerActions.className = 'mp-clip-header-actions';

        if (this._state === 'working' || this._state === 'ready') {
            const minBtn = document.createElement('button');
            minBtn.type = 'button';
            minBtn.className = 'mp-clip-icon-btn';
            minBtn.setAttribute('aria-label', __('clipMinimizeBtn'));
            minBtn.title = __('clipMinimizeBtn');
            minBtn.innerHTML = ICON_MINIMIZE;
            minBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                this.minimize();
            });
            headerActions.appendChild(minBtn);
        }

        if (this._state !== 'working') {
            const closeBtn = document.createElement('button');
            closeBtn.type = 'button';
            closeBtn.className = 'mp-clip-close-btn';
            closeBtn.setAttribute('aria-label', __('close') || 'Close');
            closeBtn.innerHTML = CLOSE_LINE;
            closeBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                this.close();
            });
            headerActions.appendChild(closeBtn);
        }

        header.append(titleWrap, headerActions);

        const meta = document.createElement('div');
        meta.className = 'mp-clip-meta';

        const rangeBadge = document.createElement('span');
        rangeBadge.className = 'mp-clip-range-text';
        rangeBadge.textContent = `${formatTimeWithHours(tab.startTime)} ~ ${formatTimeWithHours(tab.endTime)}`;

        const durSec = Math.max(0, Number(tab.endTime) - Number(tab.startTime));
        const durBadge = document.createElement('span');
        durBadge.className = 'mp-clip-duration-badge';
        durBadge.textContent = formatClipDuration(durSec);

        meta.append(rangeBadge, durBadge);

        const frag = document.createDocumentFragment();
        frag.append(header, meta);

        const noteText = String(tab.comment || '').trim();
        if (noteText) {
            const note = document.createElement('div');
            note.className = 'mp-clip-note';
            note.textContent = noteText;
            frag.appendChild(note);
        }
        return { frag, durSec };
    }

    _renderChooseView(durSec) {
        const wrap = document.createElement('div');
        wrap.className = 'mp-clip-body';

        if (durSec > LONG_CLIP_WARNING_SEC) {
            const warn = document.createElement('div');
            warn.className = 'mp-clip-warning';
            warn.textContent = __('clipLongWarning');
            wrap.appendChild(warn);
        }

        const grid = document.createElement('div');
        grid.className = 'mp-clip-choice-grid';

        const makeCard = (mode, iconHtml, labelText) => {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = `mp-clip-choice-btn is-${mode}`;
            const icon = document.createElement('span');
            icon.className = 'mp-clip-choice-icon';
            icon.innerHTML = iconHtml;
            const label = document.createElement('span');
            label.className = 'mp-clip-choice-label';
            label.textContent = labelText;
            btn.append(icon, label);
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                this._startDownload(mode);
            });
            return btn;
        };

        grid.append(
            makeCard('video', ICON_VIDEO_CLIP, __('clipDownloadVideo')),
            makeCard('audio', ICON_AUDIO_CLIP, __('clipDownloadAudio'))
        );
        wrap.appendChild(grid);
        return wrap;
    }

    _renderWorkingView() {
        const wrap = document.createElement('div');
        wrap.className = 'mp-clip-body';

        const row = document.createElement('div');
        row.className = 'mp-clip-stage-row';

        const stageText = document.createElement('span');
        stageText.className = 'mp-clip-stage-text';
        stageText.textContent = this._getStageText();

        const pctText = document.createElement('span');
        pctText.className = 'mp-clip-stage-pct';
        const pct = Math.max(0, Math.min(100, Number(this._progressInfo?.percent) || 0));
        pctText.textContent = `${Math.round(pct)}%`;

        row.append(stageText, pctText);

        const track = document.createElement('div');
        track.className = 'mp-clip-progress-track';
        const fill = document.createElement('div');
        fill.className = 'mp-clip-progress-fill';
        fill.style.transform = `scaleX(${(pct / 100).toFixed(4)})`;
        track.appendChild(fill);

        const actions = document.createElement('div');
        actions.className = 'mp-clip-actions';

        const cancelBtn = document.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.className = 'mp-clip-btn is-secondary';
        cancelBtn.textContent = __('cancel');
        cancelBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            this._abortInFlight();
            this._hideMiniPill();
            this._isMinimized = false;
            this._state = 'choose';
            this._render();
        });

        const minBtn = document.createElement('button');
        minBtn.type = 'button';
        minBtn.className = 'mp-clip-btn is-primary';
        minBtn.textContent = __('clipMinimizeBtn');
        minBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            this.minimize();
        });

        actions.append(cancelBtn, minBtn);
        wrap.append(row, track, actions);
        return wrap;
    }

    _renderReadyView() {
        const res = this._result;
        const wrap = document.createElement('div');
        wrap.className = 'mp-clip-body';

        const status = document.createElement('div');
        status.className = 'mp-clip-status is-success';
        const dot = document.createElement('span');
        dot.className = 'mp-clip-status-dot is-success';
        const text = document.createElement('span');
        text.textContent = _f('clipReadySummary', {
            size: formatBytes(res?.sizeBytes || 0),
            format: res?.format || (this._mode === 'audio' ? 'M4A' : 'MP4')
        });
        status.append(dot, text);

        const actions = document.createElement('div');
        actions.className = 'mp-clip-actions';

        const backBtn = document.createElement('button');
        backBtn.type = 'button';
        backBtn.className = 'mp-clip-btn is-secondary';
        backBtn.textContent = __('clipBackBtn');
        backBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            this._clearResult();
            this._hideMiniPill();
            this._isMinimized = false;
            this._state = 'choose';
            this._render();
        });

        const saveBtn = document.createElement('button');
        saveBtn.type = 'button';
        saveBtn.className = 'mp-clip-btn is-primary';
        const preferShare = isLikelyMobileShareEnv();
        saveBtn.textContent = preferShare ? __('clipSaveShareBtn') : __('clipSaveAgainBtn');
        saveBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            if (!this._result) return;
            saveClipBlob({
                blob: this._result.blob,
                filename: this._result.filename,
                mimeType: this._result.mimeType,
                preferShare
            }).then((saved) => {
                if (saved.ok) {
                    Toast(__('clipSavedToast'), 2000, 'success');
                }
            }).catch(() => {});
        });

        actions.append(backBtn, saveBtn);
        wrap.append(status, actions);
        return wrap;
    }

    _renderErrorView() {
        const wrap = document.createElement('div');
        wrap.className = 'mp-clip-body';

        const status = document.createElement('div');
        status.className = 'mp-clip-status is-error';
        const dot = document.createElement('span');
        dot.className = 'mp-clip-status-dot is-error';
        const text = document.createElement('span');
        text.textContent = this._errorMessage || __('clipErrNetwork');
        status.append(dot, text);

        const actions = document.createElement('div');
        actions.className = 'mp-clip-actions';

        const closeBtn = document.createElement('button');
        closeBtn.type = 'button';
        closeBtn.className = 'mp-clip-btn is-secondary';
        closeBtn.textContent = __('close') || 'Close';
        closeBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            this.close();
        });

        const retryBtn = document.createElement('button');
        retryBtn.type = 'button';
        retryBtn.className = 'mp-clip-btn is-primary';
        retryBtn.textContent = __('clipRetryBtn');
        retryBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            this._startDownload(this._mode);
        });

        actions.append(closeBtn, retryBtn);
        wrap.append(status, actions);
        return wrap;
    }

    _render() {
        if (!this._popoverEl || !this._activeTab) return;
        this._popoverEl.innerHTML = '';
        const { frag, durSec } = this._renderHeader();
        this._popoverEl.appendChild(frag);

        if (this._state === 'working') {
            this._popoverEl.appendChild(this._renderWorkingView());
        } else if (this._state === 'ready') {
            this._popoverEl.appendChild(this._renderReadyView());
        } else if (this._state === 'error') {
            this._popoverEl.appendChild(this._renderErrorView());
        } else {
            this._popoverEl.appendChild(this._renderChooseView(durSec));
        }
    }
}
