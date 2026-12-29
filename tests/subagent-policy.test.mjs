import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { ButlerCore } from '../lib/core.js';
import { DEFAULT_SUBAGENT_POLICY, normalizeSubagentPolicy, subagentPolicyOf, coalesceDeliveryCards, effectiveSpawnCap, hardFailureOf } from '../lib/call-policy.js';
import { readJournalEvents, measureCalls } from '../tools/measure-subagent-chain.mjs';
import { tmpDir } from './_tmp.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(fn, label, ms = 2000) {
  for (let i = 0; i < ms / 10; i += 1) {
    const value = fn();
    if (value) return value;
    await sleep(10);
  }
  throw new Error('等待超时：' + label);
}

function writeArtifact(root, rel, text) {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, text, 'utf8');
  return rel;
}

function makeCore() {
  const root = tmpDir('ab-subagent-policy-');
  const core = new ButlerCore({ rootDir: root });
  // 这些用例演的是「合批/退避/学习」本身，需要一个能同时装 5 worker + 2 manager 的宿主；
  // 线上宿主真实上限是 6（maxActiveSubagents），装不下这个场景，所以这里显式放宽到 8。
  // 默认值是否等于 6 由「默认尊重宿主共享子会话上限」与 v290 回归单独断言。
  core.setSettings({ autoDispatch: false, maxLiveWorkers: 12, maxLiveManagers: 6, subagentPolicy: { hostChildLimit: 8 } });
  const router = { id: 'router-test' };
  const live = new Map([[router.id, router]]);
  const state = { actor: router, created: [], attempts: [], messages: [], createHook: null };
  core.useHost({
    agents: {
      currentInitiator: () => state.actor,
      get: (id) => live.get(id),
      list: () => [...live.values()],
      create: async ({ sessionId }) => {
        state.attempts.push(sessionId);
        if (state.createHook) await state.createHook(sessionId);
        const agent = { id: sessionId };
        live.set(sessionId, agent);
        state.created.push(sessionId);
        return { agent, dispose: async () => live.delete(sessionId) };
      },
    },
    subagents: {
      sendMessage: async (parent, child, blocks) => {
        state.messages.push({ parent, child, text: (blocks ?? []).map((b) => b.text ?? '').join('\n') });
      },
    },
  });
  return {
    root, core, live, state,
    asActor(id) { state.actor = live.get(id) ?? { id }; },
    asRouter() { state.actor = router; },
    journal() { return core.store.readJournal({ limit: 1000 }); },
  };
}

function expireLease(core, taskId) {
  core.store.withBoard((board) => {
    board.projects.main.tasks[taskId].lease.expiresAt = new Date(Date.now() - 60000).toISOString();
  });
}

test('策略配置：默认收口与巡查四单一批；审查默认关闭逐单；可关闭回旧行为', () => {
  assert.deepEqual(normalizeSubagentPolicy({}), {
    coalesceFragments: true, patrolBatchSize: 4, reviewBatching: false, reviewBatchSize: 2,
    hardFailureBackoff: true, hardFailureBackoffMinutes: 1, hostChildLimit: 6,
  });
  assert.equal(DEFAULT_SUBAGENT_POLICY.hardFailureBackoffMinutes, 1);
  assert.equal(normalizeSubagentPolicy({ hardFailureBackoffMinutes: 7 }).hardFailureBackoffMinutes, 7, '显式覆盖仍生效');
  assert.equal(normalizeSubagentPolicy({ hardFailureBackoffMinutes: 0 }).hardFailureBackoffMinutes, 1, '低于下限钳到 1 分钟');
  assert.equal(normalizeSubagentPolicy({ hardFailureBackoffMinutes: 99 }).hardFailureBackoffMinutes, 60, '高于上限钳到 60 分钟');
  assert.equal(normalizeSubagentPolicy({ patrolBatchSize: 99 }).patrolBatchSize, 4);
  assert.equal(normalizeSubagentPolicy({ patrolBatchSize: 0 }).patrolBatchSize, 1);
  assert.equal(subagentPolicyOf({ subagentPolicy: { coalesceFragments: false, hardFailureBackoff: false, reviewBatching: true } }).coalesceFragments, false);
  assert.equal(subagentPolicyOf({ subagentPolicy: { hardFailureBackoff: false } }).hardFailureBackoff, false);
  assert.equal(subagentPolicyOf({ subagentPolicy: { reviewBatching: true } }).reviewBatching, true);
});

