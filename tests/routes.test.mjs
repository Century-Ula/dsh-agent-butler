import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { ButlerCore } from '../lib/core.js';
import { upsertRole } from '../lib/roster.js';
import { registerButlerRoutes } from '../lib/routes.js';
import { tmpDir } from './_tmp.mjs';

/**
 * Regression cover for the HTTP half.
 *
 * The bug this file guards: both UIs (plugin panel and standalone kanban) post
 * `snake_case` (`acceptance_criteria`, `task_id`, `worker_id`, ...), while core
 * methods take `camelCase`. Passing the body straight through made every
 * "新建任务卡" click fail with 400 INVALID_ACCEPTANCE — invisible to the tool
 * tests, which never touch the HTTP layer.
 */
function makeHarness() {
  const root = tmpDir('butler-routes-');
  // 手动派发也必须走真实组织归属：夹具角色挂进技术组。
  const seedStore = { base: path.join(root, '.dsh-butler') };
  for (const id of ['w1', 'w2', 'w3', 'w-http', 'w-other']) {
    upsertRole(seedStore, { id, name: id, departmentId: 'tech-center', parentId: 'tech-lead', agentClass: 'tech-engineer', kinds: ['code'], duties: ['work'], capacity: 2, enabled: true, dispatchable: true });
  }
  const core = new ButlerCore({ rootDir: root });
  // v1.8.0：建卡即自动派人。这些用例测的是「手动派发 / 停在 queue」的语义，
  // 所以在夹具里关掉自动派发；自动派发本身由专门的用例覆盖。
  core.setSettings({ autoDispatch: false });
  const routes = new Map();
  const ctx = {
    webServer: {
      register(route) {
        routes.set(route.path, route.handler);
      },
    },
  };
  registerButlerRoutes(ctx, { core, packageRoot: path.resolve(import.meta.dirname, '..'), log: () => {} });

  const call = async (routePath, { url = routePath, body, method, headers = null } = {}) => {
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
    const listeners = {};
    const req = {
      url,
      method: method ?? (body === undefined ? 'GET' : 'POST'),
      body,
      headers: headers ?? {},
      on(event, fn) {
        (listeners[event] = listeners[event] || []).push(fn);
        return req;
      },
    };
    const pending = routes.get(routePath)(req, res);
    await Promise.resolve();
    if (body && !req.body) {
      (listeners.data || []).forEach((fn) => fn(JSON.stringify(body)));
      (listeners.end || []).forEach((fn) => fn());
    }
    await pending;
    return { statusCode: res.statusCode, headers: res.headers, payload: res.body ? JSON.parse(res.body) : null };
  };

  return { root, core, routes, call };
}

  test('路由：注册 30 条端点（webServer.register 探针命中）', () => {
  const { routes } = makeHarness();
  // v2.2.0 新增 /api/executor（执行层能力探测）与 /api/archive（归档旧卡）：23 → 25
  // v2.2.1 新增 /api/architecture（树状架构契约，供面板与独立看板共用）：25 → 26
  // v2.3.2 新增 /api/poll（C4 轮询聚合）：26 → 27
  // v2.8.0 新增 /api/task-text（卡片「展开全文」）：28 → 29
    assert.equal(routes.size, 30);
  for (const routePath of [
    '/dsh-agent-butler/api/health',
    '/dsh-agent-butler/api/board',
    '/dsh-agent-butler/api/tasks',
    '/dsh-agent-butler/api/logs',
    '/dsh-agent-butler/api/add_task',
    '/dsh-agent-butler/api/dispatch',
    '/dsh-agent-butler/api/review',
    '/dsh-agent-butler/api/cancel',
    '/dsh-agent-butler/api/inbox',
    '/dsh-agent-butler/api/role',
    '/dsh-agent-butler/api/ack',
    '/dsh-agent-butler/api/requests',
    '/dsh-agent-butler/api/capture',
    '/dsh-agent-butler/api/ingest',
    '/dsh-agent-butler/api/ignore',
    '/dsh-agent-butler/api/roster',
    '/dsh-agent-butler/api/scan',
    '/dsh-agent-butler/api/executor',
    '/dsh-agent-butler/api/archive',
    '/dsh-agent-butler/api/architecture',
    '/dsh-agent-butler/kanban',
  ]) {
    assert.ok(routes.has(routePath), `缺少路由 ${routePath}`);
  }
});

