import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ARCHITECTURE, normalizeTree } from '../lib/architecture.js';
import { loadLayoutTools } from '../tools/export-mindmap.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'deliverables', 'dsh-agent-butler');
const { tree } = normalizeTree(ARCHITECTURE);
const client = loadLayoutTools();
const layout = client.layoutMindmap(tree, []);
const byId = new Map(layout.nodes.map((entry) => [entry.id, entry]));
const childrenOf = (node) => (Array.isArray(node.children) ? node.children : []);
const FLAT = [];
(function walk(node, parent, depth, order) {
  FLAT.push({ node, parent, depth, order });
  childrenOf(node).forEach((kid, index) => walk(kid, node, depth + 1, order ? `${order}.${index + 1}` : String(index + 1)));
})(tree, null, 0, '');

const beziers = (edge) => edge.d.match(/-?[\d.]+/g).map(Number);
const inside = (x, y, rect, inset = 0.5) => x > rect.x + inset && x < rect.x + rect.w - inset && y > rect.y + inset && y < rect.y + rect.h - inset;

test('脑图：41 个节点与源树逐项同构，中心/7 个一级分支/33 个功能项，不增删不改字', () => {
  assert.equal(tree.title, 'dsh-Agent-Butler');
  assert.deepEqual(tree.children.map((node) => node.title), ['宿主内核', '工具面', 'HTTP 与看板', 'Web 面板', '执行层', '需求管道', '文档与测试']);
  assert.deepEqual(layout.counts, { total: 41, modules: 7, features: 33 });
  assert.equal(layout.nodes.length, FLAT.length);
  assert.equal(layout.nodes.length, 41);
  assert.equal(layout.edges.length, 40);
  assert.deepEqual(layout.nodes.map((entry) => entry.id), FLAT.map((item) => item.node.id), '节点先序与源树完全一致');
  for (let i = 0; i < FLAT.length; i += 1) {
    const source = FLAT[i].node;
    const entry = layout.nodes[i];
    assert.equal(entry.node, source, '布局条目必须直接引用同一个源节点，不能复制改写');
    const title = entry.texts.filter((text) => text.kind === 'title').map((text) => text.text).join('');
    const file = entry.texts.filter((text) => text.kind === 'file').map((text) => text.text).join('');
    const status = entry.texts.filter((text) => text.kind === 'status').map((text) => text.text).join('');
    assert.equal(title, source.title, `${source.id} 标题逐字一致`);
    assert.equal(file, source.file ?? '', `${source.id} 文件路径逐字一致`);
    assert.equal(status, client.ARCH_STATUS[source.status], `${source.id} 状态文案一致`);
    assert.ok(!title.includes('…') && !file.includes('…') && !title.includes('...') && !file.includes('...'), '不得截断或省略号收尾');
  }
});

test('脑图：40 条父子边构成以中心为根的有向树，每个节点可回溯且入度为 1', () => {
  assert.equal(byId.get('root').role, 'root');
  const parentOf = new Map();
  const adjacency = new Map(layout.nodes.map((entry) => [entry.id, []]));
  for (const edge of layout.edges) {
    assert.equal(edge.kind, 'parent');
    assert.equal(edge.visible, true);
    const parent = byId.get(edge.from);
    const child = byId.get(edge.to);
    assert.ok(parent && child, `${edge.from} → ${edge.to} 两端都存在`);
    assert.equal(parentOf.has(edge.to), false, `${edge.to} 只能有一个上级`);
    parentOf.set(edge.to, edge.from);
    adjacency.get(edge.from).push(edge.to);
    assert.ok(child.x > parent.x ? edge.side === 'right' : edge.side === 'left', '节点在父节点哪一侧，分支就在哪一侧');
    assert.ok(edge.end[0] === child.x - 1 || edge.end[0] === child.x + child.w + 1, '箭头落在子卡朝父的一侧边缘');
    assert.ok(Math.abs(edge.end[1] - (child.y + child.h / 2)) < 1e-9, '箭头对准子卡垂直中心');
    const [sx, sy, , , , , tx, ty] = beziers(edge);
    assert.deepEqual([sx, sy, tx, ty], [...edge.start, ...edge.end]);
    assert.equal(edge.head, client.arrowHead(tx, ty, edge.side === 'right' ? 'right' : 'left'));
    assert.equal(child.side, edge.side);
  }
  assert.equal(parentOf.size, 40);
  assert.equal(parentOf.has('root'), false);
  const seen = new Set(['root']);
  const queue = ['root'];
  while (queue.length) {
    for (const id of adjacency.get(queue.shift())) {
      assert.ok(!seen.has(id), `无环：${id}`);
      seen.add(id);
      queue.push(id);
    }
  }
  assert.equal(seen.size, 41, '从中心沿箭头可达全部节点');
  for (const item of FLAT) {
    if (!item.parent) continue;
    assert.equal(parentOf.get(item.node.id), item.parent.id, `${item.node.id} 的父节点没有改变`);
  }
});