test('入口收口：同交付的验收碎片并成一张卡且规则取并集；独立交付不合并；文件冲突/无规则不合并', () => {
  const base = { suggestedRole: 'tech-engineer' };
  const specs = [
    { ...base, title: '实现登录页面', desc: '目标文件：src/login.js', acceptance_criteria: 'require: LOGIN_OK\nforbid: TODO' },
    { ...base, title: '验证登录页面', desc: '核对 src/login.js', acceptance_criteria: 'require: TEST_REPORT\nrequire: LOGIN_OK' },
    { ...base, title: '实现登录页面', desc: '目标文件：src/login.js', acceptance_criteria: 'require: CONFLICT_CHECK' },
    { ...base, title: '验证登录页面', desc: '产出 reports/other.md', acceptance_criteria: 'require: OTHER_FILE_REPORT' },
    { ...base, title: '生成月度销售报表', desc: '目标文件：reports/sales.md', acceptance_criteria: 'require: SALES_OK' },
    { ...base, title: '验收清单', desc: '', acceptance_criteria: '只写说明不可机判' },
    { ...base, title: '验收清单', desc: '', acceptance_criteria: 'require: DOC_REVIEWED' },
  ];
  const result = coalesceDeliveryCards(specs, { enabled: true, requestId: 'r-test' });
  assert.equal(result.originalCount, 7);
  assert.equal(result.cards.length, 5, '登录主交付+独立报表+文件冲突碎片+无规则碎片+无主可跟随的清单');
  assert.equal(result.merged, 2);
  const login = result.cards.find((card) => card.title === '实现登录页面' && card.mergedCount === 2);
  assert.ok(login);
  assert.deepEqual(login.mergedTitles, ['实现登录页面', '验证登录页面']);
  for (const rule of ['require: LOGIN_OK', 'forbid: TODO', 'require: TEST_REPORT']) assert.ok(login.acceptance_criteria.includes(rule), '并集不得漏掉 ' + rule);
  assert.equal(login.acceptance_criteria.split('\n').filter((x) => x === 'require: LOGIN_OK').length, 1, '重复规则去重但不丢项');
  assert.equal(result.journal.length, 2);
  assert.ok(result.journal.every((entry) => entry.requestId === 'r-test' && entry.role === 'tech-engineer'));
  const off = coalesceDeliveryCards(specs, { enabled: false, requestId: 'r-test' });
  assert.equal(off.cards.length, 7);
  assert.equal(off.merged, 0);
  const otherRole = coalesceDeliveryCards([specs[0], { ...specs[1], suggestedRole: 'admin-frontdesk' }]);
  assert.equal(otherRole.cards.length, 2, '不同角色不合并');
});

test('入口接线：同一需求 3 碎片收口为 2 个真交付，原需求 id 保留且每项原验收仍在', () => {
  const { core } = makeCore();
  core.setSettings({ spawnWorkers: false, autoIngest: false });
  const { entry } = core.captureRequest({ text: '实现登录页面，并验证登录页面，另生成月度销售报表', source: 'test' });
  const result = core.ingestRequest({ requestId: entry.id, autoDispatch: false, tasks: [
    { title: '实现登录页面', desc: '目标文件：src/login.js', acceptance_criteria: 'require: LOGIN_OK', suggested_role: 'tech-engineer' },
    { title: '验证登录页面', desc: '核对 src/login.js', acceptance_criteria: 'require: TEST_REPORT', suggested_role: 'tech-engineer' },
    { title: '生成月度销售报表', desc: '目标文件：reports/sales.md', acceptance_criteria: 'require: SALES_OK', suggested_role: 'tech-engineer' },
  ] });
  assert.equal(result.count, 2);
  assert.equal(result.coalesced.originalCount, 3);
  const tasks = result.tasks;
  const primary = tasks.find((task) => task.mergedTitles?.length === 2);
  assert.ok(primary);
  assert.equal(primary.sourceRequestId, entry.id);
  assert.equal(primary.mergedCount, 2);
  assert.deepEqual(primary.mergedTitles, ['实现登录页面', '验证登录页面']);
  for (const rule of ['require: LOGIN_OK', 'require: TEST_REPORT']) assert.ok(primary.acceptanceCriteria.includes(rule));
  const report = tasks.find((task) => task.title === '生成月度销售报表');
  assert.ok(report);
  assert.equal(report.mergedCount, undefined);
  assert.equal(report.acceptanceCriteria, 'require: SALES_OK');
  const events = readJournalEvents(core.store.journalFile);
  const coalesced = events.find((event) => event.type === 'request_coalesced');
  assert.equal(coalesced.requestId, entry.id);
  assert.equal(coalesced.originalCount, 3);
  assert.equal(coalesced.retainedCount, 2);
  assert.equal(coalesced.mergedCount, 1);
  const ingested = events.find((event) => event.type === 'request_ingested');
  assert.deepEqual(ingested.taskIds, tasks.map((task) => task.id));
});

