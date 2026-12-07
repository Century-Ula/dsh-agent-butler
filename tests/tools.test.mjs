import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { ButlerCore } from '../lib/core.js';
import { createButlerTools } from '../lib/tools.js';
import { tmpDir } from './_tmp.mjs';

function setup(options = {}) {
  const root = tmpDir('ab-tools-');
  const core = new ButlerCore({ rootDir: root });
  // v1.8.0：建卡即自动派人。这些用例测的是「手动派发 / 停在 queue」的语义，
  // 所以在夹具里关掉自动派发；自动派发本身由专门的用例覆盖。
  if (!options.autoDispatch) core.setSettings({ autoDispatch: false });
  const tools = createButlerTools(core);
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  return { root, core, tools, byName };
}

const call = (tool, args) => tool.execute(args);

test('工具：注册 26 个 butler_* 工具，规格参数名逐字对齐', () => {
  const { tools, byName } = setup();
  assert.equal(tools.length, 26);
  assert.ok(tools.every((tool) => tool.name.startsWith('butler_')));

  const expected = {
    butler_add_task: [['title', 'desc', 'acceptance_criteria', 'project_id'], ['title', 'acceptance_criteria']],
    butler_dispatch_task: [['task_id', 'worker_id', 'target_files', 'scope', 'mandate_hours', 'spawn', 'force'], ['task_id', 'worker_id']],
    butler_submit_artifact: [['task_id', 'art_url', 'summary', 'self_check_result'], ['task_id', 'art_url', 'summary']],
    butler_review_task: [['task_id', 'status', 'feedback', 'force', 'keep_open'], ['task_id', 'status']],
    butler_lock_resource: [['resource_path', 'agent_id', 'ttl_ms'], ['resource_path', 'agent_id']],
    butler_unlock_resource: [['resource_path', 'agent_id'], ['resource_path', 'agent_id']],
    butler_collect_results: [['project_id'], []],
    butler_list_tasks: [['project_id', 'status'], []],
    butler_read_artifact: [['art_url', 'max_bytes'], ['art_url']],
    butler_cancel_task: [['task_id', 'reason'], ['task_id']],
    butler_log_event: [['task_id', 'level', 'message', 'worker_id'], ['task_id', 'message']],
    butler_worker_logs: [['task_id', 'limit'], ['task_id']],
    butler_ack_feedback: [['task_id'], ['task_id']],
    butler_capture_request: [['text'], ['text']],
    butler_open_requests: [['status', 'limit'], []],
    butler_ingest_request: [['request_id', 'project_id', 'auto_dispatch', 'tasks'], ['request_id']],
    butler_ignore_request: [['request_id', 'reason'], ['request_id']],
    butler_roster: [['action', 'role', 'name', 'kinds', 'capacity', 'enabled', 'note'], []],
    butler_scan_sessions: [['max_sessions', 'hours', 'workspace', 'min_chars', 'limit', 'persist'], []],
    butler_role_panel: [['role', 'limit'], ['role']],
    butler_settings: [['auto_cancel_on_done', 'auto_ingest', 'auto_dispatch', 'capture_im', 'spawn_workers', 'max_live_workers', 'lease_minutes'], []],
    butler_heartbeat: [['task_id', 'worker_session', 'human'], ['task_id']],
    butler_reclaim_stale: [['dry_run', 'redispatch'], []],
    butler_watchdog: [['stale_minutes'], []],
    butler_rules: [['action', 'stale_minutes', 'router_prompt_extra'], []],
  };

  for (const [name, [properties, required]] of Object.entries(expected)) {
    const tool = byName.get(name);
    assert.ok(tool, `缺少工具 ${name}`);
    assert.deepEqual(Object.keys(tool.parameters.properties), properties, `${name} 参数名`);
    assert.deepEqual(tool.parameters.required ?? [], required, `${name} 必填项`);
    assert.equal(typeof tool.execute, 'function');
    assert.equal(typeof tool.output.render, 'function');
    assert.equal(typeof tool.isConcurrencySafe(), 'boolean');
    assert.ok(tool.description.length > 40, `${name} 需要可读描述`);
  }

  // 驳回状态枚举与规格一致
  assert.deepEqual(byName.get('butler_review_task').parameters.properties.status.enum, ['approve', 'reject']);
  assert.deepEqual(
    byName.get('butler_list_tasks').parameters.properties.status.enum,
    ['queue', 'work', 'review', 'done', 'cancelled'],
  );
  assert.deepEqual(
    byName.get('butler_open_requests').parameters.properties.status.enum,
    ['open', 'ingested', 'ignored', 'all'],
  );
  assert.deepEqual(byName.get('butler_roster').parameters.properties.action.enum, ['list', 'set']);
});

