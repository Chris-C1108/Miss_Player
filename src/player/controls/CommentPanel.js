import { getVideoDurationSeconds } from '../../utils/dom.js';
import { SupabaseService } from '../../services/SupabaseService.js';
import { SyncManager } from '../../sync/index.js';
import { WebDavClient } from '../../sync/WebDavClient.js';
import { __, _f } from '../../constants/i18n.js';
import { CLOSE_LINE, SEND, KEYBOARD, ICON_COPY, ICON_EXTERNAL_LINK, ICON_COMMENT_WRITE, ICON_PLUS, ICON_SPARKLES, ICON_REFRESH } from '../../constants/icons.js';
import { Toast, isMobile, getValue } from '../../utils/index.js';
import { LlmService } from '../../services/LlmService.js';
import { AvMetadataService } from '../../services/AvMetadataService.js';
import { AiDebugLogger } from '../../services/AiDebugLogger.js';
import {
    summarizeCommentsWithLlm,
    getCachedCommentBrief,
    buildHighlightGraphWithLlm,
    getCachedHighlightGraph,
    detectCountdownComments
} from '../../services/LlmTasks.js';
import { isSiteDomain, SITE_DOMAINS, checkSiteReachability } from '../../constants/domains.js';
import { logger } from '../../utils/logger.js';
import { CrossDomainBridge } from '../../autologin/CrossDomainBridge.js';
import { JableLoginProvider } from '../../autologin/JableLoginProvider.js';
import { MissavLoginProvider } from '../../autologin/MissavLoginProvider.js';
import { telemetry } from '../../telemetry/index.js';
import { CommentComposer } from './CommentComposer.js';
import { CommentDebugCollector } from '../comments/CommentDebugCollector.js';
import { CommentCacheManager } from '../comments/CommentCacheManager.js';
import { CrazyScraper } from '../comments/CrazyScraper.js';
import { CommentCodePreview } from '../comments/CommentCodePreview.js';
import { showCommentReportModal } from '../comments/CommentReportModal.js';
import { renderCommentCardHtml, renderCommentSectionHtml, renderLoginBadgeHtml as renderLoginBadgeHtmlHelper, isHighEnergyComment } from '../comments/CommentCardRenderer.js';
import { DebugLogPanel } from '../ui/DebugLogPanel.js';
import {
    esc,
    sanitizeCommentUrl,
    getVideoCodeFromUrl,
    fetchJableComments,
    fetchJavLibraryVideoId,
    fetchJavLibraryData,
    fetchJavdbMovieId,
    fetchJavdbData,
    processComment,
    classifyComment,
    applyCommentCountdown,
    highlightCommentText,
    checkIsTimestampFavorited,
    formatSeconds,
    JAVLIB_DOMAINS,
    JABLE_DOMAINS,
    JAVDB_DOMAINS
} from './CommentScraper.js';

const JAV_POSITIVE_SIGNAL_RE = new RegExp(
    [
        '(?:值得(?:一看|一试|收藏|直接冲|入手|推荐|期待)|老司机(?:推荐|必备|一致好评)|口碑(?:极佳|炸裂|很好|不错|一致推荐)|强烈推荐|一致好评|诚意满满|实用度?[极很超]?高)',
        '(?:节奏(?:紧凑|很稳|很快|极佳|不拖沓|明快)|毫不拖沓|全程高能|无冷场)',
        '(?:演技(?:在线|自然|出色|炸裂|极佳|到位)|颜值(?:在线|很高|极高|爆表|惊艳)|身材(?:绝佳|极品|火辣|完美|匀称|极好)|颜值身材双在线|配合默契|互动自然|反差感(?:很)?强|代入感(?:很)?强)',
        '(?:画面(?:清晰|精致)|收音(?:清晰|细节)|无明显雷点|无雷点|暂无明显雷点|无删减|步兵|无码|值得冲)',
        '(?:(?:超长|连续|多次)?高潮(?:迭起)?|潮吹|喷水|内射|中出|颜射|口爆|深喉(?:口交)?|口交|舔阴|舔穴|骑乘位?|女上位|后入|侧入|传教士|火车便当|足交|乳交|舌吻|强吻)',
        '(?:黑丝|白丝|丝袜|网袜|高跟(?:鞋)?|制服|OL|女仆|旗袍|水手服|NTR\\s*冲突|当面偷情)',
        '(?:值得看|推薦|口碑極佳|節奏緊湊|無明顯雷點|無碼|黑絲|白絲|顏射|內射|高潮迭起|騎乘位?|後入)',
        '(?:おすすめ|神回|高評価|無修正|パイズリ|中出し|顔射|潮吹き)',
        '(?:must-watch|worth watching|highly recommended|no major flaws|great chemistry|great pacing)',
        '(?:\\b(?:\\d{1,2}:)?\\d{1,2}:\\d{2}(?:\\s*[–\\-~]\\s*(?:\\d{1,2}:)?\\d{1,2}:\\d{2})?\\b)'
    ].join('|'),
    'gi'
);

const JAV_REASSURANCE_RE = /(?:暂无明显雷点|无明显雷点|无雷点|无删减|无码|暫無明顯雷點|無明顯雷點|no major flaws|問題なし)/gi;

/**
 * 解析 AI 简报中的正向高价值信息片段（优先解析配对 `**...**` 加粗标签，再对正向关键词自动补充加粗区间；避坑行仅对确认为“无雷点”的正面结论加粗）
 * @param {string} rawText
 * @param {{ mode?: 'positive'|'warning', maxAutoHighlights?: number }} [options]
 * @returns {Array<{ text: string, bold: boolean }>}
 */
export function parseAiPositiveHighlightSegments(rawText, { mode = 'positive', maxAutoHighlights = 5 } = {}) {
    const src = String(rawText || '');
    if (!src) return [];

    // 1. 提取配对 **...**（避免漏配对残留裸 ** 破坏展示）
    const explicitParts = [];
    const mdRe = /\*\*([^*\n]{1,42})\*\*/g;
    let cursor = 0;
    let match;
    let explicitBoldCount = 0;
    while ((match = mdRe.exec(src)) !== null) {
        if (match.index > cursor) {
            explicitParts.push({ text: src.slice(cursor, match.index).replace(/\*\*/g, ''), bold: false });
        }
        const inner = String(match[1] || '').replace(/\*\*/g, '');
        if (inner) {
            const keepBold = mode === 'positive' || JAV_REASSURANCE_RE.test(inner);
            JAV_REASSURANCE_RE.lastIndex = 0;
            explicitParts.push({ text: inner, bold: keepBold });
            if (keepBold) explicitBoldCount += 1;
        }
        cursor = mdRe.lastIndex;
    }
    if (cursor < src.length) {
        explicitParts.push({ text: src.slice(cursor).replace(/\*\*/g, ''), bold: false });
    }

    const pattern = mode === 'warning' ? JAV_REASSURANCE_RE : JAV_POSITIVE_SIGNAL_RE;
    const out = [];
    let totalBold = explicitBoldCount;

    for (const part of explicitParts) {
        if (!part.text) continue;
        if (part.bold || totalBold >= maxAutoHighlights) {
            out.push(part);
            continue;
        }
        pattern.lastIndex = 0;
        let last = 0;
        let m;
        while ((m = pattern.exec(part.text)) !== null) {
            if (totalBold >= maxAutoHighlights) break;
            const tok = m[0];
            if (!tok) break;
            if (m.index > last) {
                out.push({ text: part.text.slice(last, m.index), bold: false });
            }
            out.push({ text: tok, bold: true });
            totalBold += 1;
            last = m.index + tok.length;
        }
        if (last < part.text.length) {
            out.push({ text: part.text.slice(last), bold: false });
        }
    }

    // 合并相邻同态分段
    const merged = [];
    for (const seg of out) {
        if (!seg.text) continue;
        const prev = merged[merged.length - 1];
        if (prev && prev.bold === seg.bold) {
            prev.text += seg.text;
        } else {
            merged.push({ ...seg });
        }
    }
    return merged;
}

function renderAiHighlightedText(containerEl, rawText, options = {}) {
    if (!containerEl) return;
    const segments = parseAiPositiveHighlightSegments(rawText, options);
    if (segments.length === 0) {
        containerEl.textContent = '';
        return;
    }
    if (segments.length === 1 && !segments[0].bold) {
        containerEl.textContent = segments[0].text;
        return;
    }
    const nodes = segments.map((seg) => {
        const el = document.createElement(seg.bold ? 'strong' : 'span');
        if (seg.bold) el.className = 'mp-ai-positive-em';
        el.textContent = seg.text;
        return el;
    });
    containerEl.replaceChildren(...nodes);
}

/**
 * 解析各种格式的评论时间为毫秒时间戳，用于跨源排序
 * @param {string} dateStr 时间字符串
 * @returns {number} 毫秒时间戳
 */
function parseCommentDate(dateStr) {
    if (!dateStr) return 0;
    const s = dateStr.trim();

    // 1. 绝对时间格式 (如: "2024-03-24 15:30:20" 或 "2024-03-24")
    if (/^\d{4}[-\/\.]\d{1,2}[-\/\.]\d{1,2}/.test(s)) {
        const d = new Date(s.replace(/-/g, '/'));
        if (!isNaN(d.getTime())) {
            return d.getTime();
        }
    }

    // 2. 相对时间格式 (如: "5天前", "2小时前", "5 days ago", "10 mins ago")
    const now = Date.now();
    const numMatch = s.match(/(\d+)/);
    if (!numMatch) {
        if (s.includes('昨天') || s.includes('yesterday')) {
            return now - 24 * 60 * 60 * 1000;
        }
        if (s.includes('前天')) {
            return now - 2 * 24 * 60 * 60 * 1000;
        }
        return 0;
    }

    const val = parseInt(numMatch[1], 10);
    if (s.includes('秒') || s.includes('second') || s.includes('sec')) {
        return now - val * 1000;
    }
    if (s.includes('分') || s.includes('minute') || s.includes('min')) {
        return now - val * 60 * 1000;
    }
    if (s.includes('小时') || s.includes('小時') || s.includes('hour') || s.includes('hr')) {
        return now - val * 60 * 60 * 1000;
    }
    if (s.includes('天') || s.includes('day') || s.includes('d')) {
        return now - val * 24 * 60 * 60 * 1000;
    }
    if (s.includes('周') || s.includes('週') || s.includes('week') || s.includes('w')) {
        return now - val * 7 * 24 * 60 * 60 * 1000;
    }
    if (s.includes('月') || s.includes('month') || s.includes('mo')) {
        return now - val * 30 * 24 * 60 * 60 * 1000;
    }
    if (s.includes('年') || s.includes('year') || s.includes('yr') || s.includes('y')) {
        return now - val * 365 * 24 * 60 * 60 * 1000;
    }

    const fallbackDate = new Date(s);
    if (!isNaN(fallbackDate.getTime())) {
        return fallbackDate.getTime();
    }
    return 0;
}

/**
 * 评论区控制面板组件 (CommentPanel)
 * 采用全屏式设计，位于视频下方（Z轴底部），与控制面板实现完美交互
 */



export class CommentPanel {
    static preloadCache = {
        videoCode: '',
        jableCommentsPromise: null,
        javlibVideoIdPromise: null,
        javlibCommentsPromise: null,
        javlibReviewsPromise: null,
        javdbMovieIdPromise: null,
        javdbCommentsPromise: null
    };

    static preload(videoCode) {
        if (!videoCode) return;

        // 读取用户设置 (与 PlayerState.loadSettings 使用相同的逐键存储方式)
        const showCommentsSection = getValue('showCommentsSection', true);
        const enabledSources = getValue('enabledCommentSources', { jable: true, javdb: true, javlibrary: false });

        if (!showCommentsSection) {
            logger.log(`[CommentPanel] 设置中未开启评论区 (showCommentsSection: false)，跳过后台预加载`);
            return;
        }

        CommentPanel.preloadCache.videoCode = videoCode;
        logger.log(`[CommentPanel] 启动后台预加载，番号: ${videoCode}`);

        // 1. 预加载 Jable 评论 (仅当开启源时)
        if (enabledSources.jable !== false) {
            let storedWorkingDomain = '';
            if (typeof GM_getValue === 'function') {
                try {
                    storedWorkingDomain = GM_getValue('mp_jable_working_domain', '');
                } catch (e) { }
            }
            let domainIndex = 0;
            if (storedWorkingDomain) {
                const idx = JABLE_DOMAINS.indexOf(storedWorkingDomain);
                if (idx !== -1) {
                    domainIndex = idx;
                }
            }
            CommentPanel.preloadCache.jableCommentsPromise = fetchJableComments(videoCode, 1, domainIndex)
                .then(res => {
                    logger.log(`[CommentPanel] 预加载 Jable 评论成功，共 ${res.comments.length} 条 (域名: ${res.domain || 'default'})`);
                    return res;
                })
                .catch(err => {
                    logger.warn(`[CommentPanel] 预加载 Jable 评论失败:`, err);
                    if (CommentPanel.preloadCache.videoCode === videoCode) {
                        CommentPanel.preloadCache.jableCommentsPromise = null;
                    }
                    throw err;
                });
        }

        // 2. 预加载 JAVLibrary ID (仅在非移动端且开启源时)
        if (!isMobile() && enabledSources.javlib !== false && enabledSources.javlibrary !== false) {
            CommentPanel.preloadCache.javlibVideoIdPromise = fetchJavLibraryVideoId(videoCode)
                .then(result => {
                    const { videoId, domain } = result;
                    logger.log(`[CommentPanel] 预加载 JAVLibrary ID 成功: ${videoId} (域名: ${domain})`);

                    // 拿到 ID 后，进一步预加载第一页的 JAVLib 评论和文章
                    CommentPanel.preloadCache.javlibCommentsPromise = fetchJavLibraryData(videoId, 'comments', 1, domain)
                        .catch(err => {
                            logger.warn('[CommentPanel] 预加载 JAVLib 评论失败:', err);
                            if (CommentPanel.preloadCache.videoCode === videoCode) {
                                CommentPanel.preloadCache.javlibCommentsPromise = null;
                            }
                            throw err;
                        });

                    CommentPanel.preloadCache.javlibReviewsPromise = fetchJavLibraryData(videoId, 'reviews', 1, domain)
                        .catch(err => {
                            logger.warn('[CommentPanel] 预加载 JAVLib 文章失败:', err);
                            if (CommentPanel.preloadCache.videoCode === videoCode) {
                                CommentPanel.preloadCache.javlibReviewsPromise = null;
                            }
                            throw err;
                        });

                    return result;
                })
                .catch(err => {
                    logger.warn(`[CommentPanel] 预加载 JAVLibrary ID 失败:`, err);
                    if (CommentPanel.preloadCache.videoCode === videoCode) {
                        CommentPanel.preloadCache.javlibVideoIdPromise = null;
                    }
                    throw err;
                });
        }

        // 3. 预加载 JavDB 短评 (仅当开启源时)
        if (enabledSources.javdb !== false) {
            CommentPanel.preloadCache.javdbMovieIdPromise = fetchJavdbMovieId(videoCode)
                .then(result => {
                    const { movieId, domain } = result;
                    logger.log(`[CommentPanel] 预加载 JavDB MovieId 成功: ${movieId} (域名: ${domain})`);
                    CommentPanel.preloadCache.javdbCommentsPromise = fetchJavdbData(movieId, 1, domain)
                        .catch(err => {
                            logger.warn('[CommentPanel] 预加载 JavDB 短评失败:', err);
                            if (CommentPanel.preloadCache.videoCode === videoCode) {
                                CommentPanel.preloadCache.javdbCommentsPromise = null;
                            }
                            throw err;
                        });
                    return result;
                })
                .catch(err => {
                    logger.warn(`[CommentPanel] 预加载 JavDB MovieId 失败:`, err);
                    if (CommentPanel.preloadCache.videoCode === videoCode) {
                        CommentPanel.preloadCache.javdbMovieIdPromise = null;
                    }
                    throw err;
                });
        }
    }

    constructor(playerCore, controlManager, uiManager = null) {
        this.playerCore = playerCore;
        this.controlManager = controlManager;
        this.uiManager = uiManager || (playerCore ? playerCore.uiManager : null);
        this.uiElements = playerCore?.uiElements || controlManager?.uiElements;
        this.targetVideo = playerCore?.targetVideo;
        this.loopManager = null;
        this.codePreview = new CommentCodePreview(this);

        this.videoCode = '';
        this.comments = [];          // 所有采集的原始评论数据（向下兼容）
        this.filteredComments = [];  // 经过过滤后的评论数据（向下兼容）
        this.renderedCommentIds = new Set(); // 追踪已渲染的评论ID以实现新加载高亮
        this.expandedCommentIds = new Set(); // 追踪已手动展开全文的评论ID，杜绝新评论加载时折叠
        this.totalCount = 0;         // 评论总数
        this.currentPage = 1;
        this.hasMore = false;
        this.filterSpam = true;      // 是否过滤灌水 (默认开启)
        this.isLoading = false;

        // 站点登录状态缓存 (siteKey -> boolean)
        this.siteLoginStates = {
            JABLE: null
        };

        // === 统一多源数据管理 (Jable, JAVLibrary, JavDB) ===
        this.sites = {
            jable: {
                key: 'jable',
                name: 'Jable.tv',
                status: 'loading',
                comments: [],
                filteredComments: [],
                totalCount: 0,
                hasMore: false,
                currentPage: 1,
                collectedPages: new Set(),
                collapsed: localStorage.getItem('tm-comment-jable-collapsed') === 'true',
                loading: false,
                unreachable: false,
                workingDomain: ''
            },
            javlib: {
                key: 'javlib',
                name: 'JAVLibrary',
                status: 'loading',
                comments: [],
                filteredComments: [],
                totalCount: 0,
                hasMore: false,
                currentPage: 1,
                collectedPages: new Set(),
                collapsed: localStorage.getItem('tm-comment-javlib-collapsed') === 'true',
                loading: false,
                unreachable: false,
                workingDomain: '',
                videoId: ''
            },
            javdb: {
                key: 'javdb',
                name: 'JavDB',
                status: 'loading',
                comments: [],
                filteredComments: [],
                totalCount: 0,
                hasMore: false,
                currentPage: 1,
                collectedPages: new Set(),
                collapsed: localStorage.getItem('tm-comment-javdb-collapsed') === 'true',
                loading: false,
                unreachable: false,
                movieId: '',
                workingDomain: ''
            }
        };

        // 向下兼容：为原有散落属性定义 Getter/Setter 映射
        const bindSiteProp = (legacyProp, siteKey, propKey) => {
            Object.defineProperty(this, legacyProp, {
                get: () => this.sites[siteKey][propKey],
                set: (v) => { this.sites[siteKey][propKey] = v; },
                configurable: true,
                enumerable: true
            });
        };
        ['jable', 'javlib', 'javdb'].forEach(key => {
            bindSiteProp(`${key}Status`, key, 'status');
            bindSiteProp(`${key}Comments`, key, 'comments');
            bindSiteProp(`filtered${key.charAt(0).toUpperCase() + key.slice(1)}Comments`, key, 'filteredComments');
            bindSiteProp(`${key}TotalCount`, key, 'totalCount');
            bindSiteProp(`${key}HasMore`, key, 'hasMore');
            bindSiteProp(`${key}CurrentPage`, key, 'currentPage');
            bindSiteProp(`${key}Collapsed`, key, 'collapsed');
            bindSiteProp(`${key}Loading`, key, 'loading');
            bindSiteProp(`${key}Unreachable`, key, 'unreachable');
            bindSiteProp(`${key}WorkingDomain`, key, 'workingDomain');
        });
        bindSiteProp('javlibVideoId', 'javlib', 'videoId');
        bindSiteProp('javdbMovieId', 'javdb', 'movieId');

        // JAVLibrary / Jable 额外状态
        this.jableVideoExists = null;
        this.jableFailedDomain = '';
        this.javlibVideoExists = null;
        this.javlibCfShield = false; // JAVLibrary Cloudflare 盾牌是否被触发
        this.javlibFailedDomain = '';
        this.javlibVerificationTab = null;      // 验证标签页句柄
        this.javlibVerifiedListenerId = null;   // 全局值监听器 ID
        this.javlibVerificationTimeout = null;  // 超时定时器
        this.javlibAutoVerifyAttempted = false; // 是否已尝试自动验证
        this.javlibVerifyingStatus = '';        // JAVLibrary 验证状态 ('verifying' | 'manual' | '')

        // DOM 元素引用
        this.commentsPanel = null;
        this.commentsList = null;
        this.loadingElement = null;
        this.errorElement = null;

        this.composer = new CommentComposer(this);

        // 现代无框流式分段与高能过滤状态 (Direction B: Linear Minimalist Thread)
        this.activeCommentSource = localStorage.getItem('mp_active_comment_source') || 'jable';
        this._userSelectedCommentSource = null;
        this._isCardSwipeDragging = false;
        this._isCardSwipeAnimating = false;
        this._pendingRenderAfterSwipe = false;
        this._cardSwipeAnimTimer = null;
        this.isHighlightFilterActive = false;
        this.commentNavBar = null;
        this.commentTabStrip = null;
        this.commentFilterPill = null;
        this.aiBriefBtn = null;
        this.aiBriefCard = null;
        this._aiBriefLoading = false;
        this._aiBriefData = null;
        this._aiBriefError = '';
        this._aiBriefUnread = false;
        this._pendingAiSubtitleUpgrade = '';
        this._autoAiAttemptedCodes = new Set();
        this._inFlightSitePagePromises = new Map();
        this._allCommentsDrainPromise = null;
        this._allCommentsDrainCode = '';

        // 延迟后台域名探测，避免在 UI 挂载的关键帧争抢网络和主线程微任务
        if (typeof window.requestIdleCallback === 'function') {
            window.requestIdleCallback(() => this.detectReachability(), { timeout: 4000 });
        } else {
            setTimeout(() => this.detectReachability(), 600);
        }

        // 初始化事件委托
        this.initDelegatedEvents();

        if (this.targetVideo) {
            this.handleMetadataLoadedBound = () => this.reprocessComments();
            this.targetVideo.addEventListener('loadedmetadata', this.handleMetadataLoadedBound);
            if (this.targetVideo.readyState >= 1) {
                setTimeout(() => this.reprocessComments(), 100);
            }
        }
    }

    get selectedTagIds() {
        return this.composer.selectedTagIds;
    }
    set selectedTagIds(v) {
        this.composer.selectedTagIds = v;
    }
    get commentInput() {
        return this.composer.commentInput;
    }
    set commentInput(v) {
        this.composer.commentInput = v;
    }
    get tagSelectModal() {
        return this.composer.tagSelectModal;
    }
    set tagSelectModal(v) {
        this.composer.tagSelectModal = v;
    }
    get tagSelectList() {
        return this.composer.tagSelectList;
    }
    set tagSelectList(v) {
        this.composer.tagSelectList = v;
    }

    setUiManager(uiManager) {
        this.uiManager = uiManager;
    }

    /**
     * 后台预检测 Jable 与 JAVLibrary 的网络可达性
     * 注意：检测结果仅作 UI 提示参考，不阻断实际请求（fetchXxx 有自己的域名轮询兜底）
     */
    async detectReachability() {
        try {
            const [jableOk, javlibOk, javdbOk] = await Promise.all([
                checkSiteReachability('JABLE'),
                checkSiteReachability('JAVLIBRARY'),
                checkSiteReachability('JAVDB')
            ]);

            this.jableUnreachable = !jableOk;
            this.javlibUnreachable = !javlibOk;
            this.javdbUnreachable = !javdbOk;

            console.log(`[CommentPanel] 网络预检测可达性（仅参考）：Jable.tv = ${jableOk ? '在线' : '离线/阻断'}, JAVLibrary = ${javlibOk ? '在线' : '离线/阻断'}, JavDB = ${javdbOk ? '在线' : '离线/阻断'}`);
        } catch (e) {
            console.error('[CommentPanel] 可达性检测出错:', e);
        }
    }

    setDimmed(dimmed) {
        if (!this.commentsPanel) return;
        const handleContainer = this.uiElements?.handleContainer || document.querySelector('.tm-handle-container');
        if (dimmed) {
            this.commentsPanel.classList.add('is-dimmed');
            if (handleContainer) handleContainer.classList.add('is-dimmed');
        } else {
            this.commentsPanel.classList.remove('is-dimmed');
            if (handleContainer) handleContainer.classList.remove('is-dimmed');
        }
    }

    applySettingsState() {
        const state = this.playerCore?.options?.playerState;
        if (!state) return;
        this.updateDebugMode(state.settings.debugMode ?? false);
        this.updateCommentsVisibility(state.settings.showCommentsSection ?? true);
    }

    updateDebugMode(debugMode) {
        if (!this.commentsPanel) return;
        const reportBtns = this.commentsPanel.querySelectorAll('.jc-report-btn');
        reportBtns.forEach(btn => {
            btn.classList.toggle('is-hidden', !debugMode);
        });
        // 当 debugMode 改变时重新计算数字过滤
        this.applyFilter();
        this.renderCommentsList();
    }

    updateDebugFilterHasNumbers(enabled) {
        this.applyFilter();
        this.renderCommentsList();
    }

    updateCommentsVisibility(showCommentsSection) {
        if (!this.commentsPanel) return;
        const state = this.playerCore?.options?.playerState;
        const playerContainer = this.commentsPanel.closest('.tm-player-container') || this.playerCore?.uiElements?.playerContainer;
        const uiManager = this.playerCore?.uiManager;

        if (playerContainer) {
            this.commentsPanel.classList.toggle('is-hidden', !showCommentsSection);
            if (!showCommentsSection) {
                playerContainer.classList.add('tm-sidebar-hidden');
            } else if (!state?.settings?.sidebarHidden) {
                playerContainer.classList.remove('tm-sidebar-hidden');
            }
        }

        if (uiManager && typeof uiManager.updateSidebarButtonsVisibility === 'function') {
            uiManager.updateSidebarButtonsVisibility();
        }

        this.updateCommentSources();
    }