test('巡查合批：同角色 5 单按 4+1 只激活 2 个经理；摘要含持有者/租约/事件/动作/闸门；台账 5 worker + 2 manager', async () => {
  const { core, state } = makeCore();
  for (let i = 1; i <= 5; i += 1) {
    core.addTask({ title: '巡查批次任务 ' + i, acceptanceCriteria: 'require: OK' });
    await core.dispatchTaskSpawned({ taskId: 't-00' + i, workerId: 'tech-engineer', targetFiles: ['src/p' + i + '.js'] });
    expireLease(core, 't-00' + i);
  }
  assert.equal(state.created.length, 5);
  const report = await core.runPatrol();
  const orders = core.oversightList().filter((order) => order.kind === 'patrol' && order.taskId);
  assert.equal(orders.length, 5);
  await until(() => core.oversightList().filter((o) => o.kind === 'patrol' && o.taskId).every((o) => o.managerSession), '5 张巡查单全部分配');
  const fresh = core.oversightList().filter((order) => order.kind === 'patrol' && order.taskId);
  const sessions = fresh.map((order) => order.managerSession);
  assert.equal(new Set(sessions).size, 2, '5 单应合为 4+1 两次经理激活');
  assert.equal(state.created.filter((id) => id.includes('manager')).length, 2);
  const groupSizes = new Set(sessions.map((id) => sessions.filter((other) => other === id).length));
  assert.deepEqual([...groupSizes].sort(), [1, 4], '第一组恰好 4 单，剩余 1 单');
  const batchSession = sessions.find((id) => sessions.filter((other) => other === id).length === 4);
  const batchOrders = fresh.filter((order) => order.managerSession === batchSession);
  assert.equal(batchOrders.length, 4);
  const prompt = state.messages.find((msg) => msg.child === batchSession)?.text ?? '';
  for (const order of batchOrders) assert.ok(prompt.includes(order.id), '批内每张处置单都必须在摘要中：' + order.id);
  assert.match(prompt, /巡查批次/);
  assert.match(prompt, /硬闸门：/);
  assert.match(prompt, /持有者：/);
  assert.match(prompt, /租约：/);
  assert.match(prompt, /最近事件：/);
  assert.match(prompt, /已尝试动作：/);
  assert.match(prompt, /逐单/);
  assert.match(prompt, /butler_manager_patrol/);
  const soloSession = sessions.find((id) => id !== batchSession);
  const solo = state.messages.find((msg) => msg.child === soloSession)?.text ?? '';
  assert.match(solo, /巡查处置单/);

  const metrics = measureCalls(readJournalEvents(core.store.journalFile));
  assert.equal(metrics.invocations, 7);
  assert.equal(metrics.byKind.worker.delivered, 5);
  assert.equal(metrics.byKind.patrol.delivered, 2);
  const assigned = core.store.readJournal({ limit: 500 }).filter((event) => ['oversight_assigned', 'oversight_member_assigned'].includes(event.type));
  assert.equal(assigned.length, 5, '每个成员单独留痕');
  const group = assigned.filter((event) => event.sessionId === batchSession);
  assert.equal(group.length, 4);
  assert.equal(new Set(group.map((event) => event.callId)).size, 1, '同批共享 callId');
  assert.equal(group.filter((event) => event.type === 'oversight_assigned').length, 1);
  assert.equal(group.filter((event) => event.type === 'oversight_member_assigned').length, 3);
  assert.ok(report.findings.length >= 5);
  for (const order of fresh) assert.equal(order.status, 'assigned');
});

