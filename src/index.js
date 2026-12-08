import { mediaSniffer } from './network/MediaSniffer.js';
import './player/ui/styles/01_core/_host.css';

import { FloatingButton } from './player/ui/FloatingButton.js';
import { PlayerState } from './player/state/PlayerState.js';
import { BlurPlaybackManager } from './player/managers/BlurPlaybackManager.js';
import { initAutoLogin, CrossDomainBridge } from './autologin/index.js';
import AdBlocker from './adblock';

performance.mark('mp:module-loaded');

import { initUserExperienceEnhancer, earlyUrlRedirector } from './userExperienceEnhancer';
import { I18n, __ } from './constants/i18n.js';
import { getVideoCodeFromUrl, fetchJavLibraryVideoId, fetchJavLibraryData } from './player/controls/CommentScraper.js';
import { CommentPanel } from './player/controls/CommentPanel.js';
import { isSiteDomain } from './constants/domains.js';
import { logger } from './utils/logger.js';
import { telemetry } from './telemetry';
import { SyncManager } from './sync/index.js';
import { CommentCacheManager } from './player/comments/CommentCacheManager.js';
import { PeachWebBridge } from './player/bridge/PeachWebBridge.js';
import { AvCodeMigrationService } from './services/AvCodeMigrationService.js';
import { initIosInlinePlaybackGuard } from './utils/iosInline.js';
import {
    capturePendingSharedCapsules,
    getActiveSharedCapsulesSession,
    hasDeepLinkEnabled
} from './player/managers/sharedCapsules.js';

// 早期帧环境与协议快速短路守卫 (避免在 about:blank、第三方广告/追踪 iframe 或 JAVLibrary 代理页注入无关 hook)
const _earlyProtocolOk = typeof window !== 'undefined' &&
    window.location &&
    (window.location.protocol === 'http:' || window.location.protocol === 'https:');
let _earlyInIframe = false;
try {
    _earlyInIframe = (window.self !== window.top);
} catch (_) {
    _earlyInIframe = true;
}
const _earlyIsPlayerIframe = _earlyInIframe && (
    window.location.pathname.includes('/player/') ||
    window.location.pathname.includes('/embed/') ||
    window.location.pathname.startsWith('/e/') ||
    window.location.search.includes('payload=') ||
    window.location.search.includes('video=') ||
    window.location.href.includes('avking') ||
    window.location.href.includes('videocdn') ||
    window.location.href.includes('plyr')
);
const _earlyIsJavLib = _earlyProtocolOk && isSiteDomain('JAVLIBRARY');
const _shouldInitMediaHooks = _earlyProtocolOk && !_earlyIsJavLib && (!_earlyInIframe || _earlyIsPlayerIframe);

if (_shouldInitMediaHooks) {
    // 0. 最早启动 iOS Safari 行内播放守卫 (在宿主脚本加载前注入 playsinline/webkit-playsinline，彻底阻断 AVPlayerViewController 系统全屏劫持)
    initIosInlinePlaybackGuard();

    // 0.5 尽早锁存分享链接中的片段载荷（不提前清除 hash，保障域名重定向透传，先于任何早期 DOM 操作防止异常中断）
    capturePendingSharedCapsules();

    // 1. 最早执行广告与弹窗拦截 (确保在宿主脚本加载前劫持 window.open 与广告请求)
    try {
        const earlyAdBlocker = new AdBlocker();
        earlyAdBlocker.init();
    } catch (e) {
        console.warn('[MissPlayer] earlyAdBlocker init skipped:', e);
    }
    performance.mark('mp:adblock-done');

    // 2. 尽早启动底层网络媒体嗅探器 (拦截 .m3u8 与高清源地址)
    mediaSniffer.init();

    // 3. 确保最早执行URL重定向检查
    earlyUrlRedirector.checkAndRedirect();
} else {
    performance.mark('mp:adblock-done');
}

