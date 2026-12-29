import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { ButlerCore } from '../lib/core.js';
import { upsertRole } from '../lib/roster.js';
import { tmpDir } from './_tmp.mjs';

function makeCore(extra = {}) {
  const root = tmpDir('ab-core-');
  // 通用夹具工人必须挂在真实部门下；未归属角色现在禁止派发。
  const seedStore = { base: path.join(root, '.dsh-butler') };
  for (let i = 1; i <= 12; i += 1) {
    upsertRole(seedStore, {
      id: `w${i}`, name: `w${i}`, kinds: [], capacity: 20,
      departmentId: 'tech-center', parentId: 'tech-lead',
      tier: 'lane', duties: ['work'], dispatchable: true, enabled: true,
    });
  }
  const core = new ButlerCore({ rootDir: root, ...extra });
  // v1.8.0：建卡即自动派人。这些用例测的是「手动派发 / 停在 queue」的语义，
  // 所以在夹具里关掉自动派发；自动派发本身由专门的用例覆盖。
  if (!extra.autoDispatch) core.setSettings({ autoDispatch: false });
  return { root, core };
}

/** Write a workspace file and return its relative path. */
function writeArtifact(root, rel, content) {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, 'utf8');
  return rel;
}

test('核心：addTask 解析验收规则并落库', () => {
  const { core } = makeCore();
  const created = core.addTask({
    title: '给 hero 区加暗黑模式',
    desc: '复用现有 token',
    acceptanceCriteria: 'require: dark\nmin_bytes: 20\n整体风格克制',
    projectId: 'web',
  });

  assert.equal(created.id, 't-001');
  assert.equal(created.projectId, 'web');
  assert.equal(created.status, 'queue');
  assert.equal(created.parsedRules.length, 2);
  assert.deepEqual(created.parsedNotes, ['整体风格克制']);

  const second = core.addTask({ title: '第二个任务', acceptanceCriteria: 'require: x', projectId: 'web' });
  assert.equal(second.id, 't-002');
});

test('核心：addTask 参数校验', () => {
  const { core } = makeCore();
  assert.throws(() => core.addTask({ acceptanceCriteria: 'require: x' }), (error) => {
    assert.equal(error.code, 'INVALID_TITLE');
    return true;
  });
  assert.throws(() => core.addTask({ title: '有标题没验收' }), (error) => {
    assert.equal(error.code, 'INVALID_ACCEPTANCE');
    return true;
  });
  assert.throws(() => core.addTask({ title: '  ', acceptanceCriteria: 'require: x' }), /title/);
});

test('核心：dispatch 派发加锁，抢占被拒，重复派发非法', () => {
  const { core } = makeCore();
  core.addTask({ title: 'A', acceptanceCriteria: 'require: ok' });
  core.addTask({ title: 'B', acceptanceCriteria: 'require: ok' });

  const dispatched = core.dispatchTask({ taskId: 't-001', workerId: 'w1', targetFiles: ['src/hero.jsx'] });
  assert.equal(dispatched.task.status, 'work');
  assert.equal(dispatched.task.workerId, 'w1');
  assert.equal(dispatched.task.attempt, 1);
  assert.equal(dispatched.locks.length, 1);
  assert.equal(dispatched.locks[0].resource, 'src/hero.jsx');

  assert.throws(
    () => core.dispatchTask({ taskId: 't-002', workerId: 'w2', targetFiles: ['src/hero.jsx'] }),
    (error) => {
      assert.equal(error.code, 'RESOURCE_LOCKED');
      return true;
    },
  );
  assert.throws(() => core.dispatchTask({ taskId: 't-001', workerId: 'w2' }), (error) => {
    assert.equal(error.code, 'ILLEGAL_TRANSITION');
    return true;
  });
  assert.throws(() => core.dispatchTask({ taskId: 't-002', workerId: '' }), (error) => {
    assert.equal(error.code, 'INVALID_WORKER');
    return true;
  });
  assert.throws(() => core.dispatchTask({ taskId: 't-999', workerId: 'w1' }), (error) => {
    assert.equal(error.code, 'TASK_NOT_FOUND');
    return true;
  });
});

