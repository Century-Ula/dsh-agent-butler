import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { ButlerCore } from '../lib/core.js';
import { createButlerTools } from '../lib/tools.js';
import { upsertRole } from '../lib/roster.js';
import { tmpDir } from './_tmp.mjs';

function setup(options = {}) {
  const root = tmpDir('ab-tools-');
  const seedStore = { base: path.join(root, '.dsh-butler') };
  for (let i = 1; i <= 4; i += 1) {
    upsertRole(seedStore, {
      id: `w${i}`, name: `w${i}`, kinds: ['code'], capacity: 20,
      departmentId: 'tech-center', parentId: 'tech-lead', agentClass: 'tech-engineer',
      tier: 'lane', duties: ['work'], dispatchable: true, enabled: true,
    });
  }
  const core = new ButlerCore({ rootDir: root });
  // v1.8.0：建卡即自动派人。这些用例测的是「手动派发 / 停在 queue」的语义，
  // 所以在夹具里关掉自动派发；自动派发本身由专门的用例覆盖。
  if (!options.autoDispatch) core.setSettings({ autoDispatch: false });
  const tools = createButlerTools(core);
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  const manager = options.withManager ? attachManagerHost(core) : null;
  return { root, core, tools, byName, manager };
}

const call = (tool, args) => tool.execute(args);

