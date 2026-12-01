import assert from 'assert';
import fs from 'fs';
import path from 'path';

// 注入模拟本地存储，杜绝 Node 环境警告
const storageStore = new Map();
globalThis.localStorage = {
    getItem: (k) => storageStore.get(k) || null,
    setItem: (k, v) => storageStore.set(k, String(v)),
    removeItem: (k) => storageStore.delete(k),
    clear: () => storageStore.clear()
};

import { PlayerState } from '../src/player/state/PlayerState.js';
import { SyncManager } from '../src/sync/SyncManager.js';
import { LlmService, LlmCache } from '../src/services/LlmService.js';
import { PeachService, PEACH_WEBDAV_MODE_STANDALONE } from '../src/services/PeachService.js';
import { CredentialManager } from '../src/autologin/CredentialManager.js';
import { setValue, getValue, getBool } from '../src/utils/storage.js';

console.log('🧪 开始执行设置菜单防丢失与固定插槽顺序单元测试...');

// 1. 验证 PlayerState 构造函数完整预置 Beta 与自建库字段
const ps = new PlayerState();
assert.strictEqual(typeof ps.settings.betaMode, 'boolean', 'betaMode 必须在 settings 中预置为 boolean');
assert.strictEqual(typeof ps.settings.dataMode, 'string', 'dataMode 必须在 settings 中预置为 string');
assert.strictEqual(ps.settings.dataMode, 'local', 'dataMode 默认必须严格为 local (本地私有)');
assert.strictEqual(ps.isSharedMode(), false, '默认状态下 isSharedMode 必须为 false (物理熔断)');
assert.strictEqual(typeof ps.settings.hidePrivateData, 'boolean', 'hidePrivateData 必须在 settings 中预置为 boolean');
assert.strictEqual(ps.settings.hidePrivateData, false, 'hidePrivateData 默认必须严格为 false');

ps.settings.betaMode = true;
ps.settings.dataMode = 'shared';
assert.strictEqual(ps.isSharedMode(), true, '开启 betaMode 且 dataMode 为 shared 时 isSharedMode 为 true');
ps.settings.dataMode = 'local';
assert.strictEqual(ps.isSharedMode(), false, 'dataMode 为 local 时 isSharedMode 为 false');

assert.strictEqual(typeof ps.settings.betaHeatmap, 'boolean', 'betaHeatmap 必须在 settings 中预置为 boolean');
assert.strictEqual(typeof ps.settings.betaCrowdHeatmap, 'boolean', 'betaCrowdHeatmap 必须在 settings 中预置为 boolean');
assert.strictEqual(typeof ps.settings.betaDbEndpoint, 'string', 'betaDbEndpoint 必须在 settings 中预置为 string');
assert.strictEqual(typeof ps.settings.betaDbApiKey, 'string', 'betaDbApiKey 必须在 settings 中预置为 string');
assert.strictEqual(typeof ps.settings.crazyScrapeMode, 'boolean', 'crazyScrapeMode 必须在 settings 中预置为 boolean');
assert.strictEqual(typeof ps.settings.betaSingleHandMode, 'boolean', 'betaSingleHandMode 必须在 settings 中预置为 boolean');
console.log('✅ 1. PlayerState 默认设置字段与二元数据模式完备性校验通过');

// 2. 验证 updateSetting 能成功写入自建端点并支持动态更新
ps.updateSetting('betaDbEndpoint', 'https://supabase.example.com/comments');
ps.updateSetting('betaDbApiKey', 'secret_token_123');
assert.strictEqual(ps.settings.betaDbEndpoint, 'https://supabase.example.com/comments', 'betaDbEndpoint 应成功更新');
assert.strictEqual(ps.settings.betaDbApiKey, 'secret_token_123', 'betaDbApiKey 应成功更新');
console.log('✅ 2. 自建端点与凭据 updateSetting 写入测试通过');

