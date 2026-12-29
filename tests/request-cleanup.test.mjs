import test from 'node:test';
import assert from 'node:assert/strict';

import { ButlerCore } from '../lib/core.js';
import {
  BACKLOG_BATCH_LIMIT,
  CLEANUP_GRACE_MS,
  CLEANUP_HIT_CONDITION,
  CLEANUP_REASON,
  defaultExecuteCleanup,
} from '../lib/backlog.js';
import { DEFAULT_CONFIG, resolveConfig } from '../lib/config.js';
import { updateRequest } from '../lib/requests.js';
import { tmpDir } from './_tmp.mjs';

const T0 = Date.parse('2026-12-19T04:00:00.000Z');
let sessionSeq = 0;

function makeCore() {
  const root = tmpDir('ab-cleanup-');
  const core = new ButlerCore({ rootDir: root });
  // 先关掉自动拆解，铺完夹具再恢复，保证所有条目都从 open 开始。
  core.setSettings({ autoIngest: false, autoDispatch: true });
  return { root, core };
}

function seed(core, label) {
  sessionSeq += 1;
  const sessionId = `cleanup-sess-${sessionSeq}`;
  const { entry } = core.captureRequest({
    message: { role: 'user', content: `待处理清理验收需求 ${label}` },
    sessionId,
    sessionTitle: sessionId,
  });
  assert.ok(entry?.id);
  return entry;
}

function fresh(core, id) {
  return core.requests({}).requests.find((row) => row.id === id);
}

function markDue(core, id, pendingMs = T0) {
  return updateRequest(core.store, id, {
    cleanupPendingAt: new Date(pendingMs).toISOString(),
    cleanupDueAt: new Date(pendingMs + CLEANUP_GRACE_MS).toISOString(),
    cleanupReason: 'no_session_work',
  });
}

function cleanupRecords(core, requestId) {
  return core.readJournal({ limit: 5000 }).filter((entry) => (
    entry.type === 'request_cleanup_record' && (!requestId || entry.requestId === requestId)
  ));
}

function automaticIgnores(core) {
  return core.readJournal({ limit: 5000 }).filter((entry) => (
    entry.type === 'request_deleted' && entry.automatic === true
  ));
}

test('自动清理配置：默认周期 15 分钟、单轮批量 200，越界夹到边界，非法值回落默认', () => {
  assert.equal(DEFAULT_CONFIG.requestCleanupIntervalMinutes, 15);
  assert.equal(DEFAULT_CONFIG.requestCleanupBatchLimit, 200);
  assert.equal(BACKLOG_BATCH_LIMIT, 200);

  const defaults = resolveConfig(undefined, {});
  assert.equal(defaults.requestCleanupIntervalMinutes, 15);
  assert.equal(defaults.requestCleanupBatchLimit, 200);

  const boundary = resolveConfig(undefined, {
    requestCleanupIntervalMinutes: 1,
    requestCleanupBatchLimit: 9999,
  });
  assert.equal(boundary.requestCleanupIntervalMinutes, 5);
  assert.equal(boundary.requestCleanupBatchLimit, 1000);

  const upper = resolveConfig(undefined, {
    requestCleanupIntervalMinutes: 31,
    requestCleanupBatchLimit: 1,
  });
  assert.equal(upper.requestCleanupIntervalMinutes, 30);
  assert.equal(upper.requestCleanupBatchLimit, 100);

  const strings = resolveConfig(undefined, {
    requestCleanupIntervalMinutes: '20',
    requestCleanupBatchLimit: '300.9',
  });
  assert.equal(strings.requestCleanupIntervalMinutes, 20);
  assert.equal(strings.requestCleanupBatchLimit, 300);

  const invalid = resolveConfig(undefined, {
    requestCleanupIntervalMinutes: 'not-a-number',
    requestCleanupBatchLimit: null,
  });
  assert.equal(invalid.requestCleanupIntervalMinutes, 15);
  assert.equal(invalid.requestCleanupBatchLimit, 200);
});

