/**
 * v2.9.4 回归：截图里那种「待人工 + 指派失败 SPAWN_FAILED」的卡不再无路可走。
 *
 * 线上证据（profile.desktop board.json / journal.jsonl）：
 *   - 150 条 SPAWN_FAILED，reason 全是 `subagent limit reached (active child limit: 6)`，
 *     也就是宿主工位满，不是管理者角色坏了；旧版一律写成 SPAWN_FAILED。
 *   - 3 张 human 单的 managerError 还是旧的 SPAWN_FAILED（升级时没清），
 *     面板于是把「等工位」渲染成「指派失败」并只给「转交/人工关闭」。
 *   - retryOversight() 只挑 status='unassigned'，human 单点「重试指派」永远不动。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { ButlerCore } from '../lib/core.js';
import { tmpDir } from './_tmp.mjs';

const CLIENT_PATH = path.resolve(import.meta.dirname, '..', 'lib', 'client.js');

/** 能装 manager 的假宿主；createHook 控制 agents.create 的命运。 */
function makeCore({ createThrows = null } = {}) {
  const root = tmpDir('ab-v294-');
  const core = new ButlerCore({ rootDir: root });
  core.setSettings({ autoDispatch: false, maxLiveWorkers: 4, maxLiveManagers: 4, subagentPolicy: { hostChildLimit: 6 } });
  const live = new Map();
  live.set('router-test', { id: 'router-test' });
  core.useHost({
    agents: {
      currentInitiator: () => ({ id: 'router-test' }),
      get: (id) => live.get(id),
      list: () => [...live.values()],
      create: async ({ sessionId }) => {
        if (createThrows) throw new Error(createThrows);
        live.set(sessionId, { id: sessionId });
        return { agent: { id: sessionId }, dispose: async () => live.delete(sessionId) };
      },
    },
    subagents: { sendMessage: async () => {} },
  });
  return { core, live };
}

function seedOrder(core, patch = {}) {
  const now = new Date().toISOString();
  let created = null;
  core.store.withBoard((board) => {
    const project = Object.values(board.projects)[0];
    if (!project) throw new Error('先 addTask 建项目');
    created = {
      id: patch.id ?? `o-${Math.random().toString(36).slice(2, 8)}`,
      projectId: project.id,
      kind: 'review',
      taskId: 't-foreign',
      status: 'unassigned',
      assigneeRole: 'tech-lead',
      assigneeName: '技术负责人/技术总监',
      assignAttempts: 0,
      retryNotBefore: null,
      managerError: null,
      createdAt: now,
      updatedAt: now,
      ...patch,
    };
    project.oversight = Array.isArray(project.oversight) ? project.oversight : [];
    project.oversight.push(created);
  });
  return created;
}

function readOrder(core, id) {
  return core.oversightList().find((order) => order.id === id);
}

test('v2.9.4：宿主工位满记为 CAPACITY_WAIT，不再一律 SPAWN_FAILED', async () => {
  const { core } = makeCore({ createThrows: 'subagent limit reached (active child limit: 6)' });
  core.addTask({ title: '占位卡', acceptanceCriteria: 'min_bytes: 1' });
  const order = seedOrder(core, { id: 'o-cap' });

  await core.retryOversight({ force: true });
  const after = readOrder(core, 'o-cap');
  assert.equal(after.status, 'unassigned', '容量拒绝要回队列等空位，不是终态');
  assert.equal(after.managerError, 'CAPACITY_WAIT');
  assert.equal(after.capacityWait, true);
  assert.match(String(after.managerDetail), /active child limit: 6/, '宿主原话要留着，面板才能说清为什么');
  assert.ok(Date.parse(after.retryNotBefore) > Date.now() - 1000, '仍然按单退避');
});

test('v2.9.4：派得出去时把容量标记一起清掉，不留旧失败码', async () => {
  const { core } = makeCore();
  core.addTask({ title: '占位卡', acceptanceCriteria: 'min_bytes: 1' });
  seedOrder(core, { id: 'o-ok', managerError: 'CAPACITY_WAIT', managerDetail: 'old', capacityWait: true });

  await core.retryOversight({ force: true });
  const after = readOrder(core, 'o-ok');
  assert.equal(after.status, 'assigned');
  assert.equal(after.managerError, null);
  assert.equal(after.managerDetail, null);
  assert.equal(after.capacityWait, undefined);
});

