import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { ButlerCore } from '../lib/core.js';
import { DEFAULT_STALE_MINUTES, MAX_ACTIVE_SESSIONS, TEAM_SIZE_TARGET, scanWatchdog } from '../lib/watchdog.js';
import { readSettings, summary as settingsSummary, updateSettings } from '../lib/settings.js';
import { readRoster, summary as rosterSummary } from '../lib/roster.js';
import { createButlerTools } from '../lib/tools.js';
import { tmpDir } from './_tmp.mjs';

function tmpRoot() {
  return tmpDir('butler-watchdog-');
}

function makeCore() {
  const root = tmpRoot();
  const core = new ButlerCore({ rootDir: root, defaultProject: 'main' });
  // 默认自动拆卡/派发会把卡直接推进 work，这里测巡查需要自己控制状态。
  core.setSettings({ autoIngest: false, autoDispatch: false });
  return { core, root };
}

function ageTask(core, taskId, minutes) {
  core.store.withBoard((board) => {
    const task = board.projects.main.tasks[taskId];
    task.updatedAt = new Date(Date.now() - minutes * 60 * 1000).toISOString();
  });
}

test('watchdog：卡在 work 太久会被判 stalled，并给出可执行 hint', () => {
  const { core, root } = makeCore();
  try {
    const task = core.addTask({ title: '停在 work 的卡', acceptance: 'require: x' });
    core.dispatchTask({ taskId: task.id, workerId: 'tech-engineer', targetFiles: [] });
    ageTask(core, task.id, DEFAULT_STALE_MINUTES + 30);

    const report = core.watchdog();
    const stalled = report.findings.find((item) => item.kind === 'stalled' && item.taskId === task.id);
    assert.ok(stalled, '应该报 stalled');
    assert.equal(stalled.severity, 'error');
    assert.match(stalled.detail, /分钟/);
    assert.match(stalled.hint, /上游管理者/);
    assert.match(stalled.hint, /Router 只报告/);
    assert.equal(report.summary.error >= 1, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('watchdog：未通过的卡留在 review，拖太久是 warn（不会误判成 error）', () => {
  const { core, root } = makeCore();
  try {
    const task = core.addTask({ title: '待验收', acceptance: 'require: 尚未提供的证据' });
    core.dispatchTask({ taskId: task.id, workerId: 'tech-engineer', targetFiles: [] });
    const file = path.join(root, 'art.txt');
    fs.writeFileSync(file, 'hello world');
    core.submitArtifact({ taskId: task.id, artUrl: file, summary: 'ok' });
    ageTask(core, task.id, DEFAULT_STALE_MINUTES + 5);

    const report = core.watchdog();
    const stalled = report.findings.find((item) => item.kind === 'stalled' && item.taskId === task.id);
    assert.ok(stalled);
    assert.equal(stalled.severity, 'warn', 'review 卡住是「该看一眼」，不是「坏了」');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('watchdog：work 卡没有 workerId 属于状态坏了', () => {
  const { core, root } = makeCore();
  try {
    const task = core.addTask({ title: '没派就进 work', acceptance: 'require: x' });
    core.store.withBoard((board) => {
      const row = board.projects.main.tasks[task.id];
      row.status = 'work';
      row.workerId = null;
    });
    const report = core.watchdog();
    const broken = report.findings.find((item) => item.kind === 'no_worker');
    assert.ok(broken);
    assert.equal(broken.severity, 'error');
    assert.match(broken.hint, /上游管理者/);
    assert.match(broken.hint, /Router/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('watchdog：自动派发失败的卡会被翻出来', () => {
  const { core, root } = makeCore();
  try {
    core.setSettings({ autoDispatch: true });
    // 让派发真的失败：目标文件先被别人锁住（这是生产里最常见的失败原因）。
    core.lockResource({ resourcePath: 'src/hero.jsx', agentId: 'other-worker' });
    const task = core.addTask({ title: '给 src/hero.jsx 加暗黑模式开关', acceptance: 'require: x' });
    assert.equal(task.status, 'queue', '派发失败应停在待处理');
    assert.ok(task.autoDispatchError, `应该留下失败原因，实际 ${JSON.stringify(task.autoDispatch)}`);

    const report = core.watchdog();
    const failed = report.findings.find((item) => item.kind === 'dispatch_failed' && item.taskId === task.id);
    assert.ok(failed, '应该报 dispatch_failed');
    assert.match(failed.hint, /上游管理者/);
    assert.match(failed.hint, /Router 不直接改派/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('watchdog：闸门未过的 review 卡会被点名', () => {
  const { core, root } = makeCore();
  try {
    const task = core.addTask({ title: '闸门会挂', acceptance: 'require: 绝对不会出现的字符串' });
    core.dispatchTask({ taskId: task.id, workerId: 'tech-engineer', targetFiles: [] });
    const file = path.join(root, 'gate.txt');
    fs.writeFileSync(file, 'hello');
    const submitted = core.submitArtifact({ taskId: task.id, artUrl: file, summary: 'ok' });
    assert.equal(submitted.gateReport.passed, false);
    const report = core.watchdog();
    const gate = report.findings.find((item) => item.kind === 'gate_failed' && item.taskId === task.id);
    assert.ok(gate);
    assert.match(gate.hint, /上游管理者/);
    assert.match(gate.hint, /待自查/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('watchdog：收件箱积压 / 活跃会话过多 / 组织容量对不上团队规模', () => {
  const { core, root } = makeCore();
  try {
    for (let i = 0; i < 6; i += 1) {
      core.captureRequest({ text: `第 ${i} 条待办需求，需要有人认领` });
    }
    // 6 个不同会话各一张在制卡 → 超过 5
    for (let i = 0; i < MAX_ACTIVE_SESSIONS + 1; i += 1) {
      const task = core.addTask({ title: `会话 ${i} 的活`, acceptance: 'require: x', sessionId: `s-${i}` });
      core.dispatchTask({ taskId: task.id, workerId: 'tech-engineer', targetFiles: [] });
    }
    const report = core.watchdog();
    const kinds = new Set(report.findings.map((item) => item.kind));
    assert.ok(kinds.has('inbox_backlog'), '收件箱积压应被点名');
    assert.ok(kinds.has('too_many_sessions'), '活跃会话过多应被点名');
    assert.equal(TEAM_SIZE_TARGET, 20);
    assert.equal(report.summary.activeSessions, MAX_ACTIVE_SESSIONS + 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('watchdog：干净的板子给出「巡查通过」，不硬凑 finding', () => {
  const { core, root } = makeCore();
  try {
    const report = core.watchdog();
    assert.deepEqual(report.findings.filter((item) => item.severity !== 'info'), []);
    assert.match(report.verdict, /巡查通过/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('watchdog：纯函数可以脱离 core 单测（阈值由参数决定）', () => {
  const tasks = [{ id: 't-1', status: 'work', workerId: 'frontend', updatedAt: new Date(Date.now() - 60 * 60 * 1000).toISOString() }];
  const stale = scanWatchdog({ tasks, settings: { staleMinutes: 30 }, roster: { roles: [], totals: { capacity: 20 } }, requests: { count: 0 }, journal: [] });
  assert.equal(stale.findings.filter((item) => item.kind === 'stalled').length, 1);
  const fresh = scanWatchdog({ tasks, settings: { staleMinutes: 120 }, roster: { roles: [], totals: { capacity: 20 } }, requests: { count: 0 }, journal: [] });
  assert.equal(fresh.findings.filter((item) => item.kind === 'stalled').length, 0);
});

test('rules：在线改阈值与临时规范，落盘且能被 readSettings 读到', () => {
  const { core, root } = makeCore();
  try {
    assert.equal(core.rules().staleMinutes, DEFAULT_STALE_MINUTES);
    assert.equal(core.rules().routerPromptExtra, '');
    const next = core.setRules({ staleMinutes: 20, routerPromptExtra: '- 先别自动派给 docs' });
    assert.equal(next.staleMinutes, 20);
    assert.equal(next.routerPromptExtraChars, 13);
    const onDisk = readSettings(core.store);
    assert.equal(onDisk.staleMinutes, 20);
    assert.match(onDisk.routerPromptExtra, /docs/);
    // 清空即回默认规范（不是回默认阈值）
    core.setRules({ routerPromptExtra: '' });
    assert.equal(core.rules().routerPromptExtra, '');
    assert.equal(core.rules().staleMinutes, 20, '清空规范不该顺手把阈值改回去');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('settings：收口到 5–1440 分钟，非法值回落默认', () => {
  const { core, root } = makeCore();
  try {
    updateSettings(core.store, { staleMinutes: 1 });
    assert.equal(settingsSummary(core.store).staleMinutes, 5);
    updateSettings(core.store, { staleMinutes: 99999 });
    assert.equal(settingsSummary(core.store).staleMinutes, 1440);
    updateSettings(core.store, { staleMinutes: 'abc' });
    assert.equal(settingsSummary(core.store).staleMinutes, DEFAULT_STALE_MINUTES);
    assert.match(settingsSummary(core.store).note, /routerPromptExtra/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('roster：默认组织容量合计 20（架构文档的团队规模）', () => {
  const { core, root } = makeCore();
  try {
    const summed = rosterSummary(core.store, []);
    assert.equal(summed.totals.capacity, TEAM_SIZE_TARGET);
    assert.equal(summed.totals.roles, 2);
    const report = core.watchdog();
    assert.equal(report.findings.some((item) => item.kind === 'team_size'), false, '容量刚好 20 时不该提示团队规模不符');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('tools：巡查与规则工具可用，且只能改规则不能改卡', async () => {
  const { core, root } = makeCore();
  try {
    const tools = createButlerTools(core);
  assert.equal(tools.length, 30);
    const byName = new Map(tools.map((item) => [item.name, item]));
    const watchdog = byName.get('butler_watchdog');
    const rules = byName.get('butler_rules');
    assert.ok(watchdog && rules);
    assert.deepEqual(watchdog.parameters.required ?? [], []);
    assert.deepEqual(rules.parameters.properties.action.enum, ['list', 'set']);

    const listed = await rules.execute({ action: 'list' });
    assert.equal(listed.staleMinutes, DEFAULT_STALE_MINUTES);
    assert.equal(rules.output.render({}, listed)[0].text.includes('卡住阈值'), true);

    const saved = await rules.execute({ action: 'set', stale_minutes: 25, router_prompt_extra: '先问我再派' });
    assert.equal(saved.staleMinutes, 25);
    const text = rules.output.render({}, saved)[0].text;
    assert.match(text, /已更新/);
    assert.match(text, /先问我再派/);

    const report = await watchdog.execute({ stale_minutes: 5 });
    assert.equal(report.staleMinutes, 5);
    assert.match(watchdog.output.render({}, report)[0].text, /巡查/);
    assert.equal(watchdog.isConcurrencySafe(), true, '巡查只读，可以并发');
    assert.equal(rules.isConcurrencySafe(), false, '改规则要串行');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
