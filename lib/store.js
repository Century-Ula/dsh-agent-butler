import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

/** A structured, user-facing failure. Every tool surface turns this into text. */
export class ButlerError extends Error {
  constructor(code, message, details = null) {
    super(message);
    this.name = 'ButlerError';
    this.code = code;
    this.details = details;
  }
}

const sleep = (ms) => {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      /* spin */
    }
  }
};

const nowIso = () => new Date().toISOString();

export const BOARD_LOCK_TIMEOUT_MS = 5000;
export const BOARD_LOCK_STALE_MS = 10000;

/**
 * v2.2.0（P1-4）：日志按大小切分。
 *
 * v2.1.0 的 journal.jsonl 只有 appendFileSync，两天就 171KB 且只会更大——一旦
 * 到几十 MB，看板每次 `/api/logs` 都要整份读进来倒扫。这里按大小轮转：写满
 * JOURNAL_MAX_BYTES 就改名成 `journal-<时间戳>.jsonl`，只留最近 JOURNAL_KEEP 份。
 * 读取时先读轮转文件（新→旧），再读当前文件，所以 `limit` 语义不变。
 */
export const JOURNAL_MAX_BYTES = 5 * 1024 * 1024;
export const JOURNAL_KEEP = 5;
export const JOURNAL_PREFIX = 'journal';

/**
 * The single source of truth on disk.
 *
 * Everything lives under `<root>/.dsh-butler/`:
 *   board.json      task cards, artifact index and resource locks
 *   board.lock      cross-process write mutex (pid + mtime based staleness)
 *   .locks/*.lock   physical mirror of each logical resource lock
 *   artifacts/...   long-form payloads referenced as art://
 *   journal.jsonl   append-only event stream (dispatch / submit / reject / ...)
 */
export class BoardStore {
  constructor(rootDir) {
    this.root = path.resolve(rootDir);
    this.base = path.join(this.root, '.dsh-butler');
    this.boardFile = path.join(this.base, 'board.json');
    this.lockFile = path.join(this.base, 'board.lock');
    this.journalFile = path.join(this.base, 'journal.jsonl');
    this.locksDir = path.join(this.base, '.locks');
    this.artifactsDir = path.join(this.base, 'artifacts');
    this.ensureLayout();
  }

  ensureLayout() {
    for (const dir of [this.base, this.locksDir, this.artifactsDir]) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }

  /**
   * 空板。`updatedAt` 默认是当前时间（写入路径需要），但**读取**缺文件时传 null：
   * v2.1.0 里 readBoard() 每次都给空板生成新时间戳，boardSnapshot 的响应体因此
   * 每次都变，/api/board 的 ETag 永远对不上（P1-4 的 304 失效根因之一）。
   */
  emptyBoard(updatedAt = nowIso()) {
    return { version: 1, updatedAt, projects: {}, locks: {} };
  }

  /** Never throws on a corrupt file: a broken board must not brick the plugin. */
  readBoard() {
    try {
      const raw = fs.readFileSync(this.boardFile, 'utf8');
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object') return this.emptyBoard(null);
      parsed.projects = parsed.projects && typeof parsed.projects === 'object' ? parsed.projects : {};
      parsed.locks = parsed.locks && typeof parsed.locks === 'object' ? parsed.locks : {};
      return parsed;
    } catch {
      // 文件还不存在 / 损坏：回一块空板，但不要伪造 updatedAt（见 emptyBoard 注释）
      return this.emptyBoard(null);
    }
  }