test('自动清理：只命中 open 且到期的呆件，非 open 即使带旧清理字段也零命中零记录', () => {
  const { core } = makeCore();
  const hit = seed(core, '命中并成功删除');
  const ignored = seed(core, '已是 ignored');
  const ingested = seed(core, '已是 ingested');
  const oldPending = T0 - 24 * 60 * 60_000;
  updateRequest(core.store, ignored.id, {
    status: 'ignored',
    reason: '手工保留原状态',
    cleanupPendingAt: new Date(oldPending).toISOString(),
    cleanupDueAt: new Date(oldPending + CLEANUP_GRACE_MS).toISOString(),
  });
  updateRequest(core.store, ingested.id, {
    status: 'ingested',
    cleanupPendingAt: new Date(oldPending).toISOString(),
    cleanupDueAt: new Date(oldPending + CLEANUP_GRACE_MS).toISOString(),
  });
  markDue(core, hit.id);
  core.setSettings({ autoIngest: true });
  const boardBefore = core.store.readBoard();

  const at = T0 + CLEANUP_GRACE_MS;
  const summary = core.sweepBacklog({ now: () => at });
  assert.equal(summary.candidateTotal, 1);
  assert.equal(summary.scanned, 1);
  assert.equal(summary.hits, 1);
  assert.equal(summary.cleaned, 1);
  assert.equal(summary.failed, 0);
  assert.deepEqual(summary.cleanedRequestIds, [hit.id]);
  assert.equal(fresh(core, hit.id), undefined, '成功清理后需求已从主台账物理删除');
  assert.equal(fresh(core, ignored.id).status, 'ignored');
  assert.equal(fresh(core, ignored.id).reason, '手工保留原状态');
  assert.equal(fresh(core, ingested.id).status, 'ingested');

  const records = cleanupRecords(core);
  assert.equal(records.length, 1, '非 open 条目不进入检测记录');
  assert.equal(records[0].requestId, hit.id);
  assert.equal(records[0].decision, 'hit');
  assert.equal(records[0].hitCondition.code, CLEANUP_HIT_CONDITION);
  assert.deepEqual(
    core.store.readBoard(),
    boardBefore,
    '清理只动收件箱需求，不改任务板',
  );
});

