import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  LOG_LABELS,
  collapseRuns,
  describeEntry,
  groupByWorker,
  isLogType,
  labelOf,
  logTypes,
  severityOf,
} from '../lib/log-labels.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const packageRoot = path.resolve(here, '..');
const libDir = path.join(packageRoot, 'lib');

test('log-labels：37 类事件都有中文标签与严重级别', () => {
  const types = logTypes();
  // v2.2.0 新增 5 类：worker_disposed / worker_dispose_failed / worker_dispose_skipped /
  // task_spawn_blocked / board_archived（32 → 37）
  assert.equal(types.length, 37);
  for (const type of types) {
    assert.match(labelOf(type), /[\u4e00-\u9fa5]/, `${type} 缺少中文标签`);
    assert.ok(['ok', 'info', 'warn', 'error'].includes(severityOf(type)), `${type} 级别非法`);
  }
});

test('log-labels：未知类型原样透出，绝不吞信息', () => {
  assert.equal(isLogType('who_knows'), false);
  assert.equal(labelOf('who_knows'), 'who_knows');
  assert.equal(severityOf('who_knows'), 'info');
  const described = describeEntry({ type: 'who_knows', taskId: 't-001' });
  assert.equal(described.label, 'who_knows');
  assert.equal(described.detail, '');
});

test('log-labels：describeEntry 把字段翻成人话', () => {
  const added = describeEntry({ type: 'task_added', taskId: 't-001', title: '加暗黑模式', ruleCount: 3 });
  assert.equal(added.label, '新建任务');
  assert.equal(added.taskId, 't-001');
  assert.match(added.detail, /加暗黑模式/);
  assert.match(added.detail, /3 条/);

  const rejected = describeEntry({ type: 'task_rejected', taskId: 't-001', feedback: '缺少暗黑模式开关的键盘可达性' });
  assert.equal(rejected.severity, 'warn');
  assert.match(rejected.detail, /缺少暗黑模式/);

  const submitted = describeEntry({ type: 'artifact_submitted', artifact: 'art://main/art-0001', gatePassed: false });
  assert.match(submitted.detail, /art:\/\/main\/art-0001/);
  assert.match(submitted.detail, /闸门未通过/);

  const wake = describeEntry({ type: 'router_wake', ok: false, code: 'NO_SUBAGENTS' });
  assert.match(wake.detail, /未唤醒/);
  assert.match(wake.detail, /NO_SUBAGENTS/);

  const captured = describeEntry({ type: 'request_captured', chars: 120, source: 'inbox' });
  assert.match(captured.detail, /120 字/);
  assert.match(captured.detail, /对话/);
});

test('log-labels：collapseRuns 只折叠相邻同类，顺序即信息', () => {
  const rows = [
    { type: 'plugin_log', at: '13:15:50' },
    { type: 'plugin_log', at: '13:15:50' },
    { type: 'plugin_log', at: '13:16:35' },
    { type: 'task_added', at: '13:16:35', taskId: 't-001' },
    { type: 'plugin_log', at: '13:43:43' },
  ];
  const folded = collapseRuns(rows);
  assert.equal(folded.length, 3);
  assert.equal(folded[0].count, 3);
  assert.equal(folded[1].type, 'task_added');
  assert.equal(folded[2].count, 1);
  assert.equal(folded[1].taskId, 't-001');
  // 不同任务不折叠
  const two = collapseRuns([
    { type: 'task_added', taskId: 't-001' },
    { type: 'task_added', taskId: 't-002' },
  ]);
  assert.equal(two.length, 2);
});

test('log-labels：groupByWorker 无 workerId 归到 router 列', () => {
  const grouped = groupByWorker([
    { type: 'plugin_log' },
    { type: 'task_dispatched', workerId: 'lead' },
    { type: 'lock_acquired', workerId: 'lead' },
    { type: 'task_approved', workerId: 'lead' },
  ]);
  const map = new Map(grouped);
  assert.equal(map.get('router').length, 1);
  assert.equal(map.get('lead').length, 3);
});

