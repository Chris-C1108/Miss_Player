/**
 * BatchTestFloatModal — 全局最高层级「批量实测控制台」悬浮窗
 *
 * 脱离设置面板独立运行，挂载于播放器顶层容器并绑定 UISurfaceMachine 全拦截守卫：
 * - 支持展开编辑番号清单与实时查看逐片进度 / SQI / WebDAV 上传日志
 * - 支持一键最小化为顶栏状态胶囊，测试期间自由查看播放器与字幕面板
 * - 所有输入交互与长按严格隔离在悬浮窗内部，彻底阻断向宿主或 Stay App 穿透
 */

import { UISurfaceMachine } from '../state/UISurfaceMachine.js';
import { bindTwoStepConfirm } from '../managers/settings_v2/components/S2Primitives.js';
import { LlmService } from '../../services/LlmService.js';
import {
    AiBatchTestRunner,
    parseBatchCodes,
    loadSavedBatchText,
    saveBatchText
} from '../../services/AiBatchTestRunner.js';
import { SubtitleRepository } from '../subtitles/SubtitleRepository.js';
import { SyncManager, WebDavClient } from '../../sync/index.js';
import { Toast } from '../../utils/index.js';
import { __, _f } from '../../constants/i18n.js';
import { ICON_SERVER, ICON_TRASH, ICON_X_CLOSE } from '../../constants/icons.js';

let activeModalInstance = null;

export class BatchTestFloatModal {
    static open(options = {}) {
        const host = options.settingsManager?.uiManager?.playerContainer
            || (typeof window !== 'undefined' ? window.__missPlayerUIManager?.playerContainer : null);
        if (!host) return null;

        if (!activeModalInstance || activeModalInstance.host !== host || !activeModalInstance.root?.isConnected) {
            activeModalInstance?.destroy();
            activeModalInstance = new BatchTestFloatModal(host, options);
        } else if (options.settingsManager) {
            activeModalInstance.sm = options.settingsManager;
        }
        activeModalInstance.show();
        if (options.minimized !== undefined) {
            activeModalInstance.setMinimized(Boolean(options.minimized));
        }
        return activeModalInstance;
    }

    static getInstance() {
        return activeModalInstance;
    }

    static destroyActive() {
        if (activeModalInstance) {
            activeModalInstance.destroy();
            activeModalInstance = null;
        }
    }

    constructor(host, { settingsManager = null } = {}) {
        this.host = host;
        this.sm = settingsManager;
        this.root = null;
        this.badgeEl = null;
        this.minBtn = null;
        this.labelEl = null;
        this.textareaEl = null;
        this.progressFillEl = null;
        this.statusEl = null;
        this.logEl = null;
        this.runBtn = null;
        this.clearCacheBtn = null;
        this.clearTextBtn = null;
        this.isMinimized = false;
        this.isVisible = false;
        this._build();
    }