test('自动清理：未命中只记录原因不删除；成功记录含标识、检测时间、命中条件、执行结果', () => {
  const { core } = makeCore();
  const due = seed(core, '到期成功记录字段');
  const early = seed(core, '宽限未到');
  const freshOne = seed(core, '首次标记宽限');
  markDue(core, due.id);
  markDue(core, early.id);
  updateRequest(core.store, early.id, {
    cleanupPendingAt: new Date(T0).toISOString(),
    cleanupDueAt: new Date(T0 + CLEANUP_GRACE_MS).toISOString(),
  });
  const busy = seed(core, '同会话已有工作');
  core.addTask({
    title: '同会话正在执行的旧卡',
    acceptanceCriteria: 'require: x',
    sessionId: busy.sessionId,
  });
  core.setSettings({ autoIngest: true });

  // 第一轮：两条已有截止时间但都还差 1ms，一条首次标记宽限，一条同会话已有工作；
  // 四条都在 open 台账中，但没有任何一条进入删除。
  const earlyAt = T0 + CLEANUP_GRACE_MS - 1;
  const first = core.sweepBacklog({ now: () => earlyAt });
  assert.equal(first.candidateTotal, 4);
  assert.equal(first.scanned, 4);
  assert.equal(first.hits, 0);
  assert.equal(first.cleaned, 0);
  assert.equal(first.waiting, 2);
  assert.equal(first.pendingMarked, 1);
  assert.equal(first.withWork, 1);
  assert.equal(first.dispatched, 1);
  assert.equal(first.dispatchFailed, 0);
  assert.equal(fresh(core, due.id).status, 'open');
  assert.equal(fresh(core, early.id).status, 'open');
  assert.equal(fresh(core, freshOne.id).status, 'open');
  assert.equal(fresh(core, busy.id).status, 'ingested');
  assert.equal(fresh(core, freshOne.id).cleanupDueAt, new Date(earlyAt + CLEANUP_GRACE_MS).toISOString());
  assert.equal(automaticIgnores(core).length, 0);
  for (const [id, code] of [
    [due.id, 'GRACE_NOT_DUE'],
    [early.id, 'GRACE_NOT_DUE'],
    [freshOne.id, 'GRACE_STARTED'],
  ]) {
    const miss = cleanupRecords(core, id);
    assert.equal(miss.length, 1);
    assert.equal(miss[0].decision, 'miss');
    assert.equal(miss[0].hitCondition, null);
    assert.equal(miss[0].result.attempted, false);
    assert.equal(miss[0].result.status, 'not_hit');
    assert.equal(miss[0].result.code, code);
    assert.equal(miss[0].detectedAt, new Date(earlyAt).toISOString());
    assert.equal(fresh(core, id).status, 'open');
  }

  // 第二轮：due/early 到期成功；freshOne 尚未到 due；已派发的 busy 不再是 open。
  const secondAt = T0 + CLEANUP_GRACE_MS;
  const second = core.sweepBacklog({ now: () => secondAt });
  assert.equal(second.hits, 2, '到期且无会话工作的 due/early 命中');
  assert.equal(second.cleaned, 2);
  assert.equal(second.waiting, 1);
  assert.equal(second.candidateTotal, 3);
  assert.equal(second.withWork, 0);
  assert.equal(fresh(core, busy.id).status, 'ingested');
  assert.equal(fresh(core, due.id), undefined);
  assert.equal(fresh(core, early.id), undefined);
  assert.equal(fresh(core, freshOne.id).status, 'open');
  assert.equal(automaticIgnores(core).length, 2);

  const dueRecord = cleanupRecords(core, due.id);
  assert.equal(dueRecord.length, 2, 'due 先未命中，再命中成功');
  assert.equal(dueRecord[0].decision, 'miss');
  const record = dueRecord[1];
  assert.equal(record.type, 'request_cleanup_record');
  assert.equal(typeof record.roundId, 'string');
  assert.equal(record.roundId, second.roundId);
  assert.equal(record.requestId, due.id);
  assert.equal(record.detectedAt, new Date(secondAt).toISOString());
  assert.equal(record.decision, 'hit');
  assert.equal(record.statusBefore, 'open');
  assert.equal(record.statusAfter, null);
  assert.deepEqual(record.hitCondition, {
    code: CLEANUP_HIT_CONDITION,
    cleanupPendingAt: new Date(T0).toISOString(),
    cleanupDueAt: new Date(T0 + CLEANUP_GRACE_MS).toISOString(),
    checkedAt: new Date(secondAt).toISOString(),
  });
  assert.deepEqual(record.result, {
    attempted: true,
    status: 'success',
    code: 'CLEANUP_DELETED',
    reason: '已从主台账删除并同步移出待处理列表，回读确认无残留',
  });
  const freshMiss = cleanupRecords(core, freshOne.id).at(-1);
  assert.equal(freshMiss.decision, 'miss');
  assert.equal(freshMiss.result.code, 'GRACE_NOT_DUE');
  assert.ok(freshMiss.detectedAt);
  const busyRecord = cleanupRecords(core, busy.id);
  assert.equal(busyRecord.length, 1);
  assert.equal(busyRecord[0].decision, 'miss');
  assert.equal(busyRecord[0].result.status, 'not_hit');
  assert.equal(busyRecord[0].result.code, 'HAS_SESSION_WORK');
});

