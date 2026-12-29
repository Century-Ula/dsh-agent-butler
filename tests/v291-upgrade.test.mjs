/**
 * v2.9.1 回归：把「看着像有、其实永远不触发」的六处缺陷钉住。
 *
 * 线上证据（profile.desktop 的 board.json / journal.jsonl）：
 *   - 25 张监督单 status='human'，不在 OVERSIGHT_STATUSES 枚举里 → prune/面板都当未知状态。
 *   - 16 张 unassigned 监督单 + 31 条 oversight_assign_failed：没有按单退避，每拍重试。
 *   - 面板所有卡都显示「0 条规则失败」：publicTask 的 gate 里没有 failed 字段，watchdog 读到 undefined。
 *   - watchdog 数 `entry.severity==='error'`，但 journal 条目没有 severity（严重级别由 type 推出）→ error_burst 永不触发。
 *   - board-archive.jsonl / oversight-archive.jsonl 只增不减。
 *   - withBoard 每次整板 2 缩进重写 3MB。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { ButlerCore } from '../lib/core.js';
import { OVERSIGHT_STATUSES } from '../lib/oversight.js';
import { BIG_BOARD_TASKS } from '../lib/store.js';
import { scanWatchdog } from '../lib/watchdog.js';
import { tmpDir } from './_tmp.mjs';

function makeCore() {
  const root = tmpDir('ab-v291-');
  const core = new ButlerCore({ rootDir: root });
  core.setSettings({ autoDispatch: false, autoIngest: false, maxLiveWorkers: 12, maxLiveManagers: 6 });
  return { root, core };
}

/** 往已有项目里塞一张监督单（不经过派发，纯数据面）。调用前先用 addTask 建出项目。 */
function seedOrder(core, patch = {}) {
  const now = new Date().toISOString();
  const order = {
    id: `o-${Math.random().toString(36).slice(2, 8)}`,
    projectId: null,
    kind: 'review',
    taskId: 't-foreign',
    status: 'unassigned',
    assigneeRole: 'qa.lead',
    assignAttempts: 0,
    retryNotBefore: null,
    createdAt: now,
    updatedAt: now,
    ...patch,
  };
  core.store.withBoard((board) => {
    const project = Object.values(board.projects)[0];
    if (!project) throw new Error('先 addTask 建项目');
    order.projectId = project.id;
    project.oversight = Array.isArray(project.oversight) ? project.oversight : [];
    project.oversight.push(order);
  });
  return order;
}

test('v2.9.1：human 是合法监督单状态——进枚举、不被当未知，也不算已结', () => {
  assert.ok(OVERSIGHT_STATUSES.includes('human'), 'human 必须在枚举里');
  const { core } = makeCore();
  core.addTask({ title: '占位卡', acceptanceCriteria: 'min_bytes: 1' });
  const order = seedOrder(core, { status: 'human' });
  const snap = core.boardSnapshot({});
  const listed = snap.oversight.find((row) => row.id === order.id);
  assert.ok(listed, 'human 单不是终态，要随轮询下发（否则人永远看不到它）');
  assert.equal(listed.status, 'human');
  assert.ok(snap.oversightCounts.open >= 1, 'human 计入未结数');
});

test('v2.9.1：unassigned 监督单按单退避，到期前不重试，force 可越过', async () => {
  const { core } = makeCore();
  core.addTask({ title: '占位卡', acceptanceCriteria: 'min_bytes: 1' });
  const future = seedOrder(core, {
    id: 'o-backoff',
    retryNotBefore: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
  });

  const skippedRun = await core.retryOversight();
  assert.equal(skippedRun.checked, 1, 'checked 统计全部 unassigned 单，不只是本次尝试的');
  assert.equal(skippedRun.attempted, 0, '退避期内不得重试');
  assert.equal(skippedRun.skipped, 1, '被退避跳过要计数，面板才知道「不是没活」');
  assert.ok(!skippedRun.results.some((row) => row.orderId === future.id));

  // force = 面板上人点「重试指派」，不许被退避挡住；失败后要把下一次时间再推后
  const forced = await core.retryOversight({ force: true });
  assert.ok(forced.results.some((row) => row.orderId === future.id), 'force 必须真的尝试');

  const after = core.oversightList().find((row) => row.id === future.id);
  assert.equal(after.assignAttempts, 1, '失败一次记一次');
  assert.ok(Date.parse(after.retryNotBefore) > Date.now(), '失败后要写下一次可重试的时间');
  assert.equal(after.status, 'unassigned', '退避不改状态，仍等指派');
});

test('v2.9.1：监督单退避时间随失败次数递增并封顶 30 分钟', async () => {
  const { core } = makeCore();
  core.addTask({ title: '占位卡', acceptanceCriteria: 'min_bytes: 1' });
  const order = seedOrder(core, { id: 'o-growing' });
  const waits = [];
  for (let i = 0; i < 8; i += 1) {
    await core.retryOversight({ force: true });
    const row = core.oversightList().find((item) => item.id === order.id);
    waits.push(Date.parse(row.retryNotBefore) - Date.now());
  }
  assert.ok(waits[0] < waits[1], '第一次退避应比第二次短');
  for (const wait of waits) {
    assert.ok(wait <= 30 * 60 * 1000 + 5000, `退避不得超过 30 分钟，实际 ${Math.round(wait / 60000)} 分钟`);
  }
});

