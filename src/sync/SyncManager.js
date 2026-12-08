function sanitizeSeekStepList(arr, isCustom = false) {
    if (!Array.isArray(arr)) return isCustom ? [] : ['5s', '10s', '30s', '1m', '5m', '10m'];
    const valid = arr.filter(s => typeof s === 'string' && /^\d+[sm]$/i.test(s.trim())).map(s => s.trim().toLowerCase());
    const unique = Array.from(new Set(valid));
    return isCustom ? unique.slice(0, 30) : (unique.length > 0 ? unique : ['5s', '10s', '30s', '1m', '5m', '10m']);
}

import { getValue, setValue, deleteValue, hasGMApi, getBool, getLocalStorage, setLocalStorage } from '../utils/storage.js';
import { cleanAvCode } from '../utils/videoCode.js';
import { WebDavClient } from './WebDavClient.js';
import { __ } from '../constants/i18n.js';

const AV_CODE_ALIASES_KEY = 'mp_avcode_migrated_aliases';

const LLM_SYNC_KEYS = {
    enabled: 'mp_llm_enabled',
    baseUrl: 'mp_llm_base_url',
    apiKey: 'mp_llm_api_key',
    model: 'mp_llm_model',
    timeoutMs: 'mp_llm_timeout_ms',
    featureCommentBrief: 'mp_llm_feat_comment_brief',
    featureAutoTag: 'mp_llm_feat_auto_tag',
    autoTagOnMark: 'mp_llm_auto_tag_on_mark',
    featureHighlightFusion: 'mp_llm_feat_highlight_fusion',
    vibeTags: 'mp_llm_vibe_tags',
    aiDebugEnabled: 'mp_llm_debug_enabled',
    aiDebugDir: 'mp_llm_debug_webdav_dir',
    providers: 'mp_llm_providers',
    activeProviderId: 'mp_llm_active_provider_id',
    cacheEpoch: 'mp_llm_cache_epoch'
};

const PEACH_SYNC_KEYS = {
    enabled: 'mp_peach_enabled',
    base: 'mp_peach_base',
    origins: 'mp_peach_origins',
    token: 'mp_peach_token',
    strmDir: 'mp_peach_strm_dir',
    remoteScraper: 'mp_peach_remote_scraper',
    gatewayBase: 'mp_peach_gateway_base',
    gatewayToken: 'mp_peach_gateway_token',
    webdavMode: 'mp_peach_webdav_mode',
    webdavCustomDir: 'mp_peach_webdav_custom_dir',
    webdavStandaloneUrl: 'mp_peach_webdav_standalone_url',
    webdavStandaloneLanUrl: 'mp_peach_webdav_standalone_lan_url',
    webdavStandaloneUser: 'mp_peach_webdav_standalone_user',
    webdavStandalonePass: 'mp_peach_webdav_standalone_pass',
    webdavStandaloneDir: 'mp_peach_webdav_standalone_dir',
    dismissedLibAdvice: 'mp_peach_dismissed_lib_advice'
};

const KNOWN_AUTOLOGIN_SITES = ['MISSAV', 'JABLE'];

function hasAiConfig(cfg) {
    if (!cfg || typeof cfg !== 'object') return false;
    if (cfg.enabled === true) return true;
    if (Array.isArray(cfg.providers) && cfg.providers.some(p => p && (p.baseUrl || p.model || (Array.isArray(p.apiKeys) && p.apiKeys.length > 0)))) {
        return true;
    }
    if (cfg.baseUrl || cfg.model || cfg.apiKey || (Array.isArray(cfg.apiKeys) && cfg.apiKeys.length > 0)) {
        return true;
    }
    return Array.isArray(cfg.vibeTags) && cfg.vibeTags.length > 0;
}

function hasPeachConfig(cfg) {
    if (!cfg || typeof cfg !== 'object') return false;
    return Boolean(
        cfg.enabled ||
        cfg.base ||
        (Array.isArray(cfg.origins) && cfg.origins.length > 0) ||
        cfg.token ||
        cfg.gatewayBase ||
        cfg.webdavStandaloneUrl
    );
}

function resolveLwwChoice(lTs, rTs, localLastMod, remoteLastMod) {
    const hasL = typeof lTs === 'number' && lTs > 0;
    const hasR = typeof rTs === 'number' && rTs > 0;
    if (!hasL && hasR) return 'remote';
    if (hasL && !hasR) return 'local';
    if (hasL && hasR) return lTs >= rTs ? 'local' : 'remote';
    return (localLastMod || 0) >= (remoteLastMod || 0) ? 'local' : 'remote';
}

function resolveCanonicalMarkerKey(rawKey, aliasMap = null) {
    if (!rawKey || typeof rawKey !== 'string' || !rawKey.startsWith('tabs_')) return rawKey;
    if (aliasMap && typeof aliasMap === 'object' && aliasMap[rawKey]) {
        return aliasMap[rawKey];
    }
    const suffix = rawKey.slice(5);
    const canonical = cleanAvCode(suffix);
    return canonical ? `tabs_${canonical}` : rawKey;
}

const CLIENT_ID_KEY = 'mp_client_id';
const WEBDAV_CONFIG_KEY = 'mp_webdav_config';
const LAST_SYNC_TIME_KEY = 'mp_webdav_last_sync_time';
const TOMBSTONES_KEY = 'mp_sync_tombstones';
const SETTING_TIMESTAMPS_KEY = 'mp_setting_timestamps';

const CURRENT_SCHEMA_VERSION = 2;
const MAX_TOMBSTONE_AGE = 30 * 24 * 60 * 60 * 1000; // 30 天墓碑保留窗口 (GC 机制)
const SCRIPT_VERSION = (typeof GM_info !== 'undefined' && GM_info?.script?.version) ? GM_info.script.version : '5.7.126-beta.011';

/**
 * 获取或创建当前终端唯一 Client ID
 */
export function getOrCreateClientId() {
    let storedId = getValue(CLIENT_ID_KEY, '');
    if (storedId) return storedId;

    // 生成基于随机数与时间戳的唯一标识
    const randPart = Math.random().toString(36).substring(2, 10);
    const timePart = Date.now().toString(36).substring(4);
    const newId = `mp_${randPart}${timePart}`;
    
    setValue(CLIENT_ID_KEY, newId);
    return newId;
}

/**
 * 获取当前终端的人性化设备名称 (例如 "Windows / Chrome" 或 "iPhone / Safari")
 */
export function getDeviceName() {
    const ua = navigator.userAgent;
    let os = 'Unknown OS';
    if (/iPad|iPhone|iPod/.test(ua)) os = /iPad/.test(ua) ? 'iPad' : 'iPhone';
    else if (/Macintosh|Mac OS X/.test(ua)) os = 'macOS';
    else if (/Windows NT/.test(ua)) os = 'Windows';
    else if (/Android/.test(ua)) os = 'Android';
    else if (/Linux/.test(ua)) os = 'Linux';

    let browser = 'Browser';
    if (/ScriptCat/i.test(ua)) browser = 'ScriptCat';
    else if (/Edg/i.test(ua)) browser = 'Edge';
    else if (/Chrome/i.test(ua) && !/Edg/i.test(ua)) browser = 'Chrome';
    else if (/Safari/i.test(ua) && !/Chrome/i.test(ua)) browser = 'Safari';
    else if (/Firefox/i.test(ua)) browser = 'Firefox';

    return `${os} (${browser})`;
}

/**
 * 获取当前终端形态类别 ('mobile' | 'tablet' | 'desktop')
 */
export function getDeviceType() {
    const ua = navigator.userAgent;
    if (/iPad/i.test(ua) || (navigator.maxTouchPoints > 1 && /Macintosh/.test(ua))) return 'tablet';
    if (/Mobile|iPhone|Android/i.test(ua)) return 'mobile';
    return 'desktop';
}

/**
 * 云同步与多设备配置管理引擎 (SyncManager)
 * 采用 CRDT / LWW-Element-Set 最终一致性算法与墓碑标记 (Tombstones)，
 * 彻底解决多端非实时异步同步时已删除打点/配置被错误回流复活的问题。
 */
export class SyncManager {
    /**
     * 获取持久化保存的 WebDAV 连接配置
     */
    static getWebDavConfig() {
        const defaultCfg = {
            url: '',
            lanUrl: '',
            user: '',
            pass: '',
            path: '/MissPlayer/',
            autoSync: true
        };
        const saved = getValue(WEBDAV_CONFIG_KEY, null);
        return Object.assign({}, defaultCfg, (saved && typeof saved === 'object') ? saved : {});
    }