test('自动清理：同一输入重复执行不会再次命中或重复删除，日志也只有一条成功记录', () => {
  const { core } = makeCore();
  const entry = seed(core, '重复检测幂等');
  markDue(core, entry.id);
  core.setSettings({ autoIngest: true });
  const at = T0 + CLEANUP_GRACE_MS;

  const first = core.sweepBacklog({ now: () => at });
  assert.equal(first.cleaned, 1);
  const firstIgnores = automaticIgnores(core).length;
  const firstSuccesses = cleanupRecords(core, entry.id).filter((item) => item.result.status === 'success').length;
  assert.equal(firstIgnores, 1);
  assert.equal(firstSuccesses, 1);
  assert.equal(fresh(core, entry.id), undefined);

  let called = 0;
  const second = core.sweepBacklog({
    now: () => at,
    executeCleanup: () => {
      called += 1;
      throw new Error('不应再次执行清理');
    },
  });
  assert.equal(second.candidateTotal, 0);
  assert.equal(second.scanned, 0);
  assert.equal(second.hits, 0);
  assert.equal(second.cleaned, 0);
  assert.equal(called, 0);
  assert.equal(automaticIgnores(core).length, firstIgnores);
  assert.equal(
    cleanupRecords(core, entry.id).filter((item) => item.result.status === 'success').length,
    firstSuccesses,
  );
  assert.equal(cleanupRecords(core, entry.id).length, 1, '非 open 后连成功记录也不再追加');
  assert.equal(fresh(core, entry.id), undefined);
});

test('自动清理：单条删除失败记失败原因、不中断同轮，条目保持 open 并在下一轮重判成功', () => {
  const { core } = makeCore();
  const bad = seed(core, '模拟清理失败');
  const good = seed(core, '同轮继续成功');
  markDue(core, bad.id);
  markDue(core, good.id);
  core.setSettings({ autoIngest: true });
  let failOnce = true;
  const executeCleanup = (store, id, patch) => {
    if (id === bad.id && failOnce) {
      failOnce = false;
      const error = new Error('模拟单条删除写入失败');
      error.code = 'SIMULATED_CLEANUP_FAILURE';
      throw error;
    }
    return defaultExecuteCleanup(store, id);
  };
  const at = T0 + CLEANUP_GRACE_MS;
  const boardBefore = core.store.readBoard();

  const failedRound = core.sweepBacklog({ now: () => at, executeCleanup });
  assert.equal(failedRound.candidateTotal, 2);
  assert.equal(failedRound.scanned, 2);
  assert.equal(failedRound.hits, 2, '失败条目已经命中，必须计入命中数');
  assert.equal(failedRound.cleaned, 1);
  assert.equal(failedRound.failed, 1);
  assert.deepEqual(failedRound.failedRequestIds, [bad.id]);
  assert.equal(fresh(core, bad.id).status, 'open');
  assert.equal(fresh(core, bad.id).cleanupDueAt, new Date(T0 + CLEANUP_GRACE_MS).toISOString());
  assert.equal(fresh(core, good.id), undefined);
  assert.deepEqual(core.store.readBoard(), boardBefore);

  const badRecords = cleanupRecords(core, bad.id);
  assert.equal(badRecords.length, 1);
  assert.equal(badRecords[0].decision, 'hit');
  assert.equal(badRecords[0].hitCondition.code, CLEANUP_HIT_CONDITION);
  assert.equal(badRecords[0].detectedAt, new Date(at).toISOString());
  assert.equal(badRecords[0].statusAfter, 'open');
  assert.deepEqual(badRecords[0].result, {
    attempted: true,
    status: 'failure',
    code: 'SIMULATED_CLEANUP_FAILURE',
    reason: '模拟单条删除写入失败',
  });
  const legacyFailure = core.readJournal({ limit: 100 }).find((entry) => (
    entry.type === 'request_auto_failed' && entry.requestId === bad.id
  ));
  assert.ok(legacyFailure);
  assert.equal(legacyFailure.stage, 'cleanup');
  assert.equal(legacyFailure.code, 'SIMULATED_CLEANUP_FAILURE');
  assert.equal(automaticIgnores(core).length, 1);

  // 下一轮只重判仍为 open 的失败条目；上一轮成功条目不会再次清理。
  const retryAt = at + 60_000;
  const retryRound = core.sweepBacklog({ now: () => retryAt });
  assert.equal(retryRound.candidateTotal, 1);
  assert.equal(retryRound.scanned, 1);
  assert.equal(retryRound.hits, 1);
  assert.equal(retryRound.cleaned, 1);
  assert.equal(retryRound.failed, 0);
  assert.deepEqual(retryRound.cleanedRequestIds, [bad.id]);
  assert.equal(fresh(core, bad.id), undefined);
  assert.equal(automaticIgnores(core).length, 2);
  const history = cleanupRecords(core, bad.id);
  assert.deepEqual(history.map((item) => item.result.status), ['failure', 'success']);
  assert.equal(history[1].detectedAt, new Date(retryAt).toISOString());
  assert.equal(cleanupRecords(core, good.id).length, 1);
  assert.equal(cleanupRecords(core, good.id)[0].result.status, 'success');
});