test('v2.9.1：闸门失败条数真的进了卡片投影，巡查据此报数', () => {
  const { core } = makeCore();
  const task = core.addTask({ title: '闸门失败卡', acceptanceCriteria: 'require: ok' });
  core.store.withBoard((board) => {
    board.projects.main.tasks[task.id].status = 'review';
    board.projects.main.tasks[task.id].gateReport = {
      passed: false,
      evaluated: 3,
      results: [
        { kind: 'require', ok: false, detail: '正文里没有 ok' },
        { kind: 'min_bytes', ok: true, detail: '够了' },
        { kind: 'no_placeholder', ok: false, detail: '还有 TODO' },
      ],
    };
  });

  const card = core.listTasks().tasks.find((row) => row.id === task.id);
  assert.equal(card.gate.failed, 2, '两条规则失败必须体现在投影里（旧版恒 undefined）');
  assert.equal(card.gate.failedRules.length, 2);
  assert.match(card.gate.failedRules[0], /^\[require\]/);

  // 巡查直接吃这张投影
  const report = scanWatchdog({ tasks: [card], settings: core.settings() });
  const finding = report.findings.find((row) => row.kind === 'gate_failed');
  assert.ok(finding, '闸门未过的卡必须被巡查点名');
  assert.match(finding.detail, /2 条规则失败/);
  assert.match(finding.detail, /正文里没有 ok/, 'detail 要带上第一条失败规则，省得再翻正文');
});

test('v2.9.1：error_burst 按事件类型判级——journal 没有 severity 字段也能报', () => {
  // 真实 journal 条目长这样：只有 at/type/字段，severity 是 log-labels 按 type 推断的
  const journal = Array.from({ length: 6 }, (_, index) => ({
    at: new Date(Date.now() - index * 1000).toISOString(),
    type: 'subagent_hard_failure',
    code: 'HARD_FAILURE',
  }));
  for (const entry of journal) assert.equal(entry.severity, undefined, '前提：条目里本来就没有 severity');

  const burst = scanWatchdog({ journal });
  assert.ok(burst.findings.some((row) => row.kind === 'error_burst'), '6 条 error 级事件必须触发');

  // 带失败码的 warn 级事件也计入（oversight_assign_failed 这类）
  const warnWithCode = Array.from({ length: 5 }, () => ({ type: 'oversight_assign_failed', code: 'ASSIGN_FAILED' }));
  assert.ok(scanWatchdog({ journal: warnWithCode }).findings.some((row) => row.kind === 'error_burst'));

  // 健康事件不该被误报
  const healthy = Array.from({ length: 20 }, () => ({ type: 'host_capacity_learned' }));
  assert.ok(!scanWatchdog({ journal: healthy }).findings.some((row) => row.kind === 'error_burst'));
});

test('v2.9.1：归档 jsonl 超限轮转成 .1，只留一代', () => {
  const { core } = makeCore();
  const file = path.join(core.store.base, 'board-archive.jsonl');
  fs.writeFileSync(file, 'x'.repeat(2048), 'utf8');

  const rotated = core.store.rotateArchiveIfNeeded(file, { maxBytes: 1024 });
  assert.ok(rotated, '超限要轮转');
  assert.equal(rotated.bytes, 2048);
  assert.ok(!fs.existsSync(file), '旧文件被改名，路径腾空');
  assert.equal(fs.statSync(`${file}.1`).size, 2048);

  // 再长一段再轮转：只保留最新一代，不堆 .2/.3
  fs.writeFileSync(file, 'y'.repeat(2048), 'utf8');
  assert.ok(core.store.rotateArchiveIfNeeded(file, { maxBytes: 1024 }));
  assert.equal(fs.readFileSync(`${file}.1`, 'utf8').slice(0, 1), 'y', '.1 是最近一代');
  assert.ok(!fs.existsSync(`${file}.2`));

  // 没超限时什么都不做
  fs.writeFileSync(file, 'small', 'utf8');
  assert.equal(core.store.rotateArchiveIfNeeded(file, { maxBytes: 1024 }), null);
  assert.ok(fs.existsSync(file));
});

test('v2.9.1：大板子紧凑落盘、小板子保留缩进，且读回来内容一致', () => {
  const { core } = makeCore();
  core.addTask({ title: '占位卡', acceptanceCriteria: 'min_bytes: 1' });
  const small = core.store.readBoard();
  const smallText = core.store.serializeBoard(small);
  assert.ok(smallText.includes('\n  "'), '小板子仍缩进（给人看）');

  const big = core.store.readBoard();
  for (let index = 0; index < BIG_BOARD_TASKS + 5; index += 1) {
    big.projects.main.tasks[`bulk-${index}`] = { id: `bulk-${index}`, title: `批量卡 ${index}`, status: 'queue' };
  }
  const bigText = core.store.serializeBoard(big);
  assert.ok(bigText.split('\n').filter(Boolean).length === 1, '大板子必须一行紧凑 JSON（省一半字节与 parse 时间）');
  assert.ok(bigText.length < JSON.stringify(big, null, 2).length + 1);

  const roundTrip = JSON.parse(bigText);
  assert.equal(Object.keys(roundTrip.projects.main.tasks).length, BIG_BOARD_TASKS + 6);
  assert.equal(roundTrip.projects.main.tasks['bulk-0'].title, '批量卡 0');
});
