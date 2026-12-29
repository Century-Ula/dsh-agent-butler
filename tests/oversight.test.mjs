import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { ButlerCore } from '../lib/core.js';
import { reviewerFor } from '../lib/oversight.js';
import { tmpDir } from './_tmp.mjs';

function writeArtifact(root, rel, content) {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, 'utf8');
  return rel;
}

/** 模拟宿主：Router 发起提交，宿主拉起独立 manager 会话；测试可切换为绑定管理者。 */
function makeCore() {
  const root = tmpDir('ab-oversight-');
  const core = new ButlerCore({ rootDir: root });
  core.setSettings({ autoDispatch: false, maxLiveWorkers: 8 });
  const router = { id: 'router-test' };
  const live = new Map([[router.id, router]]);
  let actor = router;
  core.useHost({
    agents: {
      currentInitiator: () => actor,
      get: (id) => live.get(id),
      list: () => [...live.values()],
      create: async ({ sessionId }) => {
        const agent = { id: sessionId };
        live.set(sessionId, agent);
        return { agent, dispose: async () => live.delete(sessionId) };
      },
    },
    subagents: { sendMessage: async () => {} },
  });
  return {
    root,
    core,
    asRouter() {
      actor = router;
    },
    async waitForManager(orderId) {
      for (let i = 0; i < 300; i += 1) {
        const order = core.oversightList().find((entry) => entry.id === orderId);
        if (order?.managerSession) {
          actor = live.get(order.managerSession) ?? { id: order.managerSession };
          return order;
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      throw new Error(`监督单 ${orderId} 没有拉起 manager 会话`);
    },
  };
}

function expireLease(core, taskId) {
  core.store.withBoard((board) => {
    const task = board.projects.main.tasks[taskId];
    task.lease.expiresAt = new Date(Date.now() - 60000).toISOString();
  });
}

test('监督：零可机判规则时管理者不能通过，空反馈被拒，驳回后释放锁并自动重派', async () => {
  const { root, core, asRouter, waitForManager } = makeCore();
  core.addTask({ title: '没有机器规则的交付', acceptanceCriteria: '只写说明，不做机器校验' });
  core.dispatchTask({ taskId: 't-001', workerId: 'tech-engineer', targetFiles: ['src/a.js'] });
  const submitted = core.submitArtifact({
    taskId: 't-001',
    artUrl: writeArtifact(root, 'out/a.txt', '说明文档'),
    summary: '已交付',
    selfCheckResult: '自检完成',
  });
  assert.equal(submitted.task.status, 'review');
  assert.equal(submitted.autoApproved, false);
  const orderId = submitted.task.reviewAssignment.id;
  await waitForManager(orderId);

  await assert.rejects(
    () => core.managerDecision({ orderId, decision: 'approve' }),
    (error) => error.code === 'MANAGER_GATE_FAILED',
  );
  assert.equal(core.listTasks().tasks.find((task) => task.id === 't-001').status, 'review');
  await assert.rejects(
    () => core.managerDecision({ orderId, decision: 'reject', feedback: '  ' }),
    (error) => error.code === 'FEEDBACK_REQUIRED',
  );
  const rejected = await core.managerDecision({ orderId, decision: 'reject', feedback: '请补上可机判的验收说明' });
  assert.equal(rejected.decision, 'reject');
  assert.equal(core.oversightList().find((order) => order.id === orderId).status, 'closed');
  const task = core.listTasks().tasks.find((entry) => entry.id === 't-001');
  assert.equal(task.status, 'work');
  assert.equal(task.attempt, 2, '驳回后必须自动重派原执行角色');
  assert.match(task.lastFeedback, /可机判/);
  const locks = core.listLocks();
  assert.equal(locks.filter((lock) => lock.taskId === 't-001').length, 1, '旧锁释放后，自动重派按原目标文件重新加了一把新锁');
  assert.equal(locks.find((lock) => lock.taskId === 't-001').resource, 'src/a.js');
  asRouter();
});

test('监督：非绑定会话不能终审或上报；上级管理者接手，顶层则交人工', async () => {
  const { root, core, waitForManager } = makeCore();
  core.setRole({ id: 'qa.worker', name: 'QA专员', parentId: 'qa.lead', departmentId: 'tech-center', agentClass: 'tech-engineer', duties: ['work'], dispatchable: true, enabled: true, capacity: 2 });
  core.setRole({ id: 'qa.lead', name: 'QA主管', parentId: null, duties: ['review', 'patrol'], enabled: true, capacity: 2 });
  core.addTask({ title: '自定义管理链交付', acceptanceCriteria: 'require: ok' });
  core.dispatchTask({ taskId: 't-001', workerId: 'qa.worker' });
  const submitted = core.submitArtifact({
    taskId: 't-001',
    artUrl: writeArtifact(root, 'out/ok.txt', 'ok'),
    summary: 'ok',
    selfCheckResult: 'ok',
  });
  const orderId = submitted.task.reviewAssignment.id;
  assert.equal(submitted.task.reviewAssignment.reviewerRole, 'qa.lead');
  await waitForManager(orderId);

  await assert.rejects(
    () => core.managerDecision({ orderId, decision: 'approve', actorSessionId: 'imposter' }),
    (error) => error.code === 'NOT_ASSIGNED_MANAGER',
  );
  await assert.rejects(
    () => core.managerEscalate({ orderId, reason: '越权', actorSessionId: 'imposter' }),
    (error) => error.code === 'NOT_ASSIGNED_MANAGER',
  );
  const escalated = await core.managerEscalate({ orderId, reason: '边界拿不准，请人工确认' });
  assert.equal(escalated.status, 'human');
  assert.equal(escalated.escalatedTo, null);
  const order = core.oversightList().find((entry) => entry.id === orderId);
  assert.equal(order.status, 'human');
  assert.match(order.escalatedReason, /人工确认/);
});

test('巡查：租约过期生成处置单，仅绑定管理者可催办、延期一次并复核关闭', async () => {
  const { core, waitForManager } = makeCore();
  core.addTask({ title: '长任务', acceptanceCriteria: 'require: ok' });
  core.dispatchTask({ taskId: 't-001', workerId: 'tech-engineer', targetFiles: ['src/long.js'] });
  expireLease(core, 't-001');
  const report = await core.runPatrol();
  assert.ok(report.findings.some((finding) => finding.kind === 'lease_expired' && finding.taskId === 't-001'));
  const order = core.oversightList().find((entry) => entry.kind === 'patrol' && entry.taskId === 't-001' && entry.findingKind === 'lease_expired');
  assert.ok(order, '必须生成租约过期处置单');
  assert.equal(order.assigneeRole, 'tech-lead', '技术工程师的任务问题归直接上游技术负责人');
  await waitForManager(order.id);

  await assert.rejects(
    () => core.managerPatrol({ orderId: order.id, action: 'nudge', actorSessionId: 'imposter' }),
    (error) => error.code === 'NOT_ASSIGNED_MANAGER',
  );
  const nudged = await core.managerPatrol({ orderId: order.id, action: 'nudge', reason: '请尽快续租' });
  assert.equal(nudged.ok, true);
  await assert.rejects(
    () => core.managerPatrol({ orderId: order.id, action: 'resolve', reason: '想直接关掉' }),
    (error) => error.code === 'CONDITION_REMAINS',
  );
  const extended = await core.managerPatrol({ orderId: order.id, action: 'extend', minutes: 999, reason: '多给一点时间' });
  assert.equal(extended.minutes, 30, '延期不得超过默认租约时长');
  assert.ok(Date.parse(core.listTasks().tasks.find((task) => task.id === 't-001').lease.expiresAt) > Date.now());
  await assert.rejects(
    () => core.managerPatrol({ orderId: order.id, action: 'extend', minutes: 5 }),
    (error) => error.code === 'EXTEND_USED',
  );
  const resolved = await core.managerPatrol({ orderId: order.id, action: 'resolve', reason: '续租后问题消失' });
  assert.equal(resolved.status, 'resolved');
  const actions = core.oversightList().find((entry) => entry.id === order.id).actions.map((item) => item.action);
  assert.deepEqual(actions, ['nudge', 'extend', 'resolve']);
});

test('巡查：管理者回收过期租约并释放锁；可调整管辖子树容量 ±1，越权被拒', async () => {
  const { core, waitForManager } = makeCore();
  core.setRole({ id: 'qa.worker', name: 'QA专员', parentId: 'qa.lead', departmentId: 'tech-center', agentClass: 'tech-engineer', duties: ['work'], dispatchable: true, enabled: true, capacity: 2, kinds: ['code'] });
  core.setRole({ id: 'qa.lead', name: 'QA主管', parentId: 'tech-lead', agentClass: 'tech-lead', duties: ['review', 'patrol'], enabled: true, capacity: 2 });
  core.addTask({ title: '过期任务', acceptanceCriteria: 'require: ok' });
  core.dispatchTask({ taskId: 't-001', workerId: 'qa.worker', targetFiles: ['src/old.js'] });
  expireLease(core, 't-001');
  await core.runPatrol();
  const order = core.oversightList().find((entry) => entry.kind === 'patrol' && entry.taskId === 't-001' && entry.findingKind === 'lease_expired');
  await waitForManager(order.id);

  await assert.rejects(
    () => core.managerPatrol({ orderId: order.id, action: 'adjust_capacity', roleId: 'admin-frontdesk', delta: 1 }),
    (error) => error.code === 'OUT_OF_SCOPE',
  );
  const adjusted = await core.managerPatrol({ orderId: order.id, action: 'adjust_capacity', roleId: 'qa.worker', delta: 99 });
  assert.equal(adjusted.from, 2);
  assert.equal(adjusted.to, 3, '容量每次最多调 ±1');
  const reclaimed = await core.managerPatrol({ orderId: order.id, action: 'reclaim', reason: '执行体失联' });
  assert.equal(reclaimed.reclaimed, 1);
  const task = core.listTasks().tasks.find((entry) => entry.id === 't-001');
  assert.equal(task.status, 'queue');
  assert.equal(core.listLocks().some((lock) => lock.taskId === 't-001'), false);
});

test('监督：到期自动沿汇报链升级；结束决议关闭监督单', async () => {
  const { root, core } = makeCore();
  core.setRole({ id: 'qa.worker', name: 'QA专员', parentId: 'qa.lead', departmentId: 'tech-center', agentClass: 'tech-engineer', duties: ['work'], dispatchable: true, enabled: true, capacity: 2, kinds: ['code'] });
  core.setRole({ id: 'qa.lead', name: 'QA主管', parentId: 'tech-lead', agentClass: 'tech-lead', duties: ['review', 'patrol'], enabled: true, capacity: 2 });
  core.addTask({ title: '待升级交付', acceptanceCriteria: 'require: ok' });
  core.dispatchTask({ taskId: 't-001', workerId: 'qa.worker' });
  const submitted = core.submitArtifact({
    taskId: 't-001',
    artUrl: writeArtifact(root, 'out/ok.txt', 'ok'),
    summary: 'ok',
    selfCheckResult: 'ok',
  });
  const orderId = submitted.task.reviewAssignment.id;
  // 不等待异步管理者派单，直接模拟已到期：到期升级由系统发起，不依赖当前调用者。
  const first = await core.escalateDueOversight({ now: Date.now() + 3600000 });
  assert.ok(first.checked >= 1);
  const escalatedOrder = core.oversightList().find((entry) => entry.id === orderId);
  assert.equal(escalatedOrder.status, 'escalated');
  assert.ok(escalatedOrder.escalatedTo, '应生成给直属上级的新监督单');
  const next = core.oversightList().find((entry) => entry.id === escalatedOrder.escalatedTo);
  assert.notEqual(next.assigneeRole, escalatedOrder.assigneeRole);
  assert.equal(next.escalatedFrom, orderId);
});

test('组织：唯一精简模板生效，自定义职位字段落库，停用管理者由上级接管', () => {
  const { core } = makeCore();
  const lean = core.roster();
  assert.equal(lean.templateId, 'lean');
  assert.equal(lean.departments.length, 2);
  assert.equal(lean.positions.length, 5);
  assert.equal(lean.roles.length, 2);
  // 旧的 enterprise / simple 切换入口一律收敛回同一套精简组织，不恢复旧部门。
  for (const templateId of ['enterprise', 'simple']) {
    const applied = core.applyOrgTemplate({ templateId });
    assert.equal(applied.templateId, 'lean');
    assert.equal(applied.departments.length, 2);
    assert.equal(applied.positions, 5);
    assert.equal(applied.roster.positions.length, 5);
    assert.equal(applied.roles.length, 2);
  }
  core.setRole({
    id: 'qa.worker',
    name: 'QA专员',
    parentId: 'qa.lead',
    departmentId: 'tech-center',
    agentClass: 'tech-engineer',
    duties: ['work'],
    dispatchable: true,
    enabled: true,
    capacity: 1,
    kinds: ['code'],
  });
  core.setRole({ id: 'qa.lead', name: 'QA主管', parentId: 'tech-lead', agentClass: 'tech-lead', duties: ['review', 'patrol'], enabled: true, capacity: 1 });
  let roster = core.roster();
  const worker = roster.positions.find((position) => position.id === 'qa.worker');
  assert.equal(worker.parentId, 'qa.lead');
  assert.equal(worker.dispatchable, true);
  assert.deepEqual(roster.positions.find((position) => position.id === 'qa.lead').duties, ['review', 'patrol']);
  assert.deepEqual(reviewerFor(roster, { workerId: 'qa.worker' }), { id: 'qa.lead', name: 'QA主管' });

  core.setRole({ id: 'qa.lead', enabled: false });
  roster = core.roster();
  assert.deepEqual(reviewerFor(roster, { workerId: 'qa.worker' }), { id: 'tech-lead', name: '技术负责人/技术总监' });
});
