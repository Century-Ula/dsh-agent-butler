import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

/**
 * r-708 第 3 条「完成即收起」回归（t-1645）：
 *  - 收起后留档条高度固定 46px（要求 40–56px），不再渲染已完成卡片正文；
 *  - 展开态高度明显大于 46px（正文 max-height:38vh，可滚动），再次收起回到 46px；
 *  - 主面板与独立看板的收起条都不占泳道行：主面板是 .ab-lanes 的兄弟且 flex:0 0 auto；
 *    独立看板是网格最后一行 auto 轨道，活动泳道拉伸占满其余空间；
 *  - 独立看板在任何视口宽度 / 卡片密度下，收起条在泳道区内可视面积占比 ≤10%；
 *  - 独立看板 el() 接受标量 children（此前字符串会抛 TypeError，整页有卡时渲染崩溃）。
 *
 * 纯源码 / 纯函数断言：不依赖浏览器，可随 `node --test` 在任意环境运行。
 * 真实布局几何由 t-1645 报告里的 headless Chrome 实测数据佐证（见 artifacts）。
 */

const ROOT = path.resolve(import.meta.dirname, '..');
const CLIENT = path.join(ROOT, 'lib', 'client.js');
const STANDALONE = path.join(ROOT, 'server', 'kanban-standalone.html');

const BAR_MIN = 40;
const BAR_MAX = 56;
const RATIO_LIMIT = 0.10;

function extractClientCss() {
  const source = fs.readFileSync(CLIENT, 'utf8');
  const start = source.indexOf('const CSS = `');
  const cssStart = start + 'const CSS = `'.length;
  const cssEnd = source.indexOf('`;', cssStart);
  assert.ok(start >= 0 && cssEnd > cssStart, 'lib/client.js 里必须能定位到 CSS 模板串');
  return { source, css: source.slice(cssStart, cssEnd) };
}

/** 取某个选择器在 CSS 文本里的声明块；同选择器出现多次时合并返回。 */
function declarations(css, selector) {
  const out = [];
  let from = 0;
  for (;;) {
    const at = css.indexOf(selector + '{', from);
    if (at < 0) break;
    // 只接受选择器在行首或右花括号/分号后的精确匹配（避免 .ab-done-lane 命中 .ab-done-lane.collapsed）。
    const before = css.slice(0, at);
    if (!/[}\n;]\s*$/.test(before) && before.trim() !== '') { from = at + 1; continue; }
    const end = css.indexOf('}', at);
    out.push(css.slice(at + selector.length + 1, end));
    from = end + 1;
  }
  return out.join(';');
}

function px(value) {
  const m = /^(-?\d+(?:\.\d+)?)px$/.exec(String(value).trim());
  assert.ok(m, `不是 px 值：${value}`);
  return Number(m[1]);
}

test('r-708 #3：主面板收起态固定 46px（border-box），展开态明显更高，正文收起时不渲染', () => {
  const { source, css } = extractClientCss();
  const lane = declarations(css, '.ab-done-lane');
  assert.match(lane, /box-sizing:border-box/, '主面板留档条必须是 border-box，46px 才不随宿主 reset 变化');
  assert.match(lane, /flex:0 0 auto/, '留档条不参与剩余空间分配，收起后不会把泳道挤出可视区');
  assert.match(lane, /overflow:hidden/);
  assert.match(lane, /border:1px solid/);

  const collapsed = declarations(css, '.ab-done-lane.collapsed');
  const collapsedH = px(/height:([^;]+)/.exec(collapsed)?.[1]);
  assert.equal(collapsedH, 46, '收起高度保持 46px');
  assert.ok(collapsedH >= BAR_MIN && collapsedH <= BAR_MAX, '收起高度必须落在 40–56px');

  const head = declarations(css, '.ab-done-head');
  const headH = px(/height:([^;]+)/.exec(head)?.[1]);
  assert.match(head, /box-sizing:border-box/);
  assert.equal(headH, 44, '头部 44px + 上下边框各 1px = 46px，与收起高度自洽');
  assert.equal(headH + 2 * 1, collapsedH);

  const body = declarations(css, '.ab-done-body');
  assert.match(body, /max-height:38vh/);
  assert.match(body, /overflow:auto/);
  const expandedAt900 = (38 / 100) * 900;
  assert.ok(expandedAt900 > collapsedH * 2, '展开态 38vh 在 900px 视口下应明显高于收起条');

  // 收起态不渲染正文节点：只有 !collapsed 时才挂 .ab-done-body / DoneTask。
  assert.match(
    source,
    /!collapsed\s*\?\s*h\(\s*'div',\s*\{ className: 'ab-done-body' \},[\s\S]*?doneCards\.map\(\(task\) =>\s*h\(DoneTask/,
    '正文只在展开态渲染',
  );
  // 留档条是 .ab-lanes 的兄弟，不在泳道网格内部；aria-expanded 跟随收起态。
  const doneLaneAt = source.indexOf("className: `ab-done-lane${collapsed ? ' collapsed' : ''}`");
  const lanesAt = source.indexOf("className: 'ab-lanes'");
  assert.ok(doneLaneAt > 0 && lanesAt > doneLaneAt, '主面板留档条必须渲染在 .ab-lanes 之前（兄弟，不是泳道子节点）');
  const doneLaneBlock = source.slice(doneLaneAt, lanesAt);
  assert.match(doneLaneBlock, /:\s*null,\s*\);\s*\}\)\(\)\s*:\s*null,/, '收起态正文三元分支返回 null');
  assert.equal((doneLaneBlock.match(/'ab-done-body'/g) || []).length, 1, '正文节点只有一处渲染入口（位于 !collapsed 分支）');
  assert.match(source, /'aria-expanded': !collapsed/);
  assert.match(source, /disabled: !autoCollapse/);
  assert.match(source, /const collapsed = autoCollapse && !doneOpen;/);
});