  writeBoard(board) {
    board.updatedAt = nowIso();
    const payload = `${JSON.stringify(board, null, 2)}\n`;
    const tmp = `${this.boardFile}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, payload, 'utf8');
    fs.renameSync(tmp, this.boardFile);
  }

  /**
   * Read-modify-write under the physical lock. `fn` mutates the board object.
   * A throw inside `fn` aborts the write (no half-applied transition on disk).
   */
  withBoard(fn) {
    const release = this.acquireBoardLock();
    try {
      const board = this.readBoard();
      const result = fn(board);
      this.writeBoard(board);
      return result;
    } finally {
      release();
    }
  }

  acquireBoardLock(timeoutMs = BOARD_LOCK_TIMEOUT_MS) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      try {
        const fd = fs.openSync(this.lockFile, 'wx');
        fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }));
        fs.closeSync(fd);
        let released = false;
        return () => {
          if (released) return;
          released = true;
          try {
            fs.unlinkSync(this.lockFile);
          } catch {
            /* already gone */
          }
        };
      } catch (error) {
        if (error.code !== 'EEXIST') {
          throw new ButlerError('BOARD_LOCK_FAILED', `无法创建任务板写入锁: ${error.message}`);
        }
        try {
          const stat = fs.statSync(this.lockFile);
          if (Date.now() - stat.mtimeMs > BOARD_LOCK_STALE_MS) {
            try {
              fs.unlinkSync(this.lockFile);
            } catch {
              /* raced with another cleaner */
            }
            continue;
          }
        } catch {
          continue;
        }
        if (Date.now() > deadline) {
          throw new ButlerError(
            'BOARD_LOCK_TIMEOUT',
            `任务板写入锁被占用超过 ${timeoutMs}ms（脏锁可删除 ${this.lockFile}）`,
          );
        }
        sleep(25);
      }
    }
  }

  journal(event) {
    const line = JSON.stringify({ at: nowIso(), ...event });
    try {
      this.rotateJournalIfNeeded();
      fs.appendFileSync(this.journalFile, `${line}\n`, 'utf8');
    } catch {
      /* journal is diagnostic only; never fail a transition on it */
    }
  }

  /** 写满就切走；任何 IO 失败都只是「这次不切」，不影响写日志本身。 */
  rotateJournalIfNeeded(now = Date.now()) {
    let size = 0;
    try {
      size = fs.statSync(this.journalFile).size;
    } catch {
      return false;
    }
    if (size < JOURNAL_MAX_BYTES) return false;
    const stamp = new Date(now).toISOString().replace(/[:.]/g, '-');
    const target = path.join(this.base, `${JOURNAL_PREFIX}-${stamp}.jsonl`);
    try {
      fs.renameSync(this.journalFile, target);
    } catch {
      return false;
    }
    try {
      const rotated = this.rotatedJournalFiles();
      for (const file of rotated.slice(0, Math.max(0, rotated.length - JOURNAL_KEEP))) {
        try {
          fs.unlinkSync(file);
        } catch {
          /* 别的进程已经删了 */
        }
      }
    } catch {
      /* 清理失败只是多留几份，不影响可读性 */
    }
    return true;
  }

  /** 轮转出来的旧日志，按文件名（时间戳）从新到旧。 */
  rotatedJournalFiles() {
    try {
      return fs
        .readdirSync(this.base)
        .filter((name) => name.startsWith(`${JOURNAL_PREFIX}-`) && name.endsWith('.jsonl'))
        .sort()
        .reverse()
        .map((name) => path.join(this.base, name));
    } catch {
      return [];
    }
  }

  readJournal({ limit = 200, taskId = null, workerId = null, projectId = null } = {}) {
    // 新→旧：轮转文件（时间戳倒序）在前，当前文件在最后。
    const files = [...this.rotatedJournalFiles(), this.journalFile];
    const out = [];
    for (const file of files) {
      if (out.length >= limit) break;
      let raw;
      try {
        raw = fs.readFileSync(file, 'utf8');
      } catch {
        continue;
      }
      const lines = raw.split('\n').filter(Boolean);
      for (let i = lines.length - 1; i >= 0 && out.length < limit; i -= 1) {
        let entry;
        try {
          entry = JSON.parse(lines[i]);
        } catch {
          continue;
        }
        if (taskId && entry.taskId !== taskId) continue;
        if (workerId && entry.workerId !== workerId) continue;
        if (projectId && entry.projectId !== projectId) continue;
        out.push(entry);
      }
    }
    return out.reverse();
  }

  /** Resolve a path and refuse anything escaping the workspace root. */
  resolveInside(filePath) {
    const abs = path.isAbsolute(filePath) ? path.normalize(filePath) : path.resolve(this.root, filePath);
    const rel = path.relative(this.root, abs);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new ButlerError('OUTSIDE_ROOT', `路径越出工作区根目录: ${filePath}`);
    }
    return abs;
  }

  sha256File(abs) {
    const hash = crypto.createHash('sha256');
    hash.update(fs.readFileSync(abs));
    return hash.digest('hex');
  }

  /** Canonical on-disk location of an artifact id. */
  artifactFilePath(projectId, artId, ext = '.txt') {
    const dir = path.join(this.artifactsDir, sanitizeSegment(projectId));
    fs.mkdirSync(dir, { recursive: true });
    return path.join(dir, sanitizeSegment(artId) + ext);
  }
}

export function sanitizeSegment(value) {
  const cleaned = String(value ?? '')
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '');
  return cleaned || 'item';
}

export { nowIso, sleep };