test('工具：完整生命周期通过工具层走通（含驳回与重提）', async () => {
  const { root, byName } = setup();

  const added = await call(byName.get('butler_add_task'), {
    title: '落地页 hero 区',
    desc: '只改 hero 区，不要动全局样式',
    acceptance_criteria: 'require: 暗黑模式\nmin_bytes: 32',
  });
  assert.equal(added.ok, true);
  assert.equal(added.status, 'queue');

  const dispatch = await call(byName.get('butler_dispatch_task'), {
    task_id: added.id,
    worker_id: 'workbuddy-frontend',
    target_files: ['src/hero.jsx'],
  });
  assert.equal(dispatch.ok, true);
  assert.equal(dispatch.task.status, 'work');
  assert.equal(dispatch.task.workerId, 'workbuddy-frontend');
  assert.deepEqual(dispatch.task.targetFiles, ['src/hero.jsx']);

  fs.mkdirSync(path.join(root, 'out'), { recursive: true });
  fs.writeFileSync(path.join(root, 'out', 'hero.jsx'), '亮色主题', 'utf8');
  const failed = await call(byName.get('butler_submit_artifact'), {
    task_id: added.id,
    art_url: 'out/hero.jsx',
    summary: '已完成',
    self_check_result: '自检：缺暗黑模式',
  });
  assert.equal(failed.ok, true);
  assert.equal(failed.gateReport.passed, false);

  await assert.rejects(
    () => call(byName.get('butler_review_task'), { task_id: added.id, status: 'approve' }),
    (error) => error.code === 'GATE_FAILED',
  );

  const rejected = await call(byName.get('butler_review_task'), {
    task_id: added.id,
    status: 'reject',
    feedback: '请增加暗黑模式',
  });
  assert.equal(rejected.ok, true);
  assert.equal(rejected.task.status, 'queue');
  assert.equal(rejected.decision, 'reject');

  await call(byName.get('butler_dispatch_task'), { task_id: added.id, worker_id: 'workbuddy-frontend' });
  fs.writeFileSync(path.join(root, 'out', 'hero-v2.jsx'), '暗黑模式 切换按钮 使用 CSS 变量', 'utf8');
  const pass = await call(byName.get('butler_submit_artifact'), {
    task_id: added.id,
    art_url: 'out/hero-v2.jsx',
    summary: '已补齐暗黑模式',
    self_check_result: '自检：通过',
  });
  assert.equal(pass.gateReport.passed, true);

  const approved = await call(byName.get('butler_review_task'), { task_id: added.id, status: 'approve' });
  // 通过即归档（v1.6.0）：卡片不再堵在「已完成」泳道。
  assert.equal(approved.task.status, 'cancelled');
  assert.equal(approved.autoClosed, true);
  assert.equal(approved.task.autoClosed, true);

  const collected = await call(byName.get('butler_collect_results'), { project_id: 'main' });
  assert.equal(collected.stats.done, 1);
  assert.equal(collected.results[0].id, added.id);
  assert.equal(collected.results[0].gatePassed, true);
});

