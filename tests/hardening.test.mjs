import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { ButlerCore } from '../lib/core.js';
import { acquireLock, lockKey, pruneLocks } from '../lib/locks.js';
import { registerButlerRoutes } from '../lib/routes.js';
import { BoardStore, JOURNAL_MAX_BYTES } from '../lib/store.js';
import { tmpDir } from './_tmp.mjs';

/**
 * v2.2.0 hardening cover — the failures the审查报告 found in production but the
 * old suite could not see, because every fixture used a plain-object ctx that
 * silently tolerated missing services:
 *
 *   1. P0-1  inject 未声明 → 37/37 生产派发死在 `cannot get property "agents" without inject`
 *   2. P0-2  申请失败后卡留在 work，30 分钟后被回收并立刻重派 → 无限抖动环
 *   3. P1-1  执行体只断链不销毁 → 孤儿会话永久占满并发名额
 *   4. P1-2  锁镜像 .locks/*.lock 只增不减
 *   5. P1-3  心跳不校验归属，谁都能给任意卡续租
 *   6. P1-4  journal 无界增长、board 轮询无 ETag
 */

const roots = [];

function tmpRoot() {
  const root = tmpDir('butler-harden-');
  roots.push(root);
  return root;
}

// P2-6：老用例把 9+ 个 butler-* 目录留在了系统 Temp，这里统一收尾。
test.after(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function makeCore() {
  const root = tmpRoot();
  const core = new ButlerCore({ rootDir: root, defaultProject: 'main' });
  core.setSettings({ autoIngest: false, autoDispatch: false });
  return { core, root };
}

/** 一个「属性访问会抛 inject 错误」的宿主：只有 ctx.get() 是合法的可选访问路径。 */
function strictHost({ create, list = () => [], initiator = null, sendMessage = async () => {} } = {}) {
  const agents = {
    currentInitiator: () => initiator,
    get: (id) => (initiator && id === initiator.id ? initiator : undefined),
    list,
    create,
  };
  const subagents = { sendMessage };
  return new Proxy(Object.create(null), {
    get(_target, key) {
      if (key === 'get') return (name) => (name === 'agents' ? agents : name === 'subagents' ? subagents : undefined);
      if (key === 'then') return undefined;
      throw new Error(`cannot get property "${String(key)}" without inject`);
    },
  });
}

function goodHost(sessions = []) {
  const router = { id: 'router-h' };
  return {
    agents: {
      currentInitiator: () => router,
      get: (id) => (id === router.id ? router : undefined),
      list: () => sessions.map((id) => ({ id })),
      create: async ({ sessionId }) => {
        sessions.push(sessionId);
        return { agent: { id: sessionId }, dispose: async () => {} };
      },
    },
    subagents: { sendMessage: async () => {} },
  };
}

function badHost() {
  const router = { id: 'router-bad' };
  return {
    agents: {
      currentInitiator: () => router,
      get: () => undefined,
      list: () => [],
      create: async () => {
        throw new Error('cannot get property "agents" without inject');
      },
    },
    subagents: { sendMessage: async () => {} },
  };
}

function ageLease(core, taskId, minutes) {
  core.store.withBoard((board) => {
    const task = board.projects.main.tasks[taskId];
    const at = Date.now() - minutes * 60 * 1000;
    task.lease = { ...(task.lease ?? {}), heartbeatAt: new Date(at).toISOString(), expiresAt: new Date(at).toISOString() };
  });
}

// ------------------------------------------------------------ P0-1 inject
test('P0-1：宿主只允许 ctx.get() 时，派发仍能真的开出执行体（inject 回归）', async () => {
  const { core, root } = makeCore();
  try {
    const sessions = [];
    const router = { id: 'router-strict' };
    core.useHost(
      strictHost({
        initiator: router,
        list: () => sessions.map((id) => ({ id })),
        create: async ({ sessionId }) => {
          sessions.push(sessionId);
          return { agent: { id: sessionId }, dispose: async () => {} };
        },
      }),
    );
    const task = core.addTask({ title: '严格宿主', acceptance: 'require: x' });
    const result = await core.dispatchTaskSpawned({ taskId: task.id, workerId: 'tech-engineer', targetFiles: [] });
    assert.equal(result.worker.ok, true, '不允许退化成 SPAWN_THREW');
    assert.equal(result.worker.delivered, true);
    assert.match(result.task.workerSession, /^worker-/);
    assert.equal(result.task.workerSpawnError, null);
    assert.equal(core.executorStatus().available, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('P0-1：宿主没有 agents 时 executorStatus 如实报不可用，不假装能派发', () => {
  const { core, root } = makeCore();
  try {
    core.useHost({});
    const status = core.executorStatus();
    assert.equal(status.available, false);
    assert.match(String(status.reason), /agents/);
    core.useHost(goodHost());
    assert.equal(core.executorStatus().available, true);
    core.setSettings({ spawnWorkers: false });
    assert.equal(core.executorStatus().available, false);
    assert.match(String(core.executorStatus().reason), /spawnWorkers/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ------------------------------------------------------- P0-2 抖动环抑制
test('P0-2：申请失败回 queue + 退避，连续两次失败进入 spawn_blocked 并停止自动重派', async () => {
  const { core, root } = makeCore();
  try {
    core.useHost(badHost());
    const task = core.addTask({ title: '坏宿主上的卡', acceptance: 'require: x' });

    const first = await core.dispatchTaskSpawned({ taskId: task.id, workerId: 'tech-engineer', targetFiles: [] });
    assert.equal(first.worker.ok, false);
    assert.equal(first.worker.action, 'failed');
    // 关键：失败后不能留在 work 里空转租约
    assert.equal(first.task.status, 'queue');
    assert.equal(first.task.workerId, null);
    assert.equal(first.task.lease, null);
    assert.equal(first.task.spawnFailCount, 1);
    assert.ok(first.task.retryNotBefore, '第一次失败应写退避截止时间');

    // 退避窗口内重派被拒，且不会产生新的 task_dispatched
    const before = core.readJournal({ limit: 500 }).filter((entry) => entry.type === 'task_dispatched').length;
    assert.throws(
      () => core.dispatchTask({ taskId: task.id, workerId: 'tech-engineer' }),
      (error) => error.code === 'RETRY_BACKOFF',
    );
    const after = core.readJournal({ limit: 500 }).filter((entry) => entry.type === 'task_dispatched').length;
    assert.equal(after, before);

    // 第二次失败 → spawn_blocked
    const second = await core.dispatchTaskSpawned({ taskId: task.id, workerId: 'tech-engineer', force: true });
    assert.equal(second.worker.action, 'blocked');
    assert.equal(second.task.status, 'queue');
    assert.equal(second.task.spawnBlocked, true);
    assert.equal(second.task.spawnFailCount, 2);

    // 阻断后即使不再退避也拒绝自动重派
    core.store.withBoard((board) => {
      delete board.projects.main.tasks[task.id].retryNotBefore;
    });
    assert.throws(
      () => core.dispatchTask({ taskId: task.id, workerId: 'tech-engineer' }),
      (error) => error.code === 'SPAWN_BLOCKED',
    );

    // 人工解除（force）→ 宿主修好后恢复
    core.useHost(goodHost());
    const forced = await core.dispatchTaskSpawned({ taskId: task.id, workerId: 'tech-engineer', force: true });
    assert.equal(forced.worker.ok, true);
    assert.equal(forced.task.status, 'work');
    assert.equal(forced.task.spawnBlocked, false);
    assert.equal(forced.task.spawnFailCount, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('P0-2：reclaimStale 跳过 spawn_blocked 的卡，不再把它拉回重派环', async () => {
  const { core, root } = makeCore();
  try {
    const task = core.addTask({ title: '阻断卡', acceptance: 'require: x' });
    core.dispatchTask({ taskId: task.id, workerId: 'tech-engineer', targetFiles: [] });
    core.store.withBoard((board) => {
      const live = board.projects.main.tasks[task.id];
      live.spawnBlocked = true;
      live.spawnBlockedAt = new Date().toISOString();
      live.spawnFailCount = 2;
    });
    ageLease(core, task.id, 120);

    const preview = await core.reclaimStale({ dryRun: true });
    assert.equal(preview.count, 0, '阻断卡不计入待回收');
    assert.equal(preview.skipped.length, 1);
    assert.equal(preview.skipped[0].code, 'SPAWN_BLOCKED');
    assert.equal(core.listTasks({ status: 'work' }).count, 1, 'dry_run 不动板子');

    const real = await core.reclaimStale({ redispatch: true });
    assert.equal(real.reclaimed.length, 0);
    assert.equal(real.skipped[0].code, 'SPAWN_BLOCKED');
    assert.equal(core.listTasks({ status: 'work' }).count, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// --------------------------------------------------------- P1-1 销毁执行体
test('P1-1：回收/驳回/取消时销毁执行体，孤儿不占并发名额', async () => {
  const { core, root } = makeCore();
  try {
    const disposed = [];
    const sessions = [];
    const router = { id: 'router-d' };
    core.useHost({
      agents: {
        currentInitiator: () => router,
        get: (id) => (id === router.id ? router : undefined),
        list: () => sessions.map((id) => ({ id })),
        create: async ({ sessionId }) => {
          sessions.push(sessionId);
          return {
            agent: { id: sessionId },
            dispose: async () => {
              disposed.push(sessionId);
              const at = sessions.indexOf(sessionId);
              if (at >= 0) sessions.splice(at, 1);
            },
          };
        },
      },
      subagents: { sendMessage: async () => {} },
    });

    const task = core.addTask({ title: '会被回收', acceptance: 'require: x' });
    const dispatched = await core.dispatchTaskSpawned({ taskId: task.id, workerId: 'tech-engineer', targetFiles: [] });
    assert.equal(dispatched.worker.delivered, true);
    const sessionId = dispatched.task.workerSession;
    assert.equal(core.executorStatus().liveWorkers, 1);

    ageLease(core, task.id, 120);
    await core.reclaimStale({});
    assert.deepEqual(disposed, [sessionId], '回收前必须销毁执行体');
    assert.equal(core.executorStatus().liveWorkers, 0, '孤儿不再计入活着');

    // 连续 4 次「派发→回收」不该把名额耗光（上限 3）
    for (let i = 0; i < 4; i += 1) {
      const next = core.addTask({ title: `循环 ${i}`, acceptance: 'require: x' });
      const out = await core.dispatchTaskSpawned({ taskId: next.id, workerId: 'tech-engineer', targetFiles: [], force: true });
      assert.equal(out.worker.ok, true, `第 ${i + 1} 次派发不应被 WORKER_CAP 拒`);
      ageLease(core, next.id, 120);
      await core.reclaimStale({});
    }
    assert.equal(core.executorStatus().liveWorkers, 0);
    assert.equal(core.executorStatus().orphans, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// --------------------------------------------------------- P1-2 锁镜像清理
test('P1-2：pruneLocks 同步删除 .locks 镜像，并清掉孤儿文件', () => {
  const root = tmpRoot();
  try {
    const store = new BoardStore(root);
    const board = { locks: {} };
    acquireLock(board, store, { resourcePath: 'src/a.js', agentId: 'w1', ttlMs: 1000 });
    const mirrors = () => fs.readdirSync(store.locksDir).filter((name) => name.endsWith('.lock'));
    assert.equal(mirrors().length, 1);

    // 制造一个 board 里已没有条目的孤儿镜像（v2.1.0 就是这么积存 20 个的）
    fs.writeFileSync(path.join(store.locksDir, 'deadbeef.lock'), '{}\n', 'utf8');

    board.locks[lockKey('src/a.js')].expiresAt = Date.now() - 1;
    const removed = pruneLocks(board, store);
    assert.deepEqual(removed, ['src/a.js']);
    assert.deepEqual(board.locks, {});
    assert.deepEqual(mirrors(), [], '过期条目与孤儿镜像都应被删掉');

    // 向后兼容：只传 (board, at) 时仍是纯函数，不碰磁盘
    const pure = { locks: { [lockKey('x')]: { resource: 'x', agentId: 'a', expiresAt: 1 } } };
    assert.deepEqual(pruneLocks(pure, Date.now()), ['x']);
    assert.deepEqual(pure.locks, {});
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------ P1-3 心跳归属
test('P1-3：非 owner 心跳被拒（NOT_LEASE_OWNER），owner 与人工续租放行', () => {
  const { core, root } = makeCore();
  try {
    const task = core.addTask({ title: '心跳归属', acceptance: 'require: x' });
    core.dispatchTask({ taskId: task.id, workerId: 'tech-engineer', targetFiles: [] });
    core.store.withBoard((board) => {
      board.projects.main.tasks[task.id].workerSession = 'worker-t-x-abc123';
    });

    assert.throws(
      () => core.heartbeat({ taskId: task.id, workerSession: 'worker-t-x-other' }),
      (error) => error.code === 'NOT_LEASE_OWNER' && error.details?.owner === 'worker-t-x-abc123',
    );

    const owner = core.heartbeat({ taskId: task.id, workerSession: 'worker-t-x-abc123' });
    assert.ok(owner.task.lease.expiresAt);
    assert.equal(owner.task.leaseHeartbeatBy, 'worker-t-x-abc123');

    // 面板上是人点的：显式 human 放行，并留痕为 human
    const human = core.heartbeat({ taskId: task.id, human: true });
    assert.equal(human.task.leaseHeartbeatBy, 'human');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// -------------------------------------------------------- P1-4 journal 轮转
test('P1-4：journal 超过上限后轮转，readJournal 仍能读到新事件', () => {
  const root = tmpRoot();
  try {
    const store = new BoardStore(root);
    fs.writeFileSync(store.journalFile, Buffer.alloc(JOURNAL_MAX_BYTES + 1024, 0x78));
    store.journal({ type: 'probe', message: 'after rotation' });

    const rotated = store.rotatedJournalFiles();
    assert.equal(rotated.length >= 1, true, '应留下至少一个轮转文件');
    const entries = store.readJournal({ limit: 5 });
    assert.equal(entries.at(-1)?.type, 'probe');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('P1-4：archiveTasks 只搬超期的终态卡，dry_run 不动板子', () => {
  const { core, root } = makeCore();
  try {
    const fresh = core.addTask({ title: '新卡', acceptance: 'require: x' });
    const old = core.addTask({ title: '旧卡', acceptance: 'require: x' });
    core.store.withBoard((board) => {
      const at = new Date(Date.now() - 30 * 24 * 3600 * 1000).toISOString();
      const closed = board.projects.main.tasks[old.id];
      closed.status = 'done';
      closed.updatedAt = at;
      closed.closedAt = at;
      const queued = board.projects.main.tasks[fresh.id];
      queued.updatedAt = new Date().toISOString();
    });

    const preview = core.archiveTasks({ olderThanDays: 7, dryRun: true });
    assert.equal(preview.count, 1);
    assert.equal(preview.dryRun, true);
    assert.equal(core.listTasks().count, 2, 'dry_run 不能动板子');

    const done = core.archiveTasks({ olderThanDays: 7 });
    assert.equal(done.count, 1);
    assert.equal(core.listTasks().count, 1);
    assert.equal(fs.existsSync(done.archiveFile), true);
    const archived = fs.readFileSync(done.archiveFile, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
    assert.equal(archived[0].task.id, old.id);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// --------------------------------------------------- 路由：ETag / token 401
function makeRoutes() {
  const root = tmpRoot();
  const core = new ButlerCore({ rootDir: root });
  core.setSettings({ autoIngest: false, autoDispatch: false });
  const handlers = new Map();
  const ctx = {
    webServer: {
      register(route) {
        handlers.set(route.path, route.handler);
      },
    },
  };
  registerButlerRoutes(ctx, { core, packageRoot: path.resolve(import.meta.dirname, '..'), log: () => {} });

  const call = async (routePath, { headers = {}, url = routePath } = {}) => {
    const res = {
      statusCode: 0,
      headers: {},
      body: '',
      setHeader(name, value) {
        this.headers[name.toLowerCase()] = value;
      },
      end(chunk) {
        this.body = String(chunk ?? '');
      },
    };
    const req = { url, method: 'GET', headers };
    await handlers.get(routePath)(req, res);
    await new Promise((resolve) => setTimeout(resolve, 5));
    return res;
  };

  return { core, root, call };
}

test('P1-4：/api/board 发弱 ETag，命中 if-none-match 回 304', async () => {
  const { root, call } = makeRoutes();
  try {
    const first = await call('/dsh-agent-butler/api/board');
    assert.equal(first.statusCode, 200);
    const etag = first.headers.etag;
    assert.match(String(etag), /^W\/"/);

    const second = await call('/dsh-agent-butler/api/board', { headers: { 'if-none-match': etag } });
    assert.equal(second.statusCode, 304);
    assert.equal(second.body, '');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('P2-8：设了 DSH_BUTLER_TOKEN 后，无 token 的请求回 401', async () => {
  const previous = process.env.DSH_BUTLER_TOKEN;
  process.env.DSH_BUTLER_TOKEN = 'sekret';
  const { root, call } = makeRoutes();
  try {
    const denied = await call('/dsh-agent-butler/api/health');
    assert.equal(denied.statusCode, 401);
    assert.match(denied.body, /UNAUTHORIZED/);

    const allowed = await call('/dsh-agent-butler/api/health', { headers: { 'x-butler-token': 'sekret' } });
    assert.equal(allowed.statusCode, 200);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    if (previous === undefined) delete process.env.DSH_BUTLER_TOKEN;
    else process.env.DSH_BUTLER_TOKEN = previous;
  }
});

// ---------------------------------------------- P0-1（v2.2.1）生产投递通道

/**
 * 2026-11-28 生产实测 t-128：`agents.create()` 造出来的会话没有 continuation
 * state，`subagents.sendMessage()` 直接拒投——
 * `subagent "worker-t-128-…" has no supported continuation state and cannot be resumed`。
 * 正确通道是 `subagents.startActivation()`：一次调用建会话 + 投递首条 prompt，
 * 而且必须走带 `prepareContinuable()` 的本地 provider。
 */
function activationHost({ startActivation, providerNames = ['spawn'], sessions = [] } = {}) {
  const router = { id: 'router-act' };
  const calls = { create: 0, startActivation: 0, sendMessage: 0 };
  return {
    calls,
    host: {
      agents: {
        currentInitiator: () => router,
        get: (id) => (id === router.id ? router : undefined),
        list: () => sessions.map((id) => ({ id })),
        create: async ({ sessionId }) => {
          calls.create += 1;
          sessions.push(sessionId);
          return { agent: { id: sessionId }, dispose: async () => {} };
        },
      },
      subagents: {
        getProvider: (name) => (providerNames.includes(name) ? { name } : undefined),
        sendMessage: async () => {
          calls.sendMessage += 1;
        },
        startActivation: async (spec) => {
          calls.startActivation += 1;
          return startActivation(spec);
        },
      },
    },
  };
}

test('P0-1（v2.2.1）：优先用 startActivation 一步建会话并投递首条派活消息', async () => {
  const { core, root } = makeCore();
  try {
    let spec = null;
    const { host, calls } = activationHost({
      startActivation: async (input) => {
        spec = input;
        return { childId: input.childId, messageId: 'm-1', dispose: async () => {} };
      },
    });
    core.useHost(host);
    const task = core.addTask({ title: '走 startActivation', acceptance: 'require: x' });
    const result = await core.dispatchTaskSpawned({ taskId: task.id, workerId: 'tech-engineer', targetFiles: [] });

    assert.equal(result.worker.ok, true);
    assert.equal(result.worker.delivered, true, '首条消息必须真的被接收');
    assert.equal(calls.startActivation, 1);
    assert.equal(calls.create, 0, '不该再走「裸建会话」那条路');
    assert.equal(calls.sendMessage, 0, '首条消息由 startActivation 带进去，不需要二次投递');
    assert.equal(spec.provider, 'spawn', 'provider 名必须是真实注册过的');
    assert.equal(spec.childId, result.task.workerSession);
    assert.equal(spec.delivery, 'caller');
    assert.match(spec.prompt?.[0]?.text ?? '', /派活/);
    assert.equal(core.executorStatus().available, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('P0-1（v2.2.1）：宿主没有 startActivation 时回退老的 create + sendMessage（向后兼容）', async () => {
  const { core, root } = makeCore();
  try {
    const router = { id: 'router-legacy' };
    const sessions = [];
    const created = [];
    core.useHost({
      agents: {
        currentInitiator: () => router,
        get: (id) => (id === router.id ? router : undefined),
        list: () => sessions.map((id) => ({ id })),
        create: async ({ sessionId }) => {
          created.push(sessionId);
          sessions.push(sessionId);
          return { agent: { id: sessionId }, dispose: async () => {} };
        },
      },
      subagents: { sendMessage: async () => {} },
    });
    const task = core.addTask({ title: '老宿主兼容', acceptance: 'require: x' });
    const result = await core.dispatchTaskSpawned({ taskId: task.id, workerId: 'tech-engineer', targetFiles: [] });
    assert.equal(result.worker.ok, true);
    assert.equal(result.worker.delivered, true);
    assert.equal(created.length, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('P0-1（v2.2.1）：startActivation 报错时不静默降级，卡片回队列并可退避', async () => {
  const { core, root } = makeCore();
  try {
    const { host } = activationHost({
      startActivation: async () => {
        throw new Error('subagent creation requires the exact live parent agent');
      },
    });
    core.useHost(host);
    const task = core.addTask({ title: '投递失败要如实上报', acceptance: 'require: x' });
    const result = await core.dispatchTaskSpawned({ taskId: task.id, workerId: 'tech-engineer', targetFiles: [] });

    assert.equal(result.worker.ok, false);
    assert.equal(result.worker.code, 'SPAWN_FAILED');
    assert.match(String(result.worker.reason), /exact live parent/);
    assert.equal(result.task.status, 'queue', '失败后不能留在 work 空转租约');
    assert.ok(result.task.retryNotBefore, '写退避时间，避免 30 分钟抖动环');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