    /**
     * 获取当前系统或设置中启用的评论源列表
     * @returns {Array<{key: string, label: string}>}
     */
    getEnabledCommentSources() {
        const state = this.playerCore?.options?.playerState || this.playerCore?.playerState;
        const enabledSources = state?.settings?.enabledCommentSources || { jable: true, javdb: true, javlibrary: false };
        const allSources = [
            { key: 'jable', label: 'Jable' },
            { key: 'javdb', label: 'JavDB' },
            { key: 'javlib', label: 'JAVLib' }
        ];

        const enabled = allSources.filter(src => {
            if (src.key === 'javlib') {
                return enabledSources.javlib !== false && enabledSources.javlibrary !== false;
            }
            return enabledSources[src.key] !== false;
        });

        return enabled.length > 0 ? enabled : [{ key: 'jable', label: 'Jable' }];
    }

    /** 获取包含 "-1 屏" AI 简报与多站点评论的同级视图顺序列表 */
    getViewSources() {
        const commentSources = this.getEnabledCommentSources();
        if (LlmService.isFeatureEnabled('featureCommentBrief')) {
            return [{ key: 'ai', label: __('commentAiBrief') || 'AI 简报', isAiScreen: true }, ...commentSources];
        }
        return commentSources;
    }

    /**
     * 根据设置中的 enabledCommentSources 动态控制各个站点 section 的显隐与自动抓取
     */
    updateCommentSources() {
        const enabledSourcesList = this.getEnabledCommentSources();
        const enabledKeys = new Set(enabledSourcesList.map(s => s.key));

        ['jable', 'javlib', 'javdb'].forEach(siteKey => {
            const isEnabled = enabledKeys.has(siteKey);

            const sectionEl = this.commentsList?.querySelector(`#tm-comment-section-${siteKey}`);
            if (sectionEl) {
                if (!isEnabled) {
                    sectionEl.style.display = 'none';
                    sectionEl.classList.add('is-hidden-source');
                } else {
                    sectionEl.style.display = '';
                }
            }

            // 如果该站点被开启且尚未抓取过评论，自动触发抓取
            if (isEnabled && this.sites[siteKey]?.comments?.length === 0 && this.sites[siteKey]?.status !== 'loading' && this.sites[siteKey]?.status !== 'loaded') {
                this.loadSiteComments(siteKey, 1);
            }
        });

        // 动态同步 Tab 栏与激活视图
        this.updateTabBar();
        this.syncActiveSourceView();
        this.updateCommentsCount();
    }

    /**
     * 初始化全局事件委托，处理时间跳转与番号搜索
     */
    initDelegatedEvents() {
        if (!this.uiElements || !this.uiElements.playerContainer) return;

        // 移动端长按手势与防误触状态变量
        let longPressTimer = null;
        let touchStartX = 0;
        let touchStartY = 0;
        let currentLink = null;
        let isLongPressTriggered = false;

        const clearLongPress = () => {
            if (longPressTimer) {
                clearTimeout(longPressTimer);
                longPressTimer = null;
            }
            currentLink = null;
        };

        this.uiElements.playerContainer.addEventListener('click', (e) => {
            const saveAllBtn = e.target.closest(".jc-save-all-btn");
            const reportBtn = e.target.closest(".jc-report-btn");

            if (saveAllBtn) {
                e.preventDefault();
                e.stopPropagation();
                const commentId = saveAllBtn.getAttribute("data-comment-id");
                const comment = this.findCommentById(commentId);
                if (comment && Array.isArray(comment.timestamps) && comment.timestamps.length > 0) {
                    const lm = this.getLoopManager();
                    if (lm) {
                        comment.timestamps.forEach(ts => {
                            lm.addTabFromTime(ts.seconds, comment.rawText ? comment.rawText.slice(0, 30) : (comment.text || "").slice(0, 30));
                        });
                        Toast(_f('commentTimestampsSaved', { n: comment.timestamps.length }), 2000, "success");
                    }
                    const shadow = this.playerCore?.uiManager?.shadowRoot || document.querySelector('miss-player-root')?.shadowRoot;
                    const container = shadow?.querySelector('.tm-player-container');
                    if (container && (container.scrollTop !== 0 || container.scrollLeft !== 0)) {
                        container.scrollTop = 0;
                        container.scrollLeft = 0;
                    }
                    if (window.scrollY !== 0 || window.scrollX !== 0) {
                        window.scrollTo(0, 0);
                    }
                }
                return;
            }

            if (reportBtn) {
                e.stopPropagation();
                const commentId = reportBtn.getAttribute('data-comment-id');
                const card = reportBtn.closest('.jc-stream-row, .jc-card');
                const cardId = card ? card.getAttribute('data-id') : null;
                let comment = this.findCommentById(commentId) || (cardId ? this.findCommentById(cardId) : null);
                if (!comment && card) {
                    const textEl = card.querySelector('.jc-body-text-content') || card.querySelector('.jc-body-text');
                    const userEl = card.querySelector('.jc-u');
                    comment = {
                        id: commentId || cardId || 'unknown',
                        user: userEl ? userEl.textContent.trim() : '匿名',
                        rawText: textEl ? textEl.textContent.trim() : '',
                        text: textEl ? textEl.textContent.trim() : ''
                    };
                }
                if (comment) {
                    this._showCommentReportModal(comment);
                }
                return;
            }

            const starBtn = e.target.closest('.jc-time-star-btn');
            const countdownBtn = e.target.closest('.jc-countdown-btn');
            const timeLink = e.target.closest('.jc-time-link');
            const codeLink = e.target.closest('.jc-code-link');
            const retryBtn = e.target.closest('.tm-comment-retry-btn');
            const toggleExpandBtn = e.target.closest('.jc-toggle-expand-btn');

            // 1. 点击胶囊内嵌右侧五角星收藏按钮：触发控制面板草稿，同时跳转播放进度
            if (starBtn) {
                e.stopPropagation();
                e.preventDefault();
                const link = starBtn.closest('.jc-time-link');
                if (link) {
                    if (link._starHideTimer) {
                        clearTimeout(link._starHideTimer);
                        link._starHideTimer = null;
                    }
                    const secsAttr = link.getAttribute('data-secs');
                    if (secsAttr) {
                        let secs;
                        try {
                            secs = JSON.parse(secsAttr);
                        } catch (_) {
                            secs = parseFloat(secsAttr);
                        }
                        this.handleStarClick(secs, link);
                    }
                }
                return;
            }

            // 2. 点击时序换算按钮：双向换算正向播放时间
            if (countdownBtn) {
                e.stopPropagation();
                e.preventDefault();
                const card = countdownBtn.closest('.jc-stream-row, .jc-card');
                const commentId = card ? card.getAttribute('data-id') : null;
                if (commentId) {
                    this.toggleCommentCountdown(commentId, card, countdownBtn);
                }
                return;
            }

            // 3. 点击时间胶囊本身（文字区域）：仅跳转对应时间播放，绝不添加草稿胶囊
            if (timeLink) {
                // 若本次点击是由移动端番号长按松手触发的，坚决拦截，不触发播放跳转
                if (isLongPressTriggered) {
                    e.stopPropagation();
                    e.preventDefault();
                    isLongPressTriggered = false;
                    return;
                }
                e.stopPropagation();
                const secsAttr = timeLink.getAttribute('data-secs');
                if (secsAttr) {
                    try {
                        const secs = JSON.parse(secsAttr);
                        this.handleTimeClick(secs, timeLink);
                    } catch (err) {
                        const secs = parseFloat(secsAttr);
                        this.handleTimeClick(secs, timeLink);
                    }
                }
                return;
            }

            if (codeLink) {
                if (isLongPressTriggered) {
                    e.stopPropagation();
                    e.preventDefault();
                    isLongPressTriggered = false;
                    return;
                }
                e.stopPropagation();
                if (this._codePreviewHoverTimer) {
                    clearTimeout(this._codePreviewHoverTimer);
                    this._codePreviewHoverTimer = null;
                }
                const code = codeLink.getAttribute('data-code');
                if (code) {
                    this.handleCodeClick(code, codeLink);
                }
            } else if (retryBtn) {
                e.stopPropagation();
                this.handleRetry();
            }
        });

        // 监听控制栏标签变动事件，实时刷新评论区已收藏实心金星 (★)、AI 简报导入态及发评栏高光计数徽标
        this._onTabsUpdatedBound = () => {
            this.updateFavoriteBadges();
            this._syncAiBriefImportStates?.();
            if (this.composer && typeof this.composer.updateTagButtonBadge === 'function') {
                this.composer.updateTagButtonBadge();
            }
        };
        window.addEventListener('mp_tabs_updated', this._onTabsUpdatedBound);

        // 移动端长按番号链接预览 (400ms 长按触发)
        this.uiElements.playerContainer.addEventListener('touchstart', (e) => {
            const codeLink = e.target.closest('.jc-code-link');
            if (codeLink) {
                const touch = e.touches[0];
                touchStartX = touch.clientX;
                touchStartY = touch.clientY;
                isLongPressTriggered = false;
                clearLongPress();
                longPressTimer = setTimeout(() => {
                    isLongPressTriggered = true;
                    const code = codeLink.getAttribute('data-code');
                    if (code) {
                        this.showCodePreview(code, codeLink, { pinned: true });
                        if (window.navigator && typeof window.navigator.vibrate === 'function') {
                            window.navigator.vibrate(15);
                        }
                    }
                }, 400);
            }
        }, { passive: true });

        this.uiElements.playerContainer.addEventListener('touchmove', (e) => {
            if (!longPressTimer) return;
            const touch = e.touches[0];
            if (Math.hypot(touch.clientX - touchStartX, touch.clientY - touchStartY) > 10) {
                clearLongPress();
            }
        }, { passive: true });

        // 番号 (jc-code-link) PC 端鼠标悬停预览处理
        this.uiElements.playerContainer.addEventListener('mouseover', (e) => {
            const codeLink = e.target.closest('.jc-code-link');
            if (codeLink) {
                this.codePreview.cancelLeave();
                const code = codeLink.getAttribute('data-code');
                if (code) {
                    this._codePreviewHoverTimer = setTimeout(() => {
                        this.showCodePreview(code, codeLink);
                    }, 200);
                }
            }
        });

        this.uiElements.playerContainer.addEventListener('mouseout', (e) => {
            const codeLink = e.target.closest('.jc-code-link');
            if (codeLink) {
                if (this._codePreviewHoverTimer) {
                    clearTimeout(this._codePreviewHoverTimer);
                    this._codePreviewHoverTimer = null;
                }
                this.codePreview.scheduleLeave(250);
            }
        });

        this.uiElements.playerContainer.addEventListener('touchend', () => {
            clearLongPress();
        });

        this.uiElements.playerContainer.addEventListener('touchcancel', () => {
            clearLongPress();
            isLongPressTriggered = false;
        });
    }

    /**
     * 处理评论中时间戳点击跳转，并自动恢复显示控制面板
     * @param {number|number[]} secs - 要跳转的秒数（或范围）
     */
    /**
     * 处理点击时间戳胶囊（文字区域）：跳转播放
     * @param {number|number[]} secs - 秒数或 [start, end]
     * @param {HTMLElement|null} link - 对应的胶囊 DOM 元素
     */
    handleTimeClick(secs, link = null) {
        let targetSecs = secs;
        let isRange = false;
        if (Array.isArray(secs)) {
            targetSecs = secs[0]; // 范围类型跳转到起点
            isRange = true;
        }

        // 遥测上报：点击时间戳跳转
        try {
            telemetry.trackTimestampClick({
                secs,
                avcode: this.videoCode || '',
                source: 'comment'
            });
        } catch (_) {}

        if (this.targetVideo) {
            this.playerCore?.cancelInitialSeekGuard?.();
            if (this.playerCore) this.playerCore.userPauseIntent = false;
            if (this.controlManager?.playbackController) this.controlManager.playbackController._userPauseIntent = false;
            this.targetVideo.currentTime = targetSecs;
            this.targetVideo.play().catch(() => { });

            const isFavorited = link ? link.classList.contains('is-favorited') : false;
            const favSuffix = isFavorited ? ' (已在片段列表中)' : '';

            const toastMsg = isRange && secs.length >= 2
                ? `已跳转至区间 ${formatSeconds(secs[0])} ~ ${formatSeconds(secs[1])}${favSuffix}`
                : `已跳转至 ${formatSeconds(targetSecs)}${favSuffix}`;
            Toast(toastMsg, 2000, 'info');

            // 若属于时间区间且 LoopManager 可用，同步设置 AB 循环区间
            const lm = this.getLoopManager();
            if (isRange && secs.length >= 2 && lm && typeof lm.setLoopRange === 'function') {
                lm.setLoopRange(secs[0], secs[1]);
            }

            // 点击时间戳时，恢复显示控制面板
            if (this.uiManager) {
                this.uiManager.showControls();
            }

            // 触发时间跳转的视觉提示
            if (this.controlManager && typeof this.controlManager.showJumpHint === 'function') {
                this.controlManager.showJumpHint(targetSecs);
            }
        }
    }

    /**
     * 处理点击胶囊内部右侧五角星收藏按钮：
     * 需求：免长按直接收藏；若已收藏则提示；未收藏则正式入库并落盘
     * @param {number|number[]} secs - 秒数或 [start, end]
     * @param {HTMLElement} link - 对应的时间胶囊元素
     */
    handleStarClick(secs, link) {
        const lm = this.getLoopManager();
        const isFavorited = link ? link.classList.contains('is-favorited') : false;
        const targetSecs = Array.isArray(secs) ? secs[0] : secs;

        // 1. 触觉反馈 (Taptic Feedback)
        if (typeof window !== 'undefined' && window.navigator && typeof window.navigator.vibrate === 'function') {
            window.navigator.vibrate(isFavorited ? [10, 30, 10] : 15);
        }

        // 2. 同时跳转播放进度
        if (this.targetVideo && typeof targetSecs === 'number' && !isNaN(targetSecs)) {
            this.playerCore?.cancelInitialSeekGuard?.();
            if (this.playerCore) this.playerCore.userPauseIntent = false;
            if (this.controlManager?.playbackController) this.controlManager.playbackController._userPauseIntent = false;
            this.targetVideo.currentTime = targetSecs;
            this.targetVideo.play().catch(() => {});
            if (this.controlManager && typeof this.controlManager.showJumpHint === 'function') {
                this.controlManager.showJumpHint(targetSecs);
            }
        }

        // 3. 恢复显示控制面板
        if (this.uiManager) {
            this.uiManager.showControls();
        }

        // 4. 已收藏状态点击反馈
        if (isFavorited) {
            Toast(__('commentTimeInListToast'), 1500, 'info');
            return;
        }

        // 5. 未收藏：提取卡片评论文本作为高光备注，优先正式入库落盘
        const card = link ? link.closest('.jc-stream-row, .jc-card') : null;
        let commentExcerpt = '';
        if (card) {
            const bodyContent = card.querySelector('.jc-body-text-content') || card.querySelector('.jc-body-text');
            if (bodyContent) {
                commentExcerpt = (bodyContent.innerText || bodyContent.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 40);
            }
        }

        if (lm && typeof lm.addTabFromTime === 'function') {
            lm.addTabFromTime(secs, commentExcerpt);
        } else if (lm && typeof lm.setDraftTabFromTime === 'function') {
            lm.setDraftTabFromTime(secs);
        }

        // 乐观 UI 变色：立即点亮当前胶囊
        if (link) {
            link.classList.add('is-favorited');
            const starBtn = link.querySelector('.jc-time-star-btn');
            if (starBtn) {
                starBtn.title = __('commentTimeInListTitle');
            }
        }

        const isRange = Array.isArray(secs) && secs.length >= 2;
        const toastMsg = isRange
            ? _f('commentSavedRangeToast', { start: formatSeconds(secs[0]), end: formatSeconds(secs[1]) })
            : _f('commentSavedPointToast', { time: formatSeconds(targetSecs) });
        Toast(toastMsg, 2000, 'success');
    }

    /**
     * 切换某条评论的时间倒数状态并实时换算更新卡片（需求 3）
     * @param {string|number} commentId 
     * @param {HTMLElement} card 
     * @param {HTMLElement} btn 
     */
    toggleCommentCountdown(commentId, card, btn) {
        const comment = this.findCommentById(commentId);
        if (!comment) return;

        const duration = (this.targetVideo && this.targetVideo.duration && !isNaN(this.targetVideo.duration))
            ? this.targetVideo.duration
            : 10800;

        // 切换倒数应用状态（记录手动干预，防止自动识别反复覆盖）
        comment._userToggledCountdown = true;
        comment.countdownApplied = !comment.countdownApplied;

        // 重新计算并换算时间戳
        comment.timestamps = applyCommentCountdown(comment.timestamps, duration, comment.countdownApplied);

        // 重新生成高亮 HTML
        comment.textHtml = highlightCommentText(comment.rawText || comment.text, comment.timestamps, comment.avcodes || [], { contextPrefix: this.videoCode });

        // 局部更新卡片 DOM 文本内容
        const bodyContent = card.querySelector('.jc-body-text-content');
        const bodyText = card.querySelector('.jc-body-text');
        if (bodyContent) {
            bodyContent.innerHTML = comment.textHtml;
        } else if (bodyText) {
            const expandBtn = bodyText.querySelector('.jc-toggle-expand-btn');
            if (expandBtn) {
                bodyText.innerHTML = `<div class="jc-body-text-content">${comment.textHtml}</div><button class="jc-toggle-expand-btn">${expandBtn.textContent}</button>`;
            } else {
                bodyText.innerHTML = comment.textHtml;
            }
        }

        // 更新按钮文案、样式与 title
        if (btn) {
            const isConverted = Boolean(comment.countdownApplied);
            btn.classList.toggle('jc-countdown-btn--active', isConverted);
            btn.textContent = isConverted 
                ? (__('commentCountdownReverted') || '显示倒数') 
                : (__('commentCountdownConvert') || '转为正序');
            btn.title = isConverted 
                ? '当前已换算为实际播放时间，点击恢复显示原始倒数' 
                : '若评论内容为剩余倒数时间，点击换算为实际播放时间';
        }

        const toastMsg = comment.countdownApplied ? '已换算为实际播放时间' : '已恢复显示原始倒数';
        Toast(toastMsg, 1500, 'info');

        // 收集用户手动微调倒数时间样本 (Ground Truth)
        CommentDebugCollector.recordCountdownAdjustment(this.videoCode, comment, duration);
    }

    /**
     * 查找各站点存储的评论对象
     * @param {string|number} commentId 
     * @returns {Object|null}
     */
    findCommentById(commentId) {
        if (!commentId && commentId !== 0) return null;
        const targetId = String(commentId).trim();
        for (const siteKey of Object.keys(this.sites)) {
            const site = this.sites[siteKey];
            if (site && Array.isArray(site.comments)) {
                const found = site.comments.find(c => c && (String(c.id) === targetId || String(c.site_comment_id) === targetId));
                if (found) return found;
            }
        }
        const all = [...(this.filteredJableComments || []), ...(this.filteredJavlibComments || []), ...(this.filteredJavdbComments || []), ...(this.comments || [])];
        return all.find(c => c && (String(c.id) === targetId || String(c.site_comment_id) === targetId)) || null;
    }


    _restoreSitesFromCache(cached) {
        if (!cached || !cached.sites) return 0;
        let restoredCount = 0;
        for (const siteKey of Object.keys(this.sites)) {
            const cachedSite = cached.sites[siteKey];
            const targetSite = this.sites[siteKey];
            if (cachedSite && Array.isArray(cachedSite.comments) && cachedSite.comments.length > 0) {
                targetSite.comments = [...cachedSite.comments];
                targetSite.totalCount = cachedSite.totalCount || cachedSite.comments.length;
                targetSite.hasMore = cachedSite.hasMore;
                targetSite.currentPage = cachedSite.currentPage || 1;
                targetSite.collectedPages = new Set(cachedSite.collectedPages || [1]);
                targetSite.status = cachedSite.status || 'loaded';
                if (cachedSite.workingDomain) targetSite.workingDomain = cachedSite.workingDomain;
                if (cachedSite.videoId) targetSite.videoId = cachedSite.videoId;
                if (cachedSite.movieId) targetSite.movieId = cachedSite.movieId;
                restoredCount += cachedSite.comments.length;
            }
        }
        if (restoredCount > 0) {
            const movedCount = this._normalizeSiteBuckets();
            if (movedCount > 0) {
                logger.log(`[CommentPanel] 本地缓存跨站点串源自愈：已归位 ${movedCount} 条评论`);
            }
        }
        return restoredCount;
    }

    _autoExpandBestSection() {
        if (this.filteredJableComments.length === 0) {
            if (this.filteredJavdbComments.length > 0) {
                this.jableCollapsed = true;
                this.javdbCollapsed = false;
                this.javlibCollapsed = true;
            } else if (this.filteredJavlibComments.length > 0) {
                this.jableCollapsed = true;
                this.javdbCollapsed = true;
                this.javlibCollapsed = false;
            }
        }
        this.ensureAtLeastOneSectionExpanded();
    }

    async loadComments(page = 1, forceRefresh = false) {
        if (!this.videoCode) return;
        const requestVideoCode = this.videoCode;
        this.isLoading = true;

        if (page === 1 && !forceRefresh) {
            // 第 1 优先级：同步 L1 内存缓存 0ms 命中
            let cached = CommentCacheManager.hasValidCache(requestVideoCode)
                ? CommentCacheManager.get(requestVideoCode)
                : null;
            // 第 2 优先级：冷启动异步读取 IndexedDB 本地持久化缓存 (1~5ms，避免重复全量抓取)
            if (!cached) {
                try {
                    cached = await CommentCacheManager.getAsync(requestVideoCode);
                } catch (_) {}
                if (this.videoCode !== requestVideoCode) return;
            }
            const restoredCount = this._restoreSitesFromCache(cached);
            if (restoredCount > 0) {
                logger.log(`[CommentPanel] 命中本地评论缓存 (${requestVideoCode})，直接恢复 ${restoredCount} 条评论展示，跳过重复网络请求。`);
                DebugLogPanel.addLog(`[本地缓存] ${requestVideoCode}: 瞬时恢复 ${restoredCount} 条评论 (零网络请求)`, 'success');
                if (AiDebugLogger.isEnabled()) {
                    AiDebugLogger.recordCommentsState(requestVideoCode, 'initialLoad', {
                        fromCache: true,
                        restoredCount,
                        totalLoaded: this._collectAllLoadedComments().length
                    });
                }
                this.isLoading = false;
                this.applyFilter();
                this._autoExpandBestSection();
                this.renderCommentsList();
                this.updateCommentsCount();
                this.updateTabBar();
                this._maybeAutoGenerateOnPlayerEnter();
                // 缓存恢复但仍有 hasMore 的源站（未开启 AI 简报时保留前 3 页轻补拉；开启后由 _maybeAutoGenerateOnPlayerEnter 统一全量补完）
                if (!LlmService.isFeatureEnabled('featureCommentBrief')) {
                    for (const sKey of ['javdb', 'jable']) {
                        const st = this.sites[sKey];
                        if (st && st.hasMore && (st.currentPage || 1) < 3 && !st.loading && !st.collectedPages?.has((st.currentPage || 1) + 1)) {
                            setTimeout(() => {
                                if (this.videoCode === requestVideoCode && !st.loading) {
                                    this.loadSiteComments(sKey, (st.currentPage || 1) + 1);
                                }
                            }, 450);
                        }
                    }
                }
                return;
            }
        }

        const loadStartedAt = Date.now();

        if (page === 1) {
            this.currentPage = 1;
            this.renderedCommentIds.clear(); // 刷新/首次加载时清空，防止第一页评论全部闪烁
            this._aiBriefData = null;
            this._aiBriefError = '';
            this._aiBriefUnread = false;
            this._pendingAiSubtitleUpgrade = '';
            this._allCommentsDrainPromise = null;
            this._allCommentsDrainCode = '';
            if (this.activeCommentSource === 'ai') {
                this.activeCommentSource = this.getEnabledCommentSources()[0]?.key || 'jable';
            }

            if (forceRefresh) {
                for (const siteKey of Object.keys(this.sites)) {
                    const site = this.sites[siteKey];
                    site.comments = [];
                    site.filteredComments = [];
                    site.totalCount = 0;
                    site.hasMore = false;
                    site.collectedPages = new Set();
                    site.status = 'loading';
                }
            }

            // 立即初始化渲染各分区的 Header 与骨架状态，绝不阻塞等待任何远端请求
            this.ensureAtLeastOneSectionExpanded();
            this.renderCommentsList();

            // 根据设置中的 enabledCommentSources 三路并发竞速：Supabase 云端 + WebDAV 独立文件 + 源站实时采集
            const state = this.playerCore?.options?.playerState;
            const enabledSources = state?.settings?.enabledCommentSources || { jable: true, javdb: true, javlibrary: false };

            const promises = [];

            // 渠道 A：Supabase 云端聚合仓储 (非阻塞，先到先上屏)
            promises.push((async () => {
                try {
                    const remoteComments = await SupabaseService.fetchComments(requestVideoCode);
                    if (this.videoCode !== requestVideoCode) return;
                    if (remoteComments && remoteComments.length > 0) {
                        const added = this._mergeRemoteComments(remoteComments);
                        if (added > 0) {
                            this._autoExpandBestSection();
                            this.renderCommentsList();
                            this.updateCommentsCount();
                            this.updateTabBar();
                        }
                    }
                } catch (_) {}
            })());

            // 渠道 B：WebDAV 独立评论文件 (/MissPlayer/comments/[AVCODE].json，非阻塞，先到先上屏)
            promises.push((async () => {
                try {
                    const webdavConfig = SyncManager.getWebDavConfig();
                    if (WebDavClient.hasValidEndpoint(webdavConfig)) {
                        const subPath = 'comments/' + requestVideoCode.toUpperCase() + '.json';
                        const wdData = await WebDavClient.downloadBackup(webdavConfig, subPath);
                        if (this.videoCode !== requestVideoCode) return;
                        if (wdData && Array.isArray(wdData.comments) && wdData.comments.length > 0) {
                            const added = this._mergeWebdavComments(wdData.comments);
                            if (added > 0) {
                                this._autoExpandBestSection();
                                this.renderCommentsList();
                                this.updateCommentsCount();
                                this.updateTabBar();
                                DebugLogPanel.addLog('已从 WebDAV 独立文件提前加载 ' + wdData.comments.length + ' 条评论 (' + requestVideoCode + ')', 'success');
                            }
                        }
                    }
                } catch (_) {}
            })());

            // 渠道 C：启用的源站实时采集（不清空已有云端/WebDAV 预加载内容）
            if (enabledSources.jable !== false) promises.push(this.loadJableComments(1, forceRefresh));
            if (enabledSources.javlib !== false && enabledSources.javlibrary !== false) promises.push(this.loadJavlibComments(1, forceRefresh));
            if (enabledSources.javdb !== false) promises.push(this.loadJavdbComments(1, forceRefresh));

            // 避开评论抓取并发连接高峰，1.5s 后静默发起后台登录态复核
            setTimeout(() => this.updateAllSiteLoginStatuses(), 1500);

            this._initialCommentsPromise = Promise.allSettled(promises);
            try {
                await this._initialCommentsPromise;
            } finally {
                this._initialCommentsPromise = null;
            }

            if (AiDebugLogger.isEnabled()) {
                const siteBreakdown = {};
                for (const [k, s] of Object.entries(this.sites || {})) {
                    siteBreakdown[k] = {
                        status: s?.status || '',
                        count: Array.isArray(s?.comments) ? s.comments.length : 0,
                        hasMore: Boolean(s?.hasMore)
                    };
                }
                AiDebugLogger.recordCommentsState(requestVideoCode, 'initialLoad', {
                    fromCache: false,
                    durationMs: Date.now() - loadStartedAt,
                    totalLoaded: this._collectAllLoadedComments().length,
                    siteBreakdown
                });
            }

            // 自动联动展开：若排序第1位的 Jable 无评论，而排在后面的 JavDB / JAVLibrary 有评论，自动展开首个有评论的板块
            this._autoExpandBestSection();
            this.renderCommentsList();
            this.updateTabBar();
            this._maybeAutoGenerateOnPlayerEnter();
        } else {
            // 加载更多
            const promises = [];
            if (this.jableHasMore && !this.jableCollapsed) {
                promises.push(this.loadJableComments(this.jableCurrentPage + 1));
            }
            if (this.javlibHasMore && !this.javlibCollapsed) {
                promises.push(this.loadJavlibComments(this.javlibCurrentPage + 1));
            }
            if (this.javdbHasMore && !this.javdbCollapsed) {
                promises.push(this.loadJavdbComments(this.javdbCurrentPage + 1));
            }
            if (promises.length > 0) {
                await Promise.allSettled(promises);
                this.currentPage = Math.max(this.jableCurrentPage, this.javlibCurrentPage, this.javdbCurrentPage);
            }
        }

        this.isLoading = false;
    }