/** 模拟宿主：Router 发起提交，宿主异步拉起独立 manager 会话，测试再把身份切到该会话。 */
function attachManagerHost(core) {
  const router = { id: 'router-test' };
  const live = new Map([[router.id, router]]);
  let actor = router;
  core.useHost({
    agents: {
      currentInitiator: () => actor,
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
  return {
    asRouter() {
      actor = router;
    },
    async waitForManager(orderId) {
      for (let i = 0; i < 200; i += 1) {
        const order = core.oversightList().find((entry) => entry.id === orderId);
        if (order?.managerSession) {
          actor = live.get(order.managerSession) ?? { id: order.managerSession };
          return order;
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      throw new Error(`监督单 ${orderId} 没有拉起 manager 会话`);
    },
  };
}

test('工具：注册 30 个 butler_* 工具，规格参数名逐字对齐', () => {
  const { tools, byName } = setup();
  assert.equal(tools.length, 30);
  assert.ok(tools.every((tool) => tool.name.startsWith('butler_')));

  const expected = {
    butler_add_task: [['title', 'desc', 'acceptance_criteria', 'project_id'], ['title', 'acceptance_criteria']],
    butler_dispatch_task: [['task_id', 'worker_id', 'target_files', 'scope', 'mandate_hours', 'spawn', 'force'], ['task_id', 'worker_id']],
    butler_submit_artifact: [['task_id', 'art_url', 'summary', 'self_check_result'], ['task_id', 'art_url', 'summary']],
    butler_review_task: [['task_id', 'status', 'feedback', 'force', 'keep_open'], ['task_id', 'status']],
    butler_lock_resource: [['resource_path', 'agent_id', 'ttl_ms'], ['resource_path', 'agent_id']],
    butler_unlock_resource: [['resource_path', 'agent_id'], ['resource_path', 'agent_id']],
    butler_collect_results: [['project_id'], []],
    butler_list_tasks: [['project_id', 'status', 'limit', 'offset'], []],
    butler_read_artifact: [['art_url', 'max_bytes'], ['art_url']],
    butler_cancel_task: [['task_id', 'reason'], ['task_id']],
    butler_log_event: [['task_id', 'level', 'message', 'worker_id'], ['task_id', 'message']],
    butler_worker_logs: [['task_id', 'limit'], ['task_id']],
    butler_ack_feedback: [['task_id'], ['task_id']],
    butler_capture_request: [['text'], ['text']],
    butler_open_requests: [['status', 'limit'], []],
    butler_ingest_request: [['request_id', 'project_id', 'auto_dispatch', 'tasks'], ['request_id']],
    butler_ignore_request: [['request_id', 'reason'], ['request_id']],
    butler_roster: [['action', 'template_id', 'role', 'name', 'kinds', 'capacity', 'enabled', 'note', 'parent_id', 'department_id', 'duties', 'oversight_capacity', 'dispatchable', 'agent_class', 'group_id'], []],
    butler_scan_sessions: [['max_sessions', 'hours', 'workspace', 'min_chars', 'limit', 'persist'], []],
    butler_role_panel: [['role', 'limit'], ['role']],
    butler_settings: [['auto_cancel_on_done', 'auto_ingest', 'auto_dispatch', 'auto_delete_pending_requests', 'capture_im', 'spawn_workers', 'max_live_workers', 'lease_minutes', 'max_cards_per_request'], []],
    butler_heartbeat: [['task_id', 'worker_session', 'human'], ['task_id']],
    butler_reclaim_stale: [['dry_run', 'redispatch'], []],
    butler_watchdog: [['stale_minutes'], []],
    butler_rules: [['action', 'stale_minutes', 'router_prompt_extra'], []],
    butler_manager_review: [['assignment_id', 'decision', 'feedback'], ['assignment_id', 'decision']],
    butler_manager_escalate: [['assignment_id', 'reason'], ['assignment_id']],
    butler_manager_patrol: [['order_id', 'action', 'reason', 'minutes', 'delta', 'role_id', 'redispatch'], ['order_id', 'action']],
    butler_patrol: [['action'], []],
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
  assert.deepEqual(byName.get('butler_roster').parameters.properties.action.enum, [
    'list', 'set', 'apply_template', 'create_department', 'rename_department', 'delete_department',
  ]);
});

test('工具：完整生命周期通过工具层走通（含驳回与重提）', async () => {
  const { root, byName, manager } = setup({ withManager: true });

  const added = await call(byName.get('butler_add_task'), {
    title: '落地页 hero 区',
    desc: '只改 hero 区，不要动全局样式',
    acceptance_criteria: 'require: 暗黑模式\nmin_bytes: 32',
  });
  assert.equal(added.ok, true);
  assert.equal(added.status, 'queue');

  const dispatch = await call(byName.get('butler_dispatch_task'), {
    task_id: added.id,
    worker_id: 'tech-engineer',
    target_files: ['src/hero.jsx'],
  });
  assert.equal(dispatch.ok, true);
  assert.equal(dispatch.task.status, 'work');
  assert.equal(dispatch.task.workerId, 'tech-engineer');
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

  // Router 已无终审权，必须由待自查单绑定的独立管理者会话裁决。
  await assert.rejects(
    () => call(byName.get('butler_review_task'), { task_id: added.id, status: 'approve' }),
    (error) => error.code === 'ROUTER_NOT_REVIEWER',
  );
  const firstOrder = failed.task.reviewAssignment.id;
  await manager.waitForManager(firstOrder);
  const rejected = await call(byName.get('butler_manager_review'), {
    assignment_id: firstOrder,
    decision: 'reject',
    feedback: '请增加暗黑模式',
  });
  assert.equal(rejected.ok, true);
  assert.equal(rejected.task.status, 'queue');
  assert.equal(rejected.decision, 'reject');
  manager.asRouter();

  // 管理者驳回后会自动把卡重派回原执行角色，不再需要 Router 手动重派。
  const redispatched = await call(byName.get('butler_list_tasks'), { status: 'work' });
  assert.equal(redispatched.tasks.find((task) => task.id === added.id)?.attempt, 2);
  fs.writeFileSync(path.join(root, 'out', 'hero-v2.jsx'), '暗黑模式 切换按钮 使用 CSS 变量', 'utf8');
  const pass = await call(byName.get('butler_submit_artifact'), {
    task_id: added.id,
    art_url: 'out/hero-v2.jsx',
    summary: '已补齐暗黑模式',
    self_check_result: '自检：通过',
  });
  assert.equal(pass.gateReport.passed, true);
  // 机器闸门通过只代表具备被批准的条件，仍停在 review 等待管理者。
  assert.equal(pass.autoApproved, false);
  assert.equal(pass.autoClosed, false);
  assert.equal(pass.task.status, 'review');
  const renderedPass = byName.get('butler_submit_artifact').output.render({}, pass)[0].text;
  assert.match(renderedPass, /待自查|review/);
  const secondOrder = pass.task.reviewAssignment.id;
  assert.notEqual(secondOrder, firstOrder, '重提必须新开一张待自查单');
  await manager.waitForManager(secondOrder);
  const approved = await call(byName.get('butler_manager_review'), {
    assignment_id: secondOrder,
    decision: 'approve',
  });
  assert.equal(approved.ok, true);
  assert.equal(approved.decision, 'approve');
  assert.equal(approved.task.status, 'done');
  assert.equal(byName.get('butler_manager_review').output.render({}, approved)[0].text, '已通过 t-001');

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
    (error) => error.code === 'ROUTER_NOT_REVIEWER',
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
  const { root, byName, core } = setup();
  const added = await call(byName.get('butler_add_task'), { title: '打回卡', acceptance_criteria: 'require: 内容' });
  await call(byName.get('butler_dispatch_task'), { task_id: added.id, worker_id: 'w1' });
  fs.writeFileSync(path.join(root, 'wrong.txt'), 'wrong');
  await call(byName.get('butler_submit_artifact'), { task_id: added.id, art_url: 'wrong.txt', summary: '提交' });

  // 驳回由人工面板/管理者作出（这里模拟人工端显式驳回），回执留在收件箱等 Router 确认。
  const rejected = core.reviewTask({ taskId: added.id, status: 'reject', feedback: '请补内容', reviewer: 'ui' });
  assert.equal(rejected.task.status, 'queue');

  const acked = await call(byName.get('butler_ack_feedback'), { task_id: added.id });
  assert.equal(acked.removed, 1);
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
  // v2.9.0：中文锚点降级为提示行，不再当硬闸门
  assert.match(row.acceptance, /参考锚点（不机检）：暗黑模式开关/);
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

test('工具：butler_settings 读/改「完成即收起」，approve 只置 done 并保留记录', async () => {
  const { root, byName, core } = setup();

  // 只读
  const read = await call(byName.get('butler_settings'));
  assert.equal(read.autoCancelOnDone, true);
  assert.equal(read.changed, false);
  assert.match(byName.get('butler_settings').output.render({}, read)[0].text, /完成即收起：开/);

  // 改设置
  const off = await call(byName.get('butler_settings'), { auto_cancel_on_done: false });
  assert.equal(off.autoCancelOnDone, false);
  assert.equal(off.changed, true);
  const offRendered = byName.get('butler_settings').output.render({}, off)[0].text;
  assert.match(offRendered, /完成即收起：关（完整展示已完成泳道）/);
  assert.match(offRendered, /自动拆解派发：/);
  await call(byName.get('butler_settings'), { auto_cancel_on_done: true });

  // snake_case 与 camelCase 都认
  const camel = await call(byName.get('butler_settings'), { autoCancelOnDone: false });
  assert.equal(camel.autoCancelOnDone, false);
  await call(byName.get('butler_settings'), { auto_cancel_on_done: true });

  // keep_open 只作为兼容入参：通过后仍是 done，记录不删。
  const added = await call(byName.get('butler_add_task'), {
    title: '收桌留档',
    acceptance_criteria: 'require: 人工验收意见',
  });
  await call(byName.get('butler_dispatch_task'), { task_id: added.id, worker_id: 'w1' });
  fs.mkdirSync(path.join(root, 'out'), { recursive: true });
  fs.writeFileSync(path.join(root, 'out', 'keep.md'), 'done', 'utf8');
  await call(byName.get('butler_submit_artifact'), { task_id: added.id, art_url: 'out/keep.md', summary: 'ok' });
  const kept = core.reviewTask({
    taskId: added.id,
    status: 'approve',
    keepOpen: true,
    force: true,
    reviewer: 'ui',
  });
  assert.equal(kept.task.status, 'done');
  assert.equal(kept.task.autoClosed, false);
  assert.match(byName.get('butler_review_task').output.render({}, kept)[0].text, /通过（已完成，记录已保留）/);

  // 默认：通过后仅进入 done，不设 autoClosed、不删档。
  const second = await call(byName.get('butler_add_task'), {
    title: '收桌关闭',
    acceptance_criteria: 'require: 人工验收意见',
  });
  await call(byName.get('butler_dispatch_task'), { task_id: second.id, worker_id: 'w1' });
  fs.writeFileSync(path.join(root, 'out', 'close.md'), 'done', 'utf8');
  await call(byName.get('butler_submit_artifact'), { task_id: second.id, art_url: 'out/close.md', summary: 'ok' });
  const closed = core.reviewTask({ taskId: second.id, status: 'approve', force: true, reviewer: 'ui' });
  assert.equal(closed.task.status, 'done');
  assert.equal(closed.autoClosed, false);
  const rendered = byName.get('butler_review_task').output.render({}, closed)[0].text;
  assert.match(rendered, /通过（已完成，记录已保留）/);
  assert.match(rendered, /done/);
});

test('工具：默认 auto_dispatch 开着，建卡即派给部门，回执写明派给谁', async () => {
  const { byName } = setup({ autoDispatch: true });
  const added = await call(byName.get('butler_add_task'), {
    title: '给 README 补一节安装说明',
    acceptance_criteria: 'min_bytes: 200',
  });
  assert.equal(added.status, 'work');
  assert.equal(added.autoDispatch.ok, true);
  assert.equal(added.autoDispatch.workerId, 'tech-engineer');

  const rendered = byName.get('butler_add_task').output.render({}, added)[0].text;
  assert.match(rendered, /已自动派发给/);
  assert.match(rendered, /技术工程师（tech-engineer）/);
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

test('工具：butler_settings 可只关闭自动删除，默认开启且不连带关闭拆解和派发', async () => {
  const { byName } = setup();
  const initial = await call(byName.get('butler_settings'));
  assert.equal(initial.autoDeletePendingRequests, true, '默认沿用现有自动清理行为');
  const ingestBefore = initial.autoIngest;
  const dispatchBefore = initial.autoDispatch;
  assert.match(byName.get('butler_settings').output.render({}, initial)[0].text, /自动删除待处理信件：开/);

  for (const key of ['auto_delete_pending_requests', 'autoDeletePendingRequests']) {
    const off = await call(byName.get('butler_settings'), { [key]: false });
    assert.equal(off.changed, true);
    assert.equal(off.autoDeletePendingRequests, false);
    assert.equal(off.autoIngest, ingestBefore);
    assert.equal(off.autoDispatch, dispatchBefore);
    assert.equal(off.settings.autoDeletePendingRequests, false);
    assert.match(byName.get('butler_settings').output.render({}, off)[0].text, /自动删除待处理信件：关/);
    await call(byName.get('butler_settings'), { [key]: true });
  }
});
