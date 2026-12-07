import test from 'node:test';
import assert from 'node:assert/strict';

import {
  STATUS,
  LANES,
  TERMINAL,
  isStatus,
  isTerminal,
  allowedTransitions,
  canTransition,
  assertTransition,
  laneLabel,
  countByStatus,
} from '../lib/state-machine.js';

test('状态机：五态与四泳道对齐', () => {
  assert.deepEqual(Object.values(STATUS).sort(), ['cancelled', 'done', 'queue', 'review', 'work']);
  assert.equal(LANES.length, 4);
  assert.deepEqual(LANES.map((lane) => lane.key), ['queue', 'work', 'review', 'done']);
  assert.deepEqual(LANES.map((lane) => lane.label), ['待处理', '执行中', '待自查', '已完成']);
});

test('状态机：合法迁移覆盖完整闭环', () => {
  assert.equal(canTransition(STATUS.QUEUE, STATUS.WORK), true);
  assert.equal(canTransition(STATUS.WORK, STATUS.REVIEW), true);
  assert.equal(canTransition(STATUS.REVIEW, STATUS.DONE), true);
  // 驳回：review -> queue（携带反馈重做）
  assert.equal(canTransition(STATUS.REVIEW, STATUS.QUEUE), true);
  assert.equal(canTransition(STATUS.WORK, STATUS.QUEUE), true);
  // 取消
  for (const from of [STATUS.QUEUE, STATUS.WORK, STATUS.REVIEW]) {
    assert.equal(canTransition(from, STATUS.CANCELLED), true, `${from} 应可取消`);
  }
});

test('状态机：越级与终态迁移被拒绝', () => {
  assert.equal(canTransition(STATUS.QUEUE, STATUS.REVIEW), false);
  assert.equal(canTransition(STATUS.QUEUE, STATUS.DONE), false);
  assert.equal(canTransition(STATUS.WORK, STATUS.DONE), false);
  assert.equal(canTransition(STATUS.DONE, STATUS.QUEUE), false);
  assert.equal(canTransition(STATUS.CANCELLED, STATUS.WORK), false);

  assert.throws(() => assertTransition(STATUS.QUEUE, STATUS.DONE, 't-001'), (error) => {
    assert.equal(error.code, 'ILLEGAL_TRANSITION');
    assert.match(error.message, /t-001/);
    return true;
  });
  assert.throws(() => assertTransition(STATUS.QUEUE, STATUS.DONE), /queue/);
});

test('状态机：assertTransition 对合法迁移静默通过', () => {
  assert.doesNotThrow(() => assertTransition(STATUS.QUEUE, STATUS.WORK, 't-001'));
  assert.doesNotThrow(() => assertTransition(STATUS.REVIEW, STATUS.QUEUE, 't-001'));
  assert.doesNotThrow(() => assertTransition(STATUS.REVIEW, STATUS.DONE, 't-001'));
});

test('状态机：终态与查询辅助', () => {
  assert.deepEqual([...TERMINAL].sort(), ['cancelled', 'done']);
  assert.equal(isTerminal(STATUS.DONE), true);
  assert.equal(isTerminal(STATUS.CANCELLED), true);
  assert.equal(isTerminal(STATUS.REVIEW), false);
  assert.equal(isStatus('queue'), true);
  assert.equal(isStatus('nope'), false);
  // v1.6.0：「完成即收桌」允许 done → cancelled（只关不收，不能回到 queue/work）
  assert.deepEqual(allowedTransitions(STATUS.DONE), ['cancelled']);
  assert.deepEqual(allowedTransitions('nope'), []);
  assert.equal(laneLabel(STATUS.REVIEW), '待自查');
  assert.equal(laneLabel('nope'), 'nope');
});

test('状态机：未知状态抛 UNKNOWN_STATUS', () => {
  assert.throws(() => assertTransition('nope', STATUS.WORK), (error) => {
    assert.equal(error.code, 'UNKNOWN_STATUS');
    return true;
  });
});

test('状态机：countByStatus 汇总', () => {
  const counts = countByStatus([
    { status: STATUS.QUEUE },
    { status: STATUS.QUEUE },
    { status: STATUS.WORK },
    { status: STATUS.REVIEW },
    { status: STATUS.DONE },
    { status: STATUS.CANCELLED },
  ]);
  assert.equal(counts.queue, 2);
  assert.equal(counts.work, 1);
  assert.equal(counts.review, 1);
  assert.equal(counts.done, 1);
  assert.equal(counts.cancelled, 1);
});
