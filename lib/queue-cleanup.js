/**
 * 任务板待处理卡的自动清理。
 *
 * 只处理 status === 'queue' 且已有明确派发失败证据的卡。删除继续走 ButlerCore.cancelTask，
 * 本模块只负责限批挑选、锁内复核条件、逐条审计和失败后下一轮重试。
 */
import { nowIso } from './store.js';

export const QUEUE_CLEANUP_INTERVAL_MS = 15 * 60_000;
export const QUEUE_CLEANUP_FIRST_SCAN_MS = 15_000;
export const QUEUE_CLEANUP_BATCH_LIMIT = 200;
export const QUEUE_CLEANUP_REASON = 'auto_cleanup_dispatch_failed';
export const QUEUE_CLEANUP_HIT_CONDITION = 'dispatch_failed_returned_to_queue';
export const QUEUE_CLEANUP_HARD_FAILURE_CODES = Object.freeze([
  'ASSIGN_FAILED',
  'SPAWN_FAILED',
  'NO_AGENTS_SERVICE',
  'SPAWN_THREW',
]);

const HARD_FAILURES = new Set(QUEUE_CLEANUP_HARD_FAILURE_CODES);
let roundSequence = 0;

function nonEmpty(value) {
  return typeof value === 'string' && value.trim() !== '';
}

function makeRoundId(ms) {
  roundSequence = (roundSequence + 1) % 1_000_000;
  return `queue-cleanup-${ms}-${process.pid.toString(36)}-${roundSequence.toString(36)}`;
}

function normalizeBatchLimit(value) {
  const parsed = Number(value);
  if (Number.isFinite(parsed) && parsed >= 1) return Math.floor(parsed);
  return QUEUE_CLEANUP_BATCH_LIMIT;
}

/**
 * 返回命中证据的快照；不命中返回 null。不增加年龄、尝试次数或其它门槛。
 * @param {object} task
 * @param {string} [checkedAt]
 */
export function queueCleanupHitCondition(task, checkedAt = nowIso()) {
  if (!task || task.status !== 'queue') return null;
  // v2.3.0：带 retryNotBefore 的卡已进入自动到期重派；申请失败只是途中状态，
  // 不能再把「回队列等重试」当成永久失败清掉（spawn_blocked 卡已清空 retryNotBefore，
  // 仍会被下面规则清理）。否则重派扫描一跑，旧清理器就把整批待重试卡取消。
  if (task.spawnBlocked !== true && Number.isFinite(Date.parse(task.retryNotBefore ?? ''))) return null;
  const rules = [];
  if (task.spawnBlocked === true) rules.push('spawnBlocked');
  if (HARD_FAILURES.has(task.workerSpawnError)) rules.push(`workerSpawnError:${task.workerSpawnError}`);
  if (HARD_FAILURES.has(task.workerAssignError)) rules.push(`workerAssignError:${task.workerAssignError}`);
  if (nonEmpty(task.autoDispatchError)) rules.push(`autoDispatchError:${task.autoDispatchError.trim()}`);
  if (rules.length === 0) return null;
  return {
    code: QUEUE_CLEANUP_HIT_CONDITION,
    rules,
    spawnBlocked: task.spawnBlocked === true,
    workerSpawnError: task.workerSpawnError ?? null,
    workerAssignError: task.workerAssignError ?? null,
    autoDispatchError: task.autoDispatchError ?? null,
    checkedAt,
  };
}

/** 唯一删除判定：待处理 + 已有明确失败证据。 */
export function isDeletableQueueTask(task) {
  return task?.status === 'queue' && queueCleanupHitCondition(task) !== null;
}

function allTasks(store) {
  const board = store.readBoard();
  return Object.values(board.projects ?? {}).flatMap((project) => (
    Object.values(project.tasks ?? {}).map((task) => ({
      task,
      projectId: task.projectId ?? project.id ?? null,
    }))
  ));
}

function findCurrentTask(store, taskId) {
  return allTasks(store).find(({ task }) => task.id === taskId)?.task ?? null;
}

