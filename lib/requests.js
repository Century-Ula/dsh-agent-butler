/**
 * 需求收件箱（v1.2.0）
 *
 * 用户在 DSH 里说出的每一句「要做什么」，都由宿主事件 `agent/inbox/inserted`
 * 捕获，落到 `.dsh-butler/requests.jsonl`（append-only）。这里**不做**任何解析——
 * 解析在 `lib/ingest.js`（纯函数），组织在 `lib/roster.js`。
 *
 * 设计约束（与 board.json 的区别）：
 * - 不拿 board 锁：收件箱是高频追加，抢 board 锁会拖慢每个用户回合；
 * - 不写 board.json：需求是「原料」，任务卡是「产物」，原料不该污染任务状态机；
 * - 10 分钟窗口按 sha256 去重：同一条消息可能因重试/回填被投递多次；
 * - 只保留最近 200 条：收件箱是工作队列，不是审计日志（journal 才是）。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { nowIso } from './store.js';

/** 收件箱保留条数上限。 */
export const MAX_KEEP = 200;
/** 去重窗口：窗口内同 sha256 视为同一条需求。 */
export const DEDUPE_WINDOW_MS = 10 * 60 * 1000;
/** 单条需求正文上限（字符）。 */
export const MAX_TEXT = 4000;
/** 需求状态：待拆解 / 已拆解 / 已忽略。 */
export const STATUSES = ['open', 'ingested', 'ignored'];

/** 收件箱文件绝对路径。 */
export function requestsFile(store) {
  return path.join(store.base, 'requests.jsonl');
}

/** 确保 `.dsh-butler/` 存在（收件箱可能在 board 之前被写入）。 */
function ensureDir(store) {
  fs.mkdirSync(store.base, { recursive: true });
}

/** 正文指纹。 */
export function sha256(text) {
  return crypto.createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex');
}

/** 逐行读取，跳过撕裂行（进程被杀的半行）。 */
export function readRequests(store) {
  const file = requestsFile(store);
  let raw = '';
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  const rows = [];
  for (const line of raw.split('\n')) {
    const text = line.trim();
    if (!text) continue;
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === 'object' && typeof parsed.id === 'string') rows.push(parsed);
    } catch {
      /* 撕裂行：忽略 */
    }
  }
  return rows;
}

/**
 * 需求提出的时段（早/中/晚）。用「用户看到的钟点」而不是 UTC：
 * 收纳箱是给人看的时间线，凌晨提交和下午提交是两种记忆。
 */
const DAY_PARTS = [
  [6, '凌晨'],
  [9, '早上'],
  [11, '上午'],
  [13, '中午'],
  [17, '下午'],
  [19, '傍晚'],
  [23, '晚上'],
  [24, '深夜'],
];

export function timeOfDay(at) {
  const ms = Date.parse(String(at ?? ''));
  const hour = Number.isFinite(ms) ? new Date(ms).getHours() : new Date().getHours();
  for (const [limit, label] of DAY_PARTS) {
    if (hour < limit) return label;
  }
  return '深夜';
}

/**
 * 给一条需求补上「给人看」的派生字段：时段、会话出处、是否就在当前会话里。
 * 派生而不是落盘，避免老台账因为新增字段而需要迁移。
 */
export function decorateRequest(row, { currentSessionId = null } = {}) {
  if (!row) return row;
  const sameSession = Boolean(currentSessionId && row.sessionId && String(row.sessionId) === String(currentSessionId));
  return {
    ...row,
    timeLabel: timeOfDay(row.at),
    isCurrentSession: sameSession,
    sessionLabel: sameSession
      ? '当前会话'
      : row.sessionTitle
        ? `《${row.sessionTitle}》`
        : row.sessionId
          ? `会话 ${String(row.sessionId).slice(0, 8)}`
          : '本次对话',
  };
}

/** 按状态过滤（默认全部），新→旧。 */
export function listRequests(store, { status } = {}) {
  const rows = readRequests(store);
  const filtered = status ? rows.filter((row) => row.status === status) : rows;
  return filtered.sort((a, b) => String(b.at).localeCompare(String(a.at)));
}

/** 所有待拆解需求，新→旧。 */
export function openRequests(store) {
  return listRequests(store, { status: 'open' });
}

/** 待拆解数量（给 UI 药丸与系统提示用）。 */
export function countOpen(store) {
  return readRequests(store).filter((row) => row.status === 'open').length;
}