test('工具：render 产出可读文本卡片', async () => {
  const { root, byName } = setup();
  const added = await call(byName.get('butler_add_task'), {
    title: '渲染检查',
    acceptance_criteria: 'require: x',
  });
  const rendered = byName.get('butler_add_task').output.render({}, added);
  assert.equal(rendered.length, 1);
  assert.equal(rendered[0].type, 'text');
  assert.match(rendered[0].text, /任务已创建/);
  assert.match(rendered[0].text, new RegExp(added.id));

  await call(byName.get('butler_dispatch_task'), { task_id: added.id, worker_id: 'w1' });
  fs.writeFileSync(path.join(root, 'a.txt'), 'x', 'utf8');
  const submitted = await call(byName.get('butler_submit_artifact'), {
    task_id: added.id,
    art_url: 'a.txt',
    summary: '好了',
    self_check_result: 'ok',
  });
  const submitText = byName.get('butler_submit_artifact').output.render({}, submitted)[0].text;
  assert.match(submitText, /硬闸门通过/);
  assert.match(submitText, /art:\/\//);
});

test('工具：错误以 ButlerError 抛出，携带可路由的错误码', async () => {
  const { byName } = setup();
  await assert.rejects(
    () => call(byName.get('butler_add_task'), { title: '没有验收标准' }),
    (error) => error.code === 'INVALID_ACCEPTANCE' && /acceptance_criteria/.test(error.message),
  );
  await assert.rejects(
    () => call(byName.get('butler_review_task'), { task_id: 't-404', status: 'approve' }),
    (error) => error.code === 'TASK_NOT_FOUND',
  );
  await assert.rejects(
    () => call(byName.get('butler_lock_resource'), { resource_path: '', agent_id: 'w1' }),
    (error) => error.code === 'INVALID_RESOURCE',
  );
});

test('工具：串行工具标为非并发安全，只读工具标为并发安全', () => {
  const { byName } = setup();
  assert.equal(byName.get('butler_add_task').isConcurrencySafe(), false);
  assert.equal(byName.get('butler_dispatch_task').isConcurrencySafe(), false);
  assert.equal(byName.get('butler_submit_artifact').isConcurrencySafe(), false);
  assert.equal(byName.get('butler_review_task').isConcurrencySafe(), false);
  assert.equal(byName.get('butler_collect_results').isConcurrencySafe(), true);
  assert.equal(byName.get('butler_list_tasks').isConcurrencySafe(), true);
  assert.equal(byName.get('butler_read_artifact').isConcurrencySafe(), true);
  assert.equal(byName.get('butler_cancel_task').isConcurrencySafe(), false);
  assert.equal(byName.get('butler_log_event').isConcurrencySafe(), true);
  assert.equal(byName.get('butler_worker_logs').isConcurrencySafe(), true);
  assert.equal(byName.get('butler_ack_feedback').isConcurrencySafe(), false);
  assert.deepEqual(byName.get('butler_log_event').parameters.properties.level.enum, ['info', 'warn', 'error']);
});

test('工具：butler_cancel_task 取消卡片并释放锁', async () => {
  const { root, byName } = setup();
  fs.writeFileSync(path.join(root, 'page.jsx'), 'x');

  const added = await call(byName.get('butler_add_task'), { title: '会被取消的卡', acceptance_criteria: 'require: x' });
  await call(byName.get('butler_dispatch_task'), { task_id: added.id, worker_id: 'w1', target_files: ['page.jsx'] });

  const cancelled = await call(byName.get('butler_cancel_task'), { task_id: added.id, reason: '需求作废' });
  assert.equal(cancelled.task.status, 'cancelled');
  assert.deepEqual(cancelled.freedLocks, ['page.jsx']);
  assert.match(byName.get('butler_cancel_task').output.render({}, cancelled)[0].text, /已取消/);

  // 终态不可再取消，也不可再派发
  await assert.rejects(
    () => call(byName.get('butler_cancel_task'), { task_id: added.id }),
    (error) => error.code === 'ALREADY_CLOSED',
  );
});

test('工具：butler_log_event 只回执字节数，正文留在旁路', async () => {
  const { root, byName } = setup();
  const added = await call(byName.get('butler_add_task'), { title: '旁路卡', acceptance_criteria: 'require: 任意' });
  await call(byName.get('butler_dispatch_task'), { task_id: added.id, worker_id: 'w1' });

  const long = 'x'.repeat(4000);
  const receipt = await call(byName.get('butler_log_event'), { task_id: added.id, level: 'warn', message: long });
  assert.ok(receipt.bytes > 4000);
  assert.ok(receipt.ref.startsWith('side://'));
  assert.equal(JSON.stringify(receipt).includes('x'.repeat(200)), false, '回执不得带回正文');

  const pulled = await call(byName.get('butler_worker_logs'), { task_id: added.id });
  assert.equal(pulled.count, 1);
  assert.equal(pulled.events[0].level, 'warn');
  assert.equal(pulled.events[0].message.length, 4000);

  const collected = await call(byName.get('butler_collect_results'), {});
  assert.equal(collected.sidechannel.events, 1);
  assert.equal(collected.sidechannel.chars, 4000);
  assert.equal(collected.sidechannel.estTokens, 1000);
});

test('工具：butler_ack_feedback 清空该卡的打回意见', async () => {
  const { root, byName } = setup();
  const added = await call(byName.get('butler_add_task'), { title: '打回卡', acceptance_criteria: 'require: 内容' });
  await call(byName.get('butler_dispatch_task'), { task_id: added.id, worker_id: 'w1' });
  fs.writeFileSync(path.join(root, 'wrong.txt'), 'wrong');
  await call(byName.get('butler_submit_artifact'), { task_id: added.id, art_url: 'wrong.txt', summary: '提交' });

  const rejected = await call(byName.get('butler_review_task'), { task_id: added.id, status: 'reject', feedback: '请补内容' });
  assert.equal(rejected.task.status, 'queue');
  // 工具侧驳回由 Router 自己发起，不进收件箱（只有 UI 驳回才需要提醒）
  assert.equal(rejected.inboxEntry, undefined);

  const acked = await call(byName.get('butler_ack_feedback'), { task_id: added.id });
  assert.equal(acked.removed, 0);
  assert.match(byName.get('butler_ack_feedback').output.render({}, acked)[0].text, /收件箱剩余/);
});

test('工具：无宿主事件时也能用 butler_capture_request 手动入箱并走完摄取', async () => {
  const { byName } = setup();
  // 这条测的是「手动兜底」链路：先关掉 v1.7.0 的自动拆卡，否则进箱就被消费掉了。
  await call(byName.get('butler_settings'), { auto_ingest: false });
  const captured = await call(byName.get('butler_capture_request'), {
    text: '请帮我给 src/hero.jsx 加上暗黑模式开关，尊重系统偏好',
  });
  assert.equal(captured.captured, true);
  assert.equal(captured.open, 1, '关掉自动拆卡后应留在待拆解');
  assert.equal(captured.auto.reason, 'disabled');
  assert.match(byName.get('butler_capture_request').output.render({}, captured)[0].text, /已入箱 r-001/);

  // 10 分钟内同文去重，不再落盘
  const again = await call(byName.get('butler_capture_request'), { text: '请帮我给 src/hero.jsx 加上暗黑模式开关，尊重系统偏好' });
  assert.equal(again.captured, false);
  assert.equal(again.duplicate, true);
  assert.match(byName.get('butler_capture_request').output.render({}, again)[0].text, /已在收件箱/);

  // 读回收件箱：类型、验收、建议角色都已预计算
  const opened = await call(byName.get('butler_open_requests'), {});
  assert.equal(opened.count, 1);
  const row = opened.requests[0];
  assert.equal(row.id, 'r-001');
  assert.equal(row.kind, 'code', '提到 .jsx 应判为代码活');
  assert.match(row.acceptance, /min_bytes: \d+/);
  assert.match(row.acceptance, /require: 暗黑模式开关/);
  assert.ok(row.suggestedRole, '应给出建议角色');

  // 一步建卡 + 派发
  const ingestTool = byName.get('butler_ingest_request');
  const ingested = await call(ingestTool, { request_id: 'r-001', auto_dispatch: true });
  assert.ok(ingested.tasks.length >= 1);
  assert.equal(ingested.tasks[0].status, 'work');
  assert.equal(ingested.tasks[0].sourceRequestId, 'r-001');
  assert.ok(Array.isArray(ingested.dispatched) && ingested.dispatched.length >= 1, 'auto_dispatch 应回传派发结果');
  assert.equal(ingested.dispatched[0].ok, true);

  // 回执必须带上派发结果，否则调用方只能靠轮询才知道卡片进没进 work
  const rendered = ingestTool.output.render({}, ingested).map((part) => part.text).join('\n');
  assert.match(rendered, /已派发 1 张/);
  assert.match(rendered, new RegExp(`${ingested.tasks[0].id}→`));

  const after = await call(byName.get('butler_open_requests'), {});
  assert.equal(after.count, 0, '拆解后不应再出现在待拆解里');
});

test('工具：默认 auto_ingest 开着，进箱即拆卡并派给角色', async () => {
  const { byName } = setup();
  const captured = await call(byName.get('butler_capture_request'), {
    text: '请帮我给 src/hero.jsx 加上暗黑模式开关，尊重系统偏好',
  });
  assert.equal(captured.captured, true);
  assert.equal(captured.auto.ran, true, '默认应自动拆解');
  const [dispatch] = captured.auto.dispatched;
  assert.equal(dispatch.ok, true, '应派发成功');
  assert.equal(dispatch.target, 'role', 'v1.7.0 起派给角色而不是派回会话');
  assert.ok(dispatch.workerId && dispatch.workerId !== 'session-x', 'workerId 应是角色 id');

  // 回执必须告诉调用方「已经拆了、派给谁了」，否则用户看到「已入箱」会以为还要自己点
  const rendered = byName.get('butler_capture_request').output.render({}, captured)[0].text;
  assert.match(rendered, /自动拆卡/);
  assert.match(rendered, new RegExp(dispatch.workerId));

  // 待拆解清零，卡片已经在执行中
  assert.equal(captured.open, 0);
  const tasks = await call(byName.get('butler_list_tasks'), { status: 'work' });
  assert.ok(tasks.count >= 1);
  assert.equal(tasks.tasks[0].workerId, dispatch.workerId);
});

test('工具：butler_settings 读/改「完成即关闭」，review 支持 keep_open', async () => {
  const { root, byName } = setup();

  // 只读
  const read = await call(byName.get('butler_settings'));
  assert.equal(read.autoCancelOnDone, true);
  assert.equal(read.changed, false);
  assert.match(byName.get('butler_settings').output.render({}, read)[0].text, /完成即关闭：开/);

  // 改设置
  const off = await call(byName.get('butler_settings'), { auto_cancel_on_done: false });
  assert.equal(off.autoCancelOnDone, false);
  assert.equal(off.changed, true);
  const offRendered = byName.get('butler_settings').output.render({}, off)[0].text;
  assert.match(offRendered, /完成即关闭：关（保留在已完成）/);
  assert.match(offRendered, /自动拆解派发：/);
  await call(byName.get('butler_settings'), { auto_cancel_on_done: true });

  // snake_case 与 camelCase 都认
  const camel = await call(byName.get('butler_settings'), { autoCancelOnDone: false });
  assert.equal(camel.autoCancelOnDone, false);
  await call(byName.get('butler_settings'), { auto_cancel_on_done: true });

  // keep_open：通过后留在 done，渲染带「留档」
  const added = await call(byName.get('butler_add_task'), {
    title: '收桌留档',
    acceptance_criteria: 'require: ok\nmin_bytes: 2',
  });
  await call(byName.get('butler_dispatch_task'), { task_id: added.id, worker_id: 'w1' });
  fs.mkdirSync(path.join(root, 'out'), { recursive: true });
  fs.writeFileSync(path.join(root, 'out', 'keep.md'), 'ok done', 'utf8');
  await call(byName.get('butler_submit_artifact'), { task_id: added.id, art_url: 'out/keep.md', summary: 'ok' });
  const kept = await call(byName.get('butler_review_task'), {
    task_id: added.id,
    status: 'approve',
    keep_open: true,
  });
  assert.equal(kept.task.status, 'done');
  assert.equal(kept.task.autoClosed, false);
  assert.match(byName.get('butler_review_task').output.render({}, kept)[0].text, /通过（留档）/);

  // 默认：通过并关闭，回执要说明「不再占泳道」
  const second = await call(byName.get('butler_add_task'), {
    title: '收桌关闭',
    acceptance_criteria: 'require: ok\nmin_bytes: 2',
  });
  await call(byName.get('butler_dispatch_task'), { task_id: second.id, worker_id: 'w1' });
  fs.writeFileSync(path.join(root, 'out', 'close.md'), 'ok done', 'utf8');
  await call(byName.get('butler_submit_artifact'), { task_id: second.id, art_url: 'out/close.md', summary: 'ok' });
  const closed = await call(byName.get('butler_review_task'), { task_id: second.id, status: 'approve' });
  assert.equal(closed.task.status, 'cancelled');
  assert.equal(closed.autoClosed, true);
  const rendered = byName.get('butler_review_task').output.render({}, closed)[0].text;
  assert.match(rendered, /通过并关闭/);
  assert.match(rendered, /不再占泳道/);
});

test('工具：默认 auto_dispatch 开着，建卡即派给部门，回执写明派给谁', async () => {
  const { byName } = setup({ autoDispatch: true });
  const added = await call(byName.get('butler_add_task'), {
    title: '给 README 补一节安装说明',
    acceptance_criteria: 'min_bytes: 200',
  });
  assert.equal(added.status, 'work');
  assert.equal(added.autoDispatch.ok, true);
  assert.equal(added.autoDispatch.workerId, 'docs');

  const rendered = byName.get('butler_add_task').output.render({}, added)[0].text;
  assert.match(rendered, /已自动派发给/);
  assert.match(rendered, /文档（docs）/);
  assert.match(rendered, /status=work/);
});

test('工具：butler_settings 能关掉自动派发，之后建卡停在待处理', async () => {
  const { byName } = setup({ autoDispatch: true });
  const off = await call(byName.get('butler_settings'), { auto_dispatch: false });
  assert.equal(off.autoDispatch, false);
  assert.equal(off.settings.autoCancelOnDone, true, '关一个开关不能顺手把别的也关掉');

  const added = await call(byName.get('butler_add_task'), { title: '随便一张停着的卡', acceptance_criteria: 'require: x' });
  assert.equal(added.status, 'queue');
  const rendered = byName.get('butler_add_task').output.render({}, added)[0].text;
  assert.match(rendered, /自动派发已关闭/);
});