function stableOrder(a, b) {
  return String(a.task.createdAt ?? '').localeCompare(String(b.task.createdAt ?? ''))
    || String(a.task.id ?? '').localeCompare(String(b.task.id ?? ''));
}

function makeRecord({
  roundId,
  taskId,
  projectId = null,
  detectedAt,
  decision,
  hitCondition = null,
  statusBefore = null,
  statusAfter = null,
  result,
}) {
  return {
    type: 'queue_cleanup_record',
    roundId,
    taskId,
    projectId,
    detectedAt,
    decision,
    hitCondition,
    statusBefore,
    statusAfter,
    result,
  };
}

function errorCode(error, fallback = 'QUEUE_CLEANUP_ITEM_FAILED') {
  return String(error?.code ?? fallback);
}

function errorReason(error) {
  return String(error?.message ?? error);
}

/** 生产执行器：只调用现有取消入口，并在锁内复核状态与失败证据。 */
export function defaultExecuteTaskCleanup(core, task, hitCondition = null) {
  return core.cancelTask({
    taskId: task.id,
    reason: QUEUE_CLEANUP_REASON,
    by: 'auto-cleanup',
    expectedStatus: 'queue',
    when: isDeletableQueueTask,
  });
}

/**
 * 执行一轮限批清理。每张卡单独处理，单条错误只记失败，不中断本轮。
 * @param {object} deps
 * @param {object} deps.store BoardStore
 * @param {object} deps.core ButlerCore
 * @param {() => number} [deps.now]
 * @param {(event: object) => void} deps.logEvent
 * @param {number} [deps.batchLimit]
 * @param {(task: object, context: object) => object} [deps.executeTaskCleanup]
 */