test('自动清理：批量达到生产下限 100 条时只处理前 100 条，余下不判定不改动并顺延下一轮', () => {
  const { core } = makeCore();
  const entries = [];
  for (let index = 0; index < 101; index += 1) {
    const entry = seed(core, `批量顺延-${index}`);
    markDue(core, entry.id);
    entries.push(entry);
  }
  core.setSettings({ autoIngest: true });
  const at = T0 + CLEANUP_GRACE_MS;
  const tail = entries[100];
  const tailBefore = fresh(core, tail.id);

  const first = core.sweepBacklog({ now: () => at, batchLimit: 100 });
  assert.equal(first.batchLimit, 100);
  assert.equal(first.candidateTotal, 101);
  assert.equal(first.scanned, 100);
  assert.equal(first.deferred, 1);
  assert.deepEqual(first.deferredRequestIds, [tail.id]);
  assert.equal(first.hits, 100);
  assert.equal(first.cleaned, 100);
  assert.equal(first.failed, 0);
  assert.equal(fresh(core, tail.id).status, 'open');
  assert.deepEqual(fresh(core, tail.id), tailBefore, '顺延条目一个字段都不能改');
  const tailRecords = cleanupRecords(core, tail.id);
  assert.equal(tailRecords.length, 1);
  assert.equal(tailRecords[0].decision, 'deferred');
  assert.equal(tailRecords[0].hitCondition, null);
  assert.equal(tailRecords[0].detectedAt, new Date(at).toISOString());
  assert.equal(tailRecords[0].result.attempted, false);
  assert.equal(tailRecords[0].result.status, 'deferred');
  assert.equal(tailRecords[0].result.code, 'BATCH_LIMIT');
  assert.ok(tailRecords[0].result.reason.includes('100'));
  assert.equal(cleanupRecords(core).filter((item) => item.decision === 'deferred').length, 1);
  assert.equal(cleanupRecords(core).filter((item) => item.decision === 'hit').length, 100);
  assert.equal(automaticIgnores(core).length, 100);

  const secondAt = at + 60_000;
  const second = core.sweepBacklog({ now: () => secondAt, batchLimit: 100 });
  assert.equal(second.candidateTotal, 1);
  assert.equal(second.scanned, 1);
  assert.equal(second.deferred, 0);
  assert.equal(second.hits, 1);
  assert.equal(second.cleaned, 1);
  assert.equal(fresh(core, tail.id), undefined);
  assert.equal(automaticIgnores(core).length, 101);
  assert.equal(cleanupRecords(core).filter((item) => item.decision === 'hit' && item.result.status === 'success').length, 101);
  assert.equal(cleanupRecords(core, tail.id).filter((item) => item.decision === 'deferred').length, 1);
});