test('硬失败退避：同角色一次额度失败只计一次真实调用；冷却不触达宿主；到期单次探测成功；关闭开关可立即重试', async () => {
  const { core, state } = makeCore();
  state.createHook = async () => { throw new Error('ACCOUNT_QUOTA exhausted'); };
  core.addTask({ title: '额度失败任务一', acceptanceCriteria: 'require: OK' });
  core.addTask({ title: '额度失败任务二', acceptanceCriteria: 'require: OK' });
  core.addTask({ title: '恢复后探测任务', acceptanceCriteria: 'require: OK' });
  core.addTask({ title: '关闭开关后重试任务', acceptanceCriteria: 'require: OK' });
  const first = await core.dispatchTaskSpawned({ taskId: 't-001', workerId: 'tech-engineer' });
  assert.equal(first.worker.ok, false);
  assert.equal(state.attempts.length, 1);
  assert.ok(!first.task.spawnBlocked, '硬失败不累计成永久 spawn_blocked');
  const second = await core.dispatchTaskSpawned({ taskId: 't-002', workerId: 'tech-engineer' });
  assert.equal(second.worker.code, 'HARD_FAILURE_COOLDOWN');
  assert.equal(second.worker.invoked, false);
  assert.equal(second.task.status, 'queue', '被抑制的卡回队列等待，不留 work 空转');
  assert.equal(second.task.spawnFailCount, 0, '被抑制不是一次失败');
  assert.ok(second.task.retryNotBefore);
  assert.ok(second.worker.callId === null);
  assert.equal(state.attempts.length, 1, '冷却期不能再向宿主发创建请求');
  let metrics = measureCalls(readJournalEvents(core.store.journalFile));
  assert.equal(metrics.invocations, 1, '失败尝试另列但只记一次');
  assert.equal(metrics.failedAttempts, 1);
  assert.equal(metrics.delivered, 0);
  const cooling = core.store.readJournal({ limit: 500 }).filter((event) => event.type === 'subagent_hard_failure');
  assert.equal(cooling.length, 1);
  assert.equal(cooling[0].kind, 'worker');
  assert.equal(cooling[0].hard, 'quota');
  assert.ok(cooling[0].retryNotBefore);

  // 默认冷却窗口是 1 分钟：失败事件记录的截止时间必须只比失败时刻晚约 60 秒。
  const windowMs = Date.parse(cooling[0].retryNotBefore) - Date.parse(cooling[0].at);
  assert.ok(windowMs >= 59000 && windowMs <= 60000, `默认冷却窗口应为 1 分钟，实际 ${windowMs}ms`);
  // 冷却到期后才放行一次真实探测：把角色闸门与卡片退避推进到刚过期（不实际等待 1 分钟）。
  state.createHook = null;
  const backoff = core.subagentBackoff.get('worker:tech-engineer');
  assert.ok(backoff, '首次真实硬失败应写入 worker:tech-engineer 冷却');
  backoff.until = Date.now() - 1;
  core.store.withBoard((board) => {
    board.projects.main.tasks['t-002'].retryNotBefore = new Date(Date.now() - 1000).toISOString();
  });
  const probed = await core.dispatchTaskSpawned({ taskId: 't-002', workerId: 'tech-engineer' });
  assert.equal(probed.worker.ok, true);
  assert.equal(probed.worker.delivered, true);
  assert.equal(state.attempts.length, 2, '额度恢复后仅一次真实探测');
  assert.match(probed.worker.sessionId, /^worker-t-002-/);
  assert.equal(probed.task.status, 'work');
  assert.equal(probed.task.spawnFailCount, 0);
  metrics = measureCalls(readJournalEvents(core.store.journalFile));
  assert.equal(metrics.invocations, 2);
  assert.equal(metrics.delivered, 1);
  assert.equal(metrics.failedAttempts, 1);

  // 再次额度失败：默认开启退避时只新增一次尝试。
  state.createHook = async () => { throw new Error('ACCOUNT_QUOTA exhausted'); };
  const failedAgain = await core.dispatchTaskSpawned({ taskId: 't-004', workerId: 'tech-engineer' });
  assert.equal(failedAgain.worker.ok, false);
  assert.equal(failedAgain.worker.code, 'SPAWN_FAILED');
  assert.equal(state.attempts.length, 3);

  // 显式关闭退避：后续任务立即可重试，成功路径照常交付。
  core.setSettings({ subagentPolicy: { hardFailureBackoff: false } });
  state.createHook = null;
  const recovered = await core.dispatchTaskSpawned({ taskId: 't-004', workerId: 'tech-engineer', force: true });
  assert.equal(recovered.worker.ok, true);
  assert.equal(recovered.worker.delivered, true);
  assert.equal(state.attempts.length, 4, '关闭退避后立即可重试');
  metrics = measureCalls(readJournalEvents(core.store.journalFile));
  assert.equal(metrics.invocations, 4);
  assert.equal(metrics.delivered, 2);
  assert.equal(metrics.failedAttempts, 2);
  assert.equal(core.store.readJournal({ limit: 500 }).filter((event) => event.type === 'subagent_hard_failure').length, 2);
});

