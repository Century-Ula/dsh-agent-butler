import test from 'node:test';
import assert from 'node:assert/strict';

import { measureCalls, measureLatency, compareReports, sessionUsage } from '../tools/measure-subagent-chain.mjs';

const iso = (n) => new Date(Date.UTC(2026, 0, 1, 0, 0, 0, n)).toISOString();

function fixture() {
  return [
    { at: iso(0), type: 'request_captured', requestId: 'r-a' },
    { at: iso(10), type: 'request_ingested', requestId: 'r-a', taskIds: ['t-1', 't-2'] },
    { at: iso(1000), type: 'task_worker_spawned', taskId: 't-1', callId: 'call-w', kind: 'worker', role: 'eng', requestId: 'r-a', taskIds: ['t-1'], sessionId: 'worker-1', delivered: true, invoked: true, attemptedAt: iso(900) },
    { at: iso(1500), type: 'task_worker_spawn_failed', taskId: 't-2', callId: 'call-wf', kind: 'worker', role: 'eng', requestId: 'r-a', taskIds: ['t-2'], sessionId: null, delivered: false, invoked: true, code: 'SPAWN_FAILED', attemptedAt: iso(1400) },
    // 监督事件没有 requestId，只能通过 taskIds 归属；成员事件只是展开不是第二次调用。
    { at: iso(2000), type: 'oversight_assigned', orderId: 'o-1', callId: 'call-p', kind: 'patrol', role: 'lead', requestId: null, taskIds: ['t-1', 't-2'], orderIds: ['o-1', 'o-2'], sessionId: 'manager-1', delivered: true, invoked: true, attemptedAt: iso(1900) },
    { at: iso(2001), type: 'oversight_member_assigned', orderId: 'o-2', callId: 'call-p', kind: 'patrol', role: 'lead', requestId: null, taskIds: ['t-1', 't-2'], orderIds: ['o-1', 'o-2'], sessionId: 'manager-1', delivered: true, invoked: true, attemptedAt: iso(1900) },
    // 冷却/预检被拦截不是宿主调用。
    { at: iso(2500), type: 'task_worker_spawn_failed', taskId: 't-2', callId: 'call-wf', kind: 'worker', delivered: false, invoked: false, code: 'HARD_FAILURE_COOLDOWN', attemptedAt: iso(2400) },
    { at: iso(3000), type: 'oversight_assigned', orderId: 'o-old', kind: 'patrol', sessionId: 'manager-old', delivered: true },
  ];
}

test('调用计数：按 callId 去重，批次只算一次，宿主失败计入，成员展开/预检拦截不计', () => {
  const all = measureCalls(fixture());
  assert.equal(all.invocations, 3);
  assert.equal(all.delivered, 2);
  assert.equal(all.failedAttempts, 1);
  assert.equal(all.legacyUntracked, 1);
  assert.deepEqual(all.byKind, { worker: { total: 2, delivered: 1, failed: 1 }, patrol: { total: 1, delivered: 1, failed: 0 } });
  const patrol = all.calls.find((c) => c.callId === 'call-p');
  assert.equal(patrol.attempts, 1);
  assert.deepEqual(patrol.orderIds, ['o-1', 'o-2']);
  assert.deepEqual(patrol.taskIds, ['t-1', 't-2']);
});

test('请求隔离：监督调用通过 taskIds 归属到请求，不混入其他请求', () => {
  const events = fixture();
  events.push({ at: iso(4000), type: 'request_captured', requestId: 'r-b' }, { at: iso(4010), type: 'request_ingested', requestId: 'r-b', taskIds: ['t-9'] }, { at: iso(4020), type: 'oversight_assigned', callId: 'call-pb', kind: 'patrol', requestId: null, taskIds: ['t-9'], orderIds: ['o-9'], delivered: true, invoked: true, attemptedAt: iso(4020) });
  const a = measureCalls(events, { requestIds: ['r-a'] });
  assert.deepEqual(a.calls.map((c) => c.callId).sort(), ['call-p', 'call-w', 'call-wf']);
  assert.deepEqual(a.calls.find((c) => c.callId === 'call-p').requestIds, ['r-a']);
  const b = measureCalls(events, { requestIds: ['r-b'] });
  assert.deepEqual(b.calls.map((c) => c.callId), ['call-pb']);
  const none = measureCalls(events, { requestIds: ['r-none'] });
  assert.equal(none.invocations, 0);
});

