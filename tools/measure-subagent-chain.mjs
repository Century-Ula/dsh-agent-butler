#!/usr/bin/env node
/**
 * 子agent 调用链路的统一量尺（只读）。
 *
 * 口径：
 * - C_attempt：台账中实际交给宿主的创建请求（成功交付 + 宿主拒绝/抛错），按 callId 去重；批次共享 callId 只算一次。预检拦截/冷却抑制不记调用。
 * - T_total：成功调用的会话各 assistant/message.data.usage.totalTokens 之和；--root-session 给定时把 Router 根会话也计入。
 * - L：外部请求被 Butler 收下的时刻 → 该请求全部必需卡最终 task_approved 的墙钟。
 * 回放的合成数据只能验证本工具，不可当作线上 token 或时延成绩。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { listSessionFiles, readSession } from '../lib/sessions.js';

const USAGE_EVENTS = new Set(['task_worker_spawned', 'task_worker_spawn_failed', 'oversight_assigned', 'oversight_member_assigned', 'oversight_assign_failed']);
const ms = (value) => { const n = Date.parse(value ?? ''); return Number.isFinite(n) ? n : null; };
const round = (n, digits = 4) => Math.round(n * 10 ** digits) / 10 ** digits;

export function readJournalEvents(baseOrFile) {
  let files;
  if (fs.existsSync(baseOrFile) && fs.statSync(baseOrFile).isFile()) files = [baseOrFile];
  else {
    const names = fs.existsSync(baseOrFile) ? fs.readdirSync(baseOrFile).filter((name) => /^journal(?:-.*)?\.jsonl$/.test(name)).sort() : [];
    files = names.map((name) => path.join(baseOrFile, name));
  }
  const events = [];
  for (const file of files) {
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try { const event = JSON.parse(line); if (ms(event.at ?? event.attemptedAt) !== null) events.push(event); } catch { /* 损坏行不参与统计 */ }
    }
  }
  return events.sort((a, b) => (ms(a.at ?? a.attemptedAt) ?? 0) - (ms(b.at ?? b.attemptedAt) ?? 0));
}

/** 只统计新台账字段齐全的调用事件；旧日志缺 callId 则单列 legacyUntracked，不猜。 */
export function measureCalls(events, { fromMs = null, toMs = null, requestIds = null } = {}) {
  const wanted = requestIds?.length ? new Set(requestIds) : null;
  // 监督事件常不带 requestId，只带 taskIds；用 request_ingested 的建卡归属反查请求。
  const requestByTask = new Map();
  for (const event of events) {
    if (event.type !== 'request_ingested' || !event.requestId) continue;
    for (const taskId of event.taskIds ?? []) requestByTask.set(taskId, event.requestId);
  }
  const calls = new Map();
  let legacyUntracked = 0;
  for (const event of events) {
    if (!USAGE_EVENTS.has(event.type)) continue;
    const at = ms(event.attemptedAt ?? event.at);
    if (at !== null) { if (fromMs !== null && at < fromMs) continue; if (toMs !== null && at > toMs) continue; }
    const attributed = new Set();
    if (event.requestId) attributed.add(event.requestId);
    for (const taskId of [...(event.taskIds ?? []), ...(event.taskId ? [event.taskId] : [])]) {
      const req = requestByTask.get(taskId);
      if (req) attributed.add(req);
    }
    if (wanted && ![...attributed].some((id) => wanted.has(id))) continue;
    if (!event.callId) { legacyUntracked += 1; continue; }
    let call = calls.get(event.callId);
    if (!call) {
      call = {
        callId: event.callId, kind: event.kind ?? event.callType ?? 'unknown', role: event.role ?? null,
        sessionId: event.sessionId ?? null, requestIds: event.requestId ? [event.requestId] : [], taskIds: [], orderIds: [],
        attempts: 0, delivered: false, invoked: event.invoked !== false, codes: [],
      };
      calls.set(event.callId, call);
    }
    if (event.type === 'oversight_member_assigned') {
      // 同一批的成员事件只是归属展开，不增加尝试次数。
    } else {
      call.attempts += 1;
      if (event.delivered === true || event.type === 'task_worker_spawned') call.delivered = true;
      if (event.code) call.codes.push(event.code);
    }
    if (event.sessionId) call.sessionId = event.sessionId;
    for (const id of event.taskIds ?? []) if (!call.taskIds.includes(id)) call.taskIds.push(id);
    for (const id of event.orderIds ?? []) if (!call.orderIds.includes(id)) call.orderIds.push(id);
    for (const id of attributed) if (!call.requestIds.includes(id)) call.requestIds.push(id);
  }
  const list = [...calls.values()];
  const byKind = {};
  for (const call of list) {
    const key = call.kind === 'manager' ? 'manager' : call.kind;
    byKind[key] ??= { total: 0, delivered: 0, failed: 0 };
    byKind[key].total += 1; byKind[key][call.delivered ? 'delivered' : 'failed'] += 1;
  }
  return { calls: list, invocations: list.length, delivered: list.filter((c) => c.delivered).length, failedAttempts: list.filter((c) => !c.delivered).length, byKind, legacyUntracked };
}