test('路由：GET /api/architecture 返回树状契约', async () => {
  const { call } = makeHarness();
  const { statusCode, payload } = await call('/dsh-agent-butler/api/architecture');
  assert.equal(statusCode, 200);
  assert.equal(payload.ok, true);
  assert.equal(payload.schema, 'dsh.plugin-tree/1');
  assert.equal(payload.plugin.id, 'dsh-agent-butler');
  assert.equal(payload.tree.id, 'root');
  assert.equal(payload.tree.kind, 'plugin');
  assert.equal(payload.stats.modules, 7);
    assert.equal(payload.stats.tools, 30);
    assert.equal(payload.stats.routes, 30);
});

/**
 * v2.3.2（C4 · 文档方案 4）：/api/poll 把前端每拍的 5 个接口合成 1 个，
 * 并且 ETag 必须来自「轻量指纹」（文件 stat + 进程内写次数）：
 * 数据没变就回 304 且不序列化，数据一变指纹就得变——否则前端会看不到新状态。
 */
test('路由：/api/poll 聚合五个子块，且指纹变了才回 200', async () => {
  const { core, call } = makeHarness();
  const first = await call('/dsh-agent-butler/api/poll', { url: '/dsh-agent-butler/api/poll?project=main&logLimit=50' });
  assert.equal(first.statusCode, 200);
  assert.equal(first.payload.ok, true);
  assert.ok(first.payload.board, 'board 子块必须在');
  assert.ok(Array.isArray(first.payload.logs?.entries), 'logs 子块必须在');
  assert.ok(Array.isArray(first.payload.requests?.requests), 'requests 子块必须在');
  assert.ok(first.payload.roster, 'roster 子块必须在');
  assert.ok(first.payload.executor, 'executor 子块必须在');
  const etag = first.headers.etag;
  assert.match(String(etag), /^W\//, 'ETag 必须是弱 ETag');

  // 板子没动：同一枚 if-none-match 必须换回 304，而且不返回 body。
  const unchanged = await call('/dsh-agent-butler/api/poll', {
    url: '/dsh-agent-butler/api/poll?project=main&logLimit=50',
    headers: { 'if-none-match': etag },
  });
  assert.equal(unchanged.statusCode, 304);
  assert.equal(unchanged.payload, null);

  // 板子动了：指纹必须跟着变，否则看板会一直停在旧状态。
  core.addTask({ title: '指纹要跟着写操作变', goal: '写一次板子', projectId: 'main', acceptanceCriteria: 'min_bytes: 1' });
  const changed = await call('/dsh-agent-butler/api/poll', {
    url: '/dsh-agent-butler/api/poll?project=main&logLimit=50',
    headers: { 'if-none-match': etag },
  });
  assert.equal(changed.statusCode, 200);
  assert.notEqual(changed.headers.etag, etag);
  const main = (changed.payload.board?.projects ?? []).find((row) => row.id === 'main');
  assert.ok(main, '聚合返回的板子里要有 main 项目');
  assert.ok((main.stats?.queue ?? 0) >= 1, '新卡要出现在 main 的 queue 泳道统计里');
});

test('路由：add_task 接受前端实际发送的 snake_case 字段', async () => {
  const { call } = makeHarness();
  const created = await call('/dsh-agent-butler/api/add_task', {
    body: { title: 'snake_case 建卡', acceptance_criteria: 'require: 通过\nmin_bytes: 4', project_id: 'ui' },
  });
  assert.equal(created.statusCode, 200);
  assert.equal(created.payload.ok, true);
  assert.equal(created.payload.projectId, 'ui');
  assert.equal(created.payload.parsedRules.length, 2);
});

test('路由：add_task 同时兼容 camelCase 调用方', async () => {
  const { call } = makeHarness();
  const created = await call('/dsh-agent-butler/api/add_task', {
    body: { title: 'camelCase 建卡', acceptanceCriteria: 'require: 通过' },
  });
  assert.equal(created.statusCode, 200);
  assert.equal(created.payload.parsedRules.length, 1);
});

test('路由：缺少验收标准 → 400 INVALID_ACCEPTANCE', async () => {
  const { call } = makeHarness();
  const created = await call('/dsh-agent-butler/api/add_task', { body: { title: '无验收' } });
  assert.equal(created.statusCode, 400);
  assert.equal(created.payload.code, 'INVALID_ACCEPTANCE');
});

test('路由：dispatch 用 snake_case 派发并加锁', async () => {
  const { call } = makeHarness();
  const created = await call('/dsh-agent-butler/api/add_task', {
    body: { title: '派发', acceptance_criteria: 'require: x' },
  });
  const dispatched = await call('/dsh-agent-butler/api/dispatch', {
    body: { task_id: created.payload.id, worker_id: 'w-http', target_files: ['src/a.js', 'src/b.js'] },
  });
  assert.equal(dispatched.statusCode, 200);
  assert.equal(dispatched.payload.task.status, 'work');
  assert.deepEqual(dispatched.payload.locks.map((lock) => lock.resource).sort(), ['src/a.js', 'src/b.js']);

  const conflict = await call('/dsh-agent-butler/api/dispatch', {
    body: { task_id: created.payload.id, worker_id: 'w-other', target_files: ['src/a.js'] },
  });
  assert.equal(conflict.statusCode, 400);
  assert.equal(conflict.payload.code, 'RESOURCE_LOCKED');
});

test('路由：review 空反馈 → 400 FEEDBACK_REQUIRED；带反馈 → 回 queue 并释放锁', async () => {
  const { root, core, call } = makeHarness();
  const created = await call('/dsh-agent-butler/api/add_task', {
    body: { title: '驳回', acceptance_criteria: 'require: 人工返工意见要求的产物' },
  });
  await call('/dsh-agent-butler/api/dispatch', {
    body: { task_id: created.payload.id, worker_id: 'w-http', target_files: ['a.js'] },
  });
  fs.writeFileSync(path.join(root, 'a.js'), '产物内容', 'utf8');
  core.submitArtifact({ taskId: created.payload.id, artUrl: 'a.js', summary: 'v1' });

  const empty = await call('/dsh-agent-butler/api/review', {
    body: { task_id: created.payload.id, status: 'reject', feedback: '' },
  });
  assert.equal(empty.statusCode, 400);
  assert.equal(empty.payload.code, 'FEEDBACK_REQUIRED');

  const rejected = await call('/dsh-agent-butler/api/review', {
    body: { task_id: created.payload.id, status: 'reject', feedback: '请补充路由守卫' },
  });
  assert.equal(rejected.statusCode, 200);
  assert.equal(rejected.payload.task.status, 'queue');
  assert.equal(rejected.payload.task.rejectCount, 1);
  assert.deepEqual(rejected.payload.freedLocks, ['a.js']);
});

test('路由：只有待自查状态才允许裁决（ILLEGAL_REVIEW 守门）', async () => {
  const { call } = makeHarness();
  const created = await call('/dsh-agent-butler/api/add_task', {
    body: { title: '排队中', acceptance_criteria: 'require: x' },
  });
  const early = await call('/dsh-agent-butler/api/review', {
    body: { task_id: created.payload.id, status: 'approve' },
  });
  assert.equal(early.statusCode, 400);
  assert.equal(early.payload.code, 'ILLEGAL_REVIEW');
});

test('路由：board / tasks / logs 查询参数生效', async () => {
  const { call } = makeHarness();
  await call('/dsh-agent-butler/api/add_task', { body: { title: 'A', acceptance_criteria: 'require: x', project_id: 'p1' } });
  await call('/dsh-agent-butler/api/add_task', { body: { title: 'B', acceptance_criteria: 'require: x' } });

  const board = await call('/dsh-agent-butler/api/board', { url: '/dsh-agent-butler/api/board?project=p1' });
  assert.equal(board.statusCode, 200);
  assert.equal(board.payload.projects.length, 1);
  assert.equal(board.payload.projects[0].id, 'p1');

  const queued = await call('/dsh-agent-butler/api/tasks', { url: '/dsh-agent-butler/api/tasks?status=queue' });
  assert.equal(queued.payload.tasks.length, 2);

  const logs = await call('/dsh-agent-butler/api/logs', { url: '/dsh-agent-butler/api/logs?limit=1' });
  assert.equal(logs.payload.entries.length, 1);
});

test('路由：cancel 用 snake_case 取消任务', async () => {
  const { call } = makeHarness();
  const created = await call('/dsh-agent-butler/api/add_task', {
    body: { title: '取消我', acceptance_criteria: 'require: x' },
  });
  const cancelled = await call('/dsh-agent-butler/api/cancel', {
    body: { task_id: created.payload.id, reason: '需求取消' },
  });
  assert.equal(cancelled.statusCode, 200);
  assert.equal(cancelled.payload.task.status, 'cancelled');
});

test('路由：kanban 端点直接吐出独立看板 HTML', async () => {
  const { routes } = makeHarness();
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
  await routes.get('/dsh-agent-butler/kanban')({ url: '/dsh-agent-butler/kanban' }, res);
  assert.equal(res.statusCode, 200);
  assert.match(res.headers['content-type'], /text\/html/);
  assert.match(res.body, /待处理/);
  assert.match(res.body, /dsh-agent-butler\/api/);
});

test('路由：health 报告可写性与锁 TTL', async () => {
  const { call } = makeHarness();
  const health = await call('/dsh-agent-butler/api/health');
  assert.equal(health.statusCode, 200);
  assert.equal(health.payload.ok, true);
  assert.equal(health.payload.writable, true);
  assert.equal(typeof health.payload.lockTtlMs, 'number');
});

test('路由：UI 打回写收件箱并尽力唤醒，ack 后清空', async () => {
  const { root, core, call } = makeHarness();
  const created = await call('/dsh-agent-butler/api/add_task', {
    body: { title: '打回进收件箱', acceptance_criteria: 'require: 通过' },
  });
  const taskId = created.payload.id;
  await call('/dsh-agent-butler/api/dispatch', { body: { task_id: taskId, worker_id: 'w1' } });
  fs.writeFileSync(path.join(root, 'draft.md'), '初稿');
  core.submitArtifact({ taskId, artUrl: 'draft.md', summary: '初稿已交' });

  const rejected = await call('/dsh-agent-butler/api/review', {
    body: { task_id: taskId, status: 'reject', feedback: '请补测试说明' },
  });
  assert.equal(rejected.statusCode, 200);
  assert.equal(rejected.payload.task.status, 'queue');
  assert.ok(rejected.payload.inboxEntry, 'UI 驳回必须留下提醒');
  // 该 harness 没有 subagents 服务：唤醒失败要如实回报，而不是 500
  assert.equal(rejected.payload.wake.ok, false);
  assert.equal(rejected.payload.wake.code, 'NO_SUBAGENTS');

  const inbox = await call('/dsh-agent-butler/api/inbox');
  assert.equal(inbox.payload.inbox.count, 1);
  assert.equal(inbox.payload.inbox.latest.taskId, taskId);

  const health = await call('/dsh-agent-butler/api/health');
  assert.equal(health.payload.inbox.count, 1);

  const acked = await call('/dsh-agent-butler/api/ack', { body: { task_id: taskId } });
  assert.equal(acked.payload.removed, 1);
  assert.equal(acked.payload.remaining, 0);
  const after = await call('/dsh-agent-butler/api/inbox');
  assert.equal(after.payload.inbox.count, 0);
});

test('路由：工具侧（Router 自己）驳回不进收件箱', async () => {
  const { root, core, call } = makeHarness();
  const created = await call('/dsh-agent-butler/api/add_task', {
    body: { title: 'Router 自查驳回', acceptance_criteria: 'require: 通过' },
  });
  const taskId = created.payload.id;
  await call('/dsh-agent-butler/api/dispatch', { body: { task_id: taskId, worker_id: 'w1' } });
  fs.writeFileSync(path.join(root, 'draft2.md'), '初稿');
  core.submitArtifact({ taskId, artUrl: 'draft2.md', summary: '初稿' });

  const rejected = core.reviewTask({ taskId, status: 'reject', feedback: '还差一点' });
  assert.equal(rejected.inboxEntry, undefined);
  const inbox = await call('/dsh-agent-butler/api/inbox');
  assert.equal(inbox.payload.inbox.count, 0);
});

test('路由：GET /api/role 返回角色面板，未知角色走 400 + ROLE_NOT_FOUND', async () => {
  const { core, call } = makeHarness();
  const created = core.addTask({ title: '前端改样式', acceptance: 'min_bytes: 10' });
  core.dispatchTask({ taskId: created.id, workerId: 'tech-engineer', targetFiles: [] });
  core.logEvent({ taskId: created.id, level: 'info', message: '先读 styles.css，再决定改哪一层' });

  const ok = await call('/dsh-agent-butler/api/role', { url: '/dsh-agent-butler/api/role?role=tech-engineer&limit=20' });
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.payload.ok, true);
  assert.equal(ok.payload.role.id, 'tech-engineer');
  assert.equal(ok.payload.counts.work, 1);
  // 时间线必须同时含宿主事件与旁路日志，否则面板只剩一半信息。
  assert.ok(ok.payload.timeline.some((item) => item.type === 'task_dispatched'));
  assert.ok(ok.payload.timeline.some((item) => item.type === 'worker_log'));

  const byName = await call('/dsh-agent-butler/api/role', { url: '/dsh-agent-butler/api/role?role=%E6%8A%80%E6%9C%AF%E5%B7%A5%E7%A8%8B%E5%B8%88' });
  assert.equal(byName.payload.role.id, 'tech-engineer');

  const missing = await call('/dsh-agent-butler/api/role', { url: '/dsh-agent-butler/api/role?role=nope' });
  assert.equal(missing.statusCode, 400);
  assert.equal(missing.payload.code, 'ROLE_NOT_FOUND');
});