test('r-708 #3：独立看板收起条同为 46px，三档断点都把剩余网格行留给活动泳道', () => {
  const html = fs.readFileSync(STANDALONE, 'utf8');
  const collapsed = /\.done-archive\.collapsed\s*\{[^}]*height:\s*([^;]+);/.exec(html);
  assert.ok(collapsed, '独立看板必须有 .done-archive.collapsed 高度规则');
  assert.equal(px(collapsed[1]), 46);
  assert.match(html, /\* \{ box-sizing: border-box; \}/, '独立看板全局 border-box');
  assert.match(html, /\.done-archive \{ grid-column: 1 \/ -1;/, '收起条独占一整行（跨全部列）');
  assert.match(html, /\.done-archive-head \{ display: flex; align-items: center; gap: 8px; width: 100%; height: 44px;/, '头部 44px');
  assert.match(html, /\.done-archive-body \{[^}]*max-height: 38vh;/, '展开态正文可滚动且明显更高');

  const base = /\.lanes \{([^}]*)\}/.exec(html)?.[1] ?? '';
  assert.match(base, /grid-template-rows:\s*minmax\(min-content, 1fr\) auto;/, '3 列：1 行活动泳道 + auto 留档行');
  assert.match(base, /align-items:\s*stretch;/);
  assert.match(base, /min-height:\s*500px;/);
  assert.match(base, /gap:\s*12px;/);

  const two = /@media \(max-width: 1100px\) \{ \.lanes \{([^}]*)\} \}/.exec(html)?.[1] ?? '';
  assert.match(two, /grid-template-columns:\s*repeat\(2, minmax\(0, 1fr\)\);/);
  assert.match(two, /grid-template-rows:\s*minmax\(min-content, 1fr\) minmax\(min-content, 1fr\) auto;/, '2 列：2 行活动泳道 + auto 留档行');
  assert.match(two, /min-height:\s*660px;/);

  const one = /@media \(max-width: 640px\) \{ \.lanes \{([^}]*)\} \}/.exec(html)?.[1] ?? '';
  assert.match(one, /grid-template-columns:\s*1fr;/);
  assert.match(one, /grid-template-rows:\s*minmax\(min-content, 1fr\) minmax\(min-content, 1fr\) minmax\(min-content, 1fr\) auto;/, '1 列：3 行活动泳道 + auto 留档行');
  assert.match(one, /min-height:\s*520px;/);

  // 收起态：正文不渲染 + aria-expanded=false + 头部禁用态只跟开关有关。
  assert.match(html, /var doneCollapsed = autoCollapse && !state\.doneOpen;/);
  assert.match(html, /if \(!doneCollapsed\) \{\s*archive\.appendChild\(el\('div', \{ class: 'done-archive-body' \}/);
  assert.match(html, /'aria-expanded': doneCollapsed \? 'false' : 'true'/);
  assert.match(html, /disabled: autoCollapse \? null : 'disabled'/);
  // 留档条必须挂在网格 #lanes 的最后（独立行），活动泳道只渲染 VISIBLE_LANES。
  assert.match(html, /VISIBLE_LANES = LANES\.filter\(function \(lane\) \{ return lane\.key !== 'done'; \}\);/);
  const archiveAt = html.indexOf("lanes.appendChild(archive)") >= 0 ? html.indexOf("lanes.appendChild(archive)") : html.indexOf('lanesNode.appendChild(archive)');
  assert.ok(archiveAt > 0 || /appendChild\(archive\)/.test(html), '独立看板把留档条挂进泳道网格最后一行');
});

test('r-708 #3：独立看板收起条在全部宽度与密度下，泳道区可视面积占比恒 ≤10%（由 CSS 常量推算）', () => {
  const html = fs.readFileSync(STANDALONE, 'utf8');
  const BAR = px(/\.done-archive\.collapsed\s*\{[^}]*height:\s*([^;]+);/.exec(html)[1]);
  const base = /\.lanes \{([^}]*)\}/.exec(html)[1];
  const two = /@media \(max-width: 1100px\) \{ \.lanes \{([^}]*)\} \}/.exec(html)[1];
  const one = /@media \(max-width: 640px\) \{ \.lanes \{([^}]*)\} \}/.exec(html)[1];
  const GAP = px(/gap:\s*([^;]+);/.exec(base)[1]);
  const num = (s, re) => px(re.exec(s)[1]);
  const MIN3 = num(base, /min-height:\s*([^;]+);/), MIN2 = num(two, /min-height:\s*([^;]+);/), MIN1 = num(one, /min-height:\s*([^;]+);/);
  const rows = (s) => (s.match(/minmax\(min-content, 1fr\)/g) || []).length;
  assert.equal(rows(base), 1); assert.equal(rows(two), 2); assert.equal(rows(one), 3);

  // 水平方向：body 无外边距，.wrap 左右 padding 各 20px → 网格宽 = 视口宽 - 40（占满可用宽度）。
  const PAD_X = 40;
  let checked = 0;
  const worst = { ratio: 0 };
  for (let vw = 320; vw <= 2400; vw += 1) {
    const gridW = vw - PAD_X;
    let cols, minH, activeRows;
    if (vw > 1100) { cols = 3; minH = MIN3; activeRows = 1; }
    else if (vw > 640) { cols = 2; minH = MIN2; activeRows = 2; }
    else { cols = 1; minH = MIN1; activeRows = 3; }
    // 稀疏盘：活动行刚好被拉伸到剩余高度；卡片更多时网格只会更高、占比只会更小。
    // 行轨道共 activeRows + 1（最后一行为留档条），轨道间距 = activeRows 个 gap。
    const lanesTotalH = minH - BAR - GAP * activeRows;
    assert.ok(lanesTotalH > 0, '泳道区最小高度必须容得下留档条与行间距');
    const rowH = lanesTotalH / activeRows;
    const laneW = (gridW - GAP * (cols - 1)) / cols;
    // 未完成泳道始终只有 3 条（VISIBLE_LANES 去掉 done）：3 列时一排 3 条；2 列时第一排 2 条、第二排 1 条；
    // 1 列时三排各 1 条。每个活动行都被 1fr 拉到同样高 rowH。
    const ACTIVE_LANES = 3;
    const activeArea = ACTIVE_LANES * laneW * rowH;
    const doneArea = gridW * BAR; // 留档条跨全部列，宽度 = 网格宽
    const ratioActive = doneArea / (doneArea + activeArea);
    const ratioGrid = BAR / minH; // = doneArea / (gridW * minH)
    assert.ok(ratioActive <= RATIO_LIMIT, `vw=${vw} 活动泳道口径 ${(ratioActive * 100).toFixed(2)}% 超过 10%`);
    assert.ok(ratioGrid <= RATIO_LIMIT, `vw=${vw} 网格容器口径 ${(ratioGrid * 100).toFixed(2)}% 超过 10%`);
    if (ratioActive > worst.ratio) { worst.ratio = ratioActive; worst.vw = vw; worst.cols = cols; worst.ratioGrid = ratioGrid; }
    checked++;
  }
  assert.ok(checked > 2000);
  assert.ok(worst.ratio <= RATIO_LIMIT - 0.002, `最坏占比 ${(worst.ratio * 100).toFixed(2)}% @${worst.vw}px 应留有余量`);
  assert.ok(worst.ratioGrid <= RATIO_LIMIT - 0.004);
});

