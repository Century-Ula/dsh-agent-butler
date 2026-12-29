import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { ARCHITECTURE, TREE_SCHEMA, normalizeTree, treeStats, walkTree } from '../lib/architecture.js';

/**
 * 树状架构契约的回归测试。
 *
 * 这张卡要的不是「画一棵好看的树」，而是「唯一真源不许撒谎」：
 * 节点声明的 file 必须真的在仓库里、26 个工具名必须一个不少、坏输入必须
 * 被 normalizeTree 拦下而不是抛异常。所以这里断言的是可机判的事实，
 * 不是审美。
 */

const packageRoot = path.resolve(import.meta.dirname, '..');

const TOOL_NAMES = [
  'butler_ack_feedback',
  'butler_add_task',
  'butler_cancel_task',
  'butler_capture_request',
  'butler_collect_results',
  'butler_dispatch_task',
  'butler_heartbeat',
  'butler_ignore_request',
  'butler_ingest_request',
  'butler_list_tasks',
  'butler_lock_resource',
  'butler_log_event',
  'butler_open_requests',
  'butler_read_artifact',
  'butler_reclaim_stale',
  'butler_review_task',
  'butler_role_panel',
  'butler_roster',
  'butler_rules',
  'butler_scan_sessions',
  'butler_self_check',
  'butler_settings',
  'butler_submit_artifact',
  'butler_unlock_resource',
  'butler_watchdog',
  'butler_worker_logs',
];

const flatten = () => {
  const nodes = [];
  walkTree(ARCHITECTURE.root, (node, depth) => nodes.push({ node, depth }));
  return nodes;
};

test('架构契约：schema 与 plugin 元信息', () => {
  assert.equal(TREE_SCHEMA, 'dsh.plugin-tree/1');
  assert.equal(ARCHITECTURE.schema, TREE_SCHEMA);
  assert.equal(ARCHITECTURE.plugin.id, 'dsh-agent-butler');
  assert.equal(ARCHITECTURE.plugin.name, 'dsh-Agent-Butler');
  assert.equal(ARCHITECTURE.plugin.summary, 'Router/Worker 两层协作 · 30 工具');
  assert.equal(ARCHITECTURE.plugin.file, 'lib/index.js');
  // 版本号不许和 package.json 漂移
  const pkg = JSON.parse(fs.readFileSync(path.join(packageRoot, 'package.json'), 'utf8'));
  assert.equal(ARCHITECTURE.plugin.version, pkg.version);
});

test('架构契约：normalizeTree(ARCHITECTURE) 通过且无 problems', () => {
  const result = normalizeTree(ARCHITECTURE);
  assert.equal(result.ok, true, `真实契约不该有 problems: ${JSON.stringify(result.problems)}`);
  assert.deepEqual(result.problems, []);
  assert.equal(result.tree.id, 'root');
});

test('架构契约：节点 id 全局唯一', () => {
  const ids = flatten().map(({ node }) => node.id);
  assert.equal(new Set(ids).size, ids.length, '存在重复 id');
  assert.ok(ids.length >= 40, `节点太少（${ids.length}），至少 root + 7 模块 + 32 细节`);
});

test('架构契约：深度 ≤3（root 记为第 1 层）', () => {
  for (const { node, depth } of flatten()) {
    assert.ok(depth <= 3, `${node.id} 位于第 ${depth} 层，超过上限 3`);
  }
});

test('架构契约：kind/status 在枚举内，title 非空且 ≤40 字', () => {
  for (const { node } of flatten()) {
    assert.ok(['plugin', 'module', 'feature'].includes(node.kind), `${node.id} 的 kind 非法：${node.kind}`);
    assert.ok(['ok', 'warn', 'idle'].includes(node.status), `${node.id} 的 status 非法：${node.status}`);
    assert.ok(typeof node.title === 'string' && node.title.trim() !== '', `${node.id} 缺少 title`);
    assert.ok(node.title.length <= 40, `${node.id} 的 title 超过 40 字：${node.title}`);
  }
});