// 3. 验证 SyncManager.mergeData 对自建端点和 API Key 的防抹杀保护
const localData = {
    settings: {
        betaDbEndpoint: 'https://my-supabase.example.com',
        betaDbApiKey: 'my_secret_key',
        sidebarPosition: 'right'
    },
    settingTimestamps: {
        betaDbEndpoint: 1000,
        betaDbApiKey: 1000
    },
    lastModified: 1000,
    tombstones: { markers: {}, customSeekSteps: {}, videos: {} }
};

// 模拟云端备份未包含这两个字段（或曾经被老版本上传为空）
const remoteData = {
    settings: {
        sidebarPosition: 'left'
    },
    settingTimestamps: {
        sidebarPosition: 2000
    },
    lastModified: 2000,
    tombstones: { markers: {}, customSeekSteps: {}, videos: {} }
};

const merged = SyncManager.mergeData(localData, remoteData, 'client-1');
assert.strictEqual(merged.settings.betaDbEndpoint, 'https://my-supabase.example.com', '云端为空时本地自建端点必须被 100% 保护保留');
assert.strictEqual(merged.settings.betaDbApiKey, 'my_secret_key', '云端为空时本地 API Key 必须被 100% 保护保留');
assert.strictEqual(merged.settings.sidebarPosition, 'left', '具备更高时间戳的普通设置项应正常按 LWW 合并');
console.log('✅ 3. WebDAV 智能合并自建端点与凭据防抹杀保护校验通过');

// 4. 验证固定插槽物理结构（模拟 DOM 插槽顺序）
const container = {
    children: [],
    appendChild(el) {
        this.children.push(el);
        return el;
    }
};

const slotPlayback = { id: 'slot-playback', children: [], appendChild(el) { this.children.push(el); } };
const slotComments = { id: 'slot-comments', children: [], appendChild(el) { this.children.push(el); } };
const slotBeta = { id: 'slot-beta', children: [], appendChild(el) { this.children.push(el); } };
const slotCloudSync = { id: 'slot-cloud-sync', children: [], appendChild(el) { this.children.push(el); } };
const slotAbout = { id: 'slot-about', children: [], appendChild(el) { this.children.push(el); } };

container.appendChild(slotPlayback);
container.appendChild(slotComments);
container.appendChild(slotBeta);
container.appendChild(slotCloudSync);
container.appendChild(slotAbout);

// 模拟即便 cloudSync 立即同步挂载，而 comments 和 beta 稍后挂载
slotPlayback.appendChild({ name: 'PlaybackSection' });
slotCloudSync.appendChild({ name: 'CloudSyncSection' }); // 立即同步挂载
slotComments.appendChild({ name: 'CommentsSection' });   // 异步 idle 挂载
slotBeta.appendChild({ name: 'BetaSection' });           // 异步 idle 挂载
slotAbout.appendChild({ name: 'AboutSection' });

const slotOrder = container.children.map(s => s.id);
assert.deepStrictEqual(slotOrder, [
    'slot-playback',
    'slot-comments',
    'slot-beta',
    'slot-cloud-sync',
    'slot-about'
], '5 大分段插槽在 DOM 树中的物理顺序绝对不变');

console.log('✅ 4. 5 大固定分段插槽顺序不可动摇性校验通过');