test('路由：/api/settings 读开关、改开关，并反映在 board 上', async () => {
  const { routes, call } = makeHarness();
  const settingsPath = '/dsh-agent-butler/api/settings';
  assert.ok(routes.has(settingsPath), '缺少 /api/settings');

  const read = await call(settingsPath, { method: 'GET' });
  assert.equal(read.statusCode, 200);
  assert.equal(read.payload.autoCancelOnDone, true);

  const off = await call(settingsPath, { method: 'POST', body: { auto_cancel_on_done: false } });
  assert.equal(off.statusCode, 200);
  assert.equal(off.payload.autoCancelOnDone, false);

  const board = await call('/dsh-agent-butler/api/board', { method: 'GET' });
  assert.equal(board.payload.settings.autoCancelOnDone, false);

  // camelCase 也认，且空 body 不改值
  const camel = await call(settingsPath, { method: 'POST', body: { autoCancelOnDone: true } });
  assert.equal(camel.payload.autoCancelOnDone, true);
  const noop = await call(settingsPath, { method: 'POST', body: {} });
  assert.equal(noop.payload.autoCancelOnDone, true);

  // v1.8.0：自动派发开关也要能从面板改，且只改这一项
  const dispatchOff = await call(settingsPath, { method: 'POST', body: { auto_dispatch: false } });
  assert.equal(dispatchOff.payload.autoDispatch, false);
  assert.equal(dispatchOff.payload.autoCancelOnDone, true, '只传 auto_dispatch 不能把别的开关带下去');
  const dispatchOn = await call(settingsPath, { method: 'POST', body: { autoDispatch: true } });
  assert.equal(dispatchOn.payload.autoDispatch, true);
});