export function sessionUsage(records) {
  let totalTokens = 0, inputTokens = 0, outputTokens = 0, cacheReadTokens = 0, cacheWriteTokens = 0, modelCalls = 0, usageMissing = 0, totalMismatch = 0;
  for (const record of records) {
    if (record?.type !== 'assistant/message') continue;
    const usage = record?.data?.usage;
    if (!usage) { usageMissing += 1; continue; }
    modelCalls += 1;
    totalTokens += Number(usage.totalTokens) || 0;
    inputTokens += Number(usage.inputTokens) || 0;
    outputTokens += Number(usage.outputTokens) || 0;
    cacheReadTokens += Number(usage.cacheReadTokens) || 0;
    cacheWriteTokens += Number(usage.cacheWriteTokens) || 0;
    const parts = (Number(usage.inputTokens) || 0) + (Number(usage.outputTokens) || 0) + (Number(usage.cacheReadTokens) || 0) + (Number(usage.cacheWriteTokens) || 0);
    if (Number(usage.totalTokens) !== parts) totalMismatch += 1;
  }
  return { totalTokens, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, modelCalls, usageMissing, totalMismatch };
}

export function attachTokens(calls, { sessionsRoot, workspace = null, rootSession = null } = {}) {
  const normalize = (id) => String(id ?? '').replace(/^session-/, '');
  const wanted = new Set(calls.filter((c) => c.delivered && c.sessionId).map((c) => normalize(c.sessionId)));
  if (rootSession) wanted.add(normalize(rootSession));
  const files = listSessionFiles({ root: sessionsRoot, workspace, maxSessions: 100000, maxBytes: Number.MAX_SAFE_INTEGER });
  const found = new Map();
  for (const file of files) if (wanted.has(normalize(file.id))) found.set(normalize(file.id), file);
  wanted.delete(normalize(rootSession));
  const usageById = new Map();
  for (const id of found.keys()) {
    try {
      const read = readSession(found.get(id).file, { maxBytes: Number.MAX_SAFE_INTEGER });
      if (read) usageById.set(id, { ...sessionUsage(read.records), records: read.records.length });
    } catch { /* 未读出的会话在 missingSessions 中如实报告 */ }
  }
  let childTokens = 0; let modelCalls = 0; let usageMissing = 0; let totalMismatch = 0;
  const missingSessions = [];
  const countedSessions = new Set();
  for (const call of calls) {
    if (!call.delivered || !call.sessionId) continue;
    const sessionKey = normalize(call.sessionId);
    if (countedSessions.has(sessionKey)) continue; // 同一执行会话即使被多个归属引用，token 也只计一次。
    const usage = usageById.get(sessionKey);
    if (!usage) { missingSessions.push(call.sessionId); continue; }
    countedSessions.add(sessionKey);
    Object.assign(call, { tokens: usage.totalTokens, modelCalls: usage.modelCalls });
    childTokens += usage.totalTokens; modelCalls += usage.modelCalls; usageMissing += usage.usageMissing; totalMismatch += usage.totalMismatch;
  }
  const root = rootSession ? usageById.get(normalize(rootSession)) ?? null : null;
  const rootTokens = root?.totalTokens ?? 0;
  return {
    childTokens, rootTokens, totalTokens: childTokens + rootTokens, modelCalls: modelCalls + (root?.modelCalls ?? 0),
    usageMissing: usageMissing + (root?.usageMissing ?? 0), totalMismatch: totalMismatch + (root?.totalMismatch ?? 0), missingSessions,
    rootSession: rootSession ? normalize(rootSession) : null,
  };
}

