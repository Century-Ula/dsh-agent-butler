import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { ButlerCore } from '../lib/core.js';
import {
  BACKLOG_BATCH_LIMIT,
  BACKLOG_FIRST_SCAN_MS,
  BACKLOG_SCAN_INTERVAL_MS,
  CLEANUP_GRACE_MS,
  CLEANUP_REASON,
  sessionHasWork,
  sweepBacklogQueue,
} from '../lib/backlog.js';
import { requestsFile } from '../lib/requests.js';
import { tmpDir } from './_tmp.mjs';

const T0 = Date.parse('2026-12-18T12:00:00.000Z');

function makeSweeper() {
  const root = tmpDir('ab-backlog-');
  const core = new ButlerCore({ rootDir: root });
  // 闸门关闭期间先铺积压，再打开自动拆解派发，由巡查入口消费。
  core.setSettings({ autoIngest: false, autoDispatch: true });
  return { root, core };
}

function seed(core, text, sessionId) {
  const { entry } = core.captureRequest({
    message: { role: 'user', content: text },
    sessionId,
    sessionTitle: sessionId,
  });
  assert.ok(entry?.id);
  return entry;
}

function fresh(core, id) {
  return core.requests({}).requests.find((row) => row.id === id);
}

test('积压巡查：周期为 15 分钟、单轮默认上限 200 条，清理宽限固定为 5 分钟', () => {
  assert.equal(BACKLOG_SCAN_INTERVAL_MS, 15 * 60_000);
  assert.equal(BACKLOG_BATCH_LIMIT, 200);
  assert.equal(BACKLOG_FIRST_SCAN_MS, 15_000);
  assert.equal(CLEANUP_GRACE_MS, 300_000);
  assert.equal(CLEANUP_GRACE_MS, 5 * 60_000);
});

test('积压巡查：只认同会话的未终态其他任务', () => {
  const request = { id: 'r-002', sessionId: 'sess-a' };
  const tasks = [
    { id: 't-001', sessionId: 'sess-a', status: 'work', sourceRequestId: 'r-001' },
    { id: 't-002', sessionId: 'sess-a', status: 'done', sourceRequestId: 'r-003' },
    { id: 't-003', sessionId: 'sess-a', status: 'cancelled', sourceRequestId: 'r-004' },
    { id: 't-004', sessionId: 'sess-b', status: 'work', sourceRequestId: 'r-005' },
    { id: 't-005', sessionId: 'sess-a', status: 'queue', sourceRequestId: 'r-002' },
  ];
  assert.equal(sessionHasWork(tasks, request), true);
  for (const terminal of ['done', 'cancelled']) {
    assert.equal(sessionHasWork([
      { id: 't-002', sessionId: 'sess-a', status: terminal, sourceRequestId: 'r-001' },
      { id: 't-004', sessionId: 'sess-b', status: 'work', sourceRequestId: 'r-005' },
      { id: 't-005', sessionId: 'sess-a', status: 'queue', sourceRequestId: 'r-002' },
    ], request), false);
  }
  assert.equal(sessionHasWork(tasks, { id: 'r-006', sessionId: '' }), false);
  assert.equal(sessionHasWork(tasks, { id: 'r-002', sessionId: 'sess-a' }), true);
  for (const status of ['queue', 'work', 'review']) {
    assert.equal(sessionHasWork([{ sourceRequestId: 'x', sessionId: 'sess-a', status }], request), true);
  }
});

