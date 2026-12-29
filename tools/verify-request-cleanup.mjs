#!/usr/bin/env node
/**
 * 可复现的收件箱待处理需求自动清理验收脚本。
 *
 * 全部数据都写入系统临时目录下的隔离 Butler 根，不碰当前项目真实收件箱。
 * 运行：node tools/verify-request-cleanup.mjs
 * 可选：node tools/verify-request-cleanup.mjs --out path/to/samples.json
 * 输出：验收断言结果、四类记录样例，以及完整 samples JSON 文件路径。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { ButlerCore } from '../lib/core.js';
import {
  CLEANUP_GRACE_MS,
  CLEANUP_HIT_CONDITION,
  CLEANUP_REASON,
} from '../lib/backlog.js';
import { DEFAULT_CONFIG } from '../lib/config.js';
import { updateRequest } from '../lib/requests.js';

const T0 = Date.parse('2026-12-19T04:00:00.000Z');
const AT = T0 + CLEANUP_GRACE_MS;

function makeCore(root, name) {
  const rootDir = join(root, name);
  mkdirSync(rootDir, { recursive: true });
  const core = new ButlerCore({ rootDir });
  core.setSettings({ autoIngest: false, autoDispatch: true });
  return { core, rootDir };
}

function seed(core, sessionId, label) {
  const { entry } = core.captureRequest({
    message: { role: 'user', content: `收件箱自动清理验收需求 ${label}` },
    sessionId,
    sessionTitle: sessionId,
  });
  assert.ok(entry?.id);
  return entry;
}

function markDue(core, id, pendingMs = T0) {
  updateRequest(core.store, id, {
    cleanupPendingAt: new Date(pendingMs).toISOString(),
    cleanupDueAt: new Date(pendingMs + CLEANUP_GRACE_MS).toISOString(),
    cleanupReason: 'no_session_work',
  });
}

function fresh(core, id) {
  const row = core.requests({}).requests.find((item) => item.id === id);
  assert.ok(row, `需求 ${id} 应仍在台账中`);
  return row;
}

function records(core, requestId) {
  return core.readJournal({ limit: 5000 }).filter((entry) => (
    entry.type === 'request_cleanup_record' && entry.requestId === requestId
  ));
}

function automaticIgnores(core) {
  return core.readJournal({ limit: 5000 }).filter((entry) => (
    entry.type === 'request_ignored' && entry.automatic === true
  ));
}

export function runVerification() {
  const root = mkdtempSync(join(tmpdir(), 'butler-request-cleanup-verify-'));
  const checks = {};

  // ── 场景 A：命中成功、非 open 零命中、首次检测未命中、失败后下一轮重判 ──
  const scenarioA = makeCore(root, 'success-failure-miss');
  const coreA = scenarioA.core;
  const successItem = seed(coreA, 'verify-success', '本轮命中并成功');
  const failItem = seed(coreA, 'verify-failure', '本轮失败下轮重试');
  const missItem = seed(coreA, 'verify-miss', '首次进入宽限只记未命中');
  const nonOpen = seed(coreA, 'verify-non-open', '非待处理即使带旧清理字段也不扫描');
  markDue(coreA, successItem.id);
  markDue(coreA, failItem.id);
  const oldPending = T0 - 86_400_000;
  updateRequest(coreA.store, nonOpen.id, {
    status: 'ignored',
    reason: '保留：非待处理条目',
    cleanupPendingAt: new Date(oldPending).toISOString(),
    cleanupDueAt: new Date(oldPending + CLEANUP_GRACE_MS).toISOString(),
  });
  const tasksBefore = coreA.listTasks({}).count;
  const boardBefore = JSON.stringify(coreA.store.readBoard());
  coreA.setSettings({ autoIngest: true });

  let failOnce = true;
  const executeCleanup = (store, id, patch) => {
    if (id === failItem.id && failOnce) {
      failOnce = false;
      const error = new Error('模拟单条删除写入失败');
      error.code = 'SIMULATED_CLEANUP_FAILURE';
      throw error;
    }
    return updateRequest(store, id, patch);
  };
  const roundA1 = coreA.sweepBacklog({ now: () => AT, executeCleanup });
  assert.equal(roundA1.candidateTotal, 3, '非 open 不进入候选，只有三条 open');
  assert.equal(roundA1.scanned, 3);
  assert.equal(roundA1.hits, 2);
  assert.equal(roundA1.cleaned, 1);
  assert.equal(roundA1.failed, 1);
  assert.equal(roundA1.pendingMarked, 1);
  assert.deepEqual(roundA1.cleanedRequestIds, [successItem.id]);
  assert.deepEqual(roundA1.failedRequestIds, [failItem.id]);
  assert.equal(fresh(coreA, successItem.id).status, 'ignored');
  assert.equal(fresh(coreA, successItem.id).reason, CLEANUP_REASON);
  assert.equal(fresh(coreA, failItem.id).status, 'open');
  assert.equal(fresh(coreA, missItem.id).status, 'open');
  assert.equal(fresh(coreA, missItem.id).cleanupDueAt, new Date(AT + CLEANUP_GRACE_MS).toISOString());
  assert.equal(fresh(coreA, nonOpen.id).status, 'ignored');
  assert.equal(fresh(coreA, nonOpen.id).reason, '保留：非待处理条目');
  assert.equal(records(coreA, nonOpen.id).length, 0, '非 open 零清理记录');
  assert.deepEqual(automaticIgnores(coreA).map((item) => item.requestId), [successItem.id]);

  const atA2 = AT + 60_000;
  const roundA2 = coreA.sweepBacklog({ now: () => atA2 });
  assert.equal(roundA2.candidateTotal, 2);
  assert.equal(roundA2.scanned, 2);
  assert.equal(roundA2.hits, 1);
  assert.equal(roundA2.cleaned, 1);
  assert.equal(roundA2.failed, 0);
  assert.equal(roundA2.waiting, 1);
  assert.deepEqual(roundA2.cleanedRequestIds, [failItem.id]);
  assert.equal(fresh(coreA, failItem.id).status, 'ignored');
  assert.equal(fresh(coreA, failItem.id).reason, CLEANUP_REASON);
  assert.equal(fresh(coreA, missItem.id).status, 'open');
  assert.deepEqual(automaticIgnores(coreA).map((item) => item.requestId), [successItem.id, failItem.id]);
  assert.equal(coreA.listTasks({}).count, tasksBefore);
  assert.equal(JSON.stringify(coreA.store.readBoard()), boardBefore, '清理不应改任务板');

  const successRecord = records(coreA, successItem.id).find((item) => item.result.status === 'success');
  const failureRecord = records(coreA, failItem.id).find((item) => item.result.status === 'failure');
  const retrySuccessRecord = records(coreA, failItem.id).find((item) => item.result.status === 'success');
  const missRecord = records(coreA, missItem.id)[0];
  assert.ok(successRecord && failureRecord && retrySuccessRecord && missRecord);
  assert.equal(successRecord.decision, 'hit');
  assert.equal(successRecord.hitCondition.code, CLEANUP_HIT_CONDITION);
  assert.equal(successRecord.detectedAt, new Date(AT).toISOString());
  assert.equal(successRecord.result.status, 'success');
  assert.equal(failureRecord.result.code, 'SIMULATED_CLEANUP_FAILURE');
  assert.equal(failureRecord.result.reason, '模拟单条删除写入失败');
  assert.equal(failureRecord.statusAfter, 'open');
  assert.equal(missRecord.decision, 'miss');
  assert.equal(missRecord.hitCondition, null);
  assert.equal(missRecord.result.status, 'not_hit');
  assert.equal(missRecord.result.code, 'GRACE_STARTED');
  const legacyFailure = coreA.readJournal({ limit: 200 }).find((entry) => (
    entry.type === 'request_auto_failed' && entry.requestId === failItem.id
  ));
  assert.ok(legacyFailure, '原有失败日志不能丢');
  assert.equal(legacyFailure.stage, 'cleanup');

  checks.successHit = {
    roundId: roundA1.roundId,
    requestId: successItem.id,
    hit: true,
    statusBefore: 'open',
    statusAfter: 'ignored',
    automaticDeleteCount: 1,
  };
  checks.nonOpenZeroHit = {
    requestId: nonOpen.id,
    status: 'ignored',
    includedInCandidates: false,
    cleanupRecords: 0,
    automaticDeletes: 0,
    reasonStill: fresh(coreA, nonOpen.id).reason,
  };
  checks.missNotDeleted = {
    roundId: roundA1.roundId,
    requestId: missItem.id,
    hit: false,
    statusAfter: 'open',
    result: missRecord.result.status,
    code: missRecord.result.code,
  };
  checks.failureAndRetry = {
    firstRound: { roundId: roundA1.roundId, failed: 1, failedRequestIds: [failItem.id], statusAfter: 'open' },
    nextRound: { roundId: roundA2.roundId, retryAt: new Date(atA2).toISOString(), cleaned: 1, statusAfter: 'ignored' },
    legacyFailureType: legacyFailure.type,
    legacyFailureStage: legacyFailure.stage,
  };
  checks.idempotence = (() => {
    const before = {
      ignores: automaticIgnores(coreA).length,
      successRecords: records(coreA, failItem.id).filter((item) => item.result.status === 'success').length,
    };
    let executorCalled = 0;
    const repeat = coreA.sweepBacklog({
      now: () => atA2,
      executeCleanup: () => {
        executorCalled += 1;
        throw new Error('重复执行不应再次调用清理');
      },
    });
    // missItem 仍在宽限期内，会作为 open 候选进入扫描，但不得命中或删除。
    assert.equal(repeat.candidateTotal, 1);
    assert.equal(repeat.scanned, 1);
    assert.equal(repeat.hits, 0);
    assert.equal(repeat.cleaned, 0);
    assert.equal(executorCalled, 0);
    assert.equal(automaticIgnores(coreA).length, before.ignores);
    assert.equal(
      records(coreA, failItem.id).filter((item) => item.result.status === 'success').length,
      before.successRecords,
    );
    return { sameInput: new Date(atA2).toISOString(), candidateTotal: 1, hits: 0, cleaned: 0, executorCalled: 0, automaticDeletesBefore: before.ignores, automaticDeletesAfter: automaticIgnores(coreA).length };
  })();
  checks.taskBoardUntouched = { tasksBefore, tasksAfter: coreA.listTasks({}).count };

  // ── 场景 B：实际 batchLimit=2，第三条顺延且完全不被改动 ──
  const scenarioB = makeCore(root, 'deferred');
  const coreB = scenarioB.core;
  const batchItems = [0, 1, 2].map((index) => seed(coreB, `verify-batch-${index}`, `批量顺延 ${index}`));
  for (const item of batchItems) markDue(coreB, item.id);
  coreB.setSettings({ autoIngest: true });
  const tail = batchItems[2];
  const tailBefore = fresh(coreB, tail.id);
  const roundB1 = coreB.sweepBacklog({ now: () => AT, batchLimit: 2 });
  assert.equal(roundB1.batchLimit, 2);
  assert.equal(roundB1.candidateTotal, 3);
  assert.equal(roundB1.scanned, 2);
  assert.equal(roundB1.deferred, 1);
  assert.deepEqual(roundB1.deferredRequestIds, [tail.id]);
  assert.equal(roundB1.hits, 2);
  assert.equal(roundB1.cleaned, 2);
  assert.equal(roundB1.failed, 0);
  assert.deepEqual(fresh(coreB, tail.id), tailBefore, '顺延条目一个字段都不改');
  const deferredRecord = records(coreB, tail.id)[0];
  assert.ok(deferredRecord);
  assert.equal(deferredRecord.decision, 'deferred');
  assert.equal(deferredRecord.hitCondition, null);
  assert.equal(deferredRecord.result.attempted, false);
  assert.equal(deferredRecord.result.status, 'deferred');
  assert.equal(deferredRecord.result.code, 'BATCH_LIMIT');
  const atB2 = AT + 60_000;
  const roundB2 = coreB.sweepBacklog({ now: () => atB2, batchLimit: 2 });
  assert.equal(roundB2.candidateTotal, 1);
  assert.equal(roundB2.deferred, 0);
  assert.equal(roundB2.hits, 1);
  assert.equal(roundB2.cleaned, 1);
  assert.equal(fresh(coreB, tail.id).status, 'ignored');
  assert.equal(records(coreB, tail.id)[0].roundId, roundB1.roundId, '顺延条目不产生命中记录');
  const batchSuccessIds = automaticIgnores(coreB).map((item) => item.requestId);
  assert.deepEqual(batchSuccessIds, [batchItems[0].id, batchItems[1].id, tail.id]);

  checks.deferred = {
    roundId: roundB1.roundId,
    batchLimit: 2,
    candidateTotal: 3,
    scanned: 2,
    cleaned: 2,
    deferred: 1,
    tailStatusAfterFirstRound: 'open',
    tailUnchanged: true,
    nextRoundId: roundB2.roundId,
    nextRoundCleaned: 1,
    tailStatusAfterNextRound: 'ignored',
  };

  const result = {
    ok: true,
    generatedAt: new Date().toISOString(),
    config: {
      defaultIntervalMinutes: DEFAULT_CONFIG.requestCleanupIntervalMinutes,
      defaultBatchLimit: DEFAULT_CONFIG.requestCleanupBatchLimit,
      cleanupGraceMs: CLEANUP_GRACE_MS,
      hitCondition: CLEANUP_HIT_CONDITION,
    },
    tempRoot: root,
    journalFile: join(scenarioA.rootDir, '.dsh-butler', 'journal.jsonl'),
    checks,
    samples: {
      '命中且删除成功': successRecord,
      '命中但删除失败': failureRecord,
      '失败后下一轮重判成功': retrySuccessRecord,
      '未命中（仅记录不删除）': missRecord,
      '超批量顺延（不判定不改动）': deferredRecord,
    },
  };
  return result;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  const result = runVerification();
  const outIndex = process.argv.indexOf('--out');
  const outPath = outIndex > 0 && process.argv[outIndex + 1]
    ? resolve(process.argv[outIndex + 1])
    : join(result.tempRoot, 'request-cleanup-samples.json');
  result.samplesFile = outPath;
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(result, null, 2)}\n`, 'utf8');
  console.log(JSON.stringify(result, null, 2));
}