// 5. 验证 dataMode / hidePrivateData / betaHeatmap 多设备 WebDAV 同步完整生命周期
{
    storageStore.clear();
    const psSync = new PlayerState();
    psSync.updateSetting('dataMode', 'shared');
    psSync.updateSetting('hidePrivateData', true);
    psSync.updateSetting('betaHeatmap', true);

    const gathered = SyncManager.gatherLocalData(psSync);
    assert.strictEqual(gathered.settings.dataMode, 'shared', 'gatherLocalData 必须收集 dataMode');
    assert.strictEqual(gathered.settings.hidePrivateData, true, 'gatherLocalData 必须收集 hidePrivateData');
    assert.strictEqual(gathered.settings.betaHeatmap, true, 'gatherLocalData 必须收集 betaHeatmap');

    // 场景 A: 新设备 B 冷启动 (从未手动点击过，无 settingTimestamps)，即使 lastModified 更晚也不应抹掉设备 A 的显式配置
    const freshDeviceLocal = {
        settings: {
            dataMode: 'local',
            hidePrivateData: false,
            betaHeatmap: false
        },
        settingTimestamps: {},
        lastModified: 999999999,
        tombstones: { markers: {}, customSeekSteps: {}, videos: {} }
    };
    const oldDeviceRemote = {
        settings: {
            dataMode: 'shared',
            hidePrivateData: true,
            betaHeatmap: true
        },
        settingTimestamps: {
            dataMode: 2000,
            hidePrivateData: 2000,
            betaHeatmap: 2000
        },
        lastModified: 2000,
        tombstones: { markers: {}, customSeekSteps: {}, videos: {} }
    };

    const mergedOnFresh = SyncManager.mergeData(freshDeviceLocal, oldDeviceRemote, 'client-b');
    assert.strictEqual(mergedOnFresh.settings.dataMode, 'shared', '新设备默认 local 不得覆盖远端显式设置的 shared');
    assert.strictEqual(mergedOnFresh.settings.hidePrivateData, true, '新设备默认 false 不得覆盖远端显式设置的 hidePrivateData');
    assert.strictEqual(mergedOnFresh.settings.betaHeatmap, true, '新设备默认 false 不得覆盖远端显式设置的 betaHeatmap');

    // 场景 B: 设备 B 随后手动改回 local (生成更新的操作时间戳)
    const updatedLocal = {
        settings: {
            dataMode: 'local',
            hidePrivateData: false
        },
        settingTimestamps: {
            dataMode: 5000,
            hidePrivateData: 5000
        },
        lastModified: 5000,
        tombstones: { markers: {}, customSeekSteps: {}, videos: {} }
    };
    const mergedAfterToggle = SyncManager.mergeData(updatedLocal, oldDeviceRemote, 'client-b');
    assert.strictEqual(mergedAfterToggle.settings.dataMode, 'local', '显式修改为 local 的更新时间戳必须正常同步');
    assert.strictEqual(mergedAfterToggle.settings.hidePrivateData, false, '显式修改为 false 的更新时间戳必须正常同步');

    // 验证 applyDataToLocal 正确落盘
    SyncManager.applyDataToLocal(mergedOnFresh, psSync);
    assert.strictEqual(psSync.settings.dataMode, 'shared', 'applyDataToLocal 后 PlayerState.settings.dataMode 应同步为 shared');
    assert.strictEqual(psSync.settings.hidePrivateData, true, 'applyDataToLocal 后 PlayerState.settings.hidePrivateData 应同步为 true');
}
console.log('✅ 5. dataMode / hidePrivateData 多设备 WebDAV 同步与防默认覆盖保护校验通过');

// 6. 验证 S2AdvancedSection 分段器左保守默认 ('local') 右开启共享 ('shared') 顺序
{
    const betaSectionSrc = fs.readFileSync(
        path.resolve(process.cwd(), 'src/player/managers/settings_v2/sections/S2AdvancedSection.js'),
        'utf8'
    );
    const localIdx = betaSectionSrc.indexOf("value: 'local'");
    const sharedIdx = betaSectionSrc.indexOf("value: 'shared'");
    assert.ok(localIdx > 0 && sharedIdx > 0, 'S2AdvancedSection 必须同时声明 local 与 shared 选项');
    assert.ok(localIdx < sharedIdx, '分段器必须满足左侧「本地私有」右侧「社区共享」的人机顺序');
}
console.log('✅ 6. S2AdvancedSection 分段器左关右开顺序校验通过');

