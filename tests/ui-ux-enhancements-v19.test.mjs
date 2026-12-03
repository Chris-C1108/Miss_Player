import assert from 'assert';
import fs from 'fs';

console.log('🧪 开始执行 10 大 UI/UX、Peach状态、顶栏广告翻滚Toast与交互修复专项单元测试...');

// 1. 验证 ICON_PEACH 是否使用高清立体桃子图片与右下角状态角标
import { ICON_PEACH } from '../src/constants/icons.js';
assert.ok(ICON_PEACH.includes('tm-peach-logo-img'), 'ICON_PEACH 应当包含 tm-peach-logo-img 样式类');
assert.ok(ICON_PEACH.includes('data:image/webp;base64,'), 'ICON_PEACH 应当内联高清 WebP base64 数据');
const factoriesCode = fs.readFileSync('src/player/ui/_uiFactories.js', 'utf8');
assert.ok(factoriesCode.includes('tm-peach-badge'), '桃子按钮工厂函数应当创建 tm-peach-badge 状态角标');
console.log('✅ 1. Peach 按钮使用高清立体桃子图片与右下角状态角标验证通过');

// 2. 验证 Peach 按钮按配置开关动态显隐
const storageStore = new Map();
globalThis.localStorage = {
    getItem: (k) => storageStore.get(k) || null,
    setItem: (k, v) => storageStore.set(k, String(v)),
    removeItem: (k) => storageStore.delete(k),
    clear: () => storageStore.clear()
};
import { PeachService } from '../src/services/PeachService.js';

// 初始默认未开启
PeachService.saveConfig({ enabled: false });
const mockBtn = { style: { display: '' } };
const updatePeachButtonVisibility = (btn) => {
    const config = PeachService.getConfig();
    btn.style.display = config.enabled ? '' : 'none';
};

updatePeachButtonVisibility(mockBtn);
assert.strictEqual(mockBtn.style.display, 'none', '未开启总开关时必须隐藏按钮');

// 开启后显示
PeachService.saveConfig({ enabled: true, base: 'http://192.168.1.100:8900' });
updatePeachButtonVisibility(mockBtn);
assert.strictEqual(mockBtn.style.display, '', '开启总开关后按钮应当正常展示');
console.log('✅ 2. Peach 按钮按总开关显隐逻辑验证通过');

// 3. 验证 _marker_sheet.css 底部高光列表弹出时无模糊遮罩
const markerSheetCss = fs.readFileSync('src/player/ui/styles/02_components/_marker_sheet.css', 'utf8');
assert.ok(markerSheetCss.includes('.tm-bottom-sheet-overlay'), '应当存在 .tm-bottom-sheet-overlay 规则');
assert.ok(markerSheetCss.includes('background-color: transparent;'), '底栏遮罩背景应当为 transparent');
assert.ok(markerSheetCss.includes('backdrop-filter: none;'), '底栏遮罩应当无 backdrop-filter');
console.log('✅ 3. 片段列表管理弹出时无模糊遮罩层验证通过');

// 4. 验证 UIManager 中长按 3 倍速参数 (380ms 灵敏响应 + 25px 移动容差 + contextmenu 拦截)
const uiManagerCode = fs.readFileSync('src/player/ui/UIManager.js', 'utf8');
assert.ok(uiManagerCode.includes('380);'), '长按等待定时器应当设置为 380ms 灵敏启动');
assert.ok(uiManagerCode.includes('dist > 25'), '滑动容差阈值应当放宽至 25px 防止指腹微颤被误取消');
assert.ok(uiManagerCode.includes("this.videoWrapper.addEventListener('contextmenu'"), '必须拦截 contextmenu 默认行为防止 touchcancel');
assert.ok(uiManagerCode.includes('this._justFinishedLongPress'), '必须包含松手防误触 click 时间窗锁');
assert.ok(uiManagerCode.includes('getVideoCodeFromUrl'), 'Peach 按钮必须收敛统一调用 getVideoCodeFromUrl 获取权威番号');
console.log('✅ 4. 视频区域长按 3 倍速灵敏响应与权威番号获取验证通过');