test('路由：/api/add_task 回执带上自动派发结果', async () => {
  const { routes, call } = makeHarness();
  assert.ok(routes.has('/dsh-agent-butler/api/add_task'));
  const on = await call('/dsh-agent-butler/api/settings', { method: 'POST', body: { auto_dispatch: true } });
  assert.equal(on.payload.autoDispatch, true);

  const added = await call('/dsh-agent-butler/api/add_task', {
    method: 'POST',
    body: { title: '给 README 补一节安装说明', acceptance_criteria: 'min_bytes: 200' },
  });
  assert.equal(added.statusCode, 200);
  assert.equal(added.payload.status, 'work');
  assert.equal(added.payload.autoDispatch.ok, true);
  assert.equal(added.payload.autoDispatch.workerId, 'tech-engineer');

  // 面板读到的四泳道里，这张卡应当在「执行中」而不是「待处理」
  const board = await call('/dsh-agent-butler/api/board', { method: 'GET' });
  const project = board.payload.projects[0];
  assert.equal(project.lanes.work.length, 1);
  assert.equal(project.lanes.queue.length, 0);
});

test('路由：/api/settings 能读改 capture_im，且不影响其它开关', async () => {
  const { routes, call } = makeHarness();
  assert.ok(routes.has('/dsh-agent-butler/api/settings'));

  const read = await call('/dsh-agent-butler/api/settings', { method: 'GET' });
  assert.equal(read.payload.captureIm, false, 'QQ/IM 需求默认不进收件箱');

  const on = await call('/dsh-agent-butler/api/settings', { method: 'POST', body: { capture_im: true } });
  assert.equal(on.payload.captureIm, true);
  assert.equal(on.payload.autoCancelOnDone, true, '只改这一项，不能把别的开关冲掉');

  const board = await call('/dsh-agent-butler/api/board', { method: 'GET' });
  assert.equal(board.payload.settings.captureIm, true, '面板读到的设置要跟写进去的一致');

  // 机器人的话仍然由那条会话自己回答：只有打开 captureIm 之后才进收件箱
  const qq = { role: 'user', content: [{ type: 'text', text: '查一下WTMMSAP玩家社区建立的时间' }], source: { kind: 'user', rpcId: 'qq-abc' } };
  const captured = await call('/dsh-agent-butler/api/capture', { method: 'POST', body: { message: qq } });
  assert.equal(captured.payload.captured, true);
});

