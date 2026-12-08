import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import { formatCompactTime } from '../src/utils/time.js';

if (typeof registerHooks === 'function') {
    registerHooks({
        load(url, context, nextLoad) {
            if (url.includes('.css')) {
                return { format: 'module', shortCircuit: true, source: 'export default "";' };
            }
            return nextLoad(url, context);
        }
    });
}

console.log('🧪 开始执行片段列表与附带高光片段 UI/UX 修复专项单元测试...');

// 1. 验证 formatCompactTime 紧凑时间格式化与一致性（Math.floor）
assert.equal(formatCompactTime(0), '00:00');
assert.equal(formatCompactTime(65.9), '01:05');
assert.equal(formatCompactTime(15 * 60 + 28.4), '15:28');
assert.equal(formatCompactTime(24 * 60 + 39.9), '24:39');
assert.equal(formatCompactTime(35 * 60 + 25.6), '35:25');
assert.equal(formatCompactTime(3600), '1:00:00');
assert.equal(formatCompactTime(1 * 3600 + 22 * 60 + 14.9), '1:22:14');
assert.equal(formatCompactTime(-5), '00:00');
assert.equal(formatCompactTime(Number.NaN), '00:00');
assert.equal(formatCompactTime(Number.POSITIVE_INFINITY), '00:00');
console.log('✅ 1. formatCompactTime 紧凑格式化与边界用例通过');

// 2. 验证 MarkerBottomSheet 源码契约（动作簇分离、焦点回调修复、compact 时间与半选态）
const sheetJs = fs.readFileSync('src/player/managers/MarkerBottomSheet.js', 'utf8');
assert.ok(sheetJs.includes('formatCompactTime'), 'MarkerBottomSheet 必须统一使用 formatCompactTime');
assert.ok(!sheetJs.includes('formatTimeWithHours('), 'MarkerBottomSheet 不应再使用带冗余 00: 前缀的 formatTimeWithHours');
assert.ok(sheetJs.includes('mp-sheet-row-actions'), 'MarkerBottomSheet 必须将删除图标放入独立右侧 .mp-sheet-row-actions 容器');
assert.ok(!sheetJs.includes('mp-sheet-ai-tag-btn'), 'MarkerBottomSheet 必须移除不准确的 AI 生成备注按钮');
assert.ok(!sheetJs.includes('mp-sheet-tag-toggle-btn'), 'MarkerBottomSheet 必须移除行内冗余的独立快捷词展开按钮');
assert.ok(sheetJs.includes('mp-sheet-accessory-bar'), 'MarkerBottomSheet 必须提供输入框聚焦自动激活的快捷词 Accessory Bar');
assert.ok(
    sheetJs.includes("mainRow.className = isInterval ? 'tm-sheet-item-main is-interval' : 'tm-sheet-item-main'"),
    'MarkerBottomSheet 必须为区间行主行标记 .is-interval 以防输入框被挤压'
);
assert.ok(
    sheetJs.includes('alwaysFocus: true') &&
    sheetJs.includes('this._activateNoteAccessory('),
    'MarkerBottomSheet 必须在输入框聚焦时自动激活快捷词栏并在点击词条后维持焦点'
);
assert.ok(
    sheetJs.includes('this._selectAllCheckbox.indeterminate ='),
    'MarkerBottomSheet 必须支持全选复选框三态 (indeterminate)'
);
console.log('✅ 2. MarkerBottomSheet 结构与焦点修复源码契约通过');