test('核心：submit 只登记自查，终审由独立管理者或人工显式完成，工件仍可回读', () => {
  const { root, core } = makeCore();
  core.addTask({ title: 'A', acceptanceCriteria: 'require: 暗黑模式\nmin_bytes: 10' });
  core.dispatchTask({ taskId: 't-001', workerId: 'tech-engineer', targetFiles: ['out/hero.jsx'] });
  writeArtifact(root, 'out/hero.jsx', 'export const theme = "暗黑模式";\n');

  const submitted = core.submitArtifact({
    taskId: 't-001',
    artUrl: 'out/hero.jsx',
    summary: '已加暗黑模式',
    selfCheckResult: '自检通过',
  });

  assert.equal(submitted.task.status, 'review', '提交不得再自动通过');
  assert.equal(submitted.autoApproved, false);
  assert.equal(submitted.autoClosed, false);
  assert.ok(submitted.task.reviewAssignment, '提交后必须生成待自查监督单');
  assert.equal(submitted.task.reviewAssignment.reviewerRole, 'tech-lead', '待自查应由执行角色的直接上游管理者接收');
  assert.equal(core.boardSnapshot().locks.length, 1, '待自查期间锁仍应保留');
  assert.equal(submitted.gateReport.passed, true);
  assert.equal(submitted.gateReport.evaluated, 2);
  assert.match(submitted.task.artifact.ref, /^art:\/\/main\/art-0001$/);

  // 卡片只回传引用，字节数 / 摘要需要时再读工件（这正是省 token 的关键）
  const readback = core.readArtifact({ artUrl: submitted.task.artifact.ref });
  assert.equal(readback.bytes, Buffer.byteLength('export const theme = "暗黑模式";\n'));
  assert.match(readback.text, /暗黑模式/);
  assert.equal(submitted.task.artifact.summary, '已加暗黑模式');

  // 人工端显式通过：通过后进入 done 并释放锁；完成后不能再提交。
  const approved = core.reviewTask({ taskId: 't-001', status: 'approve', reviewer: 'ui' });
  assert.equal(approved.task.status, 'done');
  assert.equal(approved.task.autoClosed, false);
  assert.equal(core.boardSnapshot().locks.length, 0, '批准归档必须释放文件锁');
  assert.throws(() => core.submitArtifact({ taskId: 't-001', artUrl: 'out/hero.jsx' }), (error) => {
    assert.equal(error.code, 'ILLEGAL_SUBMIT');
    return true;
  });
  const approvals = core.readJournal({ taskId: 't-001' }).filter((entry) => entry.type === 'task_approved');
  assert.equal(approvals.length, 1);
  assert.equal(approvals[0].reviewer, 'ui');
  assert.equal(approvals[0].force, false);
});

test('核心：submit 闸门未通过时仍进入 review，但 approve 被拒', () => {
  const { root, core } = makeCore();
  core.addTask({ title: 'A', acceptanceCriteria: 'require: 暗黑模式' });
  core.dispatchTask({ taskId: 't-001', workerId: 'w1' });
  writeArtifact(root, 'out/hero.jsx', 'export const theme = "亮色";\n');

  const submitted = core.submitArtifact({ taskId: 't-001', artUrl: 'out/hero.jsx' });
  assert.equal(submitted.gateReport.passed, false);
  assert.equal(submitted.task.status, 'review');
  assert.equal(submitted.autoApproved, false);
  assert.equal(submitted.autoClosed, false);

  assert.throws(() => core.reviewTask({ taskId: 't-001', status: 'approve' }), (error) => {
    assert.equal(error.code, 'GATE_FAILED');
    return true;
  });

  const forced = core.reviewTask({ taskId: 't-001', status: 'approve', force: true });
  // 通过后只进入 done；是否收起是看板展示层的事，不改状态、不删档。
  assert.equal(forced.task.status, 'done');
  assert.equal(forced.task.autoClosed, false);
  assert.equal(forced.autoClosed, false);
  assert.match(forced.task.lastFeedback ?? '', /^$/);
});

test('核心：零规则不算可机判通过，提交后仍留 review 供人工确认', () => {
  const { root, core } = makeCore();
  core.addTask({ title: '审美判断', acceptanceCriteria: '整体风格克制，无机器规则' });
  core.dispatchTask({ taskId: 't-001', workerId: 'w1' });
  writeArtifact(root, 'out/style.md', '说明文档');

  const submitted = core.submitArtifact({ taskId: 't-001', artUrl: 'out/style.md' });
  assert.equal(submitted.gateReport.passed, true, '底层闸门在零规则时仍只给提示，不改变规则语义');
  assert.equal(submitted.gateReport.evaluated, 0);
  assert.equal(submitted.autoApproved, false);
  assert.equal(submitted.autoClosed, false);
  assert.equal(submitted.task.status, 'review');
  assert.equal(core.readJournal({ taskId: 't-001' }).some((entry) => entry.type === 'task_approved'), false);

  // 人工审查入口仍可用，不强迫、不伪装成机器验收。
  const approved = core.reviewTask({ taskId: 't-001', status: 'approve' });
  assert.equal(approved.task.status, 'done');
  assert.equal(approved.task.autoClosed, false);
});

test('核心：关闭完成即关闭时，人工批准后停在 done 留档', () => {
  const { root, core } = makeCore();
  core.setSettings({ autoCancelOnDone: false });
  core.addTask({ title: '留档', acceptanceCriteria: 'require: ok\nmin_bytes: 2' });
  core.dispatchTask({ taskId: 't-001', workerId: 'w1' });
  writeArtifact(root, 'out/result.txt', 'ok done');

  const submitted = core.submitArtifact({ taskId: 't-001', artUrl: 'out/result.txt', summary: '通过但留档' });
  assert.equal(submitted.autoApproved, false);
  assert.equal(submitted.task.status, 'review');
  const approved = core.reviewTask({ taskId: 't-001', status: 'approve', reviewer: 'ui' });
  assert.equal(approved.autoClosed, false);
  assert.equal(approved.task.status, 'done');
  assert.equal(approved.task.autoClosed, false);
  const snapshot = core.boardSnapshot();
  assert.equal(snapshot.projects[0].lanes.done.length, 1, '接口仍返回 done 以供历史追踪');
  assert.equal(core.collectResults().results[0].id, 't-001');
});

