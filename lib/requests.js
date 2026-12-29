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
/** 收件箱字节上限：按条数裁管不住「每条都顶到 4000 字」的情况（实测 277 KB / 179 行）。 */
export const MAX_BYTES = 256 * 1024;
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

/** v2.3.2（C5 · 文档方案 5）：open 状态的热文件。冷数据仍留在 requests.jsonl。 */
export function openRequestsFile(store) {
  return path.join(store.base, 'requests-open.jsonl');
}

/**
 * 计数文件（v2.3.2 · 文档方案 5 第 3 点）。
 *
 * total / ingested / ignored 原来靠整读 requests.jsonl 逐行数，200 行 366 KB 时是
 * 3.5 ms，而 boardSnapshot 每拍都要这个数。改成写路径顺手把计数落成一个小 JSON，
 * 读路径只认 `sourceSig`（台账的 size@mtime）——台账没变就直接用，变了才重算，
 * 所以不会出现「计数与台账不一致」。
 */
export function statsFile(store) {
  return path.join(store.base, 'requests-stats.json');
}

/** 单调递增的请求序号水位；物理删除某条请求后，新请求仍不得复用它的 id。 */
export function requestsSeqFile(store) {
  return path.join(store.base, 'requests-seq.json');
}

function readHighWater(store) {
  try {
    const raw = JSON.parse(fs.readFileSync(requestsSeqFile(store), 'utf8'));
    const seq = Number(raw?.seq);
    return Number.isFinite(seq) && seq > 0 ? Math.floor(seq) : 0;
  } catch {
    return 0;
  }
}

function writeHighWater(store, seq) {
  if (!Number.isFinite(seq) || seq <= readHighWater(store)) return;
  ensureDir(store);
  const file = requestsSeqFile(store);
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify({ seq: Math.floor(seq) }), 'utf8');
  fs.renameSync(tmp, file);
}

/** open 热文件对应的台账签名；没有匹配的签名时不得信任热文件。 */
function openMetaFile(store) {
  return path.join(store.base, 'requests-open.meta.json');
}

function countRows(rows) {
  return {
    total: rows.length,
    open: rows.filter((row) => row.status === 'open').length,
    ingested: rows.filter((row) => row.status === 'ingested').length,
    ignored: rows.filter((row) => row.status === 'ignored').length,
  };
}

function writeStats(store, rows) {
  const counts = countRows(rows);
  try {
    ensureDir(store);
    fs.writeFileSync(
      statsFile(store),
      JSON.stringify({ ...counts, sourceSig: fileSignature(requestsFile(store)), at: nowIso() }),
      'utf8',
    );
  } catch {
    /* 计数文件写不出来就退回整读，不影响正确性 */
  }
  return counts;
}

function readStats(store) {
  try {
    const raw = JSON.parse(fs.readFileSync(statsFile(store), 'utf8'));
    if (raw && typeof raw.total === 'number' && raw.sourceSig === fileSignature(requestsFile(store))) return raw;
  } catch {
    /* 没计数文件或已失效 */
  }
  return null;
}

/**
 * v2.3.2（C5 · 文档方案 5）：`requests.jsonl` 的 mtime+size 读缓存。
 *
 * 一轮轮询里 requests.jsonl 会被整读 8 次（append 去重、summary、list、find…），
 * 277 KB 每次全量 JSON.parse。缓存键取 stat.mtimeMs+size，命中就返回深拷贝；
 * 任何写路径（append / update / prune / clear）都会直接失效，所以读到的不会是旧数据。
 */
const readCache = new Map();

function fileSignature(file) {
  try {
    const stat = fs.statSync(file);
    // inode 也纳入签名：状态改写走 tmp+rename，即使同毫秒、同大小，inode 仍会变化。
    return `${stat.ino}:${stat.size}:${stat.mtimeMs}`;
  } catch {
    return null;
  }
}

function invalidate(store) {
  readCache.delete(requestsFile(store));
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
  const signature = fileSignature(file);
  const cached = readCache.get(file);
  if (cached && signature && cached.signature === signature) return structuredClone(cached.rows);
  let raw = '';
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    readCache.delete(file);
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
  if (signature) readCache.set(file, { signature, rows: structuredClone(rows) });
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
  const rows = status === 'open' ? readOpenRequests(store) : readRequests(store);
  const filtered = status ? rows.filter((row) => row.status === status) : rows;
  return filtered.sort((a, b) => String(b.at).localeCompare(String(a.at)));
}