    /**
     * 保存 WebDAV 连接配置 (当端点或用户名发生变更时主动清零活跃路由租约)
     */
    static saveWebDavConfig(config) {
        const prev = this.getWebDavConfig();
        setValue(WEBDAV_CONFIG_KEY, config);
        if (
            prev.url !== (config?.url || '') ||
            prev.lanUrl !== (config?.lanUrl || '') ||
            prev.user !== (config?.user || '')
        ) {
            WebDavClient.clearEndpointLease();
        }
    }

    /**
     * 获取上次同步成功时间戳
     */
    static getLastSyncTime() {
        return getValue(LAST_SYNC_TIME_KEY, 0);
    }

    /**
     * 设置上次同步成功时间戳
     */
    static setLastSyncTime(timestamp = Date.now()) {
        setValue(LAST_SYNC_TIME_KEY, timestamp);
    }

    // =========================================================================
    //  墓碑机制 (Tombstones) 与 字段时间戳管理
    // =========================================================================

    /**
     * 获取本地删除墓碑表
     * @returns {{ markers: Object.<string, { deletedAt: number, videoKey: string }>, customSeekSteps: Object.<string, number>, videos: Object.<string, number> }}
     */
    static getLocalTombstones() {
        const defaultTombstones = {
            markers: {},
            customSeekSteps: {},
            videos: {}
        };
        const stored = getValue(TOMBSTONES_KEY, null);
        if (!stored || typeof stored !== 'object') return defaultTombstones;
        return {
            markers: (stored.markers && typeof stored.markers === 'object') ? stored.markers : {},
            customSeekSteps: (stored.customSeekSteps && typeof stored.customSeekSteps === 'object') ? stored.customSeekSteps : {},
            videos: (stored.videos && typeof stored.videos === 'object') ? stored.videos : {}
        };
    }

    /**
     * 保存本地墓碑表 (自动执行 30 天 GC)
     */
    static saveLocalTombstones(tombstones) {
        const cleaned = this.purgeExpiredTombstones(tombstones);
        setValue(TOMBSTONES_KEY, cleaned);
    }

    /**
     * 记录一个删除操作墓碑 (Tombstone)
     * @param {'markers' | 'customSeekSteps' | 'videos'} type - 删除类型
     * @param {string} id - 被删除实体的唯一标识
     * @param {string} [extraInfo=null] - 附加信息 (如 videoKey)
     */
    static recordTombstone(type, id, extraInfo = null) {
        if (!id) return;
        const tombstones = this.getLocalTombstones();
        const now = Date.now();

        if (type === 'markers') {
            tombstones.markers[id] = { deletedAt: now, videoKey: extraInfo || '' };
        } else if (type === 'customSeekSteps') {
            tombstones.customSeekSteps[id] = now;
        } else if (type === 'videos') {
            tombstones.videos[id] = now;
        }

        this.saveLocalTombstones(tombstones);
    }

    /**
     * 清除某个实体的墓碑 (当实体被重新创建或修改时)
     */
    static clearTombstone(type, id) {
        if (!id) return;
        const tombstones = this.getLocalTombstones();
        let changed = false;

        if (type === 'markers' && tombstones.markers[id]) {
            delete tombstones.markers[id];
            changed = true;
        } else if (type === 'customSeekSteps' && tombstones.customSeekSteps[id]) {
            delete tombstones.customSeekSteps[id];
            changed = true;
        } else if (type === 'videos' && tombstones.videos[id]) {
            delete tombstones.videos[id];
            changed = true;
        }

        if (changed) {
            this.saveLocalTombstones(tombstones);
        }
    }

    /**
     * 垃圾回收已超过 30 天的陈旧墓碑，避免元数据无限增长
     */
    static purgeExpiredTombstones(tombstones) {
        if (!tombstones || typeof tombstones !== 'object') {
            return { markers: {}, customSeekSteps: {}, videos: {} };
        }
        const now = Date.now();
        const cutoff = now - MAX_TOMBSTONE_AGE;

        const cleanedMarkers = {};
        if (tombstones.markers) {
            for (const [id, meta] of Object.entries(tombstones.markers)) {
                const time = typeof meta === 'object' ? meta.deletedAt : meta;
                if (time && time >= cutoff) {
                    cleanedMarkers[id] = typeof meta === 'object' ? meta : { deletedAt: time };
                }
            }
        }

        const cleanedSteps = {};
        if (tombstones.customSeekSteps) {
            for (const [step, time] of Object.entries(tombstones.customSeekSteps)) {
                if (time >= cutoff) cleanedSteps[step] = time;
            }
        }

        const cleanedVideos = {};
        if (tombstones.videos) {
            for (const [k, time] of Object.entries(tombstones.videos)) {
                if (time >= cutoff) cleanedVideos[k] = time;
            }
        }

        return {
            markers: cleanedMarkers,
            customSeekSteps: cleanedSteps,
            videos: cleanedVideos
        };
    }

    /**
     * 获取各项设置项的独立修改时间戳
     */
    static getLocalSettingTimestamps() {
        const stored = getValue(SETTING_TIMESTAMPS_KEY, null);
        return (stored && typeof stored === 'object') ? stored : {};
    }

    /**
     * 记录设置项更新修改时间
     */
    static recordSettingUpdate(key) {
        if (!key) return;
        const timestamps = this.getLocalSettingTimestamps();
        timestamps[key] = Date.now();
        setValue(SETTING_TIMESTAMPS_KEY, timestamps);
    }

    // =========================================================================
    //  数据包打包与架构迁移 (Schema Migration)
    // =========================================================================