test('核心：未通过的提交留在 review；管理者驳回必须带 feedback 并释放锁，重提等待上级裁决', () => {
  const { root, core } = makeCore();
  core.addTask({ title: 'A', acceptanceCriteria: 'require: 暗黑模式' });
  core.dispatchTask({ taskId: 't-001', workerId: 'w1', targetFiles: ['src/hero.jsx'] });
  writeArtifact(root, 'out/hero.jsx', '亮色');

  core.submitArtifact({ taskId: 't-001', artUrl: 'out/hero.jsx' });

  assert.throws(() => core.reviewTask({ taskId: 't-001', status: 'reject', feedback: '   ' }), (error) => {
    assert.equal(error.code, 'FEEDBACK_REQUIRED');
    return true;
  });
  assert.throws(() => core.reviewTask({ taskId: 't-001', status: 'maybe' }), (error) => {
    assert.equal(error.code, 'INVALID_REVIEW');
    return true;
  });

  const rejected = core.reviewTask({ taskId: 't-001', status: 'reject', feedback: '请增加暗黑模式开关', reviewer: 'ui' });
  assert.equal(rejected.task.status, 'queue');
  assert.equal(rejected.task.lastFeedback, '请增加暗黑模式开关');
  assert.equal(rejected.task.rejectCount, 1);
  assert.deepEqual(rejected.freedLocks, ['src/hero.jsx']);

  // 打回后重新派发 → 提交 → 通过，形成完整闭环
  const again = core.dispatchTask({ taskId: 't-001', workerId: 'w2' });
  assert.equal(again.task.attempt, 2);
  writeArtifact(root, 'out/hero-v2.jsx', '暗黑模式 + 切换开关');
  const resubmitted = core.submitArtifact({ taskId: 't-001', artUrl: 'out/hero-v2.jsx' });
  assert.equal(resubmitted.gateReport.passed, true);
  assert.equal(resubmitted.autoApproved, false);
  assert.equal(resubmitted.task.status, 'review');
  assert.equal(resubmitted.task.rejectCount, 1);
  assert.ok(resubmitted.task.reviewAssignment, '重提必须重新生成监督单');
  const approved = core.reviewTask({ taskId: 't-001', status: 'approve', reviewer: 'ui' });
  assert.equal(approved.task.status, 'done');

  // 已完成卡不能回到 queue/work：完成状态不是重开的后门。
  assert.throws(() => core.dispatchTask({ taskId: 't-001', workerId: 'w3' }), (error) => {
    assert.equal(error.code, 'ILLEGAL_TRANSITION');
    return true;
  });
});

test('核心：只有 review 可审查、终态不可再审', () => {
  const { core } = makeCore();
  core.addTask({ title: 'A', acceptanceCriteria: 'require: x' });
  assert.throws(() => core.reviewTask({ taskId: 't-001', status: 'approve' }), (error) => {
    assert.equal(error.code, 'ILLEGAL_REVIEW');
    return true;
  });
});

test('核心：submit 拒绝不存在的文件与 art:// 悬空引用', () => {
  const { core } = makeCore();
  core.addTask({ title: 'A', acceptanceCriteria: 'require: x' });
  core.dispatchTask({ taskId: 't-001', workerId: 'w1' });

  assert.throws(() => core.submitArtifact({ taskId: 't-001', artUrl: 'nope/missing.js' }), (error) => {
    assert.equal(error.code, 'ARTIFACT_NOT_FOUND');
    return true;
  });
  assert.throws(() => core.submitArtifact({ taskId: 't-001', artUrl: 'art://main/art-9999' }), (error) => {
    assert.equal(error.code, 'ARTIFACT_NOT_FOUND');
    return true;
  });
  assert.throws(() => core.submitArtifact({ taskId: 't-001', artUrl: '' }), (error) => {
    assert.equal(error.code, 'INVALID_ARTIFACT');
    return true;
  });
  assert.throws(() => core.submitArtifact({ taskId: 't-001', artUrl: '../escape.txt' }), (error) => {
    assert.equal(error.code, 'OUTSIDE_ROOT');
    return true;
  });
});

test('核心：submit 只允许 work/review 状态（未派发不可提交）', () => {
  const { root, core } = makeCore();
  core.addTask({ title: 'A', acceptanceCriteria: 'require: x' });
  writeArtifact(root, 'a.txt', 'x');
  assert.throws(() => core.submitArtifact({ taskId: 't-001', artUrl: 'a.txt' }), (error) => {
    assert.equal(error.code, 'ILLEGAL_SUBMIT');
    return true;
  });
});

test('核心：readArtifact 支持 art:// 与相对路径，且截断有标记', () => {
  const { root, core } = makeCore();
  core.addTask({ title: 'A', acceptanceCriteria: 'require: x' });
  core.dispatchTask({ taskId: 't-001', workerId: 'w1' });
  writeArtifact(root, 'big.txt', 'x'.repeat(5000));
  const submitted = core.submitArtifact({ taskId: 't-001', artUrl: 'big.txt' });

  const byRef = core.readArtifact({ artUrl: submitted.task.artifact.ref, maxBytes: 100 });
  assert.equal(byRef.bytes, 5000);
  assert.equal(byRef.truncated, true);
  assert.equal(byRef.text.length, 100);

  const byPath = core.readArtifact({ artUrl: 'big.txt', maxBytes: 10 });
  assert.equal(byPath.text.length, 10);
  assert.equal(byPath.ref, submitted.task.artifact.ref);

  assert.throws(() => core.readArtifact({ artUrl: 'art://main/art-0001-missing' }), (error) => {
    assert.equal(error.code, 'ARTIFACT_NOT_FOUND');
    return true;
  });
});

