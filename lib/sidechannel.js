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
export function stats(store) {
  const dir = sidechannelDir(store);
  let events = 0;
  let chars = 0;
  let tasks = 0;
  if (fs.existsSync(dir)) {
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith('.jsonl')) continue;
      tasks += 1;
      const lines = fs
        .readFileSync(path.join(dir, name), 'utf8')
        .split('\n')
        .filter((line) => line.trim());
      events += lines.length;
      for (const line of lines) {
        try {
          chars += Number(JSON.parse(line).chars) || 0;
        } catch {
          /* ignore torn lines */
        }
      }
    }
  }
  return {
    events,
    chars,
    tasks,
    estTokens: Math.round(chars / 4),
    note: '按 4 字符/token 粗估，Router 未读入',
  };
}

export default { appendEvent, readEvents, countEvents, stats, levels, sidechannelFile, sidechannelDir };
