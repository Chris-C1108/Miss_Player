# Agent 开发与维护准则 (AGENTS.md)

本文档是 AI Agent 与开发者在维护、演进与重构 **Miss Player** 时必须严格遵守的**系统宪法与上下文路由中枢**。本文档确立的规则优先级高于临时对话推论与外部技能默认指导。任务进度与历史里程碑追踪详见 **[TODO.md](./TODO.md)**。

---

## 🧭 功能演进与准则动态对齐规范 (Alignment with AGENTS.md)

作为项目的系统宪法与上下文路由中枢，`AGENTS.md` 必须时刻准确映射项目的真实功能拓扑与技术方向：

1. **不一致性检测**：在日常开发与用户会话中，若发现用户的需求或指令涉及项目功能的**新增、删除、修改**，或**架构设计、数据管道、产品方向**的变化与当前 `AGENTS.md` 中的规范、拓扑或约束存在不一致，Agent 严禁静默处理或单方面脱离准则。
2. **主动告知与对齐**：Agent 必须在交互中**第一时间主动向用户指出差异点**，客观说明该变更与当前 `AGENTS.md` 约定的出入，并与用户确认最终的设计与演进方向。
3. **文档同步更新**：一旦与用户完成对齐确认，必须及时将变更后的功能规范、目录拓扑、存储管道或交互约定同步回写至 `AGENTS.md`，杜绝代码演进与系统准则脱节，确保上下文连续性。

---

## 🚨 核心红线：Userscript 元信息与自动更新一致性

油猴脚本管理器（Tampermonkey、Violentmonkey、ScriptCat、Safari Stay 等）依赖 Userscript Header 中的元数据对脚本进行全局唯一识别与版本生命周期管理。**以下规则为绝对红线，严禁破坏：**

### 1. 严禁修改 `@namespace`（命名空间）
* **固定值**：`loadingi.local`
* **原因**：脚本管理器以 **`(@namespace, @name)` 二元组** 作为脚本的全局唯一主键（Unique ID）。
* **破坏后果**：一旦修改 `@namespace`，旧版本用户在后台自动检查更新时将**无法匹配新版本**，导致静默失更，或安装为两个互不相关的冲突脚本。

### 2. 严禁随意修改 `@name`（主名称与各语言本地化名）
* **固定主名称**：`Miss Player | 影院模式 (单手播放器)`
* **多语言映射**：在 `webpack.config.js` 的 `i18n` 配置中已定义各语言名称（`en`, `zh-CN`, `zh-TW`, `ja`, `vi`），必须保持一致。
* **原因**：修改主脚本名称会导致分发平台（SleazyFork / GreasyFork）以及客户端管理器判定脚本标识发生漂移。

### 3. 严格遵循 SemVer 2.0.0 规范与五处强同步 (SemVer 2.0.0 & 5-Place Sync)
脚本全生命周期版本号严格遵循 **SemVer 2.0.0 (Semantic Versioning 2.0.0)** 规范，区分生产正式版与测试预发布版：
* **生产正式版本 (Stable Release)**：
  - 格式：`MAJOR.MINOR.PATCH`（如 `5.7.114`）；
  - 仅在触发正式发版流水线（发布至 SleazyFork / GreasyFork）时晋升递增。
* **开发测试版本 (Beta / Prerelease - 方案 A 工业级标准)**：
  - 格式：`MAJOR.MINOR.PATCH-beta.XXX`（如 `5.7.116-beta.001`，补丁序号保持三位补零）；
  - 结构：`[目标主版本号]-[类型].[递增三位补零序号]`（默认类型 `beta`，亦支持 `dev`, `alpha`, `rc`）；
  - 主版本号必须为**下一个目标正式版**（例如当前正式版为 `5.7.115` 时，下一轮开发测试版本起点必须是 `5.7.116-beta.001`）；
  - 日常向 GitHub `main` 分支提交功能迭代与真机测试时自增。
* **版本比对算法绝对红线 (Strict SemVer Comparison)**：
  - **FORBIDDEN: 严禁使用粗暴的 `split('-')[0]` 截断预发布后缀**（历史反模式，曾导致 `5.7.113-beta.029` 与 `5.7.113-beta.028` 被错误判定为同一版本从而丢失更新提醒）；
  - **USE: 必须采用严格的 SemVer 2.0.0 比对引擎**：
    1. 优先比对三段核心版本 (`MAJOR.MINOR.PATCH`)；
    2. 核心版本相同时，正式版本优先级高于预发布版本（如 `5.7.116 > 5.7.116-beta.001`）；
    3. 两者均为预发布版时，按 `.` 拆分逐段比较，纯数字段按整型大小比对（`2 > 1`），非数字段按 ASCII 字典序比对。
* **测试版与正式版单调递增生命周期绝对红线 (Monotonic Ascending Lifecycle)**：
  - **FORBIDDEN: 严禁在已存在正式版 `A.B.C` 后，发布同名预发布版本 `A.B.C-xxx`**（历史反模式：SemVer 2.0.0 规定正式版优先级严格高于预发布版，即 `5.7.115 > 5.7.115-beta.001`，会导致安装了 `5.7.115` 的客户端判定远程版本更旧而检查不到更新；且安装了测试版的客户端会反向收到升级到旧缓存 `5.7.115` 的荒谬提示）；
  - **USE: 预发布测试版必须是下一个正式版的前序基准（方案 A 标准）**：
    1. 正式版 `A.B.C`（如 `5.7.115`）发布后，新一轮测试版必须以 `A.B.(C+1)-beta.001`（如 `5.7.116-beta.001`）为起点；
    2. 日常测试迭代执行 `npm run bump` 自动自增后缀序号（`5.7.116-beta.002` ➔ `5.7.116-beta.003`）；
    3. 正式发版时执行 `npm run bump:release`，自动剥离后缀收敛为正式版 `5.7.116`；
    4. 正式版发布后，下一轮日常开发执行 `npm run bump` 自动开启 `5.7.117-beta.001`；
    5. 确保版本号在全生命周期内绝对单调严格递增：`5.7.115 < 5.7.116-beta.001 < 5.7.116-beta.002 < 5.7.116 < 5.7.117-beta.001`。
* **发版版本号五处强同步**：
  每次发布新版本或向 GitHub 推送测试更新时，必须且只能同步递增以下 **5 处**版本号，任何一处脱节都将被 `npm run ci:check` 强制阻断：
  1. `package.json` 中的 `"version"`
  2. `webpack.config.js` 中的 `headers.version`
  3. `src/telemetry/EventCollector.js` 中 `getScriptVersion()` 函数内的 fallback 版本字符串
  4. `src/sync/SyncManager.js` 中 fallback `SCRIPT_VERSION` 字符串
  5. `src/services/SleazyForkService.js` 中 fallback `SCRIPT_VERSION` 字符串
* **自动化自增命令**：严禁手动逐个文件修改版本号，必须使用 `npm run bump` 执行原子自增（测试版自动自增 `-beta.xxx` 补丁序号，正式发版执行 `npm run bump:release`），或 `npm run bump -- <版本号>` 指定版本，确保 5 处强一致与防倒退阻断。

### 4. 每次构筑版本递增与 GitHub 推送刚性规范 (Build Auto-Bump & Mobile Test Sync)
* **移动端真机测试闭环要求**：手机端油猴管理器（Safari Stay、Userscripts、Tampermonkey 等）依赖 GitHub `dev` 分支 Raw 链接的 `miss_player.meta.js` 检查版本更新。如果构筑代码后版本号未变，手机端将因版本无变化而无法拉取新代码进行测试。
* **构筑自增刚性约束**：每次完成功能编写、Bug 修复或代码构筑准备提交时，**必须且只能执行 `npm run bump` 自增版本号（强同步 5 处）**，随后执行 `npm run ci:check` 验证并生成最新 `dist/` 产物，最后必须**立即提交并推送到 GitHub `dev` 分支**（`git push origin dev`），实现手机端无缝即时检测更新与真机调试。
* **更新通道与 CDN 缓存穿透防阻断守卫**：
  - 测试版通道本地缓存 TTL 严格限制在 5 分钟以内（`CACHE_TTL_BETA = 5min`），手动点击“检查更新”必须彻底穿透缓存；
  - **严禁引入 jsdelivr 针对 `@dev` 或 `@main` 分支的引用作为更新检查源**（jsdelivr 对分支静态强缓存长达 12~24 小时，会导致真机测试失更）；
  - 请求必须携带 `Cache-Control: no-cache, no-store, max-age=0, must-revalidate` 与 `Pragma: no-cache`。
* **构建产物随源码同步提交**：构建生成的 `dist/miss_player.user.js`、`dist/miss_player.meta.js`、`dist/miss_player.proxy.user.js` 必须一并加入 Git 暂存区并推送到远程 dev 分支，杜绝提交无产物的半成品。

### 5. GitHub 直链元数据与 Raw URL 规范 (@downloadURL & @updateURL)
脚本元数据头根据所处分支声明指向 GitHub 仓库对应分支的 Raw 资源直链：
* **固定直链值**：
  - **测试版 (`dev` 分支)**：
    - `// @downloadURL https://raw.githubusercontent.com/Chris-C1108/Miss_Player/dev/dist/miss_player.user.js`
    - `// @updateURL   https://raw.githubusercontent.com/Chris-C1108/Miss_Player/dev/dist/miss_player.meta.js`
  - **正式版 (`main` 分支)**：
    - `// @downloadURL https://raw.githubusercontent.com/Chris-C1108/Miss_Player/main/dist/miss_player.user.js`
    - `// @updateURL   https://raw.githubusercontent.com/Chris-C1108/Miss_Player/main/dist/miss_player.meta.js`