test('经理硬失败：同角色两张单只尝试一次，均不标为已分配', async () => {
  const { core, state } = makeCore();
  core.addTask({ title: '经理额度失败一', acceptanceCriteria: 'require: OK' });
  core.addTask({ title: '经理额度失败二', acceptanceCriteria: 'require: OK' });
  await core.dispatchTaskSpawned({ taskId: 't-001', workerId: 'tech-engineer' });
  await core.dispatchTaskSpawned({ taskId: 't-002', workerId: 'tech-engineer' });
  expireLease(core, 't-001');
  expireLease(core, 't-002');
  state.createHook = async (sessionId) => { if (sessionId.includes('manager')) throw new Error('ACCOUNT_QUOTA exhausted'); };
  await core.runPatrol();
  const orders = core.oversightList().filter((order) => order.kind === 'patrol' && order.taskId);
  assert.equal(orders.length, 2);
  await until(() => core.oversightList().filter((o) => o.kind === 'patrol' && o.taskId).every((o) => o.managerError), '经理失败回写');
  const fresh = core.oversightList().filter((order) => order.kind === 'patrol' && order.taskId);
  assert.equal(state.attempts.filter((id) => id.includes('manager')).length, 1, '同批同角色只尝试一次经理创建');
  for (const order of fresh) {
    assert.equal(order.managerSession, null);
    assert.notEqual(order.status, 'assigned');
  }
  const metrics = measureCalls(readJournalEvents(core.store.journalFile));
  assert.equal(metrics.byKind.patrol.total, 1);
  assert.equal(metrics.byKind.patrol.failed, 1);
  assert.equal(metrics.byKind.worker.delivered, 2);
});

test('审查独立与返工：默认同请求两张就绪卡各起独立经理；越权被拒；打回后新 worker 新审核再逐单批准', async () => {
  const { core, state, asActor } = makeCore();
  core.addTask({ title: '交付甲', acceptanceCriteria: 'require: OK' });
  core.addTask({ title: '交付乙', acceptanceCriteria: 'require: OK' });
  await core.dispatchTaskSpawned({ taskId: 't-001', workerId: 'tech-engineer' });
  await core.dispatchTaskSpawned({ taskId: 't-002', workerId: 'tech-engineer' });
  const firstApp = core.submitArtifact({ taskId: 't-001', artUrl: writeArtifact(core.root, 'out/a.txt', '甲 OK'), summary: '甲完成', selfCheckResult: '自检通过' });
  const secondApp = core.submitArtifact({ taskId: 't-002', artUrl: writeArtifact(core.root, 'out/b.txt', '乙 OK'), summary: '乙完成', selfCheckResult: '自检通过' });
  assert.equal(firstApp.task.status, 'review');
  assert.equal(secondApp.task.status, 'review');
  const rv1 = firstApp.task.reviewAssignment.id;
  const rv2 = secondApp.task.reviewAssignment.id;
  await until(() => core.oversightList().find((o) => o.id === rv1)?.managerSession && core.oversightList().find((o) => o.id === rv2)?.managerSession, '两张审查单各自分配经理');
  const order1 = core.oversightList().find((o) => o.id === rv1);
  const order2 = core.oversightList().find((o) => o.id === rv2);
  assert.notEqual(order1.managerSession, order2.managerSession, '审查默认不合并');
  const managersBefore = state.created.filter((id) => id.includes('manager'));
  assert.equal(managersBefore.length, 2);
  asActor('imposter');
  await assert.rejects(() => core.managerDecision({ orderId: rv1, decision: 'approve' }), (error) => error.code === 'NOT_ASSIGNED_MANAGER');
  asActor(order1.managerSession);
  await assert.rejects(() => core.managerDecision({ orderId: rv1, decision: 'reject', feedback: '   ' }), (error) => error.code === 'FEEDBACK_REQUIRED');
  const rejected = await core.managerDecision({ orderId: rv1, decision: 'reject', feedback: '缺少回归验证证据，请补交' });
  assert.equal(rejected.decision, 'reject');
  const retried = await until(() => {
    const task = core.listTasks().tasks.find((t) => t.id === 't-001');
    return task.attempt === 2 && task.status === 'work' ? task : null;
  }, '打回后重派');
  const workersBefore = state.created.filter((id) => id.startsWith('worker-t-001'));
  assert.equal(workersBefore.length, 2, '返工必须开新的执行会话，不复用旧结论');
  assert.equal(retried.workerSession, workersBefore[1]);
  asActor(retried.workerSession);
  const secondArtifact = core.submitArtifact({ taskId: 't-001', artUrl: writeArtifact(core.root, 'out/a2.txt', '甲 OK 回归通过'), summary: '补交回归证据', selfCheckResult: '回归通过' });
  const rv3 = secondArtifact.task.reviewAssignment.id;
  assert.notEqual(rv3, rv1, '打回重交必须建立新的审查单');
  await until(() => core.oversightList().find((o) => o.id === rv3)?.managerSession, '新审查单分配新经理');
  const order3 = core.oversightList().find((o) => o.id === rv3);
  assert.notEqual(order3.managerSession, order1.managerSession, '新审核不复用已关闭的旧经理');
  assert.equal(order3.managerSession !== order2.managerSession, true);
  asActor(order3.managerSession);
  const approved = await core.managerDecision({ orderId: rv3, decision: 'approve' });
  assert.equal(approved.decision, 'approve');
  assert.equal(core.listTasks().tasks.find((t) => t.id === 't-001').status, 'done');
  asActor(order2.managerSession);
  const approved2 = await core.managerDecision({ orderId: rv2, decision: 'approve' });
  assert.equal(approved2.decision, 'approve');
  assert.equal(core.listTasks().tasks.find((t) => t.id === 't-002').status, 'done');
  const metrics = measureCalls(readJournalEvents(core.store.journalFile));
  assert.equal(metrics.invocations, 6, 'worker t1 两次 + worker t2 一次 + 审查经理三次');
  assert.equal(metrics.failedAttempts, 0);
  assert.equal(metrics.delivered, 6);
  assert.equal(metrics.byKind.worker.delivered, 3);
  assert.equal(metrics.byKind.review.delivered, 3);
});

