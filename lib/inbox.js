import fs from 'node:fs';
import path from 'node:path';
import { nowIso, sanitizeSegment } from './store.js';

/**
 * The Router inbox: one line per reviewer rejection (打回). A reject does not
 * only move the card back to the queue — it also leaves a note here, so the
 * Router can be woken (best effort) and, failing that, will still see a pending
 * count on its next turn through the dynamic system-prompt line.
 *
 * Append-only JSONL, no board lock: an inbox write must never fail because the
 * board is busy.
 */

export function inboxFile(store) {
  return path.join(store.base, 'inbox.jsonl');
}

function readAll(store) {
  const file = inboxFile(store);
  if (!fs.existsSync(file)) return [];
  const entries = [];
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      entries.push(JSON.parse(line));
    } catch {
      /* skip torn lines */
    }
  }
  return entries;
}

function writeAll(store, entries) {
  fs.mkdirSync(store.base, { recursive: true });
  const tmp = `${inboxFile(store)}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, entries.map((entry) => JSON.stringify(entry)).join('\n') + (entries.length ? '\n' : ''), 'utf8');
  fs.renameSync(tmp, inboxFile(store));
}

/** Record one rejection for the Router. */
export function appendFeedback(store, { taskId, workerId = null, feedback = '', attempt = 0 } = {}) {
  if (!taskId) throw new Error('appendFeedback 需要 taskId');
  const entry = { at: nowIso(), taskId, workerId, attempt, feedback: String(feedback ?? '') };
  fs.mkdirSync(store.base, { recursive: true });
  fs.appendFileSync(inboxFile(store), `${JSON.stringify(entry)}\n`, 'utf8');
  return entry;
}

export function listFeedback(store, { taskId } = {}) {
  const entries = readAll(store);
  return taskId ? entries.filter((entry) => entry.taskId === taskId) : entries;
}

export function countFeedback(store) {
  return readAll(store).length;
}

export function latestFeedback(store) {
  const entries = readAll(store);
  return entries.length ? entries[entries.length - 1] : null;
}

/** Drop every pending note for one task (Router finished acting on it). */
export function clearFeedback(store, taskId) {
  const entries = readAll(store);
  const kept = entries.filter((entry) => entry.taskId !== taskId);
  const removed = entries.length - kept.length;
  if (removed) writeAll(store, kept);
  return { removed, remaining: kept.length };
}

export function clearAll(store) {
  const entries = readAll(store);
  if (entries.length) writeAll(store, []);
  return { removed: entries.length, remaining: 0 };
}

/** Compact summary for health()/boardSnapshot(). */
export function summary(store) {
  const entries = readAll(store);
  const latest = entries.length ? entries[entries.length - 1] : null;
  return {
    count: entries.length,
    latest: latest ? { taskId: latest.taskId, feedback: latest.feedback, at: latest.at } : null,
    taskIds: [...new Set(entries.map((entry) => sanitizeSegment(entry.taskId)))],
  };
}

export default { appendFeedback, listFeedback, countFeedback, latestFeedback, clearFeedback, clearAll, summary, inboxFile };