test('脑图：双侧 17/16 排布、层级居中、不重叠、连线不穿过节点', () => {
  const { width, height } = layout;
  assert.equal(width, 1528);
  assert.equal(height, 576);
  const root = byId.get('root');
  assert.equal(root.x + root.w / 2, width / 2);
  assert.equal(root.y + root.h / 2, height / 2);
  const rightModules = layout.nodes.filter((entry) => entry.role === 'module' && entry.side === 'right');
  const leftModules = layout.nodes.filter((entry) => entry.role === 'module' && entry.side === 'left');
  assert.deepEqual(rightModules.map((entry) => entry.node.title), ['宿主内核', '工具面', 'HTTP 与看板']);
  assert.deepEqual(leftModules.map((entry) => entry.node.title), ['Web 面板', '执行层', '需求管道', '文档与测试']);
  assert.equal(layout.nodes.filter((entry) => entry.role === 'feature' && entry.side === 'right').length, 17);
  assert.equal(layout.nodes.filter((entry) => entry.role === 'feature' && entry.side === 'left').length, 16);
  for (const side of ['left', 'right']) {
    const leaves = layout.nodes.filter((entry) => entry.role === 'feature' && entry.side === side);
    for (let i = 1; i < leaves.length; i += 1) assert.ok(leaves[i].y > leaves[i - 1].y, `${side} 叶子自上而下保持原顺序`);
  }
  for (const item of FLAT) {
    const kids = childrenOf(item.node);
    if (!kids.length || !item.parent) continue;
    const parent = byId.get(item.node.id);
    const centers = kids.map((kid) => {
      const child = byId.get(kid.id);
      return child.y + child.h / 2;
    });
    assert.equal(parent.y + parent.h / 2, (centers[0] + centers[centers.length - 1]) / 2, `${item.node.title} 居中于首末子节点`);
  }
  for (const entry of layout.nodes) {
    assert.ok(entry.x >= 0 && entry.y >= 0 && entry.x + entry.w <= width && entry.y + entry.h <= height, `${entry.id} 不越界`);
  }
  for (let i = 0; i < layout.nodes.length; i += 1) {
    for (let j = i + 1; j < layout.nodes.length; j += 1) {
      const a = layout.nodes[i];
      const b = layout.nodes[j];
      assert.ok(!(a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y), `${a.id} 与 ${b.id} 不得重叠`);
    }
  }
  // 每条三次贝塞尔采样 100 点，任何一点都不落在节点卡片内部（文字在卡片内，所以也不会被线穿过）。
  let samples = 0;
  for (const edge of layout.edges) {
    const [sx, sy, c1x, c1y, c2x, c2y, tx, ty] = beziers(edge);
    for (let k = 1; k < 100; k += 1) {
      const t = k / 100;
      const u = 1 - t;
      const x = u ** 3 * sx + 3 * u * u * t * c1x + 3 * u * t * t * c2x + t ** 3 * tx;
      const y = u ** 3 * sy + 3 * u * u * t * c1y + 3 * u * t * t * c2y + t ** 3 * ty;
      for (const entry of layout.nodes) {
        assert.ok(!inside(x, y, entry), `${edge.from} → ${edge.to} 在 t=${t} 穿过了 ${entry.id}`);
        samples += 1;
      }
    }
  }
  assert.ok(samples > 100000);
});