// —— 宿主共享子会话名额（active child limit: 8）——
// 实测：宿主在 8 个 child 全活时对 worker/manager 的申请一律回 SPAWN_FAILED；
// 名额是两类共享的，本类上限必须扣掉另一类已活着的数量，否则申请会白白打到宿主上。
test('子agent策略：默认尊重宿主共享子会话上限 8，两类别各自扣减对方占用', () => {
  const policy = normalizeSubagentPolicy({});
  assert.equal(policy.hostChildLimit, 6, '默认与宿主 active child limit（maxActiveSubagents: 6）一致');
  assert.equal(normalizeSubagentPolicy({ hostChildLimit: 0 }).hostChildLimit, 0, '0 表示显式关闭该上限');
  assert.equal(normalizeSubagentPolicy({ host_child_limit: 6 }).hostChildLimit, 6, 'snake_case 兼容');

  // 配置上限未触顶时保持原值
  assert.equal(effectiveSpawnCap({ configuredCap: 6, hostChildLimit: 8, otherLive: 1 }), 6);
  // 8 个 child 活着（6 worker + 2 manager）：新 worker 名额 = 8 - 2 = 6，已达 6 → 0
  assert.equal(effectiveSpawnCap({ configuredCap: 8, hostChildLimit: 8, otherLive: 2 }), 6);
  // worker 已占 8：新 manager 在本地就被 WORKER_CAP 拦下，不产生宿主失败调用
  assert.equal(effectiveSpawnCap({ configuredCap: 2, hostChildLimit: 8, otherLive: 8 }), 0);
  // 不超过配置上限：manager 活着 1 个、配置 worker 上限 6 → 仍为 6
  assert.equal(effectiveSpawnCap({ configuredCap: 6, hostChildLimit: 8, otherLive: 1 }), 6);
  // 关闭共享上限（0）→ 只看配置上限
  assert.equal(effectiveSpawnCap({ configuredCap: 8, hostChildLimit: 0, otherLive: 8 }), 8);
  // 另一类占用超过上限时不出现负数
  assert.equal(effectiveSpawnCap({ configuredCap: 6, hostChildLimit: 8, otherLive: 12 }), 0);
});

test('hardFailureOf：本地 WORKER_CAP 与离线父会话不冷却角色；真实宿主硬失败仍归类', () => {
  assert.equal(hardFailureOf({ code: 'WORKER_CAP', invoked: false }), null, '本地预检不是宿主硬失败');
  assert.equal(hardFailureOf({ code: 'WORKER_CAP', invoked: true }), 'capacity');
  assert.equal(hardFailureOf({ code: 'ASSIGN_FAILED', reason: '找不到可用父会话（currentInitiator / 来源会话 / Router 会话均离线，且没有同工作区在线根会话）', invoked: true }), null);
  assert.equal(hardFailureOf({ code: 'ASSIGN_FAILED', reason: 'sendMessage failed: boom', invoked: true }), 'assign');
  assert.equal(hardFailureOf({ code: 'ACCOUNT_QUOTA', invoked: true }), 'quota');
  // v2.9.0：宿主「子会话名额满」是共享容量，不是角色坏了 —— 不进角色级冷却。
  assert.equal(hardFailureOf({ code: 'SPAWN_FAILED', reason: 'active child limit reached', invoked: true }), null);
  assert.equal(hardFailureOf({ code: 'SPAWN_FAILED', reason: 'subagent limit reached (active child limit: 6)', invoked: true }), null);
  assert.equal(hardFailureOf({ code: 'SPAWN_FAILED', reason: 'boom', invoked: true }), null);
});