export function measureLatency(events, { requestIds = null } = {}) {
  const requests = new Map();
  const requestByTask = new Map();
  for (const event of events) {
    if (event.type !== 'request_ingested' || !event.requestId) continue;
    for (const taskId of event.taskIds ?? []) requestByTask.set(taskId, event.requestId);
  }
  const ensure = (id) => { if (!requests.has(id)) requests.set(id, { requestId: id, capturedAt: null, taskIds: new Set(), submitted: new Map(), approved: new Map(), dispatched: new Map() }); return requests.get(id); };
  for (const event of events) {
    const at = ms(event.at);
    if (at === null) continue;
    // task_dispatched / artifact_submitted / task_approved 本身不带 requestId。
    const id = event.requestId ?? (event.taskId ? requestByTask.get(event.taskId) : null);
    if (requestIds?.length && (!id || !requestIds.includes(id))) continue;
    if (!id) continue;
    if (event.type === 'request_captured') { const r = ensure(id); if (r.capturedAt === null || at < r.capturedAt) r.capturedAt = at; }
    if (event.type === 'request_ingested') { const r = ensure(id); for (const taskId of event.taskIds ?? []) r.taskIds.add(taskId); }
    if (event.type === 'task_dispatched' && event.taskId) { const r = ensure(id); const arr = r.dispatched.get(event.taskId) ?? []; arr.push(at); r.dispatched.set(event.taskId, arr); }
    if (event.type === 'artifact_submitted' && event.taskId) { const r = ensure(id); const arr = r.submitted.get(event.taskId) ?? []; arr.push(at); r.submitted.set(event.taskId, arr); }
    if (event.type === 'task_approved' && event.taskId) { const r = ensure(id); const arr = r.approved.get(event.taskId) ?? []; arr.push(at); r.approved.set(event.taskId, arr); }
  }
  const items = [];
  for (const r of requests.values()) {
    const taskIds = [...r.taskIds];
    const complete = r.capturedAt !== null && taskIds.length > 0 && taskIds.every((taskId) => (r.approved.get(taskId)?.length ?? 0) > 0);
    const end = complete ? Math.max(...taskIds.map((taskId) => Math.max(...r.approved.get(taskId)))) : null;
    const stages = [];
    if (complete) for (const taskId of taskIds) {
      const approvedAt = Math.max(...r.approved.get(taskId));
      const sub = (r.submitted.get(taskId) ?? []).filter((t) => t <= approvedAt).sort((a, b) => a - b).at(-1) ?? null;
      // 取该次提交前最近一次派发；返工重派后不能用首派的旧时刻压低耗时。
      const disp = (r.dispatched.get(taskId) ?? []).filter((t) => sub !== null && t <= sub).sort((a, b) => a - b).at(-1) ?? null;
      stages.push({ taskId, dispatchToSubmitMs: disp !== null && sub !== null ? sub - disp : null, submitToApprovalMs: sub !== null ? approvedAt - sub : null });
    }
    items.push({ requestId: r.requestId, capturedAt: r.capturedAt === null ? null : new Date(r.capturedAt).toISOString(), endToEndMs: complete ? end - r.capturedAt : null, complete, taskIds, taskCount: taskIds.length, stages });
  }
  return { requests: items, valid: items.length > 0 && items.every((item) => item.complete) };
}

export function compareReports(base, candidate) {
  const dCalls = base.invocations > 0 ? (base.invocations - candidate.invocations) / base.invocations : null;
  const dTokens = base.totalTokens > 0 ? (base.totalTokens - candidate.totalTokens) / base.totalTokens : null;
  const latencyIncrease = base.latencyMs > 0 && candidate.latencyMs !== null ? (candidate.latencyMs - base.latencyMs) / base.latencyMs : null;
  const callDropInRange = dCalls !== null && dCalls >= 0.2 && dCalls <= 0.4;
  const tokenDropNotLess = dTokens !== null && dCalls !== null && dTokens >= dCalls;
  const latencyWithinLimit = latencyIncrease !== null && latencyIncrease <= 0.1;
  return { callDrop: dCalls === null ? null : round(dCalls), tokenDrop: dTokens === null ? null : round(dTokens), latencyIncrease: latencyIncrease === null ? null : round(latencyIncrease), callDropInRange, tokenDropNotLess, latencyWithinLimit, performanceGatePassed: callDropInRange && tokenDropNotLess && latencyWithinLimit };
}