* **严禁包含空格或使用 Web 前端路径 (CRITICAL)**：
  - FORBIDDEN: `https://github.com/.../tree/...` 或 `blob/...` 或 URL 中携带空格 ➔ 此类路径返回的是 GitHub 的 HTML 网页，油猴管理器拉取时会因语法错误解析失败而中断更新。
  - USE: 必须使用 `raw.githubusercontent.com/...` 纯文本直链，保证油猴管理器能轻量读取 `meta.js` 检查版本，并在版本更新时拉取 `user.js`。

### 6. 双分支双轨发版协议：dev 开发测试工作区 + main 生产正式专有分支 (Dual-Branch Architecture)
本项目采用“**GitHub dev 分支滚动开发测试 + 远程 main 独立专有分支驱动 SleazyFork 正式发版**”的双轨架构：
* **双分支拓扑模型**：
  - `dev` 分支：**日常开发测试常驻工作区 (Development & Testing Workspace)**，也是本地常驻开发分支。日常开发、快速迭代与真机调试均在 `dev` 上执行，推送到 `origin dev`。从 GitHub 安装测试版的用户油猴内通过 `@updateURL` 直接从 `dev` 接收热更新；
  - `main` 分支：**生产正式发版专有分支 (Production Stable Branch)**。SleazyFork 后台设置为监听该分支的 Webhook：
    `https://raw.githubusercontent.com/Chris-C1108/Miss_Player/main/dist/miss_player.user.js`
    严禁在日常开发时向 `main` 提交未经测试的草稿或散碎 commit。
* **绝对红线：本地工作区常驻 `dev`，原子镜像同步至 `main` (Stay on dev, Atomic Push to main)**：
  - 本地常驻开发分支必须**永久保持为 `dev`**！
  - **严禁在本地手动切换或将工作区指向其他分支**；
  - 必须使用原子映射推送指令：`git push origin dev:main`，直接将本地经过验证的正式发版代码同步至远程 `main` 分支，本地零切换、无污染、Git 历史纯粹线性连贯！
* **用户发版意图自动化执行规则 (Trigger Word: "发版" / "发布正式版")**：
  - **只要用户在对话中指示“发版”（无论是否携带具体版本号），Agent 必须且只需按照以下 7 步标准 SOP 全自动化执行**：
    1. **转正版本**：在 `dev` 分支执行 `npm run bump:release`，自动剥离 `-beta.xxx` 后缀转正为正式版（如 `5.7.117-beta.003` ➔ `5.7.117`）；
    2. **门禁质检**：执行 `npm run ci:check`，确保全部自动化单元测试与合规门禁 100% 通过并编译出最新 `dist/`；
    3. **提交发版代码**：`git add . && git commit -m "chore(release): vX.Y.Z 正式版本发布"`；
    4. **原子镜像直推 main 分支（绝不切换本地分支）**：执行 `git push origin dev:main`，瞬间触发 SleazyFork Webhook 自动抓取上线；
    5. **创建 GitHub Tag 与 Release**：执行 `git tag -a vX.Y.Z -m "Release vX.Y.Z" && git push origin vX.Y.Z && gh release create vX.Y.Z dist/miss_player.user.js dist/miss_player.meta.js dist/miss_player.proxy.user.js --title "vX.Y.Z ..." --notes "..."`；
    6. **dev 分支开启下一代测试版**：在 `dev` 分支执行 `npm run bump`，自动自增开启下一代测试版（`vX.Y.(Z+1)-beta.001`）；
    7. **提交并推送 dev**：`npm run ci:check && git add . && git commit -m "chore(test): 开启下一代测试版本 vX.Y.(Z+1)-beta.001" && git push origin dev`，确保工作区 clean，当前分支保持为 `dev`。
    7. **确认状态**：确认工作区 clean，当前分支保持为 `main`。

---

## 🏗️ 架构与模块目录拓扑 (Context Router)

Miss Player 遵循高内聚、单一职责的微前端模块化设计：

### 1. 核心与生命周期
* **主入口**：`src/index.js` — 全局生命周期、iframe 环境安全守卫与站点路由分发
* **播放器核心**：`src/player/CustomVideoPlayer.js` 与 `src/player/core/PlayerCore.js` — 宿主 `<video>` 元素劫持、挂载与归还
* **状态机**：`src/player/state/PlayerState.js` — 集中管理播放器状态、全屏/浮层模式、Beta 特性开关及用户偏好

### 2. 播放器管理器 (`src/player/managers/`)
* **UIManager**：模态与视窗 DOM 构建、横竖屏自适应（联动 `src/player/ui/ViewportKeyboardAdapter.js` 处理 `visualViewport` 软键盘避让与 `<dialog open>` Top-Layer 挂靠）
* **ControlManager**：播放控制栏总装配、一体化居中播放胶囊挂载、清晰度与倍速调节
* **ProgressManager**：进度条更新、时间格式化与微秒级 Seek
* **LoopManager**：A-B 点片段循环、时间胶囊动态居中与莫兰迪随机色彩、URL 深链参数化装载、激活循环态区间胶囊下拉触发片段下载（方案 B）
* **MarkerBottomSheet**：胶囊标签管理面板、60秒软删除撤销、备注输入框聚焦自动唤起底部单行横滑快捷词 Accessory Bar（个人常用词置顶 + 核心动作词 + 按需展开补充词）、区间行片段下载入口、批量分享导出
* **DragManager**：Minimap 缩略图平移拖拽与跟手手势
* **EventManager**：集中式事件委托、快捷键绑定与全屏监听
* **SettingsManager & SettingsV2Manager**：`SettingsManager` 负责设置状态持久化、全局语言联动、控制行可见性与更新检测；`src/player/managers/settings_v2/` 承载统一单入口设置抽屉（顶部全局语言总控 + 4 组平级卡片：播放控制、影片评论、连接与同步、高级与关于；无旧版设置面板，有更新时仅“更新/安装”按钮呼吸发光提示）
* **SingleHandManager**：竖屏单手操控模式管理器、侧边辅助条 (Utility Gutter) 挂载、左右手镜像与全宽还原状态机
* **HeatmapManager**：视频观看热度与足迹探索管理器、双轨架构（私有足迹白光顶轨 + 社区高能珊瑚金底轨）、5秒物理自适应分桶、120分位定长量化编解码 (`heatmapCodec.js`)、水位线差分增量防滚雪球上报、WebDAV 跨域漫游合并 (Element-wise Max) 与双层 SVG 贝塞尔波形渲染

### 3. 增强业务功能
* **评论系统**：`src/player/controls/CommentPanel.js`、`CommentScraper.js` 与模块化视图/辅助组件（`src/player/comments/`：`CommentCardRenderer.js` 安全渲染、`CommentCodePreview.js` 番号预览、`CommentReportModal.js` 问题上报；多源异步抓取 Jable / JavDB / JavLibrary、时间戳解析、逆向倒数时间校准）
* **疯狂采集引擎**：`src/player/comments/CrazyScraper.js`（宿主页面全量番号多页循环爬取、四级防重跳过）
* **字幕系统**：`src/player/subtitles/`（`SubtitleEngine.js` 多源并发检索 + 7 天 IndexedDB 搜索结果缓存 + 置信度排序、`providers/` 迅雷 Oracle 与 SubtitleCat 适配器、`SubtitleDecoder.js` 常用字频加权编码嗅探、`SubtitleFormat.js` SRT/ASS/VTT 容错解析与 WebVTT 标准化、`SubtitleLanguageDetector.js` 内容优先语种纠偏与中日/中英双语拆轨、`SubtitleQualityScorer.js` SQI + AI 批量质量分级与最优轨融合优选、`SubtitlePlotAnalyzer.js` 剧情锚点聚类与 30s 去重安全高亮、`SubtitleChineseConverter.js` / `SubtitleChineseMaps.js` 零依赖简繁互备选与格式保真双向转换、`SubtitleRepository.js` IndexedDB (`STORES.SUBTITLES` 正文 + `STORES.MEDIA` `sub_search:` 搜索缓存) + WebDAV 番号独立文件仓储、`SubtitleManager.js` 并行候选下载、AI 严选 (`AI严选`) 标记展示、视频内嵌渲染与时间轴看点导航）。在线采集受「实验功能 (`betaMode`)」总开关约束
* **区间片段下载系统 (`src/player/clips/`)**：纯油猴前端零网关 HLS 区间抓取与无损重封装引擎（`HlsPlaylistParser.js` 多候选源汇聚与过滤 / 实时 `hls.js` 内存分片与密钥提取 / Master/Media 清单及双 `#EXT-X-KEY` 容错解析、`Aes128Cbc.js` 跨 Realm 安全字节拷贝 / 纯 JS FIPS-197 AES-128-CBC 兜底 / PNG 外包剥离 / `data:` URI 解码、`MpegTsDemuxer.js` PAT/PMT 预扫描 / 伪装图片头跳过 / H.264 SPS 解析 / 33-bit 无溢出 TS 解复用 / ADTS AAC 提取、`Mp4Muxer.js` Fast-Start MP4 含 B 帧 `ctts`/`elst` 与 M4A 及 fMP4 音频提取、`HlsClipDownloader.js` `arraybuffer` 双通道 `GM ↔ fetch` 自动救援 / 302 `finalUrl` 保留 / 多候选自动回退 / 并发分片抓取 / Abort 与内存上限保护 / 跨端保存与 iOS 原生分享、`ClipDownloadPopover.js` 接入 `UISurfaceMachine` 的 4 态毛玻璃气泡）
* **快捷备注词库与个人高频记忆**：`src/player/managers/tagTaxonomy.js`（第一性原理时间动作核心词 + 按需补充场景词 + 基于历史手动笔记与点选频次的本地个人常用词自动置顶；保留 `SEMANTIC_TAG_TAXONOMY` 兼容历史语义词典引用）
* **自动登录**：`src/autologin/`（多站点凭据管理、跨域 iframe 签名桥接）
* **广告拦截**：`src/adblock/`（DOM 净化与弹窗拦截）
* **体验增强器 (`src/userExperienceEnhancer/`)**：`QualityManager.js`（受「播放与控制 → 自动画质 (`autoHighestQuality`, 默认开)」控制，兼容 Plyr 与 HLS.js 多分辨率流最高画质自动切换，且在影院模式活跃期间不重装流防止进度重置）、`UncensoredSwitcher.js`（受「播放与控制 → 自动无码 (`autoUncensored`, 默认关)」控制，支持 MissAV 影片详情页自动探测无码版并解包提取 `.m3u8` 原地替换当前视频流，无法原地替换时回退整页跳转）、`DetailExpander.js`、`UrlRedirector.js`
* **Peach 入库 (Beta)**：`src/services/PeachService.js`（配对、在库状态、触发扫描）与 `src/services/StrmIngestPipeline.js`（拼接网关地址 → WebDAV 写入 `.strm`）。`src/player/bridge/PeachWebBridge.js` 中的寻源/接力/GMHlsLoader 为过渡代码，Phase 19.9 下线