/** 所有待拆解需求，新→旧。 */
export function openRequests(store) {
  return listRequests(store, { status: 'open' });
}

/** 待拆解数量（给 UI 药丸与系统提示用）。 */
export function countOpen(store) {
  return readOpenRequests(store).length;
}

/** 按 id 取一条。 */
export function findRequest(store, id) {
  return readRequests(store).find((row) => row.id === String(id ?? '')) ?? null;
}

/**
 * v2.3.2（C5 · 文档方案 5）：读 open 行——热文件够新就用它。
 *
 * 热文件是 `requests.jsonl` 里 status=open 那部分的镜像，每次写主文件后立刻重写。
 * 判断「够不够新」用 mtime：热文件比主文件旧（另一个进程刚写过主文件）就回主文件读，
 * 顺手把镜像补一次。镜像损坏/缺失也只是退化成整读，不会丢需求。
 */
export function readOpenRequests(store) {
  const main = requestsFile(store);
  const hot = openRequestsFile(store);
  const sourceSig = fileSignature(main);
  let meta = null;
  try {
    meta = JSON.parse(fs.readFileSync(openMetaFile(store), 'utf8'));
  } catch {
    meta = null;
  }
  // 不再相信「热文件 mtime 更新就够新」：状态改写后若主文件已落盘而热文件写失败，
  // 旧镜像可能仍有较新的 mtime。只有 meta 里的主台账签名与当前文件完全一致才可读热文件。
  if (meta && sourceSig && meta.sourceSig === sourceSig) {
    try {
      const raw = fs.readFileSync(hot, 'utf8');
      const rows = [];
      for (const line of raw.split('\n')) {
        const text = line.trim();
        if (!text) continue;
        try {
          const parsed = JSON.parse(text);
          if (parsed && typeof parsed === 'object' && typeof parsed.id === 'string') rows.push(parsed);
        } catch {
          meta = null;
          rows.length = 0;
          break;
        }
      }
      if (
        meta &&
        rows.length === meta.openCount &&
        rows.every((row) => row.status === 'open')
      ) {
        return rows;
      }
    } catch {
      /* 镜像缺失/不可读：退回主台账 */
    }
  }
  const rows = readRequests(store).filter((row) => row.status === 'open');
  writeOpenMirror(store, readRequests(store));
  return rows;
}

/** 用给定的 open 行重写热文件（原子 tmp+rename；失败只是退化成整读）。 */
function writeOpenMirror(store, rows) {
  const open = rows.filter((row) => row?.status === 'open');
  const file = openRequestsFile(store);
  const tmp = `${file}.tmp-${process.pid}`;
  try {
    ensureDir(store);
    fs.writeFileSync(tmp, open.map((row) => JSON.stringify(row)).join('\n') + (open.length ? '\n' : ''), 'utf8');
    fs.renameSync(tmp, file);
    // 镜像落盘后再发布签名。签名写失败只会让下一次读取回主台账，不会读到旧镜像。
    const metaTmp = `${openMetaFile(store)}.tmp-${process.pid}`;
    fs.writeFileSync(
      metaTmp,
      JSON.stringify({ sourceSig: fileSignature(requestsFile(store)), openCount: open.length }),
      'utf8',
    );
    fs.renameSync(metaTmp, openMetaFile(store));
  } catch {
    /* 镜像只是加速层，失败不影响正确性 */
  }
}

/**
 * 收件箱写锁：所有会改写 requests.jsonl 的路径都先拿锁，避免「定时清理 + 手动拆解 +
 * 新需求入箱」在跨进程时互相覆盖。锁只覆盖短小的同步元数据/建卡操作，不覆盖模型推理或执行体等待。
 * 同进程嵌套调用直接重入，外层 finally 才释放。
 */
const heldRequestLocks = new Set();
let lockTokenSeq = 0;

function lockOwnerAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