test('路由：/api/settings 可单独关闭自动删除待处理信件，兼容两种字段名', async () => {
  const { routes, call } = makeHarness();
  const settingsPath = '/dsh-agent-butler/api/settings';
  assert.ok(routes.has(settingsPath));
  const read = await call(settingsPath, { method: 'GET' });
  assert.equal(read.payload.autoDeletePendingRequests, true);
  const ingestBefore = read.payload.autoIngest;
  const dispatchBefore = read.payload.autoDispatch;

  const off = await call(settingsPath, { method: 'POST', body: { auto_delete_pending_requests: false } });
  assert.equal(off.statusCode, 200);
  assert.equal(off.payload.autoDeletePendingRequests, false);
  assert.equal(off.payload.autoIngest, ingestBefore, '取消自动删除不应改变自动拆解');
  assert.equal(off.payload.autoDispatch, dispatchBefore, '取消自动删除不应改变自动派发');

  const board = await call('/dsh-agent-butler/api/board', { method: 'GET' });
  assert.equal(board.payload.settings.autoDeletePendingRequests, false);
  const poll = await call('/dsh-agent-butler/api/poll', { method: 'GET' });
  assert.equal(poll.payload.board.settings.autoDeletePendingRequests, false);

  const on = await call(settingsPath, { method: 'POST', body: { autoDeletePendingRequests: true } });
  assert.equal(on.payload.autoDeletePendingRequests, true);
  assert.equal(on.payload.autoIngest, ingestBefore);
  assert.equal(on.payload.autoDispatch, dispatchBefore);
});