### 3.5 自托管服务端组件 (`services/`，不打包进脚本)
* **流网关**：`services/miss-gateway/`（由 `services/miss-resolver/` 升级，Go 单静态二进制）— 按番号寻源（123AV / JAVVerse / Jable / MissAV）、注入 Referer/Origin、改写 m3u8、代理分片与 key，并提供 `/v1/{token}/watch/{code}` 同源影院承接页与 `/v1/{token}/sources/{code}` 换源接口。设计与契约见 [docs/todo/phase-19-stream-gateway.md](./docs/todo/phase-19-stream-gateway.md)
* **社区高能边缘缓存**：`services/cf-heatmap-cache/`（Cloudflare Worker）— 社区高能进度条边缘 24h 缓存只读网关，单番号恒定 160 字符 Base64，免费层 10 万次/天充沛覆盖。

### 4. 服务与数据通道 (`src/services/` & `src/sync/`)
* **BYOK AI 服务 (可选)**：`src/services/LlmService.js`、`src/services/LlmTasks.js`、`src/services/AiDebugLogger.js`、`src/services/AiBatchTestRunner.js` 与 `src/player/managers/settings_v2/sections/S2AiSectionBuilder.js` — OpenAI 兼容接口（支持本地 Ollama / OpenRouter / 中转，经 `GM_xmlhttpRequest` 穿透 CORS）、服务配置/偏好与密钥随 WebDAV 多端同步、拒答检测与降级、IndexedDB + WebDAV (`ai-cache/`) 7 天 TTL 跨端缓存（含 `mp_llm_cache_epoch` 跨端失效纪元）；首次进入播放器自动静默生成，卡片内提供手动「重新生成」、事实生成依据与免责声明展示、左侧时间胶囊左对齐时间点清单以及单条/批量时间点一键导入高光胶囊清单；聚焦核心高价值能力：选片导览（跨站评论去灌水高信噪比摘要 + 精简 `跳过开场` 直达互动现场 + 优先以 AI 认证高质量字幕结合偏好提取参考时间点、无明确起止依据不猜区间）、批量候选字幕 AI 质量甄别与评论降级简报（已下线 AI 字幕分幕、收藏片段自动打标/AI 备注按钮，不向 LLM 注入低样本热力波峰）；Debug 面板内置批量番号实测队列（仅本地保存）与本地字幕缓存清理
* **Supabase 服务**：`src/services/SupabaseService.js` — 方案 1 高密度 JSONB 聚合仓储读取与服务端 RPC 原子合并
* **版本检测与更新**：`src/services/SleazyForkService.js` — 官方只读 JSON API 握手与语义化 Semver 版本比对
* **WebDAV 客户端**：`src/sync/WebDavClient.js` — 跨域原子文件落盘、PROPFIND 嗅探与目录逐级自愈
* **同步协调器**：`src/sync/SyncManager.js` — 分布式双向增量合并与墓碑垃圾回收 (GC)；除核心播放/字幕/实验设置、`deviceLayouts`（含单手模式位置与收起态）与 `tabs_*` 胶囊外，同步纳入 AI 服务配置与密钥 (`aiConfig`)、Peach 与流网关全套配置/令牌 (`peachConfig`)、站点自动登录凭据 (`autologin`)，并在设置/配置变更时触发 3s 防抖自动合并；`mp_ai_batch_test_codes`、`mp_comment_draft_*` 与字幕条目 `timeOffsetMs`/墓碑保持本地不同步
* **字幕存储通道**：本地以 IndexedDB `subtitles` store 承载字幕正文；WebDAV 端优先复用已配置的 Peach STRM 目录，未配置时落盘 `media/[AVCODE]/`，目录内 `_index.json` 为轻量索引（标题/语言/评分/收藏/file 映射），字幕正文按 `[AVCODE].[lang].[hash].[ext]` 独立成文件，按 `id` 并集合并、`addedAt` 新者胜

### 5. 共享基础设施 (`src/utils/` & `src/constants/`)
* **工具库**：`src/utils/`（`storage.js`, `reactiveStore.js`, `indexedDB.js`, `videoCode.js`, `dom.js`, `md5.js`, `modal.js`, `clipboard.js`, `http.js`）
* **常量与字典**：`src/constants/domains.js`（站点活跃域名矩阵）、`i18n.js`（全局语言总控中心 `globalLang` + 五国语言国际化字典 + AI 输出语种解析 `getAiLanguageSpec()`）、`icons.js`（矢量 SVG 图标）

---

## 🌐 全局语言总控架构规范 (Global Language Master Single Source of Truth)

Miss Player 以设置菜单顶部的 **「全局语言 (`globalLang`)」** 作为全项目唯一语言权威源，覆盖 **用户界面文案、字幕自动优选与全部 AI 输出语种**。所有新老功能严禁各自为政：

1. **单一总控取值红线 (Single Source of Truth)**：
   - **FORBIDDEN**：任何业务模块（UI 组件、Toast、字幕系统、`AiBatchTestRunner`、爬虫提示或 AI 提示词）严禁私自读取裸 `navigator.language`、硬编码特定输出语种（如写死“用简体中文回答”）或私设独立互不联通的界面/AI 语言开关；
   - **USE**：必须统一从 [src/constants/i18n.js](./src/constants/i18n.js) 读取总控状态：`__('key')`、`I18n.userLang`（自动在 `globalLang === 'auto'` 时回落浏览器语言）、`I18n.getGlobalLang()` 与 `I18n.getAiLanguageSpec()`；字幕优选仅在 `subtitlePreferredLang === 'auto'` 时自动跟随 `I18n.userLang`（由 `resolvePreferredSubtitleLang()` 统一解析）。
2. **AI 提示词语言变量强制注入规范**：
   - 所有大模型请求（`LlmTasks.js` 及任何新增 AI 任务）必须在系统提示词（System Prompt）中通过动态变量代入当前总控语言（如 `` `必须严格全程使用「${aiLang.promptName}」输出...` ``），强制锁定 AI 回复语种，防止因日语原片名或外语对白触发语种漂移（如 `MIDV-207` 漂移事故）；
   - `buildVersionedTaskHash()` 必须将 `aiLang.code` 纳入缓存摘要计算，确保用户切换全局语言后自动隔离并重算对应语种的 AI 缓存，绝不返回旧语种缓存结果。
3. **联动刷新与同步闭环**：
   - `globalLang` 默认为 `'auto'`，允许取值 `['auto', 'zh-CN', 'zh-TW', 'en', 'ja', 'vi']`，纳入 `PlayerState` / `SettingsManager` 持久化与 `SyncManager` WebDAV 双向同步；
   - 用户切换 `globalLang` 时，必须即时刷新设置面板、同步更新字幕偏好控件状态；新增面向用户的 UI 文案与 AI 降级固定兜底句式必须同步维护至 `i18n.js` 全部语种分支。

---

## 🎨 UI/UX 与交互规范 (Apple Design)

Miss Player 严格遵循 Apple 界面交互设计哲学，注重毛玻璃质感、跟手性、空间层次与单手可用性：