test('积压巡查：一轮覆盖全部未执行信件，有工作自动派发且只派一次，无工作先累计', () => {
  const { core } = makeSweeper();
  const busy = core.addTask({
    title: '同会话正在执行的旧卡',
    acceptanceCriteria: 'require: x',
    sessionId: 'sess-busy',
  });
  assert.equal(busy.status, 'work');
  const rBusy = seed(core, '1. 给首页补一个活动横幅\n2. 再写一份活动操作说明文档', 'sess-busy');
  const rIdle1 = seed(core, '调研一下同类看板的导出交互', 'sess-idle-1');
  const rIdle2 = seed(core, '把设置页的开关文案改得更清楚', 'sess-idle-2');
  const rIdle3 = seed(core, '帮运营整理一份周报模板', 'sess-idle-3');
  core.setSettings({ autoIngest: true });
  const before = core.listTasks({}).count;

  const first = core.sweepBacklog({ now: () => T0 });
  assert.equal(first.enabled, true);
  assert.equal(first.scanned, 4, '主台账中所有 open 信件都必须进入本轮');
  assert.equal(first.withWork, 1);
  assert.ok(first.dispatched >= 1);
  assert.equal(first.dispatchFailed, 0);
  assert.equal(first.failed, 0);
  assert.equal(first.pendingMarked, 3);
  assert.equal(first.cleaned, 0);
  assert.equal(first.startedAt, new Date(T0).toISOString());
  assert.equal(first.finishedAt, new Date(T0).toISOString());

  assert.equal(fresh(core, rBusy.id).status, 'ingested');
  const busyTasks = core.listTasks({}).tasks.filter((task) => task.sourceRequestId === rBusy.id);
  assert.ok(busyTasks.length >= 1);
  assert.ok(busyTasks.every((task) => task.workerId && ['work', 'review'].includes(task.status)));
  assert.equal(core.listTasks({}).count, before + busyTasks.length);
  for (const id of [rIdle1.id, rIdle2.id, rIdle3.id]) {
    const row = fresh(core, id);
    assert.equal(row.status, 'open');
    assert.equal(row.cleanupPendingAt, new Date(T0).toISOString());
    assert.equal(row.cleanupDueAt, new Date(T0 + CLEANUP_GRACE_MS).toISOString());
  }

  // 宽限期内的下一轮：只重扫仍在 open 的 3 条；绝不能给已拆解需求再造一套卡。
  const second = core.sweepBacklog({ now: () => T0 + 60_000 });
  assert.equal(second.scanned, 3);
  assert.equal(second.waiting, 3);
  assert.equal(second.pendingMarked, 0, '待清理截止时间不能被后续扫描重置');
  assert.equal(second.dispatched, 0);
  assert.equal(second.cleaned, 0);
  assert.equal(core.listTasks({}).count, before + busyTasks.length);
  assert.equal(fresh(core, rBusy.id).status, 'ingested');
});

test('积压巡查：无工作满 5 分钟才清理，留下可核对的日志与审计字段', () => {
  const { core } = makeSweeper();
  const r1 = seed(core, '调研一下同类看板的导出交互', 'sess-idle-1');
  const r2 = seed(core, '帮运营整理一份周报模板', 'sess-idle-2');
  core.setSettings({ autoIngest: true });
  const at = (ms) => core.sweepBacklog({ now: () => ms });

  const first = at(T0);
  assert.equal(first.pendingMarked, 2);
  // 宽限期内即便出现工作也不该等到满 5 分钟：先验证继续等待，再验证到点清理。
  const early = at(T0 + CLEANUP_GRACE_MS - 1);
  assert.equal(early.waiting, 2);
  assert.equal(early.cleaned, 0);
  assert.equal(fresh(core, r1.id).status, 'open');

  const due = at(T0 + CLEANUP_GRACE_MS);
  assert.equal(due.cleaned, 2);
  assert.equal(due.failed, 0);
  assert.deepEqual([...due.cleanedRequestIds].sort(), [r1.id, r2.id].sort());
  for (const id of [r1.id, r2.id]) assert.equal(fresh(core, id), undefined, '到期后信件应被物理删除');
  const idle = at(T0 + CLEANUP_GRACE_MS + 60_000);
  assert.equal(idle.scanned, 0);
  assert.equal(idle.cleaned, 0);

  const journal = core.readJournal({ limit: 200 });
  const completed = journal.filter((entry) => entry.type === 'request_cleanup_completed');
  assert.equal(completed.length, 1);
  assert.equal(completed[0].count, 2);
  assert.equal(completed[0].cleanedAt, new Date(T0 + CLEANUP_GRACE_MS).toISOString());
  assert.deepEqual([...completed[0].requestIds].sort(), [r1.id, r2.id].sort());
  assert.equal(completed[0].scanned, 2);
  const scans = journal.filter((entry) => entry.type === 'backlog_scan_completed');
  assert.ok(scans.length >= 4);
  assert.ok(scans.every((entry) => entry.startedAt && entry.finishedAt && entry.type));
  const automaticDeletes = journal.filter((entry) => entry.type === 'request_deleted' && [r1.id, r2.id].includes(entry.requestId));
  assert.equal(automaticDeletes.length, 2);
  assert.ok(automaticDeletes.every((entry) => entry.reason === CLEANUP_REASON && entry.at));
});

