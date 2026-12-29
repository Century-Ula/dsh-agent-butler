/**
 * v2.9.3：架构页「渲染侧接完」的规格回归。
 *
 * 这一版把 feature:panel-tree 从 status:'idle'（计划中）改成已实现，所以测试必须
 * 同时守住两件事：
 *   1. 规格里不能再有「计划中」的节点——否则面板又会指着一张已经做完的卡说待接；
 *   2. 真实的 ARCHITECTURE 树必须能被 layoutMindmap 完整摆出来，且服务端 stats 与
 *      画布计数同口径（33 功能项 / 7 模块 / 30 工具 / 30 路由）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { ARCHITECTURE, NODE_STATUSES, normalizeTree, treeStats, walkTree } from '../lib/architecture.js';

const CLIENT_PATH = path.resolve(import.meta.dirname, '..', 'lib', 'client.js');

/** 复用 client.test.mjs 的加载套路：只取导出面里的纯函数，不渲染面板。 */
function loadExports() {
  const source = fs.readFileSync(CLIENT_PATH, 'utf8');
  class Component {
    constructor(props) {
      this.props = props;
    }
    render() {
      return null;
    }
  }
  const react = {
    Component,
    createElement: () => null,
    useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
    useCallback: (fn) => fn,
    useMemo: (fn) => fn(),
    useRef: (value) => ({ current: value }),
    useEffect: () => {},
  };
  const requireReact = (name) => {
    if (name !== 'react') throw new Error(`unexpected require(${name})`);
    return react;
  };
  let definition = null;
  const fakeWindow = { __ModuleLoader__: { load: (def) => { definition = def; } } };
  const fakeDocument = { createElement: () => ({ dataset: {}, textContent: '', remove() {} }), head: { appendChild() {} } };
  new Function('window', 'document', 'require', source)(fakeWindow, fakeDocument, requireReact);
  assert.ok(definition, '面板 loader 没被调用');
  return definition.factory(requireReact);
}

test('v2.9.3 规格：架构树状图不再是「计划中」，整棵树没有 idle 节点', () => {
  const nodes = [];
  walkTree(ARCHITECTURE.root, (node) => nodes.push(node));
  assert.ok(nodes.length > 0);

  const card = nodes.find((node) => node.id === 'feature:panel-tree');
  assert.ok(card, '规格里必须还留着 feature:panel-tree 这张卡');
  assert.equal(card.title, '架构树状图');
  assert.equal(card.file, 'lib/client.js');
  assert.equal(card.status, 'ok', '渲染侧已接完，状态必须是已实现（ok）');
  assert.ok(!/待接/.test(card.note ?? ''), `note 不能再写待接：${card.note}`);
  assert.match(card.note, /v2\.9\.3/, 'note 要写清是哪一版接完的');
  assert.ok(card.items.includes('消费 /api/architecture'));

  const idle = nodes.filter((node) => node.status === 'idle').map((node) => node.id);
  assert.deepEqual(idle, [], `还有节点停在「计划中」：${idle.join(' / ')}`);
  for (const node of nodes) assert.ok(NODE_STATUSES.includes(node.status), `${node.id} 的 status 非法`);
});

test('v2.9.3 真实树：layoutMindmap 完整摆出 33 功能项，画布计数与服务端 stats 同口径', () => {
  const { layoutMindmap, ARCH_STATUS } = loadExports();
  const normalized = normalizeTree(ARCHITECTURE);
  assert.equal(normalized.ok, true, `架构契约不合法：${JSON.stringify(normalized.problems ?? [])}`);

  const tree = normalized.tree;
  const layout = layoutMindmap(tree, []);
  const spec = treeStats(tree);
  const walked = [];
  walkTree(tree, (node) => walked.push(node.id));

  assert.equal(layout.nodes.length, walked.length, '布局必须覆盖源树每一个节点');
  assert.deepEqual(
    layout.nodes.map((entry) => entry.id),
    walked,
    '布局顺序必须与源树先序一致，否则卡片会错位',
  );
  // 面板顶栏那句「节点 N · 模块 M · 功能项 F」就是这三个数。
  assert.deepEqual(layout.counts, { total: walked.length, modules: spec.modules, features: spec.features });
  assert.equal(spec.features, 33, '功能项数变了就同步更新这条断言');
  assert.equal(spec.modules, 7);
  assert.equal(spec.tools, 30);
  assert.equal(spec.routes, 30);

  // 每个节点都要有可读的状态胶囊与悬停说明（详情卡也靠 node 字段）。
  for (const entry of layout.nodes) {
    assert.ok(entry.visible, `${entry.id} 默认应可见`);
    assert.equal(entry.statusLabel, ARCH_STATUS[entry.status] ?? entry.status);
    assert.ok(entry.pill && entry.pill.w > 0 && entry.pill.h > 0, `${entry.id} 缺少状态胶囊`);
    assert.ok(entry.texts.some((text) => text.kind === 'title'), `${entry.id} 缺少标题文字`);
    assert.ok(entry.hint.includes(entry.node.title), `${entry.id} 的悬停说明要带标题`);
  }

  // 画布尺寸必须有限且不为 0，否则 svg 会画成一条线。
  assert.ok(Number.isFinite(layout.width) && layout.width > 0);
  assert.ok(Number.isFinite(layout.height) && layout.height > 120);
  const outside = layout.nodes.filter((entry) => entry.x < 0 || entry.y < 0 || entry.x + entry.w > layout.width);
  assert.deepEqual(outside.map((entry) => entry.id), [], '有卡片落到了画布外');
});

test('v2.9.3 源码形状：详情卡、双击折叠、stats 上屏、手动刷新', () => {
  const source = fs.readFileSync(CLIENT_PATH, 'utf8');
  assert.match(source, /\.ab-arch-detail\{/, '缺少详情卡样式');
  assert.match(source, /\.ab-arch-node\.selected \.ab-arch-node-rect/, '缺少选中高亮样式');
  assert.match(source, /onClick: \(\) => setArchPick\(entry\.id\)/, '单击必须只选中');
  assert.match(source, /onDoubleClick: entry\.hasChildren/, '折叠必须绑双击');
  assert.match(source, /const \[archPick, setArchPick\] = React\.useState/, '选中节点必须是新状态');
  assert.match(source, /setArchPick\(String\(payload\?\.tree\?\.id \?\? ''\)\)/, '刷新/加载后要回到根节点');
  assert.match(source, /archStats\.modules !== archCounts\.modules/, '缺少服务端/画布计数漂移提示');
  assert.match(source, /'刷新'/, '缺少手动刷新按钮');
  // 详情卡只读：不得出现写接口调用。
  const detailBlock = source.slice(
    source.indexOf('// v2.9.3 节点详情'),
    source.indexOf('数据来自 ${API}/architecture'),
  );
  assert.ok(detailBlock.length > 200, '找不到详情卡的渲染块');
  assert.ok(!/post\(/.test(detailBlock), '详情卡里不允许写请求');
});
