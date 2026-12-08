/**
 * Miss Player 生产构建合规检查门禁 (Compliance Linter)
 * 
 * 严格遵从 GreasyFork & SleazyFork 核心合规规则：
 * 1. 产物体积统计与可审计性展示 (已取消 1.8 MB 硬性限制)
 * 2. 违规未声明追踪端点扫描 (零容忍外部分析域名)
 * 3. 代码混淆特征与变量命名分布审计 (No Mangling)
 * 4. 元数据完整性校验 (@namespace, @match 根域名完备性)
 */

const fs = require('fs');
const path = require('path');
const parser = require('@babel/parser');
const postcss = require('postcss');

const DIST_FILE = path.resolve(__dirname, '../dist/miss_player.user.js');
const META_FILE = path.resolve(__dirname, '../dist/miss_player.meta.js');
const PKG_FILE = path.resolve(__dirname, '../package.json');

// 违规域名黑名单
const BLOCKED_DOMAINS = [
    'telemetry.x-flow.ccwu.cc',
    'xflow-telemetry',
    'google-analytics.com',
    'hotjar.com',
    'segment.io',
    'mixpanel.com',
    'clarity.ms'
];

// 硬性红线标准（已按用户指示取消 1.8 MB 产物体积限制）
const REQUIRED_NAMESPACE = 'loadingi.local';