    async loadSiteComments(siteKey, page = 1, forceRefresh = false) {
        if (!this.videoCode) return;
        const site = this.sites[siteKey];
        if (!site) return;

        // 页码级防重：若该页码已采集过且非强制刷新，坚决不发重复网络请求
        if (!forceRefresh && site.collectedPages && site.collectedPages.has(page)) {
            logger.log(`[CommentPanel] 站点 ${siteKey} 第 ${page} 页已在本地采集集合中，跳过重复请求。`);
            site.loading = false;
            return;
        }

        const state = this.playerCore?.options?.playerState;
        const enabledSources = state?.settings?.enabledCommentSources || { jable: true, javdb: true, javlibrary: false };
        const isSiteEnabled = (siteKey === 'javlib')
            ? (enabledSources.javlib !== false && enabledSources.javlibrary !== false)
            : (enabledSources[siteKey] !== false);

        if (!isSiteEnabled) {
            logger.log(`[CommentPanel] 站点 ${siteKey} 在设置中已禁用，取消评论抓取。`);
            site.loading = false;
            return;
        }

        if (siteKey === 'javlib' && isMobile()) {
            site.loading = false;
            if (!site.comments || site.comments.length === 0) {
                site.status = 'mobile_unsupported';
                site.comments = [];
                site.filteredComments = [];
            } else {
                site.status = 'loaded';
            }
            this.applyFilter();
            this.renderCommentsList();
            this.updateCommentsCount();
            return;
        }

        const flightKey = `${this.videoCode}:${siteKey}:${page}`;
        if (!forceRefresh && this._inFlightSitePagePromises?.has(flightKey)) {
            return this._inFlightSitePagePromises.get(flightKey);
        }
        const execPromise = this._runLoadSiteComments(siteKey, site, page, forceRefresh).finally(() => {
            if (this._inFlightSitePagePromises?.get(flightKey) === execPromise) {
                this._inFlightSitePagePromises.delete(flightKey);
            }
        });
        this._inFlightSitePagePromises?.set(flightKey, execPromise);
        return execPromise;
    }

    async _runLoadSiteComments(siteKey, site, page, forceRefresh) {
        const requestVideoCode = this.videoCode;

        site.loading = true;
        if (page === 1) {
            if (forceRefresh || !site.comments || site.comments.length === 0) {
                site.status = 'loading';
                site.comments = [];
                site.filteredComments = [];
                site.totalCount = 0;
                site.hasMore = false;
            } else {
                // 已有 Supabase / WebDAV 提前展示的评论：保持加载态为已展示，绝不清空闪退
                site.status = 'loaded';
            }
            if (siteKey === 'javlib') {
                this.javlibCfShield = false;
                this.javlibFailedDomain = '';
            }
        } else {
            this.showBottomLoader(siteKey);
        }

        try {
            let res;
            if (siteKey === 'jable') {
                let jableResPromise;
                if (page === 1 && CommentPanel.preloadCache.videoCode === this.videoCode && CommentPanel.preloadCache.jableCommentsPromise) {
                    logger.log('[CommentPanel] 使用预加载的 Jable.tv 评论...');
                    jableResPromise = CommentPanel.preloadCache.jableCommentsPromise;
                } else {
                    let domainIndex = 0;
                    let storedWorkingDomain = '';
                    if (typeof GM_getValue === 'function') {
                        try { storedWorkingDomain = GM_getValue('mp_jable_working_domain', ''); } catch (e) { }
                    }
                    const defaultDomain = site.workingDomain || storedWorkingDomain;
                    if (defaultDomain) {
                        const idx = JABLE_DOMAINS.indexOf(defaultDomain);
                        if (idx !== -1) domainIndex = idx;
                    }
                    jableResPromise = fetchJableComments(this.videoCode, page, domainIndex);
                }
                res = await jableResPromise;
                this.jableVideoExists = true;
                if (res.domain) {
                    site.workingDomain = res.domain;
                    if (typeof GM_setValue === 'function') {
                        try { GM_setValue('mp_jable_working_domain', res.domain); } catch (e) { }
                    }
                }
            } else if (siteKey === 'javlib') {
                let isShadowActive = await CrossDomainBridge.checkShadowActive('JAVLIBRARY');
                if (isShadowActive) {
                    logger.log('[CommentPanel] 检测到 JAVLibrary 影子通道在线，优先通过影子协同获取数据...');
                    const shadowRes = await CrossDomainBridge.sendCommand('JAVLIBRARY', 'FETCH_JAVLIB_DATA', {
                        avcode: this.videoCode,
                        page: page
                    });
                    if (shadowRes) {
                        const { idResult, cRes, rRes } = shadowRes;
                        site.videoId = idResult.videoId;
                        site.workingDomain = idResult.domain;
                        this.javlibVideoExists = true;

                        rRes.comments.forEach(c => { c.site = 'javlib-review'; });
                        res = {
                            comments: [...cRes.comments, ...rRes.comments],
                            totalCount: cRes.totalCount + rRes.totalCount,
                            hasMore: cRes.hasMore || rRes.hasMore
                        };
                    } else {
                        logger.log('[CommentPanel] JAVLibrary 影子通道同源抓取失败，降级为跨域直连抓取...');
                    }
                }

                if (!res) {
                    let videoId = site.videoId;
                    let workingDomain = site.workingDomain;
                    if (!videoId) {
                        let idPromise;
                        if (CommentPanel.preloadCache.videoCode === this.videoCode && CommentPanel.preloadCache.javlibVideoIdPromise) {
                            logger.log('[CommentPanel] 使用预加载的 JAVLibrary ID...');
                            idPromise = CommentPanel.preloadCache.javlibVideoIdPromise;
                        } else {
                            idPromise = fetchJavLibraryVideoId(this.videoCode);
                        }
                        const result = await idPromise;
                        videoId = result.videoId;
                        workingDomain = result.domain;
                        site.videoId = videoId;
                        site.workingDomain = workingDomain;
                    }
                    const domain = workingDomain || JAVLIB_DOMAINS[0];
                    const cPromise = (page === 1 && CommentPanel.preloadCache.videoCode === this.videoCode && CommentPanel.preloadCache.javlibCommentsPromise)
                        ? CommentPanel.preloadCache.javlibCommentsPromise
                        : fetchJavLibraryData(videoId, 'comments', page, domain);

                    const rPromise = (page === 1 && CommentPanel.preloadCache.videoCode === this.videoCode && CommentPanel.preloadCache.javlibReviewsPromise)
                        ? CommentPanel.preloadCache.javlibReviewsPromise
                        : fetchJavLibraryData(videoId, 'reviews', page, domain);

                    const [cRes, rRes] = await Promise.all([
                        cPromise.catch(err => { logger.warn('[CommentPanel] 获取 JAVLibrary 评论失败:', err); throw err; }),
                        rPromise.catch(err => { logger.warn('[CommentPanel] 获取 JAVLibrary 文章失败:', err); throw err; })
                    ]);
                    rRes.comments.forEach(c => { c.site = 'javlib-review'; });
                    res = {
                        comments: [...cRes.comments, ...rRes.comments],
                        totalCount: cRes.totalCount + rRes.totalCount,
                        hasMore: cRes.hasMore || rRes.hasMore
                    };
                }
            } else if (siteKey === 'javdb') {
                let movieId = site.movieId;
                let workingDomain = site.workingDomain;
                if (!movieId) {
                    let idPromise;
                    if (CommentPanel.preloadCache.videoCode === this.videoCode && CommentPanel.preloadCache.javdbMovieIdPromise) {
                        logger.log('[CommentPanel] 使用预加载的 JavDB ID...');
                        idPromise = CommentPanel.preloadCache.javdbMovieIdPromise;
                    } else {
                        idPromise = fetchJavdbMovieId(this.videoCode);
                    }
                    const result = await idPromise;
                    movieId = result.movieId;
                    workingDomain = result.domain;
                    site.movieId = movieId;
                    site.workingDomain = workingDomain;
                }
                const domain = workingDomain || JAVDB_DOMAINS[0];
                const resPromise = (page === 1 && CommentPanel.preloadCache.videoCode === this.videoCode && CommentPanel.preloadCache.javdbCommentsPromise)
                    ? CommentPanel.preloadCache.javdbCommentsPromise
                    : fetchJavdbData(movieId, page, domain);
                res = await resPromise;
            }

            const duration = this.targetVideo ? this.targetVideo.duration : 10800;
            const processed = (res.comments || []).map((c, idx) => {
                const proc = processComment(c.text || c.rawText || '', this.videoCode, duration);
                return {
                    ...c,
                    ...proc,
                    source_site: siteKey,
                    _timestamp: parseCommentDate(c.time),
                    _originalIndex: (page - 1) * 50 + idx
                };
            });

            // 统计各平台评论总条数 (需求 2)
            const platformStats = {
                jable: this.sites.jable?.totalCount || this.sites.jable?.comments?.length || 0,
                javdb: this.sites.javdb?.totalCount || this.sites.javdb?.comments?.length || 0,
                javlib: this.sites.javlib?.totalCount || this.sites.javlib?.comments?.length || 0
            };
            platformStats.total = (platformStats.jable || 0) + (platformStats.javdb || 0) + (platformStats.javlib || 0);

            // 调试模式与 WebDAV 收集含数字或提到其他 AVCODE 的评论语料 (附带各平台总数)
            CommentDebugCollector.collectComments(this.videoCode, processed, duration, platformStats);
            // 自动同步至 Supabase 自建评论分析数据库
            const videoDuration = getVideoDurationSeconds(this.targetVideo || this.playerCore?.targetVideo);
            SupabaseService.uploadComments(this.videoCode, siteKey, processed, videoDuration);
            DebugLogPanel.addLog(`[评论采集] ${site.name} 第 ${page} 页完成 (${processed.length}条，总计${site.totalCount}条)`, 'success');

            if (!site.collectedPages) {
                site.collectedPages = new Set();
            }
            site.collectedPages.add(page);

            if (page === 1 && forceRefresh) {
                site.comments = processed;
            } else {
                const existingIds = new Set(site.comments.map(c => String(c.id)));
                const existingTexts = new Set(site.comments.map(c => c.text).filter(Boolean));
                const uniqueNew = processed.filter(c => !existingIds.has(String(c.id)) && (!c.text || !existingTexts.has(c.text)));
                site.comments = [...site.comments, ...uniqueNew];
            }

            if (siteKey === 'jable') {
                site.comments.sort((a, b) => (parseInt(b.id, 10) || 0) - (parseInt(a.id, 10) || 0));
            }

            site.totalCount = Math.max(res.totalCount || 0, site.comments.length);
            site.hasMore = res.hasMore;
            site.status = site.comments.length === 0 ? 'empty' : 'loaded';
            site.currentPage = Math.max(site.currentPage || 1, page);

            // 同步保存至本地增量评论缓存
            CommentCacheManager.saveSiteCache(this.videoCode, siteKey, site);

            // 若正在由 drainAllCommentPages 统一串行全量排空，则跳过零散定时器，防止重复抢跑
            const isDrainingAll = Boolean(this._allCommentsDrainCode && this._allCommentsDrainCode === requestVideoCode);
            const isCrazy = CrazyScraper.isEnabled();
            const autoPageCap = isCrazy ? 20 : ((siteKey === 'javdb' || siteKey === 'jable') ? 3 : 1);
            if (!isDrainingAll && site.hasMore && page < autoPageCap) {
                setTimeout(() => {
                    if (this.videoCode === requestVideoCode && !site.collectedPages?.has(page + 1) && !site.loading) {
                        this.loadSiteComments(siteKey, page + 1);
                    }
                }, isCrazy ? (1000 + Math.random() * 600) : 350);
            }

        } catch (err) {
            logger.warn(`[CommentPanel] 获取 ${site.name} 评论失败:`, err);
            const hasPreloadedComments = Array.isArray(site.comments) && site.comments.length > 0;
            if (hasPreloadedComments) {
                // 若云端 Supabase / WebDAV 已提前恢复出有效评论，采集失败绝不覆盖或清空已展示评论
                site.status = 'loaded';
                site.totalCount = Math.max(site.totalCount || 0, site.comments.length);
                if (siteKey === 'javlib' && String(err?.message || '').startsWith('CF_SHIELD_ON_')) {
                    this.javlibFailedDomain = err.domain || JAVLIB_DOMAINS[0];
                }
            } else {
                if (siteKey === 'javlib') {
                    this.handleJavlibError(err);
                } else {
                    const msg = err.message || '';
                    if (msg.includes('404') || msg.includes('not found')) {
                        if (siteKey === 'jable') this.jableVideoExists = false;
                        site.status = 'not_found';
                    } else if (msg.includes('人机验证') || msg.startsWith('CF_SHIELD_ON_') || msg.includes('cf-challenge') || msg.includes('Cloudflare') || msg.includes('cloudflare')) {
                        site.status = 'cf_shield';
                        if (siteKey === 'jable') {
                            this.jableFailedDomain = err.domain || site.workingDomain || JABLE_DOMAINS[0];
                        }
                    } else {
                        site.status = 'unreachable';
                    }
                }
                if (page === 1) {
                    site.comments = [];
                    site.filteredComments = [];
                }
            }
        } finally {
            site.loading = false;
            this.applyFilter();
            // 优先尝试就地增量更新，杜绝重新渲染导致已展开卡片被折叠
            const patched = this.patchSectionContent(siteKey);
            if (!patched) {
                this.renderCommentsList();
            }
            this.updateCommentsCount();
            this.updateTabBar(); // 同步更新顶部各平台计数与高能现场统计
            this.hideBottomLoader(siteKey);
        }
    }

    loadJableComments(page = 1, forceRefresh = false) { return this.loadSiteComments('jable', page, forceRefresh); }
    loadJavlibComments(page = 1, forceRefresh = false) { return this.loadSiteComments('javlib', page, forceRefresh); }
    loadJavdbComments(page = 1, forceRefresh = false) { return this.loadSiteComments('javdb', page, forceRefresh); }

    handleJavlibError(err) {
        console.warn('[CommentPanel] JAVLibrary 发生错误:', err);
        const msg = err.message || '';
        if (msg.startsWith('CF_SHIELD_ON_')) {
            this.javlibStatus = 'cf_shield';
            this.javlibCfShield = true;
            this.javlibFailedDomain = msg.replace('CF_SHIELD_ON_', '');
        } else if (msg === 'CLOUDFLARE_SHIELD') {
            this.javlibStatus = 'cf_shield';
            this.javlibCfShield = true;
        } else if (msg.includes('Movie not found') || msg.includes('404')) {
            this.javlibStatus = 'not_found';
        } else {
            this.javlibStatus = 'unreachable';
        }
    }

    /**
     * 处理评论中番号点击：仅显示视频预览浮窗，同时自动拷贝番号
     */
    handleCodeClick(code, targetEl) {
        this.codePreview.handleCodeClick(code, targetEl);
    }

    showCodePreview(code, targetEl, options = {}) {
        this.codePreview.show(code, targetEl, options);
    }

    hideCodePreview() {
        this.codePreview.hide();
    }

    /**
     * 显示 Cloudflare 防火墙验证提示
     */
    showCloudflarePrompt(failedDomain) {
        const targetDomain = failedDomain || `https://${SITE_DOMAINS.JAVLIBRARY.primary}`;
        if (this.loadingElement) this.loadingElement.classList.add('is-hidden');
        if (this.commentsList) this.commentsList.classList.add('is-hidden');
        if (this.errorElement) {
            this.errorElement.className = 'mp-comments-error';
            this.errorElement.innerHTML = `
                <div class="mp-cf-card">
                    <p class="mp-cf-title">触发 JAVLibrary 防火墙验证</p>
                    <p class="mp-cf-desc">需要您先去 JAVLibrary 完成人机验证以获得授权Cookie。</p>
                    <a href="${targetDomain}/cn/" target="_blank" class="tm-comments-verify-link mp-cf-verify-btn">去验证 (验证后返回重试)</a>
                    <button class="tm-comment-retry-btn mp-cf-retry-btn">我已验证，点击重试</button>
                </div>
            `;
        }
    }

    /**
     * 启动 JAVLibrary 后台验证 (协同模式)
     */
    startJavlibBackgroundVerification(failedDomain) {
        if (this.javlibAutoVerifyAttempted) return;
        this.javlibAutoVerifyAttempted = true;

        const targetDomain = failedDomain || `https://${SITE_DOMAINS.JAVLIBRARY.primary}`;

        logger.log(`尝试启动 JAVLibrary 后台验证，目标域名: ${targetDomain}`);
        this.javlibVerifyingStatus = 'verifying';
        this.renderCommentsList(); // 刷新 UI 显示加载动画

        // 1. 启动验证成功信号监听
        this.startSignalListener();

        // 2. 启动后台静默验证标签页
        const verifyUrl = `${targetDomain}/cn/?cf_verify=1`;

        const now = Date.now();
        const lastVerifyStart = (typeof GM_getValue === 'function' ? GM_getValue('javlib_verifying_start_time') : 0) || 0;
        const isAlreadyVerifying = (typeof GM_getValue === 'function' && GM_getValue('javlib_verifying') === true) && (now - lastVerifyStart < 15000);

        if (isAlreadyVerifying) {
            logger.log('监测到其他标签页已经在进行 JAVLibrary 验证，本标签页仅挂载监听器。');
        } else {
            logger.log('无其他活跃验证标签页，尝试启动后台验证标签页。');
            if (typeof GM_setValue === 'function') {
                GM_setValue('javlib_verifying', true);
                GM_setValue('javlib_verifying_start_time', now);
            }

            try {
                if (typeof GM_openInTab === 'function') {
                    this.javlibVerificationTab = GM_openInTab(verifyUrl, { active: false, insert: true, pinned: true });
                    logger.log('已通过 GM_openInTab 打开后台静默验证标签页。');
                } else if (typeof GM !== 'undefined' && typeof GM.openInTab === 'function') {
                    const tabRes = GM.openInTab(verifyUrl, { active: false, insert: true, pinned: true });
                    if (tabRes && typeof tabRes.then === 'function') {
                        tabRes.then(tab => { this.javlibVerificationTab = tab; }).catch(e => {
                            logger.error('GM.openInTab 异步启动失败:', e);
                        });
                    } else {
                        this.javlibVerificationTab = tabRes;
                    }
                    logger.log('已通过 GM.openInTab 打开后台静默验证标签页。');
                } else {
                    logger.warn('GM_openInTab 和 GM.openInTab 均未定义，降级为手动验证。');
                    this.handleJavlibVerificationTimeout(failedDomain);
                    return;
                }
            } catch (e) {
                logger.error('启动后台验证标签页失败:', e);
                this.handleJavlibVerificationTimeout(failedDomain);
                return;
            }
        }

        // 3. 设置 15 秒超时定时器，如果超时未通过，则展示手动验证提示
        this.javlibVerificationTimeout = setTimeout(() => {
            logger.warn('JAVLibrary 后台验证超时，切换至手动验证提示。');
            this.handleJavlibVerificationTimeout(failedDomain);
        }, 15000);
    }

    /**
     * 处理验证成功信号
     */
    handleJavlibVerificationSuccess() {
        this.cleanupJavlibVerification();
        if (this._onTabsUpdatedBound) {
            window.removeEventListener('mp_tabs_updated', this._onTabsUpdatedBound);
            this._onTabsUpdatedBound = null;
        }
        this.javlibCfShield = false;
        this.javlibVerifyingStatus = '';

        // 自动重载 JAVLibrary 评论
        this.handleRetry('javlib');
    }

    /**
     * 处理验证超时/降级为手动验证
     */
    handleJavlibVerificationTimeout(failedDomain) {
        this.cleanupJavlibVerification(true); // 保持信号监听器，以应对用户在手动验证标签页通过验证
        this.javlibVerifyingStatus = 'manual';
        this.renderCommentsList(); // 渲染手动卡片
    }

    /**
     * 清理验证过程中的标签页、监听器和定时器
     * @param {boolean} [keepListener=false] - 是否保持信号监听器以便后续接收验证成功信号
     */
    cleanupJavlibVerification(keepListener = false) {
        // 清理超时定时器
        if (this.javlibVerificationTimeout) {
            clearTimeout(this.javlibVerificationTimeout);
            this.javlibVerificationTimeout = null;
        }

        if (!keepListener) {
            // 移除 GM 监听器
            if (this.javlibVerifiedListenerId && typeof GM_removeValueChangeListener === 'function') {
                GM_removeValueChangeListener(this.javlibVerifiedListenerId);
                this.javlibVerifiedListenerId = null;
            }

            // 清理轮询定时器
            if (this.javlibVerifiedPollInterval) {
                clearInterval(this.javlibVerifiedPollInterval);
                this.javlibVerifiedPollInterval = null;
            }
        }

        // 释放验证标签页引用，保持其在后台打开作为影子 Broker
        if (this.javlibVerificationTab) {
            logger.log('保持后台验证标签页存活，充当影子 Broker。');
            this.javlibVerificationTab = null;
        }

        // 释放验证锁
        if (typeof GM_setValue === 'function') {
            GM_setValue('javlib_verifying', false);
        }
    }

    /**
     * 开启 JAVLibrary 验证信号监听（支持全局监听器与轮询回退）
     */
    startSignalListener() {
        if (this.javlibVerifiedListenerId || this.javlibVerifiedPollInterval) return;

        if (typeof GM_addValueChangeListener === 'function') {
            this.javlibVerifiedListenerId = GM_addValueChangeListener('javlib_verified_time', (key, oldValue, newValue, remote) => {
                logger.log('监听到 JAVLibrary 验证成功信号 (监听器)！');
                this.handleJavlibVerificationSuccess();
            });
        } else {
            logger.log('GM_addValueChangeListener 未定义，使用轮询方式监听验证信号。');
            const initialTime = (typeof GM_getValue === 'function' ? GM_getValue('javlib_verified_time') : 0) || 0;
            this.javlibVerifiedPollInterval = setInterval(() => {
                const latestTime = (typeof GM_getValue === 'function' ? GM_getValue('javlib_verified_time') : 0) || 0;
                if (latestTime > initialTime) {
                    logger.log('通过轮询监听到 JAVLibrary 验证成功信号！');
                    this.handleJavlibVerificationSuccess();
                }
            }, 1000);
        }
    }