test('核心：collectResults 给出 Router 汇报所需的全部字段', () => {
  const { root, core } = makeCore();
  core.addTask({ title: '入口页', acceptanceCriteria: 'require: ok' });
  core.addTask({ title: '样式', acceptanceCriteria: 'require: ok' });
  core.addTask({ title: '图标', acceptanceCriteria: 'require: ok' });
  core.dispatchTask({ taskId: 't-001', workerId: 'w1' });
  core.dispatchTask({ taskId: 't-002', workerId: 'w2' });
  writeArtifact(root, 'a.txt', 'ok');
  core.submitArtifact({ taskId: 't-001', artUrl: 'a.txt', summary: '入口页已完成' });
  core.reviewTask({ taskId: 't-001', status: 'approve', reviewer: 'ui' });

  const collected = core.collectResults({ projectId: 'main', maxCharsPerTask: 20 });
  assert.equal(collected.projectId, 'main');
  assert.equal(collected.stats.done, 1);
  assert.equal(collected.stats.work, 1);
  assert.equal(collected.stats.queue, 1);
  assert.equal(collected.readyCount, 1);
  assert.equal(collected.pendingCount, 1);
  assert.equal(collected.inWorkCount, 1);
  assert.equal(collected.results[0].id, 't-001');
  assert.match(collected.results[0].gate, /硬闸门通过/);
  assert.equal(collected.results[0].summary, '入口页已完成');
  assert.equal(collected.inWork[0].worker, 'w2');
  assert.ok(Array.isArray(collected.locks));
});

test('核心：boardSnapshot 提供四泳道看板数据，未通过的提交只进 review', () => {
  const { root, core } = makeCore();
  core.addTask({ title: 'A', acceptanceCriteria: 'require: 未满足' });
  core.addTask({ title: 'B', acceptanceCriteria: 'require: ok' });
  core.addTask({ title: 'C', acceptanceCriteria: 'require: ok' });
  core.dispatchTask({ taskId: 't-002', workerId: 'w9' });
  writeArtifact(root, 'a.txt', 'ok');
  core.dispatchTask({ taskId: 't-001', workerId: 'w1' });
  core.submitArtifact({ taskId: 't-001', artUrl: 'a.txt' });

  const snapshot = core.boardSnapshot({ projectId: 'main' });
  assert.equal(snapshot.projects.length, 1);
  const project = snapshot.projects[0];
  assert.equal(project.lanes.queue.length, 1);
  assert.equal(project.lanes.work.length, 1);
  assert.equal(project.lanes.review.length, 1);
  assert.equal(project.lanes.done.length, 0);
  assert.equal(project.stats.done, 0, '未通过的提交既不算 done，也不能混入完成统计');
  assert.deepEqual([...project.workers].sort(), ['w1', 'w9']);
  assert.deepEqual(snapshot.laneDefs.map((lane) => lane.key), ['queue', 'work', 'review', 'done']);
  assert.ok(snapshot.baseDir.includes('.dsh-butler'));
});

test('核心：cancel 从任意非终态进入 cancelled 并释放锁', () => {
  const { core } = makeCore();
  core.addTask({ title: 'A', acceptanceCriteria: 'require: ok' });
  core.dispatchTask({ taskId: 't-001', workerId: 'w1', targetFiles: ['x.js'] });

  const cancelled = core.cancelTask({ taskId: 't-001', reason: '需求变更' });
  assert.equal(cancelled.task.status, 'cancelled');
  assert.deepEqual(cancelled.freedLocks, ['x.js']);
  assert.throws(() => core.cancelTask({ taskId: 't-001' }), (error) => {
    assert.equal(error.code, 'ALREADY_CLOSED');
    return true;
  });
});

test('核心：lockResource / unlockResource / releaseWorker', () => {
  const { core } = makeCore();
  const acquired = core.lockResource({ resourcePath: 'src/a.js', agentId: 'w1' });
  assert.equal(acquired.lock.agentId, 'w1');
  assert.equal(acquired.lock.resource, 'src/a.js');

  assert.throws(() => core.lockResource({ resourcePath: 'src/a.js', agentId: 'w2' }), (error) => {
    assert.equal(error.code, 'RESOURCE_LOCKED');
    return true;
  });

  assert.throws(() => core.unlockResource({ resourcePath: 'src/a.js', agentId: 'w2' }), (error) => {
    assert.equal(error.code, 'LOCK_OWNED_BY_OTHER');
    return true;
  });
  assert.equal(core.unlockResource({ resourcePath: 'src/a.js', agentId: 'w1' }).released, true);

  core.lockResource({ resourcePath: 'src/b.js', agentId: 'w1' });
  core.lockResource({ resourcePath: 'src/c.js', agentId: 'w1' });
  const freed = core.releaseWorker({ agentId: 'w1' });
  assert.deepEqual(freed.released.sort(), ['src/b.js', 'src/c.js']);
  assert.equal(core.boardSnapshot().locks.length, 0);
});