test('r-708 #3：独立看板 el() 接受字符串/数字/数组/空 children，有卡时不再抛 TypeError', () => {
  const html = fs.readFileSync(STANDALONE, 'utf8');
  const at = html.indexOf('function el(tag, attrs, children) {');
  assert.ok(at > 0, '必须存在 el()');
  const end = html.indexOf('\n  }', at);
  assert.ok(end > at);
  const src = html.slice(at, end + 4);

  class FakeNode {
    constructor(tag) { this.tagName = tag; this.children = []; this.attributes = {}; this.listeners = {}; this.className = ''; this.innerHTML = ''; }
    appendChild(child) { this.children.push(child); return child; }
    setAttribute(name, value) { this.attributes[name] = String(value); }
    addEventListener(type, fn) { this.listeners[type] = fn; }
  }
  const fakeDocument = {
    createElement: (tag) => new FakeNode(tag),
    createTextNode: (text) => ({ nodeType: 3, text: String(text) }),
  };
  const el = new Function('document', `${src}; return el;`)(fakeDocument);

  // 旧实现在这里会抛 (children || []).forEach is not a function。
  assert.doesNotThrow(() => el('span', { class: 'tag' }, 't-1645'));
  const tag = el('span', { class: 'tag' }, 't-1645');
  assert.equal(tag.className, 'tag');
  assert.deepEqual(tag.children, [{ nodeType: 3, text: 't-1645' }]);

  assert.deepEqual(el('span', null, 0).children, [{ nodeType: 3, text: '0' }], '数字 0 也必须渲染');
  assert.deepEqual(el('span', null, 41).children, [{ nodeType: 3, text: '41' }]);

  const nested = el('b', { class: 'x' }, '内层');
  const div = el('div', null, ['a', null, undefined, nested, 0, 'c']);
  assert.deepEqual(div.children, [{ nodeType: 3, text: 'a' }, nested, { nodeType: 3, text: '0' }, { nodeType: 3, text: 'c' }], '数组 children 保留，空值跳过');
  assert.equal(el('div', null, []).children.length, 0);
  assert.equal(el('div', null, null).children.length, 0);
  assert.equal(el('div', null, undefined).children.length, 0);

  // 真实调用点确实把标量直接作为 children 传入（修复前卡住整页的根源）。
  assert.match(html, /el\('span', \{ class: 'tag' \}, [^,)]+\)/, 'cardFor 等渲染函数以标量字符串调用 el');
  assert.match(html, /typeof child === 'string' \|\| typeof child === 'number' \? document\.createTextNode\(String\(child\)\) : child/);
});