    /**
     * 过滤灌水/SPAM评论（分源独立过滤）
     */
    applyFilter() {
        const hasNumberRegex = /\d/;
        const onlyNumbers = Boolean(this.playerCore?.options?.playerState?.settings?.debugMode && this.playerCore?.options?.playerState?.settings?.debugFilterHasNumbers);

        const filterFn = (c) => {
            if (this.filterSpam && c?.spam?.label === 'SPAM') return false;
            if (onlyNumbers) {
                const text = c?.rawText || c?.text || '';
                return hasNumberRegex.test(text);
            }
            return true;
        };

        this.filteredJableComments = this.jableComments.filter(filterFn);
        this.filteredJavlibComments = this.javlibComments.filter(filterFn);
        this.filteredJavdbComments = this.javdbComments.filter(filterFn);
        // 向下兼容：维护合并列表
        this.filteredComments = [...this.filteredJableComments, ...this.filteredJavlibComments, ...this.filteredJavdbComments];
        this.comments = [...this.jableComments, ...this.javlibComments, ...this.javdbComments];
    }

    /**
     * 创建并初始化评论区 DOM
     * @returns {HTMLElement} 虚拟占位行元素 (兼容 ControlManager.js 结构)
     */
    createCommentRow() {
        // 创建统一的全屏评论面板
        this.commentsPanel = document.createElement('div');
        this.commentsPanel.className = 'tm-comments-panel';

        this.commentsPanel.innerHTML = `
            <div class="tm-comment-nav-bar">
                <div class="tm-comment-tab-strip"></div>
                <div class="tm-comment-nav-actions">
                    <button type="button" class="tm-comment-filter-pill" title="只看带时间戳的高能评论">
                        <span class="tm-filter-text">高能现场</span>
                        <span class="tm-filter-count is-hidden">0</span>
                    </button>
                    <button type="button" class="tm-comment-peek-controls-btn" title="${__('commentShowControlsTitle')}">${KEYBOARD}</button>
                </div>
            </div>
            <div class="tm-comments-list tm-comments-panel-list"></div>
            <div class="tm-comment-loading tm-comments-panel-loading is-hidden"></div>
            <div class="tm-comment-error tm-comments-panel-error is-hidden"></div>
            <div class="tm-comment-backdrop is-hidden"></div>
            <div class="tm-comment-submit-bar-wrapper is-collapsed">
                <div class="tm-comment-drawer-pill" title="收起"></div>
                <div class="tm-comment-tag-select-modal">
                    <div class="tm-tag-select-header">
                        <div class="tm-tag-select-title-wrap">
                            <span class="tm-tag-select-title">${__('commentAttachHighlights')}</span>
                            <span class="tm-tag-select-count is-hidden">0</span>
                        </div>
                        <div class="tm-tag-select-btn-group">
                            <button type="button" class="tm-tag-select-all-btn">${__('selectAll')}</button>
                            <button type="button" class="tm-tag-deselect-all-btn">${__('clearAll')}</button>
                            <button type="button" class="tm-tag-select-close-btn" title="${__('commentHideClipsTitle')}">${CLOSE_LINE}</button>
                        </div>
                    </div>
                    <div class="tm-tag-select-list"></div>
                </div>
                <div class="tm-comment-submit-bar">
                    <button type="button" class="tm-comment-add-tag-btn" title="${__('commentAttachHighlights')}">
                        ${ICON_PLUS}
                        <span class="tm-add-tag-badge is-hidden">0</span>
                    </button>
                    <input type="text" class="tm-comment-text-input" placeholder="${__('commentInputPlaceholder')}" />
                    <button type="button" class="tm-comment-send-btn">${__('send')}</button>
                </div>
            </div>
            <button class="tm-comment-fab-btn" title="${__('commentPublishTitle')}">${ICON_COMMENT_WRITE}</button>
            <button class="tm-show-controls-float-btn" title="${__('commentShowControlsTitle')}">${KEYBOARD}</button>
        `;

        this.commentsList = this.commentsPanel.querySelector('.tm-comments-list');
        this.loadingElement = this.commentsPanel.querySelector('.tm-comment-loading');
        this.errorElement = this.commentsPanel.querySelector('.tm-comment-error');

        // 现代无框流式分段导航栏元素与事件绑定
        this.commentNavBar = this.commentsPanel.querySelector('.tm-comment-nav-bar');
        this.commentTabStrip = this.commentsPanel.querySelector('.tm-comment-tab-strip');
        this.commentFilterPill = this.commentsPanel.querySelector('.tm-comment-filter-pill');
        this.commentFabBtn = this.commentsPanel.querySelector('.tm-comment-fab-btn');
        this.aiBriefBtn = null;
        this.aiBriefCard = null;

        if (this.commentTabStrip) {
            this.commentTabStrip.addEventListener('click', (e) => {
                const tabBtn = e.target.closest('.tm-comment-tab-item');
                if (tabBtn) {
                    const site = tabBtn.getAttribute('data-site');
                    if (site) {
                        this.setActiveSource(site);
                    }
                }
            });
        }

        if (this.commentFilterPill) {
            this.commentFilterPill.addEventListener('click', () => {
                this.toggleHighlightFilter();
            });
        }

        // 初始化评论提交栏及其事件
        this.initCommentSubmitBar();

        // 绑定显示控制面板的浮动键盘按钮事件
        const showControlsBtn = this.commentsPanel.querySelector('.tm-show-controls-float-btn');
        if (showControlsBtn) {
            showControlsBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                if (this.uiManager) {
                    this.uiManager.showControls();
                    this.uiManager.autoHideControls();
                }
            });
        }

        // 绑定窥视态标签栏最右侧的紧凑键盘唤醒按钮与标签栏展开/收起手势
        this.peekShowControlsBtn = this.commentsPanel.querySelector('.tm-comment-peek-controls-btn');
        if (this.peekShowControlsBtn) {
            this.peekShowControlsBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                this.commentsPanel.classList.remove('is-dimmed');
                if (this.uiManager) {
                    this.uiManager.showControls();
                    this.uiManager.autoHideControls();
                }
            });
        }

        if (this.commentNavBar) {
            let navSwipeStart = null;
            let lastNavSwipeAt = 0;

            this.commentNavBar.addEventListener('touchstart', (e) => {
                if (e.target.closest('.tm-comment-peek-controls-btn')) {
                    navSwipeStart = null;
                    return;
                }
                const touch = e.touches && e.touches[0];
                navSwipeStart = touch ? { x: touch.clientX, y: touch.clientY } : null;
            }, { passive: true });

            this.commentNavBar.addEventListener('touchend', (e) => {
                if (!navSwipeStart) return;
                const touch = e.changedTouches && e.changedTouches[0];
                const start = navSwipeStart;
                navSwipeStart = null;
                if (!touch || !this.uiManager || this.uiManager.isLandscape || this.uiManager.isFloatingControlPanel || this.uiManager.controlsVisible) {
                    return;
                }
                const dx = touch.clientX - start.x;
                const dy = touch.clientY - start.y;
                if (Math.abs(dy) > 24 && Math.abs(dy) > Math.abs(dx)) {
                    lastNavSwipeAt = Date.now();
                    if (dy < 0) {
                        this.uiManager.setPortraitHiddenSubState?.('comments');
                    } else {
                        const bounds = this.uiManager.getPortraitHeightBounds?.();
                        if (bounds?.isStrictPortraitVideo) {
                            this.uiManager.setPortraitHiddenSubState?.('immersive');
                        }
                    }
                }
            }, { passive: true });

            this.commentNavBar.addEventListener('click', (e) => {
                if (e.target.closest('.tm-comment-peek-controls-btn')) return;
                if (Date.now() - lastNavSwipeAt < 280) return;
                if (
                    this.uiManager &&
                    !this.uiManager.controlsVisible &&
                    !this.uiManager.isLandscape &&
                    !this.uiManager.isFloatingControlPanel &&
                    (this.uiManager.portraitHiddenSubState === 'immersive' || this.commentsPanel.classList.contains('is-comments-peek'))
                ) {
                    this.uiManager.setPortraitHiddenSubState?.('comments');
                }
            });
        }

        // 应用设置状态 (同步 debugMode 等设置)
        this.applySettingsState();

        // 绑定滑动/滚轮隐藏控制面板事件 (仅在控制面板显示时生效)
        const hideControlsOnScroll = () => {
            if (this.uiManager && this.uiManager.controlsVisible) {
                // 大屏设备/悬浮窗模式下（iPad 竖屏及 PC 横屏），评论区与控制面板共存，滚动时不隐藏控制栏
                if (this.uiManager.isFloatingControlPanel) {
                    return;
                }
                this.uiManager.hideControls(true, { reason: 'comments' });
            }
        };
        this.commentsList.addEventListener('touchmove', hideControlsOnScroll, { passive: true });

        // 滚轮滚动事件：隐藏控制栏，并在顶部向上滚动时重新计算对齐评论区顶部位置
        this.commentsList.addEventListener('wheel', (e) => {
            hideControlsOnScroll();

            // 向上滚动且处于列表顶部时，重新对齐评论区位置（防止用户调大视频画面后遮挡评论）
            const scrollContainer = this.commentsList;
            const isAtTop = !scrollContainer || scrollContainer.scrollTop <= 5;
            if (e.deltaY < 0 && isAtTop) {
                this.updatePosition();
            }
        }, { passive: true });

        // 当用户显示区域内剩余未浏览评论不足时自动采集更多评论 (统一监听外层列表滚动，并加入 requestAnimationFrame 节流)
        let isCheckingScroll = false;
        const handleScrollLoadMore = () => {
            if (isCheckingScroll) return;
            isCheckingScroll = true;

            requestAnimationFrame(() => {
                isCheckingScroll = false;
                if (!this.commentsList) return;
                // 列表滚动时静默取消移动端聚焦行的操作按钮，保持纯净阅读体验
                const activeRow = this.commentsList.querySelector('.jc-stream-row.is-active-row');
                if (activeRow) {
                    activeRow.classList.remove('is-active-row');
                }
                const container = this.commentsList;
                const distanceToBottom = container.scrollHeight - container.scrollTop - container.clientHeight;
                if (distanceToBottom < 600) {
                    const siteKey = this.activeCommentSource;
                    const site = this.sites[siteKey];
                    if (site && site.hasMore && !site.loading && site.status === 'loaded') {
                        this.triggerLoadMore(siteKey);
                    }
                }
            });
        };

        this.commentsList.addEventListener('scroll', handleScrollLoadMore, { capture: true, passive: true });

        // 移动端多源跟手滑动切源管理器 (Touch Drag & Snap with Live Follow-Finger Feedback)
        let dragStartX = 0;
        let dragStartY = 0;
        let isDragging = false;
        let axisLocked = false;
        let isHorizontalDrag = false;
        let currentDeltaX = 0;
        let activeSection = null;
        let prevSection = null;
        let nextSection = null;
        let stageWidth = 360;
        let stageScrollTop = 0;
        let dragPrepared = false;
        let lastMoveX = 0;
        let lastMoveTime = 0;
        let velocityX = 0;
        let availableSources = [];
        let currentIndex = -1;
        const cardGap = 12;

        this.commentsList.addEventListener('touchstart', (e) => {
            if (!e.touches || !e.touches[0]) return;
            if (this._isCardSwipeAnimating) {
                this._cleanupCardSwipeState();
                this.syncActiveSourceView();
                if (this._pendingRenderAfterSwipe) {
                    this._pendingRenderAfterSwipe = false;
                    this.renderCommentsList();
                }
            }
            dragStartX = e.touches[0].clientX;
            dragStartY = e.touches[0].clientY;
            lastMoveX = dragStartX;
            lastMoveTime = typeof performance !== 'undefined' ? performance.now() : Date.now();
            velocityX = 0;
            isDragging = true;
            axisLocked = false;
            isHorizontalDrag = false;
            dragPrepared = false;
            currentDeltaX = 0;

            availableSources = this.getViewSources().map(s => s.key);
            currentIndex = availableSources.indexOf(this.activeCommentSource);
            activeSection = this.commentsList.querySelector('.tm-comment-section.is-active-source')
                || this.commentsList.querySelector(`#tm-comment-section-${this.activeCommentSource}`);
            prevSection = (currentIndex > 0)
                ? this.commentsList.querySelector(`#tm-comment-section-${availableSources[currentIndex - 1]}`)
                : null;
            nextSection = (currentIndex >= 0 && currentIndex < availableSources.length - 1)
                ? this.commentsList.querySelector(`#tm-comment-section-${availableSources[currentIndex + 1]}`)
                : null;
            stageWidth = this.commentsList.clientWidth || (typeof window !== 'undefined' ? window.innerWidth : 360) || 360;
            stageScrollTop = this.commentsList.scrollTop || 0;

            if (activeSection) {
                activeSection.style.transition = 'none';
            }
        }, { passive: true });

        this.commentsList.addEventListener('touchmove', (e) => {
            if (!isDragging || !e.touches || !e.touches[0]) return;

            const touch = e.touches[0];
            const diffX = touch.clientX - dragStartX;
            const diffY = touch.clientY - dragStartY;

            // 轴向锁定检测 (前 8px 判定方向)
            if (!axisLocked && Math.hypot(diffX, diffY) > 8) {
                axisLocked = true;
                // 若横向位移大于纵向位移的 1.15 倍，锁定为横向跟手卡片滑动
                if (Math.abs(diffX) > Math.abs(diffY) * 1.15 && availableSources.length > 1) {
                    isHorizontalDrag = true;
                    this._isCardSwipeDragging = true;
                } else {
                    isHorizontalDrag = false;
                }
            }

            if (isHorizontalDrag && activeSection) {
                // 阻断外部或纵向滚动
                if (e.cancelable) {
                    e.preventDefault();
                }

                if (!dragPrepared) {
                    dragPrepared = true;
                    this.commentsList.classList.add('is-swiping-cards');
                    activeSection.classList.add('is-swipe-active');
                    activeSection.style.transition = 'none';
                    if (prevSection) {
                        prevSection.classList.remove('is-hidden-source', 'is-collapsed');
                        prevSection.classList.add('is-swipe-adjacent');
                        prevSection.style.transition = 'none';
                        prevSection.style.top = `${stageScrollTop}px`;
                    }
                    if (nextSection) {
                        nextSection.classList.remove('is-hidden-source', 'is-collapsed');
                        nextSection.classList.add('is-swipe-adjacent');
                        nextSection.style.transition = 'none';
                        nextSection.style.top = `${stageScrollTop}px`;
                    }
                }

                const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
                const dt = Math.max(now - lastMoveTime, 1);
                velocityX = (touch.clientX - lastMoveX) / dt;
                lastMoveX = touch.clientX;
                lastMoveTime = now;

                // 边界弹性阻尼检测：最左端右拉或最右端左拉
                let effectiveDiffX = diffX;
                const isLeftBoundary = currentIndex <= 0 && diffX > 0;
                const isRightBoundary = currentIndex >= availableSources.length - 1 && diffX < 0;
                if (isLeftBoundary || isRightBoundary) {
                    effectiveDiffX = diffX * 0.28;
                } else {
                    effectiveDiffX = Math.max(-stageWidth, Math.min(stageWidth, diffX));
                }

                currentDeltaX = effectiveDiffX;
                const step = stageWidth + cardGap;
                activeSection.style.transform = `translate3d(${effectiveDiffX}px, 0, 0)`;
                if (prevSection) {
                    prevSection.style.transform = `translate3d(${-step + effectiveDiffX}px, 0, 0)`;
                }
                if (nextSection) {
                    nextSection.style.transform = `translate3d(${step + effectiveDiffX}px, 0, 0)`;
                }
            }
        }, { passive: false });

        const finishDrag = () => {
            if (!isDragging) return;
            isDragging = false;
            this._isCardSwipeDragging = false;

            const draggedActive = activeSection;
            const draggedPrev = prevSection;
            const draggedNext = nextSection;
            const delta = currentDeltaX;
            const flickVelocity = velocityX;
            const step = stageWidth + cardGap;

            if (isHorizontalDrag && draggedActive && availableSources.length > 1) {
                const distThreshold = Math.min(stageWidth * 0.22, 72);
                const isQuickFlick = Math.abs(flickVelocity) > 0.32 && Math.abs(delta) > 20;
                const isLeftBoundary = currentIndex <= 0 && delta > 0;
                const isRightBoundary = currentIndex >= availableSources.length - 1 && delta < 0;
                const shouldCommit = !isLeftBoundary && !isRightBoundary && (Math.abs(delta) > distThreshold || isQuickFlick);

                if (shouldCommit && delta < 0 && currentIndex < availableSources.length - 1 && draggedNext) {
                    // 左滑：双卡同步滑向下一源
                    const targetSource = availableSources[currentIndex + 1];
                    if (draggedPrev) {
                        draggedPrev.classList.add('is-hidden-source');
                        draggedPrev.classList.remove('is-swipe-adjacent');
                        draggedPrev.style.transform = '';
                        draggedPrev.style.transition = '';
                        draggedPrev.style.top = '';
                    }
                    this._isCardSwipeAnimating = true;
                    this.activeCommentSource = targetSource;
                    this._userSelectedCommentSource = targetSource;
                    if (targetSource === 'ai') {
                        this._aiBriefUnread = false;
                    } else {
                        try {
                            localStorage.setItem('mp_active_comment_source', targetSource);
                        } catch (_) {}
                    }
                    this.updateTabBar();

                    const runCommitSlide = () => {
                        if (!this._isCardSwipeAnimating) return;
                        const slideTransition = 'transform 0.28s cubic-bezier(0.22, 1, 0.36, 1)';
                        draggedActive.style.transition = slideTransition;
                        draggedNext.style.transition = slideTransition;
                        draggedActive.style.transform = `translate3d(${-step}px, 0, 0)`;
                        draggedNext.style.transform = 'translate3d(0, 0, 0)';
                    };
                    if (typeof requestAnimationFrame === 'function') {
                        requestAnimationFrame(runCommitSlide);
                    } else {
                        runCommitSlide();
                    }

                    this._cardSwipeAnimTimer = setTimeout(() => {
                        this._cleanupCardSwipeState();
                        this.setActiveSource(targetSource, { animate: false });
                        if (this._pendingRenderAfterSwipe) {
                            this._pendingRenderAfterSwipe = false;
                            this.renderCommentsList();
                        }
                    }, 300);
                } else if (shouldCommit && delta > 0 && currentIndex > 0 && draggedPrev) {
                    // 右滑：双卡同步滑向上一源
                    const targetSource = availableSources[currentIndex - 1];
                    if (draggedNext) {
                        draggedNext.classList.add('is-hidden-source');
                        draggedNext.classList.remove('is-swipe-adjacent');
                        draggedNext.style.transform = '';
                        draggedNext.style.transition = '';
                        draggedNext.style.top = '';
                    }
                    this._isCardSwipeAnimating = true;
                    this.activeCommentSource = targetSource;
                    this._userSelectedCommentSource = targetSource;
                    if (targetSource === 'ai') {
                        this._aiBriefUnread = false;
                    } else {
                        try {
                            localStorage.setItem('mp_active_comment_source', targetSource);
                        } catch (_) {}
                    }
                    this.updateTabBar();

                    const runCommitSlide = () => {
                        if (!this._isCardSwipeAnimating) return;
                        const slideTransition = 'transform 0.28s cubic-bezier(0.22, 1, 0.36, 1)';
                        draggedActive.style.transition = slideTransition;
                        draggedPrev.style.transition = slideTransition;
                        draggedActive.style.transform = `translate3d(${step}px, 0, 0)`;
                        draggedPrev.style.transform = 'translate3d(0, 0, 0)';
                    };
                    if (typeof requestAnimationFrame === 'function') {
                        requestAnimationFrame(runCommitSlide);
                    } else {
                        runCommitSlide();
                    }

                    this._cardSwipeAnimTimer = setTimeout(() => {
                        this._cleanupCardSwipeState();
                        this.setActiveSource(targetSource, { animate: false });
                        if (this._pendingRenderAfterSwipe) {
                            this._pendingRenderAfterSwipe = false;
                            this.renderCommentsList();
                        }
                    }, 300);
                } else {
                    // 未达阈值或边界弹性阻尼回弹归位
                    this._isCardSwipeAnimating = true;
                    const runResetSlide = () => {
                        if (!this._isCardSwipeAnimating) return;
                        const resetTransition = 'transform 0.24s cubic-bezier(0.22, 1, 0.36, 1)';
                        draggedActive.style.transition = resetTransition;
                        draggedActive.style.transform = 'translate3d(0, 0, 0)';
                        if (draggedPrev) {
                            draggedPrev.style.transition = resetTransition;
                            draggedPrev.style.transform = `translate3d(${-step}px, 0, 0)`;
                        }
                        if (draggedNext) {
                            draggedNext.style.transition = resetTransition;
                            draggedNext.style.transform = `translate3d(${step}px, 0, 0)`;
                        }
                    };
                    if (typeof requestAnimationFrame === 'function') {
                        requestAnimationFrame(runResetSlide);
                    } else {
                        runResetSlide();
                    }
                    this._cardSwipeAnimTimer = setTimeout(() => {
                        this._cleanupCardSwipeState();
                        this.syncActiveSourceView();
                        if (this._pendingRenderAfterSwipe) {
                            this._pendingRenderAfterSwipe = false;
                            this.renderCommentsList();
                        }
                    }, 250);
                }
            } else {
                this._cleanupCardSwipeState();
                this.syncActiveSourceView();
            }

            isHorizontalDrag = false;
            axisLocked = false;
            dragPrepared = false;
            currentDeltaX = 0;
            velocityX = 0;
            activeSection = null;
            prevSection = null;
            nextSection = null;
        };

        this.commentsList.addEventListener('touchend', finishDrag, { passive: true });
        this.commentsList.addEventListener('touchcancel', finishDrag, { passive: true });

        this.commentsList.addEventListener('touchmove', (e) => {
            if (this._isCardSwipeDragging || this._isCardSwipeAnimating) return;
            const endY = e.touches[0].clientY;
            const diffY = startY - endY;

            const container = this.commentsList;
            const isAtBottom = container ? (container.scrollHeight - container.scrollTop - container.clientHeight < 500) : false;
            const isAtTop = container ? (container.scrollTop <= 5) : true;

            // 向上滑动触底加载更多 (阈值设置为 500px 缓冲区，分源触发)
            if (diffY > 15 && isAtBottom) {
                const activeSection = this.commentsList.querySelector('.tm-comment-section.is-active-source:not(.is-collapsed)');
                if (activeSection) {
                    if (activeSection.id === 'tm-comment-section-jable') {
                        this.triggerLoadMoreJable();
                    } else if (activeSection.id === 'tm-comment-section-javlib') {
                        this.triggerLoadMoreJavlib();
                    } else if (activeSection.id === 'tm-comment-section-javdb') {
                        this.triggerLoadMoreJavdb();
                    }
                }
            }

            // 向下滑动且处于列表顶部时，重新计算并对齐评论区顶部位置（拉动移动被遮盖内容）
            if (diffY < -15 && isAtTop) {
                this.updatePosition();
            }
        }, { passive: true });
        // 挂载全屏面板到播放器主容器中，确保放在 tm-handle-container 后面以符合流式排版顺序
        if (this.uiElements && this.uiElements.playerContainer) {
            const handleContainer = this.uiElements.handleContainer;
            if (handleContainer && handleContainer.parentNode === this.uiElements.playerContainer) {
                this.uiElements.playerContainer.insertBefore(this.commentsPanel, handleContainer.nextSibling);
            } else {
                this.uiElements.playerContainer.appendChild(this.commentsPanel);
            }
        }

        // 绑定点击评论面板区域事件：如果是大屏/悬浮窗模式，点击空白处不切换控制面板，但使评论区变亮；
        // 如果是手机端模式，仅允许在控制面板显示时点击空白处隐藏它，不可点击空白处弹起显示控制面板
        this.commentsPanel.addEventListener('click', (e) => {
            const reportBtn = e.target.closest('.jc-report-btn');
            if (reportBtn) {
                e.stopPropagation();
                if (e.cancelable) e.preventDefault();
                console.log('[CommentPanel] 点击上报按钮触发:', reportBtn);
                DebugLogPanel.addLog('[CommentPanel] 点击上报按钮触发', 'info');
                const commentId = reportBtn.getAttribute('data-comment-id');
                const card = reportBtn.closest('.jc-stream-row, .jc-card');
                const cardId = card ? card.getAttribute('data-id') : null;
                let comment = this.findCommentById(commentId) || (cardId ? this.findCommentById(cardId) : null);
                if (!comment && card) {
                    const textEl = card.querySelector('.jc-body-text-content') || card.querySelector('.jc-body-text');
                    const userEl = card.querySelector('.jc-u');
                    comment = {
                        id: commentId || cardId || 'unknown',
                        user: userEl ? userEl.textContent.trim() : '匿名',
                        rawText: textEl ? textEl.textContent.trim() : '',
                        text: textEl ? textEl.textContent.trim() : ''
                    };
                }
                if (comment) {
                    this._showCommentReportModal(comment);
                }
                return;
            }
            const interactive = e.target.closest('a, button, input, label, .jc-time-link, .jc-code-link, .jc-toggle-expand-btn, .tm-comment-retry-btn');
            const toggleExpandBtn = e.target.closest('.jc-toggle-expand-btn');
            const collapsible = e.target.closest('.jc-body-text--collapsible');

            if (toggleExpandBtn && collapsible) {
                e.stopPropagation();
                const isCollapsed = collapsible.getAttribute('data-collapsed') === 'true';
                const nextCollapsed = !isCollapsed;
                collapsible.setAttribute('data-collapsed', nextCollapsed ? 'true' : 'false');
                toggleExpandBtn.textContent = nextCollapsed ? (__('commentsExpand') || '展开') : (__('commentsCollapse') || '收起');

                const card = collapsible.closest('.jc-stream-row, .jc-card');
                const cid = card ? card.getAttribute('data-id') : null;
                if (cid) {
                    if (!nextCollapsed) {
                        this.expandedCommentIds.add(cid);
                    } else {
                        this.expandedCommentIds.delete(cid);
                    }
                }
                return;
            }

            if (collapsible && !interactive) {
                const isCollapsed = collapsible.getAttribute('data-collapsed') === 'true';
                if (isCollapsed) {
                    e.stopPropagation();
                    collapsible.setAttribute('data-collapsed', 'false');
                    const btn = collapsible.querySelector('.jc-toggle-expand-btn');
                    if (btn) {
                        btn.textContent = __('commentsCollapse') || '收起';
                    }
                    const card = collapsible.closest('.jc-stream-row, .jc-card');
                    const cid = card ? card.getAttribute('data-id') : null;
                    if (cid) {
                        this.expandedCommentIds.add(cid);
                    }
                    return;
                }
            }

            if (interactive) {
                // 如果是可交互元素，允许其正常进行相应的事件处理
                return;
            }

            // 移动端轻触评论行激活/切换操作按钮微胶囊，点击行外取消所有激活态
            const clickedRow = e.target.closest('.jc-stream-row');
            if (clickedRow) {
                const wasActive = clickedRow.classList.contains('is-active-row');
                if (this.commentsList) {
                    this.commentsList.querySelectorAll('.jc-stream-row.is-active-row').forEach(r => {
                        if (r !== clickedRow) r.classList.remove('is-active-row');
                    });
                }
                clickedRow.classList.toggle('is-active-row', !wasActive);
            } else if (this.commentsList) {
                this.commentsList.querySelectorAll('.jc-stream-row.is-active-row').forEach(r => {
                    r.classList.remove('is-active-row');
                });
            }

            e.stopPropagation();

            // 如果评论发表栏正处于展开态，点击评论列表空白处或非交互区域立即自动收起评论发表栏（连同高光抽屉）
            if (this.composer && this.composer.submitBarWrapper && !this.composer.submitBarWrapper.classList.contains('is-collapsed')) {
                if (Date.now() - (this.composer._lastInputTouchTime || 0) >= 60) {
                    this.composer.closeComposer();
                    return;
                }
            }

            if (this.uiManager) {
                // 大屏设备/悬浮窗模式下（iPad 竖屏及 PC 横屏），评论区与控制面板共存，点击空白使评论区变亮
                if (this.uiManager.isFloatingControlPanel) {
                    this.commentsPanel.classList.remove('is-dimmed');
                    return;
                }

                // 手机端：如果控制面板已显示，点击空白处将其隐藏；但不允许点击空白处再次拉起/弹起控制面板
                if (this.uiManager.controlsVisible) {
                    this.uiManager.hideControls(true, { reason: 'comments' });
                }
            }
        });

        // 触碰与点击拦截处理器：处理不同终端的激活与误触隐藏逻辑
        const handleCommentTouchStart = (e) => {
            if (!this.uiManager) return;

            // 检查是否点击了显示控制栏的浮动按钮或窥视态标签栏紧凑唤醒按钮
            let isShowControlsBtn = e.target.closest('.tm-show-controls-float-btn, .tm-comment-peek-controls-btn');
            if (!isShowControlsBtn && !this.commentsPanel.classList.contains('is-comments-peek')) {
                // 回退方案：通过坐标判断，防止 iOS/Safari 在 pointer-events 混合或层级覆盖时导致 target 无法正确匹配
                const floatBtn = this.commentsPanel.querySelector('.tm-show-controls-float-btn');
                if (floatBtn) {
                    const floatStyle = window.getComputedStyle(floatBtn);
                    if (floatStyle.display !== 'none' && floatStyle.visibility !== 'hidden') {
                        const rect = floatBtn.getBoundingClientRect();
                        const touch = (e.touches && e.touches[0]) || (e.changedTouches && e.changedTouches[0]);
                        const clientX = touch ? touch.clientX : e.clientX;
                        const clientY = touch ? touch.clientY : e.clientY;
                        if (clientX >= rect.left && clientX <= rect.right && clientY >= rect.top && clientY <= rect.bottom) {
                            isShowControlsBtn = floatBtn;
                        }
                    }
                }
            }

            if (isShowControlsBtn) {
                this.commentsPanel.classList.remove('is-dimmed');
                this.uiManager.showControls();
                this.uiManager.autoHideControls();
                if (e.cancelable) e.preventDefault();
                e.stopPropagation();
                return;
            }

            const isSubmitBar = !!e.target.closest('.jc-report-btn, .jc-save-all-btn, .jc-action-btn, .tm-comment-submit-bar-wrapper, .tm-comment-tag-select-modal, .tm-floating-comment-panel, .tm-comment-text-input, .tm-comment-add-tag-btn, .tm-comment-send-btn, .tm-comment-fab-btn, .tm-comment-backdrop');

            // 只要评论区是变暗状态，任何触摸或点击都应立即激活它并移除 is-dimmed
            if (this.commentsPanel.classList.contains('is-dimmed')) {
                this.setDimmed(false);
                // 手机竖屏模式下，激活评论区的同时隐藏控制面板并停留在评论阅读态
                if (!this.uiManager.isLandscape) {
                    this.uiManager.hideControls(true, { reason: 'comments' });
                }
                // 如果用户点击的是发表栏或弹窗控件，不阻止默认行为以允许正常聚焦输入或点击按钮
                if (!isSubmitBar) {
                    if (e.cancelable) e.preventDefault();
                    e.stopPropagation(); // 阻止事件传给视频区
                    return;
                }
            }

            const isFloating = this.uiManager.isFloatingControlPanel;
            const controlsVisible = this.uiManager.controlsVisible;

            if (isFloating) {
                // 大屏端 (PC/iPad)：任何对评论区的点击或触屏，都会使评论区重新变亮 (移除 is-dimmed)
                this.setDimmed(false);
            } else if (controlsVisible) {
                // 手机端：若控制面板已显示，用户点击/触摸评论区（排除时间戳链接与发表栏）时，立即隐藏控制面板以防止误触
                if (!e.target.closest('.jc-time-link, .tm-comment-submit-bar-wrapper, .tm-comment-tag-select-modal, .tm-floating-comment-panel, .tm-comment-fab-btn, .tm-comment-backdrop')) {
                    this.uiManager.hideControls(true, { reason: 'comments' });
                }
            }

            // 物理防击穿：若触摸点落在非可交互区域（非输入、非按钮、非链接、非展开手柄），彻底阻断 touch 事件冒泡至宿主页面，杜绝 iOS Safari 唤起虚拟键盘
            const isInteractive = !!e.target.closest('a, button, input, textarea, select, .jc-time-link, .jc-code-link, .jc-toggle-expand-btn, .tm-comment-retry-btn, .jc-report-btn, .jc-countdown-btn, .tm-comment-section-hdr');
            if (!isInteractive && !isSubmitBar) {
                e.stopPropagation();
            }
        };
        this.commentsPanel.addEventListener('touchstart', handleCommentTouchStart, { passive: false });
        this.commentsPanel.addEventListener('mousedown', handleCommentTouchStart, { passive: false });

        // PC端专用：鼠标移入评论区 -> 评论区变亮；移出评论区 -> 评论区重新变暗以突出显示控制栏
        this.commentsPanel.addEventListener('mouseenter', () => {
            if (this.uiManager && this.uiManager.isFloatingControlPanel) {
                this.setDimmed(false);
            }
        });
        this.commentsPanel.addEventListener('mouseleave', () => {
            if (this.uiManager &&
                this.uiManager.isFloatingControlPanel &&
                this.uiManager.controlsVisible) {
                this.setDimmed(true);
            }
        });

        // 阻止触摸事件冒泡到底层页面，防止背景页面滚动穿透
        // 注意：放行 touchmove 到 playerContainer 进行按需滚动拦截判断，防止空白处滑动穿透
        ['touchstart', 'touchend'].forEach(evt => {
            this.commentsPanel.addEventListener(evt, (e) => {
                e.stopPropagation();
            }, { passive: true });
        });

        // 延时更新位置以确保 DOM 尺寸就绪
        this.updatePosition();
        setTimeout(() => this.updatePosition(), 300);

        // 提取番号并加载评论（统一走 PlayerCore 全局权威番号解析入口）
        this.videoCode = this.playerCore?.getVideoCode?.() || getVideoCodeFromUrl(this.targetVideo || this.playerCore?.targetVideo);
        if (this.videoCode) {
            logger.log(`[CommentPanel] 提取到当前视频番号: ${this.videoCode}，开始采集...`);
            this.loadComments(1);
        } else {
            logger.warn('[CommentPanel] 无法从当前URL解析到视频番号。');
            if (this.commentsList) {
                this.commentsList.innerHTML = `<div class="tm-comment-error">${__('commentNoCodeError')}</div>`;
            }
        }

        // 绑定 ResizeObserver，当评论面板大小改变（如由隐藏变为显示）时触发检查是否填满视口
        if (typeof ResizeObserver !== 'undefined' && this.commentsPanel) {
            const resizeObserver = new ResizeObserver((entries) => {
                for (const entry of entries) {
                    if (entry.contentRect.height > 0) {
                        this.checkViewportFill();
                    }
                }
            });
            resizeObserver.observe(this.commentsPanel);
            this.commentsPanelResizeObserver = resizeObserver;
        }

        // 返回虚拟的隐藏 DOM 节点，保证不影响控制条原有的 Flex 流
        const dummyRow = document.createElement('div');
        dummyRow.className = 'tm-comment-row-placeholder';
        dummyRow.style.display = 'none';
        return dummyRow;
    }

    /**
     * 弹出“评论功能开发中”的模态框
     */
    /**
     * 弹出“评论功能开发中”的模态框 (保留备用)
     */
    showDevelopmentModal() {
        this.showTipModal('提示', '评论功能开发中');
    }

    setLoopManager(loopManager) {
        this.loopManager = loopManager;
    }

    getLoopManager() {
        return this.loopManager || 
               this.controlManager?.loopManager || 
               this.playerCore?.controlManager?.loopManager || 
               this.playerCore?.loopManager || 
               this.playerCore?.customVideoPlayer?.managers?.loopManager || 
               null;
    }

    getTabs() {
        const lm = this.getLoopManager();
        if (lm && Array.isArray(lm.tabs) && lm.tabs.length > 0) {
            return lm.tabs;
        }
        if (this.videoCode) {
            const saved = getValue(`tabs_${this.videoCode}`, []);
            if (Array.isArray(saved) && saved.length > 0) {
                return saved.filter(t => t && typeof t === 'object' && t.id);
            }
        }
        return (lm && Array.isArray(lm.tabs)) ? lm.tabs : [];
    }

    /**
     * 检测目标站点是否可以发表评论（校验番号、页面存在性、登录状态）
     */
    async checkCanComment() {
        return this.composer.checkCanComment();
    }

    initCommentSubmitBar(panelEl) {
        return this.composer.initCommentSubmitBar(panelEl || this.commentsPanel);
    }

    toggleTagSelectModal() {
        return this.composer.toggleTagSelectModal();
    }

    openTagSelectModal() {
        return this.composer.openTagSelectModal();
    }

    closeTagSelectModal() {
        return this.composer.closeTagSelectModal();
    }

    renderTagSelectList() {
        return this.composer.renderTagSelectList();
    }

    async handleSendComment() {
        return this.composer.handleSendComment();
    }

    async submitComment(commentText) {
        return this.composer.submitComment(commentText);
    }

    async handlePublishComment() {
        return this.composer.handlePublishComment();
    }

    showTipModal(title, message) {
        return this.composer.showTipModal(title, message);
    }

    showLoginPromptModal(domain) {
        return this.composer.showLoginPromptModal(domain);
    }

    showLoginModal(domain, onSuccess) {
        return this.composer.showLoginModal(domain, onSuccess);
    }

    showCommentInputModal(commentForm, targetUrl, domain) {
        return this.composer.showCommentInputModal(commentForm, targetUrl, domain);
    }

    updatePosition() {
        if (!this.commentsPanel) return;
        this.commentsPanel.classList.toggle('is-hidden', false);
    }

    /**
     * 显示加载中状态 (仅用于首屏/第一页加载)
     */
    showLoading() {
        if (this.loadingElement) {
            this.loadingElement.className = 'tm-comment-loading mp-comments-loading';
            this.loadingElement.innerHTML = `
                <div class="jc-card jc-skeleton mp-skeleton-card">
                    <div class="jc-bd">
                        <div class="jc-hdr mp-skeleton-header">
                            <div class="skeleton-block mp-skeleton-title-block"></div>
                            <div class="skeleton-block mp-skeleton-meta-block"></div>
                        </div>
                        <div class="jc-body-text">
                            <div class="skeleton-block mp-skeleton-line"></div>
                            <div class="skeleton-block mp-skeleton-line"></div>
                        </div>
                    </div>
                </div>
                <div class="jc-card jc-skeleton mp-skeleton-card">
                    <div class="jc-bd">
                        <div class="jc-hdr mp-skeleton-header">
                            <div class="skeleton-block mp-skeleton-title-block"></div>
                            <div class="skeleton-block mp-skeleton-meta-block"></div>
                        </div>
                        <div class="jc-body-text">
                            <div class="skeleton-block mp-skeleton-line"></div>
                            <div class="skeleton-block mp-skeleton-line"></div>
                        </div>
                    </div>
                </div>
                <div class="jc-card jc-skeleton mp-skeleton-card">
                    <div class="jc-bd">
                        <div class="jc-hdr mp-skeleton-header">
                            <div class="skeleton-block mp-skeleton-title-block"></div>
                            <div class="skeleton-block mp-skeleton-meta-block"></div>
                        </div>
                        <div class="jc-body-text">
                            <div class="skeleton-block mp-skeleton-line"></div>
                            <div class="skeleton-block mp-skeleton-line"></div>
                        </div>
                    </div>
                </div>
            `;
        }
        if (this.errorElement) this.errorElement.classList.add('is-hidden');
        if (this.commentsList) this.commentsList.classList.add('is-hidden');
    }

    /**
     * 显示错误提示与重试按钮
     */
    showError(msg) {
        if (this.loadingElement) this.loadingElement.classList.add('is-hidden');
        if (this.commentsList) this.commentsList.classList.add('is-hidden');
        if (this.errorElement) {
            this.errorElement.className = 'mp-comments-error';

            this.errorElement.innerHTML = `
                <div class="mp-error-card">
                    <p class="mp-error-title">${msg}</p>
                    <div class="mp-error-detail">
                        <span class="mp-error-detail-title">可能的原因：</span>
                        1. 目标网站（Jable/JAVLibrary）当前不可达或网络受限。<br>
                        2. 跨域网络请求未获得脚本管理器授权（请在 Tampermonkey 弹窗中选择“总是允许”）。<br>
                        3. 被 Cloudflare 防火墙人机挑战拦截。
                    </div>
                    <button class="tm-comment-retry-btn mp-error-retry-btn">重新采集</button>
                </div>
            `;
        }
    }

    /**
     * 用户点击重试重新载入评论
     */
    handleRetry(site) {
        console.log(`[CommentPanel] 用户触发重新加载评论数据... site: ${site || 'all'}`);

        if (site && this.sites[site]) {
            const targetSite = this.sites[site];
            targetSite.comments = [];
            targetSite.filteredComments = [];
            targetSite.currentPage = 1;
            targetSite.collectedPages = new Set();
            targetSite.hasMore = false;
            targetSite.status = 'loading';
            if (site === 'jable') CommentPanel.preloadCache.jableCommentsPromise = null;
            if (site === 'javlib') {
                CommentPanel.preloadCache.javlibVideoIdPromise = null;
                CommentPanel.preloadCache.javlibCommentsPromise = null;
                CommentPanel.preloadCache.javlibReviewsPromise = null;
                targetSite.videoId = '';
            }
            if (site === 'javdb') {
                CommentPanel.preloadCache.javdbMovieIdPromise = null;
                CommentPanel.preloadCache.javdbCommentsPromise = null;
                targetSite.movieId = '';
            }
            this.loadSiteComments(site, 1, true);
        } else {
            // 全量清除缓存并强制刷新
            CommentCacheManager.clear(this.videoCode);
            this.loadComments(1, true);
        }
    }

    /**
     * 触发加载更多指定数据源评论
     */
    triggerLoadMore(siteKey) {
        const site = this.sites[siteKey];
        if (!site || site.loading || !site.hasMore) return;
        logger.log(`[CommentPanel] 触发加载更多 ${site.name} 评论...`);
        this.loadSiteComments(siteKey, (site.currentPage || 1) + 1);
    }

    triggerLoadMoreJable() { return this.triggerLoadMore('jable'); }
    triggerLoadMoreJavlib() { return this.triggerLoadMore('javlib'); }
    triggerLoadMoreJavdb() { return this.triggerLoadMore('javdb'); }

    /**
     * 智能增量更新指定数据源的评论列表（杜绝已展开卡片被重新渲染折叠与滚动跳变）
     * @param {string} siteKey - 数据源键名
     * @returns {boolean} - 是否成功增量更新
     */
    patchSectionContent(siteKey) {
        const site = this.sites[siteKey];
        if (!site || !this.commentsList) return false;

        const sectionEl = this.commentsList.querySelector(`#tm-comment-section-${siteKey}`);
        if (!sectionEl) return false;

        const bodyEl = sectionEl.querySelector('.tm-comment-section-body');
        if (!bodyEl) return false;

        // 更新 Badge 状态文本
        const badgeEl = sectionEl.querySelector('.tm-comment-status-badge');
        if (badgeEl) {
            const badgeTextMap = {
                'loading': '采集中...',
                'unreachable': '不可达',
                'not_found': '未收录',
                'empty': '暂无评论',
                'cf_shield': '需验证',
                'mobile_unsupported': '移动端浏览器不支持',
                'loaded': `共 ${site.filteredComments.length}${site.hasMore ? '+' : ''} 条`
            };
            badgeEl.textContent = badgeTextMap[site.status] || '';
            badgeEl.className = `tm-comment-status-badge tm-status-badge-${site.status}`;
        }

        if (site.status === 'loaded') {
            const existingCards = bodyEl.querySelectorAll('.jc-stream-row[data-id], .jc-card[data-id]');
            const existingIdSet = new Set();
            existingCards.forEach(card => {
                const id = card.getAttribute('data-id');
                if (id) existingIdSet.add(id);
            });

            // 检查新增的评论卡片（若高能现场过滤激活，新加载评论同步仅保留含时间戳的高能评论）
            const isHighlightOnly = Boolean(this.isHighlightFilterActive);
            const allNewComments = site.filteredComments.filter(c => !existingIdSet.has(c.id));
            const newComments = isHighlightOnly
                ? allNewComments.filter((c) => isHighEnergyComment(c))
                : allNewComments;
            if (existingCards.length > 0 && newComments.length > 0) {
                // 清理旧的 end-marker 与 loader
                const endMarker = bodyEl.querySelector('.tm-comment-end-marker');
                if (endMarker) endMarker.remove();
                const bottomLoader = bodyEl.querySelector('.tm-comment-bottom-loader');
                if (bottomLoader) bottomLoader.remove();

                // 增量追加新卡片
                const fragment = document.createDocumentFragment();
                const tempDiv = document.createElement('div');
                tempDiv.innerHTML = newComments.map(c => this.renderCommentCard(c, true)).join('');
                while (tempDiv.firstChild) {
                    fragment.appendChild(tempDiv.firstChild);
                }
                bodyEl.appendChild(fragment);

                // 根据加载态追加状态指示器
                if (site.loading) {
                    const loader = document.createElement('div');
                    loader.className = 'tm-comment-bottom-loader tm-comment-loader-graphic';
                    loader.innerHTML = '<div class="dot"></div><div class="dot"></div><div class="dot"></div>';
                    bodyEl.appendChild(loader);
                } else if (!site.hasMore && !isHighlightOnly) {
                    const endDiv = document.createElement('div');
                    endDiv.className = 'tm-comment-end-marker';
                    endDiv.textContent = '-end-';
                    bodyEl.appendChild(endDiv);
                }

                // 记录新渲染卡片 ID
                newComments.forEach(c => this.renderedCommentIds.add(c.id));
                this.updateTabBar(); // 增量追加卡片后同步更新高能现场数字与计数
                setTimeout(() => this.updateFavoriteBadges(), 50);
                if (isHighlightOnly && site.hasMore && !site.loading) {
                    setTimeout(() => this.checkViewportFill(), 50);
                }
                return true;
            } else if (existingCards.length > 0 && newComments.length === 0) {
                // 内容无新卡片，仅更新加载器与 end-marker 状态
                const existingBottomLoader = bodyEl.querySelector('.tm-comment-bottom-loader');
                if (!site.loading && existingBottomLoader) {
                    existingBottomLoader.remove();
                }
                if (!site.hasMore && !isHighlightOnly && !bodyEl.querySelector('.tm-comment-end-marker')) {
                    const endDiv = document.createElement('div');
                    endDiv.className = 'tm-comment-end-marker';
                    endDiv.textContent = '-end-';
                    bodyEl.appendChild(endDiv);
                }
                this.updateTabBar();
                if (isHighlightOnly && site.hasMore && allNewComments.length > 0 && !site.loading) {
                    setTimeout(() => this.checkViewportFill(), 50);
                }
                return true;
            }
        }

        return false;
    }

    renderSectionHtml(siteKey) {
        return renderCommentSectionHtml(siteKey, {
            sites: this.sites,
            playerCore: this.playerCore,
            javlibVerifyingStatus: this.javlibVerifyingStatus,
            jableFailedDomain: this.jableFailedDomain,
            javlibFailedDomain: this.javlibFailedDomain,
            renderedCommentIds: this.renderedCommentIds,
            expandedCommentIds: this.expandedCommentIds,
            highlightOnly: this.isHighlightFilterActive,
            renderLoginBadge: (loginSiteKey) => this.renderLoginBadgeHtml(loginSiteKey)
        });
    }

    /**
     * 显示底部分区加载指示器
     */
    showBottomLoader(site) {
        if (!this.commentsList) return;
        const body = this.commentsList.querySelector(`#tm-comment-section-${site} .tm-comment-section-body`);
        if (!body) return;

        if (body.querySelector('.tm-comment-bottom-loader')) return;

        const loader = document.createElement('div');
        loader.className = 'tm-comment-bottom-loader tm-comment-loader-graphic';
        loader.innerHTML = `
            <div class="dot"></div>
            <div class="dot"></div>
            <div class="dot"></div>
        `;
        body.appendChild(loader);

        // 稍微向上滚动以确保加载器在视口内可见
        setTimeout(() => {
            if (body.scrollTop + body.clientHeight >= body.scrollHeight - 50) {
                body.scrollTop = body.scrollHeight - body.clientHeight;
            }
        }, 30);
    }

    /**
     * 隐藏底部分区加载指示器
     */
    hideBottomLoader(site) {
        if (!this.commentsList) return;
        const body = this.commentsList.querySelector(`#tm-comment-section-${site} .tm-comment-section-body`);
        const loader = body?.querySelector('.tm-comment-bottom-loader');
        if (loader) {
            loader.remove();
        }
    }

    updateCommentsCount() {
        this.totalCount = (this.jableTotalCount || 0) + (this.javlibTotalCount || 0) + (this.javdbTotalCount || 0);
        this.hasMore = (this.jableHasMore || false) || (this.javlibHasMore || false) || (this.javdbHasMore || false);
    }

    renderCommentCard(c, isNew = false) {
        return renderCommentCardHtml(c, {
            isNew,
            expandedCommentIds: this.expandedCommentIds,
            playerCore: this.playerCore
        });
    }

    renderCommentsList() {
        if (this._isCardSwipeAnimating) {
            this._pendingRenderAfterSwipe = true;
            return;
        }
        if (this.loadingElement) this.loadingElement.classList.add('is-hidden');
        if (this.errorElement) this.errorElement.classList.add('is-hidden');
        if (this.commentsList) this.commentsList.classList.remove('is-hidden');

        // 自动触发 JAVLibrary 校验监测
        if (this.javlibStatus === 'cf_shield' && !this.javlibAutoVerifyAttempted) {
            setTimeout(() => this.startJavlibBackgroundVerification(this.javlibFailedDomain), 50);
        }

        // 动态渲染三大数据源 Section HTML
        const sectionHtmlMap = {
            jable: this.renderSectionHtml('jable'),
            javdb: this.renderSectionHtml('javdb'),
            javlib: this.renderSectionHtml('javlib')
        };

        if (this.commentsList) {
            // 自动同步当前 DOM 中所有实际处于展开状态的评论 ID，杜绝刷新列表时折叠
            if (!this.expandedCommentIds) {
                this.expandedCommentIds = new Set();
            }
            const expandedEls = this.commentsList.querySelectorAll('.jc-card[data-id] .jc-body-text--collapsible[data-collapsed="false"]');
            expandedEls.forEach(el => {
                const card = el.closest('.jc-card');
                const cid = card ? card.getAttribute('data-id') : null;
                if (cid) this.expandedCommentIds.add(cid);
            });

            // 保存外层滚动容器与各 Section 体内部的滚动状态
            const listScrollTop = this.commentsList.scrollTop;
            const scrollPositions = {};
            const sectionBodies = this.commentsList.querySelectorAll('.tm-comment-section-body');
            sectionBodies.forEach(body => {
                const section = body.closest('.tm-comment-section');
                if (section && section.id) {
                    scrollPositions[section.id] = body.scrollTop;
                }
            });

            // 动态排序：有内容的靠前，无内容的靠后；同状态维持 [jable, javdb, javlib]
            const sections = [
                { key: 'jable', html: sectionHtmlMap.jable, hasContent: (this.filteredJableComments && this.filteredJableComments.length > 0) || this.jableStatus === 'loading' },
                { key: 'javdb', html: sectionHtmlMap.javdb, hasContent: (this.filteredJavdbComments && this.filteredJavdbComments.length > 0) || this.javdbStatus === 'loading' },
                { key: 'javlib', html: sectionHtmlMap.javlib, hasContent: (this.filteredJavlibComments && this.filteredJavlibComments.length > 0) || this.javlibStatus === 'loading' }
            ];
            sections.sort((a, b) => {
                if (a.hasContent && !b.hasContent) return -1;
                if (!a.hasContent && b.hasContent) return 1;
                return 0;
            });

            // 渲染 "-1 屏" AI 简报容器 + 各平台评论区
            const orderedSections = [];
            if (LlmService.isFeatureEnabled('featureCommentBrief')) {
                orderedSections.push({ key: 'ai', html: this.renderAiSectionHtml() });
            }
            orderedSections.push(...sections);

            this.commentsList.innerHTML = orderedSections.map(s => s.html).join('');
            this._hydrateAiSectionDom();

            // 绑定登录 Badge 点击事件
            this.bindAllLoginBadgeEvents();

            // 还原各板块内部滚动高度与外层列表滚动高度
            const newSectionBodies = this.commentsList.querySelectorAll('.tm-comment-section-body');
            newSectionBodies.forEach(body => {
                const section = body.closest('.tm-comment-section');
                if (section && section.id && scrollPositions[section.id] !== undefined) {
                    body.scrollTop = scrollPositions[section.id];
                }
            });
            if (listScrollTop > 0) {
                this.commentsList.scrollTop = listScrollTop;
            }

            // 绑定去手动验证链接的点击事件
            const verifyLinks = this.commentsList.querySelectorAll('.tm-comments-verify-link');
            verifyLinks.forEach(link => {
                link.addEventListener('click', () => {
                    if (typeof GM_setValue === 'function') {
                        GM_setValue('javlib_verifying', true);
                        GM_setValue('javlib_verifying_start_time', Date.now());
                    }
                    this.startSignalListener();
                });
            });

            // 绑定验证重试按钮 (JAVLibrary)
            const verifyRetryBtn = this.commentsList.querySelector('.tm-comments-verify-retry-btn, .tm-comment-retry-btn');
            if (verifyRetryBtn) {
                verifyRetryBtn.addEventListener('click', (e) => {
                    e.stopPropagation();
                    logger.log('用户手动点击 JAVLibrary 重试，清除历史验证状态并重载...');
                    this.javlibAutoVerifyAttempted = false;
                    this.javlibCfShield = false;
                    this.javlibVerifyingStatus = '';
                    this.handleRetry('javlib');
                });
            }

            // 绑定验证重试按钮 (Jable)
            const jableVerifyRetryBtn = this.commentsList.querySelector('.tm-jable-verify-retry-btn');
            if (jableVerifyRetryBtn) {
                jableVerifyRetryBtn.addEventListener('click', (e) => {
                    e.stopPropagation();
                    logger.log('用户手动点击 Jable.tv 重试，清除历史验证状态并重载...');
                    this.jableStatus = 'loading';
                    this.handleRetry('jable');
                });
            }

            // 绑定验证重试按钮 (JavDB)
            const javdbVerifyRetryBtn = this.commentsList.querySelector('.tm-javdb-verify-retry-btn');
            if (javdbVerifyRetryBtn) {
                javdbVerifyRetryBtn.addEventListener('click', (e) => {
                    e.stopPropagation();
                    logger.log('用户手动点击 JavDB 重试...');
                    this.javdbStatus = 'loading';
                    this.loadJavdbComments(1);
                });
            }

            // 绑定复制日志按钮
            const copyLogsBtns = this.commentsList.querySelectorAll('.tm-comments-verify-copy-logs-btn');
            copyLogsBtns.forEach(btn => {
                btn.addEventListener('click', async (e) => {
                    e.stopPropagation();
                    const isJavlibSection = btn.closest('#tm-comment-section-javlib') !== null;
                    const filterKeywords = isJavlibSection
                        ? ['javlib', 'c97k.com', 'CrossDomainBridge', 'iframe', 'shadow']
                        : ['jable', 'fs1.app'];

                    const siteName = isJavlibSection ? 'JAVLibrary' : 'Jable.tv';

                    if (await logger.copyLogs(filterKeywords)) {
                        Toast(_f('commentLogCopied', { site: siteName }), 3000, 'success');
                    } else {
                        Toast(__('commentLogCopyFailed'), 3000, 'error');
                    }
                });
            });

            // 绑定分区头部的点击事件以实现手风琴折叠/展开交替
            const jableHdr = this.commentsList.querySelector('#tm-comment-section-jable .tm-comment-section-hdr');
            if (jableHdr) {
                jableHdr.addEventListener('click', () => this.toggleSectionCollapse('jable'));
            }

            const javlibHdr = this.commentsList.querySelector('#tm-comment-section-javlib .tm-comment-section-hdr');
            if (javlibHdr) {
                javlibHdr.addEventListener('click', () => this.toggleSectionCollapse('javlib'));
            }

            const javdbHdr = this.commentsList.querySelector('#tm-comment-section-javdb .tm-comment-section-hdr');
            if (javdbHdr) {
                javdbHdr.addEventListener('click', () => this.toggleSectionCollapse('javdb'));
            }

            // 记录当前已渲染的评论ID，以便下一页追加时能够识别出新评论
            (this.filteredJableComments || []).forEach(c => this.renderedCommentIds.add(c.id));
            (this.filteredJavlibComments || []).forEach(c => this.renderedCommentIds.add(c.id));
            (this.filteredJavdbComments || []).forEach(c => this.renderedCommentIds.add(c.id));

            // 同步当前激活源与水平标签栏状态 (Direction B: Linear Minimalist)
            this.syncActiveSourceView();
            this.updateTabBar();

            // 当分区没有被评论填满（没有出现滚动条）且仍有更多评论可加载时，自动触发加载下一页
            this.updateFavoriteBadges();
            setTimeout(() => this.checkViewportFill(), 150);
            setTimeout(() => this.updateFavoriteBadges(), 50);
        }
    }

    _cleanupCardSwipeState() {
        if (this._cardSwipeAnimTimer) {
            clearTimeout(this._cardSwipeAnimTimer);
            this._cardSwipeAnimTimer = null;
        }
        this._isCardSwipeAnimating = false;
        this._isCardSwipeDragging = false;
        if (!this.commentsList) return;
        this.commentsList.classList.remove('is-swiping-cards');
        const sections = this.commentsList.querySelectorAll('.tm-comment-section');
        sections.forEach(sec => {
            sec.classList.remove('is-swipe-active', 'is-swipe-adjacent');
            sec.style.transform = '';
            sec.style.transition = '';
            sec.style.top = '';
        });
    }

    /**
     * 切换当前激活的数据源标签或 "-1 屏" AI 简报 (Direction B: Linear Minimalist)
     * @param {string} siteKey 'ai' | 'jable' | 'javdb' | 'javlib'
     * @param {Object} [options] { animate?: boolean }
     */
    setActiveSource(siteKey, options = {}) {
        if (!siteKey || !['ai', 'jable', 'javdb', 'javlib'].includes(siteKey)) return;
        const prevSource = this.activeCommentSource;
        this.activeCommentSource = siteKey;
        this._userSelectedCommentSource = siteKey;
        if (siteKey === 'ai') {
            this._aiBriefUnread = false;
        } else {
            try {
                localStorage.setItem('mp_active_comment_source', siteKey);
            } catch (_) {}
        }

        if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
            try { navigator.vibrate(10); } catch (_) {}
        }

        const shouldAnimate = options.animate !== false
            && prevSource !== siteKey
            && this.commentsList
            && typeof requestAnimationFrame === 'function';

        if (shouldAnimate) {
            const enabledKeys = this.getViewSources().map(s => s.key);
            const oldIndex = enabledKeys.indexOf(prevSource);
            const newIndex = enabledKeys.indexOf(siteKey);
            const outgoing = this.commentsList.querySelector(`#tm-comment-section-${prevSource}`);
            const incoming = this.commentsList.querySelector(`#tm-comment-section-${siteKey}`);

            if (outgoing && incoming && oldIndex !== -1 && newIndex !== -1 && outgoing !== incoming) {
                this._cleanupCardSwipeState();
                this._isCardSwipeAnimating = true;
                const direction = newIndex > oldIndex ? 1 : -1;
                const stageWidth = this.commentsList.clientWidth || (typeof window !== 'undefined' ? window.innerWidth : 360) || 360;
                const step = stageWidth + 12;
                const scrollTopOffset = this.commentsList.scrollTop || 0;

                this.commentsList.classList.add('is-swiping-cards');
                outgoing.classList.add('is-active-source', 'is-swipe-active');
                outgoing.classList.remove('is-hidden-source');
                outgoing.style.transition = 'none';
                outgoing.style.transform = 'translate3d(0, 0, 0)';

                incoming.classList.remove('is-hidden-source', 'is-collapsed');
                incoming.classList.add('is-swipe-adjacent');
                incoming.style.top = `${scrollTopOffset}px`;
                incoming.style.transition = 'none';
                incoming.style.transform = `translate3d(${direction * step}px, 0, 0)`;

                this.updateTabBar();

                requestAnimationFrame(() => {
                    requestAnimationFrame(() => {
                        if (!this._isCardSwipeAnimating) return;
                        const slideTransition = 'transform 0.28s cubic-bezier(0.22, 1, 0.36, 1)';
                        outgoing.style.transition = slideTransition;
                        incoming.style.transition = slideTransition;
                        outgoing.style.transform = `translate3d(${-direction * step}px, 0, 0)`;
                        incoming.style.transform = 'translate3d(0, 0, 0)';
                    });
                });

                this._cardSwipeAnimTimer = setTimeout(() => {
                    this._cleanupCardSwipeState();
                    if (this.commentsList) this.commentsList.scrollTop = 0;
                    const targetSite = this.sites[siteKey];
                    if (siteKey !== 'ai' && targetSite && targetSite.status === 'idle') {
                        this.loadSiteComments(siteKey, 1);
                    }
                    this.syncActiveSourceView();
                    this.updateTabBar();
                    if (siteKey === 'ai') {
                        this._maybeAutoGenerateOnEnterAiScreen();
                    }
                    if (this._pendingRenderAfterSwipe) {
                        this._pendingRenderAfterSwipe = false;
                        this.renderCommentsList();
                    }
                    setTimeout(() => this.checkViewportFill(), 50);
                }, 310);
                return;
            }
        }

        // 切换源时复位滚动条至顶部，避免旧源的滚动距离导致新源内容滚出视口
        if (this.commentsList) {
            this.commentsList.scrollTop = 0;
        }

        // 关键自愈：如果目标源尚未发起加载或处于空闲态，先触发首次采集再同步视图，避免被兜底跳回默认源
        const targetSite = this.sites[siteKey];
        if (siteKey !== 'ai' && targetSite && targetSite.status === 'idle') {
            this.loadSiteComments(siteKey, 1);
        }

        this.syncActiveSourceView();
        this.updateTabBar();
        if (siteKey === 'ai') {
            this._maybeAutoGenerateOnEnterAiScreen();
        }

        // 切换后若视口未填满，检查自动触发分页加载（AI 简报屏无分页）
        if (siteKey !== 'ai') {
            setTimeout(() => this.checkViewportFill(), 50);
        }
    }

    /**
     * 切换时间戳高能评论过滤状态 (Direction B: Linear Minimalist)
     * @param {boolean} [forceState] 可选强制指定开启/关闭
     */
    toggleHighlightFilter(forceState) {
        if (typeof forceState === 'boolean') {
            this.isHighlightFilterActive = forceState;
        } else {
            this.isHighlightFilterActive = !this.isHighlightFilterActive;
        }

        if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
            try { navigator.vibrate([10, 20, 10]); } catch (_) {}
        }

        if (this.commentFilterPill) {
            this.commentFilterPill.classList.toggle('is-active', Boolean(this.isHighlightFilterActive));
        }

        this.renderCommentsList();

        if (this.isHighlightFilterActive) {
            Toast(__('commentFilterOnToast'), 1600, 'info');
        } else {
            Toast(__('commentFilterOffToast'), 1400, 'info');
        }
    }

    /**
     * 同步当前激活源视图（仅展示激活源，隐藏非激活源）
     */
    syncActiveSourceView() {
        if (!this.commentsList) return;

        const validSources = this.getViewSources().map(s => s.key);
        if (!validSources.includes(this.activeCommentSource)) {
            this.activeCommentSource = this.getEnabledCommentSources()[0]?.key || 'jable';
        }

        // 当用户停留在评论区且当前评论源无内容时，自动切换至首个有内容的评论源（永不误切走 "-1 屏" AI 视图）
        if (this.activeCommentSource !== 'ai') {
            const curSite = this.sites[this.activeCommentSource];
            const curHasContent = curSite && (curSite.status === 'loading' || (curSite.filteredComments && curSite.filteredComments.length > 0));
            const isExplicitUserChoice = this._userSelectedCommentSource === this.activeCommentSource;
            if (!curHasContent && !isExplicitUserChoice) {
                const alternativeSource = ['jable', 'javdb', 'javlib'].find(k => {
                    const s = this.sites[k];
                    return validSources.includes(k) && s && ((s.filteredComments && s.filteredComments.length > 0) || s.status === 'loading');
                });
                if (alternativeSource) {
                    this.activeCommentSource = alternativeSource;
                }
            }
        }

        const isAiView = this.activeCommentSource === 'ai';
        this.commentFilterPill?.classList.toggle('is-ai-hidden', isAiView);
        const fabEl = this.commentsPanel?.querySelector('.tm-comment-fab-btn');
        fabEl?.classList.toggle('is-ai-hidden', isAiView);

        const sections = this.commentsList.querySelectorAll('.tm-comment-section');
        sections.forEach(sec => {
            const siteKey = sec.getAttribute('data-site');
            const isEnabled = validSources.includes(siteKey);
            if (!isEnabled) {
                sec.classList.remove('is-active-source');
                sec.classList.add('is-hidden-source');
                sec.style.display = 'none';
                return;
            }

            sec.style.display = '';
            if (siteKey === this.activeCommentSource) {
                sec.classList.add('is-active-source');
                sec.classList.remove('is-hidden-source');
                sec.classList.remove('is-collapsed');
            } else {
                sec.classList.remove('is-active-source');
                sec.classList.add('is-hidden-source');
            }
        });
    }

    /**
     * 更新顶部水平标签栏各平台计数、"-1 屏" AI 简报入口与高能筛选统计
     */
    updateTabBar() {
        if (!this.commentsPanel) return;

        const viewSources = this.getViewSources();
        const enabledKeys = viewSources.map(s => s.key);
        const tabStrip = this.commentsPanel.querySelector('.tm-comment-tab-strip');

        if (!enabledKeys.includes(this.activeCommentSource) && viewSources.length > 0) {
            this.activeCommentSource = this.getEnabledCommentSources()[0]?.key || viewSources[0].key;
            this.syncActiveSourceView();
        }

        const isAiView = this.activeCommentSource === 'ai';
        this.commentFilterPill?.classList.toggle('is-ai-hidden', isAiView);
        const fabEl = this.commentsPanel.querySelector('.tm-comment-fab-btn');
        fabEl?.classList.toggle('is-ai-hidden', isAiView);

        if (tabStrip) {
            tabStrip.innerHTML = viewSources.map(s => {
                const isActive = s.key === this.activeCommentSource;
                if (s.isAiScreen) {
                    const hasData = Boolean(this._aiBriefData?.brief);
                    const hlCount = this._aiBriefData?.graph?.highlights?.length || this._aiBriefData?.brief?.timestamps?.length || 0;
                    const isUnreadReady = hasData && Boolean(this._aiBriefUnread) && !isActive;
                    const clsList = ['tm-comment-tab-item', 'tm-comment-tab-ai'];
                    if (isActive) clsList.push('is-active');
                    if (this._aiBriefLoading) clsList.push('is-ai-loading');
                    if (hasData) clsList.push('is-ai-ready');
                    if (isUnreadReady) clsList.push('is-ai-unread');

                    let tailHtml = '';
                    if (this._aiBriefLoading) {
                        tailHtml = '<span class="tm-tab-count">...</span>';
                    } else if (isUnreadReady) {
                        const readyText = __('commentAiTabReady') || '可查看';
                        const pillText = hlCount > 0 ? `${readyText} · ${hlCount}` : readyText;
                        tailHtml = `<span class="tm-ai-ready-badge">${pillText}</span><span class="tm-ai-ready-dot" aria-hidden="true"></span>`;
                    } else if (hlCount > 0) {
                        tailHtml = `<span class="tm-tab-count">${hlCount}</span>`;
                    } else if (hasData) {
                        tailHtml = '<span class="tm-ai-ready-dot is-viewed" aria-hidden="true"></span>';
                    }
                    const tabTitle = isUnreadReady
                        ? (__('commentAiTabReadyTitle') || 'AI 简报已就绪，点击查看')
                        : s.label;
                    return `
                        <button type="button" class="${clsList.join(' ')}" data-site="ai" title="${esc(tabTitle)}" aria-label="${esc(tabTitle)}">
                            ${ICON_SPARKLES}
                            <span class="tm-tab-name">${s.label}</span>
                            ${tailHtml}
                        </button>
                    `;
                }
                const site = this.sites[s.key];
                let countText = '0';
                if (site) {
                    if (site.status === 'loading') {
                        countText = '...';
                    } else if (site.status === 'loaded') {
                        const count = site.filteredComments ? site.filteredComments.length : 0;
                        countText = `${count}${site.hasMore ? '+' : ''}`;
                    }
                }
                return `
                    <button type="button" class="tm-comment-tab-item ${isActive ? 'is-active' : ''}" data-site="${s.key}">
                        <span class="tm-tab-name">${s.label}</span>
                        <span class="tm-tab-count">${countText}</span>
                    </button>
                `;
            }).join('');
        }

        if (this.commentFilterPill) {
            this.commentFilterPill.classList.toggle('is-active', Boolean(this.isHighlightFilterActive));
            const filterCountEl = this.commentFilterPill.querySelector('.tm-filter-count');
            if (filterCountEl) {
                const curSite = this.sites[this.activeCommentSource];
                const comments = (curSite?.filteredComments && curSite.filteredComments.length > 0)
                    ? curSite.filteredComments
                    : (curSite?.comments || []);
                const highlightCount = comments.filter((c) => isHighEnergyComment(c)).length;
                filterCountEl.textContent = String(highlightCount);
                filterCountEl.classList.toggle('is-hidden', highlightCount === 0);
            }
        }
        this.refreshAiBriefVisibility();
    }

    _collectAllLoadedComments() {
        const merged = [];
        const seen = new Set();
        Object.values(this.sites || {}).forEach((site) => {
            (site?.comments || []).forEach((item) => {
                if (!item) return;
                const key = item.id || item.site_comment_id || `${item.user || ''}:${item.rawText || item.text || ''}`;
                if (seen.has(key)) return;
                seen.add(key);
                merged.push(item);
            });
        });
        return merged;
    }

    /** 专供 AI 上下文：过滤灌水 / 广告 / 无意义水评，仅保留有效评论 */
    _collectAiEligibleComments() {
        const all = this._collectAllLoadedComments();
        return all.filter((item) => {
            if (!item) return false;
            if (item.spam?.label === 'SPAM') return false;
            const raw = String(item.rawText || item.text || item.content || '').trim();
            if (raw.length < 3) return false;
            return classifyComment(raw).label !== 'SPAM';
        });
    }

    _collectHighlightFusionContext() {
        const subMgr = this.controlManager?.subtitleManager || this.playerCore?.controlManager?.subtitleManager || null;
        const heatmapMgr = this.controlManager?.heatmapManager || this.playerCore?.heatmapManager || null;
        const dur = this.targetVideo ? getVideoDurationSeconds(this.targetVideo) : 0;
        const cfg = LlmService.getConfig();
        const altTrack = subMgr?.getAltTrackForLlm?.() || null;
        return {
            cues: Array.isArray(subMgr?.cues) ? subMgr.cues : [],
            subtitleQuality: subMgr?.getSubtitleQuality?.() || null,
            subtitleAiQuality: subMgr?.activeItem?.aiQuality || null,
            altCues: Array.isArray(altTrack?.cues) ? altTrack.cues : null,
            altTitle: altTrack?.title || '',
            crowdPeaks: [],
            videoDuration: dur || 0,
            vibeTags: Array.isArray(cfg?.vibeTags) ? cfg.vibeTags : [],
            heatmapMgr
        };
    }

    _applyHighlightGraphToComments(graph) {
        if (!graph) return;
        this._activeHighlightGraph = graph;
        const comments = this._collectAllLoadedComments();
        const dur = this.targetVideo ? getVideoDurationSeconds(this.targetVideo) : 0;
        const heuristicCountdowns = detectCountdownComments(comments, dur || 0);
        const insightsMap = graph.commentInsights || {};
        let touched = false;

        comments.forEach((c) => {
            if (!c) return;
            const cid = c.id !== undefined && c.id !== null ? String(c.id) : '';
            const insight = cid ? insightsMap[cid] : null;
            if (insight) {
                c._aiInsight = insight;
                touched = true;
            }
            const shouldConvertCountdown = !c._userToggledCountdown && !c.countdownApplied && Array.isArray(c.timestamps) && c.timestamps.length > 0 && (
                Boolean(insight?.isCountdown) || heuristicCountdowns.has(cid)
            );
            if (shouldConvertCountdown && dur > 0) {
                c.countdownApplied = true;
                c.countdownAutoDetected = true;
                c.timestamps = applyCommentCountdown(c.timestamps, dur, true);
                c.textHtml = highlightCommentText(c.rawText || c.text, c.timestamps, c.avcodes || [], { contextPrefix: this.videoCode });
                touched = true;
            }
        });

        const heatmapMgr = this.controlManager?.heatmapManager || this.playerCore?.heatmapManager || null;
        if (heatmapMgr) {
            heatmapMgr.setHighlightAnchors(
                Array.isArray(graph.highlights) ? graph.highlights : [],
                Array.isArray(graph.skipZones) ? graph.skipZones : []
            );
        }
        if (touched) {
            this.renderCommentsList();
        }
    }

    _areContextsSettledForAi() {
        if (this._initialCommentsPromise || this._allCommentsDrainPromise) return false;
        const enabledKeys = this.getEnabledCommentSources().map((s) => s.key);
        const commentsPending = enabledKeys.some((k) => {
            const st = this.sites?.[k];
            return Boolean(st && (st.status === 'loading' || st.loading || st.hasMore));
        });
        if (commentsPending) return false;

        const subMgr = this.controlManager?.subtitleManager || this.playerCore?.controlManager?.subtitleManager || null;
        if (subMgr && (subMgr._initPromise || subMgr._searching || subMgr._searchPromise || subMgr._autoPickPromise || subMgr._busyId || subMgr._applyPromise)) {
            return false;
        }
        return true;
    }

    refreshAiBriefVisibility() {
        const enabled = LlmService.isFeatureEnabled('featureCommentBrief');
        const comments = this._collectAiEligibleComments();
        if (!enabled) {
            this._aiBriefData = null;
            this._aiBriefUnread = false;
            this._hydrateAiSectionDom();
            const heatmapMgr = this.controlManager?.heatmapManager || this.playerCore?.heatmapManager || null;
            heatmapMgr?.setHighlightAnchors?.([], []);
            return;
        }
        if (!this._aiBriefLoading && this._areContextsSettledForAi() && (comments.length > 0 || this._collectHighlightFusionContext().cues.length > 0) && this.videoCode) {
            const subLen = this._collectHighlightFusionContext().cues.length;
            const cacheProbeKey = `${this.videoCode}:${comments.length}:${subLen}`;
            if (this._aiBriefCheckedKey !== cacheProbeKey) {
                this._aiBriefCheckedKey = cacheProbeKey;
                this._loadCachedAiBrief(comments);
            }
        }
    }

    /** 构造 "-1 屏" AI 简报的 HTML 分区骨架 */
    renderAiSectionHtml() {
        const isActive = this.activeCommentSource === 'ai';
        return `
            <div id="tm-comment-section-ai" class="tm-comment-section ${isActive ? 'is-active-source' : 'is-hidden-source'}" data-site="ai">
                <div class="tm-comment-section-hdr"><span class="tm-comment-section-title">AI 选片导览</span></div>
                <div class="tm-comment-section-body mp-ai-screen-body"></div>
            </div>
        `;
    }

    _collectActiveCommentSourceLabels() {
        return Object.values(this.sites || {})
            .filter((s) => Array.isArray(s?.comments) && s.comments.length > 0)
            .map((s) => s.name || s.key)
            .filter(Boolean);
    }

    /** 首次进入播放器且全量评论与优选字幕就绪后，静默检查 7 天缓存并按需自动生成 AI 简报 */
    async _maybeAutoGenerateOnPlayerEnter() {
        if (!LlmService.isFeatureEnabled('featureCommentBrief')) return;
        if (this._aiBriefLoading || this._aiBriefData || this._aiBriefError) return;
        const code = String(this.videoCode || '').trim().toUpperCase();
        if (!code) return;
        if (!this._autoAiAttemptedCodes) this._autoAiAttemptedCodes = new Set();
        if (this._autoAiAttemptedCodes.has(code)) return;
        this._autoAiAttemptedCodes.add(code);

        if (this._areContextsSettledForAi()) {
            const comments = this._collectAiEligibleComments();
            await this._loadCachedAiBrief(comments);
            if (String(this.videoCode || '').trim().toUpperCase() !== code) return;
            if (this._aiBriefData || this._aiBriefLoading) return;
        }
        await this.generateAiBrief({ forceRefresh: false, silent: true });
    }

    /** 切换到 "-1 屏" AI 简报时若尚无结果或错误，静默自动触发一次分析 */
    _maybeAutoGenerateOnEnterAiScreen() {
        if (!LlmService.isFeatureEnabled('featureCommentBrief')) return;
        if (this._aiBriefLoading || this._aiBriefData || this._aiBriefError) return;
        const code = String(this.videoCode || '').trim().toUpperCase();
        if (!code) return;
        if (!this._autoAiAttemptedCodes) this._autoAiAttemptedCodes = new Set();
        if (this._autoAiAttemptedCodes.has(code)) return;
        this._autoAiAttemptedCodes.add(code);
        this.generateAiBrief();
    }

    /** 字幕稍后完成下载与挂载时自动刷新缓存匹配或补全之前降级运行的 AI 简报 */
    async onSubtitleApplied(avcode) {
        const code = String(avcode || '').trim().toUpperCase();
        if (!code || code !== String(this.videoCode || '').trim().toUpperCase()) return;
        const comments = this._collectAiEligibleComments();
        this._aiBriefCheckedKey = '';
        await this._loadCachedAiBrief(comments);
        if (this._pendingAiSubtitleUpgrade === code && !this._aiBriefLoading) {
            this._pendingAiSubtitleUpgrade = '';
            this.generateAiBrief({ silent: true });
        } else if (!this._aiBriefData && !this._aiBriefLoading) {
            this._autoAiAttemptedCodes?.delete(code);
            this._maybeAutoGenerateOnPlayerEnter();
        } else {
            this._hydrateAiSectionDom();
            this.updateTabBar();
        }
    }

    /**
     * 后台全量排空所有已启用站点的剩余分页评论（并发跨站、单站顺序翻页，遇到无新增/风控/上限自动收敛）
     * @param {{ maxPagesPerSite?: number, timeoutMs?: number, pageDelayMs?: number }} [options]
     * @returns {Promise<{ drainedPages: number, timedOut: boolean }>}
     */
    async drainAllCommentPages({ maxPagesPerSite = 15, timeoutMs = 25000, pageDelayMs = 120 } = {}) {
        const targetCode = String(this.videoCode || '');
        if (!targetCode) return { drainedPages: 0, timedOut: false };
        if (this._allCommentsDrainPromise && this._allCommentsDrainCode === targetCode) {
            return this._allCommentsDrainPromise;
        }

        const deadline = Date.now() + Math.max(1000, Number(timeoutMs) || 25000);
        const run = (async () => {
            if (this._initialCommentsPromise) {
                const initBudget = Math.max(200, Math.min(10000, deadline - Date.now()));
                await Promise.race([
                    Promise.resolve(this._initialCommentsPromise).catch(() => {}),
                    new Promise((r) => setTimeout(r, initBudget))
                ]);
            }
            if (this.videoCode !== targetCode) return { drainedPages: 0, timedOut: false };

            const enabledKeys = this.getEnabledCommentSources().map((s) => s.key);
            let drainedPages = 0;
            const stopStatuses = new Set(['cf_shield', 'not_found', 'unreachable', 'mobile_unsupported']);

            const drainSite = async (key) => {
                while (this.videoCode === targetCode && Date.now() < deadline) {
                    const st = this.sites?.[key];
                    if (!st || !st.hasMore) break;
                    if (stopStatuses.has(st.status)) break;
                    const curPage = Number(st.currentPage) || 1;
                    if (curPage >= maxPagesPerSite) break;
                    const nextPage = curPage + 1;
                    if (st.collectedPages?.has(nextPage)) break;

                    const prevLen = Array.isArray(st.comments) ? st.comments.length : 0;
                    await this.loadSiteComments(key, nextPage).catch(() => {});
                    if (this.videoCode !== targetCode) break;

                    drainedPages += 1;
                    const afterLen = Array.isArray(st.comments) ? st.comments.length : 0;
                    if (afterLen <= prevLen && !st.hasMore) break;
                    if (afterLen === prevLen && st.collectedPages?.has(nextPage)) break;

                    if (st.hasMore && pageDelayMs > 0 && Date.now() + pageDelayMs < deadline) {
                        await new Promise((r) => setTimeout(r, pageDelayMs));
                    }
                }
            };

            const leftMs = Math.max(0, deadline - Date.now());
            let timedOut = false;
            if (leftMs > 0 && enabledKeys.length > 0) {
                const raceRes = await Promise.race([
                    Promise.allSettled(enabledKeys.map((k) => drainSite(k))).then(() => 'done'),
                    new Promise((r) => setTimeout(() => r('timeout'), leftMs))
                ]);
                timedOut = raceRes === 'timeout';
            }
            return { drainedPages, timedOut };
        })().finally(() => {
            if (this._allCommentsDrainCode === targetCode) {
                this._allCommentsDrainPromise = null;
                this._allCommentsDrainCode = '';
            }
        });

        this._allCommentsDrainCode = targetCode;
        this._allCommentsDrainPromise = run;
        return run;
    }

    async _waitForContextsReady({ silent = false, drainTimeoutMs = 25000, subTimeoutMs = 12000 } = {}) {
        const waitStartedAt = Date.now();
        const subMgr = this.controlManager?.subtitleManager || this.playerCore?.controlManager?.subtitleManager || null;
        const enabledKeys = this.getEnabledCommentSources().map((s) => s.key);
        const anySiteLoading = enabledKeys.some((k) => this.sites[k]?.status === 'loading');
        const anySiteHasMore = enabledKeys.some((k) => Boolean(this.sites[k]?.hasMore));
        const waitedInitialComments = Boolean(this._initialCommentsPromise || anySiteLoading);
        const waitedSubSearch = Boolean(subMgr?._searchPromise || subMgr?._searching || subMgr?._initPromise);
        const beforeCount = this._collectAiEligibleComments().length;

        if (!silent && (waitedInitialComments || anySiteHasMore || waitedSubSearch || subMgr?._autoPickPromise || subMgr?.waitUntilReady)) {
            Toast(__('aiWaitContexts'), 2200, 'info');
        }

        const drainPromise = (waitedInitialComments || anySiteHasMore)
            ? this.drainAllCommentPages({ maxPagesPerSite: 15, timeoutMs: drainTimeoutMs })
            : Promise.resolve({ drainedPages: 0, timedOut: false });

        const subPromise = typeof subMgr?.waitUntilReady === 'function'
            ? subMgr.waitUntilReady({ timeoutMs: subTimeoutMs })
            : Promise.allSettled([
                subMgr?._searchPromise ? Promise.race([subMgr._searchPromise, new Promise((r) => setTimeout(r, subTimeoutMs))]) : Promise.resolve(),
                subMgr?._autoPickPromise ? Promise.race([subMgr._autoPickPromise, new Promise((r) => setTimeout(r, subTimeoutMs))]) : Promise.resolve(),
                subMgr?._applyPromise ? Promise.race([subMgr._applyPromise, new Promise((r) => setTimeout(r, subTimeoutMs))]) : Promise.resolve()
            ]);

        const [drainSettled] = await Promise.all([drainPromise, subPromise]);
        const waitedSubAutoPick = Boolean(waitedSubSearch || subMgr?._autoPickPromise);
        const backfillTriggered = (drainSettled?.drainedPages || 0) > 0;

        const subCuesReadyCount = Array.isArray(subMgr?.cues) ? subMgr.cues.length : 0;
        const subAutoPickStillPending = Boolean(
            (subMgr?._initPromise || subMgr?._searching || subMgr?._searchPromise || subMgr?._autoPickPromise || subMgr?._busyId || subMgr?._applyPromise) &&
            subCuesReadyCount === 0
        );

        if (this.videoCode && AiDebugLogger.isEnabled()) {
            const afterComments = this._collectAllLoadedComments();
            AiDebugLogger.recordCommentsState(this.videoCode, 'waitGate', {
                totalWaitMs: Date.now() - waitStartedAt,
                waitedInitialComments,
                waitedSubSearch,
                waitedSubAutoPick,
                backfillTriggered,
                drainedPages: drainSettled?.drainedPages || 0,
                drainTimedOut: Boolean(drainSettled?.timedOut),
                beforeCount,
                afterCount: afterComments.length,
                subCuesReadyCount,
                subAutoPickStillPending
            });
        }
        return { subStillPending: subAutoPickStillPending };
    }

    async _loadCachedAiBrief(comments) {
        const targetCode = this.videoCode || '';
        const ctx = this._collectHighlightFusionContext();
        if (!targetCode || ((!Array.isArray(comments) || !comments.length) && !ctx.cues.length)) return;
        try {
            const metadata = AvMetadataService.getCachedOrDom(targetCode);
            const dur = this.targetVideo ? getVideoDurationSeconds(this.targetVideo) : 0;
            if (LlmService.isFeatureEnabled('featureHighlightFusion')) {
                const fusionHit = await getCachedHighlightGraph({
                    avcode: targetCode,
                    cues: ctx.cues,
                    subtitleQuality: ctx.subtitleQuality,
                    subtitleAiQuality: ctx.subtitleAiQuality,
                    comments: comments || [],
                    crowdPeaks: ctx.crowdPeaks,
                    videoDuration: dur || ctx.videoDuration || 0,
                    vibeTags: ctx.vibeTags,
                    metadata
                });
                if (this.videoCode === targetCode && fusionHit?.hit && fusionHit.graph) {
                    this._applyHighlightGraphToComments(fusionHit.graph);
                    this._renderAiBriefCard(fusionHit.graph.brief, fusionHit.graph, {
                        fromCache: true,
                        cachedAt: fusionHit.cachedAt || 0
                    });
                    return;
                }
            }
            const res = await getCachedCommentBrief({ avcode: targetCode, comments: comments || [], videoDuration: dur || 0, metadata });
            if (
                this.videoCode !== targetCode ||
                !LlmService.isFeatureEnabled('featureCommentBrief') ||
                !res?.hit ||
                !res.brief
            ) {
                return;
            }
            this._renderAiBriefCard(res.brief, null, {
                fromCache: true,
                cachedAt: res.cachedAt || 0
            });
        } catch (_) {}
    }

    async generateAiBrief({ forceRefresh = false, silent = false } = {}) {
        if (this._aiBriefLoading) return;
        if (!LlmService.isFeatureEnabled('featureCommentBrief')) {
            if (!silent) Toast(__('aiBriefNeedEnabled'), 2400, 'info');
            return;
        }
        const targetCode = this.videoCode || '';
        this._aiBriefLoading = true;
        this._aiBriefError = '';
        this._hydrateAiSectionDom();
        this.updateTabBar();
        try {
            let subStillPending = false;
            if (!forceRefresh) {
                const gate = await this._waitForContextsReady({ silent });
                subStillPending = Boolean(gate?.subStillPending);
            }
            const comments = this._collectAiEligibleComments();
            const ctx = this._collectHighlightFusionContext();
            if (!comments.length && !ctx.cues.length) {
                this._aiBriefError = __('aiErrNoFusionData');
                if (!silent) Toast(this._aiBriefError, 2000, 'info');
                return;
            }
            const commentSources = this._collectActiveCommentSourceLabels();
            const metadata = await AvMetadataService.getMetadata(targetCode, { forceRefresh }).catch(() => null);
            const subtitlePendingUpgrade = Boolean(!ctx.cues.length && subStillPending);
            if (subtitlePendingUpgrade && targetCode) {
                this._pendingAiSubtitleUpgrade = targetCode;
            } else {
                this._pendingAiSubtitleUpgrade = '';
            }

            if (LlmService.isFeatureEnabled('featureHighlightFusion')) {
                const fusionRes = await buildHighlightGraphWithLlm({
                    avcode: targetCode,
                    cues: ctx.cues,
                    subtitleQuality: ctx.subtitleQuality,
                    subtitleAiQuality: ctx.subtitleAiQuality,
                    altCues: ctx.altCues,
                    altTitle: ctx.altTitle,
                    comments,
                    commentSources,
                    crowdPeaks: [],
                    videoDuration: ctx.videoDuration,
                    vibeTags: ctx.vibeTags,
                    metadata,
                    forceRefresh
                });
                if (fusionRes?.ok && fusionRes.graph) {
                    this._applyHighlightGraphToComments(fusionRes.graph);
                    this._renderAiBriefCard(fusionRes.graph.brief, fusionRes.graph, {
                        subtitlePendingUpgrade,
                        fromCache: Boolean(fusionRes.fromCache),
                        cachedAt: fusionRes.cachedAt || 0
                    });
                    if (forceRefresh && !silent) Toast(__('aiBriefRegenerated'), 2000, 'success');
                    return;
                }
                if (fusionRes?.skipped && !comments.length) {
                    this._aiBriefError = fusionRes.error || __('aiErrLowSignal');
                    return;
                }
                if (fusionRes?.refused) {
                    this._aiBriefError = fusionRes.error || __('aiErrRefused');
                    if (!silent) Toast(this._aiBriefError, 2400, 'info');
                    return;
                }
            }

            if (!comments.length) {
                this._aiBriefError = __('aiNoBriefFromCommentsAndFusion');
                return;
            }
            const dur = this.targetVideo ? getVideoDurationSeconds(this.targetVideo) : 0;
            const res = await summarizeCommentsWithLlm({
                avcode: targetCode,
                comments,
                commentSources,
                videoDuration: dur || 0,
                metadata,
                forceRefresh
            });
            if (!res || !res.ok || !res.brief) {
                this._aiBriefError = res?.error || __('aiErrBriefFailed');
                if (!silent) Toast(this._aiBriefError, 2400, 'info');
                return;
            }
            this._renderAiBriefCard(res.brief, null, {
                subtitlePendingUpgrade,
                fromCache: Boolean(res.fromCache),
                cachedAt: res.cachedAt || 0
            });
            if (forceRefresh && !silent) Toast(__('aiBriefRegenerated'), 2000, 'success');
        } catch (err) {
            this._aiBriefError = LlmService.redactSecrets(err?.message || __('aiErrBriefFailed'));
            if (!silent) Toast(this._aiBriefError, 2400, 'error');
        } finally {
            this._aiBriefLoading = false;
            this._hydrateAiSectionDom();
            this.updateTabBar();
        }
    }

    _renderAiBriefCard(brief, graph = null, { subtitlePendingUpgrade = false, fromCache = false, cachedAt = 0 } = {}) {
        if (!brief) return;
        this._aiBriefData = {
            brief,
            graph,
            subtitlePendingUpgrade: Boolean(subtitlePendingUpgrade),
            fromCache: Boolean(fromCache),
            cachedAt: Number(cachedAt) || 0
        };
        this._aiBriefError = '';
        if (this.activeCommentSource !== 'ai') {
            this._aiBriefUnread = true;
        }
        this._hydrateAiSectionDom();
        this.updateTabBar();
    }

    _buildAiBasisText(basis, fromCache, fallbackCounts = {}) {
        const parts = [];
        const hasMeta = basis ? Boolean(basis.hasMetadata) : Boolean(fallbackCounts.hasMetadata);
        const commCount = basis ? (Number(basis.commentsCount) || 0) : (Number(fallbackCounts.commentsCount) || 0);
        const commSources = Array.isArray(basis?.commentSources) && basis.commentSources.length > 0
            ? basis.commentSources
            : (Array.isArray(fallbackCounts.commentSources) ? fallbackCounts.commentSources : []);
        const subCount = basis ? (basis.hasSubtitles ? (Number(basis.cueCount) || 0) : 0) : (Number(fallbackCounts.cueCount) || 0);
        const isAiSubHigh = (basis?.subAiTier || fallbackCounts.subAiTier) === 'high';

        if (hasMeta) parts.push(__('commentAiBasisMeta') || '影片基本信息');
        if (commCount > 0) {
            const srcSuffix = commSources.length > 0 ? ` · ${commSources.join('/')}` : '';
            parts.push(`${__('commentAiBasisComments') || '采集评论'} (${commCount}条${srcSuffix})`);
        }
        if (subCount > 0) {
            const subLabel = isAiSubHigh
                ? (__('commentAiBasisAiSub') || 'AI严选字幕')
                : (__('commentAiBasisSubtitles') || '外挂字幕');
            parts.push(`${subLabel} (${subCount}句)`);
        }
        if (fromCache) parts.push(__('commentAiCacheTag') || '7天缓存');
        if (parts.length === 0) return '';
        return `${__('commentAiBasisLabel') || '生成依据'}：${parts.join(' · ')}`;
    }

    _syncAiBriefImportStates() {
        const bodyEl = this.commentsList?.querySelector('#tm-comment-section-ai .tm-comment-section-body');
        if (!bodyEl) return;
        const buttons = bodyEl.querySelectorAll('.mp-ai-brief-ts-import-btn');
        if (!buttons || buttons.length === 0) return;

        const savedTabs = (this.getTabs?.() || []).filter((t) => t && !t.isAiSuggestion);
        const importLabel = __('commentAiImportOne') || '+ 导入';
        const importedLabel = __('commentAiImported') || '已导入';

        buttons.forEach((btn) => {
            const sec = Number(btn.dataset?.secs);
            if (!Number.isFinite(sec)) return;
            const { isFavorited } = checkIsTimestampFavorited(sec, savedTabs, 5);
            btn.classList.toggle('is-imported', Boolean(isFavorited));
            btn.textContent = isFavorited ? importedLabel : importLabel;
        });
    }

    /** 将 "-1 屏" AI 简报状态渲染进 #tm-comment-section-ai .tm-comment-section-body */
    _hydrateAiSectionDom() {
        const bodyEl = this.commentsList?.querySelector('#tm-comment-section-ai .tm-comment-section-body');
        if (!bodyEl) return;

        const commentsCount = this._collectAiEligibleComments().length;
        const subMgr = this.controlManager?.subtitleManager || this.playerCore?.controlManager?.subtitleManager || null;
        const cueCount = Array.isArray(subMgr?.cues) ? subMgr.cues.length : 0;
        const subInFlight = Boolean(subMgr?._initPromise || subMgr?._searching || subMgr?._searchPromise || subMgr?._autoPickPromise);

        const statusBar = document.createElement('div');
        statusBar.className = 'mp-ai-screen-status';
        const makePill = (txt, ok = false) => {
            const s = document.createElement('span');
            s.className = `mp-ai-status-pill ${ok ? 'is-ready' : ''}`;
            s.textContent = txt;
            return s;
        };
        const anyCommentsMore = this.getEnabledCommentSources().some((s) => Boolean(this.sites[s.key]?.hasMore || this.sites[s.key]?.loading || this.sites[s.key]?.status === 'loading'));
        statusBar.append(
            makePill(anyCommentsMore ? _f('aiStatusCommentsFetching', { n: commentsCount }) : _f('aiStatusComments', { n: commentsCount }), commentsCount > 0),
            makePill(cueCount > 0 ? _f('aiStatusSubtitles', { n: cueCount }) : (subInFlight ? __('aiStatusSubLoading') : __('aiStatusNoSubtitles')), cueCount > 0)
        );

        if (this._aiBriefLoading) {
            const loadingCard = document.createElement('div');
            loadingCard.className = 'mp-ai-brief-card mp-ai-screen-empty';
            const msg = document.createElement('div');
            msg.className = 'mp-ai-screen-loading-text';
            msg.textContent = __('commentAiLoadingWaitFull') || '正在后台汇总全量评论与优选字幕，完成后自动生成 AI 简报…';
            loadingCard.appendChild(msg);
            bodyEl.replaceChildren(statusBar, loadingCard);
            return;
        }

        const data = this._aiBriefData;
        if (!data?.brief) {
            const emptyCard = document.createElement('div');
            emptyCard.className = 'mp-ai-brief-card mp-ai-screen-empty';
            const desc = document.createElement('div');
            desc.className = 'mp-ai-screen-empty-desc';
            desc.textContent = this._aiBriefError || __('aiBriefEmptyDesc');
            const genBtn = document.createElement('button');
            genBtn.type = 'button';
            genBtn.className = 'mp-ai-brief-generate-btn';
            genBtn.textContent = this._aiBriefError ? __('aiBriefRegenerate') : __('aiBriefGenerate');
            genBtn.addEventListener('click', () => this.generateAiBrief({ forceRefresh: Boolean(this._aiBriefError) }));
            emptyCard.append(desc, genBtn);
            bodyEl.replaceChildren(statusBar, emptyCard);
            return;
        }

        const { brief, graph, subtitlePendingUpgrade, fromCache } = data;
        const card = document.createElement('div');
        card.className = 'mp-ai-brief-card';

        const head = document.createElement('div');
        head.className = 'mp-ai-brief-head';

        const title = document.createElement('span');
        title.className = 'mp-ai-brief-title';
        title.textContent = __('aiBriefTitle');

        const headActions = document.createElement('div');
        headActions.className = 'mp-ai-brief-head-actions';

        const parseOptEnd = (v) => (v != null && v !== '' && Number.isFinite(Number(v)) ? Number(v) : null);
        const tsSource = Array.isArray(graph?.highlights) && graph.highlights.length > 0
            ? graph.highlights
            : (Array.isArray(brief.timestamps) ? brief.timestamps : []);
        const tsItems = tsSource.map((item) => ({
            seconds: Number(item?.seconds),
            endSeconds: parseOptEnd(item?.endSeconds),
            tag: item?.tag || '',
            note: item?.reason || item?.note || item?.tag || ''
        })).filter((x) => Number.isFinite(x.seconds) && x.seconds >= 0);

        if (tsItems.length > 0 && this.getLoopManager()) {
            const importBtn = document.createElement('button');
            importBtn.type = 'button';
            importBtn.className = 'mp-ai-brief-playlist-btn';
            importBtn.textContent = `${__('commentAiImportAll') || '一键导入'} (${tsItems.length})`;
            importBtn.title = __('aiBriefImportAllTitle');
            importBtn.addEventListener('click', () => {
                const lm = this.getLoopManager();
                if (typeof lm?.importAllAiTimestampsToCapsules === 'function') {
                    const res = lm.importAllAiTimestampsToCapsules(tsItems);
                    this._syncAiBriefImportStates();
                    Toast(
                        res.added > 0 ? _f('aiBriefImportAllAdded', { n: res.added }) : __('aiBriefImportAllDup'),
                        2200,
                        res.added > 0 ? 'success' : 'info'
                    );
                } else {
                    const count = lm?.loadAiVirtualPlaylist?.(tsItems) || 0;
                    Toast(count > 0 ? _f('aiBriefLoadPlaylist', { n: count }) : __('aiBriefPlaylistDup'), 2200, 'success');
                }
            });
            headActions.appendChild(importBtn);
        }

        const refreshBtn = document.createElement('button');
        refreshBtn.type = 'button';
        refreshBtn.className = 'mp-ai-brief-refresh';
        refreshBtn.innerHTML = `${ICON_REFRESH}<span>${__('commentAiRegenerate') || '重新生成'}</span>`;
        refreshBtn.title = __('aiBriefRefreshTitle');
        refreshBtn.setAttribute('aria-label', __('commentAiRegenerate') || '重新生成');
        refreshBtn.addEventListener('click', () => {
            this.generateAiBrief({ forceRefresh: true, silent: false });
        });
        headActions.appendChild(refreshBtn);
        head.append(title, headActions);

        const children = [head];
        if (subtitlePendingUpgrade) {
            const notice = document.createElement('div');
            notice.className = 'mp-ai-brief-notice';
            notice.textContent = __('aiBriefSubLoadingUpgrade');
            children.push(notice);
        }

        if (Array.isArray(graph?.skipZones) && graph.skipZones.length > 0) {
            const zone = graph.skipZones[0];
            const jumpTo = Number(zone?.endSeconds);
            if (Number.isFinite(jumpTo) && jumpTo > 0) {
                const skipRow = document.createElement('div');
                skipRow.className = 'mp-ai-brief-skip-row';
                const chip = document.createElement('button');
                chip.type = 'button';
                chip.className = 'mp-ai-brief-skip-chip';
                chip.textContent = `${__('commentAiSkipIntro') || '跳过开场'} · ${formatSeconds(jumpTo)}`;
                if (zone.reason) chip.title = zone.reason;
                chip.addEventListener('click', () => this.handleTimeClick(jumpTo, chip));
                skipRow.appendChild(chip);
                children.push(skipRow);
            }
        }

        const rowsWrap = document.createElement('div');
        rowsWrap.className = 'mp-ai-brief-rows';
        const entries = [
            ['highlights', __('commentAiHighlights') || '看点', brief.highlights],
            ['warnings', __('commentAiWarnings') || '避坑', brief.warnings],
            ['consensus', __('commentAiConsensus') || '共识', brief.consensus]
        ];
        entries.forEach(([rowKey, labelText, contentText]) => {
            if (!contentText) return;
            const row = document.createElement('div');
            row.className = 'mp-ai-brief-row';
            const labelEl = document.createElement('span');
            labelEl.className = 'mp-ai-brief-label';
            labelEl.textContent = labelText;
            const textEl = document.createElement('span');
            textEl.className = 'mp-ai-brief-text';
            renderAiHighlightedText(textEl, contentText, { mode: rowKey === 'warnings' ? 'warning' : 'positive' });
            row.append(labelEl, textEl);
            rowsWrap.appendChild(row);
        });
        children.push(rowsWrap);

        if (tsItems.length > 0) {
            const tsRow = document.createElement('div');
            tsRow.className = 'mp-ai-brief-ts-row';
            const loopMgrAvailable = Boolean(this.getLoopManager());
            tsItems.forEach((item) => {
                const wrap = document.createElement('div');
                wrap.className = 'mp-ai-brief-ts-item';

                const chip = document.createElement('button');
                chip.type = 'button';
                chip.className = 'mp-ai-brief-ts-chip';
                const rawTag = String(item.tag || '').trim();
                let cleanNote = String(item.note || '').trim();
                if (rawTag && cleanNote.startsWith(`${rawTag} · `)) {
                    cleanNote = cleanNote.slice(rawTag.length + 3).trim();
                }
                const showTagBadge = Boolean(rawTag && cleanNote && cleanNote !== rawTag);
                const hasInterval = item.endSeconds !== null && Number.isFinite(item.endSeconds) && item.endSeconds > item.seconds + 3;

                const timeEl = document.createElement('span');
                timeEl.className = 'mp-ai-brief-ts-time';
                timeEl.textContent = hasInterval
                    ? `${formatSeconds(item.seconds)}–${formatSeconds(item.endSeconds)}`
                    : formatSeconds(item.seconds);

                const descEl = document.createElement('span');
                descEl.className = 'mp-ai-brief-ts-desc';
                if (showTagBadge) {
                    const tagEl = document.createElement('span');
                    tagEl.className = 'mp-ai-brief-ts-tag';
                    tagEl.textContent = rawTag;
                    const noteEl = document.createElement('span');
                    noteEl.className = 'mp-ai-brief-ts-note';
                    renderAiHighlightedText(noteEl, cleanNote, { mode: 'positive' });
                    descEl.append(tagEl, noteEl);
                } else {
                    renderAiHighlightedText(descEl, cleanNote || rawTag, { mode: 'positive' });
                }

                chip.append(timeEl, descEl);
                chip.addEventListener('click', () => this.handleTimeClick(item.seconds, chip));
                wrap.appendChild(chip);

                if (loopMgrAvailable) {
                    const addBtn = document.createElement('button');
                    addBtn.type = 'button';
                    addBtn.className = 'mp-ai-brief-ts-import-btn';
                    addBtn.dataset.secs = String(item.seconds);
                    addBtn.textContent = __('commentAiImportOne') || '+ 导入';
                    addBtn.title = __('aiBriefImportOneTitle');
                    addBtn.addEventListener('click', (e) => {
                        e.stopPropagation();
                        const lm = this.getLoopManager();
                        if (typeof lm?.importAiTimestampToCapsules === 'function') {
                            const res = lm.importAiTimestampToCapsules(item);
                            this._syncAiBriefImportStates();
                            Toast(
                                res.ok
                                    ? _f('aiBriefImportOneAdded', { t: formatSeconds(item.seconds) })
                                    : (res.duplicate ? __('aiBriefImportOneDup') : __('aiBriefImportFailed')),
                                2000,
                                res.ok ? 'success' : 'info'
                            );
                        } else if (typeof lm?.addTabFromTime === 'function') {
                            lm.addTabFromTime(item.seconds, cleanNote || rawTag);
                            this._syncAiBriefImportStates();
                            Toast(_f('aiBriefImportOneAdded', { t: formatSeconds(item.seconds) }), 2000, 'success');
                        }
                    });
                    wrap.appendChild(addBtn);
                }

                tsRow.appendChild(wrap);
            });
            if (tsRow.children.length > 0) children.push(tsRow);
        }

        const footer = document.createElement('div');
        footer.className = 'mp-ai-brief-footer';
        const basisText = this._buildAiBasisText(graph?.basis || brief?.basis, fromCache, {
            hasMetadata: Boolean(AvMetadataService.getCachedOrDom(this.videoCode || '')),
            commentsCount,
            commentSources: this._collectActiveCommentSourceLabels(),
            cueCount,
            subAiTier: subMgr?.activeItem?.aiQuality?.tier || ''
        });
        if (basisText) {
            const basisEl = document.createElement('div');
            basisEl.className = 'mp-ai-brief-basis';
            basisEl.textContent = basisText;
            footer.appendChild(basisEl);
        }
        const disclaimerEl = document.createElement('div');
        disclaimerEl.className = 'mp-ai-brief-disclaimer';
        disclaimerEl.textContent = __('commentAiDisclaimer') || 'AI 生成结果仅供参考，未必百分百正确';
        footer.appendChild(disclaimerEl);
        children.push(footer);

        card.replaceChildren(...children);
        bodyEl.replaceChildren(statusBar, card);
        this._syncAiBriefImportStates();
    }

    /**
     * 比对用户的片段标签列表 (tabs)，对评论区中误差在 ±5 秒范围内的时间胶囊主动高亮展示实心金星 (★) 与琥珀金底色
     */
    updateFavoriteBadges() {
        if (!this.commentsList) return;
        const tabs = this.getTabs();
        const timeLinks = this.commentsList.querySelectorAll('.jc-time-link');
        if (timeLinks.length === 0) return;

        timeLinks.forEach(link => {
            const secsAttr = link.getAttribute('data-secs');
            if (!secsAttr) return;

            let secs;
            try {
                secs = JSON.parse(secsAttr);
            } catch (_) {
                secs = parseFloat(secsAttr);
            }
            if (secs === null || secs === undefined || isNaN(Array.isArray(secs) ? secs[0] : secs)) return;

            const { isFavorited } = checkIsTimestampFavorited(secs, tabs, 5);
            const starBtn = link.querySelector('.jc-time-star-btn');

            if (isFavorited) {
                link.classList.add('is-favorited');
                if (starBtn) {
                    starBtn.title = __('commentTimeInListTitle');
                }
            } else {
                link.classList.remove('is-favorited');
                if (starBtn) {
                    starBtn.title = __('commentStarTimeTitle');
                }
            }
        });
    }

    /**
     * 确保至少有一个可用的评论分区处于展开状态（杜绝全折叠死锁）
     */
    ensureAtLeastOneSectionExpanded() {
        const isAllCollapsed = !!this.jableCollapsed && !!this.javdbCollapsed && !!this.javlibCollapsed;
        if (!isAllCollapsed) return;

        // 首选有内容的板块，若均无或尚未加载，优先 Jable
        if (this.filteredJableComments && this.filteredJableComments.length > 0) {
            this.jableCollapsed = false;
        } else if (this.filteredJavdbComments && this.filteredJavdbComments.length > 0) {
            this.javdbCollapsed = false;
        } else if (this.filteredJavlibComments && this.filteredJavlibComments.length > 0) {
            this.javlibCollapsed = false;
        } else if (this.jableStatus !== 'unreachable' && this.jableStatus !== 'mobile_unsupported') {
            this.jableCollapsed = false;
        } else if (this.javdbStatus !== 'unreachable') {
            this.javdbCollapsed = false;
        } else {
            this.jableCollapsed = false;
        }

        try {
            localStorage.setItem('tm-comment-jable-collapsed', this.jableCollapsed ? 'true' : 'false');
            localStorage.setItem('tm-comment-javdb-collapsed', this.javdbCollapsed ? 'true' : 'false');
            localStorage.setItem('tm-comment-javlib-collapsed', this.javlibCollapsed ? 'true' : 'false');
        } catch (_) {}
    }

    /**
     * 切换分区的展开/折叠状态（手风琴互斥展开）
     * @param {'jable'|'javdb'|'javlib'} siteKey 
     */
    toggleSectionCollapse(siteKey) {
        const currentCollapsed = !!this[`${siteKey}Collapsed`];
        const nextCollapsed = !currentCollapsed;

        if (!nextCollapsed) {
            // 用户想要展开 siteKey：手风琴互斥展开当前源，折叠其他源
            ['jable', 'javdb', 'javlib'].forEach(k => {
                const shouldCollapse = (k !== siteKey);
                this[`${k}Collapsed`] = shouldCollapse;
                try {
                    localStorage.setItem(`tm-comment-${k}-collapsed`, shouldCollapse ? 'true' : 'false');
                } catch (_) {}
                const sec = this.commentsList?.querySelector(`#tm-comment-section-${k}`);
                if (sec) {
                    sec.classList.toggle('is-collapsed', shouldCollapse);
                }
            });

            // 触发按需懒加载
            if (siteKey === 'jable') {
                if (this.jableComments.length === 0 && this.jableStatus === 'loading' && !this.jableLoading) {
                    this.loadJableComments(1);
                } else {
                    this.triggerLoadMoreJable();
                }
            } else if (siteKey === 'javdb') {
                if (this.javdbComments.length === 0 && this.javdbStatus === 'loading' && !this.javdbLoading) {
                    this.loadJavdbComments(1);
                } else {
                    this.triggerLoadMoreJavdb();
                }
            } else if (siteKey === 'javlib') {
                if (this.javlibComments.length === 0 && this.javlibStatus === 'loading' && !this.javlibLoading) {
                    this.loadJavlibComments(1);
                } else {
                    this.triggerLoadMoreJavlib();
                }
            }
        } else {
            // 用户想要折叠当前已展开的源：允许折叠，直接添加 is-collapsed
            this[`${siteKey}Collapsed`] = true;
            try {
                localStorage.setItem(`tm-comment-${siteKey}-collapsed`, 'true');
            } catch (_) {}
            const sec = this.commentsList?.querySelector(`#tm-comment-section-${siteKey}`);
            if (sec) {
                sec.classList.add('is-collapsed');
            }
        }

        this.updateFavoriteBadges();
        setTimeout(() => this.checkViewportFill(), 100);
    }

    checkViewportFill() {
        if (!this.commentsList || typeof requestAnimationFrame !== 'function') return;
        requestAnimationFrame(() => {
            if (!this.commentsList) return;
            const container = this.commentsList;
            if (container.clientHeight < 100) return; // 容器尚未完成渲染或视口过小

            // 如果外层列表已经被内容填满（出现滚动条），无需自动预拉取下一页
            if (container.scrollHeight > container.clientHeight + 60) return;

            const siteKey = this.activeCommentSource;
            const site = this.sites[siteKey];
            if (site && site.hasMore && !site.loading && site.status === 'loaded') {
                logger.log(`[CommentPanel] ${site.name} section viewport not filled. Auto-loading next page...`);
                this.triggerLoadMore(siteKey);
            }
        });
    }
    /**
     * 根据站点 Key 获取匹配的 LoginProvider
     * @param {string} siteKey 
     * @returns {Object|null}
     */
    getLoginProviderForSite(siteKey) {
        const keyUpper = String(siteKey || '').toUpperCase();
        if (window.loginManager && window.loginManager.providers) {
            const p = window.loginManager.providers.find(p => p.siteKey && p.siteKey.toUpperCase() === keyUpper);
            if (p) return p;
        }
        if (!this._staticProviders) {
            this._staticProviders = {
                JABLE: new JableLoginProvider(),
                MISSAV: new MissavLoginProvider()
            };
        }
        return this._staticProviders[keyUpper] || null;
    }

    /**
     * 渲染指定站点的登录 Status Badge HTML
     * @param {string} siteKey 
     * @returns {string} 若不支持登录则返回空字符串，支持则返回对应状态标签
     */
    renderLoginBadgeHtml(siteKey) {
        const provider = this.getLoginProviderForSite(siteKey);
        return renderLoginBadgeHtmlHelper(siteKey, this.siteLoginStates, provider);
    }

    /**
     * 异步更新指定站点的登录状态
     * @param {string} siteKey 
     */
    async updateSiteLoginStatus(siteKey) {
        return this.composer.updateSiteLoginStatus(siteKey);
    }

    /**
     * 异步检查并更新所有支持登录的站点的登录状态
     * @param {boolean} [force=false] - 是否强制覆盖频控锁
     */
    updateAllSiteLoginStatuses(force = false) {
        return this.composer.updateAllSiteLoginStatuses(force);
    }

    /**
     * 仅更新 DOM 中对应站点的登录 Badge 节点
     * @param {string} siteKey 
     */
    updateLoginBadgeDOM(siteKey) {
        if (!this.commentsList) return;
        const section = this.commentsList.querySelector(`#tm-comment-section-${siteKey.toLowerCase()}`);
        if (!section) return;
        const badgeContainer = section.querySelector('.tm-comment-hdr-right');
        if (!badgeContainer) return;
        const loginBadge = badgeContainer.querySelector('.tm-comment-login-badge');
        const newBadgeHtml = this.renderLoginBadgeHtml(siteKey);
        if (!newBadgeHtml) return;

        if (loginBadge) {
            const temp = document.createElement('div');
            temp.innerHTML = newBadgeHtml;
            const newBadgeEl = temp.firstElementChild;
            loginBadge.replaceWith(newBadgeEl);
            this.bindLoginBadgeEvents(newBadgeEl);
        } else {
            const temp = document.createElement('div');
            temp.innerHTML = newBadgeHtml;
            const newBadgeEl = temp.firstElementChild;
            badgeContainer.insertBefore(newBadgeEl, badgeContainer.firstChild);
            this.bindLoginBadgeEvents(newBadgeEl);
        }
    }

    /**
     * 绑定单个登录 Badge 节点的点击事件
     * @param {HTMLElement} badgeEl 
     */
    bindLoginBadgeEvents(badgeEl) {
        if (!badgeEl || !badgeEl.classList.contains('is-not-logged-in')) return;
        badgeEl.addEventListener('click', (e) => {
            e.stopPropagation(); // 阻止展开/折叠 Header
            const siteKey = badgeEl.getAttribute('data-site') || 'JABLE';
            const provider = this.getLoginProviderForSite(siteKey);
            const domain = provider ? (provider.domains && provider.domains[0] ? `https://${provider.domains[0]}` : '') : '';
            this.showLoginModal(domain, () => {
                this.updateSiteLoginStatus(siteKey);
            });
        });
    }

    /**
     * 绑定页面中所有未登录 Badge 节点的点击事件
     */
    bindAllLoginBadgeEvents() {
        if (!this.commentsList) return;
        const loginBadges = this.commentsList.querySelectorAll('.tm-comment-login-badge.is-not-logged-in');
        loginBadges.forEach(badgeEl => {
            this.bindLoginBadgeEvents(badgeEl);
        });
    }

    async checkLoginStatus() {
        return this.composer.checkLoginStatus();
    }

    /**
     * 重定向到登录页面或触发登录界面
     */
    handleLoginRedirect() {
        try {
            if (window.loginManager) {
                const provider = window.loginManager.getMatchingProvider();
                if (provider && typeof provider.redirectLogin === 'function') {
                    provider.redirectLogin();
                    return;
                }
            }
            if (isSiteDomain('MISSAV')) {
                const loginButton = document.querySelector('button[x-on\\:click*="login"]') || document.querySelector('a[href*="login"]');
                if (loginButton) {
                    loginButton.click();
                    Toast(__('commentNeedLoginPopup'), 3000, 'info');
                } else {
                    if (typeof GM_openInTab === 'function') {
                        GM_openInTab(`https://${SITE_DOMAINS.MISSAV.primary}/cn/login`, { active: true, insert: true, setParent: true });
                    } else {
                        window.open(`https://${SITE_DOMAINS.MISSAV.primary}/cn/login`, '_blank');
                    }
                }
            } else if (isSiteDomain('JABLE')) {
                window.location.href = '/login/';
            } else {
                Toast(__('commentNoLoginEntry'), 2000, 'error');
            }
        } catch (e) {
            console.error('[CommentPanel] Login redirect error:', e);
        }
    }

    /**
    /**
     * 重新解析和渲染已有评论的时间戳（当视频真实时长加载完成后触发）
     */
    reprocessComments() {
        if (!this.targetVideo) return;
        const duration = this.targetVideo.duration;
        if (!duration || isNaN(duration)) return;

        logger.log(`[CommentPanel] 视频元数据已加载，时长: ${duration}s。重新解析所有评论...`);

        const reprocess = (comments) => {
            return comments.map(c => {
                // 远端 / WebDAV 合并的评论可能只有 rawText 或既有 text；统一容错，防上 undefined 抛错
                const srcText = c.rawText || c.text || c.content_raw || '';
                if (!srcText || typeof srcText !== 'string') return c;
                const proc = processComment(srcText, this.videoCode, duration);
                return { ...c, ...proc };
            });
        };

        if (this.jableComments && this.jableComments.length > 0) {
            this.jableComments = reprocess(this.jableComments);
            CommentDebugCollector.collectComments(this.videoCode, this.jableComments, duration);
        }

        if (this.javlibComments && this.javlibComments.length > 0) {
            this.javlibComments = reprocess(this.javlibComments);
            CommentDebugCollector.collectComments(this.videoCode, this.javlibComments, duration);
        }

        if (this.javdbComments && this.javdbComments.length > 0) {
            this.javdbComments = reprocess(this.javdbComments);
            CommentDebugCollector.collectComments(this.videoCode, this.javdbComments, duration);
        }

        // 站点分桶归一化：修复历史脏数据 (source_site 错标) 造成的跨站点串源
        const movedCount = this._normalizeSiteBuckets();
        if (movedCount > 0) {
            logger.log(`[CommentPanel] 评论站点串源自愈：已归位 ${movedCount} 条评论`);
        }

        // 更新各站点缓存中的解析数据
        for (const sKey of Object.keys(this.sites)) {
            if (this.sites[sKey].comments.length > 0) {
                CommentCacheManager.saveSiteCache(this.videoCode, sKey, this.sites[sKey]);
                // 同步将真实总时长更新至 Supabase（仅上传真实归属本站点的评论，杜绝跨站点串源回写）
                const ownComments = this.sites[sKey].comments.filter(c => this._inferCommentSite(c) === sKey);
                if (ownComments.length > 0) {
                    SupabaseService.uploadComments(this.videoCode, sKey, ownComments, Math.round(duration));
                }
            }
        }

        this.applyFilter();
        this.renderCommentsList();
    }

    cleanup() {
        this._cleanupCardSwipeState();
        if (this.commentsPanelResizeObserver && this.commentsPanel) {
            this.commentsPanelResizeObserver.unobserve(this.commentsPanel);
            this.commentsPanelResizeObserver = null;
        }
        if (this.targetVideo && this.handleMetadataLoadedBound) {
            this.targetVideo.removeEventListener('loadedmetadata', this.handleMetadataLoadedBound);
        }
        this.cleanupJavlibVerification();
        this.codePreview.cleanup();
        if (this._onTabsUpdatedBound) {
            window.removeEventListener('mp_tabs_updated', this._onTabsUpdatedBound);
            this._onTabsUpdatedBound = null;
        }
    }

    _showCommentReportModal(comment) {
        const rawDur = this.targetVideo?.duration || this.playerCore?.targetVideo?.duration;
        const videoDuration = (rawDur && !isNaN(rawDur)) ? Math.round(rawDur) : null;
        showCommentReportModal({
            comment,
            videoCode: this.videoCode,
            videoDuration,
            sourceSite: comment?.source_site || comment?.source || this.activeSite || null
        });
    }

    /**
     * 从「来源字段 + 评论 ID 特征」推断评论真实归属站点（跨站点串源归一化的唯一权威）
     * 优先级：显式来源字符串 > site_comment_id 前缀 > 纯数字 ID 视为 Jable > 兜底 jable
     * @param {string} rawSource - source_site / source / site 任意来源字段
     * @param {string} [commentId] - 评论 ID (Supabase: site_comment_id, 本地: id)
     * @returns {'jable'|'javlib'|'javdb'}
     */
    static inferSiteKey(rawSource, commentId) {
        // 优先级 1：带命名空间的评论 ID 前缀是唯一不可伪造的硬证据
        // (历史脏数据存在 source_site='jable' 但 ID 为 javdb-api-* 的错标，必须以此为准)
        const id = String(commentId || '').toLowerCase().trim();
        if (id.startsWith('javdb')) return 'javdb';
        if (id.startsWith('javlib')) return 'javlib';

        // 优先级 2：显式来源字段
        const raw = String(rawSource || '').toLowerCase().trim();
        if (raw.startsWith('javlibrary') || raw.startsWith('javlib')) return 'javlib';
        if (raw.startsWith('javdb')) return 'javdb';
        if (raw.startsWith('jable')) return 'jable';

        // 优先级 3：纯数字 ID 只可能属于 Jable
        if (id && /^\d+$/.test(id)) return 'jable';

        return 'jable';
    }

    _inferCommentSite(comment) {
        if (!comment) return 'jable';
        return CommentPanel.inferSiteKey(
            comment.source_site || comment.source || comment.site,
            comment.site_comment_id || comment.id
        );
    }

    _resolveMergeSiteKey(rawSource, commentId) {
        const sKey = CommentPanel.inferSiteKey(rawSource, commentId);
        return this.sites[sKey] ? sKey : 'jable';
    }

    /**
     * 站点分桶归一化：把被历史版本错误标记进其他站点桶的评论搬回真实站点并去重。
     * 修复历史脏数据 (source_site='jable' 但 site_comment_id 形如 javdb-api-*) 造成的
     * “不同站点 section 内容相同”串源问题。
     * @returns {number} 被搬运的评论条数
     */
    _normalizeSiteBuckets() {
        let moved = 0;
        const spillover = {};

        for (const siteKey of Object.keys(this.sites)) {
            const site = this.sites[siteKey];
            if (!site || !Array.isArray(site.comments) || site.comments.length === 0) continue;
            const keep = [];
            for (const c of site.comments) {
                const inferred = this._inferCommentSite(c);
                if (inferred !== siteKey && this.sites[inferred]) {
                    if (!spillover[inferred]) spillover[inferred] = [];
                    spillover[inferred].push(c);
                    moved++;
                } else {
                    keep.push(c);
                }
            }
            site.comments = keep;
        }

        for (const sKey of Object.keys(spillover)) {
            const targetSite = this.sites[sKey];
            for (const c of spillover[sKey]) {
                const dup = targetSite.comments.some(x =>
                    (x.id && c.id && String(x.id) === String(c.id)) ||
                    (x.text && c.text && x.text === c.text)
                );
                if (!dup) {
                    c.source_site = sKey;
                    targetSite.comments.push(c);
                }
            }
            if (targetSite.comments.length > 0) {
                targetSite.status = 'loaded';
                targetSite.totalCount = Math.max(targetSite.totalCount || 0, targetSite.comments.length);
            }
        }

        return moved;
    }

    _finalizeMergedSites(touchedKeys) {
        for (const sKey of touchedKeys) {
            const targetSite = this.sites[sKey];
            if (!targetSite || targetSite.comments.length === 0) continue;
            if (sKey === 'jable') {
                targetSite.comments.sort((a, b) => (parseInt(b.id, 10) || 0) - (parseInt(a.id, 10) || 0));
            }
            targetSite.status = 'loaded';
            targetSite.totalCount = Math.max(targetSite.totalCount || 0, targetSite.comments.length);
            CommentCacheManager.saveSiteCache(this.videoCode, sKey, targetSite);
        }
        this.applyFilter();
    }

    _mergeRemoteComments(remoteList) {
        if (!Array.isArray(remoteList) || remoteList.length === 0) return 0;
        const duration = this.playerCore?.targetVideo?.duration || this.targetVideo?.duration || 10800;
        const touchedKeys = new Set();
        let added = 0;

        for (const item of remoteList) {
            const sKey = this._resolveMergeSiteKey(item.source_site || item.source || item.site, item.site_comment_id || item.id);
            const targetSite = this.sites[sKey];
            if (!targetSite) continue;

            const exists = targetSite.comments.some(c => String(c.id) === String(item.site_comment_id) || (c.text && c.text === item.content_raw));
            if (!exists) {
                const processed = processComment(item.content_raw || item.text || '', this.videoCode, duration);
                processed.id = item.site_comment_id;
                processed.user = item.user_name;
                processed.userUrl = item.user_url;
                processed.time = item.published_at;
                processed.score = item.score;
                processed.source_site = sKey;
                // processComment 不回填 text，补齐以防下游 (reprocess / 上报) 读到 undefined
                if (!processed.text) processed.text = processed.rawText || '';
                targetSite.comments.push(processed);
                touchedKeys.add(sKey);
                added++;
            }
        }
        if (touchedKeys.size > 0) {
            this._finalizeMergedSites(touchedKeys);
        }
        return added;
    }

    _mergeWebdavComments(commentList) {
        if (!Array.isArray(commentList) || commentList.length === 0) return 0;
        const duration = this.playerCore?.targetVideo?.duration || this.targetVideo?.duration || 10800;
        const touchedKeys = new Set();
        let added = 0;

        for (const item of commentList) {
            const sKey = this._resolveMergeSiteKey(item.source_site || item.source || item.site, item.site_comment_id || item.id);
            const targetSite = this.sites[sKey];
            if (!targetSite) continue;

            const exists = targetSite.comments.some(c => String(c.id) === String(item.id) || (c.text && c.text === item.text));
            if (!exists) {
                const processed = processComment(item.text || item.content_raw || '', this.videoCode, duration);
                processed.id = item.id;
                processed.user = item.user;
                processed.time = item.time;
                processed.source_site = sKey;
                if (!processed.text) processed.text = processed.rawText || '';
                targetSite.comments.push(processed);
                touchedKeys.add(sKey);
                added++;
            }
        }
        if (touchedKeys.size > 0) {
            this._finalizeMergedSites(touchedKeys);
        }
        return added;
    }

}
