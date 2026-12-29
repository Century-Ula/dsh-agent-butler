import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { ButlerCore } from '../lib/core.js';
import { readSettings, settingsFile } from '../lib/settings.js';
import { registerButlerRoutes } from '../lib/routes.js';
import { tmpDir } from './_tmp.mjs';

/**
 * r-708 第 4 条「留档开关」回归：
 *  - 勾选「完成即收起」：approve 后卡片只进 done（收成矮条是展示层的事，不改状态、不删档）；
 *  - 取消勾选：卡片保留在「已完成」完整展示留档；
 *  - 开关落盘，轮询指纹随开关变化，刷新页面 / 重建核心后仍一致；
 *  - 主面板与独立看板两条前端都按 board.settings.autoCancelOnDone 渲染已完成留档区。
 */

const ROOT = path.resolve(import.meta.dirname, '..');
const CLIENT = path.join(ROOT, 'lib', 'client.js');
const STANDALONE = path.join(ROOT, 'server', 'kanban-standalone.html');
const POLL_URL = '/dsh-agent-butler/api/poll?project=main&logLimit=120';

function makeHarness() {
  const root = tmpDir('butler-archive-toggle-');
  const core = new ButlerCore({ rootDir: root });
  // 只测留档开关，别让自动派发/执行层干扰夹具建卡。
  core.setSettings({ autoDispatch: false, spawnWorkers: false });
  const routes = new Map();
  registerButlerRoutes(
    { webServer: { register(route) { routes.set(route.path, route.handler); } } },
    { core, packageRoot: ROOT, log: () => {} },
  );

  const call = async (routePath, { url = routePath, body, method, headers = {} } = {}) => {
    const res = {
      statusCode: 0,
      headers: {},
      body: '',
      setHeader(name, value) { this.headers[name.toLowerCase()] = value; },
      end(chunk) { this.body = String(chunk ?? ''); },
    };
    const listeners = {};
    const req = {
      url,
      method: method ?? (body === undefined ? 'GET' : 'POST'),
      body,
      headers,
      on(event, fn) {
        (listeners[event] = listeners[event] || []).push(fn);
        return req;
      },
    };
    const handler = routes.get(routePath.split('?')[0]);
    assert.equal(typeof handler, 'function', `路由未注册：${routePath}`);
    const pending = handler(req, res);
    await Promise.resolve();
    await pending;
    return { statusCode: res.statusCode, headers: res.headers, payload: res.body ? JSON.parse(res.body) : null };
  };

  return { root, core, call };
}

/** 建一张卡 → 派发 → 写合格工件 → 提交，停在 review 等人工/路由通过。 */
function readyForReview(root, core, index) {
  const acceptanceCriteria = 'require: ok\nmin_bytes: 2';
  // 归属校验之后派发只认挂接到部门且可派单的角色；tech-engineer 是精简组织里的技术入口。
  const added = core.addTask({ title: `留档样例 ${index}`, suggestedRole: 'tech-engineer', acceptanceCriteria });
  const taskId = added.task?.id ?? added.id ?? `t-${String(index).padStart(3, '0')}`;
  core.dispatchTask({ taskId, workerId: 'tech-engineer', targetFiles: [] });
  const rel = `out/archive-${index}.txt`;
  fs.mkdirSync(path.join(root, 'out'), { recursive: true });
  fs.writeFileSync(path.join(root, rel), 'ok done');
  const submitted = core.submitArtifact({ taskId, artUrl: rel, summary: '留档开关回归工件' });
  assert.equal(submitted.task.status, 'review');
  return taskId;
}