test('路由：/api/watchdog 只读扫描 + 只能改规则，不能借此动卡', async () => {
  const { routes, core, call } = makeHarness();
  assert.ok(routes.has('/dsh-agent-butler/api/watchdog'));
  core.setSettings({ autoDispatch: false });

  const task = core.addTask({ title: '在制的活', acceptance: 'require: x' });
  core.dispatchTask({ taskId: task.id, workerId: 'tech-engineer', targetFiles: [] });
  core.store.withBoard((board) => {
    board.projects.main.tasks[task.id].updatedAt = new Date(Date.now() - 3 * 3600 * 1000).toISOString();
  });

  const scan = await call('/dsh-agent-butler/api/watchdog', { method: 'GET' });
  assert.equal(scan.payload.ok, true);
  assert.ok(scan.payload.watchdog.findings.some((item) => item.kind === 'stalled'), '应该报卡住');
  assert.equal(scan.payload.rules.staleMinutes, 45);

  // 查询参数只是本次扫描的阈值，不改落盘规则
  const probe = await call('/dsh-agent-butler/api/watchdog', { method: 'GET', url: '/dsh-agent-butler/api/watchdog?stale_minutes=999' });
  assert.equal(probe.payload.watchdog.staleMinutes, 999);
  assert.equal(probe.payload.rules.staleMinutes, 45, '查询参数不该改规则');

  // POST 只改规则
  const saved = await call('/dsh-agent-butler/api/watchdog', { method: 'POST', body: { stale_minutes: 20, router_prompt_extra: '- 先别自动派给 docs' } });
  assert.equal(saved.payload.rules.staleMinutes, 20);
  assert.match(saved.payload.rules.routerPromptExtra, /docs/);
  assert.equal(saved.payload.watchdog.staleMinutes, 20, '写入后立刻用新阈值扫');
  assert.equal(core.listTasks({ status: 'work' }).count, 1, '巡查不能顺手把卡改掉');
});