test('父会话离线：连续两张卡都真实尝试并各自退避，不产生角色级冷却', async () => {
  const { core, state, live } = makeCore();
  core.addTask({ title: '离线一', acceptanceCriteria: 'require: OK' });
  core.addTask({ title: '离线二', acceptanceCriteria: 'require: OK' });
  const saved = state.actor;
  state.actor = null;
  live.clear();
  try {
    const first = await core.dispatchTaskSpawned({ taskId: 't-001', workerId: 'tech-engineer' });
    assert.equal(first.worker.code, 'ASSIGN_FAILED');
    assert.equal(first.task.status, 'queue');
    assert.equal(first.task.spawnFailCount, 1);
    assert.ok(first.task.retryNotBefore);
    const second = await core.dispatchTaskSpawned({ taskId: 't-002', workerId: 'tech-engineer' });
    assert.equal(second.worker.code, 'ASSIGN_FAILED', '第二张应真实尝试，而不是被 HARD_FAILURE_COOLDOWN 拦下');
    assert.notEqual(second.worker.code, 'HARD_FAILURE_COOLDOWN');
    assert.equal(second.task.status, 'queue');
    assert.equal(second.task.spawnFailCount, 1);
    assert.ok(second.task.retryNotBefore);
    assert.equal(state.attempts.length, 2, '两张卡都触达了宿主创建流程');
    assert.equal(core.subagentBackoff.size, 0, '离线父会话不写角色级冷却');
    assert.equal(core.store.readJournal({ limit: 500 }).filter((event) => event.type === 'subagent_hard_failure').length, 0);
  } finally {
    state.actor = saved;
  }
});

test('本地 WORKER_CAP 不冷却角色，释放工位后可继续派发', async () => {
  const { core, state, live } = makeCore();
  core.setSettings({ maxLiveWorkers: 1 });
  core.addTask({ title: '容量一', acceptanceCriteria: 'require: OK' });
  core.addTask({ title: '容量二', acceptanceCriteria: 'require: OK' });
  core.addTask({ title: '容量三', acceptanceCriteria: 'require: OK' });
  const first = await core.dispatchTaskSpawned({ taskId: 't-001', workerId: 'tech-engineer' });
  assert.equal(first.worker.ok, true);
  assert.equal(first.worker.delivered, true);
  const capped = await core.dispatchTaskSpawned({ taskId: 't-002', workerId: 'tech-engineer' });
  assert.equal(capped.worker.code, 'WORKER_CAP');
  assert.equal(capped.worker.invoked, false);
  assert.equal(core.subagentBackoff.size, 0, '本地预检不进入角色级冷却');
  live.delete(first.worker.sessionId);
  const third = await core.dispatchTaskSpawned({ taskId: 't-003', workerId: 'tech-engineer' });
  assert.equal(third.worker.ok, true, '工位释放后同角色立即可派');
  assert.equal(third.worker.delivered, true);
  assert.equal(state.attempts.length, 2, 'WORKER_CAP 本地预检不触发 agents.create');
});