    /**
     * 收集本地所有需同步的数据包 (Settings + Markers + Tombstones + Meta)
     */
    static gatherLocalData(playerState = null) {
        const clientId = getOrCreateClientId();
        const now = Date.now();
        const tombstones = this.getLocalTombstones();
        const settingTimestamps = this.getLocalSettingTimestamps();

        // 1. 收集 Settings 配置 (完备支持 Beta 实验室与自建库端点凭据)
        const baseSettings = {
            showProgressBar: true,
            showSeekControlRow: true,
            showLoopControlRow: true,
            showPlaybackControlRow: true,
            enabledSeekSteps: sanitizeSeekStepList(getValue('enabledSeekSteps', ['5s', '10s', '30s', '1m', '5m', '10m']), false),
            customUserSeekSteps: sanitizeSeekStepList(getValue('customUserSeekSteps', []), true),
            showCommentsSection: true,
            enabledCommentSources: getValue('enabledCommentSources', { jable: true, javdb: true, javlibrary: false }),
            globalLang: getValue('globalLang', 'auto'),
            subtitleEnabled: getValue('subtitleEnabled', true),
            subtitleFontSize: getValue('subtitleFontSize', 'medium'),
            subtitleVerticalOffset: parseInt(getValue('subtitleVerticalOffset', 0), 10) || 0,
            subtitleAutoBest: getValue('subtitleAutoBest', false),
            subtitlePreferredLang: getValue('subtitlePreferredLang', 'auto'),
            sidebarPosition: getValue('sidebarPosition', 'right'),
            sidebarHidden: getValue('sidebarHidden', false),
            preferredPlaybackRate: parseFloat(getValue('preferredPlaybackRate', 1.0)) || 1.0,
            pauseOnBlur: getValue('pauseOnBlur', true),
            buttonSoundEnabled: getValue('buttonSoundEnabled', true),
            defaultMuted: getValue('defaultMuted', true),
            muteResetMinutes: parseInt(getValue('muteResetMinutes', 5), 10) || 5,
            autoHighestQuality: getValue('autoHighestQuality', true),
            autoUncensored: getValue('autoUncensored', false),
            autoCheckUpdate: getValue('autoCheckUpdate', true),
            updateChannel: getValue('updateChannel', 'stable'),
            telemetryEnabled: false,
            debugMode: getValue('debugMode', false),
            debugFilterHasNumbers: getBool('debugFilterHasNumbers', false),
            betaMode: getValue('betaMode', false),
            dataMode: getValue('dataMode', 'local') === 'shared' ? 'shared' : 'local',
            hidePrivateData: getValue('hidePrivateData', false),
            betaHeatmap: getValue('betaHeatmap', false),
            betaFirstCapsulePlay: getValue('betaFirstCapsulePlay', false),
            betaPlayMode: getValue('betaPlayMode', 'normal'),
            previewDurationSeconds: parseInt(getValue('previewDurationSeconds', 5), 10) || 5,
            climaxDurationSeconds: parseInt(getValue('climaxDurationSeconds', 60), 10) || 60,
            betaColorPlayMode: getValue('betaColorPlayMode', 'preview'),
            betaCapsuleUndo: getValue('betaCapsuleUndo', true),
            betaDeepLinking: true,
            betaDbEndpoint: getValue('betaDbEndpoint', '') || '',
            betaDbApiKey: getValue('betaDbApiKey', '') || '',
            betaSingleHandMode: getValue('betaSingleHandMode', false),
            singleHandPosition: getValue('singleHandPosition', 'right') || 'right',
            subtitleDisplayMode: getValue('subtitleDisplayMode', 'primary') || 'primary',
            crazyScrapeMode: getValue('crazyScrapeMode', false),
            crazyForceRescrape: getValue('crazyForceRescrape', false)
        };
        const settings = Object.assign({}, baseSettings, playerState?.settings || {});

        // 2. 收集所有视频打点数据 (tabs_*)，规范化补全 id / createdAt / updatedAt 并归一变体键
        const markers = {};
        const aliasMap = getValue(AV_CODE_ALIASES_KEY, {});
        try {
            const processList = (rawKey, val) => {
                const cleanKey = resolveCanonicalMarkerKey(rawKey, aliasMap);
                if (Array.isArray(val) && val.length > 0) {
                    const normalized = val.map(item => {
                        const m = { ...item };
                        if (!m.id) {
                            const start = Math.round((m.startTime || m.tabTime || 0) * 10);
                            const end = Math.round((m.endTime || m.tabEnd || 0) * 10);
                            m.id = `tab_${start}_${end}_${Math.random().toString(36).slice(2, 6)}`;
                        }
                        if (!m.createdAt) m.createdAt = now;
                        if (!m.updatedAt) m.updatedAt = m.createdAt;
                        return m;
                    });
                    if (Array.isArray(markers[cleanKey]) && markers[cleanKey].length > 0) {
                        const byId = new Map(markers[cleanKey].map(t => [t.id, t]));
                        for (const t of normalized) {
                            const ex = byId.get(t.id);
                            if (!ex || (t.updatedAt || 0) > (ex.updatedAt || 0)) byId.set(t.id, t);
                        }
                        markers[cleanKey] = Array.from(byId.values());
                    } else {
                        markers[cleanKey] = normalized;
                    }
                }
            };

            if (typeof GM_listValues === 'function') {
                const keys = GM_listValues();
                for (const k of keys) {
                    if (k && k.startsWith('tabs_')) {
                        processList(k, getValue(k, []));
                    }
                }
            } else {
                for (let i = 0; i < localStorage.length; i++) {
                    const k = localStorage.key(i);
                    if (k) {
                        let cleanKey = k;
                        if (k.startsWith('mp_')) cleanKey = k.replace(/^mp_/, '');
                        if (cleanKey.startsWith('tabs_')) {
                            processList(cleanKey, getValue(cleanKey, []));
                        }
                    }
                }
            }
        } catch (e) {
            console.warn('[SyncManager] 收集打点数据遇到异常:', e);
        }

        const deviceType = getDeviceType();
        const layoutTs = Math.max(
            settingTimestamps.sidebarPosition || 0,
            settingTimestamps.sidebarHidden || 0,
            settingTimestamps.singleHandPosition || 0,
            settingTimestamps.singleHandCollapsed || 0,
            settingTimestamps.betaSingleHandMode || 0
        );
        const deviceLayouts = {
            [deviceType]: {
                sidebarPosition: getValue('sidebarPosition', 'right'),
                sidebarHidden: getBool('sidebarHidden', false),
                singleHandPosition: getValue('singleHandPosition', 'right') || 'right',
                singleHandCollapsed: getBool('singleHandCollapsed', false),
                updatedAt: layoutTs
            }
        };

        const aiConfig = this._gatherAiConfig(settingTimestamps);
        const peachConfig = this._gatherPeachConfig(settingTimestamps);
        const autologin = this._gatherAutologin(settingTimestamps);

        return {
            schemaVersion: CURRENT_SCHEMA_VERSION,
            scriptVersion: SCRIPT_VERSION,
            lastModified: now,
            lastModifiedBy: clientId,
            devices: {
                [clientId]: {
                    deviceName: getDeviceName(),
                    deviceType,
                    lastSyncTime: now,
                    scriptVersion: SCRIPT_VERSION
                }
            },
            deviceLayouts,
            settings,
            settingTimestamps,
            aiConfig,
            peachConfig,
            autologin,
            markers,
            tombstones
        };
    }

    static _gatherAiConfig(settingTimestamps = {}) {
        let rawProviders = getValue(LLM_SYNC_KEYS.providers, []);
        if (typeof rawProviders === 'string') {
            try { rawProviders = JSON.parse(rawProviders); } catch (_) { rawProviders = []; }
        }
        const providers = Array.isArray(rawProviders) ? rawProviders : [];
        let vibeTags = getValue(LLM_SYNC_KEYS.vibeTags, []);
        if (typeof vibeTags === 'string') {
            try { vibeTags = JSON.parse(vibeTags); } catch (_) { vibeTags = []; }
        }
        return {
            enabled: getBool(LLM_SYNC_KEYS.enabled, false),
            baseUrl: String(getValue(LLM_SYNC_KEYS.baseUrl, '') || ''),
            apiKey: String(getValue(LLM_SYNC_KEYS.apiKey, '') || ''),
            model: String(getValue(LLM_SYNC_KEYS.model, '') || ''),
            providers,
            activeProviderId: String(getValue(LLM_SYNC_KEYS.activeProviderId, '') || ''),
            timeoutMs: Number(getValue(LLM_SYNC_KEYS.timeoutMs, 60000)) || 60000,
            featureCommentBrief: getBool(LLM_SYNC_KEYS.featureCommentBrief, true),
            featureAutoTag: getBool(LLM_SYNC_KEYS.featureAutoTag, true),
            autoTagOnMark: getBool(LLM_SYNC_KEYS.autoTagOnMark, false),
            featureHighlightFusion: getBool(LLM_SYNC_KEYS.featureHighlightFusion, true),
            vibeTags: Array.isArray(vibeTags) ? vibeTags : [],
            aiDebugEnabled: getBool(LLM_SYNC_KEYS.aiDebugEnabled, false),
            aiDebugDir: String(getValue(LLM_SYNC_KEYS.aiDebugDir, 'logs/ai-debug') || 'logs/ai-debug'),
            cacheEpoch: Number(getValue(LLM_SYNC_KEYS.cacheEpoch, 0)) || 0,
            updatedAt: Number(settingTimestamps?.aiConfig) || 0
        };
    }

    static _gatherPeachConfig(settingTimestamps = {}) {
        let origins = [];
        try {
            const rawOrigins = getValue(PEACH_SYNC_KEYS.origins, '[]');
            const parsed = typeof rawOrigins === 'string' ? JSON.parse(rawOrigins) : rawOrigins;
            if (Array.isArray(parsed)) origins = parsed.filter(Boolean);
        } catch (_) {}
        return {
            enabled: getBool(PEACH_SYNC_KEYS.enabled, false),
            base: String(getValue(PEACH_SYNC_KEYS.base, '') || ''),
            origins,
            token: String(getValue(PEACH_SYNC_KEYS.token, '') || ''),
            strmDir: String(getValue(PEACH_SYNC_KEYS.strmDir, '/Media/STRM/') || '/Media/STRM/'),
            remoteScraper: String(getValue(PEACH_SYNC_KEYS.remoteScraper, '') || ''),
            gatewayBase: String(getValue(PEACH_SYNC_KEYS.gatewayBase, '') || ''),
            gatewayToken: String(getValue(PEACH_SYNC_KEYS.gatewayToken, 'dev') || 'dev'),
            webdavMode: String(getValue(PEACH_SYNC_KEYS.webdavMode, 'sync_default') || 'sync_default'),
            webdavCustomDir: String(getValue(PEACH_SYNC_KEYS.webdavCustomDir, '') || ''),
            webdavStandaloneUrl: String(getValue(PEACH_SYNC_KEYS.webdavStandaloneUrl, '') || ''),
            webdavStandaloneLanUrl: String(getValue(PEACH_SYNC_KEYS.webdavStandaloneLanUrl, '') || ''),
            webdavStandaloneUser: String(getValue(PEACH_SYNC_KEYS.webdavStandaloneUser, '') || ''),
            webdavStandalonePass: String(getValue(PEACH_SYNC_KEYS.webdavStandalonePass, '') || ''),
            webdavStandaloneDir: String(getValue(PEACH_SYNC_KEYS.webdavStandaloneDir, '/Media/STRM/') || '/Media/STRM/'),
            dismissedLibAdvice: getBool(PEACH_SYNC_KEYS.dismissedLibAdvice, false),
            updatedAt: Number(settingTimestamps?.peachConfig) || 0
        };
    }

