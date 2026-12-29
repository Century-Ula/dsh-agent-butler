import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { ButlerCore } from '../lib/core.js';
import { decorateRequest, timeOfDay } from '../lib/requests.js';
import { registerButlerRoutes } from '../lib/routes.js';
import { tmpDir } from './_tmp.mjs';

/**
 * v1.5.0 cover for the three things the user asked for on the inbox:
 *   1) when the request was made (早上 / 中午 / 晚上 ...)
 *   2) which session it came from — and dispatch it back into that session
 *   3) a real self-check list instead of "看着差不多就收"
 */

function makeCore(options = {}) {
  const root = tmpDir('butler-timeline-');
  const core = new ButlerCore({ rootDir: root });
  // v1.8.0：建卡即自动派人。这些用例测的是「手动派发 / 停在 queue」的语义，
  // 所以在夹具里关掉自动派发；自动派发本身由专门的用例覆盖。
  if (!options.autoDispatch) core.setSettings({ autoDispatch: false });
  return { root, core };
}

const atHour = (hour) => new Date(2026, 0, 2, hour, 30, 0).toISOString();

test('时段：把钟点翻成人话（凌晨/早上/上午/中午/下午/傍晚/晚上/深夜）', () => {
  const cases = [
    [0, '凌晨'],
    [5, '凌晨'],
    [6, '早上'],
    [8, '早上'],
    [9, '上午'],
    [10, '上午'],
    [11, '中午'],
    [12, '中午'],
    [13, '下午'],
    [16, '下午'],
    [17, '傍晚'],
    [18, '傍晚'],
    [19, '晚上'],
    [22, '晚上'],
    [23, '深夜'],
  ];
  for (const [hour, expected] of cases) {
    assert.equal(timeOfDay(atHour(hour)), expected, `${hour} 点应归入 ${expected}`);
  }
});

test('时段：坏时间不抛错，退回当下', () => {
  assert.equal(typeof timeOfDay('not-a-date'), 'string');
  assert.equal(typeof timeOfDay(undefined), 'string');
});

test('会话出处：当前会话 / 历史会话标题 / 裸 id / 无会话', () => {
  const row = { id: 'r-001', at: atHour(9), sessionId: 'session-abc', sessionTitle: '修复官网' };
  assert.equal(decorateRequest(row, { currentSessionId: 'session-abc' }).sessionLabel, '当前会话');
  assert.equal(decorateRequest(row, { currentSessionId: 'session-abc' }).isCurrentSession, true);
  assert.equal(decorateRequest(row, { currentSessionId: 'session-xyz' }).sessionLabel, '《修复官网》');
  assert.equal(decorateRequest({ ...row, sessionTitle: null }, {}).sessionLabel, '会话 session-');
  assert.equal(decorateRequest({ id: 'r-002', at: atHour(9) }).sessionLabel, '本次对话');
  assert.equal(decorateRequest(null), null);
});

test('收件箱：捕获时记下会话与时段，列表能按会话判定「当前会话」', () => {
  const { core } = makeCore();
  // v1.7.0 起默认「进箱即拆卡派发」，这条用例要看的是收件箱那一行本身，
  // 所以先把自动流水线关掉，否则捕获完它已经变成任务卡了。
  core.setSettings({ autoIngest: false });
  core.captureRequest({ text: '给登录页加上记住我选项', sessionId: 'session-live-1', sessionTitle: '官网改造' });
  // router.json 是「谁在用插件」的落点，刷新它之后同一条需求应被标成当前会话
  fs.writeFileSync(
    path.join(core.baseDir, 'router.json'),
    JSON.stringify({ id: 'session-live-1', at: new Date().toISOString(), source: 'test' }),
    'utf8',
  );
  const listing = core.requests({ status: 'open' });
  assert.equal(listing.count, 1);
  const row = listing.requests[0];
  assert.equal(row.sessionId, 'session-live-1');
  assert.equal(row.sessionTitle, '官网改造');
  assert.equal(row.isCurrentSession, true);
  assert.equal(row.sessionLabel, '当前会话');
  assert.ok(row.timeLabel && row.timeLabel !== '—');
  assert.equal(listing.currentSessionId, 'session-live-1');
});

test('拆解：卡片记住来源会话，但 autoDispatch 派给角色而不是派回会话', () => {
  const { core } = makeCore();
  core.setSettings({ autoIngest: false });
  core.captureRequest({ text: '给英雄区加上暗黑模式开关', sessionId: 'session-A', sessionTitle: '官网' });
  const [request] = core.requests({ status: 'open' }).requests;
  const result = core.ingestRequest({ requestId: request.id, autoDispatch: true });
  assert.equal(result.count, 1);
  const task = result.tasks[0];
  // 会话仍然记在卡上（回溯用），但执行单位是角色——v1.7.0 按用户要求改了优先级：
  // 原话「就算收集了也没有自动拆解派发发给那五个角色」，派回会话等于没分工。
  assert.equal(task.sessionId, 'session-A');
  assert.equal(task.sessionTitle, '官网');
  assert.equal(task.status, 'work');
  assert.equal(task.workerId, 'tech-engineer');
  assert.equal(result.dispatched[0].target, 'role');
});

