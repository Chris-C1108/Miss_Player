import {
    createGroup,
    createToggleRow,
    createSegmentedControl,
    createAccordionCard,
    createField,
    createPill,
    updatePill,
    bindTwoStepConfirm
} from '../components/S2Primitives.js';
import { SyncManager, WebDavClient, getOrCreateClientId, getDeviceName } from '../../../../sync/index.js';
import {
    PeachService,
    PEACH_WEBDAV_MODE_SYNC_DEFAULT,
    PEACH_WEBDAV_MODE_SYNC_CUSTOM,
    PEACH_WEBDAV_MODE_STANDALONE
} from '../../../../services/PeachService.js';
import { Toast } from '../../../../utils/index.js';
import { __, _f } from '../../../../constants/i18n.js';
import {
    ICON_CLOUD_SYNC,
    ICON_CLOUD_UPLOAD,
    ICON_CLOUD_DOWNLOAD,
    ICON_EYE,
    ICON_EYE_OFF,
    ICON_CHECK,
    ICON_SERVER,
    ICON_REFRESH,
    ICON_PEACH,
    ICON_SPARKLES
} from '../../../../constants/icons.js';
import { buildAiConnectionAccordion } from './S2AiSectionBuilder.js';

export class S2ConnectionsSection {
    constructor(settingsManager) {
        this.sm = settingsManager;
        this.settings = settingsManager.settings;
        this.element = createGroup(__('s2ConnectionsGroup') || '连接与同步');
        this.peachAccordion = null;
        this.cloudAccordion = null;
        this._peachCheckTimer = null;
        this._render();
    }

    getElement() {
        return this.element;
    }

    refresh() {
        this._render();
    }

    _formatSyncTime(ts) {
        if (!ts) return __('s2ConnNotSyncedYet');
        const diffSec = Math.floor((Date.now() - ts) / 1000);
        if (diffSec < 60) return __('s2ConnJustNow');
        if (diffSec < 3600) return _f('s2ConnMinsAgo', { n: Math.floor(diffSec / 60) });
        const d = new Date(ts);
        return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    }