    static _readAutologinSite(siteKey) {
        const emailKey = `${siteKey}_autologin_userEmail`;
        const passwordKey = `${siteKey}_autologin_userPassword`;
        const autoLoginKey = `${siteKey}_autologin_autoLogin`;
        let email = '';
        let passwordObfuscated = '';
        let autoLogin = true;
        if (typeof GM_getValue === 'function') {
            try {
                email = GM_getValue(emailKey, '');
                passwordObfuscated = GM_getValue(passwordKey, '');
                autoLogin = GM_getValue(autoLoginKey, true);
            } catch (_) {}
        }
        if (!email) {
            email = getLocalStorage(emailKey, '');
            passwordObfuscated = getLocalStorage(passwordKey, '');
            autoLogin = getLocalStorage(autoLoginKey, true);
        }
        return {
            email: String(email || ''),
            passwordObfuscated: String(passwordObfuscated || ''),
            autoLogin: Boolean(autoLogin)
        };
    }

    static _gatherAutologin(settingTimestamps = {}) {
        const sites = new Set(KNOWN_AUTOLOGIN_SITES);
        try {
            if (typeof GM_listValues === 'function') {
                for (const k of GM_listValues()) {
                    const m = typeof k === 'string' && k.match(/^([A-Z0-9_]+)_autologin_userEmail$/);
                    if (m) sites.add(m[1]);
                }
            }
            if (typeof localStorage !== 'undefined') {
                for (let i = 0; i < localStorage.length; i++) {
                    const k = localStorage.key(i);
                    const m = typeof k === 'string' && k.match(/^([A-Z0-9_]+)_autologin_userEmail$/);
                    if (m) sites.add(m[1]);
                }
            }
        } catch (_) {}

        const out = {};
        for (const siteKey of sites) {
            const entry = this._readAutologinSite(siteKey);
            const updatedAt = Number(settingTimestamps?.[`autologin_${siteKey}`]) || 0;
            if (entry.email || entry.passwordObfuscated || updatedAt > 0) {
                out[siteKey] = { ...entry, updatedAt };
            }
        }
        return out;
    }

    /**
     * 架构版本迁移管道 (保证旧版本 Schema v1 格式自动平滑向前升级为 Schema v2)
     */
    static migrateBackupSchema(data) {
        if (!data || typeof data !== 'object') return null;

        const migrated = Object.assign({}, data);

        if (!migrated.schemaVersion || migrated.schemaVersion < CURRENT_SCHEMA_VERSION) {
            migrated.schemaVersion = CURRENT_SCHEMA_VERSION;
            if (!migrated.devices) migrated.devices = {};
            if (!migrated.settings) migrated.settings = {};
            if (!migrated.settingTimestamps) migrated.settingTimestamps = {};
            if (!migrated.markers) migrated.markers = {};
            if (!migrated.deviceLayouts) migrated.deviceLayouts = {};
            if (!migrated.tombstones) {
                migrated.tombstones = { markers: {}, customSeekSteps: {}, videos: {} };
            }
            if (!migrated.lastModified) migrated.lastModified = Date.now();

            // 为旧版本 markers 补全唯一稳定 ID 和修改时间戳
            for (const [k, list] of Object.entries(migrated.markers)) {
                if (Array.isArray(list)) {
                    migrated.markers[k] = list.map(item => {
                        const m = { ...item };
                        if (!m.id) {
                            const start = Math.round((m.startTime || m.tabTime || 0) * 10);
                            const end = Math.round((m.endTime || m.tabEnd || 0) * 10);
                            m.id = `legacy_${start}_${end}`;
                        }
                        if (!m.updatedAt) m.updatedAt = migrated.lastModified || 0;
                        if (!m.createdAt) m.createdAt = m.updatedAt;
                        return m;
                    });
                }
            }
        }

        return migrated;
    }