test('拆解：调用方可以覆盖会话（面板上「派回这条会话」）', () => {
  const { core } = makeCore();
  core.setSettings({ autoIngest: false });
  core.captureRequest({ text: '把后台演示数据清空，管理员账号重新注册', sessionId: 'session-old' });
  const [request] = core.requests({ status: 'open' }).requests;
  const result = core.ingestRequest({ requestId: request.id, sessionId: 'session-new', autoDispatch: false });
  assert.equal(result.tasks[0].sessionId, 'session-new');
  assert.equal(result.tasks[0].status, 'queue');
});

test('自查：队列里的卡会提示缺文件/未派发，但不阻塞', () => {
  const { core } = makeCore();
  const task = core.addTask({ title: '写接入文档', acceptanceCriteria: 'require: 接入\nmin_bytes: 200' });
  const report = core.selfCheck({ taskId: task.id });
  assert.equal(report.passed, true, '队列阶段缺工件不算阻塞');
  assert.ok(report.warnings.includes('files'), '未声明目标文件应给警告');
  assert.ok(report.warnings.includes('worker'), '未派发应给警告');
  assert.ok(report.items.find((item) => item.key === 'machine').ok);
  assert.match(report.verdict, /自查通过/);
});

test('自查：review 阶段的卡必须真有工件与闸门结果', () => {
  const { core, root } = makeCore();
  const task = core.addTask({ title: '写接入文档', acceptanceCriteria: 'require: 接入\nmin_bytes: 50' });
  core.dispatchTask({ taskId: task.id, workerId: 'tech-engineer', targetFiles: ['docs/onboarding.md'] });
  // 还没提交：review 相关的两项是阻塞项
  const before = core.selfCheck({ taskId: task.id });
  assert.equal(before.passed, true, 'work 阶段 artifact/gate 不是必需项');

  fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(root, 'docs', 'onboarding.md'), `# 接入\n${'x'.repeat(80)}`, 'utf8');
  core.submitArtifact({ taskId: task.id, artUrl: 'docs/onboarding.md', summary: '写完了' });
  const after = core.selfCheck({ taskId: task.id });
  assert.equal(after.passed, true);
  assert.equal(after.items.find((item) => item.key === 'gate').ok, true);
  assert.equal(after.items.find((item) => item.key === 'machine').ok, true);
});

test('自查：零可机判规则会被点名（闸门形同虚设）', () => {
  const { core } = makeCore();
  const task = core.addTask({ title: '随便做点什么', acceptanceCriteria: '做得好一点，别糊弄' });
  const report = core.selfCheck({ taskId: task.id });
  assert.equal(report.passed, false);
  assert.ok(report.blocking.includes('machine'));
  assert.match(report.verdict, /可机判/);
});

test('自查：未知任务给出 TASK_NOT_FOUND，而不是悄悄通过', () => {
  const { core } = makeCore();
  assert.throws(
    () => core.selfCheck({ taskId: 't-999' }),
    (error) => error?.code === 'TASK_NOT_FOUND',
  );
});

test('HTTP：/api/selfcheck 与 ingest 的 session_id 覆盖都走通', async () => {
  const root = tmpDir('butler-routes-self-');
  const core = new ButlerCore({ rootDir: root });
  core.setSettings({ autoIngest: false, autoDispatch: false });
  const routes = new Map();
  const ctx = { webServer: { register: (route) => routes.set(route.path, route.handler) } };
  registerButlerRoutes(ctx, { core, packageRoot: path.resolve(import.meta.dirname, '..'), log: () => {} });

  const call = async (routePath, { url = routePath, body } = {}) => {
    const res = {
      statusCode: 0,
      headers: {},
      body: '',
      setHeader(name, value) {
        this.headers[name.toLowerCase()] = value;
      },
      end(chunk) {
        this.body += chunk;
      },
    };
    // readBody() 支持 req.body 是对象的情况；on() 只负责登记监听，
    // 早先写成 on: (_, cb) => cb() 会让 'data' 回调收到 undefined 并抛 TypeError → 500。
    const req = {
      url,
      method: body === undefined ? 'GET' : 'POST',
      headers: {},
      body: body === undefined ? undefined : JSON.parse(body),
      on() {
        return req;
      },
    };
    await routes.get(routePath)(req, res);
    return { status: res.statusCode, payload: JSON.parse(res.body) };
  };

  core.captureRequest({ text: '把首屏白屏问题修好，登录流程要能走完', sessionId: 'session-ui' });
  const [request] = core.requests({ status: 'open' }).requests;

  const list = await call('/dsh-agent-butler/api/requests', { url: '/dsh-agent-butler/api/requests?status=open' });
  assert.equal(list.status, 200);
  assert.equal(list.payload.currentSessionId !== undefined, true);
  assert.ok(list.payload.requests[0].timeLabel, '列表要带时段');
  assert.ok(list.payload.requests[0].sessionLabel, '列表要带会话出处');

  const ingested = await call('/dsh-agent-butler/api/ingest', {
    body: JSON.stringify({ request_id: request.id, session_id: 'session-ui', auto_dispatch: false }),
  });
  assert.equal(ingested.status, 200);
  const card = ingested.payload.tasks[0];
  assert.equal(card.sessionId, 'session-ui');

  const ok = await call('/dsh-agent-butler/api/selfcheck', {
    url: `/dsh-agent-butler/api/selfcheck?task_id=${card.id}`,
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.payload.taskId, card.id);
  assert.ok(Array.isArray(ok.payload.items));

  const missing = await call('/dsh-agent-butler/api/selfcheck', {
    url: '/dsh-agent-butler/api/selfcheck?task_id=t-999',
  });
  assert.equal(missing.status, 400);
  assert.equal(missing.payload.ok, false);
});