export function withRequestLock(store, fn, { timeoutMs = 3000, staleMs = 60_000, pollMs = 20 } = {}) {
  ensureDir(store);
  const key = path.resolve(requestsFile(store));
  if (heldRequestLocks.has(key)) return fn();
  const file = `${key}.lock`;
  const token = `${process.pid}-${Date.now()}-${++lockTokenSeq}`;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const fd = fs.openSync(file, 'wx');
      try {
        fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, token, at: Date.now() }), 'utf8');
      } finally {
        fs.closeSync(fd);
      }
      break;
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      let stale = false;
      try {
        const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
        stale = !lockOwnerAlive(raw?.pid) || Date.now() - Number(raw?.at ?? 0) > staleMs;
      } catch {
        try {
          stale = Date.now() - fs.statSync(file).mtimeMs > staleMs;
        } catch {
          stale = false;
        }
      }
      if (stale) {
        try {
          fs.unlinkSync(file);
        } catch (unlinkError) {
          if (unlinkError?.code !== 'ENOENT') throw unlinkError;
        }
        continue;
      }
      if (Date.now() >= deadline) {
        const busy = new Error(`收件箱正被另一个操作占用（${path.basename(file)}）`);
        busy.code = 'REQUEST_LOCK_TIMEOUT';
        throw busy;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, pollMs);
    }
  }
  heldRequestLocks.add(key);
  try {
    return fn();
  } finally {
    heldRequestLocks.delete(key);
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (raw?.token === token) fs.unlinkSync(file);
    } catch {
      /* 锁已被过期回收或不存在 */
    }
  }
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
  return withRequestLock(store, () => appendRequestUnlocked(store, {
    text,
    sessionId,
    sessionTitle,
    agentId,
    source,
    at,
    dedupeWindowMs,
    activeSession,
    inProgress,
  }));
}

function appendRequestUnlocked(store, {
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
  const seq = nextSeq(store, rows);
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
  invalidate(store);
  // 复用刚读到的 rows，避免「追加后再整读一次」——这正是文档里 14.6ms 的来源。
  const total = pruneRequests(store, MAX_KEEP, [...rows, entry]);
  return { entry, duplicate: false, total };
}

/**
 * 下一个可用序号：文件内最大序号 + 1，并跳号避开已占用的 id。
 *
 * 原来用 `rows.length + 1`，在收件箱填满 MAX_KEEP 之后就永久返回同一个值了：
 * 每次「追加 → 裁回 200 条」，长度恒为 200，于是新需求全部撞成同号（实测整箱
 * 12 条 r-201）。id 是 Router 唯一能点名一条需求的句柄，撞号等于把整箱需求变成
 * 「只有第一条能操作」，butler_ignore_request/ingest 全部作用在同一条上。
 */
function nextSeq(store, rows) {
  let max = readHighWater(store);
  const taken = new Set();
  for (const row of rows) {
    taken.add(String(row.id));
    const n = Number(String(row.id ?? '').replace(/^r-/, ''));
    if (Number.isFinite(n) && n > max) max = n;
  }
  let seq = max + 1;
  while (taken.has(`r-${String(seq).padStart(3, '0')}`)) seq += 1;
  // 先推进水位再追加：即使追加在写入后崩溃，宁可跳号也不复用旧 id。
  writeHighWater(store, seq);
  return seq;
}

/** 改写一条（状态流转），tmp + rename 保证原子。 */
export function updateRequest(store, id, patch = {}) {
  return withRequestLock(store, () => updateRequestUnlocked(store, id, patch));
}

function updateRequestUnlocked(store, id, patch = {}) {
  const rows = readRequests(store);
  const index = rows.findIndex((row) => row.id === String(id ?? ''));
  if (index < 0) return null;
  const next = { ...rows[index], ...patch, id: rows[index].id, updatedAt: nowIso() };
  rows[index] = next;
  writeAll(store, rows);
  writeOpenMirror(store, rows);
  return next;
}

/**
 * 批量改写多条需求，只落盘一次，避免一轮清理写 N 次台账。任一 id 不存在则不写任何一条。
 * @param {Array<{id: string, patch: object}>} updates
 */
export function updateRequests(store, updates = []) {
  if (!Array.isArray(updates) || updates.length === 0) return [];
  return withRequestLock(store, () => {
    const rows = readRequests(store);
    const next = rows.slice();
    const changed = [];
    for (const update of updates) {
      const index = next.findIndex((row) => row.id === String(update?.id ?? ''));
      if (index < 0) {
        const missing = new Error(`需求不存在: ${String(update?.id ?? '')}`);
        missing.code = 'REQUEST_NOT_FOUND';
        throw missing;
      }
      const row = { ...next[index], ...(update.patch ?? {}), id: next[index].id, updatedAt: nowIso() };
      next[index] = row;
      changed.push(row);
    }
    writeAll(store, next);
    writeOpenMirror(store, next);
    return changed;
  });
}

/**
 * 物理删除一条请求：主台账、open 镜像、统计与读缓存一次同步清干净。
 * 仍持有收件箱写锁，因此「刚被自动拆解」或「状态已变化」的请求不会被误删。
 * @returns {{deleted: boolean, removed?: object, reason?: string, status?: string, remaining?: number}}
 */
export function deleteRequest(store, id, { expectedStatus = null } = {}) {
  return withRequestLock(store, () => {
    const rows = readRequests(store);
    const index = rows.findIndex((row) => row.id === String(id ?? ''));
    if (index < 0) return { deleted: false, reason: 'not_found' };
    const row = rows[index];
    if (expectedStatus && row.status !== expectedStatus) {
      return { deleted: false, reason: 'status_mismatch', status: row.status };
    }
    const numeric = Number(String(row.id).replace(/^r-/, ''));
    if (Number.isFinite(numeric)) writeHighWater(store, numeric);
    rows.splice(index, 1);
    writeAll(store, rows);
    writeOpenMirror(store, rows);
    return { deleted: true, removed: row, remaining: rows.length };
  });
}

/** 整体重写（仅用于状态变更/裁剪，量级 ≤ 200 行）。 */
function writeAll(store, rows) {
  ensureDir(store);
  const file = requestsFile(store);
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, rows.map((row) => JSON.stringify(row)).join('\n') + (rows.length ? '\n' : ''), 'utf8');
  fs.renameSync(tmp, file);
  invalidate(store);
  writeStats(store, rows);
}