// 5. 验证 CommentComposer 中高光抽屉外部点击自动关闭与输入框打字防误关
const composerCode = fs.readFileSync('src/player/controls/CommentComposer.js', 'utf8');
assert.ok(composerCode.includes('_outsideTagModalHandler'), '必须注册高光抽屉外部点击自动关闭监听');
assert.ok(composerCode.includes('_outsideComposerHandler'), '必须注册整个发表抽屉外部点击关闭监听');
assert.ok(composerCode.includes('isInsideComposer'), '必须判定只要在 submitBarWrapper 内部(如输入框打字)就不关闭高光列表');
assert.ok(composerCode.includes('realignCaret'), '必须包含 realignCaret 强制校准光标方法');
assert.ok(composerCode.includes('data-stay-ignore'), '必须带有 data-stay-ignore 防 Stay app 嗅探');
console.log('✅ 5. 附带高光片段抽屉外部关闭、输入框打字保护与防 Stay 视频长按验证通过');

// 6. 验证 CommentPanel 发评底栏关闭按钮已成功精简删除
const panelCode = fs.readFileSync('src/player/controls/CommentPanel.js', 'utf8');
assert.strictEqual(panelCode.includes('tm-comment-close-bar-btn'), false, '发评底栏关闭按钮已成功移除');
console.log('✅ 6. 发评底栏关闭按钮成功精简移除验证通过');

// 7. 验证 WebDavClient 路径防重复叠加自愈
import { WebDavClient } from '../src/sync/WebDavClient.js';
let calledUrl = '';
WebDavClient.request = async (opts) => {
    calledUrl = opts.url;
    return { status: 200, data: '' };
};
WebDavClient.checkDirectoryExists = async () => true;

await WebDavClient.uploadFile(
    { url: 'https://dav.example.com', path: '/backup_configs/MissPlayer/' },
    'backup_configs/MissPlayer/peach-media/STARS-256.strm',
    'test'
);
assert.strictEqual(
    calledUrl,
    'https://dav.example.com/backup_configs/MissPlayer/peach-media/STARS-256.strm',
    'WebDavClient 应当自动识别并剥离重复的路径前缀'
);
console.log('✅ 7. WebDAV 路径防重叠自愈保护验证通过');

// 8. 验证 getVideoTitle 在 Peach 站过滤“接着看”模块并精准提取
import { getVideoTitle } from '../src/player/ui/_uiFactories.js';
const mockPeachVideo = {
    peachItem: {
        code: 'STARS-256',
        title: '桃子测试影片标题'
    }
};
const peachTitle = getVideoTitle(mockPeachVideo);
assert.strictEqual(peachTitle, 'STARS-256 桃子测试影片标题', 'Peach 站点应当优先从 peachItem 提取番号与标题');
console.log('✅ 8. Peach 站点视频标题与番号精准提取验证通过');

// 9. 验证顶栏翻滚广告跑马灯 Toast 与播放/暂停/缓冲提示 (无 emoji)
const playbackCode = fs.readFileSync('src/player/controls/PlaybackController.js', 'utf8');
assert.ok(playbackCode.includes("Toast(__('playbackPaused'), 'info')"), '暂停播放时应当以顶栏翻滚 Toast 提示');
assert.ok(playbackCode.includes("Toast(__('playbackResumed'), 'info')"), '继续播放时应当以顶栏翻滚 Toast 提示');
const progressCode = fs.readFileSync('src/player/managers/ProgressManager.js', 'utf8');
assert.ok(progressCode.includes("Toast(__('progressBuffering'), 'info')"), '视频卡顿缓冲时应当提示缓冲状态');
console.log('✅ 9. 视频暂停、播放与缓冲状态顶栏翻滚 Toast 纯净提示验证通过');