test('r-708 #4：留档开关经 HTTP 落盘，轮询指纹跟随，取消勾选后已完成卡仍完整留档', async () => {
  const { root, core, call } = makeHarness();
  const settingsPath = '/dsh-agent-butler/api/settings';
  const boardPath = '/dsh-agent-butler/api/board?project=main';
  const disk = settingsFile(core.store);

  // 默认勾选：已完成走「收起」展示，但状态就是 done。
  const first = readyForReview(root, core, 1);
  const onPoll = await call(POLL_URL);
  assert.equal(onPoll.statusCode, 200);
  assert.equal(onPoll.payload.board.projects[0].lanes.done.length, 0);
  const etagOn = onPoll.headers.etag;
  assert.ok(etagOn, '轮询必须带 ETag，客户端才能判断要不要重画');
  assert.equal(onPoll.payload.board.settings.autoCancelOnDone, true);

  const approvedOn = await call('/dsh-agent-butler/api/review', { body: { task_id: first, status: 'approve' } });
  assert.equal(approvedOn.statusCode, 200);
  assert.equal(approvedOn.payload.task.status, 'done');
  assert.equal(approvedOn.payload.task.autoClosed, false);
  assert.equal(approvedOn.payload.autoClosed, false);

  const pollAfterOn = await call(POLL_URL, { headers: { 'if-none-match': etagOn } });
  assert.equal(pollAfterOn.statusCode, 200, 'approve 改动了板子，旧 ETag 不能被当成没变化');
  let project = pollAfterOn.payload.board.projects[0];
  assert.deepEqual(project.lanes.done.map((task) => task.id), [first], '勾选状态下卡也在 done 里，收起只是展示层');
  assert.equal(project.cancelled.length, 0, '收起不是取消：不得把已完成卡写进 cancelled 归档');
  assert.equal(project.stats.done, 1);
  assert.equal(core.store.readBoard().projects.main.tasks[first].status, 'done');
  let etag = pollAfterOn.headers.etag;
  const notModified = await call(POLL_URL, { headers: { 'if-none-match': etag } });
  assert.equal(notModified.statusCode, 304, '没有任何改动时保持 304，不反复重画');

  // 取消勾选：POST 返回落盘值，settings.json 与下一次轮询都立刻反映 false。
  const off = await call(settingsPath, { body: { auto_cancel_on_done: false } });
  assert.equal(off.statusCode, 200);
  assert.equal(off.payload.autoCancelOnDone, false);
  assert.equal(JSON.parse(fs.readFileSync(disk, 'utf8')).autoCancelOnDone, false);
  assert.equal(readSettings(core.store).autoCancelOnDone, false);

  const pollOff = await call(POLL_URL, { headers: { 'if-none-match': etag } });
  assert.equal(pollOff.statusCode, 200, '开关变了指纹必须变，否则刷新后界面会停在旧状态');
  assert.ok(pollOff.headers.etag && pollOff.headers.etag !== etag, '关掉开关后的 ETag 应与之前不同');
  etag = pollOff.headers.etag;
  assert.equal(pollOff.payload.board.settings.autoCancelOnDone, false);
  project = pollOff.payload.board.projects[0];
  assert.deepEqual(project.lanes.done.map((task) => task.id), [first], '取消勾选后首张卡仍在「已完成」留档');
  assert.equal(project.cancelled.length, 0, '取消勾选只是展示完整；卡片仍在 done，不在 cancelled');
  const rawFirst = core.store.readBoard().projects.main.tasks[first];
  assert.equal(rawFirst.status, 'done');
  assert.ok(!rawFirst.autoClosed, '取消勾选后磁盘上的卡仍是没有 autoClosed 标记的已完成卡');

  // 重新进入页面 = 新客户端/新核心从磁盘读：仍然完整展示，状态一致。
  const reopened = new ButlerCore({ rootDir: root });
  assert.equal(reopened.settings().autoCancelOnDone, false);
  const freshBoard = await call(boardPath);
  assert.equal(freshBoard.payload.settings.autoCancelOnDone, false);
  assert.deepEqual(freshBoard.payload.projects[0].lanes.done.map((task) => task.id), [first]);
  const pollFresh = await call(POLL_URL);
  assert.equal(pollFresh.payload.board.settings.autoCancelOnDone, false);
  assert.equal(pollFresh.payload.board.projects[0].lanes.done.length, 1);

  // 取消勾选期间再通过一张：依旧停在 done 留档，不因开关关闭而改写数据。
  const second = readyForReview(root, core, 2);
  const approvedOff = await call('/dsh-agent-butler/api/review', { body: { task_id: second, status: 'approve' } });
  assert.equal(approvedOff.statusCode, 200);
  assert.equal(approvedOff.payload.task.status, 'done');
  const pollBoth = await call(POLL_URL, { headers: { 'if-none-match': etag } });
  assert.equal(pollBoth.statusCode, 200);
  assert.deepEqual(pollBoth.payload.board.projects[0].lanes.done.map((task) => task.id), [first, second]);
  assert.equal(pollBoth.payload.board.settings.autoCancelOnDone, false);
  etag = pollBoth.headers.etag;

  // 再勾选：开关回到 true、新 ETag 生效；已完成的卡依然在 done 里（只是重新被收起）。
  const onAgain = await call(settingsPath, { body: { auto_cancel_on_done: true } });
  assert.equal(onAgain.statusCode, 200);
  assert.equal(onAgain.payload.autoCancelOnDone, true);
  const pollOnAgain = await call(POLL_URL, { headers: { 'if-none-match': etag } });
  assert.equal(pollOnAgain.statusCode, 200);
  assert.notEqual(pollOnAgain.headers.etag, etag);
  assert.equal(pollOnAgain.payload.board.settings.autoCancelOnDone, true);
  assert.deepEqual(pollOnAgain.payload.board.projects[0].lanes.done.map((task) => task.id), [first, second]);
  assert.equal(readSettings(core.store).autoCancelOnDone, true);
});

