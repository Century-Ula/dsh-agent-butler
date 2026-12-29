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
 * 读取时先读当前文件，不够 `limit` 再回填轮转文件（新→旧），所以 `limit` 语义不变。
 */
// v2.3.2（C3，文档方案 7）：5 MB 时最坏一次 /api/logs 要 16 ms，1 MB 时约 3 ms；
// 轮转更频繁（每 1 MB 一次 rename）但保留了 JOURNAL_KEEP=5 份，可回溯窗口不变。
export const JOURNAL_MAX_BYTES = 1024 * 1024;
export const JOURNAL_KEEP = 5;
export const JOURNAL_PREFIX = 'journal';
/** 归档 jsonl 的单文件上限，超过就轮转成 `.1`（只保留一代）。 */
export const ARCHIVE_MAX_BYTES = 20 * 1024 * 1024;
/** 板子上超过这么多张卡就改用紧凑 JSON 落盘（省写入与 parse 体积，牺牲缩进可读性）。 */
export const BIG_BOARD_TASKS = 200;

function countBoardTasks(board) {
  let total = 0;
  for (const project of Object.values(board.projects ?? {})) {
    total += Object.keys(project.tasks ?? {}).length;
  }
  return total;
}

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
  #cache = null;

  constructor(rootDir) {
    this.root = path.resolve(rootDir);
    this.base = path.join(this.root, '.dsh-butler');
    this.boardFile = path.join(this.base, 'board.json');
    this.lockFile = path.join(this.base, 'board.lock');
    this.journalFile = path.join(this.base, 'journal.jsonl');
    this.locksDir = path.join(this.base, '.locks');
    this.artifactsDir = path.join(this.base, 'artifacts');
    // v2.3.2（C4）：进程内写次数。指纹用它兜住「同一毫秒、同一尺寸」的两次写入
    // ——单看 mtime+size 会漏掉第二次，304 就会把一个没更新的板子当成最新的。
    this.writeCount = 0;
    // v2.3.2（B2 观测口）：锁等待/持有耗时。文档方案 2 的前提是「锁内整写 24.6ms」，
    // 归档落地后这个数才是判断还要不要 async 化的依据——没有测量就不改锁语义。
    this.lockStats = { waits: 0, lastWaitMs: 0, maxWaitMs: 0, lastHoldMs: 0, maxHoldMs: 0 };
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

  /**
   * v2.3.2（C3）：mtime+size 校验的进程内板缓存（文档方案 3）。
   *
   * 一轮轮询会读板 9 次、roster 7 次、requests 8 次——同一份 464KB 被 parse 9 遍。
   * 命中缓存时返回 `structuredClone`：调用方会就地改（pruneLocks、withBoard 里的 fn），
   * 直接返回缓存对象会把缓冲区改脏，下一次读就是脏数据。
   *
   * 写路径必须 `bypassCache: true` 或走 writeBoard()（写完立刻失效）：
   * 跨进程写入用 mtime+size 判断，同一毫秒同尺寸的写入看不出来。
   */
  readBoard({ bypassCache = false } = {}) {
    if (!bypassCache) {
      let stat = null;
      try {
        stat = fs.statSync(this.boardFile);
      } catch {
        stat = null;
      }
      const key = stat ? `${stat.mtimeMs}:${stat.size}` : '';
      if (this.#cache && stat && this.#cache.key === key) return structuredClone(this.#cache.board);
    }
    const board = this.#readBoardRaw();
    try {
      const stat = fs.statSync(this.boardFile);
      this.#cache = { key: `${stat.mtimeMs}:${stat.size}`, board };
    } catch {
      this.#cache = null;
    }
    return structuredClone(board);
  }

  /** Never throws on a corrupt file: a broken board must not brick the plugin. */
  #readBoardRaw() {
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

  /** 序列化抽出来：归档前的备份与正常写盘共用同一份字节语义。 */
  serializeBoard(board) {
    board.updatedAt = nowIso();
    // v2.9.1：大板子不再缩进 2 缩进序列化。
    // 线上 562 张卡时 `JSON.stringify(board, null, 2)` 产出 3MB，而紧凑序列化只要 1.8MB：
    // 每次 withBoard 都要多写 1.2MB 盘、之后每次读板都要多 parse 同样比例。
    // 小板子（≤200 张卡）保留缩进——那是给人 cat 着看的调试面。
    const tasks = countBoardTasks(board);
    return tasks > BIG_BOARD_TASKS
      ? `${JSON.stringify(board)}\n`
      : `${JSON.stringify(board, null, 2)}\n`;
  }

  /** 把当前板子拷一份到 `board.json.bak-<ts>`，只保留最近 keep 份。 */
  backupBoardFile(tag = 'auto', keep = 5) {
    const stamp = nowIso().replace(/[:.]/g, '-');
    const target = path.join(this.base, `board.json.bak-${tag}-${stamp}`);
    try {
      fs.copyFileSync(this.boardFile, target);
    } catch {
      return null;
    }
    try {
      const backups = fs
        .readdirSync(this.base)
        .filter((name) => name.startsWith('board.json.bak-'))
        .sort();
      for (const name of backups.slice(0, Math.max(0, backups.length - keep))) {
        try {
          fs.unlinkSync(path.join(this.base, name));
        } catch {
          /* 别的进程已经删了 */
        }
      }
    } catch {
      /* 清理失败只是多留几份 */
    }
    return target;
  }

  writeBoard(board) {
    const payload = this.serializeBoard(board);
    const tmp = `${this.boardFile}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, payload, 'utf8');
    fs.renameSync(tmp, this.boardFile);
    // 写完立刻失效缓存：下一次读必须重新落到磁盘上（同毫秒同尺寸的写入不会被 mtime 看出来）。
    this.#cache = null;
    this.writeCount += 1;
  }

  /**
   * Read-modify-write under the physical lock. `fn` mutates the board object.
   * A throw inside `fn` aborts the write (no half-applied transition on disk).
   */
  withBoard(fn) {
    const enteredAt = Date.now();
    const release = this.acquireBoardLock();
    try {
      const board = this.readBoard();
      const result = fn(board);
      this.writeBoard(board);
      return result;
    } finally {
      release();
      // 锁内时长（读 + 改 + 整写）：文档方案 2 要用它判断 async 化还值不值。
      const holdMs = Date.now() - enteredAt;
      this.lockStats.lastHoldMs = holdMs;
      if (holdMs > this.lockStats.maxHoldMs) this.lockStats.maxHoldMs = holdMs;
    }
  }

  acquireBoardLock(timeoutMs = BOARD_LOCK_TIMEOUT_MS) {
    const deadline = Date.now() + timeoutMs;
    const startedAt = Date.now();
    let waited = false;
    for (;;) {
      try {
        const fd = fs.openSync(this.lockFile, 'wx');
        fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }));
        fs.closeSync(fd);
        const waitMs = Date.now() - startedAt;
        if (waited) {
          this.lockStats.waits += 1;
          this.lockStats.lastWaitMs = waitMs;
          if (waitMs > this.lockStats.maxWaitMs) this.lockStats.maxWaitMs = waitMs;
        }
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
        waited = true;
        sleep(25);
      }
    }
  }

  /**
   * v2.8.0：清掉写板时崩在半路的残留临时文件。
   *
   * writeBoard() 是「写 tmp → rename」，进程在两者之间被杀掉就会留下
   * `board.json.<pid>.<ts>.tmp`。线上目录里躺着 10 个这种文件、合计约 30MB，
   * 而 board.json 本身只有 3MB——它们既不是备份也不是归档，只是垃圾。
   * 只删超过 maxAgeMs（默认 30 分钟）的，绝不碰正在写入的那一个。
   */
  sweepStaleTmpFiles({ maxAgeMs = 30 * 60 * 1000, now = Date.now() } = {}) {
    let removed = 0;
    let bytes = 0;
    try {
      for (const name of fs.readdirSync(this.base)) {
        if (!name.startsWith('board.json.') || !name.endsWith('.tmp')) continue;
        const file = path.join(this.base, name);
        try {
          const stat = fs.statSync(file);
          if (now - stat.mtimeMs < maxAgeMs) continue;
          fs.unlinkSync(file);
          removed += 1;
          bytes += stat.size;
        } catch {
          /* 别的进程刚删掉或正在写：跳过 */
        }
      }
    } catch {
      /* 目录读不到就没有可清的 */
    }
    return { removed, bytes };
  }

  /**
   * v2.9.1：归档文件的轮转。`board-archive.jsonl` / `oversight-archive.jsonl` 只增不减，
   * 线上半年就攒成几十 MB 的单文件，出问题时 cat 都打不开。
   *
   * 超过 maxBytes 就整体改名为 `<name>.1`（只保留一代，够事后翻查最近一段），
   * 新文件从空开始长。轮转失败不影响主流程（归档本身是尽力而为）。
   */
  rotateArchiveIfNeeded(file, { maxBytes = ARCHIVE_MAX_BYTES } = {}) {
    try {
      const stat = fs.statSync(file);
      if (!stat.isFile() || stat.size < maxBytes) return null;
      const rotated = `${file}.1`;
      try {
        fs.unlinkSync(rotated);
      } catch {
        /* 上一代不存在 */
      }
      fs.renameSync(file, rotated);
      return { rotated, bytes: stat.size };
    } catch {
      return null;
    }
  }

  journal(event) {
    const line = JSON.stringify({ at: nowIso(), ...event });    try {
      this.rotateJournalIfNeeded();
      fs.appendFileSync(this.journalFile, `${line}\n`, 'utf8');
    } catch {
      /* journal is diagnostic only; never fail a transition on it */
    }
  }

  /**
   * 给必须可追溯的审计记录使用：格式与 journal() 相同，但写盘失败直接抛出。
   * 普通诊断日志仍走 journal() 的吞错语义。
   */
  journalStrict(event) {
    const line = JSON.stringify({ at: nowIso(), ...event });
    this.rotateJournalIfNeeded();
    fs.appendFileSync(this.journalFile, `${line}\n`, 'utf8');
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
    // 新→旧：当前 journal.jsonl 永远最新，必须先读；只有当前文件不够 limit 时才回填轮转文件（新→旧）。
    // 反过来的话，轮转文件一旦被写满就会占满 limit，当前文件里的新事件永远轮不到（面板停在轮转那一刻）。
    const files = [this.journalFile, ...this.rotatedJournalFiles()];
    const out = [];
    const filtered = Boolean(taskId || workerId || projectId);
    for (const file of files) {
      if (out.length >= limit) break;
      const scan = (raw) => {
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
      };
      // v2.3.2（C3，文档方案 7）：只读尾部。journal 到 5MB 时倒扫 34,771 行只为拿 120 条，
      // 实测 16.4ms。尾部按「每行 1KB」估窗口（实测平均 150B/行，4KB 窗口会多读 4 倍），
      // 不够再整读——过滤场景可能整窗被滤掉，那条路径下面的 `filtered` 分支兜着。
      const windowBytes = Math.max(64 * 1024, limit * 1024);
      let tail = null;
      try {
        const stat = fs.statSync(file);
        if (stat.size > windowBytes) {
          const start = stat.size - windowBytes;
          const fd = fs.openSync(file, 'r');
          try {
            const buffer = Buffer.alloc(windowBytes);
            fs.readSync(fd, buffer, 0, windowBytes, start);
            tail = buffer.toString('utf8');
          } finally {
            fs.closeSync(fd);
          }
          // 窗口起点可能切在半个字符/半行上：丢掉第一行（已知的撕裂行）。
          const firstBreak = tail.indexOf('\n');
          tail = firstBreak >= 0 ? tail.slice(firstBreak + 1) : '';
        }
      } catch {
        tail = null;
      }
      if (tail !== null) {
        const before = out.length;
        scan(tail);
        // 过滤场景：尾部 120 行可能全被滤掉，这时退回整读，保证语义与旧版一致。
        if (out.length >= limit || !filtered) continue;
        // 退回整读前先丢掉尾部那一批，否则同一批会被推两遍。
        out.length = before;
      }
      let raw;
      try {
        raw = fs.readFileSync(file, 'utf8');
      } catch {
        continue;
      }
      scan(raw);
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