test('v2.9.4：force 能把「待人工」单拉回派发队列（原来只有转交/关闭两条路）', async () => {
  const { core } = makeCore({ createThrows: 'subagent limit reached (active child limit: 6)' });
  core.addTask({ title: '占位卡', acceptanceCriteria: 'min_bytes: 1' });
  seedOrder(core, { id: 'o-human', status: 'human', managerError: 'SPAWN_FAILED', escalatedReason: '超过处理期限，自动升级' });
  seedOrder(core, { id: 'o-no-role', status: 'human', assigneeRole: null });

  const out = await core.retryOversight({ force: true });
  assert.deepEqual(out.revived, ['o-human'], '只有还带责任角色的交人工单能被复活');
  const revived = readOrder(core, 'o-human');
  assert.equal(revived.assigneeRole, 'tech-lead', '复活不改责任角色');
  assert.equal(revived.managerError, 'CAPACITY_WAIT', '复活后立刻按当下失败原因重算');
  assert.ok((revived.history ?? []).some((entry) => entry.action === 'revived'), '复活要留痕');
  assert.equal(readOrder(core, 'o-no-role').status, 'human', '真没角色的单只能人来看');
});

test('v2.9.4：定期补派（force=false）不碰 human；退避也别被复活绕过', async () => {
  const { core } = makeCore({ createThrows: 'subagent limit reached (active child limit: 6)' });
  core.addTask({ title: '占位卡', acceptanceCriteria: 'min_bytes: 1' });
  seedOrder(core, { id: 'o-human2', status: 'human', managerError: 'SPAWN_FAILED' });
  seedOrder(core, { id: 'o-later', retryNotBefore: new Date(Date.now() + 10 * 60 * 1000).toISOString() });

  const tick = await core.retryOversight();
  assert.deepEqual(tick.revived, [], '没人点按钮就不该复活');
  assert.equal(readOrder(core, 'o-human2').status, 'human');
  assert.equal(tick.attempted, 0, '退避单仍然被跳过');
});

test('v2.9.4：升级/交人工时清掉旧指派错误，原值进 history', async () => {
  const { core } = makeCore();
  core.addTask({ title: '占位卡', acceptanceCriteria: 'min_bytes: 1' });
  // 责任角色在组织表里找不到上级 → 只能交人工。
  seedOrder(core, { id: 'o-esc', status: 'assigned', assigneeRole: 'nobody-role', managerError: 'SPAWN_FAILED', managerDetail: 'subagent limit reached (active child limit: 6)' });

  const out = await core.managerEscalate({ orderId: 'o-esc', reason: '管理者做不了', automatic: true });
  assert.equal(out.status, 'human');
  const after = readOrder(core, 'o-esc');
  assert.equal(after.managerError, null, '交人工后不该再挂着「指派失败」');
  assert.equal(after.managerDetail, null);
  assert.ok((after.history ?? []).some((entry) => entry.action === 'cleared_assign_error' && /SPAWN_FAILED/.test(entry.note)));
});

test('v2.9.4 面板形状：失败码说人话、工位满有单独说明、交人工单有「重试指派」', () => {
  const source = fs.readFileSync(CLIENT_PATH, 'utf8');
  assert.match(source, /const ASSIGN_ERROR_LABELS = \{/, '缺少失败码到中文的映射');
  assert.match(source, /CAPACITY_WAIT: '宿主工位已满'/);
  assert.match(source, /SPAWN_FAILED: '管理者会话没起来'/);
  assert.match(source, /order\.capacityWait\s*\n?\s*\?/, '容量等待要单独成句');
  assert.match(source, /等空位后会自动重试，也可点「重试指派」立即再试/);
  assert.match(source, /order\.status === 'human' && order\.assigneeRole/, '交人工单要给出重试入口');
  assert.match(source, /复活交人工 \$\{revived\} 张/, '重试结果要报复活张数');
  assert.match(source, /待人工 \$\{humanRevivable\.length\} 张可重试/);
});