test('r-708 #4：主面板开关与 approve 的展示联动（源码契约）', () => {
  const source = fs.readFileSync(CLIENT, 'utf8');
  // 勾选态由服务端 settings 决定；收起/展开不写回状态、不删卡。
  assert.match(source, /const autoCollapse = board\?\.settings\?\.autoCancelOnDone !== false;/);
  assert.match(source, /autoCollapse \? \(collapsed \? '已收起 · 点击展开' : '点击收起'\) : '自动收起已关 · 完整展示'/);
  assert.match(source, /if \(autoCollapse\) setDoneOpen\(\(value\) => !value\)/);
  // 开关：读 POST 返回的落盘值并立即更新 board.settings，不押在下一拍轮询。
  assert.match(source, /post\(`\$\{API\}\/settings`, \{ auto_cancel_on_done: Boolean\(next\) \}\)/);
  assert.match(source, /const enabled = payload\?\.autoCancelOnDone \?\? payload\?\.settings\?\.autoCancelOnDone \?\? Boolean\(next\);/);
  assert.match(source, /setBoard\(\(prev\) => \(prev \? \{ \.\.\.prev, settings: \{ \.\.\.\(prev\.settings \?\? \{\}\), autoCancelOnDone: enabled \} \} : prev\)\)/);
  assert.match(source, /if \(enabled\) setDoneOpen\(false\);/);
  // approve 成功后才收起：失败分支（post 抛错）到不了 setDoneOpen(false)。
  assert.match(source, /await post\(`\$\{API\}\/review`, \{ task_id: taskId, status: 'approve' \}\);\s*\/\/[^\n]*\n\s*\/\/[^\n]*\n\s*\/\/[^\n]*\n\s*setDoneOpen\(false\);/);
  // guard 把成功/失败告诉调用方，不再吞掉结果。
  assert.match(source, /await refresh\(\);\s*return true;/);
  assert.match(source, /setError\(String\(cause\?\.message \|\| cause\)\);\s*return false;/);
});

test('r-708 #4：独立看板（/kanban）同样按开关渲染已完成留档条，而不是永远隐藏已完成', () => {
  const html = fs.readFileSync(STANDALONE, 'utf8');
  // 留档条是三列泳道之外的独立区域，保留原来的三列未完成泳道布局。
  assert.match(html, /\.done-archive \{ grid-column: 1 \/ -1;/);
  assert.match(html, /\.done-archive\.collapsed \{ height: 46px; \}/);
  assert.match(html, /\.done-archive-head \{ display: flex; align-items: center; gap: 8px; width: 100%; height: 44px;/);
  // 勾选（或未配置，默认开）→ 收起矮条；取消勾选 → 永远完整展示。
  assert.match(html, /var autoCollapse = !\(state\.board && state\.board\.settings && state\.board\.settings\.autoCancelOnDone === false\);/);
  assert.match(html, /var doneCollapsed = autoCollapse && !state\.doneOpen;/);
  assert.match(html, /var doneCards = \(project && project\.lanes && project\.lanes\.done\) \|\| \[\];/);
  assert.match(html, /if \(!doneCollapsed\) \{\s*archive\.appendChild\(el\('div', \{ class: 'done-archive-body' \}, doneCards\.length\s*\? doneCards\.map\(cardFor\)/);
  assert.match(html, /doneCollapsed \? '已收起 · 点击展开' : '点击收起'\) : '完成即收起已关 · 完整留档展示'/);
  // 组织页复选框同样只在显式 false 时取消勾选；默认开启与主面板一致。
  assert.match(html, /var autoClose = !\(state\.board && state\.board\.settings && state\.board\.settings\.autoCancelOnDone === false\);/);
  // 保存失败：api() 对非 2xx / ok:false 抛错；错误写进 state.error 由 render 展示，state 未被改，复选框回弹。
  assert.match(html, /if \(!response\.ok \|\| \(payload && payload\.ok === false\)\)/);
  assert.match(html, /state\.error = '保存失败：' \+ \(error && error\.message \? error\.message : error\);\s*render\(\);/);
  // 头部只在允许收起时可点；取消勾选后按钮禁用、始终展开。
  assert.match(html, /disabled: autoCollapse \? null : 'disabled'/);
  assert.match(html, /if \(!autoCollapse\) return;\s*state\.doneOpen = !state\.doneOpen;\s*render\(\);/);
  // 开关：走统一 post/fetch，按服务端返回更新 state 并在失败时回滚重画。
  assert.match(html, /post\(API \+ '\/settings', \{ auto_cancel_on_done: toggle\.checked \}\)/);
  assert.match(html, /state\.board\.settings = Object\.assign\(\{\}, state\.board\.settings \|\| \{\}, \{ autoCancelOnDone: enabled \}\);/);
  assert.match(html, /if \(enabled\) state\.doneOpen = false;/);
  // approve 成功回调里重新折叠（开关关闭时 autoCollapse=false，不受影响）。
  assert.match(html, /post\(API \+ '\/review', \{ task_id: task\.id, status: 'approve' \}\)\.then\(function \(payload\) \{[\s\S]*?state\.doneOpen = false;[\s\S]*?return payload;/);
  // 旧的“只展示三个未完成泳道”仍然成立：done 不加入网格。
  assert.match(html, /VISIBLE_LANES = LANES\.filter\(function \(lane\) \{ return lane\.key !== 'done'; \}\);/);
});
