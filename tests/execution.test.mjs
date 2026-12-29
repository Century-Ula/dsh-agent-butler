import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { ButlerCore } from '../lib/core.js';
import {
  DEFAULT_LEASE_MINUTES,
  expiredLeases,
  heartbeatLease,
  leaseExpired,
  leaseRemainingMs,
  normalizeLeaseMinutes,
  startLease,
} from '../lib/lease.js';
import { assertMandate, buildMandate, checkMandate, withinScope } from '../lib/mandate.js';
import { DEFAULT_MAX_LIVE_WORKERS, assignmentText, executorCapabilities, spawnWorker, workerSessionId } from '../lib/executor.js';
import { tmpDir } from './_tmp.mjs';

function tmpRoot() {
  return tmpDir('butler-exec-');
}

function makeCore() {
  const root = tmpRoot();
  const core = new ButlerCore({ rootDir: root, defaultProject: 'main' });
  core.setSettings({ autoIngest: false, autoDispatch: false });
  return { core, root };
}

function ageLease(core, taskId, minutes) {
  core.store.withBoard((board) => {
    const task = board.projects.main.tasks[taskId];
    const at = Date.now() - minutes * 60 * 1000;
    task.lease = { ...(task.lease ?? {}), heartbeatAt: new Date(at).toISOString(), expiresAt: new Date(at).toISOString() };
  });
}

// ---------------------------------------------------------------- lease
test('lease：默认 30 分钟，越界值被夹紧，续租会往后推', () => {
  assert.equal(DEFAULT_LEASE_MINUTES, 30);
  assert.equal(normalizeLeaseMinutes(1), 5);
  assert.equal(normalizeLeaseMinutes(99999), 1440);
  assert.equal(normalizeLeaseMinutes('abc'), DEFAULT_LEASE_MINUTES);

  const now = Date.parse('2026-01-01T00:00:00.000Z');
  const lease = startLease({ owner: 'frontend', minutes: 30, at: now });
  assert.equal(lease.expiresAt, '2026-01-01T00:30:00.000Z');
  assert.equal(leaseExpired(lease, now + 60_000), false);
  assert.equal(leaseExpired(lease, now + 31 * 60_000), true);
  assert.equal(leaseRemainingMs(lease, now + 10 * 60_000), 20 * 60 * 1000);

  const again = heartbeatLease(lease, { minutes: 10, at: now + 20 * 60_000 });
  assert.equal(again.expiresAt, '2026-01-01T00:30:00.000Z');
  // 没有 expiresAt 的旧卡视为已过期：宁可回收，也不要它永远占着泳道
  assert.equal(leaseExpired(null), true);
});

test('lease：expiredLeases 只挑 in-flight 且过期的卡', () => {
  const now = Date.now();
  const tasks = [
    { id: 't-1', status: 'work', workerId: 'a', lease: startLease({ minutes: 5, at: now - 60 * 60 * 1000 }), workerSession: 'worker-t-1-x' },
    { id: 't-2', status: 'work', workerId: 'b', lease: startLease({ minutes: 60, at: now }) },
    { id: 't-3', status: 'done', lease: startLease({ minutes: 5, at: now - 60 * 60 * 1000 }) },
  ];
  const stale = expiredLeases(tasks, now);
  assert.deepEqual(stale.map((item) => item.taskId), ['t-1']);
  assert.equal(stale[0].workerSession, 'worker-t-1-x');
});

// ---------------------------------------------------------------- mandate
test('mandate：范围覆盖目录与精确文件，空范围不限制', () => {
  assert.equal(withinScope('src', 'src/hero.jsx'), true);
  assert.equal(withinScope('src/', 'src/hero.jsx'), true);
  assert.equal(withinScope('src/hero.jsx', 'src/hero.jsx'), true);
  assert.equal(withinScope('src', 'src2/hero.jsx'), false);
  assert.equal(withinScope('src', 'docs/readme.md'), false);

  const mandate = buildMandate({ scope: ['src/', 'package.json'], requestedBy: 'frontend', sessionId: 's-1' });
  assert.equal(mandate.scoped, true);
  assert.equal(mandate.scope.length, 2);
  assert.equal(checkMandate(mandate, ['src/a.js', 'package.json']).ok, true);
  assert.deepEqual(checkMandate(mandate, ['out/a.js']).violations, ['out/a.js']);
  assert.equal(checkMandate(buildMandate({ scope: [] }), ['任意/文件']).ok, true);

  assert.throws(() => assertMandate(mandate, ['out/a.js']), (error) => error.code === 'OUTSIDE_MANDATE');
  assert.throws(
    () => assertMandate(buildMandate({ scope: ['src'], hours: 1, at: Date.now() - 2 * 3600 * 1000 }), ['src/a.js']),
    (error) => error.code === 'MANDATE_EXPIRED',
  );
});