/**
 * 保留最近 keep 条且不超过 MAX_BYTES，返回剩余条数。
 *
 * 只按条数裁管不住体积：单条正文上限 4000 字，200 条就能到 800 KB。
 * 字节超限时从最老的一条开始丢，但**永不丢 open**——待拆解需求是 Router 的待办，
 * 丢了等于把用户的话弄没了；宁可让总量略超一个字节上限。
 */
export function pruneRequests(store, keep = MAX_KEEP, rowsIn = null) {
  const rows = rowsIn ? rowsIn.slice() : readRequests(store);
  const { kept, changed } = trimRows(rows, keep);
  if (changed) writeAll(store, kept);
  writeOpenMirror(store, kept);
  writeStats(store, kept);
  return kept.length;
}

/** 纯函数：算裁剪结果，不碰磁盘（便于单测）。 */
function trimRows(rows, keep = MAX_KEEP) {
  const sorted = [...rows].sort((a, b) => String(a.at).localeCompare(String(b.at)));
  let kept = sorted;
  let changed = rows.length > keep;
  if (changed) kept = sorted.slice(sorted.length - keep);
  const sizeOf = (row) => Buffer.byteLength(JSON.stringify(row), 'utf8') + 1;
  let bytes = kept.reduce((sum, row) => sum + sizeOf(row), 0);
  if (bytes > MAX_BYTES) {
    const out = [...kept];
    for (let index = 0; index < out.length && bytes > MAX_BYTES; index += 1) {
      if (out[index].status === 'open') continue;
      bytes -= sizeOf(out[index]);
      out.splice(index, 1);
      index -= 1;
      changed = true;
    }
    kept = out;
  }
  return { kept, changed };
}

/** 收件箱概况（给 boardSnapshot / health / 系统提示）。 */
export function summary(store) {
  // 计数优先走 requests-stats.json（O(1)）；没有或已失效才整读一次并补写。
  let counts = readStats(store);
  if (!counts) counts = writeStats(store, readRequests(store));
  // open 走热文件：板子每拍都要这个数，没必要为它整读 277 KB 的冷台账。
  const open = readOpenRequests(store);
  const latest = open.sort((a, b) => String(b.at).localeCompare(String(a.at)))[0] ?? null;
  return {
    total: counts.total,
    count: open.length,
    ingested: counts.ingested,
    ignored: counts.ignored,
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
  try {
    fs.rmSync(openRequestsFile(store), { force: true });
  } catch {
    /* ignore */
  }
  try {
    fs.rmSync(statsFile(store), { force: true });
  } catch {
    /* ignore */
  }
  try {
    fs.rmSync(openMetaFile(store), { force: true });
  } catch {
    /* ignore */
  }
  try {
    fs.rmSync(requestsSeqFile(store), { force: true });
  } catch {
    /* ignore */
  }
  invalidate(store);
  return 0;
}

export default {
  MAX_KEEP,
  MAX_BYTES,
  statsFile,
  requestsSeqFile,
  DEDUPE_WINDOW_MS,
  MAX_TEXT,
  STATUSES,
  requestsFile,
  openRequestsFile,
  readOpenRequests,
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
  updateRequests,
  deleteRequest,
  withRequestLock,
  pruneRequests,
  summary,
  clearRequests,
};