test('核心：listTasks 支持项目与状态过滤', () => {
  const { core } = makeCore();
  core.addTask({ title: 'A', acceptanceCriteria: 'require: ok', projectId: 'p1' });
  core.addTask({ title: 'B', acceptanceCriteria: 'require: ok', projectId: 'p1' });
  core.addTask({ title: 'C', acceptanceCriteria: 'require: ok', projectId: 'p2' });
  core.dispatchTask({ taskId: 't-001', workerId: 'w1' });

  // 任务 id 全局唯一，跨项目仍可精确定位
  assert.equal(core.listTasks({ projectId: 'p1' }).count, 2);
  assert.equal(core.listTasks({ projectId: 'p1', status: 'work' }).count, 1);
  assert.equal(core.listTasks({ projectId: 'p2' }).count, 1);
  assert.equal(core.listTasks().count, 3);
  assert.equal(core.listTasks({ projectId: 'p2' }).tasks[0].id, 't-003');

  const work = core.listTasks({ status: 'work' }).tasks[0];
  assert.equal(work.workerId, 'w1');
  assert.equal(work.projectId, 'p1');
});

test('核心：journal 记录关键事件，可按 task 过滤', () => {
  const { root, core } = makeCore();
  core.addTask({ title: 'A', acceptanceCriteria: 'require: ok' });
  core.dispatchTask({ taskId: 't-001', workerId: 'w1' });
  writeArtifact(root, 'a.txt', 'ok');
  core.submitArtifact({ taskId: 't-001', artUrl: 'a.txt' });
  core.reviewTask({ taskId: 't-001', status: 'approve', reviewer: 'ui' });

  const types = core.readJournal({ taskId: 't-001' }).map((entry) => entry.type);
  for (const expected of ['task_added', 'task_dispatched', 'artifact_submitted', 'review_assigned', 'task_approved']) {
    assert.ok(types.includes(expected), `journal 应包含 ${expected}`);
  }
  const approved = core.readJournal({ taskId: 't-001' }).find((entry) => entry.type === 'task_approved');
  assert.equal(approved.reviewer, 'ui');
  assert.equal(approved.force, false);
});

test('核心：health 报告可写与状态机元数据', () => {
  const { core } = makeCore();
  const health = core.health();
  assert.equal(health.ok, true);
  assert.equal(health.writable, true);
  assert.deepEqual(health.lanes, ['queue', 'work', 'review', 'done']);
  assert.deepEqual(health.statuses.sort(), ['cancelled', 'done', 'queue', 'review', 'work']);
  assert.equal(typeof health.canTransition, 'function');
  assert.equal(health.canTransition('queue', 'work'), true);
  assert.equal(health.canTransition('queue', 'done'), false);
  assert.ok(health.baseDir.endsWith('.dsh-butler'));
});

test('核心：自定义 maxArtifactBytes 限制读取', () => {
  const { root, core } = makeCore({ maxArtifactBytes: 64 });
  core.addTask({ title: 'A', acceptanceCriteria: 'min_bytes: 100' });
  core.dispatchTask({ taskId: 't-001', workerId: 'w1' });
  writeArtifact(root, 'long.txt', 'y'.repeat(300));

  const submitted = core.submitArtifact({ taskId: 't-001', artUrl: 'long.txt' });
  assert.equal(submitted.gateReport.truncated, true);
  assert.equal(submitted.gateReport.passed, true, 'min_bytes 依据文件真实大小而非截断后文本');
});

test('核心：health 报告版本、收件箱与旁路统计', () => {
  const { core } = makeCore();
  const health = core.health();
  assert.equal(health.version, '2.9.4');
  assert.deepEqual(health.inbox, { count: 0, latest: null, taskIds: [] });
  assert.equal(health.sidechannel.events, 0);
  assert.equal(health.sidechannel.estTokens, 0);
});

test('核心：logEvent 写入旁路且不改动 board.json', () => {
  const { root, core } = makeCore();
  core.addTask({ title: '旁路', acceptanceCriteria: 'require: x' });
  core.dispatchTask({ taskId: 't-001', workerId: 'w1' });

  const boardBefore = fs.readFileSync(core.store.boardFile, 'utf8');
  const receipt = core.logEvent({ taskId: 't-001', level: 'error', message: '编译失败，重试第 3 次' });
  const boardAfter = fs.readFileSync(core.store.boardFile, 'utf8');

  assert.equal(receipt.level, 'error');
  assert.ok(receipt.bytes > 0);
  assert.equal(boardBefore, boardAfter, '旁路日志不得触碰 board.json');
  assert.ok(fs.existsSync(path.join(core.baseDir, 'sidechannel', 't-001.jsonl')));

  const stats = core.sidechannel();
  assert.equal(stats.events, 1);
  assert.ok(stats.chars > 0);
  assert.equal(stats.estTokens, Math.round(stats.chars / 4));
});

test('核心：workerLogs 只回尾部的 limit 条', () => {
  const { core } = makeCore();
  core.addTask({ title: '尾部', acceptanceCriteria: 'require: x' });
  core.dispatchTask({ taskId: 't-001', workerId: 'w1' });
  for (let index = 1; index <= 25; index += 1) {
    core.logEvent({ taskId: 't-001', message: `第 ${index} 次重试` });
  }
  const pulled = core.workerLogs({ taskId: 't-001', limit: 20 });
  assert.equal(pulled.count, 20);
  assert.equal(pulled.events[0].message, '第 6 次重试');
  assert.equal(pulled.events.at(-1).message, '第 25 次重试');
});

