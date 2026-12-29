import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { ButlerCore } from '../lib/core.js';
import { resolveConfig } from '../lib/config.js';
import {
  QUEUE_CLEANUP_BATCH_LIMIT,
  QUEUE_CLEANUP_FIRST_SCAN_MS,
  QUEUE_CLEANUP_HARD_FAILURE_CODES,
  QUEUE_CLEANUP_HIT_CONDITION,
  QUEUE_CLEANUP_INTERVAL_MS,
  QUEUE_CLEANUP_REASON,
  defaultExecuteTaskCleanup,
  isDeletableQueueTask,
  queueCleanupHitCondition,
} from '../lib/queue-cleanup.js';
import { tmpDir } from './_tmp.mjs';

const T0 = Date.parse('2026-12-19T08:00:00.000Z');

function makeCore() {
  const root = tmpDir('ab-queue-cleanup-');
  const core = new ButlerCore({ rootDir: root });
  core.setSettings({ autoIngest: false, autoDispatch: false });
  return { root, core };
}

function addCard(core, title = '失败待处理卡') {
  return core.addTask({ title, acceptanceCriteria: 'require: x', projectId: 'main' });
}

function patchTask(core, taskId, patch) {
  core.store.withBoard((board) => {
    for (const project of Object.values(board.projects)) {
      if (project.tasks?.[taskId]) {
        Object.assign(project.tasks[taskId], patch);
        return;
      }
    }
    throw new Error(`找不到任务 ${taskId}`);
  });
}

function rawTask(core, taskId) {
  const board = core.store.readBoard();
  for (const project of Object.values(board.projects)) {
    if (project.tasks?.[taskId]) return project.tasks[taskId];
  }
  return null;
}