    _buildCloudSyncAccordion() {
        const config = SyncManager.getWebDavConfig();
        const hasConfig = WebDavClient.hasValidEndpoint(config);
        const isExpanded = this.sm ? this.sm.isSectionExpanded('s2_cloudSync', false) : false;

        const initialText = hasConfig ? (config.autoSync ? (__('webdavAutoSync') || '自动同步') : (__('s2Configured') || '已配置')) : (__('s2Unconfigured') || '未配置');
        const initialTone = hasConfig ? 'ok' : 'muted';

        this.cloudAccordion = createAccordionCard({
            iconSvg: ICON_CLOUD_SYNC,
            title: __('webdavTitle') || 'Webdav 备份与同步',
            statusText: initialText,
            statusTone: initialTone,
            expanded: isExpanded,
            onToggle: (open) => {
                if (this.sm) this.sm.setSectionExpanded('s2_cloudSync', open);
            },
            buildBody: (body, { setStatus }) => {
                // 1. 自动同步开关
                const autoSyncRow = createToggleRow({
                    title: __('webdavAutoSync') || '自动同步',
                    checked: Boolean(config.autoSync),
                    onChange: (checked) => {
                        config.autoSync = checked;
                        SyncManager.saveWebDavConfig(config);
                        setStatus(
                            WebDavClient.hasValidEndpoint(config) ? (checked ? (__('webdavAutoSync') || '自动同步') : (__('s2Configured') || '已配置')) : (__('s2Unconfigured') || '未配置'),
                            WebDavClient.hasValidEndpoint(config) ? 'ok' : 'muted'
                        );
                    }
                });
                body.appendChild(autoSyncRow.element);

                // 2. 表单字段
                const form = document.createElement('div');
                form.className = 'mp-s2-form';

                const urlField = createField({
                    label: __('webdavServerUrl') || '服务器地址',
                    value: config.url || '',
                    placeholder: 'https://dav.example.com/dav/',
                    onChange: (val) => {
                        config.url = val.trim();
                        SyncManager.saveWebDavConfig(config);
                        this.sm?.refreshCrazyScrapeAvailability?.();
                    }
                });

                const lanField = createField({
                    label: __('webdavLanUrl') || '备用 / 局域网地址 (选填)',
                    value: config.lanUrl || '',
                    placeholder: __('webdavLanUrlPlaceholder') || 'http://192.168.1.x:8080',
                    onChange: (val) => {
                        config.lanUrl = val.trim();
                        SyncManager.saveWebDavConfig(config);
                        this.sm?.refreshCrazyScrapeAvailability?.();
                    }
                });

                const userField = createField({
                    label: __('webdavUsername') || '用户名',
                    value: config.user || '',
                    placeholder: 'account@example.com',
                    onChange: (val) => {
                        config.user = val.trim();
                        SyncManager.saveWebDavConfig(config);
                    }
                });

                let passVisible = false;
                const eyeBtn = document.createElement('button');
                eyeBtn.type = 'button';
                eyeBtn.className = 'mp-s2-icon-btn';
                eyeBtn.innerHTML = ICON_EYE;
                eyeBtn.title = __('s2ConnShowPassTitle');

                const passField = createField({
                    label: __('webdavPassword') || '密码 / 应用专用密码',
                    type: 'password',
                    value: config.pass || '',
                    placeholder: '••••••••',
                    trailingEl: eyeBtn,
                    onChange: (val) => {
                        config.pass = val;
                        SyncManager.saveWebDavConfig(config);
                    }
                });

                eyeBtn.addEventListener('click', (e) => {
                    e.stopPropagation();
                    passVisible = !passVisible;
                    passField.input.type = passVisible ? 'text' : 'password';
                    eyeBtn.innerHTML = passVisible ? ICON_EYE_OFF : ICON_EYE;
                });

                const pathField = createField({
                    label: __('webdavRemotePath') || '远端存储目录',
                    value: config.path || '/MissPlayer/',
                    placeholder: '/MissPlayer/',
                    onChange: (val) => {
                        config.path = val.trim() || '/MissPlayer/';
                        SyncManager.saveWebDavConfig(config);
                    }
                });

                const persistInputs = () => {
                    config.url = urlField.input.value.trim();
                    config.lanUrl = lanField.input.value.trim();
                    config.user = userField.input.value.trim();
                    config.pass = passField.input.value;
                    config.path = pathField.input.value.trim() || '/MissPlayer/';
                    SyncManager.saveWebDavConfig(config);
                    this.sm?.refreshCrazyScrapeAvailability?.();
                    const valid = WebDavClient.hasValidEndpoint(config);
                    setStatus(valid ? (config.autoSync ? '自动同步' : '已配置') : '未配置', valid ? 'ok' : 'muted');
                    return config;
                };

                // 3. 元信息行 (本机标识 + 上次同步时间)
                const metaLine = document.createElement('div');
                metaLine.className = 'mp-s2-meta-line';

                const deviceSpan = document.createElement('span');
                deviceSpan.textContent = `${__('s2ConnDevicePrefix')}: ${getDeviceName()} (${getOrCreateClientId().slice(-6)})`;

                const timeSpan = document.createElement('span');
                const refreshTime = () => {
                    timeSpan.textContent = `${__('s2ConnLastSyncPrefix')}: ${this._formatSyncTime(SyncManager.getLastSyncTime())}`;
                };
                refreshTime();

                metaLine.appendChild(deviceSpan);
                metaLine.appendChild(timeSpan);

                // 4. 状态提示框
                const statusBox = document.createElement('div');
                statusBox.className = 'mp-s2-status-box is-hidden';

                const showStatusBox = (msg, kind = 'ok') => {
                    statusBox.className = `mp-s2-status-box is-${kind}`;
                    statusBox.textContent = msg;
                };

                // 5. 四合一动作网格
                const actionsGrid = document.createElement('div');
                actionsGrid.className = 'mp-s2-actions';

                const testBtn = document.createElement('button');
                testBtn.type = 'button';
                testBtn.className = 'mp-s2-btn';
                testBtn.innerHTML = `${ICON_CHECK} <span>${__('webdavTestConn') || '测试连接'}</span>`;

                const mergeBtn = document.createElement('button');
                mergeBtn.type = 'button';
                mergeBtn.className = 'mp-s2-btn mp-s2-btn--primary';
                mergeBtn.innerHTML = `${ICON_REFRESH} <span>${__('webdavSyncMerge') || '合并同步'}</span>`;

                const uploadBtn = document.createElement('button');
                uploadBtn.type = 'button';
                uploadBtn.className = 'mp-s2-btn';
                const uploadNormalHtml = `${ICON_CLOUD_UPLOAD} <span>${__('webdavUploadOverwrite') || '上传覆盖'}</span>`;
                uploadBtn.innerHTML = uploadNormalHtml;

                const downloadBtn = document.createElement('button');
                downloadBtn.type = 'button';
                downloadBtn.className = 'mp-s2-btn';
                const downloadNormalHtml = `${ICON_CLOUD_DOWNLOAD} <span>${__('webdavDownloadOverwrite') || '恢复备份'}</span>`;
                downloadBtn.innerHTML = downloadNormalHtml;

                const setBusy = (busy) => {
                    [testBtn, mergeBtn, uploadBtn, downloadBtn].forEach(b => { b.disabled = busy; });
                };

                testBtn.addEventListener('click', async (e) => {
                    e.stopPropagation();
                    const cfg = persistInputs();
                    if (!WebDavClient.hasValidEndpoint(cfg)) {
                        showStatusBox(__('s2ConnNeedDavUrl'), 'err');
                        return;
                    }
                    setBusy(true);
                    showStatusBox(__('s2ConnTestingDav'), 'running');
                    try {
                        const res = await SyncManager.testConnection(cfg);
                        if (res && res.success) {
                            showStatusBox(res.message || __('s2ConnOk'), 'ok');
                            setStatus(__('s2ConnOnlineBadge'), 'ok');
                        } else {
                            showStatusBox(res?.message || __('s2ConnConnectFailed'), 'err');
                            setStatus(__('s2ConnErrorBadge'), 'err');
                        }
                    } catch (err) {
                        showStatusBox(err.message || __('s2ConnConnectFailed'), 'err');
                        setStatus(__('s2ConnErrorBadge'), 'err');
                    } finally {
                        setBusy(false);
                    }
                });

                mergeBtn.addEventListener('click', async (e) => {
                    e.stopPropagation();
                    const cfg = persistInputs();
                    if (!WebDavClient.hasValidEndpoint(cfg)) {
                        showStatusBox(__('s2ConnNeedDavUrl'), 'err');
                        return;
                    }
                    setBusy(true);
                    showStatusBox(__('s2ConnMerging'), 'running');
                    try {
                        const res = await SyncManager.executeSync({
                            mode: 'merge',
                            config: cfg,
                            playerState: this.sm.playerCore?.options?.playerState
                        });
                        showStatusBox(res.message || __('s2ConnSyncSuccess'), 'ok');
                        refreshTime();
                        this.sm.syncState();
                        Toast(res.message || __('s2ConnSyncSuccess'), 2200, 'success');
                    } catch (err) {
                        showStatusBox(err.message || __('s2ConnSyncFailed'), 'err');
                    } finally {
                        setBusy(false);
                    }
                });

                bindTwoStepConfirm(uploadBtn, {
                    normalHtml: uploadNormalHtml,
                    confirmText: __('s2ConnConfirmUpload'),
                    onConfirm: async () => {
                        const cfg = persistInputs();
                        if (!WebDavClient.hasValidEndpoint(cfg)) {
                            showStatusBox(__('s2ConnNeedDavUrl'), 'err');
                            return;
                        }
                        setBusy(true);
                        showStatusBox(__('s2ConnUploading'), 'running');
                        try {
                            const res = await SyncManager.executeSync({
                                mode: 'upload',
                                config: cfg,
                                playerState: this.sm.playerCore?.options?.playerState
                            });
                            showStatusBox(res.message || __('s2ConnUploadedOk'), 'ok');
                            refreshTime();
                        } catch (err) {
                            showStatusBox(err.message || __('s2ConnUploadFailed'), 'err');
                        } finally {
                            setBusy(false);
                        }
                    }
                });

                bindTwoStepConfirm(downloadBtn, {
                    normalHtml: downloadNormalHtml,
                    confirmText: __('s2ConnConfirmDownload'),
                    onConfirm: async () => {
                        const cfg = persistInputs();
                        if (!WebDavClient.hasValidEndpoint(cfg)) {
                            showStatusBox(__('s2ConnNeedDavUrl'), 'err');
                            return;
                        }
                        setBusy(true);
                        showStatusBox(__('s2ConnDownloading'), 'running');
                        try {
                            const res = await SyncManager.executeSync({
                                mode: 'download',
                                config: cfg,
                                playerState: this.sm.playerCore?.options?.playerState
                            });
                            showStatusBox(res.message || __('s2ConnDownloadedOk'), 'ok');
                            refreshTime();
                            this.sm.syncState();
                        } catch (err) {
                            showStatusBox(err.message || __('s2ConnDownloadFailed'), 'err');
                        } finally {
                            setBusy(false);
                        }
                    }
                });

                actionsGrid.appendChild(testBtn);
                actionsGrid.appendChild(mergeBtn);
                actionsGrid.appendChild(uploadBtn);
                actionsGrid.appendChild(downloadBtn);

                form.appendChild(urlField.element);
                form.appendChild(lanField.element);
                form.appendChild(userField.element);
                form.appendChild(passField.element);
                form.appendChild(pathField.element);
                form.appendChild(metaLine);
                form.appendChild(actionsGrid);
                form.appendChild(statusBox);
                body.appendChild(form);
            }
        });

        return this.cloudAccordion.element;
    }