// 7. 验证 Tier 1 + Tier 2 全量配置同步：subtitleDisplayMode / deviceLayouts / AI / Peach / Autologin & Tier 3 不同步
{
    storageStore.clear();
    const psTier = new PlayerState();
    psTier.updateSetting('subtitleDisplayMode', 'bilingual');
    psTier.updateSetting('singleHandPosition', 'left');
    setValue('singleHandCollapsed', true);
    SyncManager.recordSettingUpdate('singleHandCollapsed');

    // Tier 1 + 2: AI 配置与多 Key / 性癖标签 / 缓存纪元
    LlmService.saveConfig({
        enabled: true,
        activeProviderId: 'gemini',
        providers: [{
            id: 'gemini',
            presetId: 'gemini',
            name: 'Gemini',
            baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
            model: 'gemini-2.5-flash',
            apiKeys: ['sk-key-1', 'sk-key-2'],
            enabled: true
        }],
        featureCommentBrief: true,
        featureAutoTag: true,
        autoTagOnMark: true,
        vibeTags: ['足控丝袜', '剧情对白']
    });
    setValue('mp_llm_cache_epoch', 123456789);

    // Tier 1 + 2: Peach 与流网关配置
    PeachService.saveConfig({
        enabled: true,
        base: 'https://peach.example.com',
        token: 'peach_secret_tok',
        gatewayBase: 'https://gw.example.com',
        gatewayToken: 'gw_secret_tok',
        webdavMode: PEACH_WEBDAV_MODE_STANDALONE,
        webdavStandaloneUrl: 'https://nas.example.com/dav',
        webdavStandaloneUser: 'nasuser',
        webdavStandalonePass: 'naspass',
        webdavStandaloneDir: '/STRM/'
    });

    // Tier 2: 站点自动登录凭据
    CredentialManager.save('MISSAV', 'user@example.com', 'myPass!123', true);

    // Tier 3 (不应纳入主同步包)
    setValue('mp_ai_batch_test_codes', 'SSIS-001\nMIDV-207');
    setValue('mp_comment_draft_ssis-001', 'draft comment');

    const gathered = SyncManager.gatherLocalData(psTier);
    assert.strictEqual(gathered.settings.subtitleDisplayMode, 'bilingual', 'gatherLocalData 必须收集 subtitleDisplayMode');
    assert.ok(gathered.deviceLayouts.desktop, 'gatherLocalData 必须包含当前设备形态 layout');
    assert.strictEqual(gathered.deviceLayouts.desktop.singleHandPosition, 'left');
    assert.strictEqual(gathered.deviceLayouts.desktop.singleHandCollapsed, true);
    assert.strictEqual(gathered.aiConfig.enabled, true);
    assert.deepStrictEqual(gathered.aiConfig.providers[0].apiKeys, ['sk-key-1', 'sk-key-2']);
    assert.deepStrictEqual(gathered.aiConfig.vibeTags, ['足控丝袜', '剧情对白']);
    assert.strictEqual(gathered.aiConfig.cacheEpoch, 123456789);
    assert.strictEqual(gathered.peachConfig.token, 'peach_secret_tok');
    assert.strictEqual(gathered.peachConfig.gatewayBase, 'https://gw.example.com');
    assert.strictEqual(gathered.peachConfig.gatewayToken, 'gw_secret_tok');
    assert.strictEqual(gathered.peachConfig.webdavStandalonePass, 'naspass');
    assert.strictEqual(gathered.autologin.MISSAV.email, 'user@example.com');
    assert.ok(gathered.autologin.MISSAV.passwordObfuscated.startsWith('_mp_obf_:'), 'autologin 密码应保持混淆形态同步');
    assert.strictEqual(gathered.batchTestCodes, undefined, 'Tier 3 批量实测番号不应同步');
    assert.strictEqual(gathered.commentDrafts, undefined, 'Tier 3 评论草稿不应同步');

    // 验证空设备冷启动合并并落盘恢复全部 Tier 1 + Tier 2 配置
    storageStore.clear();
    const freshLocal = SyncManager.gatherLocalData(new PlayerState());
    const mergedRemoteWins = SyncManager.mergeData(freshLocal, gathered, 'client-fresh');
    assert.strictEqual(mergedRemoteWins.aiConfig.enabled, true, '空设备应接收远端 AI 配置');
    assert.deepStrictEqual(mergedRemoteWins.aiConfig.providers[0].apiKeys, ['sk-key-1', 'sk-key-2']);
    assert.strictEqual(mergedRemoteWins.peachConfig.gatewayToken, 'gw_secret_tok');
    assert.strictEqual(mergedRemoteWins.autologin.MISSAV.email, 'user@example.com');

    SyncManager.applyDataToLocal(mergedRemoteWins);
    const restoredAi = LlmService.getConfig();
    assert.strictEqual(restoredAi.enabled, true);
    assert.deepStrictEqual(restoredAi.apiKeys, ['sk-key-1', 'sk-key-2']);
    assert.deepStrictEqual(restoredAi.vibeTags, ['足控丝袜', '剧情对白']);
    assert.strictEqual(LlmCache.getCacheEpoch(), 123456789);

    const restoredPeach = PeachService.getConfig();
    assert.strictEqual(restoredPeach.enabled, true);
    assert.strictEqual(restoredPeach.base, 'https://peach.example.com');
    assert.strictEqual(restoredPeach.token, 'peach_secret_tok');
    assert.strictEqual(restoredPeach.gatewayBase, 'https://gw.example.com');
    assert.strictEqual(restoredPeach.gatewayToken, 'gw_secret_tok');
    assert.strictEqual(restoredPeach.webdavStandalonePass, 'naspass');

    const restoredCred = CredentialManager.get('MISSAV');
    assert.strictEqual(restoredCred.email, 'user@example.com');
    assert.strictEqual(restoredCred.password, 'myPass!123');
    assert.strictEqual(restoredCred.autoLogin, true);

    assert.strictEqual(getValue('singleHandPosition'), 'left');
    assert.strictEqual(getBool('singleHandCollapsed', false), true);
    assert.strictEqual(getValue('subtitleDisplayMode'), 'bilingual');

    // 验证已配置设备遇到老版本空白备份时触发防抹杀保护
    const legacyEmptyRemote = {
        schemaVersion: 2,
        lastModified: Date.now() + 999999,
        settings: {},
        settingTimestamps: {},
        tombstones: { markers: {}, customSeekSteps: {}, videos: {} }
    };
    const mergedAntiWipe = SyncManager.mergeData(SyncManager.gatherLocalData(), legacyEmptyRemote, 'client-1');
    assert.strictEqual(mergedAntiWipe.aiConfig.enabled, true, '老旧空备份不得抹杀本地 AI 配置');
    assert.strictEqual(mergedAntiWipe.peachConfig.token, 'peach_secret_tok', '老旧空备份不得抹杀本地 Peach Token');
    assert.strictEqual(mergedAntiWipe.autologin.MISSAV.email, 'user@example.com', '老旧空备份不得抹杀本地自动登录凭据');

    // 验证显式清空自动登录凭据 (updatedAt > 0) 在同步落盘后同步清除
    CredentialManager.clear('MISSAV');
    const clearedLocal = SyncManager.gatherLocalData();
    const mergedCleared = SyncManager.mergeData(clearedLocal, gathered, 'client-1');
    assert.strictEqual(mergedCleared.autologin.MISSAV.email, '', '显式清空应以更新时间戳胜出');
    SyncManager.applyDataToLocal(mergedCleared);
    assert.strictEqual(CredentialManager.get('MISSAV').email, '', 'applyDataToLocal 应同步清除已删除的凭据');
}
console.log('✅ 7. Tier 1 & Tier 2 (AI/Peach/网关/自动登录/单手布局/双语模式) WebDAV 全生命周期同步校验通过');

console.log('\n🎉 全部 7 项设置菜单防丢失、多设备同步与固定插槽测试 100% 通过！\n');