    /**
     * 智能 3-Way / LWW 合并算法 (Smart Merge Engine)
     * @param {Object} localData - 本地数据包
     * @param {Object} remoteData - 远端数据包
     * @param {string} clientId - 当前终端 Client ID
     * @returns {Object} 合并后的最终数据包
     */
    static mergeData(localData, remoteData, clientId) {
        if (!remoteData) return localData;
        if (!localData) return remoteData;

        const remoteMigrated = this.migrateBackupSchema(remoteData);
        const now = Date.now();

        // 1. 合并墓碑集合 (Tombstones Union with Max timestamp)
        const localTombstones = localData.tombstones || { markers: {}, customSeekSteps: {}, videos: {} };
        const remoteTombstones = remoteMigrated.tombstones || { markers: {}, customSeekSteps: {}, videos: {} };

        const mergedMarkerTombstones = {};
        for (const [id, meta] of Object.entries(remoteTombstones.markers || {})) {
            mergedMarkerTombstones[id] = typeof meta === 'object' ? meta : { deletedAt: meta };
        }
        for (const [id, meta] of Object.entries(localTombstones.markers || {})) {
            const lMeta = typeof meta === 'object' ? meta : { deletedAt: meta };
            const existing = mergedMarkerTombstones[id];
            if (!existing || lMeta.deletedAt > existing.deletedAt) {
                mergedMarkerTombstones[id] = lMeta;
            }
        }

        const mergedStepTombstones = Object.assign({}, remoteTombstones.customSeekSteps || {}, localTombstones.customSeekSteps || {});
        const mergedVideoTombstones = Object.assign({}, remoteTombstones.videos || {}, localTombstones.videos || {});

        const mergedTombstones = {
            markers: mergedMarkerTombstones,
            customSeekSteps: mergedStepTombstones,
            videos: mergedVideoTombstones
        };

        // 2. 合并设备列表 (devices)
        const mergedDevices = Object.assign({}, remoteMigrated.devices || {}, localData.devices || {});
        mergedDevices[clientId] = {
            deviceName: getDeviceName(),
            deviceType: getDeviceType(),
            lastSyncTime: now,
            scriptVersion: SCRIPT_VERSION
        };

        // 3. 字段级 LWW 合并 Settings 配置
        const localSettings = localData.settings || {};
        const remoteSettings = remoteMigrated.settings || {};
        const localTimestamps = localData.settingTimestamps || {};
        const remoteTimestamps = remoteMigrated.settingTimestamps || {};
        const mergedSettingTimestamps = {};

        const mergedSettings = {};
        const allSettingKeys = Array.from(new Set([
            ...Object.keys(localSettings),
            ...Object.keys(remoteSettings)
        ]));

        for (const key of allSettingKeys) {
            if (key === 'customUserSeekSteps' || key === 'enabledSeekSteps' || key === 'enabledCommentSources') {
                continue;
            }

            // 已取消隐藏开关的核心控制行与评论区永久自愈为 true，防止旧版备份覆盖导致进度条等控件消失
            if (
                key === 'showProgressBar' ||
                key === 'showSeekControlRow' ||
                key === 'showLoopControlRow' ||
                key === 'showPlaybackControlRow' ||
                key === 'showCommentsSection' ||
                key === 'betaDeepLinking'
            ) {
                mergedSettings[key] = true;
                mergedSettingTimestamps[key] = Math.max(localTimestamps[key] || 0, remoteTimestamps[key] || 0, now);
                continue;
            }

            // 自建端点与凭据防抹杀保护：若本地已有配置而远端为空，优先保留本地已有凭据
            if ((key === 'betaDbEndpoint' || key === 'betaDbApiKey') && localSettings[key] && !remoteSettings[key]) {
                mergedSettings[key] = localSettings[key];
                mergedSettingTimestamps[key] = localTimestamps[key] || now;
                continue;
            }

            // 实验功能开启保护：若本地明确开启了 betaMode，而远端未开启，坚决保护本地开启意图
            if (key === 'betaMode' && localSettings.betaMode === true && !remoteSettings.betaMode) {
                mergedSettings.betaMode = true;
                mergedSettingTimestamps.betaMode = localTimestamps.betaMode || now;
                continue;
            }

            const hasLocalTs = typeof localTimestamps[key] === 'number' && localTimestamps[key] > 0;
            const hasRemoteTs = typeof remoteTimestamps[key] === 'number' && remoteTimestamps[key] > 0;

            let lTime = hasLocalTs ? localTimestamps[key] : (localData.lastModified || 0);
            let rTime = hasRemoteTs ? remoteTimestamps[key] : (remoteMigrated.lastModified || 0);

            // 若仅一端记录了用户显式操作时间戳，另一端仅为冷启动默认值，优先尊重显式操作意图
            if (!hasLocalTs && hasRemoteTs) {
                lTime = 0;
            } else if (hasLocalTs && !hasRemoteTs) {
                rTime = 0;
            }

            if (lTime >= rTime) {
                mergedSettings[key] = localSettings[key] !== undefined ? localSettings[key] : remoteSettings[key];
                mergedSettingTimestamps[key] = lTime;
            } else {
                mergedSettings[key] = remoteSettings[key] !== undefined ? remoteSettings[key] : localSettings[key];
                mergedSettingTimestamps[key] = rTime;
            }
        }

        // 合并 customUserSeekSteps (过滤墓碑中的已删除步进与非法空对象)
        const rawSteps = Array.from(new Set([
            ...sanitizeSeekStepList(localSettings.customUserSeekSteps, true),
            ...sanitizeSeekStepList(remoteSettings.customUserSeekSteps, true)
        ]));
        const mergedCustomSteps = rawSteps.filter(step => {
            const deletedAt = mergedStepTombstones[step];
            return !deletedAt;
        }).slice(0, 30);
        mergedSettings.customUserSeekSteps = mergedCustomSteps;

        // 合并 enabledSeekSteps (过滤非法空对象)
        mergedSettings.enabledSeekSteps = Array.from(new Set([
            ...sanitizeSeekStepList(localSettings.enabledSeekSteps, false),
            ...sanitizeSeekStepList(remoteSettings.enabledSeekSteps, false)
        ])).filter(step => {
            const deletedAt = mergedStepTombstones[step];
            return !deletedAt;
        }).slice(0, 30);
        if (mergedSettings.enabledSeekSteps.length === 0) {
            mergedSettings.enabledSeekSteps = ['5s', '10s', '30s', '1m', '5m', '10m'];
        }

        // 合并 enabledCommentSources
        mergedSettings.enabledCommentSources = Object.assign(
            { jable: true, javdb: true, javlibrary: false },
            remoteSettings.enabledCommentSources || {},
            localSettings.enabledCommentSources || {}
        );

        // 4. 核心：CRDT / Tombstone 视频打点合并 (Markers: tabs_*)，自动归一变体与历史错位别名键
        const localMarkers = localData.markers || {};
        const remoteMarkers = remoteMigrated.markers || {};
        const aliasMap = getValue(AV_CODE_ALIASES_KEY, {});
        const bucketMap = new Map();
        const pushBucket = (rawKey, list) => {
            if (!Array.isArray(list)) return;
            const canonKey = resolveCanonicalMarkerKey(rawKey, aliasMap);
            if (!bucketMap.has(canonKey)) bucketMap.set(canonKey, []);
            bucketMap.get(canonKey).push(...list);
        };
        for (const [k, list] of Object.entries(remoteMarkers)) pushBucket(k, list);
        for (const [k, list] of Object.entries(localMarkers)) pushBucket(k, list);

        const mergedMarkers = {};

        for (const [vKey, combinedList] of bucketMap.entries()) {
            const markerMap = new Map();

            // 辅助处理打点候选
            const processCandidate = (m) => {
                if (!m) return;
                const mId = m.id || `tab_${Math.round((m.startTime || m.tabTime || 0) * 10)}_${Math.round((m.endTime || m.tabEnd || 0) * 10)}`;
                const mUpdated = m.updatedAt || m.createdAt || 0;

                // 核心墓碑校验：若存在墓碑且删除时间 >= 该打点的更新时间，说明已被某一端删除，严禁回流复活！
                const tomb = mergedMarkerTombstones[mId];
                if (tomb && tomb.deletedAt >= mUpdated) {
                    return; // 墓碑拦截，丢弃已删除的打点
                }

                if (!markerMap.has(mId)) {
                    markerMap.set(mId, { ...m, id: mId, updatedAt: mUpdated });
                } else {
                    const existing = markerMap.get(mId);
                    const eUpdated = existing.updatedAt || existing.createdAt || 0;
                    if (mUpdated > eUpdated) {
                        markerMap.set(mId, { ...existing, ...m, id: mId, updatedAt: mUpdated });
                    } else if (mUpdated === eUpdated && !existing.comment && m.comment) {
                        markerMap.set(mId, { ...existing, comment: m.comment });
                    }
                }
            };

            for (const m of combinedList) processCandidate(m);

            const mergedList = Array.from(markerMap.values()).sort((a, b) => (a.startTime || 0) - (b.startTime || 0));
            if (mergedList.length > 0) {
                mergedMarkers[vKey] = mergedList;
            } else {
                mergedMarkers[vKey] = [];
            }
        }
        // 确保被别名映射替换掉的旧键在本地应用时被彻底删除
        for (const rawKey of Object.keys(localMarkers)) {
            const canonKey = resolveCanonicalMarkerKey(rawKey, aliasMap);
            if (canonKey !== rawKey) mergedMarkers[rawKey] = [];
        }
        for (const rawKey of Object.keys(remoteMarkers)) {
            const canonKey = resolveCanonicalMarkerKey(rawKey, aliasMap);
            if (canonKey !== rawKey) mergedMarkers[rawKey] = [];
        }

        // 5. 合并设备形态特异布局 (Desktop / Mobile / Tablet 按时间戳 LWW 合并，兼容旧字段补齐)
        const mergedDeviceLayouts = this._mergeDeviceLayouts(
            localData.deviceLayouts || {},
            remoteMigrated.deviceLayouts || {},
            localData.lastModified,
            remoteMigrated.lastModified
        );

        // 6. 合并 AI 服务配置与缓存纪元 (Tier 1 + Tier 2)
        const mergedAiConfig = this._mergeAiConfig(
            localData.aiConfig,
            remoteMigrated.aiConfig,
            localTimestamps,
            remoteTimestamps,
            localData.lastModified,
            remoteMigrated.lastModified,
            mergedSettingTimestamps
        );

        // 7. 合并 Peach 与流网关配置 (Tier 1 + Tier 2)
        const mergedPeachConfig = this._mergePeachConfig(
            localData.peachConfig,
            remoteMigrated.peachConfig,
            localTimestamps,
            remoteTimestamps,
            localData.lastModified,
            remoteMigrated.lastModified,
            mergedSettingTimestamps
        );

        // 8. 合并站点自动登录凭据 (Tier 2)
        const mergedAutologin = this._mergeAutologin(
            localData.autologin,
            remoteMigrated.autologin,
            localTimestamps,
            remoteTimestamps,
            localData.lastModified,
            remoteMigrated.lastModified,
            mergedSettingTimestamps
        );

        return {
            schemaVersion: CURRENT_SCHEMA_VERSION,
            scriptVersion: SCRIPT_VERSION,
            lastModified: now,
            lastModifiedBy: clientId,
            devices: mergedDevices,
            deviceLayouts: mergedDeviceLayouts,
            settings: mergedSettings,
            settingTimestamps: mergedSettingTimestamps,
            aiConfig: mergedAiConfig,
            peachConfig: mergedPeachConfig,
            autologin: mergedAutologin,
            markers: mergedMarkers,
            tombstones: mergedTombstones
        };
    }

    static _mergeDeviceLayouts(localLayouts = {}, remoteLayouts = {}, localLastMod = 0, remoteLastMod = 0) {
        const merged = {};
        const types = new Set([...Object.keys(remoteLayouts || {}), ...Object.keys(localLayouts || {})]);
        for (const dtype of types) {
            const l = localLayouts?.[dtype] || null;
            const r = remoteLayouts?.[dtype] || null;
            if (!l) {
                merged[dtype] = r;
                continue;
            }
            if (!r) {
                merged[dtype] = l;
                continue;
            }
            const lTs = Number(l.updatedAt) || 0;
            const rTs = Number(r.updatedAt) || 0;
            const winnerSide = resolveLwwChoice(lTs, rTs, localLastMod, remoteLastMod);
            const primary = winnerSide === 'local' ? l : r;
            const secondary = winnerSide === 'local' ? r : l;
            merged[dtype] = Object.assign({}, secondary, primary, {
                updatedAt: Math.max(lTs, rTs)
            });
        }
        return merged;
    }

