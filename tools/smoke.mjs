#!/usr/bin/env node
/**
 * End-to-end smoke for the dsh-Agent-Butler bundle.
 *
 * Four stages, all offline and DB-free:
 *   1. core      – add → dispatch → lock conflict → submit(fail) → reject → resubmit(pass) → approve → collect
 *   2. routes    – drive the registered Host routes with mock req/res
 *   3. mcp       – boot server/mcp-server.mjs --transport http and speak JSON-RPC to it
 *   4. bundle    – verify manifest / patch / locale / icon / client loader consistency
 *
 * Exits non-zero on the first failure. Run with: node tools/smoke.mjs
 * Pass --skip-mcp (or SMOKE_SKIP_MCP=1) when the environment forbids child processes:
 * stage 3 boots the MCP server as a subprocess, and spawn is refused in some sandboxes.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

import { ButlerCore } from '../lib/core.js';
import { createButlerTools } from '../lib/tools.js';
import { registerButlerRoutes } from '../lib/routes.js';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const log = (mark, message) => console.log(`${mark} ${message}`);
const step = (message) => log('▸', message);
const pass = (message) => log('✔', message);

// 冒烟跑一轮会在系统 Temp 留一堆 butler-smoke-*（v2.1.0 的老毛病），退出时统一清掉。
const smokeRoots = new Set();
const tmpRoot = (prefix) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  smokeRoots.add(dir);
  return dir;
};
process.on('exit', () => {
  for (const dir of smokeRoots) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* 清理失败不影响结论 */
    }
  }
});

