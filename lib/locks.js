import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ButlerError, nowIso } from './store.js';

export const DEFAULT_LOCK_TTL_MS = 10 * 60 * 1000;

/**
 * Logical writer locks, persisted inside board.json (so every process that
 * reads the board sees the same truth) and mirrored to `.dsh-butler/.locks/`
 * for eyeballing and for crash forensics.
 *
 * All functions here are pure with respect to the board object: the caller
 * already holds the board write lock, and these never take it again.
 */
export function lockKey(resourcePath) {
  return String(resourcePath ?? '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/\/+/g, '/')
    .toLowerCase();
}

function physicalPath(store, key) {
  const digest = crypto.createHash('sha1').update(key).digest('hex');
  return path.join(store.locksDir, `${digest}.lock`);
}

function isExpired(entry, at = Date.now()) {
  return !entry || (typeof entry.expiresAt === 'number' && entry.expiresAt <= at);
}

/**
 * Drop expired entries in place; returns the removed keys.
 *
 * v2.2.0（P1-2）：board 里的条目只是**镜像的一半**。v2.1.0 只删内存条目、
 * 不删 `.locks/<sha1>.lock`，于是生产上积存了 20 个早已过期的锁文件（board 里
 * 早就没有对应条目了），看起来像「还有人占着文件」。这里同时：
 *   1. 删过期条目对应的镜像文件；
 *   2. 顺手清理 `.locks/` 里不再被 board 引用的孤儿镜像。
 * 保持向后兼容：只传 `(board, at)` 时仍然是纯函数（不碰文件系统）；
 * 传了 store 才会动磁盘，且任何 IO 失败都只影响镜像、不影响锁语义。
 */
export function pruneLocks(board, storeOrAt = null, maybeAt = null) {
  const store = storeOrAt && typeof storeOrAt === 'object' && storeOrAt.locksDir ? storeOrAt : null;
  const at = store ? (typeof maybeAt === 'number' ? maybeAt : Date.now()) : typeof storeOrAt === 'number' ? storeOrAt : Date.now();
  const removed = [];
  const removedKeys = [];
  for (const [key, entry] of Object.entries(board.locks ?? {})) {
    if (isExpired(entry, at)) {
      delete board.locks[key];
      removed.push(entry?.resource ?? key);
      removedKeys.push(key);
    }
  }
  if (!store) return removed;

  for (const key of removedKeys) {
    try {
      fs.unlinkSync(physicalPath(store, key));
    } catch {
      /* 镜像可能早就没了 */
    }
  }
  // 孤儿镜像：board 里没有对应条目（可能上一版 prune 只删了条目就留下它们）
  try {
    const keep = new Set(Object.keys(board.locks ?? {}).map((key) => path.basename(physicalPath(store, key))));
    for (const name of fs.readdirSync(store.locksDir)) {
      if (!name.endsWith('.lock')) continue;
      if (keep.has(name)) continue;
      try {
        const file = path.join(store.locksDir, name);
        // 只清过期/无人认领的：board 里没有条目的镜像就没有语义，直接清掉
        fs.unlinkSync(file);
      } catch {
        /* 别的进程正好在删它 */
      }
    }
  } catch {
    /* locksDir 不存在：没东西可清 */
  }
  return removed;
}

export function listLocks(board) {
  return Object.values(board.locks ?? {}).map((entry) => ({ ...entry }));
}

/**
 * Acquire `resourcePath` for `agentId`. A re-entrant acquire by the same agent
 * refreshes the TTL instead of failing, so a long-running worker can heartbeat.
 */
export function acquireLock(board, store, { resourcePath, agentId, taskId = null, ttlMs = DEFAULT_LOCK_TTL_MS }) {
  if (!resourcePath) throw new ButlerError('INVALID_RESOURCE', 'resource_path 不能为空');
  if (!agentId) throw new ButlerError('INVALID_AGENT', 'agent_id 不能为空');

  pruneLocks(board, store);
  const key = lockKey(resourcePath);
  const existing = board.locks[key];
  const at = Date.now();

  if (existing && existing.agentId !== agentId) {
    throw new ButlerError(
      'RESOURCE_LOCKED',
      `资源已被 ${existing.agentId} 锁定: ${existing.resource}（剩余 ${Math.max(0, Math.round((existing.expiresAt - at) / 1000))}s）`,
      { resource: existing.resource, holder: existing.agentId, expiresAt: existing.expiresAt },
    );
  }

  const entry = {
    resource: String(resourcePath).replace(/\\/g, '/'),
    agentId,
    taskId: taskId ?? existing?.taskId ?? null,
    acquiredAt: existing?.acquiredAt ?? nowIso(),
    refreshedAt: nowIso(),
    expiresAt: at + Math.max(1000, ttlMs),
  };
  board.locks[key] = entry;

  try {
    fs.writeFileSync(
      physicalPath(store, key),
      `${JSON.stringify({ key, ...entry }, null, 2)}\n`,
      'utf8',
    );
  } catch {
    /* the board entry is authoritative; a missing mirror is not fatal */
  }

  return { ...entry, reentrant: Boolean(existing) };
}

/** Release one resource. Refuses to release a lock held by somebody else. */
export function releaseLock(board, store, { resourcePath, agentId }) {
  const key = lockKey(resourcePath);
  const existing = board.locks[key];
  if (!existing) return { released: false, reason: 'NOT_LOCKED', resource: resourcePath };
  if (existing.agentId !== agentId) {
    throw new ButlerError(
      'LOCK_OWNED_BY_OTHER',
      `无法释放 ${existing.resource}：持有者是 ${existing.agentId}，不是 ${agentId}`,
    );
  }
  delete board.locks[key];
  try {
    fs.unlinkSync(physicalPath(store, key));
  } catch {
    /* already gone */
  }
  return { released: true, resource: existing.resource };
}

/** Release every lock an agent holds (used when a worker dies or a task closes). */
export function releaseAgentLocks(board, store, agentId) {
  const released = [];
  for (const [key, entry] of Object.entries(board.locks ?? {})) {
    if (entry.agentId !== agentId) continue;
    delete board.locks[key];
    released.push(entry.resource);
    try {
      fs.unlinkSync(physicalPath(store, key));
    } catch {
      /* already gone */
    }
  }
  return released;
}

/** Release the locks a specific task took (dispatch target_files bookkeeping). */
export function releaseTaskLocks(board, store, taskId) {
  const released = [];
  for (const [key, entry] of Object.entries(board.locks ?? {})) {
    if (entry.taskId !== taskId) continue;
    delete board.locks[key];
    released.push(entry.resource);
    try {
      fs.unlinkSync(physicalPath(store, key));
    } catch {
      /* already gone */
    }
  }
  return released;
}

/**
 * Dispatch-time safety net: refuse to hand a task to a worker when one of its
 * target files is already locked by a different agent.
 */
export function assertTargetsFree(board, resources, agentId, store = null) {
  pruneLocks(board, store);
  const conflicts = [];
  for (const resource of resources) {
    const entry = board.locks[lockKey(resource)];
    if (entry && entry.agentId !== agentId) {
      conflicts.push({ resource: entry.resource, holder: entry.agentId });
    }
  }
  if (conflicts.length > 0) {
    throw new ButlerError(
      'RESOURCE_LOCKED',
      `派发失败，目标文件被其他 Worker 占用: ${conflicts.map((c) => `${c.resource}(${c.holder})`).join(', ')}`,
      { conflicts },
    );
  }
}