test('架构契约：每个节点的 file 在仓库里真实存在', () => {
  for (const { node } of flatten()) {
    assert.ok(typeof node.file === 'string' && node.file.trim() !== '', `${node.id} 缺少 file`);
    const absolute = path.join(packageRoot, node.file);
    assert.ok(fs.existsSync(absolute), `${node.id} 的 file 不存在：${node.file}`);
  }
});

  test('架构契约：30 个 butler_* 工具名齐全', () => {
  const haystack = JSON.stringify(ARCHITECTURE);
  for (const name of TOOL_NAMES) {
    assert.ok(haystack.includes(name), `架构树里缺少工具 ${name}`);
  }
  const stats = treeStats(ARCHITECTURE.root);
    assert.equal(stats.tools, 30, `treeStats().tools 应为 30，实际 ${stats.tools}`);
  assert.equal(stats.modules, 7, `treeStats().modules 应为 7，实际 ${stats.modules}`);
    assert.equal(stats.features, 33, `treeStats().features 应为 33，实际 ${stats.features}`);
  // v2.3.2 新增 /api/poll（C4 轮询聚合）：26 → 27
  // v2.8.0 新增 /api/task-text（卡片「展开全文」按需取长文本）：28 → 29
  assert.equal(stats.routes, 30, `treeStats().routes 应为 30，实际 ${stats.routes}`);
});

test('架构契约：deps 全部指向存在的节点', () => {
  const ids = new Set(flatten().map(({ node }) => node.id));
  let edges = 0;
  for (const { node } of flatten()) {
    for (const dep of node.deps ?? []) {
      edges += 1;
      assert.ok(ids.has(dep.to), `${node.id} 的 deps 指向不存在的节点：${dep.to}`);
      assert.ok(typeof dep.label === 'string' && dep.label.trim() !== '', `${node.id} → ${dep.to} 缺少中文 label`);
    }
  }
  assert.ok(edges >= 20, `依赖边太少（${edges}），跨层关系没画出来`);
});

test('架构契约：normalizeTree 拒绝重复 id', () => {
  const spec = JSON.parse(JSON.stringify(ARCHITECTURE));
  spec.root.children[1].id = spec.root.children[0].id;
  const result = normalizeTree(spec);
  assert.equal(result.ok, false);
  assert.equal(result.tree, null);
  assert.ok(result.problems.some((item) => item.code === 'NODE_ID_DUPLICATE'), JSON.stringify(result.problems));
});

test('架构契约：normalizeTree 拒绝深度 4', () => {
  const spec = JSON.parse(JSON.stringify(ARCHITECTURE));
  spec.root.children[0].children[0].children = [
    { id: 'too:deep', title: '第四层', kind: 'feature', status: 'ok', items: [], children: [], deps: [] },
  ];
  const result = normalizeTree(spec);
  assert.equal(result.ok, false);
  assert.ok(result.problems.some((item) => item.code === 'DEPTH_EXCEEDED'), JSON.stringify(result.problems));
});

test('架构契约：normalizeTree 拒绝 deps 指向不存在的节点', () => {
  const spec = JSON.parse(JSON.stringify(ARCHITECTURE));
  spec.root.children[0].deps = [{ to: 'module:does-not-exist', label: '幽灵依赖' }];
  const result = normalizeTree(spec);
  assert.equal(result.ok, false);
  assert.ok(result.problems.some((item) => item.code === 'DEP_UNKNOWN'), JSON.stringify(result.problems));
});

test('架构契约：normalizeTree 对垃圾输入不抛异常', () => {
  for (const bad of [null, undefined, 42, 'tree', [], {}]) {
    const result = normalizeTree(bad);
    assert.equal(result.ok, false);
    assert.ok(Array.isArray(result.problems) && result.problems.length > 0);
    assert.equal(result.tree, null);
  }
});