// ---------------------------------------------------------------- executor
test('executor：派活消息只装目标+验收+文件，不带任何历史', () => {
  const text = assignmentText({
    task: { id: 't-9', title: '给登录页加暗黑模式', desc: '只改样式', acceptance: 'require: 暗黑\nforbid: 硬编码色值' },
    project: 'main',
    root: '/repo',
    targetFiles: ['src/hero.jsx'],
  });
  assert.match(text, /t-9/);
  assert.match(text, /给登录页加暗黑模式/);
  assert.match(text, /require: 暗黑/);
  assert.match(text, /src\/hero\.jsx/);
  assert.match(text, /butler_heartbeat|butler_submit_artifact|butler_log_event/);
  // 没有历史字段：这个函数连入参都不接受 messages/history
  assert.equal(assignmentText({ task: { id: 'x', title: 'y', acceptance: '' } }).includes('历史'), false);
});

test('executor：没有 agents 服务时如实回 NO_AGENTS_SERVICE，不抛', async () => {
  const { core } = makeCore();
  const result = await spawnWorker({ ctx: {}, core, task: { id: 't-1', title: 'x', acceptance: 'require: y' } });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'NO_AGENTS_SERVICE');
  assert.equal(executorCapabilities({}).canCreate, false);
});

test('executor：创建会话并投递派活，超过并发上限则拒开', async () => {
  const { core } = makeCore();
  const created = [];
  const sent = [];
  const parent = { id: 'router-1' };
  const ctx = {
    agents: {
      currentInitiator: () => parent,
      get: (id) => (id === 'router-1' ? parent : undefined),
      list: () => created.map((id) => ({ id })),
      create: async ({ sessionId, meta }) => {
        created.push(sessionId);
        assert.equal(meta.cwd, core.root);
        assert.equal(meta.parentSession, 'router-1');
        assert.equal(meta.origin, 'subagent');
        return { agent: { id: sessionId }, dispose: async () => {} };
      },
    },
    subagents: {
      sendMessage: async (sender, targetId, blocks) => {
        sent.push({ sender: sender.id, targetId, text: blocks[0].text });
      },
    },
  };

  const task = { id: 't-3', title: '写落地页', acceptance: 'require: hero', projectId: 'main' };
  const ok = await spawnWorker({ ctx, core, task, targetFiles: ['src/hero.jsx'] });
  assert.equal(ok.ok, true);
  assert.equal(ok.delivered, true);
  assert.equal(created.length, 1);
  assert.match(created[0], /^worker-t-3-[a-z0-9]{6}$/);
  assert.equal(sent[0].targetId, created[0]);
  assert.match(sent[0].text, /写落地页/);

  // 上限：默认 3，塞满后第 4 个被拒
  while (created.length < DEFAULT_MAX_LIVE_WORKERS) created.push(workerSessionId('filler'));
  const capped = await spawnWorker({ ctx, core, task: { id: 't-4', title: 'x', acceptance: 'require: y' } });
  assert.equal(capped.ok, false);
  assert.equal(capped.code, 'WORKER_CAP');
});