function journal(root) {
  const file = path.join(root, '.dsh-butler', 'journal.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

function records(root, type = 'queue_cleanup_record') {
  return journal(root).filter((event) => event.type === type);
}

test('失败待处理卡：默认周期 15 分钟、上限 200，配置范围夹到 5–30 / 100–1000', () => {
  assert.equal(QUEUE_CLEANUP_INTERVAL_MS, 15 * 60_000);
  assert.equal(QUEUE_CLEANUP_FIRST_SCAN_MS, 15_000);
  assert.equal(QUEUE_CLEANUP_BATCH_LIMIT, 200);
  assert.equal(QUEUE_CLEANUP_REASON, 'auto_cleanup_dispatch_failed');
  assert.equal(QUEUE_CLEANUP_HIT_CONDITION, 'dispatch_failed_returned_to_queue');

  const defaults = resolveConfig(null, {});
  assert.equal(defaults.queueCleanupIntervalMinutes, 15);
  assert.equal(defaults.queueCleanupBatchLimit, 200);
  assert.equal(defaults.requestCleanupIntervalMinutes, 15);
  assert.equal(defaults.requestCleanupBatchLimit, 200);

  const low = resolveConfig(null, { queueCleanupIntervalMinutes: 1, queueCleanupBatchLimit: 1 });
  assert.equal(low.queueCleanupIntervalMinutes, 5);
  assert.equal(low.queueCleanupBatchLimit, 100);
  const high = resolveConfig(null, { queueCleanupIntervalMinutes: 99, queueCleanupBatchLimit: 9999 });
  assert.equal(high.queueCleanupIntervalMinutes, 30);
  assert.equal(high.queueCleanupBatchLimit, 1000);
  for (const bad of ['', null, false, 'abc', NaN]) {
    const cfg = resolveConfig(null, { queueCleanupIntervalMinutes: bad, queueCleanupBatchLimit: bad });
    assert.equal(cfg.queueCleanupIntervalMinutes, 15);
    assert.equal(cfg.queueCleanupBatchLimit, 200);
  }
});

test('失败待处理卡：命中只看 queue + 明确失败证据，不新增年龄/计数维度', () => {
  const base = { id: 't-x', status: 'queue', createdAt: '2026-12-19T00:00:00.000Z' };
  for (const code of QUEUE_CLEANUP_HARD_FAILURE_CODES) {
    const hit = queueCleanupHitCondition({ ...base, workerSpawnError: code }, '2026-12-19T08:00:00.000Z');
    assert.ok(hit);
    assert.ok(hit.rules.includes(`workerSpawnError:${code}`));
    assert.equal(hit.checkedAt, '2026-12-19T08:00:00.000Z');
  }
  assert.ok(isDeletableQueueTask({ ...base, workerAssignError: 'SPAWN_FAILED' }));
  assert.ok(isDeletableQueueTask({ ...base, spawnBlocked: true }));
  assert.ok(isDeletableQueueTask({ ...base, spawnBlocked: true, workerSpawnError: 'SPAWN_FAILED', retryNotBefore: '2026-12-19T08:05:00.000Z' }), 'spawn_blocked 仍要清掉');
  assert.equal(isDeletableQueueTask({ ...base, workerSpawnError: 'ASSIGN_FAILED', retryNotBefore: '2026-12-19T08:05:00.000Z' }), false, '自动重派途中的离线失败不得被当成永久失败清掉');
  assert.equal(isDeletableQueueTask({ ...base, workerSpawnError: 'SPAWN_FAILED', retryNotBefore: '2026-12-19T08:05:00.000Z' }), false);
  assert.ok(isDeletableQueueTask({ ...base, autoDispatchError: 'RESOURCE_LOCKED' }));
  assert.ok(isDeletableQueueTask({ ...base, autoDispatchError: 'EPERM' }));

  for (const normal of [
    base,
    { ...base, spawnFailCount: 99, retryNotBefore: '2026-12-01T00:00:00.000Z' },
    { ...base, spawnBlocked: false, workerSpawnError: 'WORKER_CAP' },
    { ...base, workerSpawnError: 'SPAWN_FAILED_NEW_CODE' },
    { ...base, autoDispatchError: '   ' },
    { ...base, status: 'work', workerSpawnError: 'ASSIGN_FAILED' },
    { ...base, status: 'review', spawnBlocked: true },
    { ...base, status: 'done', autoDispatchError: 'EPERM' },
    { ...base, status: 'cancelled', workerSpawnError: 'ASSIGN_FAILED' },
  ]) {
    assert.equal(isDeletableQueueTask(normal), false);
  }
});

test('失败待处理卡：仅取消 queue 中证据齐全的卡，其它状态与正常排队命中 0', () => {
  const { root, core } = makeCore();
  const hitIds = [];
  for (const code of QUEUE_CLEANUP_HARD_FAILURE_CODES) {
    const task = addCard(core, `spawn ${code}`);
    patchTask(core, task.id, { workerSpawnError: code, spawnFailCount: 1 });
    hitIds.push(task.id);
  }
  const blocked = addCard(core, 'spawn blocked');
  patchTask(core, blocked.id, { spawnBlocked: true, spawnFailCount: 2 });
  hitIds.push(blocked.id);
  const dispatchFailed = addCard(core, 'auto dispatch failed');
  patchTask(core, dispatchFailed.id, { autoDispatchError: 'RESOURCE_LOCKED' });
  hitIds.push(dispatchFailed.id);
  const assignFailed = addCard(core, 'assign failed');
  patchTask(core, assignFailed.id, { workerAssignError: 'ASSIGN_FAILED' });
  hitIds.push(assignFailed.id);

  const untouched = [];
  const otherStatuses = [];
  const normal = addCard(core, '正常待派发');
  untouched.push(normal.id);
  const capacity = addCard(core, '只有容量等待');
  patchTask(core, capacity.id, { workerSpawnError: 'WORKER_CAP' });
  untouched.push(capacity.id);
  const retry = addCard(core, '仅有旧退避和计数');
  patchTask(core, retry.id, {
    spawnFailCount: 5,
    retryNotBefore: '2026-12-01T00:00:00.000Z',
    spawnBlocked: false,
  });
  untouched.push(retry.id);
  for (const status of ['work', 'review', 'done', 'cancelled']) {
    const task = addCard(core, `非 queue：${status}`);
    patchTask(core, task.id, { status, workerSpawnError: 'ASSIGN_FAILED', spawnBlocked: true });
    otherStatuses.push(task.id);
  }

  const summary = core.sweepFailedQueueTasks({ now: () => T0 });
  assert.equal(summary.candidateTotal, hitIds.length + untouched.length, '其它状态绝不进入候选');
  assert.equal(summary.eligibleTotal, hitIds.length);
  assert.equal(summary.hits, hitIds.length);
  assert.equal(summary.cancelled, hitIds.length);
  assert.equal(summary.failed, 0);
  assert.equal(summary.missed, untouched.length);
  assert.equal(summary.deferred, 0);
  assert.deepEqual([...summary.cancelledTaskIds].sort(), [...hitIds].sort());
  for (const id of hitIds) {
    const task = rawTask(core, id);
    assert.equal(task.status, 'cancelled');
    const cancelHistory = task.history.filter((entry) => entry.to === 'cancelled');
    assert.equal(cancelHistory.length, 1);
    assert.equal(cancelHistory[0].by, 'auto-cleanup');
    assert.equal(cancelHistory[0].note, QUEUE_CLEANUP_REASON);
  }
  for (const id of untouched) {
    const task = rawTask(core, id);
    assert.equal(task.status, 'queue', `${id} 不应被清理`);
    assert.equal(task.history.some((entry) => entry.to === 'cancelled'), false);
  }
  const beforeOther = new Map(otherStatuses.map((id) => [id, rawTask(core, id).status]));
  for (const id of otherStatuses) {
    const task = rawTask(core, id);
    assert.equal(task.status, beforeOther.get(id), '非 queue 卡不得被改动');
    assert.equal(task.history.some((entry) => entry.to === 'cancelled'), false);
  }

  const audit = records(root);
  assert.equal(audit.length, hitIds.length + untouched.length);
  assert.equal(audit.some((entry) => otherStatuses.includes(entry.taskId)), false);
  for (const entry of audit) {
    for (const key of [
      'roundId', 'taskId', 'detectedAt', 'decision', 'hitCondition',
      'statusBefore', 'statusAfter', 'result',
    ]) {
      assert.ok(Object.prototype.hasOwnProperty.call(entry, key), `记录缺字段 ${key}`);
    }
    assert.equal(entry.detectedAt, new Date(T0).toISOString());
    if (hitIds.includes(entry.taskId)) {
      assert.equal(entry.decision, 'hit');
      assert.equal(entry.hitCondition.code, QUEUE_CLEANUP_HIT_CONDITION);
      assert.ok(entry.hitCondition.rules.length > 0);
      assert.equal(entry.statusBefore, 'queue');
      assert.equal(entry.statusAfter, 'cancelled');
      assert.deepEqual(
        { attempted: entry.result.attempted, status: entry.result.status, code: entry.result.code },
        { attempted: true, status: 'success', code: 'TASK_CANCELLED' },
      );
    } else {
      assert.equal(entry.decision, 'miss');
      assert.equal(entry.hitCondition, null);
      assert.equal(entry.result.attempted, false);
      assert.equal(entry.result.status, 'not_hit');
      assert.equal(entry.result.code, 'NOT_ELIGIBLE');
    }
  }
  const cancelledLogs = journal(root).filter((event) => event.type === 'task_cancelled');
  assert.equal(cancelledLogs.length, hitIds.length);
  assert.ok(cancelledLogs.every((event) => (
    event.by === 'auto-cleanup'
    && event.automatic === true
    && event.reason === QUEUE_CLEANUP_REASON
  )));
  const round = records(root, 'queue_cleanup_round_completed');
  assert.equal(round.length, 1);
  assert.equal(round[0].cancelled, hitIds.length);
  assert.equal(round[0].missed, untouched.length);
  assert.equal(round[0].finishedAt, new Date(T0).toISOString());
});

test('失败待处理卡：单轮最多删除 200 条，其余顺延，下一轮继续且不饿死命中', () => {
  const { root, core } = makeCore();
  const ids = [];
  for (let i = 0; i < 205; i += 1) {
    const task = addCard(core, `批量 ${i}`);
    patchTask(core, task.id, {
      createdAt: new Date(T0 + i * 1000).toISOString(),
      workerSpawnError: i % 2 === 0 ? 'ASSIGN_FAILED' : 'SPAWN_FAILED',
    });
    ids.push(task.id);
  }
  // 让正常排队卡更早创建：命中候选仍应先拿名额，避免被它挡住清理。
  const normal = addCard(core, '更早的正常排队');
  patchTask(core, normal.id, { createdAt: new Date(T0 - 10_000).toISOString() });
  const summary = core.sweepFailedQueueTasks({ now: () => T0 + 60_000_000 });
  assert.equal(summary.candidateTotal, 206);
  assert.equal(summary.eligibleTotal, 205);
  assert.equal(summary.batchLimit, 200);
  assert.equal(summary.scanned, 200);
  assert.equal(summary.cancelled, 200);
  assert.equal(summary.failed, 0);
  assert.equal(summary.deferred, 6);
  assert.equal(summary.hits, 200);
  assert.equal(core.listTasks({ status: 'queue' }).count, 6);
  assert.equal(rawTask(core, normal.id).status, 'queue');

  const all = records(root);
  const deferred = all.filter((entry) => entry.decision === 'deferred');
  assert.equal(deferred.length, 6);
  for (const entry of deferred) {
    assert.equal(entry.detectedAt, new Date(T0 + 60_000_000).toISOString());
    assert.equal(entry.hitCondition, null);
    assert.equal(entry.statusBefore, null);
    assert.equal(entry.statusAfter, null);
    assert.equal(entry.result.attempted, false);
    assert.equal(entry.result.status, 'deferred');
    assert.equal(entry.result.code, 'BATCH_LIMIT');
    assert.equal(rawTask(core, entry.taskId).status, 'queue');
  }
  const cancelled = all.filter((entry) => entry.decision === 'hit');
  assert.equal(cancelled.length, 200);
  assert.equal(new Set(cancelled.map((entry) => entry.taskId)).size, 200);
  const stillQueued = ids.filter((id) => rawTask(core, id).status === 'queue');
  assert.equal(stillQueued.length, 5);
  assert.deepEqual(
    [...new Set(deferred.map((entry) => entry.taskId))].sort(),
    [...stillQueued, normal.id].sort(),
  );

  const second = core.sweepFailedQueueTasks({ now: () => T0 + 60_000_000 + 60_000 });
  assert.equal(second.candidateTotal, 6);
  assert.equal(second.scanned, 6);
  assert.equal(second.cancelled, 5);
  assert.equal(second.missed, 1);
  assert.equal(second.failed, 0);
  assert.equal(second.deferred, 0);
  assert.equal(core.listTasks({ status: 'queue' }).count, 1);
  assert.equal(rawTask(core, normal.id).status, 'queue');
});

test('失败待处理卡：单条失败不中断整轮，留失败记录且下一轮重新判定成功', () => {
  const { root, core } = makeCore();
  const bad = addCard(core, '第一次删除失败');
  const good = addCard(core, '同轮仍应成功');
  patchTask(core, bad.id, { workerSpawnError: 'ASSIGN_FAILED' });
  patchTask(core, good.id, { workerSpawnError: 'SPAWN_FAILED' });
  let first = true;
  const firstRun = core.sweepFailedQueueTasks({
    now: () => T0,
    executeTaskCleanup(task, context) {
      if (task.id === bad.id && first) {
        first = false;
        const error = new Error('模拟板子写入失败 EIO');
        error.code = 'EIO';
        throw error;
      }
      return defaultExecuteTaskCleanup(core, task, context.hitCondition);
    },
  });
  assert.equal(firstRun.hits, 2);
  assert.equal(firstRun.cancelled, 1);
  assert.equal(firstRun.failed, 1);
  assert.deepEqual(firstRun.failedTaskIds, [bad.id]);
  assert.deepEqual(firstRun.cancelledTaskIds, [good.id]);
  assert.equal(rawTask(core, good.id).status, 'cancelled');
  assert.equal(rawTask(core, bad.id).status, 'queue', '失败卡必须留在待处理，等下一轮');
  assert.equal(rawTask(core, bad.id).history.some((entry) => entry.to === 'cancelled'), false);

  const failureRecord = records(root).find((entry) => entry.taskId === bad.id && entry.result.status === 'failure');
  assert.ok(failureRecord);
  assert.equal(failureRecord.decision, 'hit');
  assert.equal(failureRecord.detectedAt, new Date(T0).toISOString());
  assert.equal(failureRecord.hitCondition.rules.includes('workerSpawnError:ASSIGN_FAILED'), true);
  assert.equal(failureRecord.statusBefore, 'queue');
  assert.equal(failureRecord.statusAfter, 'queue');
  assert.deepEqual(
    { attempted: failureRecord.result.attempted, status: failureRecord.result.status, code: failureRecord.result.code },
    { attempted: true, status: 'failure', code: 'EIO' },
  );
  assert.match(failureRecord.result.reason, /模拟板子写入失败/);

  const secondRun = core.sweepFailedQueueTasks({ now: () => T0 + 15 * 60_000 });
  assert.equal(secondRun.candidateTotal, 1);
  assert.equal(secondRun.scanned, 1);
  assert.equal(secondRun.cancelled, 1);
  assert.equal(secondRun.failed, 0);
  assert.equal(secondRun.deferred, 0);
  assert.equal(rawTask(core, bad.id).status, 'cancelled');
  assert.equal(rawTask(core, bad.id).history.filter((entry) => entry.to === 'cancelled').length, 1);

  const retryRecord = records(root).find((entry) => (
    entry.taskId === bad.id
    && entry.detectedAt === new Date(T0 + 15 * 60_000).toISOString()
    && entry.result.status === 'success'
  ));
  assert.ok(retryRecord);
  const badCancelLogs = journal(root).filter((event) => (
    event.type === 'task_cancelled' && event.taskId === bad.id
  ));
  assert.equal(badCancelLogs.length, 1);
});

test('失败待处理卡：重复执行幂等，同卡只取消一次且只留一条成功记录', () => {
  const { root, core } = makeCore();
  const a = addCard(core, '幂等 A');
  const b = addCard(core, '幂等 B');
  patchTask(core, a.id, { workerSpawnError: 'ASSIGN_FAILED' });
  patchTask(core, b.id, { spawnBlocked: true });
  const beforeHistory = new Map([a, b].map((task) => [task.id, rawTask(core, task.id).history.length]));

  const first = core.sweepFailedQueueTasks({ now: () => T0 });
  assert.equal(first.cancelled, 2);
  const second = core.sweepFailedQueueTasks({ now: () => T0 });
  const third = core.sweepFailedQueueTasks({ now: () => T0 + 1 });
  for (const later of [second, third]) {
    assert.equal(later.candidateTotal, 0);
    assert.equal(later.scanned, 0);
    assert.equal(later.hits, 0);
    assert.equal(later.cancelled, 0);
    assert.equal(later.failed, 0);
    assert.equal(later.deferred, 0);
  }
  for (const task of [a, b]) {
    const current = rawTask(core, task.id);
    assert.equal(current.status, 'cancelled');
    assert.equal(current.history.filter((entry) => entry.to === 'cancelled').length, 1);
    assert.equal(current.history.length, beforeHistory.get(task.id) + 1);
    assert.equal(records(root).filter((entry) => entry.taskId === task.id && entry.result.status === 'success').length, 1);
    assert.equal(journal(root).filter((event) => event.type === 'task_cancelled' && event.taskId === task.id).length, 1);
  }
});

test('失败待处理卡：快照后被派走时锁内复核拒绝，只记未命中不改状态', () => {
  const { root, core } = makeCore();
  const moved = addCard(core, '快照后在 work 的卡');
  patchTask(core, moved.id, { workerSpawnError: 'SPAWN_FAILED' });
  let raceSeen = false;
  const summary = core.sweepFailedQueueTasks({
    now: () => T0,
    executeTaskCleanup(task, context) {
      raceSeen = true;
      // 模拟快照之后另一个入口把卡派到 work；随后真正删除的锁内复核必须拒绝。
      patchTask(core, task.id, { status: 'work' });
      return defaultExecuteTaskCleanup(core, task, context.hitCondition);
    },
  });
  assert.equal(raceSeen, true);
  assert.equal(summary.candidateTotal, 1);
  assert.equal(summary.hits, 0);
  assert.equal(summary.cancelled, 0);
  assert.equal(summary.missed, 1);
  assert.equal(summary.failed, 0);
  const current = rawTask(core, moved.id);
  assert.equal(current.status, 'work');
  assert.equal(current.history.some((entry) => entry.to === 'cancelled'), false);
  const audit = records(root).find((entry) => entry.taskId === moved.id);
  assert.equal(audit.decision, 'miss');
  assert.equal(audit.result.code, 'STALE_CANDIDATE');
  assert.equal(audit.statusAfter, 'work');
  assert.equal(journal(root).filter((event) => event.type === 'task_cancelled').length, 0);
});