    static _mergeAiConfig(localAi, remoteAi, localTimestamps, remoteTimestamps, localLastMod, remoteLastMod, mergedTimestamps) {
        const mergedEpoch = Math.max(Number(localAi?.cacheEpoch) || 0, Number(remoteAi?.cacheEpoch) || 0);
        if (localTimestamps?.aiCacheEpoch || remoteTimestamps?.aiCacheEpoch) {
            mergedTimestamps.aiCacheEpoch = Math.max(Number(localTimestamps?.aiCacheEpoch) || 0, Number(remoteTimestamps?.aiCacheEpoch) || 0);
        }
        if (!localAi && !remoteAi) return undefined;

        const lTs = Number(localAi?.updatedAt) || Number(localTimestamps?.aiConfig) || 0;
        const rTs = Number(remoteAi?.updatedAt) || Number(remoteTimestamps?.aiConfig) || 0;
        const localHas = hasAiConfig(localAi);
        const remoteHas = hasAiConfig(remoteAi);

        let chosenSide;
        if (localHas && !remoteHas && !(rTs > lTs && rTs > 0)) {
            chosenSide = 'local';
        } else if (remoteHas && !localHas && !(lTs > rTs && lTs > 0)) {
            chosenSide = 'remote';
        } else {
            chosenSide = resolveLwwChoice(lTs, rTs, localLastMod, remoteLastMod);
        }

        const primary = chosenSide === 'local' ? (localAi || remoteAi) : (remoteAi || localAi);
        const secondary = chosenSide === 'local' ? remoteAi : localAi;
        const chosenTs = chosenSide === 'local' ? lTs : rTs;
        if (chosenTs > 0) mergedTimestamps.aiConfig = chosenTs;

        // 若胜出方来自旧版未带 apiKeys 的数据而另一侧有同提供商 Key 且胜出方未显式更新过，补全非空 Key
        let mergedProviders = Array.isArray(primary.providers) ? primary.providers.map(p => ({ ...p })) : [];
        if (Array.isArray(secondary?.providers) && chosenTs === 0) {
            const byId = new Map(mergedProviders.map(p => [p.id, p]));
            for (const sp of secondary.providers) {
                if (!sp?.id) continue;
                const existing = byId.get(sp.id);
                if (!existing) {
                    mergedProviders.push({ ...sp });
                } else if ((!existing.apiKeys || existing.apiKeys.length === 0) && Array.isArray(sp.apiKeys) && sp.apiKeys.length > 0) {
                    existing.apiKeys = [...sp.apiKeys];
                    existing.apiKey = sp.apiKeys[0] || existing.apiKey || '';
                }
            }
        }

        return {
            ...primary,
            providers: mergedProviders,
            cacheEpoch: mergedEpoch,
            updatedAt: chosenTs
        };
    }

    static _mergePeachConfig(localPeach, remotePeach, localTimestamps, remoteTimestamps, localLastMod, remoteLastMod, mergedTimestamps) {
        if (!localPeach && !remotePeach) return undefined;
        const lTs = Number(localPeach?.updatedAt) || Number(localTimestamps?.peachConfig) || 0;
        const rTs = Number(remotePeach?.updatedAt) || Number(remoteTimestamps?.peachConfig) || 0;
        const localHas = hasPeachConfig(localPeach);
        const remoteHas = hasPeachConfig(remotePeach);

        let chosenSide;
        if (localHas && !remoteHas && !(rTs > lTs && rTs > 0)) {
            chosenSide = 'local';
        } else if (remoteHas && !localHas && !(lTs > rTs && lTs > 0)) {
            chosenSide = 'remote';
        } else {
            chosenSide = resolveLwwChoice(lTs, rTs, localLastMod, remoteLastMod);
        }

        const primary = chosenSide === 'local' ? (localPeach || remotePeach) : (remotePeach || localPeach);
        const secondary = chosenSide === 'local' ? remotePeach : localPeach;
        const chosenTs = chosenSide === 'local' ? lTs : rTs;
        if (chosenTs > 0) mergedTimestamps.peachConfig = chosenTs;

        const out = {
            ...primary,
            dismissedLibAdvice: Boolean(localPeach?.dismissedLibAdvice || remotePeach?.dismissedLibAdvice),
            updatedAt: chosenTs
        };

        // 同地址防空白 token 覆盖（仅在无显式更新时间戳时保护）
        if (secondary && chosenTs === 0) {
            if (!out.token && secondary.token && out.base && out.base === secondary.base) {
                out.token = secondary.token;
            }
            if (!out.webdavStandalonePass && secondary.webdavStandalonePass && out.webdavStandaloneUrl && out.webdavStandaloneUrl === secondary.webdavStandaloneUrl) {
                out.webdavStandalonePass = secondary.webdavStandalonePass;
            }
        }
        return out;
    }

    static _mergeAutologin(localAuto = {}, remoteAuto = {}, localTimestamps = {}, remoteTimestamps = {}, localLastMod = 0, remoteLastMod = 0, mergedTimestamps = {}) {
        const sites = new Set([...Object.keys(remoteAuto || {}), ...Object.keys(localAuto || {})]);
        const merged = {};
        for (const siteKey of sites) {
            const l = localAuto?.[siteKey] || null;
            const r = remoteAuto?.[siteKey] || null;
            if (!l && !r) continue;
            const tsKey = `autologin_${siteKey}`;
            const lTs = Number(l?.updatedAt) || Number(localTimestamps?.[tsKey]) || 0;
            const rTs = Number(r?.updatedAt) || Number(remoteTimestamps?.[tsKey]) || 0;
            const lHas = Boolean(l?.email);
            const rHas = Boolean(r?.email);

            let chosenSide;
            if (lHas && !rHas && !(rTs > lTs && rTs > 0)) {
                chosenSide = 'local';
            } else if (rHas && !lHas && !(lTs > rTs && lTs > 0)) {
                chosenSide = 'remote';
            } else {
                chosenSide = resolveLwwChoice(lTs, rTs, localLastMod, remoteLastMod);
            }

            const winner = chosenSide === 'local' ? (l || r) : (r || l);
            const chosenTs = chosenSide === 'local' ? lTs : rTs;
            if (chosenTs > 0) mergedTimestamps[tsKey] = chosenTs;
            merged[siteKey] = { ...winner, updatedAt: chosenTs };
        }
        return merged;
    }

    /**
     * 将同步/合并后的数据包落盘到本地持久化存储并同步 PlayerState 实例
     */
    static applyDataToLocal(data, playerState = null) {
        if (!data) return;

        const { settings, settingTimestamps, markers, deviceLayouts, tombstones, aiConfig, peachConfig, autologin } = data;
        const currentDeviceType = getDeviceType();
        const activeDeviceLayout = deviceLayouts?.[currentDeviceType];

        // 1. 持久化共通核心设置项 (具备自建库凭据与实验功能防抹杀强保护)
        if (settings && typeof settings === 'object') {
            for (const [k, v] of Object.entries(settings)) {
                // 自建端点与凭据防抹杀保护：若云端传回空值，而本地已有有效配置，坚决不被空值抹除
                if ((k === 'betaDbEndpoint' || k === 'betaDbApiKey') && !v) {
                    const localVal = getValue(k, '');
                    if (localVal) continue;
                }
                // 实验功能开启保护：若本地已开启，云端关闭值绝不可将本地静默关停
                if (k === 'betaMode' && v === false) {
                    const localBeta = getBool('betaMode', false);
                    if (localBeta) continue;
                }
                if (
                    k === 'showProgressBar' ||
                    k === 'showSeekControlRow' ||
                    k === 'showLoopControlRow' ||
                    k === 'showPlaybackControlRow' ||
                    k === 'showCommentsSection' ||
                    k === 'betaDeepLinking'
                ) {
                    setValue(k, true);
                    continue;
                }
                if (k === 'dataMode') {
                    setValue(k, v === 'shared' ? 'shared' : 'local');
                    continue;
                }
                if ((k === 'singleHandPosition' || k === 'sidebarPosition' || k === 'sidebarHidden') && activeDeviceLayout && activeDeviceLayout[k] !== undefined) {
                    continue;
                }
                setValue(k, v);
            }
        }

        // 2. 持久化设置项独立修改时间戳与墓碑
        if (settingTimestamps && typeof settingTimestamps === 'object') {
            setValue(SETTING_TIMESTAMPS_KEY, settingTimestamps);
        }
        if (tombstones && typeof tombstones === 'object') {
            this.saveLocalTombstones(tombstones);
        }

        // 3. 恢复当前终端专属形态的特异布局配置 (桌面侧栏/手机单手状态互不冲突)
        if (activeDeviceLayout) {
            if (activeDeviceLayout.sidebarPosition !== undefined) setValue('sidebarPosition', activeDeviceLayout.sidebarPosition);
            if (activeDeviceLayout.sidebarHidden !== undefined) setValue('sidebarHidden', Boolean(activeDeviceLayout.sidebarHidden));
            if (activeDeviceLayout.singleHandPosition !== undefined) setValue('singleHandPosition', activeDeviceLayout.singleHandPosition || 'right');
            if (activeDeviceLayout.singleHandCollapsed !== undefined) setValue('singleHandCollapsed', Boolean(activeDeviceLayout.singleHandCollapsed));
        }

        // 3.1 持久化 AI 服务配置与缓存纪元
        if (aiConfig && typeof aiConfig === 'object') {
            this._applyAiConfig(aiConfig);
        }

        // 3.2 持久化 Peach 与流网关配置
        if (peachConfig && typeof peachConfig === 'object') {
            this._applyPeachConfig(peachConfig);
        }

        // 3.3 持久化站点自动登录凭据
        if (autologin && typeof autologin === 'object') {
            this._applyAutologin(autologin);
        }

        // 4. 持久化打点数据 (tabs_*)：对于已清空或已被删除的视频打点，执行 deleteValue
        if (markers && typeof markers === 'object') {
            for (const [k, v] of Object.entries(markers)) {
                if (k.startsWith('tabs_')) {
                    if (Array.isArray(v) && v.length > 0) {
                        setValue(k, v);
                    } else {
                        deleteValue(k);
                    }
                }
            }
        }

        // 5. 刷新内存中 PlayerState
        if (playerState) {
            playerState.loadSettings();
        }

        // 6. 派发全局同步完成事件，通知当前运行中的播放器组件 (如 LoopManager、SettingsManager) 实时刷新
        try {
            window.dispatchEvent(new CustomEvent('mp_sync_applied', { detail: { data } }));
        } catch (_) {}
    }