test('executor：自动入箱无 initiator 时用在线来源会话作父会话派发', async () => {
  const { core, root } = makeCore();
  try {
    const live = { id: 'session-live-origin' };
    fs.writeFileSync(
      path.join(core.store.base, 'router.json'),
      JSON.stringify({ id: 'worker-old-offline', at: '2026-12-22T16:49:06.960Z', source: 'tool:butler_heartbeat' }),
    );
    const activations = [];
    core.setSettings({ autoIngest: true, autoDispatch: true, spawnWorkers: true, maxLiveWorkers: 6 });
    core.useHost({
      agents: {
        currentInitiator: () => undefined,
        get: (id) => (id === live.id ? live : undefined),
        list: () => [],
        create: async ({ sessionId }) => ({ agent: { id: sessionId }, dispose: async () => {} }),
      },
      subagents: {
        getProvider: () => ({ name: 'spawn' }),
        startActivation: async (spec) => {
          activations.push(spec);
          return { childId: spec.childId, dispose: async () => {} };
        },
        sendMessage: async () => {},
      },
    });
    const captured = core.captureRequest({ text: '请修复登录页面样式问题', sessionId: live.id, agentId: live.id, source: 'inbox' });
    assert.equal(captured.captured, true);
    assert.equal(captured.auto?.ran, true);
    const taskId = captured.auto.taskIds[0];
    let task;
    for (let i = 0; i < 100; i += 1) {
      task = core.listTasks({}).tasks.find((item) => item.id === taskId);
      if (task?.workerSession || task?.workerSpawnError) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(activations.length, 1);
    assert.equal(activations[0].parent, live);
    assert.equal(task.status, 'work');
    assert.match(task.workerSession, /^worker-/);
    assert.equal(task.workerSpawnError, null);
    assert.equal(task.workerAssignError, null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- core 集成
test('核心：派发写入租约与授权范围，越界目标被拒', () => {
  const { core, root } = makeCore();
  try {
    const task = core.addTask({ title: '改 hero', acceptance: 'require: x' });
    assert.throws(
      () => core.dispatchTask({ taskId: task.id, workerId: 'tech-engineer', targetFiles: ['src/hero.jsx'], scope: ['docs/'] }),
      (error) => error.code === 'OUTSIDE_MANDATE',
    );
    const dispatched = core.dispatchTask({ taskId: task.id, workerId: 'tech-engineer', targetFiles: ['src/hero.jsx'], scope: ['src/'] });
    assert.equal(dispatched.task.status, 'work');
    assert.equal(dispatched.task.mandate.scoped, true);
    assert.deepEqual(dispatched.task.mandate.scope, ['src/']);
    assert.ok(dispatched.task.lease.expiresAt);
    assert.equal(dispatched.task.leaseExpired, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('核心：心跳推迟租约，过期后 reclaimStale 收回并释放锁', async () => {
  const { core, root } = makeCore();
  try {
    const task = core.addTask({ title: '长任务', acceptance: 'require: x' });
    core.dispatchTask({ taskId: task.id, workerId: 'tech-engineer', targetFiles: ['src/a.js'] });
    const before = core.listTasks({ status: 'work' }).tasks[0].lease.expiresAt;

    const beat = core.heartbeat({ taskId: task.id });
    assert.ok(Date.parse(beat.task.lease.expiresAt) >= Date.parse(before));

    // 未过期：不回收
    const fresh = await core.reclaimStale({});
    assert.equal(fresh.count, 0);

    // 伪造过期
    ageLease(core, task.id, 120);
    const preview = await core.reclaimStale({ dryRun: true });
    assert.equal(preview.count, 1);
    assert.equal(core.listTasks({ status: 'work' }).count, 1, 'dry_run 不能动板子');

    const reclaimed = await core.reclaimStale({});
    assert.equal(reclaimed.reclaimed.length, 1);
    assert.equal(reclaimed.reclaimed[0].task.status, 'queue');
    assert.equal(reclaimed.reclaimed[0].task.workerId, null);
    assert.equal(reclaimed.reclaimed[0].task.lastWorkerId, 'tech-engineer');
    assert.equal(reclaimed.reclaimed[0].freedLocks.length, 1);
    assert.equal(core.boardSnapshot().locks.length, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('核心：dispatchTaskSpawned 把执行体会话写回卡片', async () => {
  const { core, root } = makeCore();
  try {
    const sessions = [];
    core.useHost({
      agents: {
        currentInitiator: () => ({ id: 'router-x' }),
        get: (id) => (id === 'router-x' ? { id } : undefined),
        list: () => sessions.map((id) => ({ id })),
        create: async ({ sessionId }) => {
          sessions.push(sessionId);
          return { agent: { id: sessionId }, dispose: async () => {} };
        },
      },
      subagents: { sendMessage: async () => {} },
    });
    const task = core.addTask({ title: '带执行体', acceptance: 'require: x' });
    const result = await core.dispatchTaskSpawned({ taskId: task.id, workerId: 'tech-engineer', targetFiles: [] });
    assert.equal(result.worker.ok, true);
    assert.equal(result.worker.delivered, true);
    assert.match(result.task.workerSession, /^worker-/);
    assert.equal(result.task.workerSpawnError, null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('核心：巡查把租约过期报成 lease_expired', async () => {
  const { core, root } = makeCore();
  try {
    const task = core.addTask({ title: '租约过期', acceptance: 'require: x' });
    core.dispatchTask({ taskId: task.id, workerId: 'tech-engineer', targetFiles: [] });
    ageLease(core, task.id, 90);
    const report = core.watchdog();
    const finding = report.findings.find((item) => item.kind === 'lease_expired' && item.taskId === task.id);
    assert.ok(finding, '应报 lease_expired');
    assert.equal(finding.severity, 'error');
    assert.match(finding.hint, /上游管理者/);
    assert.match(finding.hint, /Router 不回收/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