// 3. 验证 _marker_sheet.css 不再使用会与 _controls.css 发生 specificity 冲突的 position: absolute
const sheetCss = fs.readFileSync('src/player/ui/styles/02_components/_marker_sheet.css', 'utf8');
assert.ok(!sheetCss.includes('.mp-sheet-input-row.has-ai'), '已移除基于内嵌 padding-right 的脆弱规则');
assert.ok(sheetCss.includes('.mp-sheet-row-actions'), '_marker_sheet.css 必须包含 .mp-sheet-row-actions 样式');
assert.ok(sheetCss.includes('.tm-sheet-item-main.is-interval .mp-sheet-input-row'), '_marker_sheet.css 必须为区间行输入区提供独立整行扩展布局');
assert.ok(sheetCss.includes('font-size: 16px;'), '_marker_sheet.css 必须保持 16px 输入框字号防 iOS 自动缩放');
assert.ok(!sheetCss.includes('.mp-sheet-ai-tag-btn'), '_marker_sheet.css 应移除废弃的 .mp-sheet-ai-tag-btn 样式');
assert.ok(!sheetCss.includes('.mp-sheet-tag-toggle-btn'), '_marker_sheet.css 应移除废弃的 .mp-sheet-tag-toggle-btn 样式');
assert.ok(sheetCss.includes('.tm-sheet-delete-btn'), '_marker_sheet.css 必须保留 .tm-sheet-delete-btn 样式');
const sheetItemBlockMatch = sheetCss.match(/\.tm-sheet-item\s*\{[^}]*\}/);
assert.ok(
    sheetItemBlockMatch && /flex\s*:\s*0\s+0\s+auto|flex-shrink\s*:\s*0/.test(sheetItemBlockMatch[0]),
    '.tm-sheet-item 必须声明 flex: 0 0 auto / flex-shrink: 0'
);
const accessoryBarMatch = sheetCss.match(/\.mp-sheet-accessory-bar\s*\{[^}]*\}/);
assert.ok(
    accessoryBarMatch && /flex\s*:\s*0\s+0\s+auto/.test(accessoryBarMatch[0]) && accessoryBarMatch[0].includes('box-sizing: border-box'),
    '.mp-sheet-accessory-bar 必须声明 flex: 0 0 auto 与 box-sizing: border-box'
);
const accessoryStripMatch = sheetCss.match(/\.mp-sheet-accessory-strip\s*\{[^}]*\}/);
assert.ok(
    accessoryStripMatch && accessoryStripMatch[0].includes('flex-wrap: nowrap') && accessoryStripMatch[0].includes('overflow-x: auto'),
    '.mp-sheet-accessory-strip 必须为单行可横向滑动容器'
);
console.log('✅ 3. _marker_sheet.css 布局防碰撞与样式治理通过');

// 4. 验证 CommentPanel 与 CommentComposer 计数同步、未选淡出与统一时间戳
const panelJs = fs.readFileSync('src/player/controls/CommentPanel.js', 'utf8');
const composerJs = fs.readFileSync('src/player/controls/CommentComposer.js', 'utf8');
const modalsCss = fs.readFileSync('src/player/ui/styles/02_components/_modals.css', 'utf8');
const commentsCss = fs.readFileSync('src/player/ui/styles/02_components/_comments.css', 'utf8');

assert.ok(panelJs.includes('tm-tag-select-count'), 'CommentPanel 必须在附带高光抽屉顶栏展示数量计数胶囊');
assert.ok(composerJs.includes('formatCompactTime'), 'CommentComposer 必须使用 formatCompactTime 与片段列表保持秒级一致');
assert.ok(composerJs.includes('tagSelectCountBadge'), 'CommentComposer 必须联动更新 .tm-tag-select-count');
assert.ok(composerJs.includes("row.classList.toggle('is-unchecked', !checkbox.checked)"), 'CommentComposer 必须标记未勾选项 .is-unchecked');
assert.ok(modalsCss.includes('.tm-tag-select-item.is-unchecked'), '_modals.css 必须为未勾选项提供柔和弱化样式');
assert.ok(commentsCss.includes('.tm-tag-checkbox:indeterminate'), '_comments.css 必须支持圆形复选框半选态样式');
console.log('✅ 4. CommentPanel / CommentComposer / CSS 统一体验契约通过');