test('r-721：已完成展开区条目不得在限高 flex 列中被压缩裁切', () => {
  const { source, css } = extractClientCss();
  const body = declarations(css, '.ab-done-body');
  assert.match(body, /display:flex/);
  assert.match(body, /flex-direction:column/);
  assert.match(body, /max-height:38vh/);
  assert.match(body, /overflow:auto/);

  const row = declarations(css, '.ab-done-row');
  const rowMin = px(/min-height:([^;]+)/.exec(row)?.[1]);
  const rowMax = px(/max-height:([^;]+)/.exec(row)?.[1]);
  assert.ok(rowMin >= 44 && rowMax <= 48, '条目正文行保持 44–48px 紧凑高度');

  const item = declarations(css, '.ab-done-item');
  assert.match(item, /flex:0 0 auto/, '条目不得参与收缩；否则 24 条会被 flex 压成空白细条');
  assert.match(item, /box-sizing:border-box/, '外框高度必须含 1px 上下边框');
  const itemMin = px(/min-height:([^;]+)/.exec(item)?.[1]);
  assert.ok(itemMin >= rowMin + 2, '外框最小高度必须容纳正文行与上下边框');
  assert.ok(itemMin >= 46 && itemMin <= 50, '单条外框高度应保持在 46–50px');
  assert.match(item, /overflow:hidden/);

  // 超出 38vh 的条目由 .ab-done-body 纵向滚动；不能通过裁掉条目文字来适配高度。
  assert.match(
    source,
    /className: 'ab-done-body' \},\s*doneCards\.length === 0[\s\S]*?doneCards\.map\(\(task\) =>\s*h\(DoneTask/,
    '展开区必须把所有已完成条目映射为独立 DoneTask',
  );
  assert.match(source, /className: 'ab-done-title' \}, `\$\{task\.id\} · \$\{task\.title\}`/,
    '每条完成条仍必须显示卡片 ID 与标题');
});