test('核心：UI 驳回进收件箱，ackFeedback 只清该卡', () => {
  const { root, core } = makeCore();
  core.addTask({ title: 'A', acceptanceCriteria: 'require: 通过' });
  core.addTask({ title: 'B', acceptanceCriteria: 'require: 通过' });
  for (const taskId of ['t-001', 't-002']) {
    core.dispatchTask({ taskId, workerId: 'w1' });
    writeArtifact(root, `${taskId}.md`, '内容');
    core.submitArtifact({ taskId, artUrl: `${taskId}.md` });
  }

  const first = core.reviewTask({ taskId: 't-001', status: 'reject', feedback: '缺测试', reviewer: 'ui' });
  assert.ok(first.inboxEntry);
  core.reviewTask({ taskId: 't-002', status: 'reject', feedback: '缺文档', reviewer: 'ui' });
  assert.equal(core.inbox().count, 2);

  const acked = core.ackFeedback({ taskId: 't-001' });
  assert.equal(acked.removed, 1);
  assert.equal(acked.remaining, 1);
  assert.deepEqual(core.inbox().taskIds, ['t-002']);
});

test('核心：boardSnapshot 带上收件箱与旁路统计', () => {
  const { core } = makeCore();
  core.addTask({ title: '快照', acceptanceCriteria: 'require: x' });
  const snapshot = core.boardSnapshot({});
  assert.equal(snapshot.inbox.count, 0);
  assert.equal(snapshot.sidechannel.events, 0);
  assert.equal(snapshot.projects[0].stats.queue, 1);
});

test('核心：captureRequest 过滤自家打回通知（否则会自噬成新需求）', () => {
  const { core } = makeCore();
  const own = core.captureRequest({
    message: { role: 'user', content: '【dsh-Agent-Butler 打回通知】任务 t-001 被前台驳回（第 1 次返工）。\n意见：缺测试' },
  });
  assert.equal(own.captured, false);
  assert.equal(own.reason, 'filtered');
  assert.equal(core.requests({}).count, 0, '自家通知不得进收件箱');

  const real = core.captureRequest({
    message: { role: 'user', content: '给落地页 hero 区加一个暗黑模式开关，并补一版移动端样式' },
    sessionId: 's-1',
  });
  assert.equal(real.captured, true);
  assert.equal(real.entry.id, 'r-001');
  assert.equal(core.requests({}).count, 1);
});

test('核心：QQ/IM 聊天机器人的需求不进收件箱，打开 captureIm 才收', () => {
  const { core } = makeCore();
  core.setSettings({ autoIngest: false });
  const qq = {
    role: 'user',
    content: [{ type: 'text', text: '查一下WTMMSAP玩家社区建立的时间' }],
    source: { kind: 'user', rpcId: 'qq-ff92a564-3814-4e11-905b-ba41ad2b36be', clientTimeZone: 'Asia/Shanghai' },
  };

  const skipped = core.captureRequest({ message: qq, sessionId: 'session-qq-0001' });
  assert.equal(skipped.captured, false);
  assert.equal(skipped.reason, 'im-direct', '要能与「普通过滤」区分开，回执才说得清为什么没收');
  assert.equal(skipped.im, 'rpcId:qq');
  assert.equal(core.requests({}).count, 0, '机器人的话不该进收件箱');
  assert.equal(core.requests({ status: 'all' }).count, 0, '台账里都不该留痕');

  // 桌面消息照常收
  const desktop = core.captureRequest({ message: { role: 'user', content: '给落地页 hero 区加一个暗黑模式开关' } });
  assert.equal(desktop.captured, true);
  assert.equal(desktop.entry.id, 'r-001');

  // 显式打开后，机器人的话才被收下
  core.setSettings({ captureIm: true });
  const allowed = core.captureRequest({ message: qq, sessionId: 'session-qq-0001' });
  assert.equal(allowed.captured, true);
  assert.equal(allowed.entry.id, 'r-002');
});

test('核心：ingestRequest 拆卡并记录来源需求，重复拆解被拒', () => {
  const { core } = makeCore();
  // 这条用例测的是手动拆解路径，先关掉 v1.7.0 默认开启的「进箱即拆」。
  core.setSettings({ autoIngest: false });
  const { entry } = core.captureRequest({
    message: { role: 'user', content: '1. 给 hero 区加暗黑模式开关\n2. 补一版 README 使用说明文档' },
  });
  const planned = core.analyzeRequest({ requestId: entry.id });
  assert.ok(planned.plan.subtasks.length >= 2, '枚举需求应拆成多张卡');

  const ingested = core.ingestRequest({ requestId: entry.id });
  assert.equal(ingested.count, planned.plan.subtasks.length);
  assert.ok(ingested.tasks.every((task) => task.sourceRequestId === entry.id));
  assert.ok(ingested.tasks.every((task) => task.status === 'queue'));
  // 注意 count 是「当前筛选条数」：不传 status 即全部，要判空得显式传 open
  assert.equal(core.requests({ status: 'open' }).count, 0, '拆解后不再计入待拆解');
  assert.equal(core.requests({}).count, 1, '仍留在台账里，只是状态变了');
  assert.equal(core.requests({ status: 'ingested' }).count, 1);

  assert.throws(
    () => core.ingestRequest({ requestId: entry.id }),
    (error) => error.code === 'ALREADY_INGESTED',
  );
});

test('核心：ignoreRequest 关掉需求且幂等', () => {
  const { core } = makeCore();
  core.setSettings({ autoIngest: false });
  const { entry } = core.captureRequest({ message: { role: 'user', content: '顺便调研一下同类插件的做法' } });
  const first = core.ignoreRequest({ requestId: entry.id, reason: '不在本期范围' });
  assert.equal(first.request.status, 'ignored');
  const again = core.ignoreRequest({ requestId: entry.id });
  assert.equal(again.request.status, 'ignored', '重复忽略应幂等而不是报错');
  assert.equal(core.requests({ status: 'ignored' }).count, 1);
});