// ---------------------------------------------------------------- 1. core
async function stageCore() {
  step('stage 1/4 · core 状态机 + 硬闸门 + 资源锁');
  const root = tmpRoot('butler-smoke-core-');
  const core = new ButlerCore({ rootDir: root });
  // 本段演示的是「手动派发 / 资源锁」契约，先把 v1.8.0 的自动派发关掉；
  // 自动派发由后面的专项小节覆盖。autoIngest 保持默认（扫描段要验证自动拆卡）。
  core.setSettings({ autoDispatch: false });
  const tools = new Map(createButlerTools(core).map((tool) => [tool.name, tool]));

  const added = core.addTask({
    title: '落地页 hero 区加暗黑模式',
    desc: '只动 hero 区',
    acceptanceCriteria: 'require: 暗黑模式\nmin_bytes: 16',
  });
  assert.equal(added.status, 'queue');
  assert.equal(added.parsedRules.length, 2);
  pass(`任务卡 ${added.id} 已创建（queue，可机判规则 2 条）`);

  const dispatched = core.dispatchTask({ taskId: added.id, workerId: 'workbuddy-frontend', targetFiles: ['src/hero.jsx'] });
  assert.equal(dispatched.task.status, 'work');
  assert.equal(dispatched.locks.length, 1);
  pass('派发成功（work），目标文件已加锁');

  const other = core.addTask({ title: '并行任务', acceptanceCriteria: 'require: x' });
  assert.throws(() => core.dispatchTask({ taskId: other.id, workerId: 'w2', targetFiles: ['src/hero.jsx'] }), (error) => {
    assert.equal(error.code, 'RESOURCE_LOCKED');
    return true;
  });
  pass('并发抢占同一文件被拒（RESOURCE_LOCKED）');

  fs.mkdirSync(path.join(root, 'out'), { recursive: true });
  fs.writeFileSync(path.join(root, 'out', 'hero.jsx'), '亮色主题', 'utf8');
  const failed = core.submitArtifact({ taskId: added.id, artUrl: 'out/hero.jsx', summary: 'v1' });
  assert.equal(failed.gateReport.passed, false);
  assert.equal(failed.task.status, 'review');
  pass('提交 v1 → review，硬闸门未通过');

  assert.throws(() => core.reviewTask({ taskId: added.id, status: 'approve' }), (error) => error.code === 'GATE_FAILED');
  assert.throws(() => core.reviewTask({ taskId: added.id, status: 'reject', feedback: '  ' }), (error) => error.code === 'FEEDBACK_REQUIRED');
  pass('闸门未过时 approve 被拒；空反馈驳回被拒');

  const rejected = core.reviewTask({ taskId: added.id, status: 'reject', feedback: '请增加暗黑模式开关' });
  assert.equal(rejected.task.status, 'queue');
  assert.deepEqual(rejected.freedLocks, ['src/hero.jsx']);
  pass('驳回 → queue，锁已释放，意见已落卡');

  core.dispatchTask({ taskId: added.id, workerId: 'workbuddy-frontend', targetFiles: ['src/hero.jsx'] });
  fs.writeFileSync(path.join(root, 'out', 'hero-v2.jsx'), '暗黑模式：使用 CSS 变量切换', 'utf8');
  const resubmitted = core.submitArtifact({ taskId: added.id, artUrl: 'out/hero-v2.jsx', summary: 'v2 已补暗黑模式' });
  assert.equal(resubmitted.gateReport.passed, true);
  pass('重新提交 v2 → 硬闸门通过 2/2');

  const approved = core.reviewTask({ taskId: added.id, status: 'approve' });
  assert.equal(approved.task.status, 'cancelled');
  assert.equal(approved.autoClosed, true);
  pass('审查通过 → 自动收桌（cancelled + autoClosed）');

  const collected = core.collectResults({ projectId: 'main' });
  assert.equal(collected.stats.done, 1);
  assert.equal(collected.results[0].gatePassed, true);
  assert.equal(collected.results[0].artifact, resubmitted.task.artifact.ref);
  pass(`收结果：done=${collected.stats.done}、工件 ${collected.results[0].artifact}`);

  const snapshot = core.boardSnapshot({ projectId: 'main' });
  assert.deepEqual(snapshot.laneDefs.map((lane) => lane.key), ['queue', 'work', 'review', 'done']);
  assert.equal(snapshot.projects[0].lanes.done.length, 0);
  assert.equal(snapshot.projects[0].stats.archived, 1);
  assert.equal(snapshot.projects[0].stats.done, 1, 'done 统计要含归档卡，否则用户以为活白干了');
  pass('看板快照四泳道数据就位（已完成 1 张已收桌）');

  const journal = core.readJournal({ taskId: added.id }).map((entry) => entry.type);
  assert.deepEqual(journal, ['task_added', 'task_dispatched', 'artifact_submitted', 'task_rejected', 'task_dispatched', 'artifact_submitted', 'task_approved', 'task_auto_cancelled']);
  pass('journal 事件流完整（8 条，可按 task 回放）');

  // ---- v1.6.0：完成即收桌（approve 默认归档，可 keep_open 留档，可关开关）
  {
    const settingsTool = tools.get('butler_settings');
    assert.ok(settingsTool, '缺少 butler_settings');
    const readSettings = await settingsTool.execute({});
    assert.equal(readSettings.autoCancelOnDone, true);

    const off = await settingsTool.execute({ auto_cancel_on_done: false });
    assert.equal(off.autoCancelOnDone, false);
    const kept = core.addTask({ title: '留档验证', acceptanceCriteria: 'require: ok\nmin_bytes: 2' });
    core.dispatchTask({ taskId: kept.id, workerId: 'w-smoke' });
    fs.writeFileSync(path.join(root, 'out', 'keep.md'), 'ok done', 'utf8');
    core.submitArtifact({ taskId: kept.id, artUrl: 'out/keep.md', summary: 'ok' });
    const keptReview = await tools.get('butler_review_task').execute({ task_id: kept.id, status: 'approve' });
    assert.equal(keptReview.task.status, 'done', '关掉开关后通过应留在 done');
    assert.equal(keptReview.autoClosed, false);

    await settingsTool.execute({ auto_cancel_on_done: true });
    const closing = core.addTask({ title: '收桌验证', acceptanceCriteria: 'require: ok\nmin_bytes: 2' });
    core.dispatchTask({ taskId: closing.id, workerId: 'w-smoke' });
    fs.writeFileSync(path.join(root, 'out', 'close.md'), 'ok done', 'utf8');
    core.submitArtifact({ taskId: closing.id, artUrl: 'out/close.md', summary: 'ok' });
    const closedReview = await tools.get('butler_review_task').execute({ task_id: closing.id, status: 'approve' });
    assert.equal(closedReview.task.status, 'cancelled');
    assert.equal(closedReview.task.autoClosed, true);
    const rendered = tools.get('butler_review_task').output.render({}, closedReview)[0].text;
    assert.match(rendered, /不再占泳道/);

    // 归档卡照样能收回执，且 done 统计含它
    const afterClose = core.collectResults({ projectId: 'main' });
    assert.ok(afterClose.results.some((row) => row.id === closing.id), '归档卡必须仍出现在 collectResults');
    assert.equal(core.boardSnapshot({ projectId: 'main' }).projects[0].stats.archived, 2);
    pass('v1.6.0 完成即收桌：默认归档 / 可关开关 / 回执说明不再占泳道');
  }

  // ---- v1.1.0：新增四件套（取消 / 旁路日志 / 旁路回读 / 收件箱确认）
  assert.equal(tools.size, 26, `应注册 26 个工具，实际 ${tools.size}`);
  for (const name of ['butler_cancel_task', 'butler_log_event', 'butler_worker_logs', 'butler_ack_feedback']) {
    assert.ok(tools.has(name), `缺少工具 ${name}`);
  }
  pass('v1.1.0 四件套仍在（cancel / log_event / worker_logs / ack_feedback）');

  // ---- v1.2.0：需求自动摄取 + 组织自适应
  for (const name of ['butler_capture_request', 'butler_open_requests', 'butler_ingest_request', 'butler_ignore_request', 'butler_roster']) {
    assert.ok(tools.has(name), `缺少 v1.2.0 工具 ${name}`);
  }
  pass('v1.2.0 工具集补齐（capture_request / open_requests / ingest_request / ignore_request / roster）');

  // ---- v1.3.0：跨会话需求挖掘（合成一份会话存档，验证「扫描 → 入箱 → 永久去重」）
  assert.ok(tools.has('butler_scan_sessions'), '缺少 butler_scan_sessions');
  assert.ok(tools.has('butler_role_panel'), '缺少 butler_role_panel');
  const sessionsRoot = path.join(root, '..', 'sessions');
  const sessionDir = path.join(sessionsRoot, '--C-SSP-E--', 'session-smoke-1');
  fs.mkdirSync(sessionDir, { recursive: true });
  const archiveLines = [
    { type: 'session', seq: 1, time: Date.now(), data: { id: 'session-smoke-1', cwd: 'C:\\SSP\\E' } },
    { type: 'session/title', seq: 2, time: Date.now(), data: { title: '冒烟：结算流程', source: { kind: 'user' } } },
    { type: 'turn/start', seq: 3, time: Date.now() },
    { type: 'user/message', seq: 4, time: Date.now(), data: { role: 'user', content: [{ type: 'text', text: '把结算流程拆成确认订单和支付两步' }] } },
    { type: 'user/message', seq: 5, time: Date.now(), data: { role: 'user', content: [{ type: 'text', text: 'Current runtime context. Current working directory: "C:\\SSP\\E".' }] } },
  ];
  fs.writeFileSync(
    path.join(sessionDir, 'session.v4.jsonl.zstd'),
    Buffer.concat(archiveLines.map((line) => zlib.zstdCompressSync(Buffer.from(`${JSON.stringify(line)}\n`, 'utf8')))),
  );
  const previousSessionsDir = process.env.DSH_SESSIONS_DIR;
  process.env.DSH_SESSIONS_DIR = sessionsRoot;
  try {
    const scanTool = tools.get('butler_scan_sessions');
    const scanned = await scanTool.execute({ max_sessions: 3, limit: 5, persist: true });
    assert.equal(scanned.ok, true);
    assert.ok(scanned.scanned >= 1, '至少要扫到合成的那个会话');
    assert.equal(scanned.added, 1, '运行上下文快照不该被当成需求');
    // v1.7.0：挖出来的活立即拆卡并派给角色，所以收件箱里不再堆积（open 回到 0）
    assert.equal(scanned.autoIngested, 1, '挖掘到的需求应自动拆卡');
    assert.equal(scanned.autoDispatched, 1, '拆出来的卡应自动派给角色');
    assert.equal(scanned.open, 0, '自动拆卡后不该再留在待拆解');
    const minedRequestId = (scanned.addedRequests ?? [])[0];
    const minedTasks = core.listTasks({ status: 'work' }).tasks.filter((task) => task.sourceRequestId === minedRequestId);
    assert.equal(minedTasks.length, 1, '应有一张卡来自这次挖掘');
    assert.ok(minedTasks[0].workerId, '自动派发必须落到具体角色');
    const again = await scanTool.execute({ max_sessions: 3, limit: 5, persist: true });
    assert.equal(again.added, 0, '同文第二次扫描必须永久去重');
    const preview = await scanTool.execute({ max_sessions: 3, persist: false });
    assert.equal(preview.added, 0);
    const rendered = scanTool.output.render({}, scanned)[0].text;
    assert.match(rendered, /扫描 \d+ 个会话/);
    // 收尾：这条需求已被自动拆卡消费，收件箱里本来就没有它；把生成的卡取消掉，
    // 免得占着 work 泳道、影响后面按 workerId 取卡的断言。
    for (const task of minedTasks) core.cancelTask({ taskId: task.id, reason: 'smoke 清理' });
    // v1.4.0 角色工作面板：只读汇总，必须是「宿主事件 + 旁路日志」都在。
    // 用自己的卡，避免依赖前面 stage 用过的 workerId。
    const roleCard = await tools.get('butler_add_task').execute({
      title: '前端接入角色面板',
      acceptance_criteria: 'min_bytes: 10',
    });
    await tools.get('butler_dispatch_task').execute({
      task_id: roleCard.id,
      worker_id: 'frontend',
      target_files: [],
    });
    await tools.get('butler_log_event').execute({
      task_id: roleCard.id,
      level: 'info',
      message: '先确认 .ab-lanes 的 flex 高度，再动样式',
    });
    const roleTool = tools.get('butler_role_panel');
    const panel = await roleTool.execute({ role: 'frontend', limit: 20 });
    assert.equal(panel.role.id, 'frontend');
    assert.equal(panel.sidechannel.events >= 1, true, '角色面板应带上旁路日志统计');
    assert.ok(
      (panel.timeline ?? []).some((item) => item.type === 'worker_log'),
      '时间线应包含旁路日志条目',
    );
    const panelText = roleTool.output.render({}, panel)[0].text;
    assert.match(panelText, /前端（frontend）/);
    await assert.rejects(
      () => roleTool.execute({ role: 'nope' }),
      (error) => error.code === 'ROLE_NOT_FOUND',
    );
    pass('butler_role_panel：只读汇总 + 事件与旁路日志合并时间线 + 未知角色报错');

    pass('butler_scan_sessions：会话存档 → 入箱 → 永久去重（宿主注入文本不入箱）');
  } finally {
    if (previousSessionsDir === undefined) delete process.env.DSH_SESSIONS_DIR;
    else process.env.DSH_SESSIONS_DIR = previousSessionsDir;
  }

  // 自噬防护：自家打回通知绝不能被当成新需求
  const ownNotice = core.captureRequest({
    message: { role: 'user', content: '【dsh-Agent-Butler 打回通知】任务 t-001 被前台驳回（第 1 次返工）。' },
  });
  assert.equal(ownNotice.captured, false);
  assert.equal(ownNotice.reason, 'filtered');
  pass('自家打回通知被过滤（不会自噬成新需求）');

  // 这一段验证的是「手动拆解」链路，所以先关掉 v1.7.0 的自动拆卡，
  // 否则需求一进箱就被消费，后面的 analyzeRequest/ingestRequest 拿不到待拆解项。
  core.setSettings({ autoIngest: false });
  const captured = core.captureRequest({
    message: { role: 'user', content: '给的 hero 区加暗黑模式开关，顺手把 README 的使用说明补一版' },
    sessionId: 'smoke-session',
    sessionTitle: '冒烟会话',
  });
  assert.equal(captured.captured, true);
  assert.match(captured.entry.id, /^r-\d{3}$/);
  const inboxRow = core.requests({ status: 'open' }).requests[0];
  assert.ok(inboxRow.timeLabel && inboxRow.timeLabel !== '—', '收件箱必须带时段（早上/中午/晚上）');
  assert.equal(inboxRow.sessionLabel, '《冒烟会话》', '收件箱必须带会话出处');
  pass(`需求被自动捕获：${captured.entry.id}（${captured.entry.chars} 字 · ${inboxRow.timeLabel} · ${inboxRow.sessionLabel}）`);

  const planned = core.analyzeRequest({ requestId: captured.entry.id });
  assert.ok(planned.plan.kind, '必须识别需求类型');
  assert.ok(planned.plan.acceptance.includes('min_bytes:'), '必须生成可机判验收');
  assert.ok(planned.plan.cards.length >= 1);
  pass(`拆解预览：类型 ${planned.plan.kindLabel} · ${planned.plan.cards.length} 张卡 · 建议角色 ${planned.plan.roleName ?? '—'}`);

  const ingested = core.ingestRequest({ requestId: captured.entry.id });
  assert.ok(ingested.count >= 1);
  assert.ok(
    ingested.tasks.every((task) => task.sessionId === 'smoke-session'),
    '拆解出的卡片必须绑定需求所属会话',
  );
  assert.ok(ingested.tasks.every((task) => task.sourceRequestId === captured.entry.id));
  assert.ok(ingested.tasks.every((task) => task.status === 'queue'));
  assert.equal(core.requests({ status: 'open' }).count, 0, '拆解后不再待拆解');
  pass(`拆解入队：建卡 ${ingested.count} 张（带 sourceRequestId，可从卡追回需求）`);

  // ---- v1.7.0：自动拆解派发（进箱即建卡，派给角色而不是派回会话）
  core.setSettings({ autoIngest: true });
  const autoCaptured = core.captureRequest({
    message: { role: 'user', content: '把首页的加载骨架屏换成渐变动效，并补上失败重试' },
    sessionId: 'smoke-session',
    sessionTitle: '冒烟会话',
  });
  assert.equal(autoCaptured.auto.ran, true, '默认应自动拆解');
  assert.ok(autoCaptured.auto.count >= 1);
  const autoDispatch = autoCaptured.auto.dispatched[0];
  assert.equal(autoDispatch.ok, true);
  assert.equal(autoDispatch.target, 'role', '必须派给角色，不能派回会话');
  assert.ok(autoDispatch.workerId && autoDispatch.workerId !== 'smoke-session');
  assert.equal(autoCaptured.open, 0, '自动拆卡后收件箱不该再留这条');
  const autoTask = core.listTasks({ status: 'work' }).tasks.find((task) => task.sourceRequestId === autoCaptured.entry.id);
  assert.ok(autoTask, '应有一张在制卡来自这条需求');
  assert.equal(autoTask.sessionId, 'smoke-session', '卡仍记着来源会话（可追溯）');
  pass(`v1.7.0 自动拆解派发：${autoCaptured.entry.id} → ${autoTask.id} 派给 ${autoDispatch.workerId}`);
  core.cancelTask({ taskId: autoTask.id, reason: 'smoke 清理' });

  // ---- v1.8.0：建卡即自动派人（识别部门就派给该部门）
  core.setSettings({ autoDispatch: true });
  const docCard = core.addTask({
    title: '给 README 补一节安装说明',
    acceptanceCriteria: 'min_bytes: 200',
  });
  assert.equal(docCard.status, 'work', '自动派发成功后卡片应直接进 work');
  assert.equal(docCard.autoDispatch.ok, true);
  assert.equal(docCard.autoDispatch.workerId, 'docs', '文档活应派给文档角色');
  assert.equal(docCard.autoDispatch.kind, 'doc');
  const docRender = tools.get('butler_add_task').output.render({}, docCard)[0].text;
  assert.match(docRender, /已自动派发给/);
  pass(`v1.8.0 自动派发：${docCard.id} 识别为文档活 → docs`);

  // 关掉开关后必须停在待处理，并如实告诉调用方「没派」
  core.setSettings({ autoDispatch: false });
  const parked = core.addTask({ title: '自动派发关掉时建的卡', acceptanceCriteria: 'require: x' });
  assert.equal(parked.status, 'queue');
  assert.equal(parked.autoDispatch.ran, false);
  const parkedRender = tools.get('butler_add_task').output.render({}, parked)[0].text;
  assert.match(parkedRender, /自动派发已关闭/);
  pass('v1.8.0 关掉自动派发后卡片停在待处理（回执写明原因）');

  // 派发失败（锁被别的 Worker 占住）要留痕，但不能把卡弄丢
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src/hero.jsx'), 'export default 0;', 'utf8');
  core.lockResource({ resourcePath: 'src/hero.jsx', agentId: 'other-worker' });
  core.setSettings({ autoDispatch: true });
  const blocked = core.addTask({ title: '改一下 src/hero.jsx 的按钮样式', acceptanceCriteria: 'require: y' });
  assert.equal(blocked.status, 'queue', '派发失败必须回到待处理');
  assert.equal(blocked.autoDispatch.code, 'RESOURCE_LOCKED');
  assert.equal(blocked.autoDispatchError, 'RESOURCE_LOCKED');
  assert.ok(blocked.autoDispatchNote, '失败原因要钉在卡上，人不用猜');
  core.unlockResource({ resourcePath: 'src/hero.jsx', agentId: 'other-worker' });
  assert.equal(core.listTasks({ status: 'queue' }).tasks.some((task) => task.id === blocked.id), true);
  pass('v1.8.0 自动派发撞锁：卡片留在待处理并带上失败原因');
  core.cancelTask({ taskId: docCard.id, reason: 'smoke 清理' });
  core.cancelTask({ taskId: parked.id, reason: 'smoke 清理' });
  core.cancelTask({ taskId: blocked.id, reason: 'smoke 清理' });
  // 后面的小节仍走「手动派发」语义，把开关恢复成关闭状态，避免互相干扰。
  core.setSettings({ autoDispatch: false });

  // ---- v1.9.0：聊天机器人（QQ/IM）的需求不进收件箱，由那条会话自己回答
  // 本小节关心「收不收」，不关心拆卡，先关自动拆卡，结束时还原。
  const autoIngestBefore = core.settings().autoIngest;
  core.setSettings({ autoIngest: false });
  assert.equal(core.settings().captureIm, false, '默认不接管聊天机器人的需求');
  const qqMessage = {
    role: 'user',
    content: [{ type: 'text', text: '查一下WTMMSAP玩家社区建立的时间' }],
    source: { kind: 'user', rpcId: 'qq-ff92a564-3814-4e11-905b-ba41ad2b36be' },
  };
  const beforeQq = core.requests({ status: 'all' }).count;
  const imResult = core.captureRequest({ message: qqMessage, sessionId: 'session-smoke-qq' });
  assert.equal(imResult.captured, false, 'QQ 的话不该进收件箱');
  assert.equal(imResult.reason, 'im-direct');
  assert.equal(imResult.im, 'rpcId:qq');
  assert.equal(core.requests({ status: 'all' }).count, beforeQq, '台账里也不该留痕');
  const deskResult = core.captureRequest({ message: { role: 'user', content: '把登录页的按钮圆角改成 8px' } });
  assert.equal(deskResult.captured, true, '桌面消息照常收');
  const imRender = tools.get('butler_settings').output.render({}, { ...core.settings(), changed: false })[0].text;
  assert.match(imRender, /QQ\/IM 需求：不进收件箱/);
  core.setSettings({ captureIm: true });
  const imAllowed = core.captureRequest({ message: qqMessage, sessionId: 'session-smoke-qq' });
  assert.equal(imAllowed.captured, true, '打开 captureIm 后才收机器人的话');
  core.setSettings({ captureIm: false });
  pass(`v1.9.0 QQ/IM 需求默认不进收件箱（reason=${imResult.reason}，打开后才收 ${imAllowed.entry.id}）`);
  core.ignoreRequest({ requestId: deskResult.entry.id, reason: 'smoke 清理' });
  core.ignoreRequest({ requestId: imAllowed.entry.id, reason: 'smoke 清理' });
  core.setSettings({ autoIngest: autoIngestBefore });

  // ---- v2.0.0：巡查层（外挂架构师）+ Router 在线改规矩 + 20 人组织
  core.setSettings({ autoDispatch: false, autoIngest: false });
  const watchdogTool = tools.get('butler_watchdog');
  const rulesTool = tools.get('butler_rules');
  assert.ok(watchdogTool && rulesTool, '缺少 v2.0.0 的巡查/规则工具');

  // 干净板子：不硬凑 finding
  const clean = core.watchdog();
  assert.equal(clean.findings.filter((item) => item.severity !== 'info').length, 0, '干净板子不该报异常');
  assert.match(clean.verdict, /巡查通过/);
  pass(`v2.0.0 巡查：${clean.scanned} 张卡 · ${clean.verdict}`);

  // 造一张卡在 work 里躺 3 小时，巡查必须点名
  const staleCard = core.addTask({ title: '卡住的活：改首页横幅', acceptance: 'require: 首页' });
  core.dispatchTask({ taskId: staleCard.id, workerId: 'frontend', targetFiles: [] });
  core.store.withBoard((board) => {
    board.projects.main.tasks[staleCard.id].updatedAt = new Date(Date.now() - 3 * 3600 * 1000).toISOString();
  });
  const stalled = core.watchdog({ staleMinutes: 45 });
  const stalledFinding = stalled.findings.find((item) => item.kind === 'stalled' && item.taskId === staleCard.id);
  assert.ok(stalledFinding, '躺了 3 小时的卡必须被报 stalled');
  assert.equal(stalledFinding.severity, 'error');
  assert.match(stalledFinding.hint, /butler_worker_logs/);
  // 阈值放很大时同一张卡就不算卡住（证明判据是由参数决定的）
  const lenient = core.watchdog({ staleMinutes: 600 });
  assert.equal(lenient.findings.some((item) => item.kind === 'stalled' && item.taskId === staleCard.id), false);
  pass(`v2.0.0 巡查抓到卡死：${staleCard.id}（阈值 45 分钟报 error，600 分钟不报）`);

  // 在线改规矩：阈值 + 临时规范都要落盘
  const listed = await rulesTool.execute({ action: 'list' });
  assert.equal(listed.staleMinutes, 45);
  const saved = await rulesTool.execute({ action: 'set', stale_minutes: 25, router_prompt_extra: '- smoke：先别自动派给 docs' });
  assert.equal(saved.staleMinutes, 25);
  assert.equal(core.rules().staleMinutes, 25);
  assert.match(core.rules().routerPromptExtra, /smoke/);
  assert.match(rulesTool.output.render({}, saved)[0].text, /已更新/);
  assert.equal(core.watchdog().staleMinutes, 25, '改完阈值后巡查立刻用它');
  pass('v2.0.0 在线改规矩：阈值 45→25，临时规范已写入 settings.json');

  // 组织容量 = 架构文档的 20 席（前面把 frontend 改成 6 后仍然合计 20）
  const roster20 = core.roster();
  assert.equal(roster20.totals.capacity, 20, `组织容量应为 20，实际 ${roster20.totals.capacity}`);
  assert.equal(roster20.totals.roles, 5);
  assert.equal(core.watchdog().findings.some((item) => item.kind === 'team_size'), false, '容量刚好 20 时不该提示规模不符');
  pass('v2.0.0 组织：五个角色 · 容量合计 20（架构文档的 Team_Size）');

  // ---- v2.1.0：执行层（租约 + 授权范围 + 续跑回收）
  const heartbeatTool = tools.get('butler_heartbeat');
  const reclaimTool = tools.get('butler_reclaim_stale');
  assert.ok(heartbeatTool && reclaimTool, '缺少 v2.1.0 的心跳/续跑工具');

  const leased = core.addTask({ title: 'smoke：租约与授权范围', acceptance: 'require: 交付' });
  // 越界的目标文件必须被拒（授权范围之外）
  let outsideCode = null;
  try {
    core.dispatchTask({ taskId: leased.id, workerId: 'frontend', targetFiles: ['src/hero.jsx'], scope: ['docs/'] });
  } catch (error) {
    outsideCode = error?.code ?? null;
  }
  assert.equal(outsideCode, 'OUTSIDE_MANDATE', '目标文件超出 scope 应报 OUTSIDE_MANDATE');

  const dispatched21 = core.dispatchTask({
    taskId: leased.id,
    workerId: 'frontend',
    targetFiles: ['src/hero.jsx'],
    scope: ['src/'],
    spawn: false,
  });
  assert.equal(dispatched21.task.status, 'work');
  assert.equal(dispatched21.task.mandate.scoped, true);
  assert.ok(dispatched21.task.lease?.expiresAt, '派发应写入租约');
  pass(`v2.1.0 授权范围：src/ 内的 hero.jsx 可派发 · 租约到 ${dispatched21.task.lease.expiresAt}`);

  // 续租：心跳会把到期时间往后推
  const beat = core.heartbeat({ taskId: leased.id });
  assert.ok(Date.parse(beat.task.lease.expiresAt) >= Date.parse(dispatched21.task.lease.expiresAt));
  assert.match(heartbeatTool.output.render({}, beat)[0].text, /已续租/);
  pass('v2.1.0 续租：butler_heartbeat 推迟到期时间');

  // 续跑：把租约改成「两小时前就过期」，dry_run 只预览，真跑才回收
  core.store.withBoard((board) => {
    const task = board.projects.main.tasks[leased.id];
    const past = new Date(Date.now() - 2 * 3600 * 1000).toISOString();
    task.lease = { owner: 'frontend', heartbeatAt: past, expiresAt: past };
  });
  const wd21 = core.watchdog();
  assert.ok(
    wd21.findings.some((item) => item.kind === 'lease_expired' && item.taskId === leased.id),
    '租约过期应被巡查报出来',
  );
  const workBefore = core.listTasks({ status: 'work' }).count;
  const preview = await reclaimTool.execute({ dry_run: true });
  assert.equal(preview.count, 1, 'dry_run 应预览到 1 张卡');
  assert.equal(core.listTasks({ status: 'work' }).count, workBefore, 'dry_run 不能动板子');
  const reclaimed = await reclaimTool.execute({});
  assert.equal(reclaimed.reclaimed.length, 1);
  assert.equal(core.listTasks({ status: 'work' }).count, workBefore - 1);
  assert.ok(
    core.boardSnapshot().locks.every((lock) => lock.taskId !== leased.id),
    '回收必须释放这张卡的锁',
  );
  assert.match(reclaimTool.output.render({ dry_run: false }, reclaimed)[0].text, /已回收 1 张/);
  pass('v2.1.0 续跑：租约过期 → 巡查报 lease_expired → 回收释放锁回待处理');

  // 清理：取消卡住的卡、恢复规则，别把状态留给后面的断言
  core.cancelTask({ taskId: staleCard.id, reason: 'smoke 收尾' });
  core.cancelTask({ taskId: leased.id, reason: 'smoke 收尾' });
  core.setRules({ staleMinutes: 45, routerPromptExtra: '' });
  core.setSettings({ autoDispatch: false, autoIngest: false });

  // 忽略链路同样要手动路径（自动拆卡会把需求消费掉，ignoreRequest 就会报 ALREADY_INGESTED）
  core.setSettings({ autoIngest: false });
  const second = core.captureRequest({ message: { role: 'user', content: '顺便调研一下同类插件都在怎么做组织编排' } });
  const ignored = core.ignoreRequest({ requestId: second.entry.id, reason: '不在本期范围' });
  assert.equal(ignored.request.status, 'ignored');
  // 只断言「这条」被忽略：扫描挖掘的清理项也会进入 ignored，绝对计数不稳定
  assert.equal(
    core.requests({ status: 'ignored' }).requests.some((row) => row.id === second.entry.id),
    true,
    '被忽略的这条必须出现在 ignored 台账里',
  );
  pass('忽略需求 → status=ignored（幂等，不报错）');

  const rosterView = core.roster();
  assert.equal(rosterView.roles.length, 5);
  const tuned = core.setRole({ id: 'frontend', capacity: 6 });
  assert.equal(tuned.role.capacity, 6);
  assert.equal(core.roster().roles.find((role) => role.id === 'frontend').capacity, 6);
  pass(`组织表可调：${rosterView.roles.length} 个角色，frontend 容量已改为 6`);

  const afterIngest = core.boardSnapshot({});
  assert.ok(afterIngest.requests, 'snapshot 必须带需求摘要');
  assert.ok(afterIngest.roster, 'snapshot 必须带组织表');
  pass('boardSnapshot 带上 requests 与 roster（UI 一次拉全）');

  // 无宿主事件时（独立 MCP 形态）手动入箱也必须可用：工具层是薄封装，这里走 core + 预计算
  const captureTool = tools.get('butler_capture_request');
  assert.ok(captureTool, '缺少 butler_capture_request');
  assert.deepEqual(Object.keys(captureTool.parameters.properties), ['text']);
  const manual = core.captureRequest({ text: '请帮我给 src/hero.jsx 加上暗黑模式开关，尊重系统偏好', source: 'tool' });
  assert.equal(manual.captured, true);
  const manualPlan = core.analyzeRequest({ requestId: manual.entry.id }).plan;
  assert.equal(manualPlan.kind, 'code', '提到 .jsx 应判为代码活');
  assert.ok(manualPlan.roleName, '应给出建议角色名');
  core.ignoreRequest({ requestId: manual.entry.id, reason: 'smoke 收尾' });
  pass('butler_capture_request：无宿主事件时也能手动入箱并预计算');

  const selfCheckTool = tools.get('butler_self_check');
  assert.ok(selfCheckTool, '缺少 butler_self_check');
  assert.deepEqual(selfCheckTool.parameters.required, ['task_id']);
  const checked = await selfCheckTool.execute({ task_id: ingested.tasks[0].id });
  assert.ok(Array.isArray(checked.items) && checked.items.length >= 5, '自查必须逐条列出检查项');
  // 队列阶段只要求「验收可机判」，缺工件/未派发属于警告而非阻塞项
  assert.equal(checked.passed, true, '队列里的卡只要验收可机判就算自查通过');
  assert.ok(checked.warnings.includes('worker'), '未派发应作为警告列出');
  assert.equal(checked.items.find((item) => item.key === 'machine').ok, true);
  pass(`butler_self_check：${checked.verdict}（${checked.okCount}/${checked.total}，警告 ${checked.warnings.join('/') || '无'}）`);

  const cancelTarget = tools.get('butler_add_task').execute({ title: '会被取消的卡', acceptance_criteria: 'require: x' });
  const toolAdd = tools.get('butler_add_task');
  return cancelTarget.then((listed) => {
    core.dispatchTask({ taskId: listed.id, workerId: 'w-cancel', targetFiles: ['b.js'] });
    const cancelled = core.cancelTask({ taskId: listed.id, reason: '需求作废' });
    assert.equal(cancelled.task.status, 'cancelled');
    assert.deepEqual(cancelled.freedLocks, ['b.js']);
    pass('butler_cancel_task 等价路径：cancelled 且释放锁');

    const logTool = tools.get('butler_log_event');
    const noisy = '编译失败重试 '.repeat(200);
    return logTool.execute({ task_id: added.id, level: 'warn', message: noisy, worker_id: 'workbuddy-frontend' }).then((receipt) => {
      assert.equal(receipt.ok, true);
      assert.ok(receipt.ref.startsWith('side://'), '回执必须是 side:// 引用');
      assert.ok(receipt.bytes > 1000, `旁路文件应写入正文，实际 ${receipt.bytes} 字节`);
      const receiptBytes = Buffer.byteLength(JSON.stringify(receipt), 'utf8');
      assert.ok(receiptBytes < 200, `回执必须极小（实际 ${receiptBytes} 字节），否则上下文隔离失效`);
      assert.equal(JSON.stringify(receipt).includes(noisy.slice(0, 200)), false, '回执不得回传正文');
      pass(`butler_log_event 回执 ${receiptBytes} 字节，正文 ${receipt.bytes} 字节留在旁路`);

      const side = core.sidechannel();
      assert.ok(side.events >= 1);
      assert.ok(side.chars > 1000);
      assert.equal(side.estTokens, Math.round(side.chars / 4));
      pass(`旁路统计：${side.events} 条 / ${side.chars} 字符 / ≈${side.estTokens} token（未进入 Router）`);

      const logsTool = tools.get('butler_worker_logs');
      return logsTool.execute({ task_id: added.id, limit: 5 }).then((logs) => {
        assert.equal(logs.ok, true);
        assert.equal(logs.count, 1);
        assert.ok(logs.events[0].message.length > 1000, '按需回读时才取正文');
        pass('butler_worker_logs 按需回读正文（默认不进入主上下文）');

        // 工具层创建 → 收件箱不该被工具自身驳回污染
        return toolAdd.execute({ title: '工具层校验', acceptance_criteria: 'require: ok' }).then((toolResult) => {
          assert.equal(toolResult.ok, true);
          assert.equal(toolResult.status, 'queue');
          pass('工具层 butler_add_task 可用');
          return { root };
        });
      });
    });
  });
}

