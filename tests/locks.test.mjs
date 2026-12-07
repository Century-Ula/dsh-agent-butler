import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { BoardStore } from '../lib/store.js';
import { tmpDir } from './_tmp.mjs';
import {
  DEFAULT_LOCK_TTL_MS,
  lockKey,
  acquireLock,
  releaseLock,
  releaseAgentLocks,
  releaseTaskLocks,
  assertTargetsFree,
  listLocks,
  pruneLocks,
} from '../lib/locks.js';

function makeStore() {
  const root = tmpDir('ab-lock-');
  const store = new BoardStore(root);
  store.ensureLayout();
  return { root, store, board: store.emptyBoard() };
}

const mirrorCount = (store) =>
  fs.readdirSync(store.locksDir).filter((name) => name.endsWith('.lock')).length;

test('资源锁：lockKey 归一化路径', () => {
  assert.equal(lockKey('./public/index.html'), 'public/index.html');
  assert.equal(lockKey('public//index.html'), 'public/index.html');
  assert.equal(lockKey('Public/Index.html'), 'public/index.html');
  assert.equal(lockKey('src\\components\\hero.jsx'), 'src/components/hero.jsx');
  assert.equal(lockKey('  hero.jsx  '), 'hero.jsx');
  assert.equal(lockKey(''), '');
});

test('资源锁：获取、物理镜像与列表', () => {
  const { store, board, root } = makeStore();
  const entry = acquireLock(board, store, { resourcePath: 'hero.jsx', agentId: 'w1', taskId: 't-001' });

  assert.equal(entry.resource, 'hero.jsx');
  assert.equal(entry.agentId, 'w1');
  assert.equal(entry.taskId, 't-001');
  assert.equal(entry.reentrant, false);
  assert.ok(entry.expiresAt > Date.now());
  assert.equal(listLocks(board).length, 1);
  assert.equal(mirrorCount(store), 1, '资源锁应在 .locks/ 留下物理镜像');

  const [file] = fs.readdirSync(store.locksDir).filter((name) => name.endsWith('.lock'));
  const content = JSON.parse(fs.readFileSync(path.join(store.locksDir, file), 'utf8'));
  assert.equal(content.agentId, 'w1');
  assert.equal(content.resource, 'hero.jsx');
  assert.ok(fs.existsSync(root));
});

test('资源锁：同一 agent 可重入刷新 TTL，不同 agent 冲突', () => {
  const { store, board } = makeStore();
  const first = acquireLock(board, store, { resourcePath: 'hero.jsx', agentId: 'w1', ttlMs: 1000 });
  const again = acquireLock(board, store, { resourcePath: 'hero.jsx', agentId: 'w1', ttlMs: 60_000 });
  assert.equal(listLocks(board).length, 1, '重入不应产生第二条锁');
  assert.equal(again.reentrant, true);
  assert.ok(again.expiresAt > first.expiresAt);
  assert.equal(mirrorCount(store), 1);

  assert.throws(
    () => acquireLock(board, store, { resourcePath: 'hero.jsx', agentId: 'w2' }),
    (error) => {
      assert.equal(error.code, 'RESOURCE_LOCKED');
      assert.equal(error.details.holder, 'w1');
      assert.match(error.message, /w1/);
      return true;
    },
  );
});

test('资源锁：过期锁在下一次获取时被回收', () => {
  const { store, board } = makeStore();
  acquireLock(board, store, { resourcePath: 'hero.jsx', agentId: 'w1' });
  // 模拟 worker 崩溃留下的过期锁
  board.locks[lockKey('hero.jsx')].expiresAt = Date.now() - 1;

  const entry = acquireLock(board, store, { resourcePath: 'hero.jsx', agentId: 'w2' });
  assert.equal(entry.agentId, 'w2');
  assert.equal(entry.reentrant, false);
  assert.equal(listLocks(board).length, 1);
});

test('资源锁：参数校验', () => {
  const { store, board } = makeStore();
  assert.throws(() => acquireLock(board, store, { resourcePath: '', agentId: 'w1' }), /resource_path/);
  assert.throws(() => acquireLock(board, store, { resourcePath: 'a', agentId: '' }), /agent_id/);
});

test('资源锁：释放语义（本人可释放，他人不可）', () => {
  const { store, board } = makeStore();
  acquireLock(board, store, { resourcePath: 'hero.jsx', agentId: 'w1' });

  assert.throws(
    () => releaseLock(board, store, { resourcePath: 'hero.jsx', agentId: 'w2' }),
    (error) => error.code === 'LOCK_OWNED_BY_OTHER',
  );

  const released = releaseLock(board, store, { resourcePath: 'hero.jsx', agentId: 'w1' });
  assert.equal(released.released, true);
  assert.equal(released.resource, 'hero.jsx');
  assert.equal(listLocks(board).length, 0);
  assert.equal(mirrorCount(store), 0, '释放后物理镜像应删除');

  const again = releaseLock(board, store, { resourcePath: 'hero.jsx', agentId: 'w1' });
  assert.equal(again.released, false);
  assert.equal(again.reason, 'NOT_LOCKED');
});

test('资源锁：按 agent / 按 task 批量释放', () => {
  const { store, board } = makeStore();
  acquireLock(board, store, { resourcePath: 'a.jsx', agentId: 'w1', taskId: 't-001' });
  acquireLock(board, store, { resourcePath: 'b.jsx', agentId: 'w1', taskId: 't-001' });
  acquireLock(board, store, { resourcePath: 'c.jsx', agentId: 'w2', taskId: 't-002' });

  const releasedByTask = releaseTaskLocks(board, store, 't-001');
  assert.deepEqual(releasedByTask.sort(), ['a.jsx', 'b.jsx']);
  assert.equal(listLocks(board).length, 1);
  assert.equal(listLocks(board)[0].agentId, 'w2');
  assert.equal(mirrorCount(store), 1);

  const releasedByAgent = releaseAgentLocks(board, store, 'w2');
  assert.deepEqual(releasedByAgent, ['c.jsx']);
  assert.equal(listLocks(board).length, 0);
  assert.equal(mirrorCount(store), 0);
});

test('资源锁：assertTargetsFree 一次性报告全部冲突', () => {
  const { store, board } = makeStore();
  acquireLock(board, store, { resourcePath: 'a.jsx', agentId: 'w1' });
  acquireLock(board, store, { resourcePath: 'b.jsx', agentId: 'w2' });

  assert.doesNotThrow(() => assertTargetsFree(board, ['c.jsx', 'd.jsx'], 'w3'));
  assert.doesNotThrow(() => assertTargetsFree(board, ['a.jsx'], 'w1'), '自己持有的文件不算冲突');

  assert.throws(
    () => assertTargetsFree(board, ['a.jsx', 'b.jsx'], 'w3'),
    (error) => {
      assert.equal(error.code, 'RESOURCE_LOCKED');
      assert.equal(error.details.conflicts.length, 2);
      return true;
    },
  );
});

test('资源锁：pruneLocks 清理过期条目并返回资源名', () => {
  const { store, board } = makeStore();
  assert.equal(DEFAULT_LOCK_TTL_MS, 10 * 60 * 1000);
  acquireLock(board, store, { resourcePath: 'a.jsx', agentId: 'w1' });
  acquireLock(board, store, { resourcePath: 'b.jsx', agentId: 'w1' });
  board.locks[lockKey('b.jsx')].expiresAt = Date.now() - 1;

  const removed = pruneLocks(board);
  assert.deepEqual(removed, ['b.jsx']);
  assert.equal(listLocks(board).length, 1);
  assert.equal(listLocks(board)[0].resource, 'a.jsx');
});