test('积压巡查：宽限期内出现工作就转去派发并撤销待清理', () => {
  const { core } = makeSweeper();
  const entry = seed(core, '调研一下同类看板的导出交互', 'sess-wake');
  core.setSettings({ autoIngest: true });
  assert.equal(core.sweepBacklog({ now: () => T0 }).pendingMarked, 1);

  core.addTask({
    title: '这个会话后来开始做别的活',
    acceptanceCriteria: 'require: x',
    sessionId: 'sess-wake',
  });
  const woke = core.sweepBacklog({ now: () => T0 + 120_000 });
  assert.equal(woke.dispatched, 1);
  assert.equal(woke.cleaned, 0);
  const row = fresh(core, entry.id);
  assert.equal(row.status, 'ingested');
  assert.equal(row.cleanupPendingAt, null);
  assert.equal(row.cleanupDueAt, null);
  assert.equal(core.sweepBacklog({ now: () => T0 + 900_000 }).cleaned, 0);
});

test('积压巡查：关闭自动拆解派发时暂停拆卡与清理，重新开启后接着原截止时间', () => {
  const { core } = makeSweeper();
  const entry = seed(core, '调研一下同类看板的导出交互', 'sess-idle');
  core.setSettings({ autoIngest: true });
  core.sweepBacklog({ now: () => T0 });
  core.setSettings({ autoIngest: false });
  const paused = core.sweepBacklog({ now: () => T0 + CLEANUP_GRACE_MS + 1_000 });
  assert.equal(paused.enabled, false);
  assert.equal(paused.cleaned, 0);
  assert.equal(fresh(core, entry.id).status, 'open');
  const log = core.readJournal({ limit: 20 }).filter((item) => item.type === 'backlog_scan_completed' && item.disabled);
  assert.equal(log.length, 1);

  core.setSettings({ autoIngest: true });
  const resumed = core.sweepBacklog({ now: () => T0 + CLEANUP_GRACE_MS + 2_000 });
  assert.equal(resumed.cleaned, 1);
  assert.equal(fresh(core, entry.id), undefined, '重新启用后按原截止时间清理');
});

test('积压巡查：已建卡但需求未收尾的崩溃恢复只补状态，不重复建卡派发', () => {
  const { core } = makeSweeper();
  const entry = seed(core, '调研一下同类看板的导出交互', 'sess-crash');
  core.setSettings({ autoIngest: true });
  const orphan = core.addTask({
    title: '上次建好但收尾前中断的卡',
    acceptanceCriteria: 'require: x',
    sessionId: 'sess-crash',
    sourceRequestId: entry.id,
  });
  const before = core.listTasks({}).count;
  const summary = core.sweepBacklog({ now: () => T0 });
  assert.equal(summary.reconciled, 1);
  assert.equal(summary.dispatched, 0);
  assert.equal(summary.pendingMarked, 0);
  assert.equal(core.listTasks({}).count, before);
  assert.equal(fresh(core, entry.id).status, 'ingested');
  assert.deepEqual(fresh(core, entry.id).taskIds, [orphan.id]);
  assert.ok(core.readJournal({ limit: 20 }).some((item) => item.type === 'request_reconciled' && item.requestId === entry.id));
  assert.equal(core.sweepBacklog({ now: () => T0 + 600_000 }).cleaned, 0);
});

