/**
 * v2.8.0 回归：线上收件箱面板暴露出来的四类问题。
 *
 * 1. WORKER_CAP 的卡被留在 work —— 面板写「Worker 作业中…」，实际没有任何会话在干，
 *    而且没有任何 sweep 会回头处理（retryCooledTasks 只看 queue）。
 * 2. 顶部统计把 autoClosed 算进「已完成」，泳道里却永远看不到那几张。
 * 3. 工件摘要被压到 300 字，面板上只剩「…[截断 N 字]」，人无法判断要不要打回。
 * 4. board.json 3.1MB / 10 个残留 tmp / 494 张监督单（96 张永远关不掉）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { ButlerCore } from '../lib/core.js';
import { classify, isHarnessNotice, isLowSignal, isMetaDraft, shouldCapture } from '../lib/ingest.js';
import { tmpDir } from './_tmp.mjs';

function makeCore() {
  const root = tmpDir('ab-v280-');
  const core = new ButlerCore({ rootDir: root });
  core.setSettings({ autoDispatch: false, autoIngest: false, maxLiveWorkers: 12, maxLiveManagers: 6 });
  const router = { id: 'router-test' };
  const live = new Map([[router.id, router]]);
  const state = { actor: router };
  core.useHost({
    agents: {
      currentInitiator: () => state.actor,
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
  return { root, core, live, state };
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

function publicTask(core, taskId) {
  return core.listTasks().tasks.find((item) => item.id === taskId);
}

test('v2.8.0：工位已满（WORKER_CAP）不再把卡留在 work，回队列并写 retryNotBefore', async () => {
  const { core } = makeCore();
  const task = core.addTask({ title: '工位满了', acceptanceCriteria: 'require: x' });
  core.setSettings({ maxLiveWorkers: 0 });

  const result = await core.dispatchTaskSpawned({ taskId: task.id, workerId: 'tech-engineer' });
  assert.equal(result.worker.code, 'WORKER_CAP');
  assert.equal(result.worker.action, 'waiting', '预检未放行必须走 waiting 分支');

  const after = publicTask(core, task.id);
  assert.equal(after.status, 'queue', '没有执行体的卡不许留在执行中泳道');
  assert.equal(after.workerSession, null);
  assert.equal(after.lease, null, '没有持有者的租约必须清掉');
  assert.ok(after.retryNotBefore, '必须写 retryNotBefore，交给到期重派 sweep');
  assert.equal(after.spawnFailCount ?? 0, 0, '预检未放行不计失败次数');
  assert.equal(rawTask(core, task.id).capWaitCount, 1);
});

test('v2.8.0：sweepStrandedWork 收回「在 work 却没有执行体」的卡，DISABLED/有会话的不动', () => {
  const { core } = makeCore();
  const stranded = core.addTask({ title: '卡在执行中', acceptanceCriteria: 'require: x' });
  const booked = core.addTask({ title: '只记账派发', acceptanceCriteria: 'require: x' });
  const working = core.addTask({ title: '真在干', acceptanceCriteria: 'require: x' });

  patchTask(core, stranded.id, { status: 'work', workerId: 'tech-engineer', workerSession: null, workerSpawnError: 'WORKER_CAP', lease: { owner: 'tech-engineer', expiresAt: new Date(Date.now() + 60000).toISOString() } });
  patchTask(core, booked.id, { status: 'work', workerId: 'tech-engineer', workerSession: null, workerSpawnError: 'DISABLED' });
  patchTask(core, working.id, { status: 'work', workerId: 'tech-engineer', workerSession: 'worker-x', workerSpawnError: 'WORKER_CAP' });

  const out = core.sweepStrandedWork();
  assert.equal(out.requeued, 1);
  assert.deepEqual(out.taskIds, [stranded.id]);

  assert.equal(publicTask(core, stranded.id).status, 'queue');
  assert.ok(publicTask(core, stranded.id).retryNotBefore);
  assert.equal(publicTask(core, booked.id).status, 'work', 'DISABLED 是只记账派发，必须留在 work');
  assert.equal(publicTask(core, working.id).status, 'work', '有会话的卡不碰');

  // 幂等：再扫一轮已经没有可收的卡。
  assert.equal(core.sweepStrandedWork().requeued, 0);
});

test('v2.8.0：autoClosed 的卡进入「已完成」泳道，泳道条数与顶部统计一致', () => {
  const { core } = makeCore();
  const done = core.addTask({ title: '正常完成', acceptanceCriteria: 'require: x' });
  const collapsed = core.addTask({ title: '旧版完成即收桌', acceptanceCriteria: 'require: x' });
  patchTask(core, done.id, { status: 'done', closedAt: new Date().toISOString() });
  patchTask(core, collapsed.id, { status: 'cancelled', autoClosed: true, closedAt: new Date().toISOString() });

  const snapshot = core.boardSnapshot({ projectId: 'main' });
  const project = snapshot.projects.find((item) => item.id === 'main');
  assert.equal(project.stats.done, 2, '统计口径：done + autoClosed');
  assert.equal(project.lanes.done.length, 2, '泳道必须与统计同口径，否则顶部 143、泳道 120 永远对不上');
  assert.ok(project.lanes.done.some((task) => task.id === collapsed.id));
  assert.equal(project.cancelled.length, 0, 'autoClosed 不再被塞进 cancelled 附加区');
});

test('v2.8.0：taskText 按需给全文，轮询载荷仍然只带 300 字并标记被截断', () => {
  const { core } = makeCore();
  const task = core.addTask({ title: '长摘要', acceptanceCriteria: 'require: x' });
  const long = '覆盖率结论：'.repeat(80);
  patchTask(core, task.id, {
    status: 'review',
    artifact: { ref: 'art://x', artId: 'a-1', summary: long, selfCheck: '自查通过', sha256: 'x', bytes: 1, submittedAt: new Date().toISOString() },
    lastFeedback: '驳回意见：'.repeat(80),
  });

  const snapshot = core.boardSnapshot({ projectId: 'main' });
  const project = snapshot.projects.find((item) => item.id === 'main');
  const card = project.lanes.review.find((item) => item.id === task.id);
  assert.ok(card.artifact.summary.length <= 400, '轮询载荷里的摘要仍然是压缩过的');
  assert.equal(card.artifact.summaryTruncated, true);
  assert.equal(card.artifact.summaryChars, long.length);
  assert.ok(card.lastFeedbackChars > 300);

  const full = core.taskText({ taskId: task.id });
  assert.equal(full.artifactSummary, long);
  assert.equal(full.selfCheck, '自查通过');
  assert.ok(full.lastFeedback.startsWith('驳回意见：'));
});

test('v2.8.0：归档分层——自动清理取消的噪声卡 1 天即可归档，普通终态卡仍要 7 天', () => {
  const { core } = makeCore();
  const noise = core.addTask({ title: '派发失败被自动清理', acceptanceCriteria: 'require: x' });
  const recent = core.addTask({ title: '刚取消的正常卡', acceptanceCriteria: 'require: x' });
  const twoDaysAgo = new Date(Date.now() - 2 * 24 * 3600 * 1000).toISOString();
  patchTask(core, noise.id, { status: 'cancelled', cancelReason: 'auto_cleanup_dispatch_failed', closedAt: twoDaysAgo, updatedAt: twoDaysAgo });
  patchTask(core, recent.id, { status: 'cancelled', cancelReason: '手动取消', closedAt: twoDaysAgo, updatedAt: twoDaysAgo });

  const dry = core.archiveTasks({ dryRun: true });
  assert.deepEqual(dry.tasks.map((row) => row.taskId), [noise.id], '只挑噪声卡');

  const done = core.archiveTasks();
  assert.equal(done.count, 1);
  assert.equal(rawTask(core, noise.id), null, '噪声卡已搬出 board.json');
  assert.ok(rawTask(core, recent.id), '普通终态卡未到 7 天，仍在板上');
  assert.ok(fs.existsSync(path.join(core.store.base, 'board-archive.jsonl')));
});

test('v2.8.0：监督单收口——孤儿单自动关闭，关闭满 3 天的单搬出 board', () => {
  const { core } = makeCore();
  const task = core.addTask({ title: '已终态的任务', acceptanceCriteria: 'require: x' });
  patchTask(core, task.id, { status: 'done', closedAt: new Date().toISOString() });
  const old = new Date(Date.now() - 5 * 24 * 3600 * 1000).toISOString();
  core.store.withBoard((board) => {
    const project = board.projects.main;
    if (!Array.isArray(project.oversight)) project.oversight = [];
    project.oversight.push(
      { id: 'o-task-gone', kind: 'patrol', status: 'assigned', taskId: task.id, assigneeRole: 'tech-lead', createdAt: old, updatedAt: old, history: [] },
      { id: 'o-role-gone', kind: 'patrol', status: 'unassigned', taskId: null, assigneeRole: 'enterprise.rd.2', createdAt: old, updatedAt: old, history: [] },
      { id: 'o-old-closed', kind: 'patrol', status: 'resolved', taskId: null, assigneeRole: 'tech-lead', createdAt: old, closedAt: old, updatedAt: old, history: [] },
    );
  });

  const dry = core.pruneOversight({ dryRun: true });
  assert.equal(dry.closedOrphans, 2);
  assert.equal(dry.archived, 1);

  const out = core.pruneOversight();
  assert.equal(out.closedOrphans, 2);
  assert.equal(out.archived, 1);
  const left = core.oversightList();
  assert.equal(left.length, 2, '只剩两张刚被关闭的孤儿单');
  assert.ok(left.every((order) => order.status === 'closed'));
  assert.ok(left.some((order) => order.closedReason === 'task_closed'));
  assert.ok(left.some((order) => order.closedReason === 'orphan_role'));
  assert.ok(fs.existsSync(path.join(core.store.base, 'oversight-archive.jsonl')));
});

test('v2.8.0：清掉崩溃残留的 board.json.*.tmp，正在写入的不动', () => {
  const { core } = makeCore();
  const base = core.store.base;
  const stale = path.join(base, 'board.json.1234.1700000000000.tmp');
  const fresh = path.join(base, 'board.json.5678.1700000000001.tmp');
  fs.writeFileSync(stale, 'x'.repeat(1024), 'utf8');
  fs.writeFileSync(fresh, 'y'.repeat(16), 'utf8');
  const old = new Date(Date.now() - 2 * 3600 * 1000);
  fs.utimesSync(stale, old, old);

  const out = core.store.sweepStaleTmpFiles();
  assert.equal(out.removed, 1);
  assert.equal(fs.existsSync(stale), false);
  assert.equal(fs.existsSync(fresh), true, '30 分钟内的 tmp 可能是正在写的，不能碰');
});

test('v2.8.0：宿主注入的机器文本与模型自己的扩写草稿不再进收件箱', () => {
  const noise = [
    'The Harness was restarted while you were working in this session. As you continue, reference the tool execution outputs above. Do not ask the user any questions. Do not mention this message. continue them or delegate again if you still need their results. if you still need their results.',
    '<goal_round> Goal: ship the thing. Round: 1/256. Continue working toward the goal. </goal_round>',
    'You are repeating the exact same tool call with identical arguments. Stop calling this tool and proceed with the next step.',
    '时间线 · 工作控制 计划：先补文档\n\n请继续当前任务；完成后记录并 timeline_reply。',
  ];
  for (const text of noise) {
    assert.equal(isHarnessNotice(text), true, `应判为宿主注入：${text.slice(0, 40)}`);
    assert.equal(shouldCapture({ role: 'user', content: text }), false);
    assert.equal(classify(text).kind, 'notice');
  }

  const draft = '用户草稿很简短：帮我改一下登录页。需要扩写成规格，但不能新增需求，保留专有名词。';
  assert.equal(isMetaDraft(draft), true);
  assert.equal(shouldCapture({ role: 'user', content: draft }), false);

  // 真需求不能被误杀
  assert.equal(isMetaDraft('帮我把登录页的暗黑模式开关补上，并同步更新 README'), false);
  assert.equal(shouldCapture({ role: 'user', content: '帮我把登录页的暗黑模式开关补上，并同步更新 README' }), true);
});

test('v2.8.0：裸路径 / 裸链接 / 裸会话 id 不建卡，斜杠命令仍归 command', () => {
  for (const text of ['C:\\DSH\\GR KA CJ', 'https://example.com/a', 'session-c1ef59ab-6e1e-4d69-9b0f-2f1a4f0f7b11']) {
    assert.equal(isLowSignal(text), true, text);
    assert.equal(shouldCapture({ role: 'user', content: text }), false);
  }
  assert.equal(classify('/help').kind, 'command', '斜杠命令的分类不能被低信号规则吃掉');
  assert.equal(isLowSignal('帮我把 C:\\DSH\\GR KA CJ 里的插件按来源分目录'), false, '带动作的句子不是低信号');
});
