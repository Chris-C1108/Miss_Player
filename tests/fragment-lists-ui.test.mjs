import assert from 'node:assert/strict';
import fs from 'node:fs';
import { formatCompactTime } from '../src/utils/time.js';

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
assert.ok(sheetJs.includes('mp-sheet-row-actions'), 'MarkerBottomSheet 必须将 AI / 标签 / 删除放入独立右侧 .mp-sheet-row-actions 容器');
assert.ok(
    sheetJs.includes("mainRow.className = isInterval ? 'tm-sheet-item-main is-interval' : 'tm-sheet-item-main'"),
    'MarkerBottomSheet 必须为区间行主行标记 .is-interval 以防输入框被挤压'
);
assert.ok(
    sheetJs.includes('alwaysFocus: false') &&
    sheetJs.includes('tagToggleBtn.classList.toggle(\'has-tags\', matchedCount > 0)'),
    'MarkerBottomSheet 必须正确绑定 AI / 标签按钮焦点参数并更新标签激活状态'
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
const aiBlockMatch = sheetCss.match(/\.mp-sheet-ai-tag-btn\s*\{[^}]*\}/);
const tagBlockMatch = sheetCss.match(/\.mp-sheet-tag-toggle-btn\s*\{[^}]*\}/);
assert.ok(aiBlockMatch && !aiBlockMatch[0].includes('position: absolute'), '.mp-sheet-ai-tag-btn 不应再依赖易冲突的 position: absolute');
assert.ok(tagBlockMatch && !tagBlockMatch[0].includes('position: absolute'), '.mp-sheet-tag-toggle-btn 不应再依赖易冲突的 position: absolute');
const sheetItemBlockMatch = sheetCss.match(/\.tm-sheet-item\s*\{[^}]*\}/);
assert.ok(
    sheetItemBlockMatch && /flex\s*:\s*0\s+0\s+auto|flex-shrink\s*:\s*0/.test(sheetItemBlockMatch[0]),
    '.tm-sheet-item 必须声明 flex: 0 0 auto / flex-shrink: 0，防止展开标签抽屉时被父级 flex 列表压缩回 42px 并穿透重叠后续行'
);
const tagDrawerBlockMatch = sheetCss.match(/\.mp-sheet-tag-drawer,\s*\.tm-sheet-tag-drawer\s*\{[^}]*\}/);
assert.ok(
    tagDrawerBlockMatch && /flex\s*:\s*0\s+0\s+auto|flex-shrink\s*:\s*0/.test(tagDrawerBlockMatch[0]) && tagDrawerBlockMatch[0].includes('box-sizing: border-box'),
    '.tm-sheet-tag-drawer 必须声明 flex: 0 0 auto 与 box-sizing: border-box'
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