// 5. 验证 tagTaxonomy 第一性原理核心词精简、个人常用词提取与记忆置顶行为
const { collectQuickChipCandidates, recordQuickChipUsage, MARKER_QUICK_FREQ_KEY } = await import('../src/player/managers/tagTaxonomy.js');
const { deleteValue } = await import('../src/utils/storage.js');
{
    const memGm = new Map();
    const prevGet = globalThis.GM_getValue;
    const prevSet = globalThis.GM_setValue;
    const prevDel = globalThis.GM_deleteValue;
    globalThis.GM_getValue = (k, def) => (memGm.has(k) ? memGm.get(k) : def);
    globalThis.GM_setValue = (k, v) => { memGm.set(k, v); };
    globalThis.GM_deleteValue = (k) => { memGm.delete(k); };
    try {
        deleteValue(MARKER_QUICK_FREQ_KEY);
        recordQuickChipUsage('#深喉 换装');
        recordQuickChipUsage('换装');
        const candidates = collectQuickChipCandidates({
            lang: 'zh-CN',
            currentTabs: [{ id: 't1', comment: '#高潮 片段不错' }]
        });
        assert.equal(candidates.personalTokens[0], '换装', '个人高频手写词应自动排在首位');
        assert.ok(candidates.personalTokens.includes('#深喉') && candidates.personalTokens.includes('#高潮'), '历史与当前片内常用词均应晋升至前排');
        assert.equal(candidates.coreTokens.includes('#深喉'), false, '前排个人常用词不应在核心词中重复出现');
        assert.ok(candidates.coreTokens.length + candidates.personalTokens.length <= 15, '首屏快捷栏总数应极简克制');
        assert.equal(candidates.extraTokens.includes('#黑丝'), true, '补充场景词应折叠在更多列表内按需展示');
        deleteValue(MARKER_QUICK_FREQ_KEY);
    } finally {
        globalThis.GM_getValue = prevGet;
        globalThis.GM_setValue = prevSet;
        globalThis.GM_deleteValue = prevDel;
    }
}
console.log('✅ 5. tagTaxonomy 第一性原理快捷词与个人常用置顶行为通过');