1. **毛玻璃与深度层级**：统一采用 `backdrop-filter: blur(20px) saturate(180%)` 与半透明材质（`-apple-system` 风格），避免生硬纯色。
2. **GPU 零重排流畅度**：所有位移与缩放手势交互（如 Minimap 拖拽）一律采用 `transform: translate3d()`，杜绝触发 DOM Reflow。
3. **一体化居中宽胶囊**：主控播放按键采用 92px 纯净 Apple 蓝描边宽胶囊，正常播放模式居中展示 SVG 图标，快览/连播模式直接显示紧凑文字（“快览” / “连播”），并在背景自左向右以半透粉红平滑推进倒计时进度条。
4. **单手操作至上**：核心控件（播放/暂停、快进/退、A-B 循环、清晰度切换）集中布局在屏幕下半部大拇指易触及区域。
5. **全屏与安全区适配**：全量适配 iOS Safari `env(safe-area-inset-bottom)`，监听 `visualViewport` 动态压缩视口避让软键盘。
6. **资产集中化**：禁止在业务组件内散落内联 SVG 字符串，所有图标必须集中在 `src/constants/icons.js`；所有面向用户的文案必须通过 `__('key')` 从 `src/constants/i18n.js` 读取。
7. **苹果人本化文案哲学 (HIG & Don't Make Me Think)**：
   - 彻底去技术黑话（严禁在面向用户界面出现“时序纠正”、“语料预热”、“微秒滑块”、“REST API”等内部概念）；
   - 功能名称严格收敛至 **2–4 字**；辅助说明精炼在 **20 字以内**直击给用户带来的核心收益；
   - 核心心智定稿对齐：面向用户统称“高光 / 高光片段”（消除胶囊理解门槛）、“转为正序 / 显示倒数”（直接陈述操作结果）、“快览 / 正常 / 连播”（以强动词驱动心智）。
8. **移动端竖屏「双态视口自适应机」(Adaptive Portrait Viewport)**：
   - 用户触摸/滑动评论区专注阅读时（`hideControls`），视频区域自动平滑收缩至天然物理宽高比（`naturalHeight`），最大化释放评论滚动空间；
   - 呼出控制面板（`showControls`）时，高度通过 Apple 物理阻尼曲线（`0.28s cubic-bezier(0.16, 1, 0.3, 1)`）平滑恢复为用户拖拽调整或默认的展开高度；
   - 竖屏展示评论区时，**顶部顶栏（标题、返回箭头与设置按键）始终常驻显示**，绝对不可随控制面板收缩隐藏。
9. **移动端评论发表 FAB 架构 (Floating Action Button)**：
   - 评论区底部严禁常驻占用整行的静态输入条，评论列表直通安全区底部以释放最大滚动可视面积；
   - 默认状态下右下角悬浮 42px 纯圆实色发评按钮（`.tm-comment-fab-btn`）；
   - 点击 FAB 触发底部半透明遮罩与毛玻璃抽屉输入底栏滑出并自动聚焦输入框，调起软键盘；发送完成或点击遮罩/关闭/ESC 后自动收起；
   - 联动 `visualViewport` 实现 iOS 软键盘动态避让推起。
10. **浮动圆钮统一实色化与握持偏好横向调度 (Solid Material & Hand Preference)**：
    - 悬浮发评圆钮与竖屏控制栏唤醒圆钮采用**统一实色极夜深空黑（`#1e2025`）**，严禁使用半透明背景，杜绝底层滚动内容穿透产生视觉杂质；
    - 唤醒控制栏圆钮仅在移动端竖屏且控制栏隐藏时展示，**桌面端（横屏或 PC 大屏）坚决隐藏（`display: none !important;`）**；
    - 所有浮动圆钮依据用户左右手握持偏好自动左右镜像对齐（右手靠右 `right: 16px`，左手靠左 `left: 16px`）。
11. **对称几何美学与微排版 (Symmetric Geometry & Micro-Typography)**：
    - 左右对称控件（如左侧静音键与右侧倍速键）必须保持外框绝对正圆（40px × 40px）；
    - 倍速文字（如 `1.0x`, `1.5x`）严禁降低字号，必须保持 13px 加粗（`700`），并通过微负字距（`letter-spacing: -0.6px`）实现正圆内切居中。
12. **高光操作工具圆角矩形非对称分工 (Twin-Action Tool)**：
    - 右侧高光操作组采用高度 38px、`border-radius: 8px` 的圆角矩形，在形状语义上与左侧全圆角（`9999px`）切片数据胶囊严格区分；
    - 遵循菲茨定律，面积采用非对称分配：高频打点按键（`+`）分配 60% 大靶心，低频列表管理（`☰`）分配 40% 紧凑入口。
13. **切片时序混排与色彩持久性架构闭环 (Color Permanence & Chronological Slices)**：
    - 新建草稿胶囊必须按其物理开始时间戳在胶囊序列中即时混排插入，彻底消灭“打点在末尾，保存后突然瞬移回前面”的严重画面跳跃闪变；
    - 实体色彩唯一权威：切片颜色必须以 `tab.color` 为绝对持久属性，严禁倒退为基于数组索引动态计算；
    - 草稿打点瞬间通过智能相邻避让算法分配专属莫兰迪色，打点态与保存态色彩完全同源，全列表零色彩漂移。
14. **动效坐标单一轴向约束与媒体查询绝对隔离 (Single-Axis Pure Motion)**：
    - 控制面板显隐动效严禁出现 X/Y 轴斜向复合飞入；居中悬浮模式 X 轴锁死 `-50%`，仅纯垂直 20px 微沉降与微缩放；
    - 移动端竖屏底板锁定 `transform: none`，显隐 100% 委托外层底板纯垂直 Y 轴直起直落；
    - 带有横向偏移的规则必须严格收拢在大屏/横屏媒体查询内，绝不污染手机竖屏。
15. **Shadow DOM 跨边界事件穿透检测规范 (ComposedPath Event Piercing)**：
    - 在宿主 `document` 或顶级容器上监听交互时，严禁直接使用会被 Shadow DOM 隔离重定向为 `<miss-player-root>` 的 `e.target.closest()`；
    - 必须通过 `e.composedPath()` 遍历真实事件完整路径，防止误退编辑态。
16. **异步微前端容器固定插槽保序架构 (Order-Preserved Slots)**：
    - 严禁混合使用同步与异步 `appendChild` 直接追加主容器子节点；
    - 必须预先在 DOM 中建立物理顺序绝对锁定的专属 Slot 插槽，所有分段定向装填至专属插槽内，彻底杜绝顺位错位。
17. **多功能复合手柄双向联动准则 (Dual-Purpose Handle Synchronization)**：
    - 当单一手柄同时承载视口物理尺寸拉伸（`DragManager`）与画面微缩指示器（`VideoSwipeManager` / Minimap）显示时，拉伸管理器必须在手势开始、移动与释放全生命周期主动驱动微缩图管理器的几何约束重算与显隐状态；
    - 在 Minimap 淡出定时器中必须加入跨管理器拉伸状态互锁守卫（`!dragManager.isDraggingHandle`），杜绝由于状态孤岛导致辅助指示器偶尔丢失或被提前强制关闭。
18. **全局手势源头白名单隔离 (Gesture Origin Whitelisting)**：
    - 单手模式等全局控制栏横向切换手势，必须严格限制在专属目标行（如仅限 `.tm-seek-control-row` 时间快速跳转行）发起触发；
    - 进度条行与底部模式切换行必须采用严格的白名单事件放行逻辑，严禁全局冒泡误触发，确保各控件原生操作体验 100% 纯净跟手。

---

## 💅 CSS 架构与样式治理准则 (CSS Governance & Architecture)

Miss Player 运行于复杂的多域名第三方宿主环境（Jable、MissAV、JavDB 等），必须在单文件无混淆（`mangle: false`）与 Shadow DOM 隔离的强约束下运行。所有样式开发与重构必须严格遵守以下法则：

### 1. 核心技术红线与禁令 (Blacklist & Mandates)
* **严禁引入 Tailwind CSS 及外部大型原子化框架**：
  - 严禁引入 Tailwind 等构建链及通用原子类（如 `.flex`, `.text-sm`），防止宿主页面非 Shadow DOM 元素产生灾难性样式污染；
  - 严格保持 100% 原生现代 CSS + CSS 自定义属性（Tokens）体系，杜绝打包体积膨胀。
* **严禁 HTML 模板字符串内联样式**：
  - 严禁在 JS 模版字符串中编写 `style="..."` 行内样式；所有视觉表现必须通过语义化类名由 CSS 文件统一声明。
* **严格治理 `!important` 滥用**：
  - 播放器主体已受 `<miss-player-root>` Shadow DOM 物理隔离保护，宿主样式无法穿透，内部组件严禁滥用 `!important` 争夺特异度；
  - 只有用于最高优先级全局可见性切换的状态类（如 `.is-hidden { display: none !important; }`）才允许使用 `!important`，其余场景一律通过正确的媒体查询与选择器层级管理。
* **统一 Z-Index 标尺系统，消灭魔法数字**：
  - 严禁随意书写 `z-index: 2000000000` 或 `9999` 等无序魔法数字；
  - 所有层级必须统一引用 `--z-*` 标尺（10~60 级）：
    `--z-player-base: 10;` ➔ `--z-controls: 20;` ➔ `--z-sidebar: 30;` ➔ `--z-popover: 40;` ➔ `--z-modal: 50;` ➔ `--z-toast: 60;`。
* **严禁向 `document.body` 挂载无样式的裸 DOM 节点（Shadow DOM 挂载隔离红线）**：
  - Miss Player 内部所有组件样式（除了 `<3KB` 的 `_host.css`）全部作用域封装在 `<miss-player-root>` 的 `ShadowRoot` 内部；
  - 新增组件（如 `DebugLogPanel`、弹窗、气泡提示等）必须挂载在 `playerContainer` 或 `shadowRoot` 内部，严禁直接 `document.body.appendChild(container)`；
  - 若特殊场景必须脱离 Shadow DOM 挂载至宿主 `document.body`，该组件必须自包含内嵌 `<style>` 标签或注入宿主轨，绝不允许裸节点运行。
* **第三方脚本高 Z-Index 浮动挂件生命周期声明式压制 (Third-Party Widget Suppression)**：
  - 针对宿主页面上其他第三方油猴脚本（如 Peach JAV 入库 `#peach-jav-action` 等）设置理论最大值 `z-index: 2147483647` 破坏界面的行为，严禁盲目通过提升自身 Z-Index 争抢；
  - 必须利用 Miss Player 的生命周期状态（`body.tm-player-active`），在宿主轨 `_host.css` 中声明 `display: none !important;` 进行无感隐形隔离；退出播放器时瞬间原样恢复，实现零破坏良性共存。
* **严禁在滚动容器中遗留历史死留白 (Zombie Padding Elimination)**：
  - 横向 Flex 滚动容器（如 `tm-tab-scroll-container`）内严禁使用历史遗留的大内边距（如 `padding-right: 44px`）替代布局间距，必须结合 `flex: 1` 和轻量呼吸边距释放最大可视面积。
* **全宽容器盒模型强制闭合约束 (Box-Sizing Enforcement)**：
  - 凡在组件样式中声明 `width: 100%` 并带有 `padding` 或 `border` 时，必须强制声明 `box-sizing: border-box; max-width: 100%;`，严禁依赖默认 `content-box` 导致实际物理宽度（`100% + padding*2`）撑爆父容器产生横向溢出与左右晃动。
* **纵向滚动容器手势硬约束与防击穿 (Touch Action Pan-Y & Overflow-X Lock)**：
  - 所有垂直滚动区域（如评论列表、骨架屏、状态盒）必须显式声明 `touch-action: pan-y; overflow-x: hidden; overscroll-behavior-x: none;`；Loading 骨架屏必须具备 `pointer-events: auto`，严禁触控穿透至底层宿主页面引发横向位移与橡皮筋晃动。
* **浮层组件事件全生命周期硬隔离与防穿透铁律 (Overlay Event Boundary & SurfaceMachine Guard)**：
  - **严禁脱机孤立浮层**：任何新建弹窗、预览浮窗或抽屉（如 `createModal`、`CommentCodePreview`）必须接入 `UISurfaceMachine`（`pushModal`/`popModal` 或 `SURFACE_TYPES.*`），挂载在 `.tm-player-container` 顶层层级，严禁挂在带有 `overflow: hidden` 或低 `z-index` 的子容器（如 `.tm-comments-panel`）内部；
  - **统一防穿透守卫**：所有浮层容器必须调用 `UISurfaceMachine.bindOverlayGuard(el, options)` 阻断全部触摸/指针/鼠标/滚轮冒泡，且外部交互白名单（`UIManager.js`）必须包含其选择器；
  - **外部关闭严禁用 `pointerdown`/`touchstart` capture**：点击浮层外关闭时一律使用 `click` capture，并在关闭后自动激活 380ms 全局冷却（`.is-overlay-cooldown`），彻底消灭“pointerdown 关闭浮层 → 300ms 后松手 click 穿透点中视频”的时序陷阱（由 `npm run ci:check` 静态门禁 `[6/6]` 强制核验）。
* **手风琴折叠列表展开分区自适应收缩规范 (Hugs Content vs Full Stretch)**：
  - 手风琴或多源折叠列表（如评论列表、文件树等）的展开分区，严禁使用 `flex: 1` 强行索取父容器所有剩余可用空间，防止子项内容较少（如仅 2~3 条评论）时容器被拉大至全屏高度并产生数百像素的巨大死留白；
  - 必须声明 `flex: 0 1 auto; max-height: 100%;`：内容少时尺寸随内容精准包裹（Hugs Content），使后续折叠卡片自然紧贴；内容多时由内部 `overflow-y: auto` 滚动承载。
* **业务面板实体图层与 iOS WebKit 击穿防御 (Opaque Backing Store & Tap-Through Prevention)**：
  - 承载业务内容的容器（如 `.tm-comments-panel`、列表包裹层）严禁使用 `pointer-events: none` 或纯透明背景；
  - 必须显式声明实体深黑背景色（如 `#0b0b0e`）与 `pointer-events: auto`，在 iOS Compositor（合成器）层树上构建绝对不透明的物理 Backing Store，杜绝 WebKit Hit-Testing 击穿 Shadow DOM 命中宿主底层原生输入框误唤起虚拟软键盘；
  - 面板容器在 `touchstart` 时必须对非交互区域（排除按钮、链接、文本输入框、展开折叠键）执行 `e.stopPropagation()` 阻断向宿主冒泡，且严禁调用 `e.preventDefault()` 以完整保留原生惯性滚动。

### 2. JS 样式动静分离契约 (Dynamic vs Static Styles Contract)
在操作 DOM 样式时，必须严格区分“真动态数学逻辑”与“伪动态表现逻辑”：
* 🔴 **坚决禁止：JS 直接修改静态表现属性（伪动态）**
  - 禁止在 JS 中通过 `el.style.display = 'flex'`、`el.style.position = 'absolute'`、`el.style.opacity = '0.7'` 等操控布局或状态；
  - 必须统一封装为 CSS 状态类，通过 `el.classList.add('is-active')`、`el.classList.toggle('is-collapsed')` 进行声明式调度。
* 🔴 **坚决禁止：状态类吸附停靠时遗留行内绝对坐标 (Docked State Isolation)**
  - FORBIDDEN: 在 JS 拖拽组件进入状态类吸附停靠（如 `tm-controls-docked-*`）后，继续保留 DOM 上的行内定位样式（`style.left`, `style.top`） -> USE: 进入状态类调度时立即清空所有行内绝对坐标（置为空字符串），让 CSS 规则原生接管。
* 🟢 **严格规范：连续数学计算与响应式注入（真动态）**
  - 进度条/滑块物理位移：允许使用 `progressBar.style.transform = 'scaleX(...)'`；
  - 手势与 Minimap 拖拽：必须使用 `el.style.transform = 'translate3d(x, y, 0)'`（GPU 加速，杜绝 Reflow）；
  - 动态时间点百分比定位：允许使用 `marker.style.left = `${percent}%``；
  - 响应式环境上下文注入：允许使用 `root.style.setProperty('--keyboard-height', `${h}px`)`。

### 3. 宿主与 Shadow DOM 双轨分层拓扑 (Two-Track Style Topology)
杜绝全量 CSS 双重解析浪费（原 7,700 行 CSS 同时塞入宿主 `<head>` 与 Shadow DOM）：
* **宿主轨 (`_host.css` / 极轻量)**：
  - 仅包含脱离 Shadow DOM 挂载在 `document.body` 上的浮动唤醒按钮样式、全屏时宿主滚动条隐藏补丁；
  - 严格限制在 3 KB 以内，彻底阻断对第三方宿主网站的全局样式污染。
* **Shadow 轨 (`shadow.css` / 播放器全量样式)**：
  - 播放器所有控制条、评论面板、高光切片底栏、设置卡片等复杂 UI 样式，统一注入 `<miss-player-root>` 的 `ShadowRoot`（优先采用 `CSSStyleSheet` + `adoptedStyleSheets`，降级为内部 `<style>` 标签）；
  - 内部样式享有天然作用域隔离。

### 4. 样式目录拓扑与模块规划 (Styles Topology)
已将原巨石样式彻底解耦为单文件 ≤ 800 行的四层结构：
```
src/player/ui/styles/
├── 00_tokens/           # 设计令牌层：基础颜色、Apple 毛玻璃材质、Z-Index 标尺
│   ├── _tokens.css
│   └── _zindex.css
├── 01_core/             # 核心基础层：宿主防穿透、视窗骨架、通用工具与减动效
│   ├── _host.css        # 宿主极轻量样式 (<5KB)
│   ├── _layout.css      # 播放器视窗容器、全屏遮罩与 Safe Area 适配
│   └── _common.css      # 统一 Keyframes 动画、.is-hidden 与减动效规则
├── 02_components/       # 业务组件层 (高内聚拆分，单文件 ≤ 800 行)
│   ├── _comments.css / _comments_sections.css  # 评论区、卡片与折叠分区
│   ├── _composer.css    # 发评抽屉与登录面板
│   ├── _control_panel.css / _controls.css / _switcher.css # 播放胶囊、快进退与模式切换
│   ├── _debug.css       # 调试面板与悬浮日志
│   ├── _marker_sheet.css / _modals.css         # A-B 高光底栏与通用弹窗
│   ├── _peach.css       # Peach 入库联动胶囊与巡检卡片
│   └── _settings_v2.css # 统一设置抽屉与呼吸更新引导样式
└── 03_responsive/       # 响应式与模式适配层
    ├── _landscape.css   # PC 桌面端与移动端横屏适配
    └── _single_hand.css # 竖屏单手模式辅助条与左右手镜像布局
```

### 5. 命名规范与命名空间收拢
* 新增与重构的样式类名统一采用 `mp-`（Miss Player）前缀；
* 状态类统一采用 `is-*` 或 `has-*` 前缀（如 `.is-active`, `.is-collapsed`, `.is-dimmed`, `.has-badge`）；
* 逐步替换历史遗留且含义混杂的 `tm-` 与 `jc-` 前缀。

---

## 🎬 视频播放与异步 Seeking 状态机准则

在维护视频跳转与连播逻辑时，必须严格遵守以下流媒体状态机模型：

1. **防异步 Seeking 闪跳锁**：
   - 在 HTML5 `<video>` 中设置 `currentTime = startTime` 是**异步解码跳转**；
   - 跳转时必须挂起 `this._isSeekingCapsule = true` 并监听 `seeked` 事件，在触发后额外留出 350ms 缓冲才释放锁；
   - 在 `timeupdate` 监听中，当 `this._isSeekingCapsule || video.seeking` 时**必须立即 return**，严禁用 `ct < startTime` 作为跳出判定，防止产生 1 秒连环闪跳雪崩。
2. **多层级视频物理时长提取漏斗**：
   - 不得盲目信任页面刚加载时的 `video.duration`（此时往往为 `NaN`，转整数会错漏为 0）；
   - 必须通过 `getVideoDurationSeconds()` 依次穿透：`video.duration` ➔ OpenGraph Meta 标头 ➔ 播放器 UI 文本 ➔ 页面详情面板文本；
   - 监听 `loadedmetadata` 事件，当视频真实时长就绪后，自动向 Supabase 追写更新 `duration_seconds`。
3. **失焦与后台播放白名单**：
   - 在 `BlurPlaybackManager` 中精准追踪用户手势真实交互，通过堆栈诊断拦截宿主外部脚本恶意偷停。
4. **HTML5 Top Layer 模态层穿透挂载准则 (Top Layer Dialog Inheritance)**：
   - 凡需在包含模态弹窗的第三方页面（如 Peach Web 作品详情舞台、Bootstrap Modal 等）展示全屏浮层、播放器视口或浮动控制按钮时，严禁盲目直接 `document.body.appendChild`；
   - 必须优先检查当前 DOM 是否存在处于激活状态的原生模态 `<dialog open>`，若存在，必须将组件动态提升挂载至该 `<dialog>` 内部以继承 Top Layer 最高渲染层级，彻底杜绝被宿主模态层强制压制遮挡；
5. **Web Components 深度穿透探测规范 (Deep Shadow DOM Piercing)**：
   - 探测宿主音视频媒体元素时，严禁依赖单一层级的 `document.querySelectorAll('video')`；
   - 必须采用递归深度遍历算法（`queryAllVideosDeep`），穿透所有开放的 `element.shadowRoot`，彻底解决组件化播放器（如 `<hlsjs-video>`）内部视频元素漏检问题；
6. **油猴特权 HLS 切片加载器主线程收敛纪律 (Main-Thread GMHlsLoader Constraint)**：
   - 在使用 `GM_xmlhttpRequest` 自定义 Hls.js 的切片加载器（`fLoader` / `pLoader`）注入防盗链 Referer 时，必须强制设置 `enableWorker: false`；
   - 严禁开启 Web Worker 导致子线程因缺失 `GM_*` API 静默崩溃挂起；文本清单请求严禁传递非法 `responseType: 'text'` 导致返回体被置空为 0B。
7. **外部流解析与 HLS 加载器弹性自愈准则 (Stream Loader Resilience & Priority Protocol)**：
   - 自定义 Loader 必须在 constructor 中完整初始化符合 Hls.js 官方规范的 `LoaderStats` 实例（包含 `loading, parsing, buffering` 子对象），并在数据返回时同步更新首包与完成时间戳，杜绝 `frag.stats` 为空导致的 `internalException` 崩溃；
   - **域名级失效记忆与逃逸 (Domain Fast-Fallback)**：一旦特定视频 CDN 在 `GM_xmlhttpRequest` 中发生超时或 0B 空响应，必须立即将其记录入 `failedDomains` 集合；当前会话后续所有切片请求必须 0ms 直接走原生 `fetch` 直连，杜绝每个切片重复死等 15 秒超时导致的缓冲区饥饿卡顿；
   - **加权竞速与纯明文无码优先**：多源解析调度必须优先选择无需 AES-128 解密的纯明文（NONE）与无码（Uncensored）源（如 123AV、JAVVerse），有码且带加密的源（如 Jable）必须延后错峰启动仅作为次要兜底。（Phase 19 起由流网关按实测成功率 × 延迟打分取代固定权重；本条第 6、7 项客户端规则在 19.9 后随代码一并废止。）
8. **跨标签状态租约与离散重入网关准则 (Multi-Tab Lease & Re-entry Gate Protocol)**：
   - **活跃播放自治豁免 (Active Playback Exemption)**：正在前台正常播放的视听媒体享有最高自治权，严禁使用 BroadcastChannel 或 storage 跨标签强行打断正在播放的内容；
   - **零轮询有声租约 (Audible Lease Pattern with TTL)**：严禁采用定时器心跳刷新音频状态，一律采用 Audible Lease 模式，仅在切后台（`visibilitychange: hidden`）、暂停与退出时原子落盘；
   - **离散重入网关 (Discrete Re-entry Gates)**：跨标签防打扰与静音继承必须且只能在离散重入网关（切回前台 `visibilitychange: visible`、播放器唤醒、冷启动）由判定引擎惰性结算；
   - **双时间戳后发意图覆盖 (Later Explicit Intent Supersedes)**：维护 `lastUnmutedTime` 与 `lastExplicitMuteTime`，精准识别离开期间外部标签页发出的更晚主动静音，重入时恢复静音防突发打扰。

---

9. **跳转反馈统一出口 (Unified Seek Feedback)**：
   - 跳转反馈属于「视频元素级事件」，不属于调用点级逻辑。任何来源的跳转（进度条拖动、快进快退、高光胶囊、字幕行、快捷键、深链还原、断点续播）都必须由 `src/player/managers/SeekFeedbackManager.js` 监听 `video` 的 `seeking/seeked` 统一播报；
   - FORBIDDEN: 在各跳转点位零散调用 `Toast(...)` 或自行拼提示文案；
   - USE: 跳转点只负责设置 `video.currentTime`，反馈由管理器统一裁决（位移 ≥ 3 秒才播报、700ms 去重、开场 2 秒还原期静默、拖动进度条与片段循环自动跳转不打扰）；
   - 新增跳转来源时，只需保证走 `currentTime` 赋值即可自动获得反馈，无需改动提示逻辑。

## 🛰️ 流网关与 STRM 入库架构准则 (Phase 19)

> 事实依据来自 Peach 容器源码实测（`strm.py`、`strm_stream.py`、`follow_stream.py`、`ledger.db`），详见设计方案 §0。

1. **职责边界（脚本只入库）**：
   - FORBIDDEN: 在脚本中新增寻源、流地址嗅探入库、Referer 伪造或跨站播放接力 -> USE: 脚本只识别番号、拼接 `.strm`、经 WebDAV 写入；一切流处理交给流网关。
   - Peach 自身不接入网盘，只读取已挂载的本地路径；`.strm` 存放在网盘时，由 CloudDrive2 / Rclone / Alist 挂载给 Peach。
2. **`.strm` URL 契约（写入后永不修改）**：
   - 格式固定为 `{GATEWAY_BASE}/v1/{TOKEN}/play/{AVCODE}.m3u8`，只有一行非 `#` 内容；
   - FORBIDDEN: 将 token 放在 query 或请求头（Peach 会剥掉 Authorization，`urljoin` 会丢掉 query） -> USE: token 放在路径里；
   - FORBIDDEN: 写入会过期的 CDN 直链、网页地址或环境变量占位符 -> USE: 只写网关地址；
   - `GATEWAY_BASE` 只需 **Peach 服务端**能访问（浏览器只连 Peach 的 `/stream?id=`）；与 Peach 同一台 Docker 宿主时优先写 `http://host.docker.internal:8765`。
3. **网关实现红线**：
   - m3u8 中**所有** URI 必须改写为与入口同源、以 `/` 开头的绝对路径；FORBIDDEN: 302 跳转到 CDN 或在 URL 中放入上游地址；
   - 同一 `(code, src, var, n)` 的子资源 URL 至少 6 小时稳定可用；上游签名过期由网关内部刷新；
   - 冷启动入口必须在 4.5 秒内返回响应头（Peach httpx 默认每阶段 5 秒超时），分片必须边收边发，禁止整段缓冲；
   - 公网部署必须启用 token；FORBIDDEN: 用 Cloudflare Worker 等 CDN 代理视频分片（违反服务条款）。
4. **MissAV 适配器**：页面常受 Cloudflare 验证拦截，必须识别验证页并快速熔断；页面获取方式可替换（`direct` / 可选 `flaresolverr`），但只用于取 HTML，从不传输视频。
5. **合规边界**：流网关是用户自托管的可选组件，不属于脚本发布物；脚本中的 Peach 入库功能属于 Beta 实验室，默认关闭；脚本不向任何非用户配置的端点发送数据。

---

## 💾 多级数据存储架构与云端数据库规范

为在平台配额与浏览器限制下实现极高性能与海量存储，项目采用四级存储管道：

### 1. 严格读取优先级管道
`IndexedDB 本地极速读取` ➔ `Supabase 方案1云端聚合仓储` ➔ `WebDAV 番号独立文件` ➔ `源站 Provider 爬取`

### 2. 存储降级与零 GM 存储红线
* **零 GM 存储评论体红线**：严禁在 `GM_getValue` 中存储大体积评论文本，防止脚本管理器 SQLite 进程卡死；
* **轻量配置降级**：配置项使用 `src/utils/storage.js`，优先调用 `GM_getValue`/`GM_setValue`，纯浏览器降级至带 `mp_` 前缀的 `localStorage`；
* **本地高阶持久化**：评论与切片本地离线存储必须使用 `src/utils/indexedDB.js` 原生异步 `MissPlayerDB`。

### 3. Supabase 方案 1 高密度 JSONB 仓储规范
为了在 Supabase 500 MB 免费额度下支撑超 500 万条高频评论：
* **必须采用番号聚合模型 (`video_comments_bundle`)**：
  - 严禁倒退回“1行=1条评论”设计（单行模式索引膨胀占 160B/行，短文本无法压缩，60万条即爆仓锁定）；
  - 以 `avcode` 为全表唯一主键索引，消除 99% 的索引膨胀；
  - 评论集合并后突破 2 KB，自动触发 Postgres 底层 **TOAST LZ4/PGLZ 强力透明压缩**（压缩比 3:1 ~ 5:1），单条物理成本降至 60~90 字节；
* **服务端原子合并函数 (`upsert_comment_bundle`)**：
  - 必须通过服务端 RPC 进行集合去重与原子 UPSERT，杜绝并发覆盖；
  - 写入时携带 `duration_seconds` 物理时长字段，且服务端设置非零保护规则，防止被 0 覆盖。

### 4. WebDAV 独立文件拓扑规范
* **严禁单一大文件合并**：严禁将全量番号评论塞入单一全局大文件；
* **按番号独立存放**：每个番号全量评论独立写入 `/MissPlayer/comments/[AVCODE].json`，单次原子 `PUT` 极速落盘，各影片彻底解耦；个人播放热度足迹独立写入 `/MissPlayer/heatmaps/[AVCODE].json`，实现跨站点（如 Peach 与 MissAV）零冲突 Element-wise Max 漫游自愈；
* **WebDAV 双地址自适应与全局故障转移契约 (Global LAN / WAN Dual-Host Failover)**：
  - **全局统一支持**：主云同步与 Peach 模式 C（独立 WebDAV）均支持配置主地址（`url`）与局域网备用地址（`lanUrl`）；全项目所有模块严禁私自校验 `config.url`，必须统一调用 `WebDavClient.hasValidEndpoint(config)`；
  - **统一协议守卫与全功能覆盖 (`_davRequest`)**：所有 WebDAV 请求（`checkDirectoryExists`, `testConnection`, `downloadBackup`, `uploadBackup`, `uploadFile`, `checkFileExists`）必须统一经由 `_davRequest` 协议守卫，全局拦截路由器/光猫 HTML 劫持页（即使伴随 `200/401/403/404`）、`3xx` 重定向与 `5xx` 网关异常，确保所有业务线均具备完整容灾切换；
  - **每 Origin 并发队列限流 (`MAX_CONCURRENT_PER_ORIGIN = 2`)**：在 `WebDavClient.request` 层实施单 Origin 最大 2 并发排队调度，防止各类 WebDAV 网关在初始化瞬间并发过高触发限频掐断或假报 401/405；
  - **中文路径 UTF-8 百分比安全编码**：`normalizeUrl` 必须对非 ASCII 路径分段执行安全解编码归并，解决 Safari/Stay 对 `/我的文件/...` 等中文目录静默失败且防止 `%XX` 二次编码；
  - **根目录可见性自检与通用诊断提示**：`_ensureDirectoryInternal` 优先直探终极路径及无末尾斜杠容错；当遇到 `MKCOL 405/403` 且无法新建时，自动发起 `PROPFIND / Depth: 1` 自检服务器可见根目录（如识别授权目录未勾选、个人文件夹嵌套、大小写不匹配或只读权限），并给出不绑定特定网盘/NAS 厂商的通用诊断提示；
  - **提示与示例通用中性化**：所有占位符 (`placeholder`)、标签与连接成功/报错提示均采用通用示例（如 `192.168.1.x:8080`），兼容坚果云、Alist、Nextcloud 及各类私有云/NAS，严禁硬编码个人私有 IP 或限定单一厂商；
  - **JS 硬熔断、配置变更清理租约与私网灵敏超时**：`GM_xmlhttpRequest` 外层附加 `timeout + 400ms` JS 硬熔断与 `status === 0` 捕获；多候选首个私网 `1800ms`、公网 `3000ms`；保存配置变更端点或账号时自动调用 `clearEndpointLease()` 清空旧租约；多端同源报错去重合并；
  - **跨刷新持久化租约**：引入 `mp_active_webdav_lease`（2 小时 TTL），切换成功后跨标签、跨刷新 0ms 直连当前可用端点；
  - **私网协议智能补全**：`sanitizeEndpointUrl` 自动为内网 IP/本地域名（`192.168.*`, `10.*`, `172.16-31.*`, `.local`）补全 `http://`，为公网域名补全 `https://`；
  - **纯 WebDAV 鉴权快速熔断**：非 HTML 网页响应的 401/403 权限错误立即终止并提示，绝不盲目切换地址导致账号锁定；
* **Peach 入库目录**：`.strm` 默认写入 `/MissPlayer/peach-media/[AVCODE].strm`（复用同步 WebDAV），也可自定义目录或单独配置 WebDAV；该目录必须由 Peach 挂载。第三方同步盘批量写入时串行，间隔 ≥ 300 ms；
* **PROPFIND 415 避坑**：发送空 Body 的 PROPFIND 请求时，**严禁携带 `Content-Type: application/xml` 标头**；必须将 415 与 405、207 一并视为目录已就绪，防止多余发起 `MKCOL` 导致刷屏黄告警。

### 5. 配置存储双写镜像与穿透互愈双轨备份 (Dual-Store Sync & Anti-Erase)
* **镜像双写持久化**：`storage.js` 中的 `setValue` 必须同时写入 `GM_setValue`（油猴跨域持久化）与 `localStorage`（本地同源灾备）；
* **穿透互愈双读机制**：`getValue` 优先读取 GM API；若读取为空或默认值，自动穿透读取 `localStorage`，读出健康值后自动反向补写修复 GM，彻底免疫换域名、沙箱就绪时序抖动；
* **云端合并凭据非空防抹杀**：WebDAV 云端合并（`mergeData`）与下载落盘（`applyDataToLocal`）必须对私有自建凭据（`betaDbEndpoint`, `betaDbApiKey`）执行绝对非空保护，只要本地已有有效配置，严禁用云端空值抹除；
* **实验特性开启防覆盖**：只要本地开启了 `betaMode`，绝不允许云端未开启状态覆盖关停。

---

## 🕷️ 爬虫引擎与实体提取规范

1. **统一收敛至番号校验引擎**：
   - 严禁爬虫模块私自使用简单的通配正则提取页面番号；
   - 必须统一接入 `src/utils/videoCode.js` 的 `matchAvCodeFromText` 与 `isValidAvCode` 分层漏斗管道；
2. **技术、欧美厂牌与假阳性前缀黑名单熔断**：
   - 日系正规番号前缀字母长度收敛至 2~6 位 (`{2,6}`)，从正则底层彻底阻断 7 位及以上的英文长词；
   - `TECHNICAL_BLACKLIST` 必须覆盖全部 12 个英文月份（`JAN` ~ `DEC`）、通用技术参数（`FPS`, `MB`, `VOL`, `H264` 等）、欧美成人厂牌（`NAUGHTY`, `BRAZZERS`, `BLACKED`, `REALITY`, `TUSHYS`, `BANG` 等）以及高频英文系统词（`UPDATE`, `POST`, `VIDEO`, `ASIAN`, `HOT` 等），严防类似 `NAUGHTY-930`、`SEP-2026` 假阳性；
   - 约束 `DM-` 等非全网通用前缀首位数字为 1~9，并避免向未收录该厂牌的源站（如 Jable）发起盲目请求导致 404 循环刷屏；
3. **宿主页面候选链接深度清洗**：
   - 跨域与广告熔断：排除所有跳往第三方外域的广告联盟或统计链接，严禁跨域提取假番号；
   - 分类路由拦截：严格排除 `/tags/`, `/genres/`, `/categories/`, `/makers/`, `/actresses/`, `/series/` 等非视频路由分段；
   - 结构上下文判定：兜底文本提取仅允许在包含封面图或处于视频卡片容器内的链接上生效；
4. **四级防重必选**：
   - 在向源站发起爬虫请求前，必须依次校验内存会话、IndexedDB、Supabase 及 WebDAV，**已收录的番号严禁重复抓取**。

---

## 🧪 Beta 模式与新特性治理规范 (Beta Feature Flag Governance)

为了保障生产环境稳定性与用户体验连续性，**即日起所有新功能、实验性特性或高阶能力必须严格受控于「Beta 模式」开关**：

1. **新功能准入原则 (Default Off in Beta)**：
   - 任何新增功能模块、实验性交互、多级网络抓取、外部数据库对接等能力，在初始开发与测试阶段，**必须挂载在设置菜单的「Beta 实验室」独立分段内**；
   - 所有 Beta 新功能默认必须保持为**关闭状态（Default OFF）**，由用户主动选择开启；
   - 核心代码执行逻辑中必须先行校验 Beta 开关（如 `playerState.settings.betaMode && playerState.settings.betaFeatureX`），未开启时完全走原有稳定链路；
   - **已从实验/开关转正为默认内置的能力**：
     - `Peach 入库` 已移出「实验功能 (`betaMode`)」，与「Webdav 备份与同步」平级收拢在「连接与同步」分组下，默认保持关闭并由其自身 `enabled` 开关控制；
     - **竖屏单手模式 (`SingleHandManager`)** 已转正为移动端竖屏默认行为（首次默认开启右手操控态 `singleHandCollapsed = false`，用户仍可在跳转行滑动或点击侧栏收起切换），不再在设置菜单中暴露开关；
     - **高光 60s 防误删撤销**、**高光分享链接还原 (Deep Linking)**、**控制栏快速跳转区常驻** 与 **启动自动检查更新** 均已转正为播放器默认内置能力，无需在设置面板暴露开关。
   - **数据模式与疯狂采集门控**：
     - `数据模式 (dataMode)` 在实验功能展开下独立展示（不嵌套于「显示播放热度」开关内），同时控制全网热度波形共享、社区评论采集共享与解析错误上报；
     - `疯狂采集模式 (crazyScrapeMode)` 仅当开启「实验功能 → 社区共享」或已配置 WebDAV 时方可开启，未满足条件时置灰禁用并给出提示，不再耦合调试日志开关。

2. **特性转正与剥离标准 (Promote to Stable)**：
   - 只有在 Beta 模式下经过至少 1 个完整版本周期的真机验证、异常与边界问题彻底闭环、且未收到任何致命缺陷反馈后，经评估方可从 Beta 实验室中“转正”；
   - 转正后的功能移入设置菜单对应的正式常规分段（如遥控器运行模式），或作为播放器默认行为启用。

---

## ⚡ 性能测试与性能优先实现规范 (Performance Router)

Miss Player 严格执行性能棘轮与零长任务守卫。完整测试方法论与性能编码模式已收敛至独立文档：**[docs/performance.md](./docs/performance.md)**。

### 📌 极速操作索引 (ADHD Quick Start)
- **跑性能快照**：`npm run test:perf`（全自动 CDP 无头测试，验证 mp:* 耗时与内存）；
- **做实机排查**：在真实 Chrome 打开目标页 ➔ `F12` ➔ **Performance** 面板 ➔ 查看 mp:* Timings 彩条；
- **开发硬红线**：
  1. **首屏零预载**：未展开面板严禁提前构建 DOM（未激活时仅允许保留浮动按钮）；
  2. **动效纯 GPU**：位移一律用 `transform: translate3d()`，带毛玻璃容器必须加 `contain: paint layout;`；
  3. **读写强分离**：严禁同帧内先改样式后读几何属性（拒绝 Layout Thrashing）；
  4. **零 GM 大数据**：评论与切片本地落盘一律强制使用 IndexedDB。

---

## ⚖️ 平台合规与分发红线 (GreasyFork & SleazyFork Rules)

所有代码编写、模块设计、依赖引入与版本发布，必须无条件遵从根目录的 **[GreasyFork&sleazyfork_rules.md](./GreasyFork&sleazyfork_rules.md)** 规范。开发过程中必须严格落实以下红线约束：

1. **绝对禁止隐瞒负面功能 (Zero Undisclosed Antifeatures)**：
   - 脚本必须保持 100% 纯本地运行，严禁加入任何用户行为监听、视频历史收集、设备指纹抓取或私有分析接口回传；用户自行配置的自托管端点（WebDAV、Peach、流网关）不属于此类，但必须默认关闭并在设置中明确展示；
   - 严禁在元信息 `@connect` 中声明未经披露或不必要的私有收集端点。
2. **严禁代码混淆与压缩 (No Obfuscation / No Mangling)**：
   - `webpack.config.js` 与 Vite 打包必须永久保持 `mangle: false`，确保编译后变量名与函数名清晰透明、完全可审计；
   - Babel 编译目标必须锁定为现代浏览器（Chrome 90+ / Safari 14+），严禁降级到古老的 ES5，避免引入携带单字母变量的冗余辅助垫片。
3. **产物体积预算策略（已取消 1.8 MB 构建拦截）**：
   - 已取消 `compliance-lint.js` 的 1.8 MB 硬性限制，CI 仅统计输出当前产物体积；仍需避免引入重型第三方库或未压缩静态大块资源。
4. **合规审计与危机应对纪律**：
   - 收到平台举报或问询时，必须严格遵守“**代码先行修复上线 -> 携带 Commit 实证客观回复申诉**”的 SOP 流程，严禁辩解推脱，严禁私自重新发布已被下架的脚本。

---

## 🔄 会话交接与知识沉淀工作流 (Handoff & Lesson Workflow)

> **知识总账前置约束**：
> - `Review docs/handoff/handoff-readme.md before major refactors, complex bug fixes, or session start.`
> - `FORBIDDEN: Repeating documented past mistakes -> USE: Consult docs/handoff/*-lesson.md or run handoff2docs.`
> - `FORBIDDEN: Ad-hoc getVideoCodeFromUrl() per manager or early return in dual-write deleteValue -> USE: PlayerCore.getVideoCode() single-source resolver + symmetric dual-store delete & WebDAV relative-path normalization.`
> - `FORBIDDEN: Unbound unsafeWindow.fetch in Stay sandbox or permanent sessionStorage short-circuit locks -> USE: unsafeWindow.fetch.bind(unsafeWindow) + GM_xmlhttpRequest fallback + per-node dataset & bounded TTL guard.`
> - `FORBIDDEN: Ephemeral CustomVideoPlayer exit flags or UTF-16 str[i] indexing over supplementary CJK planes -> USE: getTheaterSessionKey dual carrier (video dataset + FloatingButton Set) + Array.from/for-of codepoint iteration.`

当会话结束、阶段性里程碑达成或需要跨 Agent 交接工作时，**必须执行以下标准化沉淀工作流**，严禁仅将信息停留在会话对话中：

1. **交接文档归档 (Handoff)**：
   - 必须生成完整的交接文档并写入：`docs/handoff/yyyy-mm-dd-hhmmss-handoff.md` 与 `002.devlog/` 镜像归档；
   - 记录当前稳定版本号、Git Commit、已完成的核心成果拓扑、关键文件变动及下一阶段（For Next Session）任务清单；
   - 标明推荐后续 Agent 调用的关键 Skills 清单。
2. **经验教训沉淀 (Lesson Learned)**：
   - 必须将本阶段排查出的致命 Bug、隐藏陷阱、反模式及技术解决方案同步写入：`docs/handoff/yyyy-mm-dd-hhmmss-lesson.md`；
   - 重点记录平台合规红线教训、构建语法陷阱、Shadow DOM 隔离边界及异步调试经验；
   - 严格落实成对反模式禁令规范：`FORBIDDEN: X -> USE: Y`。
3. **全局总账维护 (Update Ledger)**：
   - 将新归档的条目倒序追加至 `docs/handoff/handoff-readme.md` 顶行，更新频次与状态追踪。
4. **两份文档强关联与时间戳一致性**：
   - `yyyy-mm-dd-hhmmss` 统一采用当前系统的精确本地时间戳（如 `2026-10-14-180701`）；
   - 生成后同步提交 Git 仓库进行版本受控。
5. **技能库自我成长与沉淀机制 (Skill Self-Evolution Protocol)**：
   - 自动定位本地全局技能库目录：`~/.pi/agent/skills/` 或 `C:\Users\chenahao\.agents\skills\modern-userscript`；
   - 将提炼出的架构设计哲学、合规红线约束与开箱即用的标准实现模板同步更新至技能对应专题目次；
   - 确保沉淀的内容高度通用化、解耦具体业务逻辑，使未来所有油猴项目均可直接受益。

---

## 🚀 开发与构建命令

* **开发监听构建**：`npm run dev`
* **版本自增同步**：`npm run bump`（Patch +0.0.1 并原子同步 5 处）或 `npm run bump -- <version>`
* **生产发布打包**：`npm run build`（生成 `dist/miss_player.user.js`、`dist/miss_player.meta.js`、`dist/miss_player.proxy.user.js`）
* **自动化门禁质检**：`npm run ci:check`（版本五处强同步核验、打包、体积审计、合规 Lint、SleazyFork 测试与沙箱启动验证）
* **GitHub 开发测试版推送工作流 (仅推 dev)**：
  `npm run bump && npm run ci:check && git add . && git commit -m "feat/fix: xxx" && git push origin dev`
* **正式发版标准 SOP (用户只要说“发版”即按此流水线全自动执行，绝不切换本地 dev 分支)**：
  1. `npm run bump:release`（在 dev 上剥离预发布后缀转正为正式版）
  2. `npm run ci:check`（全项门禁检验通过并构建生产产物）
  3. `git add . && git commit -m "chore(release): vX.Y.Z 正式版本发布"`
  4. `git push origin dev:main`（将 dev 代码镜像直推远程 main 分支，瞬间触发 SleazyFork Webhook 自动上线，本地分支依然留在 dev）
  5. `git tag -a vX.Y.Z -m "Release vX.Y.Z" && git push origin vX.Y.Z`（打 Tag 并推送）
  6. `gh release create vX.Y.Z dist/miss_player.user.js dist/miss_player.meta.js dist/miss_player.proxy.user.js --title "vX.Y.Z ..." --notes "..."`（创建 GitHub Release）
  7. `npm run bump && npm run ci:check && git add . && git commit -m "chore(test): 开启下一代测试版本 vX.Y.(Z+1)-beta.001" && git push origin dev`（开启下一代测试版本）