test('积压巡查：单条失败写入 request_auto_failed，不吞异常也不阻塞同轮其余信件', () => {
  const { core } = makeSweeper();
  core.addTask({
    title: '已有工作',
    acceptanceCriteria: 'require: x',
    sessionId: 'sess-a',
  });
  const bad = seed(core, '调研一下同类看板的导出交互', 'sess-a');
  const ok = seed(core, '把设置页的开关文案改得更清楚', 'sess-b');
  const good = seed(core, '帮运营整理一份周报模板', 'sess-c');
  core.setSettings({ autoIngest: true });
  const original = core.ingestRequest.bind(core);
  core.ingestRequest = (options) => {
    if (options.requestId === bad.id) {
      const error = new Error('模拟拆卡失败');
      error.code = 'SIMULATED_INGEST_FAILURE';
      throw error;
    }
    return original(options);
  };
  const summary = core.sweepBacklog({ now: () => T0 });
  assert.equal(summary.scanned, 3);
  assert.equal(summary.failed, 1);
  assert.equal(summary.pendingMarked, 2);
  assert.equal(fresh(core, bad.id).status, 'open');
  assert.equal(fresh(core, ok.id).cleanupDueAt, new Date(T0 + CLEANUP_GRACE_MS).toISOString());
  assert.equal(fresh(core, good.id).cleanupDueAt, new Date(T0 + CLEANUP_GRACE_MS).toISOString());
  const failure = core.readJournal({ limit: 50 }).find((item) => item.type === 'request_auto_failed' && item.requestId === bad.id);
  assert.ok(failure);
  assert.equal(failure.code, 'SIMULATED_INGEST_FAILURE');
  assert.equal(failure.reason, '模拟拆卡失败');
  assert.equal(failure.stage, 'ingest');
});

test('积压巡查：取锁失败也计入结果并留错误日志', () => {
  const { core } = makeSweeper();
  const entry = seed(core, '调研一下同类看板的导出交互', 'sess-lock');
  core.setSettings({ autoIngest: true });
  // 一个仍存活的「别的进程」持锁：pid 为当前进程但未走重入集合，因此会被判忙。
  const lockFile = `${requestsFile(core.store)}.lock`;
  fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, token: 'other-process', at: Date.now() }), 'utf8');
  try {
    const summary = core.sweepBacklog({ now: () => T0, lockTimeoutMs: 30 });
    assert.equal(summary.scanned, 1);
    assert.equal(summary.failed, 1);
    assert.equal(summary.pendingMarked, 0);
    assert.equal(fresh(core, entry.id).status, 'open');
    const failure = core.readJournal({ limit: 20 }).find((item) => item.type === 'request_auto_failed');
    assert.equal(failure.code, 'REQUEST_LOCK_TIMEOUT');
    assert.equal(failure.requestId, entry.id);
    assert.ok(failure.reason.includes('收件箱正被另一个操作占用'));
  } finally {
    fs.rmSync(lockFile, { force: true });
  }
});

test('积压巡查：直接调用 sweepBacklogQueue 未启用设置时仍输出禁用记录', () => {
  const { core } = makeSweeper();
  const events = [];
  const summary = sweepBacklogQueue({
    store: core.store,
    core,
    now: () => T0,
    logEvent: (event) => events.push(event),
  });
  assert.equal(summary.enabled, false);
  assert.equal(summary.scanned, 0);
  assert.equal(events[0].type, 'backlog_scan_completed');
  assert.equal(events[0].disabled, true);
});