// ---------------------------------------------------------------- 2. routes
function stageRoutes() {
  step('stage 2/4 · Host 路由（capability probe + mock req/res）');
  const root = tmpRoot('butler-smoke-routes-');
  const core = new ButlerCore({ rootDir: root });
  // 路由段走「建卡 → 手动派发」的老链路；自动派发在 v1.8.0 小节单独验证。
  core.setSettings({ autoDispatch: false });
  const registered = new Map();
  const fakeCtx = {
    webServer: {
      register(route) {
        registered.set(route.path, route.handler);
      },
    },
  };

  registerButlerRoutes(fakeCtx, { core, packageRoot, log: () => {} });
  assert.equal(registered.size, 26, `应注册 26 条路由，实际 ${registered.size}`);
  for (const suffix of ['requests', 'capture', 'ingest', 'ignore', 'roster']) {
    assert.ok(
      registered.has(`/dsh-agent-butler/api/${suffix}`),
      `缺少 v1.2.0 路由 /api/${suffix}`,
    );
  }
  assert.ok(registered.has('/dsh-agent-butler/api/scan'), '缺少 v1.3.0 路由 /api/scan');
  assert.ok(registered.has('/dsh-agent-butler/api/role'), '缺少 v1.4.0 路由 /api/role');
  assert.ok(registered.has('/dsh-agent-butler/api/watchdog'), '缺少 v2.0.0 路由 /api/watchdog');
  assert.ok(registered.has('/dsh-agent-butler/api/heartbeat'), '缺少 v2.1.0 路由 /api/heartbeat');
  assert.ok(registered.has('/dsh-agent-butler/api/reclaim'), '缺少 v2.1.0 路由 /api/reclaim');
  assert.ok(registered.has('/dsh-agent-butler/api/executor'), '缺少 v2.2.0 路由 /api/executor');
  assert.ok(registered.has('/dsh-agent-butler/api/archive'), '缺少 v2.2.0 路由 /api/archive');
  assert.ok(registered.has('/dsh-agent-butler/api/architecture'), '缺少 /api/architecture 路由');
  for (const suffix of ['inbox', 'ack']) {
    assert.ok(
      registered.has(`/dsh-agent-butler/api/${suffix}`),
      `缺少 /api/${suffix} 路由`,
    );
  }
  pass(`注册路由 ${registered.size} 条（webServer.register 探针命中，含 inbox/ack/scan）`);

  const makeRes = () => {
    const res = { statusCode: 0, headers: {}, body: '' };
    res.setHeader = (name, value) => { res.headers[name.toLowerCase()] = value; };
    res.end = (chunk) => { res.body = String(chunk ?? ''); };
    return res;
  };
  const makeReq = (url, body) => {
    const listeners = {};
    const req = {
      url,
      // 同一路径 GET/POST 合并的路由按 method 分流，mock 必须如实带上
      method: body === undefined ? 'GET' : 'POST',
      body,
      on(event, fn) { (listeners[event] = listeners[event] || []).push(fn); return req; },
      emit(event, arg) { (listeners[event] || []).forEach((fn) => fn(arg)); return req; },
    };
    return req;
  };
  const invoke = async (routePath, { url = routePath, body } = {}) => {
    const res = makeRes();
    const req = makeReq(url, body);
    const promise = registered.get(routePath)(req, res);
    // 让 handler 有机会挂上 body 监听再喂数据
    await Promise.resolve();
    if (body && !req.body) req.emit('data', JSON.stringify(body));
    if (body && !req.body) req.emit('end');
    await promise;
    return res;
  };

  return (async () => {
    const health = await invoke('/dsh-agent-butler/api/health');
    assert.equal(health.statusCode, 200);
    const healthPayload = JSON.parse(health.body);
    assert.equal(healthPayload.ok, true);
    assert.equal(healthPayload.writable, true);
    pass('GET /api/health → 200（可写 ✓）');

    const created = await invoke('/dsh-agent-butler/api/add_task', {
      body: { title: '路由层任务', acceptance_criteria: 'require: 路由' },
    });
    assert.equal(created.statusCode, 200);
    const createdPayload = JSON.parse(created.body);
    assert.equal(createdPayload.ok, true);
    pass(`POST /api/add_task → 200（${createdPayload.id}）`);

    const board = await invoke('/dsh-agent-butler/api/board');
    assert.equal(board.statusCode, 200);
    assert.equal(JSON.parse(board.body).projects.length, 1);
    pass('GET /api/board → 200（1 个项目）');

    const logs = await invoke('/dsh-agent-butler/api/logs', { url: '/dsh-agent-butler/api/logs?limit=5' });
    assert.equal(logs.statusCode, 200);
    assert.ok(Array.isArray(JSON.parse(logs.body).entries));
    pass('GET /api/logs → 200');

    const dispatch = await invoke('/dsh-agent-butler/api/dispatch', {
      body: { task_id: createdPayload.id, worker_id: 'w-route', target_files: ['a.js'] },
    });
    assert.equal(dispatch.statusCode, 200);
    pass('POST /api/dispatch → 200');

    // Worker 侧提交（提交本身不是 HTTP 入口，由 Worker 通过工具/MCP 发起）
    fs.writeFileSync(path.join(root, 'a.js'), '路由层任务产物', 'utf8');
    core.submitArtifact({ taskId: createdPayload.id, artUrl: 'a.js', summary: 'v1' });

    const badReview = await invoke('/dsh-agent-butler/api/review', {
      body: { task_id: createdPayload.id, status: 'reject', feedback: '' },
    });
    assert.equal(badReview.statusCode, 400, '空反馈必须是 400');
    assert.equal(JSON.parse(badReview.body).code, 'FEEDBACK_REQUIRED');
    pass('POST /api/review 空反馈 → 400 FEEDBACK_REQUIRED');

    const goodReview = await invoke('/dsh-agent-butler/api/review', {
      body: { task_id: createdPayload.id, status: 'reject', feedback: '请补充路由守卫' },
    });
    assert.equal(goodReview.statusCode, 200);
    const reviewedPayload = JSON.parse(goodReview.body);
    assert.equal(reviewedPayload.task.status, 'queue');
    assert.deepEqual(reviewedPayload.freedLocks, ['a.js']);
    // 前台（UI）驳回必须进收件箱，并如实返回“未能唤醒 Router”的降级码
    assert.ok(reviewedPayload.inboxEntry, 'UI 驳回必须写入收件箱');
    assert.equal(reviewedPayload.wake.ok, false, '无 subagents 服务时唤醒必须优雅降级');
    assert.equal(reviewedPayload.wake.code, 'NO_SUBAGENTS');
    pass(`POST /api/review 带反馈驳回 → 200，任务回 queue 且锁释放（收件箱 +1，唤醒降级 ${reviewedPayload.wake.code}）`);

    const inboxRoute = await invoke('/dsh-agent-butler/api/inbox');
    assert.equal(JSON.parse(inboxRoute.body).inbox.count, 1);
    const inboxHealth = JSON.parse((await invoke('/dsh-agent-butler/api/health')).body);
    assert.equal(inboxHealth.inbox.count, 1, 'health 也要暴露收件箱条数');
    pass('GET /api/inbox → 1 条打回意见（health.inbox 同步）');

    const acked = await invoke('/dsh-agent-butler/api/ack', { body: { task_id: createdPayload.id } });
    const ackedPayload = JSON.parse(acked.body);
    assert.equal(ackedPayload.removed, 1);
    assert.equal(ackedPayload.remaining, 0);
    assert.equal(core.inbox().count, 0);
    pass('POST /api/ack → 收件箱清零');

    const earlyReview = await invoke('/dsh-agent-butler/api/review', {
      body: { task_id: createdPayload.id, status: 'reject', feedback: '还在排队就驳回' },
    });
    assert.equal(earlyReview.statusCode, 400);
    assert.equal(JSON.parse(earlyReview.body).code, 'ILLEGAL_REVIEW');
    pass('非待自查状态驳回 → 400 ILLEGAL_REVIEW（状态机守住）');

    // ---- v1.2.0 路由：需求收件箱 / 组织表
    // 先关掉 v1.7.0 的自动拆卡，才能验证「待拆解 → 手动 /api/ingest」这条路
    const autoOffRoute = await invoke('/dsh-agent-butler/api/settings', { body: { auto_ingest: false } });
    assert.equal(JSON.parse(autoOffRoute.body).autoIngest, false);
    assert.equal(JSON.parse(autoOffRoute.body).autoCancelOnDone, true, '只改一项不能把另一项冲掉');
    const capturedRoute = await invoke('/dsh-agent-butler/api/capture', {
      body: { text: '给面板加一个「按需求自动建卡」的说明区，并把组织表放到第二个标签页' },
    });
    assert.equal(capturedRoute.statusCode, 200);
    const capturedPayload = JSON.parse(capturedRoute.body);
    assert.equal(capturedPayload.captured, true);
    pass('POST /api/capture → 200（兜底手填入口）');

    const requestsRoute = await invoke('/dsh-agent-butler/api/requests', {
      url: '/dsh-agent-butler/api/requests?status=open',
    });
    const requestsPayload = JSON.parse(requestsRoute.body);
    assert.equal(requestsPayload.ok, true);
    assert.ok(requestsPayload.requests.length >= 1);
    assert.ok(requestsPayload.requests[0].kind, '列表带类型标签');
    assert.ok(requestsPayload.requests[0].acceptance, '列表带建议验收');
    pass(`GET /api/requests → ${requestsPayload.requests.length} 条待拆解（含类型/验收预览）`);

    const ingestRoute = await invoke('/dsh-agent-butler/api/ingest', {
      body: { request_id: requestsPayload.requests[0].id, auto_dispatch: true },
    });
    assert.equal(ingestRoute.statusCode, 200);
    const ingestPayload = JSON.parse(ingestRoute.body);
    assert.ok(ingestPayload.count >= 1);
    assert.ok(Array.isArray(ingestPayload.dispatched), 'auto_dispatch 要回传派发结果');
    pass(`POST /api/ingest → 建卡 ${ingestPayload.count} 张，派发 ${ingestPayload.dispatched.length} 张（一步到 Worker）`);

    // v1.7.0 路由：自动拆卡开着时，POST /api/capture 一步到位（建卡 + 派角色）
    await invoke('/dsh-agent-butler/api/settings', { body: { auto_ingest: true } });
    const autoRoute = await invoke('/dsh-agent-butler/api/capture', {
      body: { text: '给组织页补一张「最近三天谁最忙」的小报表' },
    });
    const autoRoutePayload = JSON.parse(autoRoute.body);
    assert.equal(autoRoutePayload.captured, true);
    assert.equal(autoRoutePayload.auto?.ran, true, 'UI 兜底粘贴也应自动拆解');
    assert.equal(autoRoutePayload.open, 0, '自动拆卡后收件箱不该再留这条');
    pass(`POST /api/capture（自动拆卡）→ 建卡 ${autoRoutePayload.auto.count} 张，派给 ${autoRoutePayload.auto.dispatched?.[0]?.workerId ?? '—'}`);

    const rosterRoute = await invoke('/dsh-agent-butler/api/roster');
    const rosterPayload = JSON.parse(rosterRoute.body);
    assert.equal(rosterPayload.ok, true);
    // 路由返回扁平结构（roles/totals 直接在顶层），与 core.roster() 一致
    assert.equal(rosterPayload.roles.length, 5);
    assert.ok(rosterPayload.totals.capacity > 0);
    const tunedRoute = await invoke('/dsh-agent-butler/api/roster', { body: { action: 'set', role: 'docs', capacity: 3 } });
    assert.equal(JSON.parse(tunedRoute.body).role.capacity, 3);
    pass('GET/POST /api/roster → 组织表可读可调');

    const kanban = await invoke('/dsh-agent-butler/kanban');
    assert.equal(kanban.statusCode, 200);
    assert.match(kanban.body, /dsh-Agent-Butler/);
    assert.match(kanban.body, /dsh-agent-butler\/api/);
    pass('GET /kanban → 200（独立看板 HTML）');

    const arch = await invoke('/dsh-agent-butler/api/architecture');
    assert.equal(arch.statusCode, 200);
    const archPayload = JSON.parse(arch.body);
    assert.equal(archPayload.ok, true);
    assert.equal(archPayload.schema, 'dsh.plugin-tree/1');
    assert.equal(archPayload.tree.id, 'root');
    assert.equal(archPayload.stats.tools, 26);
    pass('GET /api/architecture → 200（树状架构契约）');
  })();
}