    _build() {
        const root = document.createElement('div');
        root.className = 'mp-batch-float is-hidden';
        root.setAttribute('role', 'dialog');
        root.setAttribute('aria-label', __('batchTestTitle'));

        const head = document.createElement('div');
        head.className = 'mp-batch-float-head';

        const titleGroup = document.createElement('div');
        titleGroup.className = 'mp-batch-float-title-group';
        const titleEl = document.createElement('span');
        titleEl.className = 'mp-batch-float-title';
        titleEl.textContent = __('batchTestTitle');
        const badgeEl = document.createElement('span');
        badgeEl.className = 'mp-batch-float-badge';
        badgeEl.textContent = __('batchTestReady');
        titleGroup.append(titleEl, badgeEl);

        const headBtns = document.createElement('div');
        headBtns.className = 'mp-batch-float-head-btns';

        const minBtn = document.createElement('button');
        minBtn.type = 'button';
        minBtn.className = 'mp-batch-float-icon-btn';
        minBtn.title = __('batchTestMinTitle');
        minBtn.setAttribute('aria-label', __('batchTestMinTitle'));
        minBtn.textContent = '−';
        minBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            this.toggleMinimize();
        });

        const closeBtn = document.createElement('button');
        closeBtn.type = 'button';
        closeBtn.className = 'mp-batch-float-icon-btn';
        closeBtn.title = __('batchTestClose');
        closeBtn.setAttribute('aria-label', __('batchTestClose'));
        closeBtn.innerHTML = ICON_X_CLOSE;
        closeBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            if (AiBatchTestRunner.isRunning()) {
                this.setMinimized(true);
                Toast(__('batchTestBgToast'), 2000, 'info');
                return;
            }
            LlmService.saveConfig({ aiDebugEnabled: false });
            BatchTestFloatModal.destroyActive();
        });

        headBtns.append(minBtn, closeBtn);
        head.append(titleGroup, headBtns);
        head.addEventListener('click', () => {
            if (this.isMinimized) this.setMinimized(false);
        });

        const body = document.createElement('div');
        body.className = 'mp-batch-float-body';

        const labelEl = document.createElement('div');
        labelEl.className = 'mp-batch-float-label';

        const textareaEl = document.createElement('textarea');
        textareaEl.className = 'mp-batch-float-textarea';
        textareaEl.placeholder = __('batchTestPlaceholder');
        textareaEl.value = loadSavedBatchText();

        const syncCount = () => {
            const count = parseBatchCodes(textareaEl.value).length;
            labelEl.textContent = count > 0
                ? _f('batchTestListCountLabel', { n: count })
                : __('batchTestListEmptyLabel');
            if (!AiBatchTestRunner.isRunning() && !this.statusEl?.dataset?.sticky) {
                badgeEl.textContent = count > 0 ? _f('batchTestBadgeCount', { n: count }) : __('batchTestReady');
            }
        };
        textareaEl.addEventListener('input', () => {
            saveBatchText(textareaEl.value);
            syncCount();
        });

        const track = document.createElement('div');
        track.className = 'mp-batch-float-bar-track';
        const fill = document.createElement('div');
        fill.className = 'mp-batch-float-bar-fill';
        track.appendChild(fill);

        const statusEl = document.createElement('div');
        statusEl.className = 'mp-batch-float-status';
        statusEl.textContent = __('batchTestEmptyHint');

        const logEl = document.createElement('div');
        logEl.className = 'mp-batch-float-log is-hidden';

        const actions = document.createElement('div');
        actions.className = 'mp-batch-float-actions';

        const runBtn = document.createElement('button');
        runBtn.type = 'button';
        runBtn.className = 'mp-s2-btn mp-s2-btn--primary';
        runBtn.innerHTML = `${ICON_SERVER} <span>${__('batchTestStartBtn')}</span>`;
        runBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            this._handleRunToggle();
        });

        const clearCacheBtn = document.createElement('button');
        clearCacheBtn.type = 'button';
        clearCacheBtn.className = 'mp-s2-btn mp-s2-btn--danger';
        const clearCacheHtml = `${ICON_TRASH} <span>${__('batchTestClearSubBtn')}</span>`;
        clearCacheBtn.innerHTML = clearCacheHtml;
        bindTwoStepConfirm(clearCacheBtn, {
            normalHtml: clearCacheHtml,
            confirmText: __('batchTestConfirmClear'),
            onConfirm: async () => {
                clearCacheBtn.disabled = true;
                const sm = this.sm || (typeof window !== 'undefined' ? window.__missPlayerUIManager?.settingsManager : null);
                const res = await SubtitleRepository.clearLocal({ subtitleManager: sm?.controlManager?.subtitleManager });
                clearCacheBtn.disabled = false;
                clearCacheBtn.innerHTML = clearCacheHtml;
                statusEl.textContent = _f('batchTestClearedSub', { n: res.clearedCount });
                Toast(_f('batchTestClearedSub', { n: res.clearedCount }), 2000, 'success');
            }
        });

        const clearTextBtn = document.createElement('button');
        clearTextBtn.type = 'button';
        clearTextBtn.className = 'mp-s2-btn mp-batch-float-clear-btn';
        clearTextBtn.textContent = __('batchTestClearBtn');
        clearTextBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            if (AiBatchTestRunner.isRunning()) return;
            textareaEl.value = '';
            saveBatchText('');
            syncCount();
        });

        actions.append(runBtn, clearCacheBtn, clearTextBtn);
        body.append(labelEl, textareaEl, track, statusEl, logEl, actions);
        root.append(head, body);

        UISurfaceMachine.bindOverlayGuard(root, { stopMove: true, stopWheel: true });
        this.host.appendChild(root);

        this.root = root;
        this.badgeEl = badgeEl;
        this.minBtn = minBtn;
        this.labelEl = labelEl;
        this.textareaEl = textareaEl;
        this.progressFillEl = fill;
        this.statusEl = statusEl;
        this.logEl = logEl;
        this.runBtn = runBtn;
        this.clearCacheBtn = clearCacheBtn;
        this.clearTextBtn = clearTextBtn;
        syncCount();
    }

    _appendLog(line) {
        if (!this.logEl || !line) return;
        this.logEl.classList.remove('is-hidden');
        const row = document.createElement('div');
        row.textContent = line;
        this.logEl.appendChild(row);
        this.logEl.scrollTop = this.logEl.scrollHeight;
    }

    _syncVideoLock() {
        const ui = this.sm?.uiManager || (typeof window !== 'undefined' ? window.__missPlayerUIManager : null);
        const vw = ui?.videoWrapper;
        if (!vw) return;
        const shouldFreeze = Boolean(this.isVisible && !this.isMinimized) || Boolean(ui?.surfaceMachine?.hasAnySurfaceOpen?.());
        vw.inert = shouldFreeze;
    }

    async _handleRunToggle() {
        if (AiBatchTestRunner.isRunning()) {
            AiBatchTestRunner.cancel();
            this.runBtn.disabled = true;
            this.runBtn.textContent = __('batchTestStopping');
            return;
        }
        saveBatchText(this.textareaEl.value);
        const codes = parseBatchCodes(this.textareaEl.value);
        if (!codes.length) {
            this.badgeEl.className = 'mp-batch-float-badge is-err';
            this.badgeEl.textContent = __('batchTestEmptyBadge');
            this.statusEl.textContent = __('batchTestNeedCode');
            Toast(__('batchTestNoCodeToast'), 2000, 'error');
            return;
        }
        if (!WebDavClient.hasValidEndpoint(SyncManager.getWebDavConfig())) {
            this.badgeEl.className = 'mp-batch-float-badge is-err';
            this.badgeEl.textContent = __('batchTestNoSyncBadge');
            this.statusEl.textContent = __('batchTestNeedWebdav');
            Toast(__('batchTestNeedWebdavToast'), 2200, 'error');
            return;
        }

        const sm = this.sm || (typeof window !== 'undefined' ? window.__missPlayerUIManager?.settingsManager : null);
        this.runBtn.innerHTML = `${ICON_SERVER} <span>${__('batchTestStopBtn')}</span>`;
        this.clearCacheBtn.disabled = true;
        this.clearTextBtn.disabled = true;
        this.logEl.innerHTML = '';
        this.logEl.classList.add('is-hidden');
        this.progressFillEl.style.width = '2%';
        this.badgeEl.className = 'mp-batch-float-badge is-running';
        this.badgeEl.textContent = `0/${codes.length}`;
        this.statusEl.dataset.sticky = '1';
        this.statusEl.textContent = _f('batchTestStarting', { n: codes.length });

        try {
            const summary = await AiBatchTestRunner.runBatch({
                codes,
                clearLocalSubs: true,
                forceFresh: true,
                preferredLang: sm?.settings?.subtitlePreferredLang || 'auto',
                onProgress: (p) => {
                    const pct = p.total > 0 ? Math.max(4, Math.round((p.index / p.total) * 100)) : 0;
                    if (p.phase === 'start') {
                        this.badgeEl.textContent = `${p.index}/${p.total} ${p.code}`;
                        this.statusEl.textContent = _f('batchTestRunning', { idx: p.index, total: p.total, code: p.code });
                        this.progressFillEl.style.width = `${Math.max(4, Math.round(((p.index - 1) / p.total) * 100))}%`;
                    } else if (p.phase === 'done') {
                        const sqiTag = p.subSqi !== null ? `SQI:${p.subSqi}` : __('aiStatusNoSubtitles');
                        const upTag = p.uploadedOk ? __('batchTestUploadedTag') : _f('batchTestFailedTag', { err: p.uploadError });
                        const line = _f('batchTestLineSummary', { idx: p.index, total: p.total, code: p.code, sqi: sqiTag, comments: p.commentsCount, up: upTag });
                        this.progressFillEl.style.width = `${pct}%`;
                        this.badgeEl.textContent = `${p.index}/${p.total}`;
                        this.statusEl.textContent = line;
                        this._appendLog(line);
                    }
                }
            });
            this.progressFillEl.style.width = '100%';
            this.badgeEl.className = 'mp-batch-float-badge is-ok';
            this.badgeEl.textContent = `${summary.completed}/${summary.total} ${__('batchTestDoneSuffix')}`;
            this.statusEl.textContent = _f('batchTestSummaryDone', {
                status: summary.aborted ? __('batchTestAborted') : __('batchTestAllDone'),
                done: summary.completed,
                total: summary.total,
                up: summary.uploadedCount,
                dir: LlmService.getConfig().aiDebugDir
            });
            Toast(_f('batchTestUploadDoneToast', { up: summary.uploadedCount, total: summary.total }), 2600, 'success');
        } catch (err) {
            const errMsg = LlmService.redactSecrets(err?.message || __('batchTestDefaultErr'));
            this.badgeEl.className = 'mp-batch-float-badge is-err';
            this.badgeEl.textContent = __('batchTestErrorBadge');
            this.statusEl.textContent = errMsg;
            Toast(errMsg, 2400, 'error');
        } finally {
            this.runBtn.disabled = false;
            this.runBtn.innerHTML = `${ICON_SERVER} <span>${__('batchTestStartBtn')}</span>`;
            this.clearCacheBtn.disabled = false;
            this.clearTextBtn.disabled = false;
        }
    }

    setMinimized(min) {
        this.isMinimized = Boolean(min);
        this.root?.classList.toggle('is-minimized', this.isMinimized);
        if (this.minBtn) {
            this.minBtn.textContent = this.isMinimized ? '□' : '−';
            this.minBtn.title = this.isMinimized ? __('batchTestExpandTitle') : __('batchTestMinTitle');
        }
        this._syncVideoLock();
    }

    toggleMinimize() {
        this.setMinimized(!this.isMinimized);
    }

    show() {
        if (!this.root) return;
        this.isVisible = true;
        this.root.classList.remove('is-hidden');
        this.setMinimized(false);
        this._syncVideoLock();
    }

    hide() {
        if (!this.root) return;
        this.isVisible = false;
        this.root.classList.add('is-hidden');
        this._syncVideoLock();
    }

    destroy() {
        this.hide();
        this.root?.remove();
        this.root = null;
    }
}