test('脑图：全量文字至少 12px，所有文字框都在自己的卡片/胶囊内', () => {
  const source = fs.readFileSync(path.join(ROOT, 'lib', 'client.js'), 'utf8');
  const css = source.slice(source.indexOf('/* 架构页，') >= 0 ? source.indexOf('/* 架构页，') : source.indexOf('/* 架构页'));
  const archCss = css.slice(0, css.indexOf('const Glyph'));
  const sizes = [...archCss.matchAll(/font-size:([\d.]+)px/g)].map((match) => Number(match[1]));
  assert.ok(sizes.length >= 8);
  assert.ok(Math.min(...sizes) >= 12, `架构页 CSS 最小字号 ${Math.min(...sizes)}px`);
  for (const entry of layout.nodes) {
    assert.ok(entry.texts.every((text) => text.fontSize >= 12));
    assert.equal(entry.texts.find((text) => text.kind === 'title').fontSize, entry.role === 'root' ? 16 : 14);
    for (const text of entry.texts) {
      const width = client.textWidth(text.text, text.fontSize, { mono: text.kind === 'file' });
      const left = text.anchor === 'middle' ? text.x - width / 2 : text.x;
      const right = left + width;
      if (text.kind === 'status') {
        assert.ok(left >= entry.pill.x && right <= entry.pill.x + entry.pill.w && text.y >= entry.pill.y && text.y <= entry.pill.y + entry.pill.h);
      } else {
        const rightLimit = entry.role === 'feature' && entry.h === 28 ? entry.pill.x - 4 : entry.x + entry.w - 8;
        const bottomLimit = text.kind === 'title' ? entry.y + entry.h - 2 : entry.y + entry.h - 1;
        assert.ok(left >= entry.x + 5 && right <= rightLimit + 0.01, `${entry.id} ${text.kind} 横向越界：${right} > ${rightLimit}`);
        assert.ok(text.y - text.fontSize >= entry.y - 1 && text.y <= bottomLimit, `${entry.id} ${text.kind} 纵向越界`);
      }
    }
  }
});

test('成品：HTML/SVG 与布局同源，节点 41、文字完整、字号达标、无外链', () => {
  const html = fs.readFileSync(path.join(OUT, 'mindmap.html'), 'utf8');
  const svg = fs.readFileSync(path.join(OUT, 'mindmap.svg'), 'utf8');
  const notes = fs.readFileSync(path.join(OUT, '改动说明.md'), 'utf8');
  assert.equal((svg.match(/<g class="node /g) ?? []).length, 41);
  assert.equal((svg.match(/data-node-id=/g) ?? []).length, 41);
  assert.equal((svg.match(/<path class="edge"/g) ?? []).length, 40);
  assert.equal((html.match(/<g class="node /g) ?? []).length, 41);
  assert.match(svg, /width="1528" height="576"/);
  assert.ok(!svg.includes('…') && !html.includes('…'), '成品中无省略号');
  assert.ok(!svg.includes('text-overflow') && !html.includes('text-overflow'));
  assert.ok(!/<script\b/i.test(html) && !/<script\b/i.test(svg), '成品不依赖脚本');
  assert.ok(!/<(?:link|img)\b/i.test(html), '成品没有外部资源标签');
  const fontSizes = [...svg.matchAll(/font-size="([\d.]+)px"/g)].map((match) => Number(match[1]));
  assert.equal(fontSizes.length, 123, '41 节点 ×（标题 + 路径 + 状态）');
  assert.ok(Math.min(...fontSizes) >= 12);
  for (const entry of layout.nodes) {
    for (const text of entry.texts) {
      assert.ok(svg.includes(`>${text.text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</text>`), `SVG 缺少原文：${text.text}`);
    }
  }
  assert.match(notes, /`dsh-Agent-Butler`/);
  for (const name of ['宿主内核', '工具面', 'HTTP 与看板', 'Web 面板', '执行层', '需求管道', '文档与测试']) assert.ok(notes.includes(name));
  assert.match(notes, /总节点：1 \+ 7 \+ 33 = \*\*41\*\*/);
  assert.ok(fs.statSync(path.join(OUT, 'mindmap.png')).size > 50000);
});
