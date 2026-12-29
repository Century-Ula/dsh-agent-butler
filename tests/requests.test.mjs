import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { BoardStore } from '../lib/store.js';
import {
  DEDUPE_WINDOW_MS,
  MAX_KEEP,
  MAX_TEXT,
  STATUSES,
  appendRequest,
  clearRequests,
  countOpen,
  findRequest,
  listRequests,
  openRequests,
  pruneRequests,
  readRequests,
  requestsFile,
  sha256,
  statsFile,
  summary,
  updateRequest,
} from '../lib/requests.js';
import { shouldCapture } from '../lib/ingest.js';
import { tmpDir } from './_tmp.mjs';

function makeStore() {
  const root = tmpDir('ab-req-');
  const store = new BoardStore(root);
  store.ensureLayout();
  return { root, store };
}

test('requests：台账是 jsonl 且不碰 board.json', () => {
  const { store } = makeStore();
  appendRequest(store, { text: '给 hero 区加暗黑模式开关', sessionId: 's-1' });
  assert.ok(fs.existsSync(requestsFile(store)));
  assert.ok(!fs.existsSync(store.boardFile), '捕获需求不应创建 board.json');
  const rows = readRequests(store);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, 'open');
  assert.equal(rows[0].chars, '给 hero 区加暗黑模式开关'.length);
  assert.ok(rows[0].sha === sha256('给 hero 区加暗黑模式开关'));
});

test('requests：id 递增且状态枚举固定', () => {
  const { store } = makeStore();
  const first = appendRequest(store, { text: '第一条需求：写一个 README 文档' });
  const second = appendRequest(store, { text: '第二条需求：部署上线脚本并加监控' });
  assert.equal(first.entry.id, 'r-001');
  assert.equal(second.entry.id, 'r-002');
  assert.deepEqual(STATUSES, ['open', 'ingested', 'ignored']);
});

test('requests：10 分钟内同文去重，不去破幂等', () => {
  const { store } = makeStore();
  const text = '给登录页加暗黑模式并补一版移动端样式';
  const first = appendRequest(store, { text });
  const again = appendRequest(store, { text });
  assert.equal(first.duplicate, false);
  assert.equal(again.duplicate, true);
  // 重复时回指的是已存在的那条，调用方可以据此告诉用户「这条已经在收件箱里」
  assert.equal(again.entry.id, first.entry.id);
  assert.equal(readRequests(store).length, 1);
  assert.ok(DEDUPE_WINDOW_MS === 10 * 60 * 1000);
});

test('requests：超出窗口的相同文本会重新入账', () => {
  const { store } = makeStore();
  const text = '给登录页加暗黑模式并补一版移动端样式';
  appendRequest(store, { text });
  // 手动把时间推到窗口外：等价于十分钟后用户又提了一遍同样的需求
  const rows = readRequests(store);
  const file = requestsFile(store);
  const shifted = { ...rows[0], at: new Date(Date.now() - DEDUPE_WINDOW_MS - 1000).toISOString() };
  fs.writeFileSync(file, `${JSON.stringify(shifted)}\n`, 'utf8');
  const third = appendRequest(store, { text });
  assert.equal(third.duplicate, false);
  assert.equal(readRequests(store).length, 2);
});

test('requests：超长需求被裁剪到 4000 字符', () => {
  const { store } = makeStore();
  const long = `${'需求描述'.repeat(2000)}`;
  const { entry } = appendRequest(store, { text: long });
  assert.equal(entry.chars, MAX_TEXT);
  assert.ok(entry.text.length === MAX_TEXT);
});

test('requests：按状态筛选与计数', () => {
  const { store } = makeStore();
  appendRequest(store, { text: '需求一：写文档' });
  const second = appendRequest(store, { text: '需求二：写测试' });
  appendRequest(store, { text: '需求三：做部署' });
  assert.equal(countOpen(store), 3);
  updateRequest(store, second.entry.id, { status: 'ingested' });
  assert.equal(countOpen(store), 2);
  assert.equal(listRequests(store, { status: 'open' }).length, 2);
  assert.equal(listRequests(store, { status: 'ingested' }).length, 1);
  assert.equal(listRequests(store).length, 3);
  // 新→旧
  assert.equal(listRequests(store)[0].id, 'r-003');
});

test('requests：findRequest 与 summary 的口径一致', () => {
  const { store } = makeStore();
  const { entry } = appendRequest(store, { text: '需求：给页面加暗黑模式开关' });
  assert.equal(findRequest(store, entry.id).id, entry.id);
  assert.equal(findRequest(store, 'r-999'), null);
  updateRequest(store, entry.id, { status: 'ignored' });
  const summed = summary(store);
  assert.equal(summed.total, 1);
  assert.equal(summed.count, 0);
  assert.equal(summed.ignored, 1);
  assert.equal(summed.ingested, 0);
  // latest 只指向「仍待拆解」的最新一条：摘要用于提示 Router 还有活要干
  assert.equal(summed.latest, null);
  const second = appendRequest(store, { text: '需求二：给页面加暗黑模式开关' });
  assert.equal(summary(store).latest.id, second.entry.id);
});