// ---------------------------------------------------------------- 3. mcp
async function stageMcp() {
  step('stage 3/4 · 独立 MCP 服务（streamable-http）');
  const root = tmpRoot('butler-smoke-mcp-');
  const port = 24100 + Math.floor(Math.random() * 400);
  const child = spawn(process.execPath, [path.join(packageRoot, 'server', 'mcp-server.mjs'), '--transport', 'http', '--port', String(port), '--root', root], {
    cwd: packageRoot,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });

  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 8000;
  let up = false;
  try {
    while (Date.now() < deadline) {
      try {
        const response = await fetch(`${base}/health`);
        if (response.ok) { up = true; break; }
      } catch { /* not listening yet */ }
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    assert.equal(up, true, `MCP HTTP 服务未在超时内就绪。stderr: ${stderr.slice(0, 400)}`);
    const health = await (await fetch(`${base}/health`)).json();
    assert.equal(health.ok, true);
    pass(`GET /health → 200（端口 ${port}）`);

    const rpc = async (payload) => {
      const response = await fetch(`${base}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      assert.ok(response.ok, `JSON-RPC HTTP ${response.status}`);
      return response.json();
    };

    const init = await rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'smoke', version: '0' } } });
    assert.equal(init.result.serverInfo.name.includes('butler'), true, `serverInfo=${JSON.stringify(init.result.serverInfo)}`);
    assert.equal(typeof init.result.instructions, 'string');
    pass(`initialize → ${init.result.serverInfo.name} v${init.result.serverInfo.version}`);

    const list = await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    assert.equal(list.result.tools.length, 26);
    assert.ok(list.result.tools.every((tool) => tool.inputSchema));
    assert.ok(
      list.result.tools.some((tool) => tool.name === 'butler_cancel_task'),
      'MCP 层也必须暴露 butler_cancel_task',
    );
    assert.ok(
      list.result.tools.some((tool) => tool.name === 'butler_self_check'),
      'MCP 层也必须暴露 butler_self_check（离线形态没有 HTTP 路由可用）',
    );
    pass(`tools/list → ${list.result.tools.length} 个工具（inputSchema 已映射，含 cancel）`);

    const addCall = await rpc({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'butler_add_task', arguments: { title: 'MCP 任务', acceptance_criteria: 'require: 通过' } },
    });
    assert.equal(addCall.result.isError, undefined);
    assert.match(addCall.result.content[0].text, /任务已创建/);
    pass('tools/call butler_add_task → 文本回执');

    const failing = await rpc({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'butler_review_task', arguments: { task_id: 't-999', status: 'approve' } },
    });
    assert.equal(failing.result.isError, true);
    assert.match(failing.result.content[0].text, /TASK_NOT_FOUND/);
    pass('tools/call 错误 → isError + 错误码');

    const unknown = await rpc({ jsonrpc: '2.0', id: 5, method: 'nope/method', params: {} });
    assert.equal(unknown.error.code, -32601);
    pass('未知方法 → -32601');
  } finally {
    child.kill();
    await new Promise((resolve) => {
      child.on('exit', resolve);
      setTimeout(resolve, 1500);
    });
  }
}

// ---------------------------------------------------------------- 4. bundle
function stageBundle() {
  step('stage 4/4 · 产物一致性（manifest / patch / locale / client / kanban）');
  const manifest = JSON.parse(fs.readFileSync(path.join(packageRoot, 'package.json'), 'utf8'));
  assert.equal(manifest.name, '@local/dsh-agent-butler');
  assert.equal(manifest.type, 'module');
  assert.equal(manifest.dsh.bundle.patch, './cordis.patch.yml');
  assert.equal(manifest.dsh.client.platform, 'web');
  assert.ok(manifest.exports['./client']);
  assert.ok(manifest.files.includes('lib'));
  pass('package.json：bundle.patch + dsh.client + ./client 导出齐备');

  const patch = fs.readFileSync(path.join(packageRoot, 'cordis.patch.yml'), 'utf8');
  assert.match(patch, /id: dsh-agent-butler/);
  assert.match(patch, /name: '@local\/dsh-agent-butler'/);
  pass('cordis.patch.yml：insert 行正确');

  for (const locale of ['zh', 'en']) {
    const payload = JSON.parse(fs.readFileSync(path.join(packageRoot, 'locale', `${locale}.json`), 'utf8'));
    assert.ok(payload.meta.title);
    assert.ok(payload.meta.description);
    assert.equal(payload.meta.detail, 'docs/DETAIL.md');
  }
  pass('locale/zh.json + en.json：meta 元数据完整');

  const icon = fs.readFileSync(path.join(packageRoot, 'icon.svg'), 'utf8');
  assert.match(icon, /<svg/);
  assert.ok(Buffer.byteLength(icon, 'utf8') < 256 * 1024);
  pass(`icon.svg：${Buffer.byteLength(icon, 'utf8')} 字节（< 256 KiB）`);

  const client = fs.readFileSync(path.join(packageRoot, 'lib', 'client.js'), 'utf8');
  assert.match(client, /window\.__ModuleLoader__\.load\(/);
  assert.match(client, /id: '@local\/dsh-agent-butler'/);
  assert.match(client, /inject\s*[:=]\s*\[\s*['"]slots['"]\s*\]/);
  assert.match(client, /sidebar\.panellist/);
  assert.match(client, /ctx\.slots\.inject\('main'/);
  assert.match(client, /dsh-agent-butler\/api/);
  const browserGlobals = ['document.head.appendChild', 'document.body'];
  assert.ok(!client.includes(browserGlobals[1]), 'client 不应写入 document.body');
  pass('lib/client.js：loader 包装 + 两个 slot + 无 document.body 写入');

  const kanban = fs.readFileSync(path.join(packageRoot, 'server', 'kanban-standalone.html'), 'utf8');
  assert.match(kanban, /待处理/);
  assert.match(kanban, /执行中/);
  assert.match(kanban, /待自查/);
  assert.match(kanban, /已完成/);
  assert.match(kanban, /打回重做/);
  assert.match(kanban, /需求收件箱/);
  assert.match(kanban, /组织/);
  assert.match(kanban, /角色工作面板/);
  assert.match(kanban, /\/api\/role|API \+ '\/role/);
  assert.equal(kanban.includes('＋ 新建任务卡'), false, '独立看板也不该再有手动建卡入口');
  pass('kanban-standalone.html：四泳道 + 需求收件箱 + 组织 + 角色工作面板（无手动建卡）');

  const docs = ['README.md', 'CHANGELOG.md', 'LICENSE', 'docs/DETAIL.md', 'docs/ARCHITECTURE.md', 'docs/ROUTER_SYSTEM_PROMPT.md'];
  for (const doc of docs) {
    assert.ok(fs.existsSync(path.join(packageRoot, doc)), `缺少文档 ${doc}`);
  }
  pass(`文档齐备（${docs.length} 份）`);
}

// ---------------------------------------------------------------- run
const skipMcp = process.argv.includes('--skip-mcp') || process.env.SMOKE_SKIP_MCP === '1';
try {
  await stageCore();
  await stageRoutes();
  if (skipMcp) step('stage 3/4 · 跳过（--skip-mcp：当前环境禁止子进程，MCP 需在普通终端跑）');
  else await stageMcp();
  stageBundle();
  console.log(
    skipMcp
      ? '\n✅ smoke 通过：核心 / 路由 / 产物 三段通过（MCP 段被 --skip-mcp 跳过，需另在普通终端跑）'
      : '\n✅ smoke 全绿：核心 / 路由 / MCP / 产物 四段通过',
  );
} catch (error) {
  console.error('\n❌ smoke 失败:', error?.stack || error);
  process.exitCode = 1;
}