// 6. 验证 MarkerBottomSheet 聚焦备注框自动唤起 Accessory Bar、点选词条写入并保活焦点、无 AI/标签冗余按钮
{
    const memGm = new Map();
    const prevGet = globalThis.GM_getValue;
    const prevSet = globalThis.GM_setValue;
    const prevDel = globalThis.GM_deleteValue;
    const prevDoc = globalThis.document;
    const prevWin = globalThis.window;

    globalThis.GM_getValue = (k, def) => (memGm.has(k) ? memGm.get(k) : def);
    globalThis.GM_setValue = (k, v) => { memGm.set(k, v); };
    globalThis.GM_deleteValue = (k) => { memGm.delete(k); };

    const makeEl = (tag) => {
        const classes = new Set();
        const node = {
            tagName: String(tag).toUpperCase(),
            children: [],
            parentElement: null,
            parentNode: null,
            dataset: {},
            attributes: {},
            listeners: {},
            style: { setProperty() {} },
            type: '',
            value: '',
            placeholder: '',
            checked: false,
            indeterminate: false,
            scrollTop: 0,
            scrollLeft: 0,
            clientHeight: 320,
            offsetTop: 0,
            offsetParent: null,
            _focusCount: 0,
            classList: {
                add: (...cls) => cls.forEach((c) => classes.add(c)),
                remove: (...cls) => cls.forEach((c) => classes.delete(c)),
                toggle: (c, force) => {
                    const next = force !== undefined ? Boolean(force) : !classes.has(c);
                    if (next) classes.add(c);
                    else classes.delete(c);
                    return next;
                },
                contains: (c) => classes.has(c)
            },
            get className() { return Array.from(classes).join(' '); },
            set className(v) {
                classes.clear();
                String(v || '').split(/\s+/).filter(Boolean).forEach((c) => classes.add(c));
            },
            appendChild(child) {
                child.parentElement = this;
                child.parentNode = this;
                this.children.push(child);
                return child;
            },
            remove() {
                if (this.parentNode && Array.isArray(this.parentNode.children)) {
                    this.parentNode.children = this.parentNode.children.filter((x) => x !== this);
                }
            },
            contains(target) {
                if (target === this) return true;
                return this.children.some((c) => c.contains(target));
            },
            closest() { return null; },
            getRootNode() { return mockDoc; },
            setAttribute(k, v) { this.attributes[k] = String(v); },
            addEventListener(evt, fn) {
                if (!this.listeners[evt]) this.listeners[evt] = [];
                this.listeners[evt].push(fn);
            },
            dispatch(evt, extra = {}) {
                const ev = { type: evt, target: this, cancelable: true, stopPropagation() {}, preventDefault() {}, ...extra };
                (this.listeners[evt] || []).forEach((fn) => fn(ev));
            },
            focus() {
                this._focusCount += 1;
                mockDoc.activeElement = this;
                this.dispatch('focus');
            },
            blur() {
                if (mockDoc.activeElement === this) mockDoc.activeElement = null;
                this.dispatch('blur');
            },
            click() { this.dispatch('click'); },
            scrollTo() {},
            querySelector(sel) { return this.querySelectorAll(sel)[0] || null; },
            querySelectorAll(sel) {
                const cls = sel.replace(/^\./, '');
                const out = [];
                const walk = (cur) => {
                    for (const ch of cur.children) {
                        if (ch.classList.contains(cls)) out.push(ch);
                        walk(ch);
                    }
                };
                walk(this);
                return out;
            }
        };
        return node;
    };

    const playerContainer = makeEl('div');
    playerContainer.className = 'tm-player-container';
    const shadowRoot = { querySelector: (sel) => (sel === '.tm-player-container' ? playerContainer : null) };
    const mockDoc = {
        activeElement: null,
        createElement: (tag) => makeEl(tag),
        querySelector: (sel) => (sel === 'miss-player-root' ? { shadowRoot } : null)
    };
    globalThis.document = mockDoc;
    globalThis.window = { innerWidth: 390, innerHeight: 844, scrollY: 0, scrollX: 0, scrollTo() {} };

    try {
        const { MarkerBottomSheet } = await import('../src/player/managers/MarkerBottomSheet.js');
        let saveCount = 0;
        let renderCount = 0;
        const tab = { id: 'tab-1', type: 'highlight', startTime: 120, endTime: null, comment: '' };
        const loopMgr = {
            tabs: [tab],
            activeTabId: null,
            tabColors: ['200, 100%, 55%'],
            tabAddBtn: null,
            storageKey: 'tabs_TEST-001',
            _saveTabs: () => { saveCount += 1; },
            renderTabs: () => { renderCount += 1; },
            controlManager: { controlButtonsContainer: playerContainer, playerCore: { uiManager: { playerContainer, shadowRoot } } }
        };
        const sheet = new MarkerBottomSheet(loopMgr);
        sheet.open();

        assert.equal(playerContainer.querySelector('.mp-sheet-ai-tag-btn'), null, '行内不得渲染 AI 生成备注按钮');
        assert.equal(playerContainer.querySelector('.mp-sheet-tag-toggle-btn'), null, '行内不得渲染独立快捷词按钮');
        assert.ok(playerContainer.querySelector('.tm-sheet-delete-btn'), '行内应保留删除按钮');

        const accessoryBar = playerContainer.querySelector('.mp-sheet-accessory-bar');
        assert.ok(accessoryBar, '面板内必须存在 Accessory Bar');
        assert.equal(accessoryBar.classList.contains('is-visible'), false, '未聚焦备注输入框时 Accessory Bar 默认隐藏');

        const noteInput = playerContainer.querySelector('.tm-sheet-item-comment-input');
        noteInput.focus();
        assert.equal(accessoryBar.classList.contains('is-visible'), true, '聚焦备注输入框后必须自动展示 Accessory Bar');

        const firstChip = accessoryBar.querySelectorAll('.mp-sheet-accessory-chip')[0];
        assert.ok(firstChip, 'Accessory Bar 内应渲染快捷词芯片');
        const chipText = firstChip.dataset.tag;

        // 模拟在芯片上左右滑动浏览 Accessory Bar：不得触发误触写入，且不产生合成点击误写
        firstChip.dispatch('touchstart', { touches: [{ clientX: 180, clientY: 700 }] });
        firstChip.dispatch('touchmove', { touches: [{ clientX: 132, clientY: 701 }] });
        firstChip.dispatch('touchend', { changedTouches: [{ clientX: 132, clientY: 701 }] });
        firstChip.click();
        assert.equal(tab.comment, '', '左右滑动浏览 Accessory Bar 时严禁误触选中芯片');
        assert.equal(mockDoc.activeElement, noteInput, '左右滑动结束后应维持输入框焦点');

        // 模拟紧接着在另一颗芯片上真实短按与桌面 click 追加
        const secondChip = accessoryBar.querySelectorAll('.mp-sheet-accessory-chip')[1];
        const secondText = secondChip.dataset.tag;
        secondChip.dispatch('touchstart', { touches: [{ clientX: 200, clientY: 700 }] });
        secondChip.dispatch('touchmove', { touches: [{ clientX: 202, clientY: 701 }] });
        secondChip.dispatch('touchend', { changedTouches: [{ clientX: 202, clientY: 701 }] });
        assert.equal(tab.comment, secondText, '位移 <= 8px 的真实点击应正常写入备注');
        assert.equal(secondChip.classList.contains('is-selected'), true, '已写入的快捷词应呈选中高亮');

        const thirdChip = accessoryBar.querySelectorAll('.mp-sheet-accessory-chip')[2];
        const thirdText = thirdChip.dataset.tag;
        thirdChip.click();
        assert.equal(tab.comment, `${secondText} ${thirdText}`, '桌面 click 点击未滑动芯片应正常追加快捷词');
        assert.equal(thirdChip.classList.contains('is-selected'), true, '点击后的快捷词应呈选中高亮');
        assert.ok(saveCount >= 1 && renderCount >= 1, '点选快捷词应实时持久化并刷新胶囊');
        assert.equal(mockDoc.activeElement, noteInput, '点选快捷词后必须维持输入框焦点（防 iOS 键盘闪退）');

        const moreBtn = accessoryBar.querySelector('.mp-sheet-accessory-more-btn');
        const extraBox = accessoryBar.querySelector('.mp-sheet-accessory-extra');
        assert.ok(moreBtn && extraBox, '应提供按需展开补充词的更多按钮与折叠区');
        assert.equal(extraBox.classList.contains('is-open'), false, '补充词默认收起');
        moreBtn.click();
        assert.equal(extraBox.classList.contains('is-open'), true, '点击更多应展开补充词且保持输入焦点');
        assert.equal(mockDoc.activeElement, noteInput, '展开补充词后应仍保持输入焦点');

        noteInput.blur();
        await new Promise((r) => setTimeout(r, 190));
        assert.equal(accessoryBar.classList.contains('is-visible'), false, '离开输入框失焦后应自动收起 Accessory Bar');
    } finally {
        globalThis.GM_getValue = prevGet;
        globalThis.GM_setValue = prevSet;
        globalThis.GM_deleteValue = prevDel;
        globalThis.document = prevDoc;
        globalThis.window = prevWin;
    }
}
console.log('✅ 6. MarkerBottomSheet 输入框激活 Accessory Bar 端到端交互通过');