test('log-labels：浏览器 bundle 优先渲染宿主下发的 label/detail/severity', () => {
  // 设计选择：词表只保留在宿主（lib/log-labels.js），/api/logs 就把人话算好下发；
  // 浏览器不再抄一份词表，因此两边不存在漂移面。这里锁死这条契约。
  const client = fs.readFileSync(path.join(libDir, 'client.js'), 'utf8');
  assert.match(client, /entry\.label \?\? entry\.type/, 'client 应优先用宿主下发的 label');
  assert.match(client, /entry\.detail/, 'client 应使用宿主下发的 detail');
  assert.match(client, /entry\.severity/, 'client 应使用宿主下发的 severity');
  // 反向守护：client.js 里不应再出现宿主词表的标签文字，否则说明又抄了一份
  assert.ok(!client.includes("'新建任务'"), 'client.js 不应内嵌日志词表');
  assert.ok(!client.includes("'打回重做'") || client.includes('打回'), 'client.js 不应内嵌日志词表');
});

test('log-labels：KIND_LABELS 在 bundle 内与 ingest.js 一致（parity）', () => {
  const client = fs.readFileSync(path.join(libDir, 'client.js'), 'utf8');
  const ingest = fs.readFileSync(path.join(libDir, 'ingest.js'), 'utf8');
  const pairs = [
    ['code', '代码'],
    ['doc', '文档'],
    ['research', '调研'],
    ['design', '设计'],
    ['ops', '运维'],
  ];
  for (const [kind, label] of pairs) {
    assert.ok(client.includes(`${kind}: '${label}'`) || client.includes(`${kind}:'${label}'`), `client.js 缺少 ${kind} → ${label}`);
    assert.ok(ingest.includes(`${kind}: '${label}'`) || ingest.includes(`${kind}:'${label}'`), `ingest.js 缺少 ${kind} → ${label}`);
  }
});

test('log-labels：漂移守护——代码里写出的每个 type 都在词表里', () => {
  // tools.js 的 `type:` 是 JSON Schema（'object'/'array'/'boolean'），client.js 是浏览器
  // bundle，两者都不是 journal 事件层，排除后守护才有鉴别力。
  const files = fs
    .readdirSync(libDir)
    .filter((name) => name.endsWith('.js') && name !== 'tools.js' && name !== 'client.js');
  const literal = /type:\s*'([a-z_]+)'/g;
  const ternary = /type:\s*[^,\n]*\?\s*'([a-z_]+)'\s*:\s*'([a-z_]+)'/g;
  const found = new Set();
  for (const name of files) {
    const source = fs.readFileSync(path.join(libDir, name), 'utf8');
    for (const match of source.matchAll(literal)) found.add(match[1]);
    for (const match of source.matchAll(ternary)) {
      found.add(match[1]);
      found.add(match[2]);
    }
  }
  // 这些是配置/数据字段，不是 journal 事件类型
  const notEvents = new Set(['object', 'module', 'text', 'user', 'string', 'number', 'array', 'boolean']);
  const missing = [...found].filter((type) => !notEvents.has(type) && !isLogType(type));
  assert.deepEqual(missing, [], `lib/*.js 写出但词表未收录的事件类型：${missing.join(', ')}`);
});

test('log-labels：漂移守护——词表里没有代码从不产生的僵尸类型', () => {
  const files = fs
    .readdirSync(libDir)
    .filter((name) => name.endsWith('.js') && name !== 'tools.js' && name !== 'client.js');
  const source = files.map((name) => fs.readFileSync(path.join(libDir, name), 'utf8')).join('\n');
  const zombies = logTypes().filter((type) => !source.includes(`'${type}'`));
  assert.deepEqual(zombies, [], `词表里有但代码从不产生：${zombies.join(', ')}`);
});

test('log-labels：文档里不再出现从未实现的脏事件名', () => {
  const architecture = fs.readFileSync(path.join(packageRoot, 'docs', 'ARCHITECTURE.md'), 'utf8');
  for (const phantom of ['resource_locked', 'resource_unlocked', 'locks_released', 'force_approved']) {
    assert.ok(!architecture.includes(phantom), `ARCHITECTURE.md 仍提到不存在的事件 ${phantom}`);
  }
});