export function sweepQueueTasks({
  store,
  core,
  now = () => Date.now(),
  logEvent = () => {},
  batchLimit = QUEUE_CLEANUP_BATCH_LIMIT,
  executeTaskCleanup,
} = {}) {
  if (!store || !core) throw new Error('sweepQueueTasks 需要 store 与 core');
  const startedMs = now();
  const startedAt = new Date(startedMs).toISOString();
  const roundId = makeRoundId(startedMs);
  const limit = normalizeBatchLimit(batchLimit);
  const queue = allTasks(store).filter(({ task }) => task.status === 'queue');
  const eligible = [];
  const other = [];
  for (const item of queue) {
    if (isDeletableQueueTask(item.task)) eligible.push(item);
    else other.push(item);
  }
  eligible.sort(stableOrder);
  other.sort(stableOrder);
  // 命中候选优先拿到本轮名额，正常排队的卡不会挡住真正可清理的失败卡。
  const planned = [...eligible, ...other].slice(0, limit);
  const deferred = [...eligible, ...other].slice(limit);
  const summary = {
    roundId,
    batchLimit: limit,
    startedAt,
    finishedAt: null,
    candidateTotal: queue.length,
    eligibleTotal: eligible.length,
    scanned: 0,
    hits: 0,
    cancelled: 0,
    cancelledTaskIds: [],
    missed: 0,
    failed: 0,
    failedTaskIds: [],
    deferred: deferred.length,
    deferredTaskIds: deferred.map(({ task }) => task.id),
  };

  for (const { task, projectId } of deferred) {
    logEvent(makeRecord({
      roundId,
      taskId: task.id,
      projectId,
      detectedAt: startedAt,
      decision: 'deferred',
      result: {
        attempted: false,
        status: 'deferred',
        code: 'BATCH_LIMIT',
        reason: `超过单轮处理上限 ${limit}，未判定，顺延到下一轮`,
      },
    }));
  }

  const execute = typeof executeTaskCleanup === 'function'
    ? executeTaskCleanup
    : (task, context) => defaultExecuteTaskCleanup(core, task, context?.hitCondition);

  for (const { task: snapshot, projectId } of planned) {
    summary.scanned += 1;
    const detectedAt = new Date(now()).toISOString();
    const observed = queueCleanupHitCondition(snapshot, detectedAt);
    if (!observed) {
      summary.missed += 1;
      logEvent(makeRecord({
        roundId,
        taskId: snapshot.id,
        projectId,
        detectedAt,
        decision: 'miss',
        statusBefore: 'queue',
        statusAfter: 'queue',
        result: {
          attempted: false,
          status: 'not_hit',
          code: 'NOT_ELIGIBLE',
          reason: '待处理卡没有已确认的自动派发失败证据，不执行删除',
        },
      }));
      continue;
    }

    try {
      const outcome = execute(snapshot, {
        roundId,
        projectId,
        hitCondition: observed,
        reason: QUEUE_CLEANUP_REASON,
      });
      const updated = outcome?.task ?? findCurrentTask(store, snapshot.id);
      if (updated?.status !== 'cancelled') {
        const error = new Error('取消调用已返回，但任务状态未确认变为 cancelled');
        error.code = 'QUEUE_CLEANUP_NOT_COMMITTED';
        throw error;
      }
      summary.hits += 1;
      summary.cancelled += 1;
      summary.cancelledTaskIds.push(snapshot.id);
      logEvent(makeRecord({
        roundId,
        taskId: snapshot.id,
        projectId,
        detectedAt,
        decision: 'hit',
        hitCondition: observed,
        statusBefore: 'queue',
        statusAfter: 'cancelled',
        result: {
          attempted: true,
          status: 'success',
          code: 'TASK_CANCELLED',
          reason: `沿用 cancelTask 写入 cancelled 并释放锁（by=auto-cleanup, reason=${QUEUE_CLEANUP_REASON}）`,
        },
      }));
    } catch (cause) {
      const current = findCurrentTask(store, snapshot.id);
      const code = errorCode(cause);
      // 快照后被别处取消/派走，或锁内复核不满足条件：这是未命中，不是删除失败。
      if ((code === 'CANCEL_GUARD_MISS' || code === 'ALREADY_CLOSED') && current?.status !== 'queue') {
        summary.missed += 1;
        logEvent(makeRecord({
          roundId,
          taskId: snapshot.id,
          projectId,
          detectedAt,
          decision: 'miss',
          statusBefore: 'queue',
          statusAfter: current?.status ?? null,
          result: {
            attempted: false,
            status: 'not_hit',
            code: 'STALE_CANDIDATE',
            reason: `锁内复核时任务状态为 ${current?.status ?? '不存在'}，不再命中`,
          },
        }));
        continue;
      }

      // 若错误发生在取消已提交之后，只缺审计，不应把已取消卡算作待重试失败。
      if (current?.status === 'cancelled') {
        summary.hits += 1;
        summary.cancelled += 1;
        summary.cancelledTaskIds.push(snapshot.id);
        logEvent(makeRecord({
          roundId,
          taskId: snapshot.id,
          projectId,
          detectedAt,
          decision: 'hit',
          hitCondition: observed,
          statusBefore: 'queue',
          statusAfter: 'cancelled',
          result: {
            attempted: true,
            status: 'success',
            code: 'TASK_CANCELLED',
            reason: '取消已提交并经回读确认',
            warning: `${code}: ${errorReason(cause)}`,
          },
        }));
        continue;
      }

      summary.hits += 1;
      summary.failed += 1;
      summary.failedTaskIds.push(snapshot.id);
      logEvent(makeRecord({
        roundId,
        taskId: snapshot.id,
        projectId,
        detectedAt,
        decision: 'hit',
        hitCondition: observed,
        statusBefore: 'queue',
        statusAfter: current?.status ?? null,
        result: {
          attempted: true,
          status: 'failure',
          code,
          reason: errorReason(cause),
        },
      }));
    }
  }

  summary.finishedAt = new Date(now()).toISOString();
  logEvent({ type: 'queue_cleanup_round_completed', ...summary });
  return summary;
}

export default {
  QUEUE_CLEANUP_INTERVAL_MS,
  QUEUE_CLEANUP_FIRST_SCAN_MS,
  QUEUE_CLEANUP_BATCH_LIMIT,
  QUEUE_CLEANUP_REASON,
  QUEUE_CLEANUP_HIT_CONDITION,
  QUEUE_CLEANUP_HARD_FAILURE_CODES,
  queueCleanupHitCondition,
  isDeletableQueueTask,
  defaultExecuteTaskCleanup,
  sweepQueueTasks,
};
