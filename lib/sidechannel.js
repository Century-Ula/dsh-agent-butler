import fs from 'node:fs';
import path from 'node:path';
import { nowIso, sanitizeSegment } from './store.js';

/**
 * The worker side-channel: a per-task append-only log for Worker runtime noise
 * (compile retries, tool chatter, self-check notes). It deliberately never
 * touches `board.json`, never takes the board lock and never flows back through
 * the Router. The Router only ever sees the *count* and the character total, so
 * the bytes stay on disk instead of in the conversation context.
 *
 * This is the measurable half of the "subscription bypass" idea: we do not
 * promise a percentage saving, we report how many characters were written here
 * and therefore never read into the Router.
 */

const LEVELS = ['info', 'warn', 'error'];

export const isLevel = (value) => LEVELS.includes(value);
export const levels = () => [...LEVELS];

export function sidechannelDir(store) {
  return path.join(store.base, 'sidechannel');
}

export function sidechannelFile(store, taskId) {
  return path.join(sidechannelDir(store), `${sanitizeSegment(taskId)}.jsonl`);
}

function ensureDir(store) {
  fs.mkdirSync(sidechannelDir(store), { recursive: true });
}

/** Append one worker event. Returns a cheap receipt only. */
export function appendEvent(store, { taskId, level = 'info', message = '', workerId = null } = {}) {
  if (!taskId) throw new Error('appendEvent 需要 taskId');
  const safeLevel = isLevel(level) ? level : 'info';
  const text = String(message ?? '');
  ensureDir(store);
  const entry = { at: nowIso(), taskId, workerId, level: safeLevel, chars: text.length, message: text };
  fs.appendFileSync(sidechannelFile(store, taskId), `${JSON.stringify(entry)}\n`, 'utf8');
  const stat = fs.statSync(sidechannelFile(store, taskId));
  const ref = `side://${sanitizeSegment(taskId)}/${countEvents(store, taskId)}`;
  return { ref, level: safeLevel, chars: text.length, bytes: stat.size };
}

/** Read back the tail of one task's side-channel (worker-side pull). */
export function readEvents(store, taskId, { limit = 20 } = {}) {
  const file = sidechannelFile(store, taskId);
  if (!fs.existsSync(file)) return [];
  const lines = fs.readFileSync(file, 'utf8').split('\n').filter((line) => line.trim());
  const events = [];
  for (const line of lines) {
    try {
      events.push(JSON.parse(line));
    } catch {
      /* a torn line is not worth failing a pull over */
    }
  }
  const safeLimit = Math.max(1, Math.min(Number(limit) || 20, 5000));
  return events.slice(-safeLimit);
}

/** Count one task's events without materialising the messages. */
export function countEvents(store, taskId) {
  const file = sidechannelFile(store, taskId);
  if (!fs.existsSync(file)) return 0;
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.trim()).length;
}

/**
 * Board-wide side-channel statistics: how many events, how many characters —
 * i.e. how much Router context was never spent.
 */
// v2.3.2（C5 · 文档方案 8）：按「文件 size + mtime」缓存每个旁路文件的计数。
// 原来每次快照都把 sidechannel/ 下每个文件整读 + 逐行 JSON.parse；现在只有一个
// 文件、0.43ms 看不出来，但它是按任务数增长的（156 张卡就是 156 次整读/拍）。
// 旁路日志只追加不改写，所以 size 不变就不必重算。
const fileStats = new Map();
let dirSignature = '';
let dirSnapshot = null;

function countFile(file, name) {
  let stat = null;
  try {
    stat = fs.statSync(file);
  } catch {
    return { lines: 0, chars: 0 };
  }
  const memoKey = `${name}:${stat.size}:${Math.round(stat.mtimeMs)}`;
  const memo = fileStats.get(name);
  if (memo && memo.key === memoKey) return memo;
  let lines = 0;
  let chars = 0;
  try {
    const rows = fs
      .readFileSync(file, 'utf8')
      .split('\n')
      .filter((line) => line.trim());
    lines = rows.length;
    for (const line of rows) {
      try {
        chars += Number(JSON.parse(line).chars) || 0;
      } catch {
        /* ignore torn lines */
      }
    }
  } catch {
    return { lines: 0, chars: 0 };
  }
  const value = { key: memoKey, lines, chars };
  fileStats.set(name, value);
  return value;
}

export function stats(store) {
  const dir = sidechannelDir(store);
  let events = 0;
  let chars = 0;
  let tasks = 0;
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((name) => name.endsWith('.jsonl')).sort();
  } catch {
    names = [];
  }
  // 目录级快照：签名没变直接把上一次结果还回去（连 stat 都不用多做一遍）。
  const signature = names
    .map((name) => {
      try {
        const stat = fs.statSync(path.join(dir, name));
        return `${name}:${stat.size}:${Math.round(stat.mtimeMs)}`;
      } catch {
        return `${name}:-`;
      }
    })
    .join('|');
  if (signature && signature === dirSignature && dirSnapshot) return { ...dirSnapshot };
  for (const name of names) {
    tasks += 1;
    const counted = countFile(path.join(dir, name), name);
    events += counted.lines;
    chars += counted.chars;
  }
  // 目录里已经没有这个任务的文件时，顺手把它的缓存丢掉，避免长时间运行后内存只涨不落。
  for (const name of [...fileStats.keys()]) {
    if (!names.includes(name)) fileStats.delete(name);
  }
  dirSignature = signature;
  dirSnapshot = {
    events,
    chars,
    tasks,
    estTokens: Math.round(chars / 4),
    note: '按 4 字符/token 粗估，Router 未读入',
  };
  return { ...dirSnapshot };
}

export default { appendEvent, readEvents, countEvents, stats, levels, sidechannelFile, sidechannelDir };