test('requests：updateRequest 原子重写且未知 id 返回 null', () => {
  const { store } = makeStore();
  appendRequest(store, { text: '需求一：写文档' });
  appendRequest(store, { text: '需求二：写测试' });
  const updated = updateRequest(store, 'r-001', { status: 'ingested', taskIds: ['t-001'] });
  assert.equal(updated.status, 'ingested');
  assert.deepEqual(updated.taskIds, ['t-001']);
  assert.equal(updateRequest(store, 'r-404', { status: 'ignored' }), null);
  const rows = readRequests(store);
  assert.equal(rows.length, 2, '重写后行数不变');
  assert.ok(!fs.existsSync(`${requestsFile(store)}.tmp`), '临时文件已清理');
});

test('requests：prune 只保留最近 N 条', () => {
  const { store } = makeStore();
  for (let index = 0; index < 6; index += 1) appendRequest(store, { text: `需求 ${index}：做点有用的事` });
  pruneRequests(store, 3);
  const rows = readRequests(store);
  assert.equal(rows.length, 3);
  assert.deepEqual(rows.map((row) => row.id), ['r-004', 'r-005', 'r-006']);
});

test('requests：撕裂行被跳过而不是炸掉整个台账', () => {
  const { store } = makeStore();
  appendRequest(store, { text: '需求一：写文档' });
  fs.appendFileSync(requestsFile(store), '{"id":"r-999","text":"半截', 'utf8');
  const rows = readRequests(store);
  assert.equal(rows.length, 1);
});

test('requests：clearRequests 清空台账', () => {
  const { store } = makeStore();
  appendRequest(store, { text: '需求一：写文档' });
  clearRequests(store);
  assert.deepEqual(openRequests(store), []);
  assert.equal(countOpen(store), 0);
});

test('requests：shouldCapture 与捕获链路的自噬防护一致', () => {
  // 打回通知以 user 身份注入，必须被过滤，否则一条打回会被反复当成新需求摄取
  assert.equal(shouldCapture({ role: 'user', content: '【dsh-Agent-Butler 打回通知】任务 t-001 被前台驳回（第 1 次返工）。' }), false);
  assert.equal(shouldCapture({ role: 'user', content: '给落地页 hero 区加一个暗黑模式开关' }), true);
});

// r-201 撞号的回归：收件箱填满 MAX_KEEP 后文件长度恒为 200，
// 用 rows.length + 1 会让每条新需求拿到同一个 id。
test('requests：收件箱满了以后 id 仍然唯一', () => {
  const { store } = makeStore();
  const ids = [];
  for (let index = 0; index < MAX_KEEP + 3; index += 1) {
    ids.push(appendRequest(store, { text: `需求第 ${index} 条` }).entry.id);
  }
  assert.equal(new Set(ids).size, ids.length, '每条需求都要有自己的句柄');
  assert.equal(readRequests(store).length, MAX_KEEP);
});

// 方案 5 第 3 点：计数走 requests-stats.json，但台账才是权威——
// 计数文件过期、损坏或被外部删除时，summary() 必须自己重算。
test('requests：计数文件过期时 summary 自愈', () => {
  const { store } = makeStore();
  appendRequest(store, { text: '收件箱计数：第一条' });
  appendRequest(store, { text: '收件箱计数：第二条' });
  updateRequest(store, readRequests(store)[0].id, { status: 'ignored' });
  assert.ok(fs.existsSync(statsFile(store)), '写路径要落计数文件');
  assert.equal(summary(store).total, 2);
  assert.equal(summary(store).ignored, 1);

  // 计数文件被写成过期内容：不可信，必须按台账重算
  fs.writeFileSync(
    statsFile(store),
    JSON.stringify({ total: 999, open: 0, ingested: 0, ignored: 0, sourceSig: 'stale' }),
    'utf8',
  );
  const healed = summary(store);
  assert.equal(healed.total, 2, '计数文件不可信时按台账重算');
  assert.equal(healed.ignored, 1);

  // 台账被外部追加后，计数文件跟着失效并重算
  fs.appendFileSync(
    requestsFile(store),
    `${JSON.stringify({ id: 'r-900', at: new Date().toISOString(), status: 'open', text: '外部追加', chars: 4 })}\n`,
    'utf8',
  );
  assert.equal(summary(store).total, 3);
});
