/**
 * 需求收件箱积压巡查（Unreleased）。
 *
 * 每轮从主台账取 status === 'open' 的需求，按稳定顺序最多处理 batchLimit 条：
 *   1. 已有属于它的任务卡（上次建卡后没来得及改需求状态）→ 只补齐状态，绝不重复建卡/派发；
 *   2. 所属会话有未终态任务 → 拆解并派发，清除待清理标记；
 *   3. 所属会话没有工作 → 首次只标记待清理；宽限期（固定 5 分钟）内每轮复核，
 *      出现工作就转去派发；到期仍无工作才由 deleteRequest 从收件箱物理删除。
 * 超限条目不在本轮读锁、不判定、不改字段，只记 deferred，下一轮仍在 open 中顺延。
 *
 * 所有判定与写入都在收件箱锁内重新读取台账；每条记录都写 journal，包含检测时间、
 * 命中条件与执行结果。删除动作只经过收件箱现有的加锁写入入口 deleteRequest。
 */
import { deleteRequest, findRequest, readOpenRequests, readRequests, updateRequest, withRequestLock } from './requests.js';
import { readSettings } from './settings.js';
import { TERMINAL } from './state-machine.js';

/** 自动扫描间隔：15 分钟（可配置范围 5–30 分钟）。 */
export const BACKLOG_SCAN_INTERVAL_MS = 15 * 60_000;
/** 启动后首扫延迟，避开宿主启动高峰。 */
export const BACKLOG_FIRST_SCAN_MS = 15_000;
/** 单轮处理上限：200 条（可配置范围 100–1000）。 */
export const BACKLOG_BATCH_LIMIT = 200;
/** 无工作信件从首次命中到清除的固定宽限：5 分钟，不开放配置。 */
export const CLEANUP_GRACE_MS = 5 * 60_000;
export const CLEANUP_REASON = 'auto_cleanup_no_session_work';
export const CLEANUP_HIT_CONDITION = 'no_session_work_grace_expired';

let roundSequence = 0;

function allTasks(store) {
  const board = store.readBoard();
  return Object.values(board.projects ?? {}).flatMap((project) => Object.values(project.tasks ?? {}));
}

/** 会话里是否存在「别的、尚未终态」的任务卡。只认会话 ID，不认收件箱快照标记。 */
export function sessionHasWork(tasks, request) {
  const sid = request?.sessionId ? String(request.sessionId) : '';
  if (!sid) return false;
  return tasks.some((task) => (
    task
    && task.sourceRequestId !== request.id
    && String(task.sessionId ?? '') === sid
    && !TERMINAL.includes(task.status)
  ));
}

function iso(ms) {
  return new Date(ms).toISOString();
}

function normalizeBatchLimit(value) {
  const parsed = Number(value);
  if (Number.isFinite(parsed) && parsed >= 1) return Math.floor(parsed);
  return BACKLOG_BATCH_LIMIT;
}

function makeRoundId(ms) {
  roundSequence = (roundSequence + 1) % 1_000_000;
  return `cleanup-${ms}-${process.pid.toString(36)}-${roundSequence.toString(36)}`;
}

function makeRecord({
  roundId,
  requestId,
  detectedAt,
  decision,
  hitCondition = null,
  statusBefore = null,
  statusAfter = null,
  result,
}) {
  return {
    type: 'request_cleanup_record',
    roundId,
    requestId,
    detectedAt,
    decision,
    hitCondition,
    statusBefore,
    statusAfter,
    result,
  };
}

function normalizeError(cause) {
  if (cause && typeof cause === 'object') return cause;
  return new Error(String(cause));
}

function withStage(stage, fn) {
  try {
    return fn();
  } catch (error) {
    if (error && typeof error === 'object' && !error.backlogStage) error.backlogStage = stage;
    throw error;
  }
}

/** 生产清理执行器：只复用收件箱现有写入入口，不另开清理通道。 */
export function defaultExecuteCleanup(store, requestId) {
  return deleteRequest(store, requestId, { expectedStatus: 'open' });
}