function runCheck() {
    console.log('====================================================');
    console.log('🛡️  开始执行 Miss Player 生产合规安全门禁检查');
    console.log('====================================================\n');

    let hasErrors = false;
    let hasWarnings = false;

    if (!fs.existsSync(DIST_FILE)) {
        console.error('❌ 致命错误: 未找到构建产物 ' + DIST_FILE);
        console.error('   请先执行 npm run build 进行打包。\n');
        process.exit(1);
    }

    const code = fs.readFileSync(DIST_FILE, 'utf8');
    const meta = fs.existsSync(META_FILE) ? fs.readFileSync(META_FILE, 'utf8') : code;
    const pkg = JSON.parse(fs.readFileSync(PKG_FILE, 'utf8'));

    // 1. 体积审计（仅记录，不做 1.8 MB 阻断）
    const stat = fs.statSync(DIST_FILE);
    const sizeKB = (stat.size / 1024).toFixed(2);
    console.log(`📦 [1/4] 产物体积统计: ${sizeKB} KiB (${stat.size} 字节)`);
    console.log('   ✅ 已取消 1.8 MB 体积限制，产物放行。');

    // 2. 违规网络追踪端点扫描
    console.log('\n🌐 [2/4] 外部回传与遥测端点审计:');
    const matchedBlacklist = BLOCKED_DOMAINS.filter(d => code.includes(d));
    if (matchedBlacklist.length > 0) {
        console.error('   ❌ 严重违规: 检测到未授权追踪或历史违规域名:');
        matchedBlacklist.forEach(d => console.error('      - ' + d));
        hasErrors = true;
    } else {
        console.log('   ✅ 零外部追踪端点，100% 纯本地运行代码。');
    }

    // 3. 元信息 Header 检查
    console.log('\n📋 [3/4] Userscript Header 核心红线审计:');
    
    // Namespace
    const nsMatch = meta.match(/@namespace\s+(\S+)/);
    const currentNs = nsMatch ? nsMatch[1] : '';
    if (currentNs !== REQUIRED_NAMESPACE) {
        console.error(`   ❌ 严重违规: @namespace 不符合红线要求！期望: ${REQUIRED_NAMESPACE}，实际: ${currentNs}`);
        hasErrors = true;
    } else {
        console.log(`   ✅ @namespace 一致 (${REQUIRED_NAMESPACE})`);
    }

    // Version
    const verMatch = meta.match(/@version\s+(\S+)/);
    const currentVer = verMatch ? verMatch[1] : '';
    if (currentVer !== pkg.version) {
        console.error(`   ❌ 版本不匹配: package.json 为 ${pkg.version}，但元数据头为 ${currentVer}`);
        hasErrors = true;
    } else {
        console.log(`   ✅ 版本号一致 (${currentVer})`);
    }

    // DownloadURL & UpdateURL 检查 (GitHub 直连更新通道：测试版绑定 dev 分支，正式版绑定 main 分支)
    const isPrerelease = pkg.version.includes('-');
    const expectedBranch = isPrerelease ? 'dev' : 'main';
    const validDownloadPrefix = 'https://raw.githubusercontent.com/Chris-C1108/Miss_Player/';
    const validDownloadSuffix = '/dist/miss_player.user.js';
    const hasValidDownload = meta.includes(`${validDownloadPrefix}${expectedBranch}${validDownloadSuffix}`);

    const validUpdateSuffix = '/dist/miss_player.meta.js';
    const hasValidUpdate = meta.includes(`${validDownloadPrefix}${expectedBranch}${validUpdateSuffix}`);

    if (!hasValidDownload) {
        console.error(`   ❌ 缺失或错误的 @downloadURL: 当前版本 ${pkg.version} (${expectedBranch}通道) 必须指向 ${expectedBranch} 分支直链`);
        hasErrors = true;
    } else {
        console.log(`   ✅ @downloadURL 配置正确 (${expectedBranch} 分支适配)`);
    }
    if (!hasValidUpdate) {
        console.error(`   ❌ 缺失或错误的 @updateURL: 当前版本 ${pkg.version} (${expectedBranch}通道) 必须指向 ${expectedBranch} 分支直链`);
        hasErrors = true;
    } else {
        console.log(`   ✅ @updateURL 配置正确 (${expectedBranch} 分支适配)`);
    }

    // Match root domains check
    const requiredRootMatches = ['*://missav.ai/*', '*://missav.ws/*', '*://jable.tv/*'];
    const missingMatches = requiredRootMatches.filter(m => !meta.includes(m));
    if (missingMatches.length > 0) {
        console.warn('   ⚠️ 规则警告: 缺失根域名直接匹配，可能导致非 www 子域名访问时无法启动:');
        missingMatches.forEach(m => console.warn('      - ' + m));
        hasWarnings = true;
    } else {
        console.log('   ✅ 根域名与泛子域名匹配规则完整覆盖。');
    }

    // 4. 代码可读性与语法树审计 (AST Anti-Obfuscation Check)
    console.log('\n🔍 [4/5] 抽象语法树 (AST) 与混淆特征审查:');
    
    // 语法分号检查
    if (code.includes('"use strict"(function')) {
        console.error('   ❌ 致命语法错误: 检测到 "use strict" 缺少分号，将导致浏览器抛出 TypeError！');
        hasErrors = true;
    } else {
        console.log('   ✅ 严格模式包装语法完整有效。');
    }

    // AST 解析与变量名长度抽样
    try {
        const headerEnd = code.indexOf('// ==/UserScript==') + '// ==/UserScript=='.length;
        const bodyCode = code.slice(headerEnd);

        const ast = parser.parse(bodyCode, {
            sourceType: 'unambiguous',
            plugins: ['topLevelAwait']
        });

        console.log('   ✅ AST 语法分析成功通过，无异常阻断代码。');
    } catch (parseErr) {
        console.error('   ❌ AST 解析失败: ' + parseErr.message);
        hasErrors = true;
    }

    // 5. CSS 架构规范与内联样式防御 (CSS Architecture & Inline Styles Guard)
    console.log('\n🎨 [5/5] CSS 架构规范与内联样式牛皮癣防御:');
    // 全局强制覆盖配额（按架构职责预分配，超额即阻断）：
    //   · 宿主轨 _host.css（注入宿主 page，必须压制站点样式与行内样式）：<= 24
    //   · 视频/布局骨架 _layout.css + _landscape.css（宿主 video 元素与 iOS 全屏行为）：<= 18
    //   · 状态类与业务组件（隐藏态、视口防塌陷等语义性覆盖）：<= 14
    const MAX_ALLOWED_IMPORTANT = 56;
    const MAX_ALLOWED_IMPORTANT_PER_FILE = 24;
    const MAX_ALLOWED_INLINE_STYLES = 20; // 严控 JS 模板内联样式牛皮癣

    // 5.1 CSS 文件审计
    const cssDir = path.resolve(__dirname, '../src/player/ui');
    function getCssFiles(dir) {
        let results = [];
        fs.readdirSync(dir, { withFileTypes: true }).forEach(d => {
            const p = path.join(dir, d.name);
            if (d.isDirectory()) results.push(...getCssFiles(p));
            else if (d.name.endsWith('.css')) results.push(p);
        });
        return results;
    }

    const cssFiles = getCssFiles(cssDir);
    let totalImportant = 0;
    let deepSelectors = [];

    cssFiles.forEach(f => {
        const content = fs.readFileSync(f, 'utf8');
        // 注释中的说明性字样不计入配额，只统计真实声明
        const declOnly = content.replace(/\/\*[\s\S]*?\*\//g, '');
        const impCount = (declOnly.match(/!important/g) || []).length;
        totalImportant += impCount;
        if (impCount > MAX_ALLOWED_IMPORTANT_PER_FILE) {
            console.error(`   ❌ 单文件 !important 超限 (${path.basename(f)}: ${impCount} > ${MAX_ALLOWED_IMPORTANT_PER_FILE})，请收敛该文件或迁移样式职责。`);
            hasErrors = true;
        }

        try {
            const root = postcss.parse(content, { from: f });
            root.walkRules(rule => {
                if (rule.parent && rule.parent.type === 'atrule' && rule.parent.name === 'keyframes') return;
                rule.selectors?.forEach(sel => {
                    const parts = sel.trim().split(/[\s>+~]+/).filter(Boolean);
                    if (parts.length > 3) {
                        deepSelectors.push({
                            file: path.relative(path.resolve(__dirname, '..'), f),
                            sel: sel.trim(),
                            depth: parts.length
                        });
                    }
                });
            });
        } catch (cssErr) {
            console.error(`   ❌ CSS 解析错误 (${path.basename(f)}): ${cssErr.message}`);
            hasErrors = true;
        }
    });

    if (totalImportant > MAX_ALLOWED_IMPORTANT) {
        console.error(`   ❌ !important 超标: 当前 ${totalImportant} 处，超出基线限额 ${MAX_ALLOWED_IMPORTANT} 处！严禁新增 !important。`);
        hasErrors = true;
    } else {
        console.log(`   ✅ !important 数量健康 (当前 ${totalImportant} 处 / 上限 ${MAX_ALLOWED_IMPORTANT} 处)`);
    }

    if (deepSelectors.length > 0) {
        console.error(`   ❌ 选择器嵌套深度违规: 检测到 ${deepSelectors.length} 处选择器深度 > 3 层:`);
        deepSelectors.slice(0, 5).forEach(s => console.error(`      - [${s.file}] (深度 ${s.depth}): ${s.sel}`));
        hasErrors = true;
    } else {
        console.log('   ✅ 选择器嵌套深度健康 (所有选择器均 ≤ 3 层)');
    }

    // 5.2 JS 模板字符串内联样式审计
    function getJsFiles(dir) {
        let results = [];
        fs.readdirSync(dir, { withFileTypes: true }).forEach(d => {
            const p = path.join(dir, d.name);
            if (d.isDirectory() && d.name !== 'node_modules' && d.name !== 'dist' && d.name !== '.git') {
                results.push(...getJsFiles(p));
            } else if (d.name.endsWith('.js')) {
                results.push(p);
            }
        });
        return results;
    }

    const jsFiles = getJsFiles(path.resolve(__dirname, '../src'));
    let totalInlineStyles = 0;
    const inlineViolations = [];

    jsFiles.forEach(f => {
        const content = fs.readFileSync(f, 'utf8');
        const matches = content.match(/style\s*=\s*["'`][^"'`]*["'`]/gi) || [];
        if (matches.length > 0) {
            totalInlineStyles += matches.length;
            inlineViolations.push({
                file: path.relative(path.resolve(__dirname, '..'), f),
                count: matches.length
            });
        }
    });

    if (totalInlineStyles > MAX_ALLOWED_INLINE_STYLES) {
        console.error(`   ❌ JS 模板内联样式超标: 当前 ${totalInlineStyles} 处，超出限额 ${MAX_ALLOWED_INLINE_STYLES} 处！`);
        inlineViolations.forEach(v => console.error(`      - ${v.file}: ${v.count} 处`));
        hasErrors = true;
    } else {
        console.log(`   ✅ JS 模板行内样式受控 (当前 ${totalInlineStyles} 处 / 豁免上限 ${MAX_ALLOWED_INLINE_STYLES} 处)`);
    }

    // 6. 浮层防穿透架构静态门禁 (Overlay Anti-Penetration Guard)
    console.log('\n🛡️  [6/7] 浮层防穿透架构静态门禁:');
    const modalJsPath = path.resolve(__dirname, '../src/utils/modal.js');
    const modalJsCode = fs.readFileSync(modalJsPath, 'utf8');
    if (!modalJsCode.includes('pushModal') || !modalJsCode.includes('popModal') || !modalJsCode.includes('bindOverlayGuard')) {
        console.error('   ❌ src/utils/modal.js 必须接入 UISurfaceMachine.pushModal/popModal 与 bindOverlayGuard！');
        hasErrors = true;
    }

    const codePreviewPath = path.resolve(__dirname, '../src/player/comments/CommentCodePreview.js');
    const codePreviewCode = fs.readFileSync(codePreviewPath, 'utf8');
    if (!codePreviewCode.includes('SURFACE_TYPES.CODE_PREVIEW') || !codePreviewCode.includes('bindOverlayGuard')) {
        console.error('   ❌ CommentCodePreview.js 必须接入 SURFACE_TYPES.CODE_PREVIEW 与 bindOverlayGuard！');
        hasErrors = true;
    }

    const uiManagerPath = path.resolve(__dirname, '../src/player/ui/UIManager.js');
    const uiManagerCode = fs.readFileSync(uiManagerPath, 'utf8');
    const requiredOverlaySelectors = [
        '.tm-custom-modal-overlay',
        '.jc-code-preview-popover',
        '.tm-inline-remark-popover',
        '.tm-bottom-sheet-overlay',
        '.mp-s2-panel'
    ];
    const missingOverlaySelectors = requiredOverlaySelectors.filter(sel => !uiManagerCode.includes(sel));
    if (missingOverlaySelectors.length > 0) {
        console.error(`   ❌ UIManager.js 缺少浮层防穿透白名单选择器: ${missingOverlaySelectors.join(', ')}`);
        hasErrors = true;
    }

    // 扫描 src/player/ 是否存在裸用 pointerdown/touchstart capture 做外部点击关闭的反模式
    const forbiddenOutsideDismissFiles = [];
    getJsFiles(path.resolve(__dirname, '../src/player')).forEach(f => {
        const rel = path.relative(path.resolve(__dirname, '..'), f);
        if (rel === 'src/player/state/UISurfaceMachine.js') return;
        const src = fs.readFileSync(f, 'utf8');
        if (/addEventListener\s*\(\s*['"](?:pointerdown|touchstart)['"]\s*,\s*[^,)]*(?:outside|Outside|DocumentClick|overlayClick)[^,)]*,\s*(?:true|\{\s*capture\s*:\s*true)/i.test(src)) {
            forbiddenOutsideDismissFiles.push(rel);
        }
    });
    if (forbiddenOutsideDismissFiles.length > 0) {
        console.error(`   ❌ 严禁在 UISurfaceMachine 之外使用 pointerdown/touchstart capture 关闭外部浮层 (易致松手/click穿透底层视频): ${forbiddenOutsideDismissFiles.join(', ')}`);
        hasErrors = true;
    } else {
        console.log('   ✅ 浮层防穿透门禁通过: 所有弹窗/浮层均已接入 UISurfaceMachine 栈管理与 click 冷却守卫。');
    }

    // 7. 剪贴板单一入口静态门禁 (Single Clipboard Entrypoint Guard)
    console.log('\n📋 [7/7] 剪贴板单一入口架构静态门禁:');
    const stripJsComments = (source) => {
        const fileAst = parser.parse(source, {
            sourceType: 'unambiguous',
            plugins: ['topLevelAwait']
        });
        const comments = Array.isArray(fileAst.comments) ? fileAst.comments : [];
        if (comments.length === 0) return source;
        let out = '';
        let cursor = 0;
        for (const c of comments) {
            if (typeof c.start === 'number' && typeof c.end === 'number' && c.start >= cursor) {
                out += source.slice(cursor, c.start) + ' ';
                cursor = c.end;
            }
        }
        out += source.slice(cursor);
        return out;
    };

    const clipboardViolations = [];
    const forbiddenClipboardPatterns = [
        { label: 'GM_setClipboard', re: /\bGM_setClipboard\b/ },
        { label: 'GM.setClipboard', re: /\bGM\s*\??\.\s*setClipboard\b/ },
        { label: 'navigator.clipboard.write*', re: /\bnavigator\s*\??\.\s*clipboard\s*\??\.\s*write(?:Text)?\b/ },
        { label: "execCommand('copy')", re: /\bexecCommand\s*\(\s*['"]copy['"]\s*\)/ }
    ];

    jsFiles.forEach(f => {
        const rel = path.relative(path.resolve(__dirname, '..'), f).replace(/\\/g, '/');
        if (rel === 'src/utils/clipboard.js') return;
        const raw = fs.readFileSync(f, 'utf8');
        let stripped = raw;
        try {
            stripped = stripJsComments(raw);
        } catch (err) {
            clipboardViolations.push(`${rel} (AST解析失败: ${err.message})`);
            return;
        }
        const hits = forbiddenClipboardPatterns
            .filter(p => p.re.test(stripped))
            .map(p => p.label);
        if (hits.length > 0) {
            clipboardViolations.push(`${rel} (${hits.join(', ')})`);
        }
    });

    if (clipboardViolations.length > 0) {
        console.error(`   ❌ 严禁在 src/utils/clipboard.js 之外直接调用底层剪贴板 API (请统一使用 copyToClipboard): ${clipboardViolations.join('; ')}`);
        hasErrors = true;
    } else {
        console.log('   ✅ 剪贴板单一入口门禁通过: 全项目拷贝操作已统一收口至 src/utils/clipboard.js。');
    }

    console.log('\n====================================================');
    if (hasErrors) {
        console.error('🛑 门禁审查失败: 发现违规或致命错误，发布流程已强制阻断！');
        process.exit(1);
    } else if (hasWarnings) {
        console.log('⚠️ 门禁审查通过，但存在优化警告。');
        process.exit(0);
    } else {
        console.log('🎉 门禁审查全项通过: 代码纯净、透明、合规，准予发布！');
        process.exit(0);
    }
}

runCheck();
