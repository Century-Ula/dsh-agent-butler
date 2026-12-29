/**
 * v2.9.0 回归：环境性失败不再「吃掉」需求 / 载荷瘦身 / 续租同时续锁 / 中文锚点不硬判。
 *
 * 线上证据（本机 profile.desktop 的 board.json 与 journal.jsonl）：
 *   - 33 次 `subagent_hard_failure hard:"capacity"`、9 次 HARD_FAILURE_COOLDOWN：
 *     宿主真实子会话上限是 6（cordis.patch.yml 的 maxActiveSubagents），插件却写死 8，
 *     于是「名额满」被当成角色坏了，整角色冻结并把卡推去 spawn_blocked。
 *   - 35 条 queue_cleanup_record、278 张 auto_cleanup 噪声卡：环境抖一下，
 *     用户的需求就被 cancelTask 静默删掉。
 *   - /api/poll 实测 2059KB：562 张卡里 460+ 张是终态卡，每 500ms 重发全套长文本。
 *   - 锁 TTL 10 分钟而 `core.heartbeat` 只续租约不续锁：长任务跑到 10 分钟后锁自然失效。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { ButlerCore } from '../lib/core.js';
import {
  DEFAULT_SUBAGENT_POLICY,
  capacityLimitOf,
  hardFailureOf,
  isCapacityRejection,
} from '../lib/call-policy.js';
import { suggestAcceptance } from '../lib/ingest.js';
import { tmpDir } from './_tmp.mjs';

function makeCore() {
  const root = tmpDir('ab-v290-');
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

const CAPACITY_OUTCOME = {
  ok: false,
  code: 'SPAWN_FAILED',
  invoked: true,
  reason: 'subagent limit reached (active child limit: 6)',
};

test('v2.9.0：名额满不是硬失败——不冻角色、不累加失败次数，退回 queue 等名额', () => {
  assert.equal(DEFAULT_SUBAGENT_POLICY.hostChildLimit, 6, '默认必须对齐宿主真实上限');
  assert.equal(isCapacityRejection(CAPACITY_OUTCOME), true);
  assert.equal(capacityLimitOf(CAPACITY_OUTCOME), 6);
  assert.equal(hardFailureOf(CAPACITY_OUTCOME), null, '容量拒绝不得归成硬失败');

  // 真正的角色/指派失败仍然要算硬失败，不能被这次改动放过
  assert.ok(hardFailureOf({ ok: false, code: 'ASSIGN_FAILED', reason: 'no parent' }), '指派失败仍要记录（只是不冻整角色 45 分钟）');
  // SPAWN_THREW 这类「没抛错但也没送到」不再被升格成硬失败（v2.9.0 收敛到 null），
  // 只有明确的 ASSIGN_FAILED 才记角色硬失败
  assert.equal(hardFailureOf({ ok: false, code: 'SPAWN_THREW', reason: 'boom' }), null);
  assert.equal(capacityLimitOf({ ok: false, code: 'SPAWN_FAILED', reason: 'boom' }), null);
});

test('v2.9.0：容量拒绝学会的真实上限写进设置（下次预检按真值算）', () => {
  const { core } = makeCore();
  assert.equal(core.settings().subagentPolicy.hostChildLimit, 6);
  const learned = core.learnHostCapacity(CAPACITY_OUTCOME);
  assert.equal(learned, 6);
  // 再学一次同样的值不重复写盘
  assert.equal(core.learnHostCapacity(CAPACITY_OUTCOME), 6);
});

test('v2.9.0：轮询载荷里终态卡只发列表行，未结卡仍是全量', () => {
  const { core } = makeCore();
  const open = core.addTask({ title: '还没做完的卡', acceptanceCriteria: 'min_bytes: 10' });
  const done = core.addTask({ title: '早就做完的卡', acceptanceCriteria: 'min_bytes: 10' });
  patchTask(core, done.id, { status: 'done', autoClosed: true });
  core.store.withBoard((board) => {
    const parent = Object.values(board.projects)[0];
    parent.tasks[done.id].artifact = {
      ref: 'art://main/x',
      summary: '这是一段很长的工件摘要'.repeat(40),
      submittedAt: new Date().toISOString(),
    };
  });

  const snap = core.boardSnapshot({});
  const project = snap.projects[0];
  const doneCard = project.lanes.done.find((task) => task.id === done.id);
  const openCard = project.lanes.queue.find((task) => task.id === open.id);
  assert.ok(doneCard, '终态卡仍要出现在已完成泳道');
  assert.equal(doneCard.slim, true);
  assert.equal(doneCard.title, '早就做完的卡', '列表行要点：标题还在');
  assert.equal(doneCard.autoClosed, true, '列表行要点：归档标记还在');
  assert.equal(doneCard.acceptanceCriteria, undefined, '终态卡不再随每拍下发验收全文');
  assert.equal(doneCard.artifact, undefined, '终态卡不再随每拍下发工件摘要');
  assert.equal(openCard.slim, undefined, '未结卡保持全量');
  assert.equal(openCard.acceptanceCriteria, 'min_bytes: 10');

  // 点开时按需取整张卡
  const detail = core.taskDetail({ taskId: done.id });
  assert.equal(detail.task.acceptanceCriteria, 'min_bytes: 10');
  assert.ok(detail.task.artifact?.summary.length > 100);
});

test('v2.9.0：已结监督单不随轮询下发，只给未结与计数', () => {
  const { core } = makeCore();
  const snap = core.boardSnapshot({});
  assert.ok(Array.isArray(snap.oversight));
  for (const order of snap.oversight) {
    assert.ok(!['resolved', 'closed', 'cancelled'].includes(order.status), '已结监督单不该出现在载荷里');
  }
  assert.equal(typeof snap.oversightCounts.total, 'number');
  assert.equal(typeof snap.oversightCounts.open, 'number');
});

test('v2.9.0：续租同时刷新本卡自己的文件锁，不碰别人的锁', () => {
  const { core } = makeCore();
  const mine = core.addTask({ title: '长跑任务', acceptanceCriteria: 'min_bytes: 10' });
  const other = core.addTask({ title: '别人的卡', acceptanceCriteria: 'min_bytes: 10' });
  patchTask(core, mine.id, { targetFiles: ['src/hero.jsx'] });
  patchTask(core, other.id, { targetFiles: ['src/other.jsx'] });
  core.lockResource({ resourcePath: 'src/hero.jsx', agentId: 'worker-mine', taskId: mine.id, ttlMs: 1000 });
  core.lockResource({ resourcePath: 'src/other.jsx', agentId: 'worker-other', taskId: other.id, ttlMs: 1000 });

  patchTask(core, mine.id, {
    status: 'work',
    workerId: 'tech-engineer',
    workerSession: 'worker-mine',
    lease: { owner: 'tech-engineer', expiresAt: new Date(Date.now() + 60_000).toISOString() },
  });
  const before = Date.now();
  const out = core.heartbeat({ taskId: mine.id, workerSession: 'worker-mine' });
  assert.ok(out.task, '续租应成功');
  assert.equal(out.task.locksRefreshed, 1, '只刷新本卡持有的那一把锁');

  const locks = core.listLocks();
  const mineLock = locks.find((lock) => lock.resource === 'src/hero.jsx');
  const otherLock = locks.find((lock) => lock.resource === 'src/other.jsx');
  assert.ok(Number(mineLock.expiresAt) - before >= 10 * 60 * 1000 - 2000, '锁 TTL 应被续到完整时长');
  assert.ok(Number(otherLock.expiresAt) - before < 60_000, '别人的锁不许被续');
});

test('v2.9.0：自动拆卡的验收不再把整句中文要求当硬闸门', () => {
  const criteria = suggestAcceptance('情绪或提问时不要硬套五段', 'doc', {});
  assert.ok(!/^require: /m.test(criteria), '中文短语不得生成 require 硬规则');
  assert.ok(criteria.includes('参考锚点（不机检）：'), '降级为给人看的提示行');
  assert.ok(criteria.startsWith('min_bytes: '), '体量门槛仍在，验收不是空的');
  // 英文标识符这种「工件里真会原样出现」的锚点保留硬规则
  assert.match(suggestAcceptance('implement darkmode toggler', 'code', {}), /^require: /m);
});

test('v2.9.0：自动删失败卡默认关闭——环境抖动不再静默吞掉需求', () => {
  const { core } = makeCore();
  assert.equal(core.settings().autoDeleteFailedQueueTasks, false, '默认必须是 false');
  core.setSettings({ autoDeleteFailedQueueTasks: true });
  assert.equal(core.settings().autoDeleteFailedQueueTasks, true, '想清板时必须能显式打开');
});