    _openPeachWeb(targetUrl) {
        const clean = PeachService.sanitizeBaseUrl(targetUrl);
        if (!clean) {
            Toast(__('s2ConnNeedPeachUrl'), 2000, 'warning');
            return;
        }
        Toast(__('s2ConnOpeningPeach'), 2000, 'info');
        if (typeof GM_openInTab === 'function') {
            GM_openInTab(clean, { active: true, insert: true });
        } else if (typeof GM !== 'undefined' && GM && typeof GM.openInTab === 'function') {
            GM.openInTab(clean, { active: true, insert: true });
        } else {
            window.open(clean, '_blank');
        }
    }

    _buildPeachAccordion() {
        const config = PeachService.getConfig();
        const isExpanded = this.sm ? this.sm.isSectionExpanded('s2_peach', false) : false;

        const initialText = config.enabled ? (PeachService.hasDedicatedToken() ? __('s2Configured') : __('s2ConnPeachPendingPair')) : __('s2StatusNotEnabled');
        const initialTone = config.enabled ? (PeachService.hasDedicatedToken() ? 'ok' : 'warn') : 'muted';

        const scheduleStatusCheck = (setPillStatus) => {
            if (this._peachCheckTimer) clearTimeout(this._peachCheckTimer);
            setPillStatus(__('s2AiTestingBadge'), 'info');
            this._peachCheckTimer = setTimeout(async () => {
                const res = await PeachService.testConnection();
                if (res && res.ok) {
                    setPillStatus(res.status === 'full' ? __('s2ConnPeachFullBadge') : __('s2ConnPeachIngestBadge'), 'ok');
                } else {
                    const latest = PeachService.getConfig();
                    setPillStatus(latest.enabled ? __('s2AiDisconnectedBadge') : __('s2StatusNotEnabled'), latest.enabled ? 'err' : 'muted');
                }
            }, 350);
        };

        this.peachAccordion = createAccordionCard({
            iconSvg: ICON_PEACH,
            title: __('s2ConnPeachTitle'),
            statusText: initialText,
            statusTone: initialTone,
            expanded: isExpanded,
            onToggle: (open) => {
                if (this.sm) this.sm.setSectionExpanded('s2_peach', open);
                if (open && this.peachAccordion) {
                    scheduleStatusCheck((t, tone) => this.peachAccordion.setStatus(t, tone));
                }
            },
            buildBody: (body, { setStatus }) => {
                const refreshPeachButtons = () => {
                    const uiManager = this.sm?.uiManager || this.sm?.playerCore?.uiManager;
                    if (uiManager && typeof uiManager.updatePeachButtonVisibility === 'function') {
                        uiManager.updatePeachButtonVisibility();
                    }
                };

                // 1. 主启用开关（不再依赖 betaMode）
                const enableRow = createToggleRow({
                    title: __('s2ConnPeachEnableTitle'),
                    subtext: __('s2ConnPeachEnableSub'),
                    checked: Boolean(config.enabled),
                    onChange: (checked) => {
                        PeachService.saveConfig({ enabled: checked });
                        refreshPeachButtons();
                        if (checked) {
                            scheduleStatusCheck(setStatus);
                        } else {
                            setStatus(__('s2StatusNotEnabled'), 'muted');
                        }
                    }
                });
                body.appendChild(enableRow.element);

                // 2. 表单区
                const form = document.createElement('div');
                form.className = 'mp-s2-form';

                const clearBaseBtn = document.createElement('button');
                clearBaseBtn.type = 'button';
                clearBaseBtn.className = `mp-s2-btn mp-s2-btn--danger mp-s2-btn--sm ${config.base ? '' : 'is-hidden'}`.trim();
                clearBaseBtn.textContent = __('s2ConnDeleteBtn');

                const tokenStatusRow = document.createElement('div');
                tokenStatusRow.className = 'mp-s2-meta-line';

                const originsWrap = document.createElement('div');
                originsWrap.className = 'mp-s2-chips';

                const baseField = createField({
                    label: __('s2ConnPeachUrlLabel'),
                    value: config.base || '',
                    placeholder: 'http://192.168.1.x:8000',
                    trailingEl: clearBaseBtn,
                    onInput: (val) => {
                        clearBaseBtn.classList.toggle('is-hidden', !val.trim());
                    }
                });

                const renderTokenRow = () => {
                    tokenStatusRow.innerHTML = '';
                    const latest = PeachService.getConfig();
                    const curBase = baseField.input.value.trim() || latest.base;
                    if (!curBase) return;

                    const hasToken = PeachService.hasDedicatedToken();
                    const pill = createPill(hasToken ? __('s2ConnTokenBound') : __('s2ConnTokenMissing'), hasToken ? 'ok' : 'warn');
                    const actionBtn = document.createElement('button');
                    actionBtn.type = 'button';
                    actionBtn.className = 'mp-s2-btn';
                    actionBtn.textContent = hasToken ? __('s2ConnPeachRefreshToken') : __('s2ConnPeachOpenPair');

                    actionBtn.addEventListener('click', async (e) => {
                        e.stopPropagation();
                        const target = baseField.input.value.trim() || PeachService.getConfig().base;
                        if (hasToken && typeof window !== 'undefined' && window.location?.origin === target) {
                            actionBtn.disabled = true;
                            const res = await PeachService.acquireDedicatedToken(target);
                            actionBtn.disabled = false;
                            Toast(res?.ok ? __('s2ConnTokenRefreshed') : (res?.message || __('s2ConnFetchFailed')), 1800, res?.ok ? 'success' : 'warning');
                            renderTokenRow();
                            scheduleStatusCheck(setStatus);
                        } else {
                            this._openPeachWeb(target);
                        }
                    });

                    tokenStatusRow.appendChild(pill);
                    tokenStatusRow.appendChild(actionBtn);
                };

                const renderOriginChips = () => {
                    originsWrap.innerHTML = '';
                    const origins = PeachService.getOrigins();
                    const active = PeachService.getConfig().base;
                    if (!origins || origins.length === 0) return;

                    origins.forEach(origin => {
                        const chip = document.createElement('button');
                        chip.type = 'button';
                        chip.className = `mp-s2-chip ${origin === active ? 'is-active' : ''}`.trim();

                        const lbl = document.createElement('span');
                        lbl.textContent = origin.replace(/^https?:\/\//, '');
                        chip.appendChild(lbl);

                        const rm = document.createElement('span');
                        rm.className = 'mp-s2-chip-remove';
                        rm.textContent = '×';
                        rm.addEventListener('click', (e) => {
                            e.stopPropagation();
                            PeachService.removeOrigin(origin);
                            const nextCfg = PeachService.getConfig();
                            baseField.input.value = nextCfg.base || '';
                            clearBaseBtn.classList.toggle('is-hidden', !baseField.input.value.trim());
                            renderOriginChips();
                            renderTokenRow();
                            scheduleStatusCheck(setStatus);
                        });
                        chip.appendChild(rm);

                        chip.addEventListener('click', (e) => {
                            e.stopPropagation();
                            if (origin !== active) {
                                PeachService.setActiveBase(origin);
                                baseField.input.value = origin;
                                clearBaseBtn.classList.remove('is-hidden');
                                renderOriginChips();
                                renderTokenRow();
                                scheduleStatusCheck(setStatus);
                            }
                        });

                        originsWrap.appendChild(chip);
                    });
                };

                const handleBaseCommit = () => {
                    const raw = baseField.input.value.trim();
                    if (raw.startsWith('{') && raw.endsWith('}')) {
                        try {
                            const parsed = JSON.parse(raw);
                            if (parsed.base || parsed.url) {
                                const newBase = PeachService.sanitizeBaseUrl(parsed.base || parsed.url);
                                PeachService.saveConfig({
                                    base: newBase,
                                    token: parsed.token || PeachService.getConfig().token,
                                    enabled: true
                                });
                                baseField.input.value = newBase;
                                enableRow.setChecked(true, false);
                                Toast(__('s2ConnPeachImported'), 1800, 'success');
                            }
                        } catch (_) {}
                    } else {
                        const clean = PeachService.sanitizeBaseUrl(raw);
                        PeachService.saveConfig({ base: clean });
                        baseField.input.value = clean;
                    }
                    clearBaseBtn.classList.toggle('is-hidden', !baseField.input.value.trim());
                    refreshPeachButtons();
                    renderOriginChips();
                    renderTokenRow();
                    scheduleStatusCheck(setStatus);
                };

                baseField.input.addEventListener('change', handleBaseCommit);
                baseField.input.addEventListener('paste', () => setTimeout(handleBaseCommit, 50));

                clearBaseBtn.addEventListener('click', (e) => {
                    e.stopPropagation();
                    PeachService.clearBase();
                    baseField.input.value = '';
                    clearBaseBtn.classList.add('is-hidden');
                    refreshPeachButtons();
                    renderOriginChips();
                    renderTokenRow();
                    setStatus(__('s2StatusNotEnabled'), 'muted');
                });

                // 3. 流网关配置
                const gwBaseField = createField({
                    label: __('s2ConnGatewayUrl'),
                    value: config.gatewayBase || '',
                    placeholder: 'http://host.docker.internal:8765',
                    onChange: (val) => {
                        PeachService.saveConfig({ gatewayBase: val.trim() });
                        scheduleStatusCheck(setStatus);
                    }
                });

                const gwTokenField = createField({
                    label: __('s2ConnGatewayToken'),
                    value: config.gatewayToken || 'dev',
                    placeholder: 'dev',
                    onChange: (val) => {
                        PeachService.saveConfig({ gatewayToken: val.trim() || 'dev' });
                        scheduleStatusCheck(setStatus);
                    }
                });

                // 4. WebDAV 写入模式
                const syncWebDav = SyncManager.getWebDavConfig();
                const hasSync = WebDavClient.hasValidEndpoint(syncWebDav);
                let activeMode = config.webdavMode || PEACH_WEBDAV_MODE_SYNC_DEFAULT;
                if (!hasSync) activeMode = PEACH_WEBDAV_MODE_STANDALONE;

                const subpanelHost = document.createElement('div');
                subpanelHost.className = 'mp-s2-conditional';

                const renderStorageModeSub = (mode) => {
                    subpanelHost.innerHTML = '';
                    if (mode === PEACH_WEBDAV_MODE_SYNC_DEFAULT && hasSync) {
                        const base = syncWebDav.path || '/MissPlayer/';
                        const norm = base.endsWith('/') ? base : `${base}/`;
                        const note = document.createElement('div');
                        note.className = 'mp-s2-status-box';
                        note.textContent = _f('s2ConnModeANote', { dir: `${norm}peach-media/` });
                        subpanelHost.appendChild(note);
                    } else if (mode === PEACH_WEBDAV_MODE_SYNC_CUSTOM && hasSync) {
                        const dirField = createField({
                            label: __('s2ConnModeBLabel'),
                            value: config.webdavCustomDir || config.strmDir || '/Media/STRM/',
                            placeholder: '/Media/STRM/',
                            onChange: (val) => PeachService.saveConfig({ webdavCustomDir: val.trim() })
                        });
                        subpanelHost.appendChild(dirField.element);
                    } else {
                        const sUrl = createField({
                            label: __('s2ConnStandaloneUrl'),
                            value: config.webdavStandaloneUrl || '',
                            placeholder: 'https://dav.example.com/dav/'
                        });
                        const sLan = createField({
                            label: __('s2ConnStandaloneLanUrl'),
                            value: config.webdavStandaloneLanUrl || '',
                            placeholder: 'http://192.168.1.x:8080'
                        });
                        const sUser = createField({
                            label: __('s2ConnUsername'),
                            value: config.webdavStandaloneUser || '',
                            placeholder: __('s2ConnUsername')
                        });
                        const sPass = createField({
                            label: __('s2ConnPassword'),
                            type: 'password',
                            value: config.webdavStandalonePass || '',
                            placeholder: '••••••••'
                        });
                        const sDir = createField({
                            label: __('s2ConnSubdir'),
                            value: config.webdavStandaloneDir || '/Media/STRM/',
                            placeholder: '/Media/STRM/'
                        });
                        const saveStandalone = () => {
                            PeachService.saveConfig({
                                webdavStandaloneUrl: sUrl.input.value.trim(),
                                webdavStandaloneLanUrl: sLan.input.value.trim(),
                                webdavStandaloneUser: sUser.input.value.trim(),
                                webdavStandalonePass: sPass.input.value,
                                webdavStandaloneDir: sDir.input.value.trim()
                            });
                        };
                        [sUrl, sLan, sUser, sPass, sDir].forEach(f => {
                            f.input.addEventListener('change', saveStandalone);
                            subpanelHost.appendChild(f.element);
                        });
                    }
                };

                const modeWrap = document.createElement('div');
                modeWrap.className = 'mp-s2-field';
                const modeLbl = document.createElement('label');
                modeLbl.className = 'mp-s2-field-label';
                modeLbl.textContent = __('s2ConnStrmMode');
                modeWrap.appendChild(modeLbl);

                if (hasSync) {
                    const seg = createSegmentedControl({
                        fullWidth: true,
                        options: [
                            { label: __('s2ConnModeReuse'), value: PEACH_WEBDAV_MODE_SYNC_DEFAULT },
                            { label: __('s2ConnModeCustom'), value: PEACH_WEBDAV_MODE_SYNC_CUSTOM },
                            { label: __('s2ConnModeStandalone'), value: PEACH_WEBDAV_MODE_STANDALONE }
                        ],
                        value: activeMode,
                        onChange: (val) => {
                            PeachService.saveConfig({ webdavMode: val });
                            renderStorageModeSub(val);
                        }
                    });
                    modeWrap.appendChild(seg.element);
                }

                renderTokenRow();
                renderOriginChips();
                renderStorageModeSub(activeMode);

                // 5. 测试连接按钮
                const actionRow = document.createElement('div');
                actionRow.className = 'mp-s2-actions mp-s2-actions--single';

                const testPeachBtn = document.createElement('button');
                testPeachBtn.type = 'button';
                testPeachBtn.className = 'mp-s2-btn mp-s2-btn--primary';
                testPeachBtn.innerHTML = `${ICON_SERVER} <span>${__('s2ConnTestPeachBtn')}</span>`;
                testPeachBtn.addEventListener('click', async (e) => {
                    e.stopPropagation();
                    testPeachBtn.disabled = true;
                    setStatus(__('s2AiTestingBadge'), 'info');
                    const res = await PeachService.testConnection();
                    testPeachBtn.disabled = false;
                    if (res && res.ok) {
                        setStatus(res.status === 'full' ? __('s2ConnPeachFullBadge') : __('s2ConnPeachIngestBadge'), 'ok');
                        Toast(res.message || __('s2ConnPeachOk'), 2000, 'success');
                    } else {
                        setStatus(__('s2AiDisconnectedBadge'), 'err');
                        Toast(res?.message || __('s2ConnConnectFailed'), 2500, 'warning');
                    }
                });
                actionRow.appendChild(testPeachBtn);

                form.appendChild(baseField.element);
                form.appendChild(tokenStatusRow);
                form.appendChild(originsWrap);
                form.appendChild(gwBaseField.element);
                form.appendChild(gwTokenField.element);
                form.appendChild(modeWrap);
                form.appendChild(subpanelHost);
                form.appendChild(actionRow);
                body.appendChild(form);
            }
        });

        return this.peachAccordion.element;
    }

    _render() {
        const oldLabel = this.element.querySelector('.mp-s2-group-label');
        this.element.innerHTML = '';
        if (oldLabel) this.element.appendChild(oldLabel);

        this.element.appendChild(this._buildCloudSyncAccordion());
        this.element.appendChild(this._buildPeachAccordion());
        this.element.appendChild(
            buildAiConnectionAccordion({
                sm: this.sm,
                iconSvg: ICON_SPARKLES,
                onConfigChange: () => {
                    this.sm?.playerCore?.controlManager?.commentPanel?.refreshAiBriefVisibility?.();
                    this.sm?.controlManager?.commentPanel?.refreshAiBriefVisibility?.();
                    this.sm?.playerCore?.loopManager?.bottomSheet?.updateBottomSheet?.();
                    this.sm?.controlManager?.loopManager?.bottomSheet?.updateBottomSheet?.();
                }
            })
        );
    }
}