/** 按 id 取一条。 */
export function findRequest(store, id) {
  return readRequests(store).find((row) => row.id === String(id ?? '')) ?? null;
}

/**
 * 追加一条需求。
 * @returns {{entry: object, duplicate: boolean, total: number}}
 *   duplicate=true 表示窗口内已存在同正文需求，此时不落盘，返回原有条目。
 */
export function appendRequest(store, {
  text = '',
  sessionId = null,
  sessionTitle = null,
  agentId = null,
  source = 'inbox',
  at = nowIso(),
  dedupeWindowMs = DEDUPE_WINDOW_MS,
  activeSession = false,
  inProgress = false,
} = {}) {
  const body = String(text ?? '').slice(0, MAX_TEXT);
  if (!body.trim()) {
    return { entry: null, duplicate: false, total: countOpen(store) };
  }
  const digest = sha256(body);
  const rows = readRequests(store);
  const atMs = Date.parse(at) || Date.now();
  // 历史会话挖掘用 Infinity 做**永久**去重：同一句话跨会话反复出现时只入箱一次。
  const dup = rows.find((row) => row.sha === digest && atMs - (Date.parse(row.at) || 0) < dedupeWindowMs);
  if (dup) {
    return { entry: dup, duplicate: true, total: countOpen(store) };
  }
  const seq = rows.length + 1;
  const entry = {
    id: `r-${String(seq).padStart(3, '0')}`,
    at,
    sha: digest,
    status: 'open',
    source,
    sessionId,
    sessionTitle,
    agentId,
    // 这条需求是不是「正在做的事」：会话仍在推进、或用户此刻就在说。
    // 收件箱据此打标签，否则人分不清「要开工」和「已经在开工」。
    activeSession: Boolean(activeSession),
    inProgress: Boolean(inProgress),
    chars: body.length,
    text: body,
  };
  ensureDir(store);
  fs.appendFileSync(requestsFile(store), `${JSON.stringify(entry)}\n`, 'utf8');
  const total = pruneRequests(store);
  return { entry, duplicate: false, total };
}

/** 改写一条（状态流转），tmp + rename 保证原子。 */
export function updateRequest(store, id, patch = {}) {
  const rows = readRequests(store);
  const index = rows.findIndex((row) => row.id === String(id ?? ''));
  if (index < 0) return null;
  const next = { ...rows[index], ...patch, id: rows[index].id, updatedAt: nowIso() };
  rows[index] = next;
  writeAll(store, rows);
  return next;
}

/** 整体重写（仅用于状态变更/裁剪，量级 ≤ 200 行）。 */
function writeAll(store, rows) {
  ensureDir(store);
  const file = requestsFile(store);
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, rows.map((row) => JSON.stringify(row)).join('\n') + (rows.length ? '\n' : ''), 'utf8');
  fs.renameSync(tmp, file);
}

/** 保留最近 keep 条（默认 MAX_KEEP），返回剩余条数。 */
export function pruneRequests(store, keep = MAX_KEEP) {
  const rows = readRequests(store);
  if (rows.length <= keep) return rows.length;
  const sorted = rows.sort((a, b) => String(a.at).localeCompare(String(b.at)));
  const kept = sorted.slice(sorted.length - keep);
  writeAll(store, kept);
  return kept.length;
}

/** 收件箱概况（给 boardSnapshot / health / 系统提示）。 */
export function summary(store) {
  const rows = readRequests(store);
  const open = rows.filter((row) => row.status === 'open');
  const latest = open.sort((a, b) => String(b.at).localeCompare(String(a.at)))[0] ?? null;
  return {
    total: rows.length,
    count: open.length,
    ingested: rows.filter((row) => row.status === 'ingested').length,
    ignored: rows.filter((row) => row.status === 'ignored').length,
    latest: latest ? { id: latest.id, at: latest.at, chars: latest.chars, preview: latest.text.slice(0, 120) } : null,
  };
}

/** 清空收件箱（测试与「重置」用）。 */
export function clearRequests(store) {
  try {
    fs.rmSync(requestsFile(store), { force: true });
  } catch {
    /* ignore */
  }
  return 0;
}

export default {
  MAX_KEEP,
  DEDUPE_WINDOW_MS,
  MAX_TEXT,
  STATUSES,
  requestsFile,
  sha256,
  readRequests,
  listRequests,
  timeOfDay,
  decorateRequest,
  openRequests,
  countOpen,
  findRequest,
  appendRequest,
  updateRequest,
  pruneRequests,
  summary,
  clearRequests,
};