test('到期重派 sweep：未到期不动；到期按工位串行补派；容量满留队列；开关关闭不动作', async () => {
  const { core, state, live } = makeCore();
  core.setSettings({ maxLiveWorkers: 6 });
  core.addTask({ title: '到期一', acceptanceCriteria: 'require: OK' });
  core.addTask({ title: '到期二', acceptanceCriteria: 'require: OK' });
  const saved = state.actor;
  state.actor = null;
  live.clear();
  let firstRetry;
  try {
    const first = await core.dispatchTaskSpawned({ taskId: 't-001', workerId: 'tech-engineer' });
    const second = await core.dispatchTaskSpawned({ taskId: 't-002', workerId: 'tech-engineer' });
    assert.equal(first.worker.code, 'ASSIGN_FAILED');
    assert.equal(second.worker.code, 'ASSIGN_FAILED');
    firstRetry = first.task.retryNotBefore;
    assert.ok(firstRetry);
  } finally {
    state.actor = saved;
    live.set('router-test', saved);
  }
  // 未到期：即使 autoDispatch 已开也不派。
  core.setSettings({ autoDispatch: true });
  const getTask = (id) => core.listTasks().tasks.find((task) => task.id === id);
  const before = await core.retryCooledTasks();
  assert.equal(before.checked, 0);
  assert.equal(before.redispatched, 0);
  assert.equal(getTask('t-001').status, 'queue');
  // 开关关闭：到期也不动作。
  const realNow = Date.now;
  const target = Date.parse(firstRetry) + 1000;
  try {
    Date.now = () => target;
    core.setSettings({ autoDispatch: false });
    const off = await core.retryCooledTasks();
    assert.deepEqual(off, { checked: 0, redispatched: 0, skipped: 0 });
    core.setSettings({ spawnWorkers: false, autoDispatch: true });
    const noSpawn = await core.retryCooledTasks();
    assert.deepEqual(noSpawn, { checked: 0, redispatched: 0, skipped: 0 });
    core.setSettings({ spawnWorkers: true });
    // 工位只留 1 个：两张到期卡只能先派出一张，另一张留队列。
    core.setSettings({ maxLiveWorkers: 1 });
    const one = await core.retryCooledTasks({ now: target });
    assert.equal(one.redispatched, 1, JSON.stringify(one));
    assert.equal(getTask('t-001').status, 'work');
    assert.equal(getTask('t-002').status, 'queue');
    // 释放工位后下一轮补派第二张。
    const workerSession = getTask('t-001').workerSession;
    live.delete(workerSession);
    const two = await core.retryCooledTasks({ now: target });
    assert.equal(two.redispatched, 1, JSON.stringify(two));
    assert.equal(getTask('t-002').status, 'work');
    assert.match(getTask('t-002').workerSession, /^worker-t-002-/);
  } finally {
    Date.now = realNow;
  }
});

test('到期重派 sweep：宿主刚启动、没有在线父会话时不探测不累计失败；恢复在线父会话后同轮可派', async () => {
  const { core, state, live } = makeCore();
  core.setSettings({ maxLiveWorkers: 6 });
  core.addTask({ title: '启动离线时不空打', acceptanceCriteria: 'require: OK' });
  const saved = state.actor;
  state.actor = null;
  live.clear();
  let first;
  try {
    first = await core.dispatchTaskSpawned({ taskId: 't-001', workerId: 'tech-engineer' });
  } finally {
    state.actor = saved;
    live.set('router-test', saved);
  }
  assert.equal(first.worker.code, 'ASSIGN_FAILED');
  assert.equal(first.task.spawnFailCount, 1);
  core.setSettings({ autoDispatch: true });
  const target = Date.parse(first.task.retryNotBefore) + 1000;
  live.clear();
  state.actor = null;
  try {
    const offline = await core.retryCooledTasks({ now: target });
    assert.deepEqual(offline, { checked: 0, redispatched: 0, skipped: 0 });
    let task = core.listTasks().tasks.find((item) => item.id === 't-001');
    assert.equal(task.status, 'queue');
    assert.equal(task.spawnFailCount, 1, '没有投递父会话时不得累计失败次数');
    assert.equal(core.store.readJournal({ limit: 1000 }).filter((event) => event.type === 'task_dispatched' && event.taskId === 't-001').length, 1);
  } finally {
    state.actor = saved;
    live.set('router-test', saved);
  }
  const realNow = Date.now;
  Date.now = () => target;
  try {
    const online = await core.retryCooledTasks({ now: target });
    assert.equal(online.redispatched, 1, JSON.stringify(online));
    const task = core.listTasks().tasks.find((item) => item.id === 't-001');
    assert.equal(task.status, 'work');
    assert.match(task.workerSession, /^worker-t-001-/);
  } finally {
    Date.now = realNow;
  }
});

test('到期重派 sweep：宿主离线期被恢复回队列、已清掉失败字段的卡只凭 retryNotBefore 也能重派', async () => {
  const { core } = makeCore();
  const task = core.addTask({ title: '恢复后按时重派', acceptanceCriteria: 'require: OK' });
  const due = new Date(Date.now() + 60_000).toISOString();
  core.store.withBoard((board) => {
    const liveTask = board.projects.main.tasks[task.id];
    liveTask.status = 'queue';
    liveTask.retryNotBefore = due;
    liveTask.workerSpawnError = null;
    liveTask.workerAssignError = null;
    liveTask.spawnFailCount = 0;
  });
  core.setSettings({ autoDispatch: true });
  const target = Date.parse(due) + 1000;
  const realNow = Date.now;
  Date.now = () => target;
  try {
    const totals = await core.retryCooledTasks({ now: target });
    assert.equal(totals.redispatched, 1, JSON.stringify(totals));
    const after = core.listTasks().tasks.find((item) => item.id === task.id);
    assert.equal(after.status, 'work');
    assert.match(after.workerSession, /^worker-t-001-/);
  } finally {
    Date.now = realNow;
  }
});