test('自动清理：关闭自动删除后不命中不写入不删除，但自动拆解和派发照常', () => {
  const { core } = makeCore();
  const due = seed(core, '关闭开关后保留的到期条目');
  const freshOne = seed(core, '关闭开关后不启动宽限');
  const busy = seed(core, '关闭开关后仍自动拆解派发');
  markDue(core, due.id);
  core.addTask({
    title: '同会话已有在制工作',
    acceptanceCriteria: 'require: x',
    sessionId: busy.sessionId,
  });
  core.setSettings({ autoIngest: true, autoDeletePendingRequests: false });
  const dueBefore = fresh(core, due.id);
  const freshBefore = fresh(core, freshOne.id);
  let cleanupCalls = 0;
  const at = T0 + CLEANUP_GRACE_MS;

  const summary = core.sweepBacklog({
    now: () => at,
    executeCleanup: () => {
      cleanupCalls += 1;
      throw new Error('关闭自动删除后不应调用删除');
    },
  });
  assert.equal(summary.enabled, true);
  assert.equal(summary.autoDeleteEnabled, false);
  assert.equal(summary.candidateTotal, 3);
  assert.equal(summary.scanned, 3);
  assert.equal(summary.withWork, 1);
  assert.equal(summary.dispatched, 1, '自动派发不因关闭删除而被关闭');
  assert.equal(summary.cleanupDisabled, 2);
  assert.equal(summary.hits, 0);
  assert.equal(summary.cleaned, 0);
  assert.equal(summary.failed, 0);
  assert.equal(summary.waiting, 0);
  assert.equal(summary.pendingMarked, 0);
  assert.equal(cleanupCalls, 0);
  assert.deepEqual(summary.cleanedRequestIds, []);
  assert.deepEqual(fresh(core, due.id), dueBefore, '到期条目保留原有待清理字段，不改状态');
  assert.deepEqual(fresh(core, freshOne.id), freshBefore, '未到期条目也不启动新的宽限计时');
  assert.equal(cleanupRecords(core, due.id).length, 0, '删除关闭时不写检测命中或伪失败记录');
  assert.equal(cleanupRecords(core, freshOne.id).length, 0);
  assert.equal(automaticIgnores(core).length, 0);
  assert.equal(fresh(core, busy.id).status, 'ingested', '有工作的需求继续沿用自动拆解');
  assert.ok(core.readJournal({ limit: 100 }).some((entry) => entry.type === 'request_auto_ingested' && entry.requestId === busy.id));

  // 重新打开后沿用原截止时间，不重新计算宽限期，也不需要重启进程。
  core.setSettings({ autoDeletePendingRequests: true });
  const resumed = core.sweepBacklog({ now: () => at });
  assert.equal(resumed.autoDeleteEnabled, true);
  assert.equal(resumed.hits, 1);
  assert.equal(resumed.cleaned, 1);
  assert.equal(resumed.pendingMarked, 1, '首次启动宽限从重新打开的这一轮开始，而非关闭期间偷偷计时');
  assert.equal(fresh(core, due.id), undefined);
  assert.equal(fresh(core, freshOne.id).status, 'open');
  assert.equal(automaticIgnores(core).length, 1);
  assert.equal(cleanupRecords(core, due.id).length, 1);
  assert.equal(cleanupRecords(core, freshOne.id).length, 1);
  assert.equal(cleanupRecords(core, freshOne.id)[0].decision, 'miss');
  assert.equal(cleanupRecords(core, freshOne.id)[0].result.code, 'GRACE_STARTED');

  const afterGrace = core.sweepBacklog({ now: () => at + CLEANUP_GRACE_MS });
  assert.equal(afterGrace.hits, 1);
  assert.equal(afterGrace.cleaned, 1);
  assert.equal(fresh(core, freshOne.id), undefined);
  assert.equal(automaticIgnores(core).length, 2);
  assert.equal(cleanupRecords(core, freshOne.id).length, 2);
  assert.equal(cleanupRecords(core, freshOne.id)[1].decision, 'hit');
  assert.equal(cleanupRecords(core, freshOne.id)[1].result.status, 'success');
});