/**
 * v2.3.2（C1）回归：宿主的 `register()` 返回的是真正的注销函数。
 *
 * 生产事故：v2.3.1 丢弃返回值、卸载时只清本地数组 → 插件热重载后新实例 26 条
 * 路由全部 `duplicate exact route`，`/api/*` 由旧实例应答（journal 06:48:02Z）。
 * 这个用例用「Map + 重复即抛错 + 返回注销函数」还原宿主真实语义。
 */
test('路由：register 返回的 disposer 会被真正调用，同进程二次注册不再 duplicate', () => {
  const root = tmpDir('butler-routes-dispose-');
  const core = new ButlerCore({ rootDir: root });
  const table = new Map();
  let duplicates = 0;
  const logs = [];
  const ctx = {
    webServer: {
      register(route) {
        if (table.has(route.path)) {
          duplicates += 1;
          throw new Error(`webserver: duplicate exact route ${route.path}`);
        }
        table.set(route.path, route.handler);
        return () => table.delete(route.path);
      },
      // 宿主没有 unregister/removeRoute：只靠 disposer 这一条路
    },
  };
  const packageRoot = path.resolve(import.meta.dirname, '..');
  const dispose = registerButlerRoutes(ctx, { core, packageRoot, log: (line) => logs.push(String(line)) });

  assert.ok(table.size > 0, '第一次注册应占住路由表');
  const firstSize = table.size;
  assert.equal(typeof dispose, 'function');

  dispose();
  assert.equal(table.size, 0, 'disposer 注销：必须清空宿主路由表，而不是只清本地数组');

  const again = registerButlerRoutes(ctx, { core, packageRoot, log: (line) => logs.push(String(line)) });
  assert.equal(duplicates, 0, '同一进程二次注册不应出现 duplicate exact route');
  assert.equal(table.size, firstSize, '二次注册应拿回同样多的端点');

  again();
  again(); // 幂等：重复注销不能抛错、不能摘掉别人的路由
  assert.equal(table.size, 0);
});