test('核心：setRole 改组织后拆解会挑到专职角色', () => {
  const { core } = makeCore();
  // makeCore 的测试夹具把 w1..w12（无 kinds，不参与自动挑角色）挂进技术中心，故此时是 2 个派单入口 + 12 个夹具角色。
  assert.equal(core.roster().roles.length, 14);
  const { role } = core.setRole({ id: 'tech-engineer', capacity: 8 });
  assert.equal(role.capacity, 8);
  assert.equal(core.roster().roles.find((item) => item.id === 'tech-engineer').capacity, 8);

  const { entry } = core.captureRequest({ message: { role: 'user', content: '给 landing 页加一个渐变动效背景' } });
  const { plan } = core.analyzeRequest({ requestId: entry.id });
  assert.equal(plan.kind, 'design');
  assert.equal(plan.role, 'tech-engineer', 'design 需求应落到技术工程师，而不是什么都接的验收角色');
});

test('core：rolePanel 汇总某个角色的卡、闸门、旁路日志与合并时间线', () => {
  const { root, core } = makeCore();
  const a = core.addTask({ title: '前端改 hero', acceptance: 'min_bytes: 1000', suggestedRole: 'tech-engineer' });
  core.dispatchTask({ taskId: a.id, workerId: 'tech-engineer', targetFiles: [] });
  core.logEvent({ taskId: a.id, level: 'warn', message: '样式变量找不到，回退到 --dsw-alias-bg-layer-2' });
  const art = writeArtifact(root, 'hero.md', 'hero 区改成暗黑模式，复用既有 token。');
  core.submitArtifact({ taskId: a.id, artUrl: art, summary: '改完 hero', selfCheckResult: 'ok' });

  const b = core.addTask({ title: '后端加接口', acceptance: 'min_bytes: 10' });
  core.dispatchTask({ taskId: b.id, workerId: 'w1', targetFiles: [] });

  const panel = core.rolePanel({ roleId: 'tech-engineer' });
  assert.equal(panel.role.id, 'tech-engineer');
  assert.equal(panel.counts.total, 1, '不该把后端卡算进前端');
  assert.equal(panel.counts.review, 1);
  assert.equal(panel.gate.passed + panel.gate.failed, 1);
  assert.equal(panel.sidechannel.events, 1);
  assert.equal(panel.sidechannel.estTokens, Math.round(panel.sidechannel.chars / 4));
  assert.equal(panel.artifacts.length, 1);
  assert.equal(panel.artifacts[0].ref, 'art://main/art-0001');
  const types = panel.timeline.map((item) => item.type);
  assert.ok(types.includes('task_dispatched'));
  assert.ok(types.includes('artifact_submitted'));
  assert.ok(types.includes('worker_log'));
  // 时间线是倒序：最新的一条在最前
  assert.ok(panel.timeline.length >= 3);

  // 用中文名也能定位；错误角色给出可读错误码与候选列表
  assert.equal(core.rolePanel({ roleId: '技术工程师' }).role.id, 'tech-engineer');
  assert.throws(() => core.rolePanel({ roleId: 'nope' }), (error) => error.code === 'ROLE_NOT_FOUND');
  assert.throws(() => core.rolePanel({}), (error) => error.code === 'ROLE_NOT_FOUND');
});

test('核心：人工 approve 一律进入 done 不删档；keepOpen 与展示开关都不改记录', () => {
  const { root, core } = makeCore();

  // 这些卡先让机器规则不通过，留在 review，专门验证人工强批后的兼容行为。
  // 1) 默认：人工强批 → done；自动收起只发生在展示层
  core.addTask({ title: 'A', acceptanceCriteria: 'forbid: ok' });
  core.dispatchTask({ taskId: 't-001', workerId: 'w1' });
  writeArtifact(root, 'a.txt', 'ok');
  core.submitArtifact({ taskId: 't-001', artUrl: 'a.txt' });
  const auto = core.reviewTask({ taskId: 't-001', status: 'approve', force: true });
  assert.equal(auto.task.status, 'done');
  assert.equal(auto.task.autoClosed, false);
  assert.equal(auto.autoClosed, false);

  // 2) keepOpen：通过 → 仍是 done，留档标记不改变状态
  core.addTask({ title: 'B', acceptanceCriteria: 'forbid: ok' });
  core.dispatchTask({ taskId: 't-002', workerId: 'w1' });
  writeArtifact(root, 'b.txt', 'ok');
  core.submitArtifact({ taskId: 't-002', artUrl: 'b.txt' });
  const kept = core.reviewTask({ taskId: 't-002', status: 'approve', keepOpen: true, force: true });
  assert.equal(kept.task.status, 'done');
  assert.equal(kept.task.autoClosed, false);
  assert.equal(kept.autoClosed, false);

  // 3) 关掉开关：连 keepOpen 都不用，就停在 done
  core.setSettings({ autoCancelOnDone: false });
  core.addTask({ title: 'C', acceptanceCriteria: 'forbid: ok' });
  core.dispatchTask({ taskId: 't-003', workerId: 'w1' });
  writeArtifact(root, 'c.txt', 'ok');
  core.submitArtifact({ taskId: 't-003', artUrl: 'c.txt' });
  const off = core.reviewTask({ taskId: 't-003', status: 'approve', force: true });
  assert.equal(off.task.status, 'done');
  assert.equal(off.task.autoClosed, false);

  // 统计口径：三张卡都真实完成，全部在 done，归档数不再增长
  const snapshot = core.boardSnapshot({ projectId: 'main' });
  const stats = snapshot.projects[0].stats;
  assert.equal(stats.archived, 0);
  assert.equal(stats.done, 3);
  assert.equal(stats.cancelled, 0);
  assert.equal(snapshot.projects[0].lanes.done.length, 3, '所有完成卡都在 done 泳道，由展示层决定是否收起');
});