test('端到端耗时：captured 到全部必需卡 approved，按最后一次派发计返工后的执行段', () => {
  const events = [
    ...fixture().slice(0, 2),
    { at: iso(1000), type: 'task_dispatched', taskId: 't-1' },
    { at: iso(10000), type: 'artifact_submitted', taskId: 't-1' },
    { at: iso(15000), type: 'task_rejected', taskId: 't-1' },
    { at: iso(20000), type: 'task_dispatched', taskId: 't-1' },
    { at: iso(30000), type: 'artifact_submitted', taskId: 't-1' },
    { at: iso(40000), type: 'task_approved', taskId: 't-1' },
    { at: iso(2000), type: 'task_dispatched', taskId: 't-2' },
    { at: iso(15000), type: 'artifact_submitted', taskId: 't-2' },
    { at: iso(25000), type: 'task_approved', taskId: 't-2' },
  ];
  const latency = measureLatency(events, { requestIds: ['r-a'] });
  assert.equal(latency.valid, true);
  const item = latency.requests[0];
  assert.equal(item.endToEndMs, 40000);
  assert.deepEqual(item.stages, [
    { taskId: 't-1', dispatchToSubmitMs: 10000, submitToApprovalMs: 10000 },
    { taskId: 't-2', dispatchToSubmitMs: 13000, submitToApprovalMs: 10000 },
  ]);
  const partial = measureLatency(events.filter((e) => !(e.type === 'task_approved' && e.taskId === 't-2')));
  assert.equal(partial.valid, false);
  assert.equal(partial.requests[0].endToEndMs, null);
});

test('token 账：逐条 assistant usage 汇总 total/input/output/cacheRead，缺失 usage 单列', () => {
  const u = sessionUsage([
    { type: 'assistant/message', data: { usage: { totalTokens: 1000, inputTokens: 100, outputTokens: 20, cacheReadTokens: 800, cacheWriteTokens: 80 } } },
    { type: 'assistant/message', data: { usage: { totalTokens: 500, inputTokens: 50, outputTokens: 10, cacheReadTokens: 400, cacheWriteTokens: 40 } } },
    { type: 'assistant/message', data: {} },
    { type: 'tool/result', data: {} },
  ]);
  assert.deepEqual(u, { totalTokens: 1500, inputTokens: 150, outputTokens: 30, cacheReadTokens: 1200, cacheWriteTokens: 120, modelCalls: 2, usageMissing: 1, totalMismatch: 0 });
});

test('三项门槛：调用降幅 20–40%、token 降幅不低于调用降幅、时延增幅不超过 10%', () => {
  const base = { invocations: 100, totalTokens: 100000, latencyMs: 100000 };
  assert.deepEqual(compareReports(base, { invocations: 80, totalTokens: 80000, latencyMs: 110000 }), { callDrop: 0.2, tokenDrop: 0.2, latencyIncrease: 0.1, callDropInRange: true, tokenDropNotLess: true, latencyWithinLimit: true, performanceGatePassed: true });
  assert.equal(compareReports(base, { invocations: 79, totalTokens: 79000, latencyMs: 110001 }).performanceGatePassed, false);
  assert.equal(compareReports(base, { invocations: 80, totalTokens: 81000, latencyMs: 105000 }).tokenDropNotLess, false);
  assert.equal(compareReports(base, { invocations: 60, totalTokens: 50000, latencyMs: 100000 }).callDropInRange, true);
  assert.equal(compareReports(base, { invocations: 59, totalTokens: 50000, latencyMs: 100000 }).callDropInRange, false);
  assert.equal(compareReports(base, { invocations: 110, totalTokens: 120000, latencyMs: 90000 }).performanceGatePassed, false);
  assert.equal(compareReports(base, { invocations: 80, totalTokens: 80000, latencyMs: null }).performanceGatePassed, false);
});
