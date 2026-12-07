import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { tmpDir } from './_tmp.mjs';

import {
  BoardStore,
  ButlerError,
  BOARD_LOCK_TIMEOUT_MS,
  BOARD_LOCK_STALE_MS,
  sanitizeSegment,
} from '../lib/store.js';

const tmp = () => tmpDir('ab-store-');

test('存储：构造时自动建立 .dsh-butler 目录布局', () => {
  const root = tmp();
  const store = new BoardStore(root);

  assert.equal(store.root, path.resolve(root));
  assert.equal(store.base, path.join(store.root, '.dsh-butler'));
  assert.ok(fs.existsSync(store.base));
  assert.ok(fs.existsSync(store.locksDir));
  assert.ok(fs.existsSync(store.artifactsDir));
  assert.ok(fs.statSync(store.base).isDirectory());
  assert.ok(BOARD_LOCK_TIMEOUT_MS >= 1000);
  assert.ok(BOARD_LOCK_STALE_MS >= BOARD_LOCK_TIMEOUT_MS);
});

test('存储：空看板与往返读写', () => {
  const store = new BoardStore(tmp());
  const board = store.emptyBoard();
  assert.equal(board.version, 1);
  assert.deepEqual(board.projects, {});
  assert.deepEqual(board.locks, {});
  assert.ok(board.updatedAt);

  board.projects.demo = { id: 'demo', tasks: {} };
  store.writeBoard(board);

  assert.ok(fs.existsSync(store.boardFile));
  const reread = store.readBoard();
  assert.equal(reread.projects.demo.id, 'demo');
  assert.ok(reread.updatedAt);
});

test('存储：损坏的 board.json 不会炸，降级为空看板', () => {
  const store = new BoardStore(tmp());
  fs.writeFileSync(store.boardFile, '{ 这不是 JSON', 'utf8');
  const board = store.readBoard();
  assert.deepEqual(board.projects, {});
  assert.deepEqual(board.locks, {});
});

test('存储：缺失的怪字段被补齐', () => {
  const store = new BoardStore(tmp());
  fs.writeFileSync(store.boardFile, JSON.stringify({ projects: null, locks: 'x' }), 'utf8');
  const board = store.readBoard();
  assert.deepEqual(board.projects, {});
  assert.deepEqual(board.locks, {});
});

test('存储：withBoard 原子读改写，函数抛错则不落盘', () => {
  const store = new BoardStore(tmp());
  store.withBoard((board) => {
    board.projects.a = { id: 'a', tasks: { 't-001': { id: 't-001' } } };
  });
  assert.equal(store.readBoard().projects.a.tasks['t-001'].id, 't-001');

  assert.throws(
    () => store.withBoard((board) => {
      board.projects.b = { id: 'b', tasks: {} };
      throw new ButlerError('BOOM', '模拟中途失败');
    }),
    /模拟中途失败/,
  );
  assert.equal(store.readBoard().projects.b, undefined, '抛错必须中止写入');
});

test('存储：withBoard 结束后释放 board.lock', () => {
  const store = new BoardStore(tmp());
  store.withBoard(() => {});
  assert.equal(fs.existsSync(store.lockFile), false);
});

test('存储：并发 withBoard 串行化，不丢更新', async () => {
  const store = new BoardStore(tmp());
  const bump = (n) => store.withBoard((board) => {
    const current = board.counter ?? 0;
    board.counter = current + 1;
    return n;
  });
  // 同一进程内并发（各自的锁获取是同步的，这里只验证不互相踩踏）
  const results = [1, 2, 3, 4, 5].map((n) => bump(n));
  assert.deepEqual(results, [1, 2, 3, 4, 5]);
  assert.equal(store.readBoard().counter, 5);
  assert.equal(fs.existsSync(store.lockFile), false);
});

test('存储：脏锁超时后自动回收', () => {
  const store = new BoardStore(tmp());
  fs.writeFileSync(store.lockFile, JSON.stringify({ pid: -1, at: 0 }), 'utf8');
  const past = new Date(Date.now() - BOARD_LOCK_STALE_MS - 5000);
  fs.utimesSync(store.lockFile, past, past);

  const release = store.acquireBoardLock(2000);
  assert.equal(typeof release, 'function');
  release();
  assert.equal(fs.existsSync(store.lockFile), false);
});

test('存储：锁被长期占用时抛 BOARD_LOCK_TIMEOUT', () => {
  const store = new BoardStore(tmp());
  fs.writeFileSync(store.lockFile, JSON.stringify({ pid: 999999, at: Date.now() }), 'utf8');
  assert.throws(
    () => store.acquireBoardLock(120),
    (error) => {
      assert.equal(error.code, 'BOARD_LOCK_TIMEOUT');
      assert.match(error.message, /board\.lock/);
      return true;
    },
  );
  fs.unlinkSync(store.lockFile);
});

test('存储：journal 追加与倒序读取', () => {
  const store = new BoardStore(tmp());
  store.journal({ type: 'task_added', taskId: 't-001', projectId: 'p1' });
  store.journal({ type: 'task_dispatched', taskId: 't-001', projectId: 'p1', workerId: 'w1' });
  store.journal({ type: 'task_added', taskId: 't-002', projectId: 'p2' });

  const all = store.readJournal({ limit: 10 });
  assert.equal(all.length, 3);
  assert.equal(all[all.length - 1].taskId, 't-002');
  assert.ok(all.every((entry) => entry.at));

  assert.equal(store.readJournal({ taskId: 't-001' }).length, 2);
  assert.equal(store.readJournal({ workerId: 'w1' }).length, 1);
  assert.equal(store.readJournal({ projectId: 'p2' }).length, 1);
  assert.equal(store.readJournal({ limit: 1 }).length, 1);
});

test('存储：journal 文件不存在时返回空数组', () => {
  const store = new BoardStore(tmp());
  assert.deepEqual(store.readJournal(), []);
});

test('存储：resolveInside 拒绝越界路径', () => {
  const root = tmp();
  const store = new BoardStore(root);

  assert.equal(store.resolveInside('src/a.js'), path.join(store.root, 'src/a.js'));
  assert.equal(store.resolveInside(path.join(root, 'abs.txt')), path.join(root, 'abs.txt'));

  assert.throws(() => store.resolveInside('../outside.txt'), (error) => {
    assert.equal(error.code, 'OUTSIDE_ROOT');
    return true;
  });
  assert.throws(() => store.resolveInside('a/../../b.txt'), (error) => error.code === 'OUTSIDE_ROOT');
});

test('存储：sha256File 与工件路径', () => {
  const store = new BoardStore(tmp());
  const file = path.join(store.root, 'x.txt');
  fs.writeFileSync(file, 'hello', 'utf8');
  assert.equal(store.sha256File(file), '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824');

  const artifact = store.artifactFilePath('p1', 'art-0001', '.md');
  assert.ok(artifact.startsWith(store.artifactsDir));
  assert.ok(artifact.endsWith('art-0001.md'));
  assert.ok(fs.existsSync(path.dirname(artifact)));
});

test('存储：sanitizeSegment 归一化目录名', () => {
  assert.equal(sanitizeSegment('main'), 'main');
  assert.equal(sanitizeSegment('a b/c'), 'a-b-c');
  assert.equal(sanitizeSegment('../etc'), 'etc');
  assert.equal(sanitizeSegment(''), 'item');
  assert.equal(sanitizeSegment(null), 'item');
});