function parseArgs(argv) {
  const out = { requestIds: [], json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--journal') out.journal = argv[++i];
    else if (arg === '--sessions-root') out.sessionsRoot = argv[++i];
    else if (arg === '--workspace') out.workspace = argv[++i];
    else if (arg === '--root-session') out.rootSession = argv[++i];
    else if (arg === '--request') out.requestIds.push(argv[++i]);
    else if (arg === '--from') out.from = argv[++i];
    else if (arg === '--to') out.to = argv[++i];
    else if (arg === '--out') out.out = argv[++i];
    else if (arg === '--json') out.json = true;
    else if (arg === '--help' || arg === '-h') out.help = true;
    else throw new Error('未知参数：' + arg);
  }
  return out;
}

export function measureChain({ journal, sessionsRoot, workspace = null, rootSession = null, requestIds = [], from = null, to = null } = {}) {
  if (!journal) throw new Error('缺少 --journal');
  const events = readJournalEvents(journal);
  const fromMs = from ? Date.parse(from) : null; const toMs = to ? Date.parse(to) : null;
  if ((from && !Number.isFinite(fromMs)) || (to && !Number.isFinite(toMs))) throw new Error('--from/--to 必须是 ISO 时间');
  const counted = measureCalls(events, { fromMs, toMs, requestIds });
  const tokens = sessionsRoot ? attachTokens(counted.calls, { sessionsRoot, workspace, rootSession }) : { childTokens: null, rootTokens: null, totalTokens: null, missingSessions: ['未提供 sessions root'] };
  const latency = measureLatency(events, { requestIds });
  const latencyMs = latency.valid ? Math.max(...latency.requests.map((item) => item.endToEndMs)) : null;
  return { schema: 'butler-subagent-metrics/1', generatedAt: new Date().toISOString(), window: { from, to }, requestIds, invocations: counted.invocations, callSessions: counted.calls.map(({ callId, kind, role, sessionId, delivered, invoked, codes, tokens: t, modelCalls, requestIds: rids, taskIds, orderIds }) => ({ callId, kind, role, sessionId, delivered, invoked, codes, tokens: t ?? null, modelCalls: modelCalls ?? null, requestIds: rids, taskIds, orderIds })), delivered: counted.delivered, failedAttempts: counted.failedAttempts, byKind: counted.byKind, legacyUntracked: counted.legacyUntracked, ...tokens, latencyMs, latency, note: rootSession ? 'T_total = 子会话语料 + Router 根会话' : '未指定 --root-session：totalTokens 仅含成功调用会话，不是全链路成本' };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  try {
    const args = parseArgs(process.argv.slice(2));
    if (args.help) { console.log('用法：node tools/measure-subagent-chain.mjs --journal <.dsh-butler|journal.jsonl> --sessions-root <dir> --root-session <id> --request <r-id> [--workspace <cwd>] [--from ISO --to ISO] [--json] [--out file]'); process.exit(0); }
    if (!args.sessionsRoot) args.sessionsRoot = path.join(process.env.USERPROFILE ?? process.env.HOME ?? '', '.dsh', 'sessions');
    const report = measureChain({ journal: args.journal, sessionsRoot: args.sessionsRoot, workspace: args.workspace, rootSession: args.rootSession, requestIds: args.requestIds, from: args.from, to: args.to });
    const text = args.json ? JSON.stringify(report, null, 2) : ['子agent 调用：' + report.invocations + '（成功 ' + report.delivered + ' / 失败尝试 ' + report.failedAttempts + '）', 'token：子会话 ' + report.childTokens + ' + Router ' + report.rootTokens + ' = ' + report.totalTokens, '端到端：' + (report.latencyMs === null ? '不完整' : report.latencyMs + ' ms'), '缺失会话：' + report.missingSessions.length, report.note].join('\n');
    if (args.out) fs.writeFileSync(args.out, text + (text.endsWith('\n') ? '' : '\n')); else console.log(text);
    if (!report.latency.valid || report.missingSessions.length) process.exitCode = 2;
  } catch (error) { console.error(String(error?.message ?? error)); process.exitCode = 1; }
}