performance.mark('mp:early-init-done');
performance.measure('mp:early-init', 'mp:module-loaded', 'mp:early-init-done');

/**
 * 配置viewport以支持iOS安全区域
 */
function setupViewport() {
    let viewportMeta = document.querySelector('meta[name="viewport"]');
    
    // 如果页面中没有viewport meta标签，则创建一个
    if (!viewportMeta) {
        viewportMeta = document.createElement('meta');
        viewportMeta.name = 'viewport';
        document.head.appendChild(viewportMeta);
    }
    
    // 更新viewport内容，添加viewport-fit=cover以支持安全区域，并限制缩放以防移动端意外放大
    viewportMeta.content = 'width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no, viewport-fit=cover, interactive-widget=resizes-content';
    
    // 监听 visualViewport 动态获取移动端软键盘高度，并将视口高度实时同步给 --keyboard-height
    if (window.visualViewport) {
        const updateKeyboardHeight = () => {
            if (!document.body || !document.body.classList.contains('tm-player-active')) return;
            const vv = window.visualViewport;
            const docHeight = document.documentElement.clientHeight || window.innerHeight;
            const keyboardHeight = Math.max(0, Math.round(docHeight - (vv ? vv.height : docHeight)));
            if (keyboardHeight > 60) {
                document.documentElement.style.setProperty('--keyboard-height', `${keyboardHeight}px`);
            } else {
                document.documentElement.style.setProperty('--keyboard-height', '0px');
            }
            if (window.scrollY !== 0 || window.scrollX !== 0) {
                window.scrollTo(0, 0);
            }
            const shadow = document.querySelector('miss-player-root')?.shadowRoot;
            const playerContainer = shadow?.querySelector('.tm-player-container');
            if (playerContainer && (playerContainer.scrollTop !== 0 || playerContainer.scrollLeft !== 0)) {
                playerContainer.scrollTop = 0;
                playerContainer.scrollLeft = 0;
            }
        };
        window.visualViewport.addEventListener('resize', updateKeyboardHeight);
        window.visualViewport.addEventListener('scroll', updateKeyboardHeight);
    }

    // 监听输入框聚焦与失焦事件：通过 composedPath 穿透 Shadow DOM，确保宿主页面与播放器容器锁定在 (0, 0)
    const resetViewportScroll = (e) => {
        const target = (e.composedPath && e.composedPath()[0]) || e.target;
        if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT')) {
            if (document.body && document.body.classList.contains('tm-player-active')) {
                if (window.scrollY !== 0 || window.scrollX !== 0) {
                    window.scrollTo({ top: 0, left: 0, behavior: 'instant' });
                }
                const shadow = document.querySelector('miss-player-root')?.shadowRoot;
                const playerContainer = shadow?.querySelector('.tm-player-container');
                if (playerContainer && (playerContainer.scrollTop !== 0 || playerContainer.scrollLeft !== 0)) {
                    playerContainer.scrollTop = 0;
                    playerContainer.scrollLeft = 0;
                }
            }
        }
    };
    document.addEventListener('focusin', resetViewportScroll, { passive: true });
    document.addEventListener('focusout', resetViewportScroll, { passive: true });

    console.log(`[${__('scriptName')}] ${__('viewportConfigured')}`);
}

/**
 * 脚本入口函数
 */