/**
 * 执行一轮巡查。
 * @param {object} deps
 * @param {object} deps.store BoardStore
 * @param {object} deps.core ButlerCore（用于 ingestRequest）
 * @param {() => number} [deps.now] 可注入时钟（测试）
 * @param {(event: object) => void} deps.logEvent 写 journal
 * @param {number} [deps.batchLimit] 单轮最多处理的 open 条目数
 * @param {(store: object, requestId: string, patch: object) => object} [deps.executeCleanup] 仅供测试/复现注入失败
 */
export function sweepBacklogQueue({
  store,
  core,
  now = () => Date.now(),
  logEvent = () => {},
  lockTimeoutMs = 3000,
  batchLimit = BACKLOG_BATCH_LIMIT,
  executeCleanup = defaultExecuteCleanup,
} = {}) {
  const startedMs = now();
  const startedAt = iso(startedMs);
  const roundId = makeRoundId(startedMs);
  const limit = normalizeBatchLimit(batchLimit);
  const settings = readSettings(store);
  const enabled = settings.autoIngest !== false;
  const autoDeleteEnabled = settings.autoDeletePendingRequests !== false;
  // 从主台账取，不走最多只含 open 的热点镜像；只有 open 能进入候选。
  const open = readRequests(store).filter((row) => row.status === 'open');
  const batch = open.slice(0, limit);
  const deferred = open.slice(limit);
  const summary = {
    roundId,
    batchLimit: limit,
    startedAt,
    finishedAt: null,
    enabled,
    autoDeleteEnabled,
    candidateTotal: open.length,
    scanned: 0,
    deferred: deferred.length,
    deferredRequestIds: deferred.map((row) => row.id),
    withWork: 0,
    dispatched: 0,
    dispatchFailed: 0,
    reconciled: 0,
    pendingMarked: 0,
    waiting: 0,
    hits: 0,
    cleaned: 0,
    cleanedRequestIds: [],
    failed: 0,
    failedRequestIds: [],
    skipped: 0,
    cleanupDisabled: 0,
  };

  if (!enabled) {
    summary.finishedAt = iso(now());
    logEvent({ type: 'backlog_scan_completed', ...summary, disabled: true });
    return summary;
  }

  // 顺延条目不做检测：未读锁、未重读、未判定，也不产生命中。
  for (const row of deferred) {
    logEvent(makeRecord({
      roundId,
      requestId: row.id,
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

  for (const source of batch) {
    summary.scanned += 1;
    let outcome;
    let auditContext = null;
    try {
      outcome = withRequestLock(store, () => {
        const fresh = findRequest(store, source.id);
        // 非 open（包括刚被别的入口清理掉的）绝不进入清理检测，也不补写记录。
        if (!fresh || fresh.status !== 'open') return { kind: 'skipped' };

        auditContext = {
          decision: 'miss',
          hitCondition: null,
          statusBefore: 'open',
          statusAfter: 'open',
          result: null,
        };
        const tasks = allTasks(store);
        const existing = tasks.filter((task) => task.sourceRequestId === fresh.id);
        if (existing.length > 0) {
          // 复用 core 的幂等入口；它只补状态，不建卡不派发。
          const result = withStage('reconcile', () => core.ingestRequest({ requestId: fresh.id }));
          auditContext.statusAfter = findRequest(store, fresh.id)?.status ?? null;
          auditContext.result = {
            attempted: false,
            status: 'not_hit',
            code: 'ALREADY_HAS_TASK',
            reason: `已有 ${existing.length} 张来源任务卡，仅补齐状态`,
          };
          return { kind: 'reconciled', taskIds: result.tasks.map((task) => task.id) };
        }

        if (sessionHasWork(tasks, fresh)) {
          const result = withStage('ingest', () => core.ingestRequest({ requestId: fresh.id, autoDispatch: true }));
          auditContext.statusAfter = findRequest(store, fresh.id)?.status ?? null;
          auditContext.result = {
            attempted: false,
            status: 'not_hit',
            code: 'HAS_SESSION_WORK',
            reason: '同一会话存在未终态的其他任务，转入拆解派发',
          };
          const ok = (result.dispatched ?? []).filter((item) => item.ok);
          const failed = (result.dispatched ?? []).filter((item) => !item.ok);
          const entry = {
            type: 'request_auto_ingested',
            requestId: fresh.id,
            taskIds: result.tasks.map((task) => task.id),
            dispatched: ok.length,
            roles: ok.map((item) => item.workerId),
            trigger: 'backlog',
          };
          logEvent(entry);
          if (failed.length > 0) {
            logEvent({
              type: 'request_auto_failed',
              requestId: fresh.id,
              stage: 'dispatch',
              code: failed[0].code ?? 'DISPATCH_FAILED',
              reason: failed.map((item) => `${item.taskId}:${item.code ?? 'FAILED'}`).join('; '),
              taskIds: failed.map((item) => item.taskId),
            });
          }
          return { kind: 'dispatched', ok: ok.length, failed: failed.length };
        }

        // 新开关只管删除这一步：关闭时连宽限期也不启动/推进，
        // 已有待清理字段原样保留；自动拆解和对账仍在上面照常执行。
        if (!autoDeleteEnabled) return { kind: 'cleanup_disabled' };

        // 无工作：已有截止时间就沿用（重启/换进程不重置 5 分钟计时）。
        const dueMs = Date.parse(String(fresh.cleanupDueAt ?? ''));
        if (!fresh.cleanupPendingAt || !Number.isFinite(dueMs)) {
          withStage('mark_pending', () => updateRequest(store, fresh.id, {
            cleanupPendingAt: iso(startedMs),
            cleanupDueAt: iso(startedMs + CLEANUP_GRACE_MS),
            cleanupReason: 'no_session_work',
          }));
          auditContext.statusAfter = 'open';
          auditContext.result = {
            attempted: false,
            status: 'not_hit',
            code: 'GRACE_STARTED',
            reason: `无会话工作，首次标记待清理；宽限至 ${iso(startedMs + CLEANUP_GRACE_MS)}`,
          };
          return { kind: 'pending_marked' };
        }
        if (startedMs < dueMs) {
          auditContext.statusAfter = 'open';
          auditContext.result = {
            attempted: false,
            status: 'not_hit',
            code: 'GRACE_NOT_DUE',
            reason: `宽限期未到，到期时间 ${iso(dueMs)}`,
          };
          return { kind: 'waiting' };
        }

        // 仅此处满足唯一既有清理口径；条件字段原样进入审计记录。
        auditContext = {
          decision: 'hit',
          hitCondition: {
            code: CLEANUP_HIT_CONDITION,
            cleanupPendingAt: fresh.cleanupPendingAt,
            cleanupDueAt: fresh.cleanupDueAt,
            checkedAt: startedAt,
          },
          statusBefore: 'open',
          statusAfter: null,
          result: null,
        };
        const cleanedAt = iso(startedMs);
        let updated;
        try {
          updated = executeCleanup(store, fresh.id, {
            status: 'ignored',
            ignoredAt: cleanedAt,
            reason: CLEANUP_REASON,
            cleanupCompletedAt: cleanedAt,
            cleanupPendingAt: null,
            cleanupDueAt: null,
            cleanupReason: 'no_session_work',
          });
        } catch (cause) {
          const error = normalizeError(cause);
          if (!error.backlogStage) error.backlogStage = 'cleanup';
          error.cleanupAudit = {
            ...auditContext,
            statusAfter: findRequest(store, fresh.id)?.status ?? null,
          };
          throw error;
        }

        const statusAfter = findRequest(store, fresh.id)?.status ?? null;
        const stillPending = readOpenRequests(store).some((row) => row.id === fresh.id);
        if (updated?.deleted !== true || statusAfter !== null || stillPending) {
          const error = new Error('清理写入已返回，但主台账或待处理列表仍残留该需求');
          error.code = 'CLEANUP_NOT_COMMITTED';
          error.backlogStage = 'cleanup';
          error.cleanupAudit = { ...auditContext, statusAfter };
          throw error;
        }
        auditContext.statusAfter = null;
        auditContext.result = {
          attempted: true,
          status: 'success',
          code: 'CLEANUP_DELETED',
          reason: '已从主台账删除并同步移出待处理列表，回读确认无残留',
        };
        return { kind: 'cleaned', id: fresh.id, at: cleanedAt };
      }, { timeoutMs: lockTimeoutMs });
    } catch (error) {
      summary.failed += 1;
      summary.failedRequestIds.push(source.id);
      const code = error?.code ?? 'BACKLOG_ITEM_FAILED';
      const reason = String(error?.message ?? error);
      const context = error?.cleanupAudit
        ?? (auditContext?.hitCondition ? auditContext : null);
      if (context?.hitCondition) summary.hits += 1;
      logEvent({
        type: 'request_auto_failed',
        requestId: source.id,
        stage: error?.backlogStage ?? 'backlog',
        code,
        reason,
        at: iso(now()),
      });
      logEvent(makeRecord({
        roundId,
        requestId: source.id,
        detectedAt: startedAt,
        decision: context?.hitCondition ? 'hit' : 'error',
        hitCondition: context?.hitCondition ?? null,
        statusBefore: auditContext?.statusBefore ?? null,
        statusAfter: context?.statusAfter ?? null,
        result: {
          attempted: Boolean(context?.hitCondition || auditContext?.result?.attempted),
          status: 'failure',
          code,
          reason,
        },
      }));
      continue;
    }

    if (outcome.kind === 'skipped') {
      summary.skipped += 1;
      continue;
    }

    if (auditContext?.hitCondition) summary.hits += 1;
    if (auditContext?.result) {
      logEvent(makeRecord({
        roundId,
        requestId: source.id,
        detectedAt: startedAt,
        decision: auditContext.decision,
        hitCondition: auditContext.hitCondition,
        statusBefore: auditContext.statusBefore,
        statusAfter: auditContext.statusAfter,
        result: auditContext.result,
      }));
    }

    switch (outcome.kind) {
      case 'reconciled':
        summary.reconciled += 1;
        summary.withWork += 1;
        break;
      case 'dispatched':
        summary.withWork += 1;
        summary.dispatched += outcome.ok;
        summary.dispatchFailed += outcome.failed;
        break;
      case 'pending_marked':
        summary.pendingMarked += 1;
        break;
      case 'waiting':
        summary.waiting += 1;
        break;
      case 'cleaned':
        summary.cleaned += 1;
        summary.cleanedRequestIds.push(outcome.id);
        logEvent({
          type: 'request_deleted',
          requestId: outcome.id,
          reason: CLEANUP_REASON,
          at: outcome.at,
          automatic: true,
        });
        break;
      case 'cleanup_disabled':
        summary.cleanupDisabled += 1;
        break;
      default:
        summary.skipped += 1;
    }
  }

  summary.finishedAt = iso(now());
  logEvent({ type: 'backlog_scan_completed', ...summary });
  if (summary.cleaned > 0) {
    logEvent({
      type: 'request_cleanup_completed',
      cleanedAt: summary.finishedAt,
      count: summary.cleaned,
      requestIds: [...summary.cleanedRequestIds],
      scanStartedAt: summary.startedAt,
      scanned: summary.scanned,
      failed: summary.failed,
    });
  }
  return summary;
}

export default {
  BACKLOG_SCAN_INTERVAL_MS,
  BACKLOG_FIRST_SCAN_MS,
  BACKLOG_BATCH_LIMIT,
  CLEANUP_GRACE_MS,
  CLEANUP_REASON,
  CLEANUP_HIT_CONDITION,
  defaultExecuteCleanup,
  sessionHasWork,
  sweepBacklogQueue,
};