    static _applyAiConfig(aiConfig) {
        const localEpoch = Number(getValue(LLM_SYNC_KEYS.cacheEpoch, 0)) || 0;
        const incomingEpoch = Number(aiConfig.cacheEpoch) || 0;
        const nextEpoch = Math.max(localEpoch, incomingEpoch);
        if (nextEpoch > 0) {
            setValue(LLM_SYNC_KEYS.cacheEpoch, nextEpoch);
        }

        const localAi = this._gatherAiConfig();
        const incomingHas = hasAiConfig(aiConfig);
        const incomingTs = Number(aiConfig.updatedAt) || 0;
        if (!incomingHas && incomingTs === 0 && hasAiConfig(localAi)) {
            return;
        }

        const providers = Array.isArray(aiConfig.providers) ? aiConfig.providers : [];
        const activeId = String(aiConfig.activeProviderId || providers[0]?.id || '').trim();
        const active = providers.find(p => p && p.id === activeId) || providers[0] || null;
        const derivedBase = active ? (active.baseUrl || '') : String(aiConfig.baseUrl || '');
        const derivedModel = active ? (active.model || '') : String(aiConfig.model || '');
        const derivedKey = active
            ? ((Array.isArray(active.apiKeys) && active.apiKeys[0]) || active.apiKey || '')
            : String(aiConfig.apiKey || '');

        setValue(LLM_SYNC_KEYS.enabled, Boolean(aiConfig.enabled));
        setValue(LLM_SYNC_KEYS.providers, providers);
        setValue(LLM_SYNC_KEYS.activeProviderId, activeId);
        setValue(LLM_SYNC_KEYS.baseUrl, derivedBase);
        setValue(LLM_SYNC_KEYS.model, derivedModel);
        setValue(LLM_SYNC_KEYS.apiKey, derivedKey);
        if (aiConfig.timeoutMs !== undefined) setValue(LLM_SYNC_KEYS.timeoutMs, Number(aiConfig.timeoutMs) || 60000);
        if (aiConfig.featureCommentBrief !== undefined) setValue(LLM_SYNC_KEYS.featureCommentBrief, Boolean(aiConfig.featureCommentBrief));
        if (aiConfig.featureAutoTag !== undefined) setValue(LLM_SYNC_KEYS.featureAutoTag, Boolean(aiConfig.featureAutoTag));
        if (aiConfig.autoTagOnMark !== undefined) setValue(LLM_SYNC_KEYS.autoTagOnMark, Boolean(aiConfig.autoTagOnMark));
        if (aiConfig.featureHighlightFusion !== undefined) setValue(LLM_SYNC_KEYS.featureHighlightFusion, Boolean(aiConfig.featureHighlightFusion));
        if (Array.isArray(aiConfig.vibeTags)) setValue(LLM_SYNC_KEYS.vibeTags, aiConfig.vibeTags);
        if (aiConfig.aiDebugEnabled !== undefined) setValue(LLM_SYNC_KEYS.aiDebugEnabled, Boolean(aiConfig.aiDebugEnabled));
        if (aiConfig.aiDebugDir !== undefined) setValue(LLM_SYNC_KEYS.aiDebugDir, String(aiConfig.aiDebugDir || 'logs/ai-debug'));
    }

    static _applyPeachConfig(peachConfig) {
        const localPeach = this._gatherPeachConfig();
        const incomingHas = hasPeachConfig(peachConfig);
        const incomingTs = Number(peachConfig.updatedAt) || 0;
        if (!incomingHas && incomingTs === 0 && hasPeachConfig(localPeach)) {
            return;
        }

        const standaloneEndpointChanged =
            localPeach.webdavStandaloneUrl !== String(peachConfig.webdavStandaloneUrl || '') ||
            localPeach.webdavStandaloneLanUrl !== String(peachConfig.webdavStandaloneLanUrl || '') ||
            localPeach.webdavStandaloneUser !== String(peachConfig.webdavStandaloneUser || '');

        const origins = Array.isArray(peachConfig.origins) ? peachConfig.origins.filter(Boolean) : [];
        setValue(PEACH_SYNC_KEYS.enabled, Boolean(peachConfig.enabled));
        setValue(PEACH_SYNC_KEYS.base, String(peachConfig.base || ''));
        setValue(PEACH_SYNC_KEYS.origins, JSON.stringify(origins));
        setValue(PEACH_SYNC_KEYS.token, String(peachConfig.token || ''));
        if (peachConfig.strmDir !== undefined) setValue(PEACH_SYNC_KEYS.strmDir, String(peachConfig.strmDir || '/Media/STRM/'));
        if (peachConfig.remoteScraper !== undefined) setValue(PEACH_SYNC_KEYS.remoteScraper, String(peachConfig.remoteScraper || ''));
        if (peachConfig.gatewayBase !== undefined) setValue(PEACH_SYNC_KEYS.gatewayBase, String(peachConfig.gatewayBase || ''));
        if (peachConfig.gatewayToken !== undefined) setValue(PEACH_SYNC_KEYS.gatewayToken, String(peachConfig.gatewayToken || 'dev'));
        if (peachConfig.webdavMode !== undefined) setValue(PEACH_SYNC_KEYS.webdavMode, String(peachConfig.webdavMode || 'sync_default'));
        if (peachConfig.webdavCustomDir !== undefined) setValue(PEACH_SYNC_KEYS.webdavCustomDir, String(peachConfig.webdavCustomDir || ''));
        if (peachConfig.webdavStandaloneUrl !== undefined) setValue(PEACH_SYNC_KEYS.webdavStandaloneUrl, String(peachConfig.webdavStandaloneUrl || ''));
        if (peachConfig.webdavStandaloneLanUrl !== undefined) setValue(PEACH_SYNC_KEYS.webdavStandaloneLanUrl, String(peachConfig.webdavStandaloneLanUrl || ''));
        if (peachConfig.webdavStandaloneUser !== undefined) setValue(PEACH_SYNC_KEYS.webdavStandaloneUser, String(peachConfig.webdavStandaloneUser || ''));
        if (peachConfig.webdavStandalonePass !== undefined) setValue(PEACH_SYNC_KEYS.webdavStandalonePass, String(peachConfig.webdavStandalonePass || ''));
        if (peachConfig.webdavStandaloneDir !== undefined) setValue(PEACH_SYNC_KEYS.webdavStandaloneDir, String(peachConfig.webdavStandaloneDir || '/Media/STRM/'));
        if (peachConfig.dismissedLibAdvice !== undefined) {
            setValue(PEACH_SYNC_KEYS.dismissedLibAdvice, Boolean(localPeach.dismissedLibAdvice || peachConfig.dismissedLibAdvice));
        }
        if (standaloneEndpointChanged) {
            WebDavClient.clearEndpointLease();
        }
    }

