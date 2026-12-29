import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { BoardStore } from '../lib/store.js';

/**
 * t-1736 回归：实时日志在 journal 轮转后不再更新。
 *
 * 根因：readJournal 把轮转文件排在当前 journal.jsonl 之前读。轮转文件（1MB）
 * 一旦本身就有 ≥ limit 条记录，limit 会被它填满，当前文件里的新事件永远读不到
 * —— 面板停在轮转那一刻（图1）。修复：当前文件永远先读，轮转文件只用于回填。
 */

function makeStore() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'butler-journal-order-'));
  const store = new BoardStore(root);
  return { store, root };
}

function oldRows(count) {
  const lines = [];
  for (let i = 0; i < count; i += 1) {
    lines.push(JSON.stringify({
      at: `2026-12-19T18:00:00.${String(i % 1000).padStart(3, '0')}Z`,
      type: 'queue_cleanup_record',
      taskId: `t-old-${i}`,
      projectId: 'main',
      decision: 'miss',
      result: { status: 'not_hit', code: 'NOT_ELIGIBLE' },
    }));
  }
  return `${lines.join('\n')}\n`;
}

test('t-1736：轮转文件写满后，新写入 journal.jsonl 的事件仍是最新 120 条', () => {
  const { store, root } = makeStore();
  try {
    fs.writeFileSync(path.join(store.base, 'journal-2026-12-19T18-39-37-518Z.jsonl'), oldRows(130), 'utf8');
    store.journal({ type: 'plugin_log', message: 'live-1' });
    store.journal({ type: 'plugin_log', message: 'live-2' });
    store.journal({ type: 'plugin_log', message: 'live-3' });

    const entries = store.readJournal({ limit: 120 });
    assert.equal(entries.length, 120);
    assert.deepEqual(entries.slice(-3).map((e) => e.message), ['live-1', 'live-2', 'live-3']);
    assert.equal(entries.at(-1).type, 'plugin_log', '最新一条必须来自当前 journal.jsonl，而不是停在轮转时刻');
    // 时间升序：旧→新
    for (let i = 1; i < entries.length; i += 1) assert.ok(String(entries[i - 1].at) <= String(entries[i].at));
    // 当前文件只有 3 条，其余 117 条由轮转文件按新→旧回填
    assert.equal(entries.filter((e) => e.type === 'plugin_log').length, 3);
    assert.equal(entries.filter((e) => e.type === 'queue_cleanup_record').length, 117);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('t-1736：当前文件自身够 limit 时，不再夹带轮转文件的旧条目', () => {
  const { store, root } = makeStore();
  try {
    fs.writeFileSync(path.join(store.base, 'journal-2026-12-19T18-39-37-518Z.jsonl'), oldRows(130), 'utf8');
    for (let i = 0; i < 125; i += 1) store.journal({ type: 'plugin_log', message: `fresh-${i}` });

    const entries = store.readJournal({ limit: 120 });
    assert.equal(entries.length, 120);
    assert.equal(entries[0].message, 'fresh-5');
    assert.equal(entries.at(-1).message, 'fresh-124');
    assert.equal(entries.some((e) => e.type === 'queue_cleanup_record'), false, '旧轮转条目不能残留');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('t-1736：按 taskId 过滤时，仍能读到当前文件里的新事件（轮转文件满载也不影响）', () => {
  const { store, root } = makeStore();
  try {
    fs.writeFileSync(path.join(store.base, 'journal-2026-12-19T18-39-37-518Z.jsonl'), oldRows(130), 'utf8');
    store.journal({ type: 'lease_heartbeat', taskId: 't-new-1', workerId: 'tech-engineer' });
    store.journal({ type: 'lease_heartbeat', taskId: 't-new-1', workerId: 'tech-engineer' });

    const entries = store.readJournal({ limit: 5, taskId: 't-new-1' });
    assert.equal(entries.length, 2);
    assert.ok(entries.every((e) => e.taskId === 't-new-1'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