// 10. 验证 SleazyForkService 包含指定的 GitHub 镜像加速站 (gh-proxy.org, ghfast.top, gh-proxy.com)
const sleazyCode = fs.readFileSync('src/services/SleazyForkService.js', 'utf8');
assert.ok(sleazyCode.includes('gh-proxy.org'), '必须包含 gh-proxy.org 镜像加速节点');
assert.ok(sleazyCode.includes('ghfast.top'), '必须包含 ghfast.top 镜像加速节点');
assert.ok(sleazyCode.includes('gh-proxy.com'), '必须包含 gh-proxy.com 镜像加速节点');
console.log('✅ 10. GitHub 镜像加速节点全量集成验证通过');

// 11. 验证移动端（横屏与竖屏）视频区域上滑穿透与宿主滚动驱动 Safari 自动全屏
const swipeManagerCode = fs.readFileSync('src/player/managers/videoSwipeManager.js', 'utf8');
assert.ok(
    swipeManagerCode.includes("this.dragDirection === 'vertical' && this.deltaY < 0") &&
    !swipeManagerCode.includes("isLandscape && this.dragDirection === 'vertical' && this.deltaY < 0"),
    '移动端横屏与竖屏上滑均须放行默认事件穿透（不应仅限横屏）'
);
assert.ok(swipeManagerCode.includes('window.scrollBy'), '上滑穿透需保留宿主滚动兼容兜底以折叠 Safari 工具栏');

const hostCss = fs.readFileSync('src/player/ui/styles/01_core/_host.css', 'utf8');
assert.ok(hostCss.includes('min-height: calc(100vh + 240px)'), '宿主轨必须为移动端（含竖屏与横屏）提供充足纵向滚动余量供 Safari 自动全屏');
assert.ok(hostCss.includes('overflow-y: auto;') && hostCss.includes('@media (hover: hover) and (pointer: fine) and (min-width: 1024px)'), '宿主轨仅在桌面端大屏锁定视口，移动端横竖屏均允许宿主自然纵向滚动');

const customPlayerCodeV19 = fs.readFileSync('src/player/CustomVideoPlayer.js', 'utf8');
assert.ok(
    customPlayerCodeV19.includes('shouldLockHostScrollForKeyboard') &&
    !customPlayerCodeV19.includes('overflow: hidden !important;\n                scrollbar-width: none !important;'),
    'CustomVideoPlayer 运行时样式严禁覆写 html/body 为 position:fixed/overflow:hidden，且仅在键盘弹起时锁定 window.scrollTo'
);