(function() {
    'use strict';

    // =====================================================================
    //  iframe 环境守卫：移除 noframes 后需要手动过滤
    //  - 如果在 iframe 中 且 不在 JAVLibrary 域名上 → 立刻退出
    //  - 如果在 iframe 中 且 在 JAVLibrary 域名上 → 继续执行 (iframe broker 模式)
    // =====================================================================
    let isInIframe = false;
    try {
        isInIframe = (window.self !== window.top);
    } catch (_) {
        isInIframe = true;
    }

    // 识别是否是播放器相关 iframe (如 Javrate, Supjav, Dood, Streamtape, Plyr 等)
    const isPlayerIframe = isInIframe && (
        window.location.pathname.includes('/player/') ||
        window.location.pathname.includes('/embed/') ||
        window.location.pathname.startsWith('/e/') ||
        window.location.search.includes('payload=') ||
        window.location.search.includes('video=') ||
        window.location.href.includes('avking') ||
        window.location.href.includes('videocdn') ||
        window.location.href.includes('plyr')
    );

    if (isInIframe && !isSiteDomain('JAVLIBRARY') && !isPlayerIframe) {
        return; // 过滤广告与非播放器 iframe
    }

    // 全局状态管理和播放器实例
    let playerState = null;
    let videoPlayerInstance = null;

    /**
     * 注入CSS样式
     */
    function injectStyles() {
        // 确保样式只注入一次
        if (document.getElementById('tm-player-styles')) return;
        
        // 配置viewport以支持安全区域
        setupViewport();
        
        // 注入CSS变量和样式
        
        // 控制台日志 - 便于调试
        console.log(`[${__('scriptName')}] ${__('stylesInjected')}`);
    }
    
    /**
     * 启动脚本
     */
    async function startScript() {
        try {
            // 检查是否在 JAVLibrary 域名上
            if (isSiteDomain('JAVLIBRARY')) {
                handleJavLibraryVerification();
                return; // 提前退出，不在 JAVLibrary 注入播放器等无关逻辑
            }

            // 检查并启动 Peach Web 实例自动化管线 (自动配对、多入口纳管与媒体库巡检)
            PeachWebBridge.detectAndStart();

            // 首先注入样式
            injectStyles();
            
            // 初始化用户体验增强模块（包含URL重定向功能）
            // 传递true以跳过重定向检查，因为已经在前面执行过了
            const userExperienceEnhancer = initUserExperienceEnhancer(true);
            console.log(`[${__('scriptName')}] ${__('enhancerInitialized')}`);
            
            // 创建状态管理实例
            playerState = new PlayerState();
            performance.mark('mp:state-created');
            
            // 加载设置
            playerState.loadSettings();

            // 异步检测并迁移油猴 storage 中的旧评论缓存至原生 IndexedDB，彻底释放油猴存储
            CommentCacheManager.migrateFromLegacyStorage().catch(() => {});

            // 异步归一化历史变体与错位番号本地存储 (时间胶囊/字幕/热度/评论缓存)
            AvCodeMigrationService.runStartupLocalCanonicalization().catch(() => {});

            // 触发自动智能合并云同步 (若开启 WebDAV 自动同步)
            SyncManager.triggerAutoSync(playerState, 'startup');

            // 监听标签页切回与页面聚焦唤醒，自动检查同步最新云端配置
            document.addEventListener('visibilitychange', () => {
                if (document.visibilityState === 'visible') {
                    SyncManager.triggerAutoSync(playerState, 'resume');
                }
            });
            window.addEventListener('focus', () => {
                SyncManager.triggerAutoSync(playerState, 'resume');
            });

            // 初始化失焦/后台播放控制器
            BlurPlaybackManager.initGlobal(playerState);

            // 跨帧消息通信：支持父页面与嵌入式播放器 iframe 之间的双向唤醒
            window.addEventListener('message', (event) => {
                const data = event.data;
                if (!data || typeof data !== 'object') return;

                if (data.type === 'MP_TRIGGER_PLAYER') {
                    console.log('[MissPlayer] 接收到跨帧唤醒信号，拉起播放器');
                    const btn = document.querySelector('.tm-floating-button');
                    if (btn) {
                        btn.click();
                    } else {
                        const player = new CustomVideoPlayer({ playerState });
                        player.init();
                    }
                    try {
                        window.top.postMessage({ type: 'MP_IFRAME_EXPAND' }, '*');
                    } catch (_) {}
                } else if ((data.type === 'MP_IFRAME_EXPAND' || data.type === 'MP_IFRAME_COLLAPSE') && !isInIframe) {
                    const ifr = findVideoIframeElement();
                    if (!ifr) return;
                    let fromKnownIframe = true;
                    try {
                        if (event.source && ifr.contentWindow) {
                            fromKnownIframe = event.source === ifr.contentWindow || event.source.parent === ifr.contentWindow;
                        }
                    } catch (_) {
                        fromKnownIframe = false;
                    }
                    if (!fromKnownIframe) return;
                    if (data.type === 'MP_IFRAME_EXPAND') {
                        ifr.classList.add('tm-iframe-expanded');
                    } else {
                        ifr.classList.remove('tm-iframe-expanded');
                    }
                }
            });


            // 检测是否由网关 /watch 承接页或分享胶囊深链打开，满足条件则自动拉起影院模式
            capturePendingSharedCapsules();
            const isGatewayWatchPage = Boolean(document.querySelector('meta[name="miss-player-auto-theater"][content="1"]'));
            const hasSharedDeepLink = hasDeepLinkEnabled(playerState) && Boolean(getActiveSharedCapsulesSession());
            const autoTriggerTheater = Boolean(isGatewayWatchPage || hasSharedDeepLink);

            // 创建浮动按钮实例并初始化
            const floatingButton = new FloatingButton({
                playerState,
                autoTriggerTheater
            });
            
            // 初始化浮动按钮
            floatingButton.init();

            // 监听同页 hashchange（如在当前影片页直接粘贴分享链接）及 BFCache pageshow 恢复
            const handleIncomingSharedLink = (fromHashChange = false) => {
                const incoming = capturePendingSharedCapsules();
                if (!incoming || !hasDeepLinkEnabled(playerState)) return;
                if (fromHashChange && typeof window !== 'undefined' && window.location?.hash?.includes('mp_capsules=')) {
                    incoming.appliedInitialSeek = false;
                    incoming.toasted = false;
                }
                if (floatingButton.isPlayerActive()) {
                    window.dispatchEvent(new CustomEvent('mp_shared_capsules_arrived', { detail: incoming }));
                } else {
                    floatingButton.requestAutoTriggerTheater({ resetGuard: true });
                }
            };
            window.addEventListener('hashchange', () => handleIncomingSharedLink(true));
            window.addEventListener('pageshow', (e) => {
                if (e && e.persisted) {
                    handleIncomingSharedLink(false);
                }
            });

            performance.mark('mp:ui-ready');
            performance.measure('mp:startup', 'mp:module-loaded', 'mp:ui-ready');
            
            // 异步非阻塞初始化自动登录模块
            initAutoLogin().then(loginManager => {
                if (loginManager) {
                    window.loginManager = loginManager;
                }
            }).catch(() => {});
            
            // 控制台日志 - 便于调试
            console.log(`[${__('scriptName')}] ${__('initializationComplete')}`);
        } catch (error) {
            console.error(`[${__('scriptName')}] ${__('initializationFailed')}:`, error);
        }
    }

    /**
     * JAVLibrary 验证协同处理逻辑
     */
    function handleJavLibraryVerification() {
        const isIframeBroker = isInIframe;
        const startTime = Date.now();
        let reported = false;
        logger.log(`检测到运行在 JAVLibrary 域名上，启动验证协同助手。${isIframeBroker ? ' (iframe broker 模式)' : ''}`);

        // 启动 JAVLibrary 影子通道监听，提供本地同源拉取服务，完全绕过 Cloudflare 跨域拦截
        CrossDomainBridge.startBroker('JAVLIBRARY', {
            'FETCH_JAVLIB_DATA': async (payload) => {
                const { avcode, page } = payload;
                logger.log(`[ShadowBroker] 收到 JAVLibrary 同源抓取请求: ${avcode}, Page: ${page}`);
                
                // 本地同源获取 ID
                const idResult = await fetchJavLibraryVideoId(avcode);
                const { videoId, domain } = idResult;
                
                // 本地同源获取评论和文章
                const [cRes, rRes] = await Promise.all([
                    fetchJavLibraryData(videoId, 'comments', page, domain),
                    fetchJavLibraryData(videoId, 'reviews', page, domain)
                ]);
                
                return { idResult, cRes, rRes };
            }
        });
        
        function checkBypass() {
            // JAVLibrary 的特定标识元素：logo 或者是主界面模块，并且没有 Cloudflare 挑战元素
            const hasLogo = document.querySelector('#logo') || document.querySelector('#right') || document.querySelector('#top_bar') || document.title.includes('JAVLibrary');
            const isChallenged = document.querySelector('#cf-challenge') || document.querySelector('#turnstile-wrapper') || document.body.innerHTML.includes('Checking your browser') || document.body.innerHTML.includes('cf-challenge');
            
            logger.log(`检测验证状态中... hasLogo = ${!!hasLogo}, isChallenged = ${!!isChallenged}${isIframeBroker ? ' (iframe)' : ''}`);

            if (hasLogo && !isChallenged) {
                if (!reported) {
                    reported = true;
                    telemetry.track('javlib_cf_bypass', {
                        success: true,
                        duration_ms: Date.now() - startTime,
                        is_iframe: isIframeBroker
                    });
                }
                logger.log('JAVLibrary 页面加载成功（未被拦截/验证已通过）。');
                // 广播验证成功信号并存储 Cookie 与 UA
                if (typeof GM_setValue === 'function') {
                    const domainKey = window.location.origin;
                    let cookiesMap = {};
                    if (typeof GM_getValue === 'function') {
                        cookiesMap = GM_getValue('javlib_cookies') || {};
                    }
                    cookiesMap[domainKey] = document.cookie;
                    GM_setValue('javlib_cookies', cookiesMap);
                    GM_setValue('javlib_user_agent', navigator.userAgent);
                    GM_setValue('javlib_verified_time', Date.now());
                    logger.log(`Cookie 已保存至跨域存储: ${domainKey}, UA: ${navigator.userAgent}`);
                }
                
                // iframe broker 模式下不自动关闭，iframe 需要保持存活以持续提供同源代理服务
                if (isIframeBroker) {
                    logger.log('iframe broker 模式：页面验证通过，保持 iframe 存活以持续提供同源代理服务。');
                } else {
                    // 判断是否是协同验证窗口
                    const isVerificationTab = window.location.href.includes('cf_verify') || (typeof GM_getValue === 'function' && GM_getValue('javlib_verifying') === true);
                    if (isVerificationTab) {
                        logger.log('正在释放验证锁...');
                        if (typeof GM_setValue === 'function') {
                            GM_setValue('javlib_verifying', false); // 重置状态
                        }
                        logger.log('保持协同验证标签页开启，以作为影子 Broker 持续在后台提供同源代理服务。');
                    }
                }
                return true;
            }
            return false;
        }

        // 立即检测一次，如果没有通过，则轮询检测（因为 Cloudflare 挑战通过后页面会重载/刷新渲染）
        if (!checkBypass()) {
            const interval = setInterval(() => {
                if (checkBypass()) {
                    clearInterval(interval);
                }
            }, 1000);
            
            // 安全超时：iframe broker 模式给更长时间（60秒），独立标签页30秒
            const maxWait = isIframeBroker ? 60000 : 30000;
            setTimeout(() => {
                clearInterval(interval);
                if (!reported) {
                    reported = true;
                    telemetry.track('javlib_cf_bypass', {
                        success: false,
                        duration_ms: Date.now() - startTime,
                        is_iframe: isIframeBroker
                    });
                }
            }, maxWait);
        }
    }

    // 确保在 document idle 时执行
    if (document.readyState === 'complete' || document.readyState === 'interactive') {
        setTimeout(startScript, 100); // 延迟100ms确保DOM完全加载
    } else {
        document.addEventListener('DOMContentLoaded', () => setTimeout(startScript, 100));
    }
})();

 