    static _applyAutologin(autologin) {
        for (const [siteKey, entry] of Object.entries(autologin)) {
            if (!siteKey || !entry || typeof entry !== 'object') continue;
            const emailKey = `${siteKey}_autologin_userEmail`;
            const passwordKey = `${siteKey}_autologin_userPassword`;
            const autoLoginKey = `${siteKey}_autologin_autoLogin`;

            if (entry.email) {
                const email = String(entry.email);
                const pass = String(entry.passwordObfuscated || '');
                const auto = Boolean(entry.autoLogin);
                if (typeof GM_setValue === 'function') {
                    try {
                        GM_setValue(emailKey, email);
                        GM_setValue(passwordKey, pass);
                        GM_setValue(autoLoginKey, auto);
                    } catch (_) {}
                }
                setLocalStorage(emailKey, email);
                setLocalStorage(passwordKey, pass);
                setLocalStorage(autoLoginKey, auto);
            } else if (Number(entry.updatedAt) > 0 && !entry.email) {
                if (typeof GM_deleteValue === 'function') {
                    try {
                        GM_deleteValue(emailKey);
                        GM_deleteValue(passwordKey);
                        GM_deleteValue(autoLoginKey);
                    } catch (_) {}
                }
                try {
                    if (typeof localStorage !== 'undefined') {
                        localStorage.removeItem(emailKey);
                        localStorage.removeItem(passwordKey);
                        localStorage.removeItem(autoLoginKey);
                    }
                } catch (_) {}
            }
        }
    }

    /**
     * 执行同步总入口
     * @param {Object} options - { mode: 'merge' | 'upload' | 'download', config: Object, playerState: PlayerState }
     * @returns {Promise<{ success: boolean, message: string, data: Object }>}
     */
    static async executeSync(options) {
        const {
            mode = 'merge',
            config = this.getWebDavConfig(),
            playerState = null
        } = options;

        if (!WebDavClient.hasValidEndpoint(config)) {
            throw new Error(__('webdavNeedServerUrl'));
        }

        const clientId = getOrCreateClientId();
        const localData = this.gatherLocalData(playerState);

        if (mode === 'upload') {
            // ================= 向上覆盖 (本地 -> 远端) =================
            await WebDavClient.uploadBackup(config, localData);
            this.setLastSyncTime(localData.lastModified);
            return {
                success: true,
                message: __('syncUploadedOk'),
                data: localData
            };
        }

        if (mode === 'download') {
            // ================= 向下覆盖 (远端 -> 本地) =================
            const remoteData = await WebDavClient.downloadBackup(config);
            if (!remoteData) {
                throw new Error(__('syncCloudBackupMissing'));
            }
            const migratedRemote = this.migrateBackupSchema(remoteData);
            this.applyDataToLocal(migratedRemote, playerState);
            this.setLastSyncTime(Date.now());
            return {
                success: true,
                message: __('syncPulledOk'),
                data: migratedRemote
            };
        }

        // ================= 智能合并同步 (Smart Merge) =================
        let remoteData = null;
        try {
            remoteData = await WebDavClient.downloadBackup(config);
        } catch (downloadErr) {
            console.warn('[SyncManager] 云端备份下载或解析失败:', downloadErr.message || downloadErr);
            // 自愈机制：若云端数据损坏或截断且无法智能修复，使用本地健康数据重新上传覆盖，重置云端基线
            if (String(downloadErr.message || '').includes('损坏') || String(downloadErr.message || '').includes('截断') || String(downloadErr.message || '').includes('JSON')) {
                console.log('[SyncManager] 启动云端破损自愈：使用本地健康数据重新上传覆盖云端基线...');
                try {
                    await WebDavClient.uploadBackup(config, localData);
                    this.setLastSyncTime(localData.lastModified);
                    return {
                        success: true,
                        message: __('syncRepairedOk'),
                        data: localData
                    };
                } catch (repairErr) {
                    console.error('[SyncManager] 自愈修复云端失败:', repairErr);
                }
            }
            throw downloadErr;
        }
        const mergedData = this.mergeData(localData, remoteData, clientId);

        // 写回 WebDAV
        await WebDavClient.uploadBackup(config, mergedData);

        // 写回本地
        this.applyDataToLocal(mergedData, playerState);
        this.setLastSyncTime(mergedData.lastModified);

        return {
            success: true,
            message: __('syncMergedOk'),
            data: mergedData
        };
    }

    /**
     * 自动智能合并同步触发器
     * @param {PlayerState} [playerState=null] - 播放器状态机实例
     * @param {'startup' | 'change' | 'resume'} [reason='startup'] - 触发时机
     */
    static triggerAutoSync(playerState = null, reason = 'startup') {
        if (typeof window === 'undefined' || typeof document === 'undefined' || typeof window.addEventListener !== 'function') {
            return;
        }
        const config = this.getWebDavConfig();
        if (!WebDavClient.hasValidEndpoint(config) || config.autoSync === false) {
            return;
        }

        // 启动后台 25 秒心跳轮询 (确保两端同时播放或挂起时能实时获取对方的修改)
        this.startPeriodicSync(playerState);

        if (this._isAutoSyncing) return;

        const now = Date.now();
        const lastSync = this.getLastSyncTime();

        if (reason === 'resume') {
            // 切回标签页唤醒时节流：若 15 秒内已同步则跳过
            if (lastSync > 0 && now - lastSync < 15 * 1000) {
                return;
            }

            const t = setTimeout(async () => {
                try {
                    this._isAutoSyncing = true;
                    await this.executeSync({ mode: 'merge', config, playerState });
                    console.log('[SyncManager] 自动智能合并同步 (resume) 完成');
                } catch (err) {
                    console.warn('[SyncManager] resume 自动同步未完成:', err.message || err);
                } finally {
                    this._isAutoSyncing = false;
                }
            }, 1000);
            t?.unref?.();
            return;
        }

        if (reason === 'startup') {
            // 启动时延迟 1.5 秒在后台静默拉取合并
            const t = setTimeout(async () => {
                try {
                    this._isAutoSyncing = true;
                    await this.executeSync({ mode: 'merge', config, playerState });
                    console.log('[SyncManager] 自动智能合并同步 (startup) 完成');
                } catch (err) {
                    console.warn('[SyncManager] 启动自动同步未完成:', err.message || err);
                } finally {
                    this._isAutoSyncing = false;
                }
            }, 1500);
            t?.unref?.();
            return;
        }

        if (reason === 'change') {
            // 变更时防抖：3 秒无新变更后静默在后台同步
            if (this._autoSyncDebounceTimer) {
                clearTimeout(this._autoSyncDebounceTimer);
            }
            this._autoSyncDebounceTimer = setTimeout(async () => {
                try {
                    this._isAutoSyncing = true;
                    await this.executeSync({ mode: 'merge', config, playerState });
                    console.log('[SyncManager] 自动智能合并同步 (数据变更) 完成');
                } catch (err) {
                    console.warn('[SyncManager] 数据变更自动同步未完成:', err.message || err);
                } finally {
                    this._isAutoSyncing = false;
                }
            }, 3000);
            this._autoSyncDebounceTimer?.unref?.();
        }
    }

    /**
     * 启动后台 25 秒轻量心跳轮询
     */
    static startPeriodicSync(playerState = null) {
        if (typeof window === 'undefined' || typeof document === 'undefined' || typeof window.addEventListener !== 'function') {
            return;
        }
        if (this._periodicTimer) return;
        this._periodicTimer = setInterval(async () => {
            const config = this.getWebDavConfig();
            if (!WebDavClient.hasValidEndpoint(config) || config.autoSync === false || this._isAutoSyncing) {
                return;
            }
            try {
                this._isAutoSyncing = true;
                const remoteData = await WebDavClient.downloadBackup(config);
                if (!remoteData) return;
                const lastSync = this.getLastSyncTime();
                // 仅当远端有更新时才执行合并与落盘
                if ((remoteData.lastModified || 0) > lastSync) {
                    const clientId = getOrCreateClientId();
                    const localData = this.gatherLocalData(playerState);
                    const mergedData = this.mergeData(localData, remoteData, clientId);
                    this.applyDataToLocal(mergedData, playerState);
                    this.setLastSyncTime(mergedData.lastModified);
                    console.log('[SyncManager] 后台轮询检测到云端更新并已无感同步');
                }
            } catch (_) {
            } finally {
                this._isAutoSyncing = false;
            }
        }, 25000);
        this._periodicTimer?.unref?.();
    }
}