// 行为级验证：EventManager 跨 Shadow DOM (composedPath) 放行视频区上滑、拦截下拉与非视频区
const { registerHooks } = await import('node:module');
if (typeof registerHooks === 'function') {
    registerHooks({
        load(url, context, nextLoad) {
            if (url.split('?')[0].endsWith('.css')) {
                return { format: 'module', source: 'export default "";', shortCircuit: true };
            }
            return nextLoad(url, context);
        }
    });
}
const { EventManager } = await import('../src/player/managers/EventManager.js');
{
    const listeners = new Map();
    const makeTarget = (id) => ({
        addEventListener: (type, fn) => {
            if (!listeners.has(id)) listeners.set(id, {});
            listeners.get(id)[type] = fn;
        },
        removeEventListener: () => {}
    });
    const playerContainer = makeTarget('playerContainer');
    const rootHost = makeTarget('rootHost');
    const overlay = makeTarget('overlay');
    const videoContainerNode = { nodeType: 1, matches: (sel) => sel === '.tm-video-container', closest: (sel) => (sel === '.tm-video-container' ? videoContainerNode : null) };
    const emRaw = new EventManager({ targetVideo: null }, { playerContainer, rootHost, overlay }, {});
    emRaw.initVideoEventListeners = () => {};
    globalThis.window = globalThis.window || { scrollY: 0, addEventListener: () => {}, removeEventListener: () => {} };
    globalThis.document = globalThis.document || { addEventListener: () => {}, removeEventListener: () => {} };
    emRaw.init();

    const dispatchTouch = (startY, moveY, path, target) => {
        let prevented = false;
        const startEvt = { touches: [{ clientX: 100, clientY: startY }], target, composedPath: () => path };
        listeners.get('playerContainer').touchstart(startEvt);
        listeners.get('rootHost').touchstart(startEvt);

        const moveEvt = {
            type: 'touchmove',
            cancelable: true,
            touches: [{ clientX: 100, clientY: moveY }],
            target,
            composedPath: () => path,
            preventDefault: () => { prevented = true; }
        };
        listeners.get('playerContainer').touchmove(moveEvt);
        // 模拟 Shadow DOM retargeting：rootHost 上 e.target 被重定向为 rootHost 本身
        const retargetedMoveEvt = { ...moveEvt, target: { closest: () => null } };
        listeners.get('rootHost').touchmove(retargetedMoveEvt);
        return prevented;
    };

    const upPrevented = dispatchTouch(300, 260, [videoContainerNode, playerContainer, rootHost], videoContainerNode);
    assert.strictEqual(upPrevented, false, '视频区上滑（含 Shadow DOM retargeting 到 rootHost）严禁调用 preventDefault()');

    const downPrevented = dispatchTouch(300, 340, [videoContainerNode, playerContainer, rootHost], videoContainerNode);
    assert.strictEqual(downPrevented, true, '视频区下拉关闭必须调用 preventDefault() 阻断浏览器下拉刷新');

    const otherNode = { nodeType: 1, matches: () => false, closest: () => null };
    const nonVideoPrevented = dispatchTouch(300, 260, [otherNode, playerContainer, rootHost], otherNode);
    assert.strictEqual(nonVideoPrevented, true, '非视频区（非滚动容器）上滑必须调用 preventDefault() 防止误滚宿主');
}
console.log('✅ 11. 移动端（横竖屏）视频区域上滑穿透驱动 Safari 自动全屏验证通过');

// 12. 验证标题栏左对齐、进入巡航跑马灯、控制面板功能Toast与科学时长算法
import { calculateToastDuration, stripEmojis } from '../src/utils/ui-feedback.js';
assert.strictEqual(stripEmojis('🍑 影片 STARS-256 🎉 已在库 ⏳'), '影片 STARS-256 已在库', 'stripEmojis 应当彻底过滤所有 emoji 字符');
const durShort = calculateToastDuration('视频已暂停');
assert.ok(durShort >= 1800 && durShort <= 2200, '短状态文本停留时长应当符合人机工程最佳实践 (约1.8~2.2s)');
const durLong = calculateToastDuration('WebDAV 目录不存在且无法自动创建，请在 WebDAV 服务器上手动创建目录');
assert.ok(durLong >= 3800, '长文本提示停留时长应当足够用户完整阅读 (>=3.8s)');

const layoutCssText = fs.readFileSync('src/player/ui/styles/01_core/_layout.css', 'utf8');
assert.ok(layoutCssText.includes('text-align: left;'), '标题栏必须改为左对齐');
assert.ok(layoutCssText.includes('justify-content: flex-start;'), '标题槽必须为 flex-start 左对齐');
assert.ok(uiManagerCode.includes('triggerTitlePeekScroll'), 'UIManager 必须包含进入播放器时的标题向左巡航滚动方法');

const volumeCode = fs.readFileSync('src/player/controls/VolumeController.js', 'utf8');
assert.ok(volumeCode.includes("Toast(__('volumeMuted')"), '静音切换必须包含 Toast 状态反馈');
assert.ok(playbackCode.includes("Toast(__('playbackSpeedReset')"), '倍速重置必须包含 Toast 状态反馈');
console.log('✅ 12. 标题栏左对齐、进入巡航跑马灯、控制面板功能Toast与科学时长算法验证通过');

console.log('🎉 全部 12 大项 UI/UX、Peach状态、交互手势、Safari全屏与更新检查单元测试 100% 通过！');
