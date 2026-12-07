import { ButlerError } from './store.js';

/** The only statuses that may ever appear on a card. */
export const STATUS = Object.freeze({
  QUEUE: 'queue',
  WORK: 'work',
  REVIEW: 'review',
  DONE: 'done',
  CANCELLED: 'cancelled',
});

/** Kanban lanes, in display order. Labels are the product's four swim lanes. */
export const LANES = Object.freeze([
  { key: STATUS.QUEUE, label: '待处理', hint: '等待派发' },
  { key: STATUS.WORK, label: '执行中', hint: 'Worker 持锁作业' },
  { key: STATUS.REVIEW, label: '待自查', hint: '已提交，等待硬闸门' },
  { key: STATUS.DONE, label: '已完成', hint: '闸门通过' },
]);

/**
 * queue -> work -> review -> done, plus reject back to queue and cancel from
 * any non-terminal state. Anything else is a bug, not a workflow choice.
 *
 * 唯一的例外是 done -> cancelled：那是「完成即收桌」。做完的卡如果一直躺在
 * 「已完成」泳道，跑着的卡会被挤出视野，所以 approve 之后默认再关一步。
 * 这一步只关不收：取消的卡不能回到 queue/work，不会变成重新开工的后门。
 */
const TRANSITIONS = Object.freeze({
  [STATUS.QUEUE]: [STATUS.WORK, STATUS.CANCELLED],
  [STATUS.WORK]: [STATUS.REVIEW, STATUS.QUEUE, STATUS.CANCELLED],
  [STATUS.REVIEW]: [STATUS.DONE, STATUS.QUEUE, STATUS.CANCELLED],
  [STATUS.DONE]: [STATUS.CANCELLED],
  [STATUS.CANCELLED]: [],
});

/** done -> cancelled 只用于归档，不算「还有活干」。 */
export const ARCHIVE_TRANSITIONS = Object.freeze({ done: 'cancelled' });

export const TERMINAL = Object.freeze([STATUS.DONE, STATUS.CANCELLED]);

export function isStatus(value) {
  return Object.values(STATUS).includes(value);
}

export function isTerminal(value) {
  return TERMINAL.includes(value);
}

export function allowedTransitions(from) {
  return [...(TRANSITIONS[from] ?? [])];
}

export function canTransition(from, to) {
  return allowedTransitions(from).includes(to);
}

export function assertTransition(from, to, taskId = '') {
  if (!isStatus(from)) {
    throw new ButlerError('UNKNOWN_STATUS', `未知任务状态: ${from}`);
  }
  if (!isStatus(to)) {
    throw new ButlerError('UNKNOWN_STATUS', `未知目标状态: ${to}`);
  }
  if (!canTransition(from, to)) {
    throw new ButlerError(
      'ILLEGAL_TRANSITION',
      `非法状态流转 ${from} -> ${to}${taskId ? `（任务 ${taskId}）` : ''}；允许: ${allowedTransitions(from).join(', ') || '无（终态）'}`,
      { from, to, allowed: allowedTransitions(from), taskId },
    );
  }
}

/** Human-readable lane label for a status, used by every renderer. */
export function laneLabel(status) {
  return LANES.find((lane) => lane.key === status)?.label ?? status;
}

/** Broadest statuses a project's tasks currently sit in (for stats bars). */
export function countByStatus(tasks) {
  const out = { queue: 0, work: 0, review: 0, done: 0, cancelled: 0 };
  for (const task of tasks) {
    if (out[task.status] !== undefined) out[task.status] += 1;
  }
  return out;
}