test('核心：完成卡仍然能收结果，也能被 rolePanel 看到', () => {
  const { root, core } = makeCore();
  core.addTask({ title: 'A', acceptanceCriteria: 'require: ok', suggestedRole: 'tech-engineer' });
  core.dispatchTask({ taskId: 't-001', workerId: 'tech-engineer' });
  writeArtifact(root, 'a.txt', 'ok');
  core.submitArtifact({ taskId: 't-001', artUrl: 'a.txt', summary: '做完了' });
  core.reviewTask({ taskId: 't-001', status: 'approve', reviewer: 'ui' });

  const collected = core.collectResults({ projectId: 'main' });
  assert.equal(collected.stats.done, 1, 'approve 后立刻收结果不能丢');
  assert.equal(collected.stats.archived, 0);
  assert.equal(collected.results.length, 1);
  assert.equal(collected.results[0].id, 't-001');
  assert.equal(collected.results[0].summary, '做完了');
  assert.equal(collected.inWorkCount, 0);

  const panel = core.rolePanel({ roleId: 'tech-engineer' });
  assert.equal(panel.counts.total, 1);
  assert.equal(panel.gate.passed, 1);
});

test('核心：建卡即自动派人——识别类型后派给对应部门，卡片直接进 work', () => {
  const { core } = makeCore({ autoDispatch: true });
  const doc = core.addTask({ title: '给 README 补一节安装说明', acceptanceCriteria: 'min_bytes: 200' });
  // 文档活应派给文档角色，而不是笼统派给第一个角色
  assert.equal(doc.status, 'work');
  assert.equal(doc.autoDispatch.ok, true);
  assert.equal(doc.autoDispatch.workerId, 'tech-engineer');
  assert.equal(doc.autoDispatch.kind, 'doc');
  assert.equal(doc.workerId, 'tech-engineer');
  // 返回的是自动派发之后重新读出来的卡，不能出现「status: queue 但派发成功」的自相矛盾
  assert.equal(core.listTasks({ status: 'work' }).count, 1);

  const research = core.addTask({ title: '调研同类插件的组织编排做法', acceptanceCriteria: 'min_bytes: 200' });
  assert.equal(research.autoDispatch.workerId, 'tech-engineer');

  const code = core.addTask({ title: '把首页横幅换成新的活动图并加埋点', acceptanceCriteria: 'min_bytes: 200' });
  assert.equal(code.autoDispatch.workerId, 'tech-engineer');

  // journal 里要看得出「是谁派的」，否则事后排查只能靠猜
  const events = core.readJournal({ limit: 20 }).filter((entry) => entry.type === 'task_auto_dispatched');
  assert.equal(events.length, 3);
  assert.ok(events.every((entry) => entry.workerId));
});

test('核心：自动派发被关掉时停在待处理，且不写失败标记', () => {
  const { core } = makeCore();
  const created = core.addTask({ title: '关掉自动派发的卡', acceptanceCriteria: 'require: x' });
  assert.equal(created.status, 'queue');
  assert.equal(created.autoDispatch.ran, false);
  assert.equal(created.autoDispatch.reason, 'disabled');
  assert.equal(created.autoDispatchError ?? null, null);
});

test('核心：自动派发失败要留痕但不能把卡弄丢（锁冲突场景）', () => {
  const { root, core } = makeCore({ autoDispatch: true });
  // 别的 Worker 先占住这个文件，自动派发就会撞锁
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src/hero.jsx'), 'export default 1;', 'utf8');
  core.lockResource({ resourcePath: 'src/hero.jsx', agentId: 'other-worker' });

  const blocked = core.addTask({ title: '改一下 src/hero.jsx 的按钮样式', acceptanceCriteria: 'require: x' });
  assert.equal(blocked.status, 'queue', '派发失败必须回到待处理，不能假装成功');
  assert.equal(blocked.autoDispatch.ran, true);
  assert.equal(blocked.autoDispatch.ok, false);
  assert.equal(blocked.autoDispatch.code, 'RESOURCE_LOCKED');
  // 失败原因钉在卡上，面板与 Router 都能直接读到
  assert.equal(blocked.autoDispatchError, 'RESOURCE_LOCKED');
  assert.ok(blocked.autoDispatchNote);

  // 卡还在，且能人工派发
  assert.equal(core.listTasks({ status: 'queue' }).count, 1);
  core.unlockResource({ resourcePath: 'src/hero.jsx', agentId: 'other-worker' });
  const manual = core.dispatchTask({ taskId: blocked.id, workerId: 'tech-engineer' });
  assert.equal(manual.task.status, 'work');
  assert.ok(core.readJournal({ limit: 20 }).some((entry) => entry.type === 'task_auto_dispatch_failed'));
});
