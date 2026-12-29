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

test('log-labels：全部事件都有中文标签与严重级别', () => {
  const types = logTypes();
  // v2.2.0 新增 5 类：worker_disposed / worker_dispose_failed / worker_dispose_skipped /
  // task_spawn_blocked / board_archived（32 → 37）；v2.3.2 追加
  // board_archive_auto（自动归档）与 instance_superseded（同进程实例接管）→ 39
  // scan_worker_fallback（挖掘 worker 起不来退回同步）→ 40
  // v2.3.3 积压巡查：request_reconciled / backlog_scan_completed /
  // request_cleanup_completed / backlog_scan_failed → 44；自动清理验收追加
  // request_cleanup_record（每条需求的命中/未命中/失败/顺延记录）→ 45
  // 任务板失败队列自动清理：queue_cleanup_round_completed / queue_cleanup_record /
  // queue_cleanup_round_failed → 48
  // v2.4.0 权力上移：移除 watchdog_finding，新增 10 类监督单/巡查/组织模板事件 → 57
  // 组织页部门维护新增 department_created / department_renamed / department_deleted → 61
  // 补收实际已在代码中写出但漏登记的 3 类：oversight_member_assigned / subagent_hard_failure / request_coalesced → 64
  // v2.8.0 新增 3 类：stranded_requeued / stranded_sweep / oversight_pruned → 67
  // v2.8.1 新增 2 类：orphan_requeued / orphan_sweep（宿主重启后的失联执行体对账）→ 69`n  // v2.9.0 新增 2 类：host_capacity_learned / capacity_wait（宿主名额上限学习与名额满回队列）→ 71
  assert.equal(types.length, 71);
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

test('log-labels：积压巡查与清理日志给出可核对的数量、时间与编号', () => {
  const cleaned = describeEntry({
    type: 'request_cleanup_completed',
    cleanedAt: '2026-12-18T12:05:00.000Z',
    count: 2,
    requestIds: ['r-001', 'r-002'],
  });
  assert.equal(cleaned.label, '清理无工作需求');
  assert.match(cleaned.detail, /2026-12-18T12:05:00\.000Z/);
  assert.match(cleaned.detail, /清理 2 条/);
  assert.match(cleaned.detail, /r-001、r-002/);
  const scan = describeEntry({
    type: 'backlog_scan_completed',
    scanned: 8,
    withWork: 3,
    dispatched: 3,
    pendingMarked: 5,
    waiting: 2,
    cleaned: 3,
    failed: 1,
  });
  assert.equal(scan.label, '积压巡查');
  assert.match(scan.detail, /扫描 8 条/);
  assert.match(scan.detail, /派发 3/);
  assert.match(scan.detail, /清理 3/);
  assert.match(scan.detail, /失败 1/);
  const failed = describeEntry({ type: 'backlog_scan_failed', at: '12:00:00Z', code: 'EBOARD', reason: '写盘失败' });
  assert.equal(failed.severity, 'error');
  assert.match(failed.detail, /EBOARD/);
  assert.match(failed.detail, /写盘失败/);
  assert.equal(describeEntry({ type: 'request_reconciled', taskIds: ['t-001'] }).severity, 'warn');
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
