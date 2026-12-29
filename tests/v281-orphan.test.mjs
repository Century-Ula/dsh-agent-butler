/**
 * v2.8.1 回归：宿主重启后「挂着失联执行体」的卡。
 *
 * 线上实测：重启一次 DSH，board 上留下 23 张 status=work、workerSession=<旧进程会话>、
 * 租约还没到期的卡。面板照写「Worker 作业中…」，可实际上一张也不会有人回来交活：
 *   - sweepStrandedWork() 只管「没有 workerSession」的空占位；
 *   - 巡查要等租约到期（默认 30 分钟）才判失联，之后管理者再走一轮回收。
 * 冷启动对账把这段时间压到一次 apply 内解决。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { ButlerCore } from '../lib/core.js';
import { tmpDir } from './_tmp.mjs';

function makeCore() {
  const root = tmpDir('ab-v281-');
  const core = new ButlerCore({ rootDir: root });
  core.setSettings({ autoDispatch: false, autoIngest: false, maxLiveWorkers: 12, maxLiveManagers: 6 });
  return { root, core };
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

test('v2.8.1：冷启动收回「挂着旧进程执行体」的卡，无会话/被钉住的卡不动', () => {
  const { core } = makeCore();
  const orphan = core.addTask({ title: '旧进程的会话已经没了', acceptanceCriteria: 'require: x' });
  const noSession = core.addTask({ title: '已经在队列里', acceptanceCriteria: 'require: x' });
  const pinned = core.addTask({ title: '被钉住不许重派', acceptanceCriteria: 'require: x' });
  const finished = core.addTask({ title: '已经做完', acceptanceCriteria: 'require: x' });

  const lease = { owner: 'tech-engineer', expiresAt: new Date(Date.now() + 20 * 60 * 1000).toISOString() };
  patchTask(core, orphan.id, { status: 'work', workerId: 'tech-engineer', workerSession: 'worker-t-orphan-abc123', lease, dispatchedAt: new Date().toISOString() });
  patchTask(core, noSession.id, { status: 'work', workerId: 'tech-engineer', workerSession: null, workerSpawnError: 'DISABLED' });
  patchTask(core, pinned.id, { status: 'work', workerId: 'tech-engineer', workerSession: 'worker-t-pinned-zzz', spawnBlocked: true });
  patchTask(core, finished.id, { status: 'done', workerSession: 'worker-t-done-ok' });

  const out = core.sweepOrphanWorkers();
  assert.equal(out.checked, 1, '只有「在 work + 有 workerSession + 没被钉住」的卡进清单');
  assert.equal(out.requeued, 1);
  assert.deepEqual(out.taskIds, [orphan.id]);

  const after = rawTask(core, orphan.id);
  assert.equal(after.status, 'queue');
  assert.equal(after.workerSession, null, '失联会话必须从卡上摘掉');
  assert.equal(after.lease, null, '租约没有持有者了，必须清掉');
  assert.equal(after.workerId, null);
  assert.ok(after.retryNotBefore, '必须写 retryNotBefore 交给到期重派');
  const waitMs = Date.parse(after.retryNotBefore) - Date.now();
  assert.ok(waitMs > 30_000 && waitMs <= 70_000, `重派窗口应约 60 秒，实际 ${waitMs}ms`);
  assert.match(after.history.at(-1).note, /宿主重启/);

  assert.equal(rawTask(core, noSession.id).status, 'work');
  assert.equal(rawTask(core, pinned.id).status, 'work', 'spawnBlocked 的卡是人为钉住的，不许自动回收');
  assert.equal(rawTask(core, finished.id).status, 'done');

  // 幂等：再对账一轮已经没有可收的卡。
  assert.equal(core.sweepOrphanWorkers().requeued, 0);
});

test('v2.8.1：冷启动对账写 journal，面板能看见「谁被收回、什么时候重派」', () => {
  const { core } = makeCore();
  const orphan = core.addTask({ title: '记一笔账', acceptanceCriteria: 'require: x' });
  patchTask(core, orphan.id, {
    status: 'work',
    workerId: 'tech-engineer',
    workerSession: 'worker-t-orphan-xyz',
    lease: { owner: 'tech-engineer', expiresAt: new Date(Date.now() + 60000).toISOString() },
  });

  core.sweepOrphanWorkers({ delayMs: 1000 });
  const events = core.readJournal({ limit: 200 });
  const requeued = events.find((item) => item.type === 'orphan_requeued');
  assert.ok(requeued, '缺少 orphan_requeued');
  assert.equal(requeued.taskId, orphan.id);
  assert.equal(requeued.workerSession, 'worker-t-orphan-xyz');
  assert.ok(events.find((item) => item.type === 'orphan_sweep' && item.requeued === 1), '缺少 orphan_sweep 汇总');
});
