import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { BoardStore, ButlerError, nowIso, sanitizeSegment } from './store.js';
import { STATUS, LANES, assertTransition, canTransition, countByStatus, isTerminal } from './state-machine.js';
import { DEFAULT_LOCK_TTL_MS, acquireLock, assertTargetsFree, listLocks, lockKey, pruneLocks, releaseAgentLocks, releaseLock, releaseTaskLocks } from './locks.js';
import { evaluateRules, formatGateReport, parseAcceptance } from './gates.js';
import { PACKAGE_VERSION } from './config.js';
import { appendFeedback, clearFeedback, summary as inboxSummary } from './inbox.js';
import { describeEntry } from './log-labels.js';
import { appendEvent, readEvents, stats as sidechannelStats } from './sidechannel.js';
import { readSettings, summary as settingsSummary, updateSettings } from './settings.js';
import { appendRequest, decorateRequest, findRequest, listRequests, timeOfDay, summary as requestsSummary, updateRequest, withRequestLock } from './requests.js';
import { sweepBacklogQueue } from './backlog.js';
import { sweepQueueTasks } from './queue-cleanup.js';
import { readRouter } from './wake.js';
import { analyze, classify, imSourceOf, textOf, shouldCapture } from './ingest.js';
import { addDepartment, applyTemplate, deleteDepartment, loadOf, nearestManager, readRoster, renameDepartment, resolveOwnership, selectRole, subordinateRoles, summary as rosterSummary, upsertRole } from './roster.js';
import { scanSessions as scanSessionArchives, sessionsRoot } from './sessions.js';
import { DEFAULT_STALE_MINUTES, scanWatchdog } from './watchdog.js';
import { DEFAULT_LEASE_MINUTES, expiredLeases, heartbeatLease, leaseExpired, startLease } from './lease.js';
import { DEFAULT_MANDATE_HOURS, assertMandate, buildMandate, checkMandate, describeMandate, normalizeRel } from './mandate.js';
import { spawnWorker, executorCapabilities, hasAssignableParent, liveWorkerAgents, managerSessionId, serviceOf } from './executor.js';
import {
  DEFAULT_OVERSIGHT_MINUTES,
  MAX_LIVE_MANAGERS,
  OVERSIGHT_TERMINAL,
  findingStillPresent,
  fingerprintOf,
  managerPatrolText,
  managerPatrolBatchText,
  managerReviewText,
  normalizeFindings,
  reviewerFor,
} from './oversight.js';
import { capacityLimitOf, coalesceDeliveryCards, effectiveSpawnCap, hardFailureOf, isCapacityRejection, subagentPolicyOf } from './call-policy.js';

const MAX_ARTIFACT_READ = 2 * 1024 * 1024;const MAX_SUMMARY = 4000;

/**
 * 执行体申请失败的重派策略（P0-2）。
 *
 * v2.1.0 的回收 sweep 固定 `redispatch:true`，而申请失败后卡片留在 work 继续计
 * 租约：30 分钟后必被回收、立刻按原 worker 重派——journal 里 t-037…t-070 每 30
 * 分钟循环一次共 30 次。这里的规矩是：
 *   1. 第一次失败：回队列 + 退避（5 分钟），不占用 work 空转；
 *   2. 同一张卡连续失败 2 次：标 spawn_blocked，自动重派一律停手，转人工；
 *   3. force 重派（人修好宿主之后）清零计数。
 */
const SPAWN_FAIL_LIMIT = 2;
const SPAWN_BACKOFF_MINUTES = [5, 15, 45];
const spawnBackoffMs = (count) => SPAWN_BACKOFF_MINUTES[Math.min(Math.max(count, 1), SPAWN_BACKOFF_MINUTES.length) - 1] * 60 * 1000;

/**
 * v2.8.0：「此刻开不出执行体」且**值得回队列等**的预检结论。
 *
 * 只含 WORKER_CAP：工位满了，等一会儿就有位置，回队列由到期重派 sweep 补派即可。
 *
 * DISABLED / NO_HOST 故意不在这里——那是「不申请执行体、只记账派发」的形态，
 * 卡本来就该留在 work 等人或外部执行体去干；把它们踢回队列会把整个记账模式
 * 变成「派发完立刻回队列」，2.8.0 的第一版就踩了这个坑（382 项测试里 15 项因此变红）。
 */
export const NOT_STARTED_CODES = Object.freeze(['WORKER_CAP']);
const CAP_WAIT_MINUTES = [1, 2, 5];
const capWaitMs = (count) => CAP_WAIT_MINUTES[Math.min(Math.max(count, 1), CAP_WAIT_MINUTES.length) - 1] * 60 * 1000;

/**
 * 续租的调用者身份（P1-3）。
 *
 * 优先用调用方显式声明的身份（Worker 会话传自己的 sessionId），其次问宿主
 * 「谁在驱动这次工具调用」（currentInitiator），最后才退到「未知」。
 * `human:true` 是面板上的手动续租：人是最终授权者，显式放行并记成 human。
 */
function heartbeatActor(host, { workerSession = null, agentId = null, human = false, by = null } = {}) {
  if (human) return { id: 'human', human: true, source: 'human' };
  const explicit = workerSession ?? agentId ?? by ?? null;
  if (explicit) return { id: String(explicit), human: false, source: 'explicit' };
  try {
    const initiator = serviceOf(host, 'agents')?.currentInitiator?.();
    if (initiator?.id) return { id: String(initiator.id), human: false, source: 'initiator' };
  } catch {
    /* 不在 initiator 边界内：退回未知身份 */
  }
  return { id: null, human: false, source: 'unknown' };
}

/** 板子规模（P1-4）：字节数、卡数、history 条目数——无界增长的观测口。 */
function boardSizeOf(store) {
  try {
    const stat = fs.statSync(store.boardFile);
    const board = store.readBoard();
    const tasks = Object.values(board.projects ?? {}).flatMap((project) => Object.values(project.tasks ?? {}));
    const historyEntries = tasks.reduce((sum, task) => sum + (Array.isArray(task.history) ? task.history.length : 0), 0);
    // v2.3.2（C3）：归档阈值的判定要「字节数 + 终态卡数」两个条件同时成立，
    // 所以这里必须把终态卡数一并报出来（看板上也能看出「已归档多少」）。
    const terminal = tasks.filter((task) => isTerminal(task.status)).length;
    return { bytes: stat.size, tasks: tasks.length, terminal, historyEntries };
  } catch {
    return null;
  }
}

const readTextBounded = (abs, maxBytes = MAX_ARTIFACT_READ) => {
  const stat = fs.statSync(abs);
  if (!stat.isFile()) throw new ButlerError('NOT_A_FILE', `不是普通文件: ${abs}`);
  const length = Math.min(stat.size, maxBytes);
  const fd = fs.openSync(abs, 'r');
  try {
    const buffer = Buffer.alloc(length);
    fs.readSync(fd, buffer, 0, length, 0);
    return { text: buffer.toString('utf8'), size: stat.size, truncated: stat.size > length };
  } finally {
    fs.closeSync(fd);
  }
};

const clamp = (value, max) => {
  const text = String(value ?? '');
  return text.length > max ? `${text.slice(0, max)}…[截断 ${text.length - max} 字]` : text;
};

/**
 * v2.9.0：终态卡（done/cancelled/autoClosed）在轮询载荷里的「列表行」投影。
 *
 * 终态卡不会再变，但 #publicTask 会带上 acceptance/desc/mandate/lease/gate/
 * artifact/lastFeedback 等全套字段；线上 562 张卡里 460+ 张是终态，每 500ms
 * 重发这堆再也用不到的文本，是 2MB 载荷的主要来源。列表只留渲染泳道需要的字段，
 * 点开某张卡时前端按 /api/task?task_id= 取全文（见 core.taskDetail）。
 */
const SLIM_KEYS = Object.freeze([
  'id', 'projectId', 'title', 'status', 'workerId', 'workerName', 'attempt',
  'roleId', 'roleName', 'organizationId', 'organizationName',
  'autoClosed', 'cancelReason', 'createdAt', 'updatedAt', 'createdLabel',
  'summaryTruncated', 'sessionId', 'slim',
]);

function slimPublicTask(task) {
  const out = { slim: true };
  for (const key of SLIM_KEYS) {
    if (task[key] !== undefined) out[key] = task[key];
  }
  out.summaryChars = task.artifact?.summaryChars ?? 0;
  out.hasArtifact = Boolean(task.artifact);
  return out;
}

/**
 * v2.9.1：监督单补派失败的退避阶梯（1/2/5/10/20/30 分钟，封顶 30）。
 *
 * 定时补派原来每轮把**全部** unassigned 单重打一遍：宿主不可用或名额满时，
 * 16 张单每 15 分钟打一次，只会刷出成串 `oversight_assign_failed`（线上 31 条），
 * 一点用没有。现在按单记次数，失败后把 `retryNotBefore` 推到未来，到点再试。
 */
const OVERSIGHT_BACKOFF_MINUTES = Object.freeze([1, 2, 5, 10, 20, 30]);
function oversightBackoffMs(attempts) {
  const index = Math.min(Math.max(1, Math.floor(Number(attempts) || 1)), OVERSIGHT_BACKOFF_MINUTES.length) - 1;
  return OVERSIGHT_BACKOFF_MINUTES[index] * 60 * 1000;
}

/**
 * The Butler core: one object that owns the board, the state machine, the
 * locks and the gate engine. Host tools, HTTP routes and the standalone MCP
 * server all call exactly these methods, so behaviour cannot drift between
 * surfaces.
 */
export class ButlerCore {
  /** v2.3.2（C3）：归档重入锁——自动归档与手动 /api/archive 撞车时只跑一遍。 */
  #archiving = false;

  constructor({
    rootDir = process.cwd(),
    defaultProject = 'main',
    lockTtlMs = DEFAULT_LOCK_TTL_MS,
    maxArtifactBytes = MAX_ARTIFACT_READ,
  } = {}) {
    this.root = path.resolve(rootDir);
    fs.mkdirSync(this.root, { recursive: true });
    this.store = new BoardStore(this.root);
    this.defaultProject = sanitizeSegment(defaultProject);
    this.lockTtlMs = lockTtlMs;
    this.maxArtifactBytes = maxArtifactBytes;
    // v2.1.0：宿主上下文。有它才能真的申请执行会话；没有就退回「只记账」的 v2.0.0 行为，
    // 并且如实告诉调用方（NO_AGENTS_SERVICE），而不是假装派了活。
    this.host = null;
    // v2.2.0：申请到的 AgentHandle（内存态，不落盘）。持有它才能在回收/取消时
    // 真的销毁执行体，而不是只把卡片上的 workerSession 置空留一堆孤儿会话。
    this.workerHandles = new Map();
    // 管理者的审查/处置会话独立计数，不占交付工位名额。
    this.managerHandles = new Map();
    this.managerSpawning = new Set();
    // 同角色硬失败短冷却：(namespace:role) -> { until, code, probeInFlight }
    this.subagentBackoff = new Map();
  }

  /** 由 lib/index.js 注入宿主 ctx（工具/路由/定时器都从这里拿能力）。 */
  useHost(ctx) {
    this.host = ctx ?? null;
    return this;
  }

  /** 当前正在驱动插件的会话 id（executor 用它当父会话）。 */
  currentSessionId() {
    try {
      return this.#currentSessionId();
    } catch {
      return null;
    }
  }

  get baseDir() {
    return this.store.base;
  }

  // ------------------------------------------------------- executor helpers

  /** 板子上「真有会话在干」的 worker 会话 id 集合（work/review 且带 workerSession）。 */
  #ownedWorkerSessions(board = null) {
    const owned = new Set();
    for (const task of this.#allTasks(board)) {
      if (!task.workerSession) continue;
      if (task.status !== STATUS.WORK && task.status !== STATUS.REVIEW) continue;
      owned.add(String(task.workerSession));
    }
    return owned;
  }

  /**
   * 并发统计口径：只数「板子还认领着的」worker 会话。
   * 旧孤儿会话不会把 maxLiveWorkers 永久占满——它们在 host 里可能还在，
   * 但已经没人认领，不该继续计名额（P1-1）。
   */
  #liveWorkerBreakdown() {
    const all = liveWorkerAgents(this.host);
    const owned = this.#ownedWorkerSessions();
    const live = [];
    const orphans = [];
    for (const agent of all) {
      const id = String(agent?.id ?? '');
      if (owned.has(id)) live.push(id);
      else orphans.push(id);
    }
    return { live, orphans, total: all.length };
  }

  /** 执行层自检：能力探测 + 真实并发 + 孤儿数。看板横幅与 health 都用它。 */
  executorStatus() {
    const caps = executorCapabilities(this.host, { ownedSessions: this.#ownedWorkerSessions() });
    const breakdown = this.#liveWorkerBreakdown();
    const settings = readSettings(this.store);
    const canSpawn = Boolean(this.host) && caps.canCreate && Boolean(settings.spawnWorkers);
    let reason = null;
    if (!this.host) reason = '核心没有绑定宿主上下文（独立 MCP 形态只记账）';
    else if (!caps.canCreate) reason = '宿主没有 agents.create（该服务未加载）';
    else if (!settings.spawnWorkers) reason = 'spawnWorkers 已关闭（只记账，不开执行体）';
    else if (!caps.canSend) reason = '宿主没有 subagents.sendMessage：能建会话但投不了派活消息';
    return {
      available: canSpawn && caps.canSend,
      canSpawn,
      canCreate: caps.canCreate,
      canSend: caps.canSend,
      spawnWorkers: Boolean(settings.spawnWorkers),
      maxLiveWorkers: settings.maxLiveWorkers,
      liveWorkers: breakdown.live.length,
      orphans: breakdown.orphans.length,
      totalWorkerSessions: breakdown.total,
      reason,
    };
  }

  /**
   * 审核通过的事务内部分。调用者必须已经持有 board 锁；这里只改内存中的看板，
   * 让手工审查和提交后的自动验收共用同一套状态、锁和归档规则，避免两条路径漂移。
   */
  #approveTaskInBoard(board, task, { force = false, keepOpen = false, reviewer = 'router' } = {}) {
    const passed = task.gateReport?.passed ?? false;
    if (!passed && !force) {
      throw new ButlerError(
        'GATE_FAILED',
        `硬闸门未通过，不能直接 approve${task.gateReport?.evaluated === 0 ? '（无机器可判定规则，请人工审查后加 force=true）' : ''}`,
        { gate: task.gateReport },
      );
    }

    assertTransition(task.status, STATUS.DONE, task.id);
    const from = task.status;
    task.status = STATUS.DONE;
    task.closedAt = nowIso();
    task.updatedAt = nowIso();
    task.history.push({
      at: nowIso(),
      from,
      to: STATUS.DONE,
      by: reviewer,
      note: force && !passed ? '强制通过（闸门未通过，已留痕）' : '硬闸门通过',
    });
    const project = board.projects[task.projectId];
    if (project) project.updatedAt = nowIso();
    const freedLocks = releaseTaskLocks(board, this.store, task.id);
    // 验收通过只进入「已完成」；是否收起是展示层的事，不改状态、不删档。
    // keepOpen 保留为兼容入参：显式留档与默认完成现在都仍是 done。
    return { freedLocks, autoClosed: false, completedAt: task.closedAt ?? null };
  }

  /** 真的销毁一个执行体：优先 handle.dispose()，退路是宿主的同名能力。 */
  async #disposeWorker(taskId, reason = '') {
    const entry = this.workerHandles.get(taskId) ?? null;
    this.workerHandles.delete(taskId);
    const sessionId = entry?.sessionId ?? null;
    const dispose = entry?.dispose;
    if (typeof dispose === 'function') {
      try {
        await dispose();
        this.#log({ type: 'worker_disposed', taskId, sessionId, reason: clamp(reason, 120) });
        return { ok: true, sessionId, via: 'handle' };
      } catch (error) {
        this.#log({ type: 'worker_dispose_failed', taskId, sessionId, reason: String(error?.message ?? error).slice(0, 200) });
        return { ok: false, sessionId, via: 'handle', error: String(error?.message ?? error).slice(0, 200) };
      }
    }
    if (sessionId) {
      try {
        const agents = serviceOf(this.host, 'agents');
        const agent = agents?.get?.(sessionId) ?? null;
        const fallback = agent?.dispose ?? agent?.close;
        if (typeof fallback === 'function') {
          await fallback.call(agent);
          this.#log({ type: 'worker_disposed', taskId, sessionId, reason: clamp(reason, 120), via: 'agent' });
          return { ok: true, sessionId, via: 'agent' };
        }
      } catch (error) {
        this.#log({ type: 'worker_dispose_failed', taskId, sessionId, reason: String(error?.message ?? error).slice(0, 200), via: 'agent' });
      }
    }
    if (!sessionId) return { ok: false, sessionId: null, via: null, reason: 'NO_SESSION' };
    this.#log({ type: 'worker_dispose_skipped', taskId, sessionId, reason: '宿主没有暴露销毁能力（旧会话只能等它自己结束）' });
    return { ok: false, sessionId, via: null };
  }

  // ------------------------------------------------------- oversight helpers

  /** 调用工具的会话 id：优先宿主报告的发起者；拿不到就不授权。 */
  actorSessionId() {
    try {
      const initiator = serviceOf(this.host, 'agents')?.currentInitiator?.();
      if (initiator?.id) return String(initiator.id);
    } catch {
      /* 独立 MCP / 测试宿主没有 initiator */
    }
    return null;
  }

  #allOversight(board = null) {
    const source = board ?? this.store.readBoard();
    return Object.values(source.projects ?? {}).flatMap((project) =>
      Array.isArray(project.oversight) ? project.oversight.map((order) => ({ ...order, projectId: project.id })) : [],
    );
  }

  #oversightProject(board, projectId) {
    const project = board.projects[projectId] ?? board.projects[this.defaultProject];
    if (!project) throw new ButlerError('PROJECT_NOT_FOUND', `项目不存在: ${projectId}`);
    if (!Array.isArray(project.oversight)) project.oversight = [];
    if (!project.counters) project.counters = { art: 0 };
    return project;
  }

  #newReviewOrder(board, project, task) {
    const proj = this.#oversightProject(board, project.id);
    const roster = readRoster(this.store);
    const reviewer = reviewerFor(roster, task);
    const minutes = Math.max(1, Number(readSettings(this.store).oversightMinutes) || DEFAULT_OVERSIGHT_MINUTES);
    const at = nowIso();
    for (const old of proj.oversight) {
      if (old.kind === 'review' && old.taskId === task.id && !['closed', 'resolved', 'cancelled', 'escalated', 'human'].includes(old.status)) {
        this.#syncReviewOrder(board, old, { status: 'closed', decision: 'superseded', decisionBy: 'system', updatedAt: at });
      }
    }
    proj.counters.oversight = Number(proj.counters.oversight ?? 0) + 1;
    const id = `rv-${task.id}-${proj.counters.oversight}`;
    const order = {
      id,
      kind: 'review',
      projectId: proj.id,
      taskId: task.id,
      sessionId: task.sessionId ?? null,
      status: reviewer ? 'unassigned' : 'human',
      assigneeRole: reviewer?.id ?? null,
      assigneeName: reviewer?.name ?? null,
      managerSession: null,
      managerError: null,
      detail: `${task.id} 等待 ${reviewer?.name ?? '人工'} 终审`,
      hint: '先 butler_self_check 再决定通过或打回；闸门未过不能通过',
      severity: 'warn',
      fingerprint: `review|${task.id}|${task.attempt ?? 1}`,
      createdAt: at,
      updatedAt: at,
      dueAt: new Date(Date.now() + minutes * 60000).toISOString(),
      history: [{ at, by: reviewer?.id ?? 'system', action: 'opened', note: reviewer ? `指派给 ${reviewer.name}` : '没有可用管理者，交人工' }],
    };
    proj.oversight.push(order);
    task.reviewAssignment = {
      id,
      reviewerRole: reviewer?.id ?? null,
      reviewerName: reviewer?.name ?? null,
      status: order.status,
      assignedAt: at,
      dueAt: order.dueAt,
      managerSession: null,
      decision: null,
      feedback: null,
    };
    return order;
  }

  #syncReviewOrder(board, order, patch = {}) {
    Object.assign(order, patch, { updatedAt: nowIso() });
    const project = board.projects[order.projectId];
    const task = project?.tasks?.[order.taskId];
    if (task?.reviewAssignment?.id === order.id) {
      task.reviewAssignment = {
        ...task.reviewAssignment,
        status: order.status,
        reviewerRole: order.assigneeRole,
        reviewerName: order.assigneeName,
        dueAt: order.dueAt,
        managerSession: order.managerSession ?? null,
        decision: order.decision ?? task.reviewAssignment.decision ?? null,
        feedback: order.feedback ?? task.reviewAssignment.feedback ?? null,
      };
    }
  }

  /** 只读摘要：巡查经理自己核验，不替它下结论。 */
  #patrolBriefs(orders) {
    const board = this.store.readBoard();
    let journal = [];
    try { journal = this.readJournal({ limit: 500 }); } catch { /* 台账不可读不影响派发 */ }
    return orders.map((order) => {
      const project = board.projects?.[order.projectId] ?? null;
      const task = project?.tasks?.[order.taskId] ?? null;
      // 角色负载类巡查（无单卡）必须能看到该角色在岗执行体，否则摘要会误导经理。
      const roleWorkers = order.roleId
        ? Object.values(project?.tasks ?? {}).filter((item) => item.status === 'work' && (item.workerId === order.roleId || item.suggestedRole === order.roleId)).map((item) => ({ taskId: item.id, holder: item.workerSession ?? item.workerId ?? null, leaseExpiresAt: item.lease?.expiresAt ?? item.lease?.until ?? null }))
        : [];
      const lease = task?.lease ?? null;
      let last = null;
      for (const event of journal) {
        if (event.taskId === order.taskId || event.orderId === order.id) last = event;
      }
      return {
        orderId: order.id,
        roleWorkers,
        taskStatus: task?.status ?? null,
        holder: task?.workerSession ?? task?.workerId ?? null,
        leaseExpiresAt: lease?.expiresAt ?? lease?.until ?? null,
        lastEventAt: last?.at ?? last?.ts ?? null,
        lastEventType: last?.type ?? null,
        gatePassed: task?.gateReport?.passed ?? null,
        gateEvaluated: task?.gateReport?.evaluated ?? task?.gateReport?.rules?.length ?? 0,
        actions: (order.actions ?? []).map((entry) => [entry.action, entry.at, entry.reason].filter(Boolean).join(' ')),
      };
    });
  }

  /** 为一张监督单申请管理者会话；失败只记账，不降级给 Router。 */
  async #spawnOversight(orderId) {
    return this.#spawnOversightGroup([orderId]);
  }

  /** 同轮同角色巡查单共享一次管理者激活；每张单仍独立处置、独立升级。 */
  async #spawnOversightGroup(orderIds) {
    const ids = [...new Set((orderIds ?? []).filter(Boolean))];
    if (!ids.length) return { ok: false, code: 'NO_ORDER' };
    if (ids.some((id) => this.managerSpawning.has(id))) return { ok: false, code: 'ALREADY_SPAWNING' };
    for (const id of ids) this.managerSpawning.add(id);
    try {
      return await this.#spawnOversightInner(ids);
    } finally {
      for (const id of ids) this.managerSpawning.delete(id);
    }
  }

  async #spawnOversightInner(orderIds) {
    const board = this.store.readBoard();
    const located = [];
    for (const orderId of orderIds) {
      for (const project of Object.values(board.projects ?? {})) {
        const found = (project.oversight ?? []).find((item) => item.id === orderId);
        if (!found) continue;
        located.push({ order: { ...found, projectId: project.id }, task: found.kind === 'review' ? project.tasks?.[found.taskId] ?? null : null });
        break;
      }
    }
    if (!located.length || located.length !== orderIds.length) return { ok: false, code: 'NO_ORDER' };
    // 只有同一角色、同一项目、同一类监督的巡查单才允许合批；审查保持逐单。
    const first = located[0].order;
    const sameGroup = located.every((item) => item.order.kind === 'patrol' && first.kind === 'patrol'
      && item.order.assigneeRole === first.assigneeRole && item.order.projectId === first.projectId);
    const orders = (located.length > 1 && !sameGroup ? [located[0]].map((item) => item.order) : located.map((item) => item.order));
    const chosen = located.filter((item) => orders.includes(item.order));
    if (!chosen.length || chosen.some((item) => !['unassigned', 'assigned'].includes(item.order.status) || !item.order.assigneeRole)) return { ok: false, code: 'NO_ORDER' };
    const order = chosen[0].order;
    const task = chosen[0].task;
    if (chosen.length === 1 && order.managerSession && this.managerHandles.has(order.id)) return { ok: true, sessionId: order.managerSession, reused: true };
    if (chosen.length > 1 && chosen.every((item) => item.order.managerSession && this.managerHandles.get(item.order.id) === this.managerHandles.get(order.id))) {
      return { ok: true, sessionId: order.managerSession, reused: true };
    }
    if (!this.host) {
      this.store.withBoard((live) => {
        for (const entry of orders) {
          const id = entry.id;
          const found = this.#allOversight(live).find((item) => item.id === id);
          if (!found) continue;
          const raw = (live.projects[found.projectId]?.oversight ?? []).find((item) => item.id === id);
          if (raw) {
            const attempts = (Number(raw.assignAttempts) || 0) + 1;
            Object.assign(raw, {
              status: 'unassigned',
              managerError: 'NO_HOST',
              assignAttempts: attempts,
              retryNotBefore: new Date(Date.now() + oversightBackoffMs(attempts)).toISOString(),
              updatedAt: nowIso(),
            });
          }
        }
      });
      return { ok: false, code: 'NO_HOST' };
    }
    const settings = readSettings(this.store);
    const policy = subagentPolicyOf(settings);
    const namespace = 'manager';
    const gate = this.#beginRoleAttempt(namespace, order.assigneeRole, policy);
    if (!gate.allowed) {
      return { ok: false, code: 'HARD_FAILURE_COOLDOWN', suppressed: true, callId: null, reason: '同角色硬失败冷却中（' + gate.code + '）', retryNotBefore: new Date(gate.retryAt).toISOString() };
    }
    // manager 也受宿主共享名额约束：worker 占满时先在本地 WORKER_CAP（不产生宿主调用），而不是打到宿主上失败
    const cap = effectiveSpawnCap({
      configuredCap: Math.max(1, Number(settings.maxLiveManagers) || MAX_LIVE_MANAGERS),
      hostChildLimit: policy.hostChildLimit,
      otherLive: this.#liveWorkerBreakdown().live.length,
    });
    const batchId = orders.length > 1 ? 'pb-' + orders.map((item) => item.id).join('+') : null;
    const prompt = order.kind === 'review'
      ? managerReviewText({ task: task ?? {}, assignment: { id: order.id, reviewerName: order.assigneeName }, managerName: order.assigneeName, project: order.projectId })
      : orders.length > 1
        ? managerPatrolBatchText({ orders: orders.map((item) => ({ ...item })), managerName: order.assigneeName, batchId, briefs: this.#patrolBriefs(orders) })
        : managerPatrolText({ order, managerName: order.assigneeName });
    const attemptedAt = nowIso();
    let outcome;
    try {
      outcome = await spawnWorker({
        ctx: this.host,
        core: this,
        task: { id: order.id, title: order.detail, projectId: order.projectId, sessionId: order.sessionId ?? task?.sessionId ?? null },
        mode: 'manager',
        prompt,
        sessionId: managerSessionId(order.id),
        liveWorkers: this.#liveManagerCount(),
        maxLiveWorkers: cap,
      });
    } catch (error) {
      outcome = { ok: false, code: 'SPAWN_THREW', reason: String(error?.message ?? error).slice(0, 200), invoked: true };
    }
    this.#settleRoleAttempt(namespace, order.assigneeRole, gate.probeKey, outcome, policy);
    this.#learnHostCapacity(outcome);
    const invoked = outcome.invoked === true && outcome.code !== 'WORKER_CAP';
    const callId = invoked ? 'call-' + order.kind + '-' + randomUUID() : null;
    this.store.withBoard((live) => {
      for (let index = 0; index < orders.length; index += 1) {
        const raw = (live.projects[order.projectId]?.oversight ?? []).find((item) => item.id === orders[index].id);
        if (!raw) continue;
        if (outcome.ok && outcome.delivered) {
          raw.status = 'assigned';
          raw.managerSession = outcome.sessionId;
          raw.managerError = null;
          raw.managerDetail = null;
          raw.capacityWait = undefined;
          raw.batchId = batchId;
          raw.assignAttempts = 0;
          raw.retryNotBefore = null;
          this.#syncReviewOrder(live, raw, {});
        } else {
          raw.status = 'unassigned';
          // v2.9.4：宿主「子会话名额满」不是管理者坏了，也不是这张单派不出去。
          // 旧版一律记 SPAWN_FAILED，面板于是把「等空位」写成「指派失败」并挂到人工单上，
          // 分不清是该重试还是该找人。容量类单独记 CAPACITY_WAIT + 宿主原话。
          const capacityWait = isCapacityRejection(outcome);
          raw.managerError = capacityWait ? 'CAPACITY_WAIT' : outcome.code ?? 'ASSIGN_FAILED';
          raw.managerDetail = capacityWait ? String(outcome.reason ?? '').slice(0, 240) || null : null;
          raw.capacityWait = capacityWait || undefined;
          // v2.9.1：补派失败按单退避，别再每轮都打一次。
          // 线上 16 张 unassigned + 31 条 oversight_assign_failed 就是这么滚出来的：
          // 定时补派每次把全部未分配单重打一遍，宿主不可用时等于每 15 分钟一次风暴。
          const attempts = (Number(raw.assignAttempts) || 0) + 1;
          raw.assignAttempts = attempts;
          raw.retryNotBefore = new Date(Date.now() + oversightBackoffMs(attempts)).toISOString();
          this.#syncReviewOrder(live, raw, {});
        }
      }
      live.projects[order.projectId].updatedAt = nowIso();
    });
    if (outcome.ok && outcome.delivered && outcome.handle) {
      const entry = { ...outcome.handle, sessionId: outcome.sessionId, refs: new Set(orders.map((item) => item.id)) };
      for (const item of orders) this.managerHandles.set(item.id, entry);
      const taskIds = [...new Set(orders.map((item) => item.taskId).filter(Boolean))];
      const common = {
        callId, kind: order.kind, callType: 'manager', role: order.assigneeRole, managerRole: order.assigneeRole,
        requestId: task?.sourceRequestId ?? null, taskIds, orderIds: orders.map((item) => item.id), sessionId: outcome.sessionId,
        attemptedAt, delivered: true, invoked: true, batchId, batchSize: orders.length,
      };
      this.#log({ type: 'oversight_assigned', orderId: order.id, ...common });
      for (const item of orders.slice(1)) this.#log({ type: 'oversight_member_assigned', orderId: item.id, ...common });
    } else {
      const retryNotBefore = hardFailureOf(outcome) ? new Date(this.subagentBackoff.get(this.#roleKey(namespace, order.assigneeRole))?.until ?? Date.now()).toISOString() : null;
      this.#log({
        type: 'oversight_assign_failed', callId, kind: order.kind, callType: 'manager', role: order.assigneeRole, managerRole: order.assigneeRole,
        requestId: task?.sourceRequestId ?? null, taskIds: orders.map((item) => item.taskId).filter(Boolean), orderIds: orders.map((item) => item.id),
        sessionId: outcome.sessionId ?? null, attemptedAt, delivered: false, invoked, batchId, batchSize: orders.length,
        code: outcome.code ?? 'ASSIGN_FAILED', reason: outcome.reason ?? null, retryNotBefore,
      });
    }
    if (hardFailureOf(outcome)) {
      this.#log({ type: 'subagent_hard_failure', kind: order.kind, callType: 'manager', role: order.assigneeRole, callId, hard: hardFailureOf(outcome), code: outcome.code ?? 'HARD_FAILURE', retryNotBefore: new Date(this.subagentBackoff.get(this.#roleKey(namespace, order.assigneeRole))?.until ?? Date.now()).toISOString(), invoked, orderIds: orders.map((item) => item.id), attemptedAt });
    }
    return { ...outcome, callId };
  }

  /** 把一次申请结果写回卡片：成功清零，失败回队列并计数（P0-2）。 */
  #applySpawnOutcome(task, outcome) {
    const failureCodes = new Set(['NO_AGENTS_SERVICE', 'SPAWN_FAILED', 'SPAWN_THREW', 'ASSIGN_FAILED']);
    return this.store.withBoard((board) => {
      const { task: live } = this.#locate(board, task.id);
      live.updatedAt = nowIso();
      if (outcome.ok && outcome.delivered) {
        live.workerSession = outcome.sessionId ?? null;
        live.workerSpawnError = null;
        live.workerAssignError = null;
        live.workerSpawnNote = null;
        live.spawnFailCount = 0;
        live.spawnBlocked = false;
        live.spawnBlockedAt = null;
        live.retryNotBefore = null;
        live.capWaitCount = 0;
        return { action: 'spawned', task: this.#publicTask(live) };
      }
      // 冷却期内被抑制的派发不触达宿主、不计失败次数：退回队列保留重试时间，
      // 由同一角色的下一次派发在冷却截止后做一次真实探测，避免 work 空转无主。
      if (outcome.code === 'HARD_FAILURE_COOLDOWN' && outcome.invoked === false) {
        const backoffMinutes = subagentPolicyOf(readSettings(this.store)).hardFailureBackoffMinutes;
        const at = outcome.retryNotBefore ?? new Date(Date.now() + backoffMinutes * 60000).toISOString();
        const from = live.status;
        live.workerSpawnError = outcome.code;
        live.workerSpawnNote = clamp(outcome.reason ?? '', 200);
        live.workerSession = null;
        live.lastWorkerId = live.workerId ?? live.lastWorkerId ?? live.suggestedRole ?? null;
        live.status = STATUS.QUEUE;
        live.workerId = null;
        live.lease = null;
        live.retryNotBefore = at;
        releaseTaskLocks(board, this.store, live.id);
        live.history.push({ at: nowIso(), from, to: STATUS.QUEUE, by: 'executor', note: '同角色短冷却：本次派发被抑制（不计调用、不计失败次数），最早 ' + at + ' 重派' });
        return { action: 'cooldown_queued', task: this.#publicTask(live) };
      }
      // v2.9.0：宿主「子会话名额满」是**共享容量**问题，不是这张卡也不是这个角色坏了。
      // 旧版把它归进 hardFailureOf → 整角色冻 5/15/45 分钟，还把 spawnFailCount 累到 2
      // 直接 spawn_blocked（线上 33 次 hard_failure 全出自这里）。现在：
      // 回队列 + capWaitMs 短退避 + 不计失败次数，并把报错里的真实上限学进设置。
      if (isCapacityRejection(outcome)) {
        const code = outcome.code ?? 'SPAWN_FAILED';
        const waits = (live.capWaitCount ?? 0) + 1;
        const at = new Date(Date.now() + capWaitMs(waits)).toISOString();
        const from = live.status;
        live.capWaitCount = waits;
        live.workerSpawnError = code;
        live.workerAssignError = null;
        live.workerSpawnNote = clamp(outcome.reason ?? '', 200);
        live.workerSession = null;
        live.lastWorkerId = live.workerId ?? live.lastWorkerId ?? live.suggestedRole ?? null;
        live.status = STATUS.QUEUE;
        live.workerId = null;
        live.lease = null;
        live.retryNotBefore = at;
        releaseTaskLocks(board, this.store, live.id);
        live.history.push({
          at: nowIso(),
          from,
          to: STATUS.QUEUE,
          by: 'executor',
          note: `宿主子会话名额已满（${code}），回队列等名额，最早 ${at} 重派（不记失败次数）`,
        });
        this.#log({ type: 'capacity_wait', taskId: live.id, code, at, waits });
        return { action: 'waiting', task: this.#publicTask(live) };
      }
      // 同角色硬失败：一个短冷却只记一次真实失败，卡不转入 spawn_blocked；
      // 冷却结束后的首次探测若成功即恢复放行。
      // v2.8.0：宿主侧容量拒绝（invoked 的 WORKER_CAP）同样不能把卡留在 work——
      // 没有执行体的卡留在执行中泳道只会骗人，而且没有任何 sweep 会回头处理它。
      if (hardFailureOf(outcome) && subagentPolicyOf(readSettings(this.store)).hardFailureBackoff) {
        const retryAt = new Date(this.subagentBackoff.get(this.#roleKey('worker', live.workerId ?? live.suggestedRole ?? live.lastWorkerId ?? 'unknown'))?.until ?? Date.now()).toISOString();
        live.workerSpawnError = outcome.code ?? 'SPAWN_FAILED';
        live.workerAssignError = outcome.code === 'ASSIGN_FAILED' ? 'ASSIGN_FAILED' : null;
        live.workerSpawnNote = clamp(outcome.reason ?? '', 200);
        live.retryNotBefore = retryAt;
        if (!live.workerSession) {
          live.workerSession = null;
          live.lastWorkerId = live.workerId ?? live.lastWorkerId ?? null;
          const from = live.status;
          live.status = STATUS.QUEUE;
          live.workerId = null;
          live.lease = null;
          releaseTaskLocks(board, this.store, live.id);
          live.history.push({ at: nowIso(), from, to: STATUS.QUEUE, by: 'executor', note: '同角色短冷却：' + (outcome.code ?? 'HARD_FAILURE') + '，最早 ' + retryAt + ' 探测' });
        }
        return { action: 'cooling', task: this.#publicTask(live) };
      }
      // DISABLED / NO_HOST / WORKER_CAP：这是「此刻不开执行体」，不是失败，计数不累加。
      // v2.8.0：WORKER_CAP 不再留在 work 空占工位——没有执行体、没有租约持有者的卡
      // 留在执行中泳道只会骗人（面板写「Worker 作业中…」），而 2.7.x 没有任何 sweep
      // 会回头处理它们。回队列 + retryNotBefore，交给到期重派。
      // DISABLED / NO_HOST 仍然留在 work：那是「只记账派发」的形态，卡本来就该在这里等人。
      if (!failureCodes.has(outcome.code)) {
        const code = outcome.code ?? null;
        if (outcome.sessionId) live.workerSession = outcome.sessionId;
        live.workerSpawnError = code;
        live.workerAssignError = null;
        live.workerSpawnNote = clamp(outcome.reason ?? '', 200);
        if (!live.workerSession && NOT_STARTED_CODES.includes(code)) {
          const waits = (live.capWaitCount ?? 0) + 1;
          const at = new Date(Date.now() + capWaitMs(waits)).toISOString();
          const from = live.status;
          live.capWaitCount = waits;
          live.lastWorkerId = live.workerId ?? live.lastWorkerId ?? live.suggestedRole ?? null;
          live.status = STATUS.QUEUE;
          live.workerId = null;
          live.lease = null;
          live.retryNotBefore = at;
          releaseTaskLocks(board, this.store, live.id);
          live.history.push({
            at: nowIso(),
            from,
            to: STATUS.QUEUE,
            by: 'executor',
            note: `此刻开不出执行体（${code}），回队列等工位，最早 ${at} 重派`,
          });
          return { action: 'waiting', task: this.#publicTask(live) };
        }
        return { action: 'noted', task: this.#publicTask(live) };
      }

      const count = (live.spawnFailCount ?? 0) + 1;
      live.spawnFailCount = count;
      live.workerSpawnError = outcome.code ?? 'SPAWN_FAILED';
      live.workerAssignError = outcome.delivered === false ? outcome.code ?? 'ASSIGN_FAILED' : null;
      live.workerSpawnNote = clamp(outcome.reason ?? '', 200);
      live.workerSession = null;
      live.lastWorkerId = live.workerId ?? live.lastWorkerId ?? null;
      const from = live.status;
      // (c) 申请失败不留 work 空转租约：直接回队列，让重派/人工决定，而不是
      // 让一张没人干的卡霸着泳道 30 分钟再被回收。
      live.status = STATUS.QUEUE;
      live.workerId = null;
      live.lease = null;
      releaseTaskLocks(board, this.store, live.id);
      if (count >= SPAWN_FAIL_LIMIT) {
        live.spawnBlocked = true;
        live.spawnBlockedAt = nowIso();
        live.retryNotBefore = null;
        live.history.push({
          at: nowIso(),
          from,
          to: STATUS.QUEUE,
          by: 'executor',
          note: `执行体连续 ${count} 次申请失败（${live.workerSpawnError}），已转入 spawn_blocked：修好宿主后用 force 重派`,
        });
      } else {
        const at = new Date(Date.now() + spawnBackoffMs(count)).toISOString();
        live.retryNotBefore = at;
        live.history.push({
          at: nowIso(),
          from,
          to: STATUS.QUEUE,
          by: 'executor',
          note: `执行体申请失败（${live.workerSpawnError}），回队列，最早 ${at} 重派`,
        });
      }
      return { action: count >= SPAWN_FAIL_LIMIT ? 'blocked' : 'failed', task: this.#publicTask(live) };
    });
  }

  /** 到期重派时本地预检把卡移进了 work 却没开出执行体：退回队列，别空占工位。 */
  #requeueUndelivered(taskId, { code = 'SPAWN_FAILED', reason = '', retryAt = null } = {}) {
    return this.store.withBoard((board) => {
      let task;
      try {
        task = this.#locate(board, taskId).task;
      } catch {
        return false;
      }
      if (task.status !== STATUS.WORK || task.workerSession) return false;
      const from = task.status;
      const at = retryAt ?? new Date(Date.now() + 30_000).toISOString();
      task.status = STATUS.QUEUE;
      task.lastWorkerId = task.workerId ?? task.lastWorkerId ?? task.suggestedRole ?? null;
      task.workerId = null;
      task.workerSession = null;
      task.workerSpawnError = code;
      task.workerAssignError = null;
      task.workerSpawnNote = clamp(reason ?? '', 200);
      task.lease = null;
      task.retryNotBefore = at;
      task.updatedAt = nowIso();
      releaseTaskLocks(board, this.store, task.id);
      task.history.push({ at: nowIso(), from, to: STATUS.QUEUE, by: 'executor', note: `执行体未启动（${code}），回队列，最早 ${at} 重派` });
      return true;
    });
  }

  // ---------------------------------------------------------------- helpers

  #ensureProject(board, requested) {
    const id = sanitizeSegment(requested || this.defaultProject);
    if (!board.projects[id]) {
      board.projects[id] = {
        id,
        name: id,
        createdAt: nowIso(),
        updatedAt: nowIso(),
        counters: { task: 0, art: 0 },
        tasks: {},
        artifacts: {},
      };
    }
    const project = board.projects[id];
    project.tasks = project.tasks && typeof project.tasks === 'object' ? project.tasks : {};
    project.artifacts = project.artifacts && typeof project.artifacts === 'object' ? project.artifacts : {};
    project.counters = project.counters ?? { task: 0, art: 0 };
    return project;
  }

  #locate(board, taskId) {
    if (!taskId) throw new ButlerError('INVALID_TASK', 'task_id 不能为空');
    for (const project of Object.values(board.projects)) {
      const task = project.tasks?.[taskId];
      if (task) return { project, task };
    }
    throw new ButlerError('TASK_NOT_FOUND', `找不到任务: ${taskId}`);
  }

  #locateByProject(board, projectId) {
    const id = sanitizeSegment(projectId || this.defaultProject);
    const project = board.projects[id];
    if (!project) {
      throw new ButlerError('PROJECT_NOT_FOUND', `找不到项目: ${id}`);
    }
    return project;
  }

  /** 当前正在用插件的会话（每次 butler_* 工具调用都会刷新它）。 */
  #currentSessionId() {
    try {
      return readRouter(this.store)?.id ?? null;
    } catch {
      return null;
    }
  }

  #publicTask(task) {
    return {
      id: task.id,
      projectId: task.projectId,
      title: task.title,
      desc: clamp(task.desc, 500),
      acceptanceCriteria: task.acceptance,
      status: task.status,
      workerId: task.workerId,
      attempt: task.attempt,
      targetFiles: [...(task.targetFiles ?? [])],
      artifact: task.artifact
        ? {
            ref: task.artifact.ref,
            summary: clamp(task.artifact.summary, 300),
            at: task.artifact.submittedAt,
            // v2.8.0：面板载荷里摘要只带 300 字，这里如实告诉前端「还有多少没显示」，
            // 卡片才能给出「展开全文」而不是把「…[截断 N 字]」当成全部内容。
            summaryChars: String(task.artifact.summary ?? '').length,
            summaryTruncated: String(task.artifact.summary ?? '').length > 300,
          }
        : null,
      gate: task.gateReport
        ? {
            passed: task.gateReport.passed,
            evaluated: task.gateReport.evaluated,
            // v2.9.1：巡查要报「几条规则失败」，旧版这里没有 failed 字段，
            // watchdog 读 task.gate.failed 永远是 undefined → 面板恒显示「0 条规则失败」。
            failed: (task.gateReport.results ?? []).filter((row) => !row.ok).length,
            failedRules: (task.gateReport.results ?? [])
              .filter((row) => !row.ok)
              .slice(0, 3)
              .map((row) => `[${row.kind}] ${row.detail}`),
            verdict: formatGateReport(task.gateReport),
          }
        : null,
      lastFeedback: task.lastFeedback ?? null,
      lastFeedbackChars: task.lastFeedback ? String(task.lastFeedback).length : 0,
      rejectCount: task.rejectCount ?? 0,
      // 「完成即收桌」的卡状态是 cancelled，但它做完了：调用方要能区分「取消」与「归档」。
      autoClosed: Boolean(task.autoClosed),
      cancelReason: task.cancelReason ?? null,
      suggestedRole: task.suggestedRole ?? null,
      // 角色 + 组织归属快照：派发前就写入，旧卡缺失时返回 null（UI 标未挂接）。
      roleId: task.roleId ?? null,
      roleName: task.roleName ?? null,
      organizationId: task.organizationId ?? null,
      organizationName: task.organizationName ?? null,
      // v2.1.0 执行层：真实执行会话 + 租约 + 授权范围。
      workerSession: task.workerSession ?? null,
      workerSpawnError: task.workerSpawnError ?? null,
      workerAssignError: task.workerAssignError ?? null,
      workerSpawnNote: task.workerSpawnNote ?? null,
      // v2.2.0 抖动环抑制：连续申请失败次数、是否已阻断、最早可重派时间。
      spawnFailCount: task.spawnFailCount ?? 0,
      spawnBlocked: Boolean(task.spawnBlocked),
      spawnBlockedAt: task.spawnBlockedAt ?? null,
      retryNotBefore: task.retryNotBefore ?? null,
      leaseHeartbeatBy: task.leaseHeartbeatBy ?? null,
      lastWorkerId: task.lastWorkerId ?? null,
      lease: task.lease ?? null,
      leaseExpired: task.lease ? leaseExpired(task.lease) : null,
      reviewAssignment: task.reviewAssignment ?? null,
      mandate: task.mandate ?? null,
      mandateNote: describeMandate(task.mandate),
      // v1.8.0：自动派发的结果。失败时把错误码留在卡上，UI 才能给「重新派发」按钮，
      // 而不是让用户看着一张卡不知道为什么没动静。
      autoDispatchError: task.autoDispatchError ?? null,
      autoDispatchNote: task.autoDispatchNote ?? null,
      sourceRequestId: task.sourceRequestId ?? null,
      // 入口收口后的可追溯信息：一张卡覆盖了哪些同交付碎片（未合并的卡不带此字段）。
      ...(Array.isArray(task.mergedTitles) ? { mergedTitles: [...task.mergedTitles], mergedCount: task.mergedCount ?? task.mergedTitles.length } : {}),
      // 需求来自哪个会话：拆解后的任务卡要能回答「这活是谁提的、在哪个会话里干」。
      sessionId: task.sessionId ?? null,
      sessionTitle: task.sessionTitle ?? null,
      createdLabel: timeOfDay(task.createdAt),
      createdAt: task.createdAt,
      updatedAt: task.updatedAt,
    };
  }

  #log(event) {
    this.store.journal(event);
  }

  /** Public journal hook for the surfaces that own wake/reject bookkeeping. */
  note(type, payload = {}) {
    this.#log({ type, ...payload });
  }

  /** 共享批次只占一个管理者工位；统计并发时按不同的共享条目去重。 */
  #liveManagerCount() {
    return new Set(this.managerHandles.values()).size;
  }

  #roleKey(namespace, role) {
    return `${namespace}:${String(role ?? 'unknown')}`;
  }

  /** 冷却中或已有探测在途：不向宿主发请求、不产生 callId。 */
  #beginRoleAttempt(namespace, role, policy) {
    if (!policy.hardFailureBackoff) return { allowed: true, probeKey: null };
    const key = this.#roleKey(namespace, role);
    const state = this.subagentBackoff.get(key);
    if (!state) return { allowed: true, probeKey: null };
    const now = Date.now();
    if (state.until > now) return { allowed: false, probeKey: null, retryAt: state.until, code: state.code };
    if (state.probeInFlight) return { allowed: false, probeKey: null, retryAt: now, code: 'HARD_FAILURE_PROBE' };
    state.probeInFlight = true;
    return { allowed: true, probeKey: key };
  }

  /** 成功或非硬错误结束探测；硬错误重新进入一个短冷却窗口。 */
  #settleRoleAttempt(namespace, role, probeKey, outcome, policy) {
    if (!policy.hardFailureBackoff) return;
    const key = this.#roleKey(namespace, role);
    const hard = hardFailureOf(outcome);
    if (hard) {
      this.subagentBackoff.set(key, {
        until: Date.now() + policy.hardFailureBackoffMinutes * 60000,
        code: outcome?.code ?? 'HARD_FAILURE',
        probeInFlight: false,
        hard,
      });
      return;
    }
    if (probeKey === key) this.subagentBackoff.delete(key);
    else if (outcome?.ok && outcome?.delivered && this.subagentBackoff.get(key)?.until <= Date.now()) this.subagentBackoff.delete(key);
  }

  /**
   * v2.9.0：把宿主报错里的真实子会话上限学进设置。
   *
   * 宿主报 `subagent limit reached (active child limit: 6)`，而这个数是**部署时定的**
   * （本机 cordis.patch.yml 里 maxActiveSubagents=6），插件没法从服务声明里读到。
   * 旧版把默认值写成 8，于是每次派发都以为有余量，把注定被拒的申请打到宿主上。
   * 这里只在「学到新值」时写一次 settings.json，之后 effectiveSpawnCap 就按真值算。
   */
  #learnHostCapacity(outcome) {
    const limit = capacityLimitOf(outcome);
    if (!limit) return null;
    const policy = subagentPolicyOf(readSettings(this.store));
    if (policy.hostChildLimit === limit) return limit;
    try {
      updateSettings(this.store, { subagentPolicy: { ...policy, hostChildLimit: limit } });
      this.#log({ type: 'host_capacity_learned', limit, previous: policy.hostChildLimit });
    } catch {
      /* 学习失败只影响下一次预检，不影响本次派发结果 */
    }
    return limit;
  }

  /** v2.9.0：公开的「学宿主名额」入口（巡查/测试可显式喂一次宿主报错）。 */
  learnHostCapacity(outcome) {
    return this.#learnHostCapacity(outcome);
  }

  /** Register an artifact reference: either an existing `art://` or a real file. */
  #registerArtifact(board, project, { taskId, artUrl, summary }) {
    const raw = String(artUrl ?? '').trim();
    if (!raw) throw new ButlerError('INVALID_ARTIFACT', 'art_url 不能为空');

    if (raw.startsWith('art://')) {
      const rest = raw.slice('art://'.length);
      const [pidRaw, artRaw] = rest.split('/');
      const pid = sanitizeSegment(pidRaw || project.id);
      const artId = sanitizeSegment(artRaw || '');
      const owner = board.projects[pid] ?? project;
      const entry = owner.artifacts?.[artId];
      if (!entry) {
        throw new ButlerError('ARTIFACT_NOT_FOUND', `art 索引中没有 ${raw}；请直接传工作区内的文件路径让本工具登记`);
      }
      return { ...entry, ref: raw };
    }

    const abs = this.store.resolveInside(raw);
    if (!fs.existsSync(abs)) {
      throw new ButlerError('ARTIFACT_NOT_FOUND', `文件不存在: ${raw}`);
    }
    const stat = fs.statSync(abs);
    const artId = `art-${String((project.counters.art += 1)).padStart(4, '0')}`;
    const relFile = path.relative(this.store.root, abs).replace(/\\/g, '/');
    const entry = {
      artId,
      ref: `art://${project.id}/${artId}`,
      file: relFile,
      bytes: stat.size,
      sha256: this.store.sha256File(abs),
      taskId,
      summary: clamp(summary, MAX_SUMMARY),
      registeredAt: nowIso(),
    };
    project.artifacts[artId] = entry;
    return entry;
  }

  #readArtifactEntry(entry, maxBytes = this.maxArtifactBytes) {
    const abs = path.resolve(this.store.root, entry.file);
    if (!fs.existsSync(abs)) {
      throw new ButlerError('ARTIFACT_MISSING_ON_DISK', `工件索引存在但文件已丢失: ${entry.file}`);
    }
    return readTextBounded(abs, Math.min(maxBytes, this.maxArtifactBytes));
  }

  // ------------------------------------------------------------------- API

  /** 解析一张新卡的角色 + 组织归属；不允许无角色/无部门角色进入待处理队列。 */
  #resolveCardOwnership(roster, { text = '', suggestedRole = null } = {}) {
    if (suggestedRole !== null && suggestedRole !== undefined && suggestedRole !== '') {
      const ownership = resolveOwnership(roster, suggestedRole);
      const role = ownership ? (roster.roles ?? []).find((item) => item.id === ownership.roleId && item.enabled !== false && item.dispatchable !== false) : null;
      if (!ownership || !role) {
        throw new ButlerError(
          'OWNERSHIP_REQUIRED',
          `角色「${String(suggestedRole)}」未挂接到任何可派单部门；请先在组织页把角色归入部门`,
          { roleRef: String(suggestedRole) },
        );
      }
      return { ownership, role };
    }
    const ownable = (roster.roles ?? []).filter(
      (role) => role.enabled !== false && role.dispatchable !== false && Boolean(resolveOwnership(roster, role)),
    );
    if (ownable.length === 0) {
      throw new ButlerError('OWNERSHIP_REQUIRED', '组织表里没有已启用的「角色 + 部门」归属，无法安全建卡');
    }
    const load = loadOf(roster, this.#allTasks());
    const plan = analyze(text, ownable, { exists: (relative) => this.#exists(relative) });
    const picked = ownable.find((role) => role.id === plan.role)
      ?? selectRole(plan.kind, { ...roster, roles: ownable }, load).role
      ?? ownable[0];
    const ownership = resolveOwnership(roster, picked);
    if (!ownership) throw new ButlerError('OWNERSHIP_REQUIRED', '无法解析角色所属部门');
    return { ownership, role: picked };
  }

  addTask({ title, desc = '', acceptanceCriteria, acceptance, projectId, suggestedRole = null, sourceRequestId = null, sessionId = null, sessionTitle = null, skipAutoDispatch = false, mergedTitles = null } = {}) {
    const criteria = acceptanceCriteria ?? acceptance;
    if (!title || !String(title).trim()) throw new ButlerError('INVALID_TITLE', 'title 不能为空');
    if (!criteria || !String(criteria).trim()) {
      throw new ButlerError('INVALID_ACCEPTANCE', 'acceptance_criteria 不能为空：没有验收标准就无法硬闸门自查');
    }

    const { rules, notes } = parseAcceptance(criteria);
    const rosterForNewTask = readRoster(this.store);
    const ownership = this.#resolveCardOwnership(rosterForNewTask, {
      text: [title, desc, criteria].filter(Boolean).join('\n'),
      suggestedRole,
    }).ownership;
    const created = this.store.withBoard((board) => {
      const project = this.#ensureProject(board, projectId);
      // Task ids are allocated board-wide so `#locate(board, taskId)` is
      // unambiguous even when several projects coexist on one board.
      board.counters = board.counters && typeof board.counters === 'object' ? board.counters : { task: 0 };
      board.counters.task = (board.counters.task ?? 0) + 1;
      project.counters.task += 1;
      const id = `t-${String(board.counters.task).padStart(3, '0')}`;
      const task = {
        id,
        projectId: project.id,
        title: String(title).trim(),
        desc: String(desc ?? ''),
        acceptance: String(criteria),
        ruleCount: rules.length,
        ruleNotes: notes,
        suggestedRole: ownership.roleId,
        roleId: ownership.roleId,
        roleName: ownership.roleName,
        organizationId: ownership.organizationId,
        organizationName: ownership.organizationName,
        sourceRequestId: sourceRequestId ? String(sourceRequestId) : null,
        sessionId: sessionId ? String(sessionId) : null,
        sessionTitle: sessionTitle ? String(sessionTitle) : null,
        status: STATUS.QUEUE,
        workerId: null,
        targetFiles: [],
        attempt: 0,
        rejectCount: 0,
        lastFeedback: null,
        artifact: null,
        gateReport: null,
        submissions: [],
        history: [{ at: nowIso(), from: null, to: STATUS.QUEUE, by: 'router', note: '创建任务卡' }],
        createdAt: nowIso(),
        updatedAt: nowIso(),
      };
      if (Array.isArray(mergedTitles) && mergedTitles.length > 1) {
        task.mergedTitles = mergedTitles.map((item) => String(item));
        task.mergedCount = mergedTitles.length;
      }
      project.tasks[id] = task;
      project.updatedAt = nowIso();
      return this.#publicTask(task);
    });

    this.#log({ type: 'task_added', taskId: created.id, projectId: created.projectId, ruleCount: rules.length });

    // v1.8.0：建卡即自动派发。用户原话是「这个派发改为自动派发，识别什么部门，
    // 就派发给什么部门」——所以这里不再等人点按钮：先按标题/描述/验收判类型，
    // 再从组织表里挑一个能接这个类型的角色，直接 dispatch。
    // 必须放在 withBoard 之后：dispatchTask 自己会再拿一次看板锁，
    // 在锁里调它会等自己超时（board.lock 不是可重入锁）。
    const auto = skipAutoDispatch
      ? { ran: false, reason: 'skipped' }
      : this.#autoDispatchCard({
          taskId: created.id,
          text: [title, desc, criteria].filter(Boolean).join('\n'),
          suggestedRole: ownership.roleId,
        });
    // created 是建卡瞬间的快照。自动派发无论成功还是失败都会改这张卡（成功进 work，
    // 失败钉上 autoDispatchError），所以只要真的尝试过派发就必须重读，
    // 否则调用方拿到的是「status: queue 且没有失败原因」的过期快照。
    const fresh = auto?.ran
      ? this.#publicTask(this.#locate(this.store.readBoard(), created.id).task)
      : created;
    return { ...fresh, autoDispatch: auto, parsedRules: rules, parsedNotes: notes };
  }

  /**
   * 一张卡该派给谁：判类型 → 选角色 → 派发。
   * 任何一步失败都不抛给调用方（建卡本身是成功的），错误写在卡上供 UI 重试。
   */
  #autoDispatchCard({ taskId, text = '', suggestedRole = null }) {
    let settings;
    try {
      settings = readSettings(this.store);
    } catch {
      // 读设置失败时按默认（开）处理：宁可尝试派发一次，也不要让卡永远停在 queue。
      settings = { autoDispatch: true };
    }
    if (settings.autoDispatch === false) return { ran: false, reason: 'disabled' };

    const roster = readRoster(this.store);
    const roles = (roster.roles ?? []).filter((role) => role.enabled !== false && Boolean(resolveOwnership(roster, role)));
    if (roles.length === 0) return { ran: false, reason: 'no-roles' };

    const plan = analyze(text, roles, { exists: (relative) => this.#exists(relative) });
    const wanted = suggestedRole ? String(suggestedRole) : null;
    const role =
      (wanted ? roles.find((item) => item.id === wanted || item.name === wanted) : null) ??
      roles.find((item) => item.id === plan.role) ??
      null;
    if (!role) return { ran: false, reason: 'no-role' };

    try {
      const dispatched = this.dispatchTask({
        taskId,
        workerId: role.id,
        targetFiles: Array.isArray(plan.paths) ? plan.paths : [],
      });
      this.#log({
        type: 'task_auto_dispatched',
        taskId,
        workerId: role.id,
        kind: plan.kind,
        targetFiles: dispatched.task.targetFiles,
      });
      // 自动派发也要有执行体，否则「自动派发」只是自动改了个标签。
      // 这里不 await：建卡是同步契约，申请会话慢且可能失败（失败会写回卡片）。
      void this.#spawnForTask(dispatched.task, { targetFiles: dispatched.task.targetFiles }).catch(() => {});
      return {
        ran: true,
        ok: true,
        workerId: role.id,
        workerName: role.name,
        kind: plan.kind,
        kindLabel: plan.kindLabel,
        targetFiles: dispatched.task.targetFiles,
      };
    } catch (error) {
      const code = error?.code ?? 'AUTO_DISPATCH_FAILED';
      const reason = error?.message ?? String(error);
      this.#log({ type: 'task_auto_dispatch_failed', taskId, workerId: role.id, code, reason });
      // 把失败原因钉在卡上：卡片还在 queue，人可以点「重新派发」，不用猜。
      this.store.withBoard((board) => {
        const { task } = this.#locate(board, taskId);
        task.autoDispatchError = code;
        task.autoDispatchNote = clamp(reason, 200);
        task.updatedAt = nowIso();
      });
      return { ran: true, ok: false, workerId: role.id, code, reason };
    }
  }

  /**
   * 派发（同步部分）：改状态、拿锁、写租约。
   *
   * v2.1.0 起这里多了两样东西：
   *   mandate —— 这张卡允许碰哪些文件（scope），越界在派发时就拒绝；
   *   lease   —— 领活的人必须在 leaseMinutes 内续租，否则续跑 sweep 会回收重派。
   * 真正的执行体由 dispatchTaskSpawned() / #spawnForTask() 负责申请（异步、失败不抛）。
   */
  dispatchTask({ taskId, workerId: rawWorkerId, targetFiles = [], scope = null, mandateHours = DEFAULT_MANDATE_HOURS, force = false } = {}) {
    if (!rawWorkerId || !String(rawWorkerId).trim()) throw new ButlerError('INVALID_WORKER', 'worker_id 不能为空');
    const rosterForDispatch = readRoster(this.store);
    const ownership = resolveOwnership(rosterForDispatch, rawWorkerId);
    if (!ownership) {
      throw new ButlerError(
        'OWNERSHIP_REQUIRED',
        `无法派发给「${String(rawWorkerId)}」：角色未挂接到部门或已停用；请先在组织页配置归属`,
        { roleRef: String(rawWorkerId) },
      );
    }
    const workerId = ownership.roleId;
    const settings = readSettings(this.store);
    const files = (Array.isArray(targetFiles) ? targetFiles : [targetFiles]).filter(Boolean).map(String).map(normalizeRel);
    const mandate = buildMandate({
      scope: scope ?? files,
      requestedBy: String(workerId).trim(),
      sessionId: this.#currentSessionId(),
      hours: mandateHours,
    });
    if (mandate.scoped && files.length) assertMandate(mandate, files, '文件');

    const result = this.store.withBoard((board) => {
      const { project, task } = this.#locate(board, taskId);
      // P0-2 闸门：阻断/退避中的卡不允许被自动重派悄悄绕过。人工修好宿主后
      // 用 force:true 显式解除（面板上就是「强制重派」按钮）。
      if (!force) {
        if (task.spawnBlocked) {
          throw new ButlerError(
            'SPAWN_BLOCKED',
            `${task.id} 的执行体连续失败已被阻断（${task.workerSpawnError ?? '未知错误'}），修好宿主后用 force 重派`,
            { spawnFailCount: task.spawnFailCount ?? 0, workerSpawnNote: task.workerSpawnNote ?? null },
          );
        }
        const notBefore = task.retryNotBefore ? Date.parse(task.retryNotBefore) : 0;
        if (notBefore && Date.now() < notBefore) {
          throw new ButlerError(
            'RETRY_BACKOFF',
            `${task.id} 上一次执行体申请失败，最早 ${task.retryNotBefore} 才能重派（或传 force:true）`,
            { retryNotBefore: task.retryNotBefore },
          );
        }
      } else {
        // 人工放行：解除阻断、跳过退避，但**不清零失败计数**——如果宿主其实没修好，
        // 这次失败应当立刻重新阻断（count 会变 2），而不是再让用户点两次 force。
        // 计数只在真正 spawn 成功时由 #applySpawnOutcome 清零。
        task.spawnBlocked = false;
        task.spawnBlockedAt = null;
        task.retryNotBefore = null;
      }
      assertTargetsFree(board, files, workerId, this.store);
      assertTransition(task.status, STATUS.WORK, task.id);

      task.status = STATUS.WORK;
      task.workerId = String(workerId).trim();
      task.roleId = ownership.roleId;
      task.roleName = ownership.roleName;
      task.organizationId = ownership.organizationId;
      task.organizationName = ownership.organizationName;
      task.suggestedRole = ownership.roleId;
      task.targetFiles = files;
      task.mandate = mandate;
      task.lease = startLease({ owner: task.workerId, minutes: settings.leaseMinutes ?? DEFAULT_LEASE_MINUTES });
      task.workerSession = null;
      task.workerSpawnError = null;
      task.workerAssignError = null;
      task.attempt += 1;
      task.dispatchedAt = nowIso();
      task.updatedAt = nowIso();
      task.history.push({ at: nowIso(), from: STATUS.QUEUE, to: STATUS.WORK, by: task.workerId, note: `第 ${task.attempt} 次派发` });
      project.updatedAt = nowIso();

      const locks = files.map((resource) =>
        acquireLock(board, this.store, {
          resourcePath: resource,
          agentId: task.workerId,
          taskId: task.id,
          ttlMs: this.lockTtlMs,
        }),
      );
      return { task: this.#publicTask(task), locks };
    });

    this.#log({
      type: 'task_dispatched',
      taskId: result.task.id,
      projectId: result.task.projectId,
      workerId: result.task.workerId,
      targetFiles: result.task.targetFiles,
      attempt: result.task.attempt,
      mandateScope: result.task.mandate?.scope ?? [],
    });
    return result;
  }

  /**
   * 派发 + 真的开一个执行体。
   *
   * 为什么要分开：`dispatchTask()` 被自动派发、HTTP、工具三处同步调用；申请会话是
   * 异步且慢的（要建 Session、要投消息）。分开之后，「卡在 work」这件事永远是同步
   * 成功的，执行体申请失败只记录在卡上（workerSpawnError），不会把已经拿到的锁回滚掉。
   */
  async dispatchTaskSpawned(options = {}) {
    const result = this.dispatchTask(options);
    const worker = await this.#spawnForTask(result.task, { spawn: options.spawn, targetFiles: result.task.targetFiles });
    const latest = this.store.readBoard();
    const { task } = this.#locate(latest, result.task.id);
    return { ...result, task: this.#publicTask(task), worker };
  }

  /**
   * 把 retryNotBefore 已到期、因退避/冷却留在队列的卡重新派发。
   *
   * 只处理「曾经申请过执行体失败、带 retryNotBefore」的卡；spawn_blocked 仍留给人工。
   * 串行派发以尊重 maxLiveWorkers：每派出一张重新计算工位，满了就留给下一轮。
   * 角色级冷却中（或探测在途）跳过该角色，不消费对方的冷却窗口。
   */
  async retryCooledTasks({ now = Date.now(), limit = null } = {}) {
    const totals = { checked: 0, redispatched: 0, skipped: 0 };
    const settings = readSettings(this.store);
    if (!settings.spawnWorkers || !settings.autoDispatch || !this.host) return totals;
    const policy = subagentPolicyOf(settings);
    const board = this.store.readBoard();
    const candidates = this.#allTasks(board)
      .filter((task) => {
        if (task.status !== STATUS.QUEUE || task.spawnBlocked) return false;
        // retryNotBefore 是调度承诺本身：宿主离线期间被恢复回队列的卡可能已清掉
        // workerSpawnError（避免旧清理器把重试中的卡当死卡），仍应按时重派。
        if (!task.retryNotBefore) return false;
        const at = Date.parse(task.retryNotBefore);
        return Number.isFinite(at) && at <= now;
      })
      .sort((a, b) => Date.parse(a.retryNotBefore) - Date.parse(b.retryNotBefore) || String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? '')));
    // 启动/宿主离线时没有任何在线父会话可挂载。此时直接等下一轮，不触达宿主、
    // 不把 ASSIGN_FAILED 写回卡片，也不浪费并发探测或累计失败次数。
    if (candidates.length > 0 && !hasAssignableParent(this.host, this, candidates[0])) return totals;
    const max = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : candidates.length;
    const blockedRoles = new Set();
    for (const candidate of candidates) {
      if (totals.checked >= max) break;
      totals.checked += 1;
      const roleRef = candidate.roleId ?? candidate.suggestedRole ?? candidate.lastWorkerId ?? null;
      const ownership = roleRef ? resolveOwnership(readRoster(this.store), roleRef) : null;
      if (!ownership) {
        totals.skipped += 1;
        continue;
      }
      const workerId = ownership.roleId;
      if (blockedRoles.has(workerId)) {
        totals.skipped += 1;
        continue;
      }
      const backoff = this.subagentBackoff.get(this.#roleKey('worker', workerId));
      if (backoff && ((backoff.until ?? 0) > Date.now() || backoff.probeInFlight)) {
        totals.skipped += 1;
        continue;
      }
      const cap = effectiveSpawnCap({
        configuredCap: settings.maxLiveWorkers,
        hostChildLimit: policy.hostChildLimit,
        otherLive: this.#liveManagerCount(),
      });
      if (this.#liveWorkerBreakdown().live.length >= cap) break;
      try {
        const result = await this.dispatchTaskSpawned({
          taskId: candidate.id,
          workerId,
          targetFiles: candidate.targetFiles ?? [],
        });
        const worker = result.worker ?? {};
        if (worker.ok && worker.delivered) {
          totals.redispatched += 1;
          continue;
        }
        if (worker.code === 'HARD_FAILURE_COOLDOWN') {
          // 同角色刚被别处打进冷却：本轮不再碰这个角色，卡已回到队列等下一次到期。
          blockedRoles.add(workerId);
          totals.skipped += 1;
          continue;
        }
        if (['WORKER_CAP', 'DISABLED', 'NO_HOST'].includes(worker.code) && !result.task?.workerSession) {
          // 本地预检未放行时 #applySpawnOutcome 会把卡留在 work；回收这次空占位。
          this.#requeueUndelivered(candidate.id, {
            code: worker.code,
            reason: worker.reason ?? '',
            retryAt: new Date(Date.now() + 30_000).toISOString(),
          });
        }
        totals.skipped += 1;
      } catch (error) {
        totals.skipped += 1;
        if (error?.code === 'HARD_FAILURE_COOLDOWN') blockedRoles.add(workerId);
      }
    }
    return totals;
  }

  /**
   * v2.8.0：把「在 work/review 但根本没有执行体」的卡收回队列。
   *
   * 2.7.x 会把 WORKER_CAP 的卡留在 work，而 retryCooledTasks
   * 只看 queue + retryNotBefore，于是这些卡永远没人回头处理：面板写着「Worker 作业中…」，
   * 实际上没有任何会话在干，只能等租约过期再由管理者回收（而管理者会话本身也要抢同一个
   * 并发名额，很容易一起卡住）。这里做一次性兜底：状态是 work/review、没有 workerSession、
   * 且最近一次申请结论是「工位已满」的卡，统一回队列并写 retryNotBefore，
   * 交给到期重派 sweep 在工位空出来时补派。
   *
   * 只处理这一类明确证据；「有执行体但租约过期」仍归巡查/管理者处置，不在这里抢权；
   * DISABLED / NO_HOST（只记账派发）也不动。
   */
  sweepStrandedWork({ now = Date.now(), limit = 200 } = {}) {
    const board = this.store.readBoard();
    const candidates = this.#allTasks(board)
      .filter((task) => (task.status === STATUS.WORK || task.status === STATUS.REVIEW))
      .filter((task) => !task.workerSession)
      .filter((task) => NOT_STARTED_CODES.includes(String(task.workerSpawnError ?? '')))
      .sort((a, b) => String(a.dispatchedAt ?? a.updatedAt ?? '').localeCompare(String(b.dispatchedAt ?? b.updatedAt ?? '')))
      .slice(0, Math.max(1, Number(limit) || 200));
    if (candidates.length === 0) return { checked: 0, requeued: 0, taskIds: [] };

    const ids = new Set(candidates.map((task) => task.id));
    const requeued = [];
    this.store.withBoard((live) => {
      for (const task of this.#allTasks(live)) {
        if (!ids.has(task.id)) continue;
        if (task.status !== STATUS.WORK && task.status !== STATUS.REVIEW) continue;
        if (task.workerSession) continue;
        if (!NOT_STARTED_CODES.includes(String(task.workerSpawnError ?? ''))) continue;
        const from = task.status;
        const waits = (task.capWaitCount ?? 0) + 1;
        const at = new Date(now + capWaitMs(waits)).toISOString();
        task.capWaitCount = waits;
        task.lastWorkerId = task.workerId ?? task.lastWorkerId ?? task.suggestedRole ?? null;
        task.status = STATUS.QUEUE;
        task.workerId = null;
        task.lease = null;
        task.retryNotBefore = at;
        task.updatedAt = nowIso();
        releaseTaskLocks(live, this.store, task.id);
        task.history.push({
          at: nowIso(),
          from,
          to: STATUS.QUEUE,
          by: 'executor',
          note: `在 ${from} 却没有执行体（${task.workerSpawnError}），收回队列，最早 ${at} 重派`,
        });
        requeued.push({ taskId: task.id, code: task.workerSpawnError, retryNotBefore: at });
      }
    });
    for (const item of requeued) {
      this.#log({ type: 'stranded_requeued', taskId: item.taskId, code: item.code, retryNotBefore: item.retryNotBefore });
    }
    if (requeued.length) {
      this.#log({ type: 'stranded_sweep', checked: candidates.length, requeued: requeued.length });
    }
    return { checked: candidates.length, requeued: requeued.length, taskIds: requeued.map((item) => item.taskId) };
  }

  /**
   * v2.8.1：宿主冷启动后，把「卡上还挂着上一进程执行体」的卡收回队列。
   *
   * 宿主重启会把上一进程里开着的 worker 会话全部带走，但卡上还留着 `workerSession`
   * 与一份**尚未到期**的租约（默认 30 分钟）。这半小时里面板照写「Worker 作业中…」，
   * 而实际不会有人回来交活：`sweepStrandedWork()` 只管没有 workerSession 的空占位，
   * 巡查要等租约过期才能判定失联，管理者再回收一轮——线上实测一次重启就留下 23 张。
   *
   * 只在**换了进程**时调用（lib/index.js 用 host.pid 判断），同进程热重载不动，
   * 避免和仍在跑的执行体抢活。收回后写 60 秒 retryNotBefore 交给到期重派 sweep。
   */
  sweepOrphanWorkers({ now = Date.now(), delayMs = 60_000, limit = 500 } = {}) {
    const board = this.store.readBoard();
    const candidates = this.#allTasks(board)
      .filter((task) => task.status === STATUS.WORK && task.workerSession && !task.spawnBlocked)
      .sort((a, b) => String(a.dispatchedAt ?? a.updatedAt ?? '').localeCompare(String(b.dispatchedAt ?? b.updatedAt ?? '')))
      .slice(0, Math.max(1, Number(limit) || 500));
    if (candidates.length === 0) return { checked: 0, requeued: 0, taskIds: [] };

    const ids = new Set(candidates.map((task) => task.id));
    const at = new Date(now + Math.max(0, Number(delayMs) || 0)).toISOString();
    const requeued = [];
    this.store.withBoard((live) => {
      for (const task of this.#allTasks(live)) {
        if (!ids.has(task.id)) continue;
        if (task.status !== STATUS.WORK || !task.workerSession || task.spawnBlocked) continue;
        const session = task.workerSession;
        const from = task.status;
        task.lastWorkerId = task.workerId ?? task.lastWorkerId ?? task.suggestedRole ?? null;
        task.status = STATUS.QUEUE;
        task.workerId = null;
        task.workerSession = null;
        task.lease = null;
        task.workerSpawnError = null;
        task.retryNotBefore = at;
        task.updatedAt = nowIso();
        releaseTaskLocks(live, this.store, task.id);
        task.history.push({
          at: nowIso(),
          from,
          to: STATUS.QUEUE,
          by: 'executor',
          note: `宿主重启，执行体 ${session} 已不在，收回队列，最早 ${at} 重派`,
        });
        requeued.push({ taskId: task.id, session, retryNotBefore: at });
      }
    });
    for (const item of requeued) {
      this.#log({ type: 'orphan_requeued', taskId: item.taskId, workerSession: item.session, retryNotBefore: item.retryNotBefore });
    }
    if (requeued.length) {
      this.#log({ type: 'orphan_sweep', checked: candidates.length, requeued: requeued.length });
    }
    return { checked: candidates.length, requeued: requeued.length, taskIds: requeued.map((item) => item.taskId) };
  }

  /** 申请执行体并投递派活消息；任何失败都只写回卡片 + journal，不抛。 */
  async #spawnForTask(task, { spawn = true, targetFiles = [] } = {}) {
    const settings = readSettings(this.store);
    const policy = subagentPolicyOf(settings);
    if (spawn === false || !settings.spawnWorkers) {
      return this.#finishSpawn(task, {
        ok: false,
        code: 'DISABLED',
        reason: 'spawnWorkers 已关闭（只记账，不开执行体）',
        delivered: false,
      });
    }
    if (!this.host) {
      return this.#finishSpawn(task, {
        ok: false,
        code: 'NO_HOST',
        reason: '核心没有绑定宿主上下文（独立 MCP 形态只记账）',
        delivered: false,
      });
    }
    const role = task.workerId ?? task.suggestedRole ?? null;
    const gate = this.#beginRoleAttempt('worker', role, policy);
    if (!gate.allowed) {
      return this.#finishSpawn(task, {
        ok: false, code: 'HARD_FAILURE_COOLDOWN', reason: '同角色硬失败冷却中（' + gate.code + '）', delivered: false, invoked: false,
        retryNotBefore: new Date(gate.retryAt).toISOString(), suppressed: true,
      });
    }
    let outcome;
    try {
      outcome = await spawnWorker({
        ctx: this.host,
        core: this,
        task,
        targetFiles,
        // 只把「板子还认领着的」会话计入并发，孤儿会话不该永久占名额（P1-1）
        liveWorkers: this.#liveWorkerBreakdown().live.length,
        // 宿主 active child 名额与 manager 共享：先扣掉活着的 manager，避免把注定被拒的申请打到宿主上
        maxLiveWorkers: effectiveSpawnCap({
          configuredCap: settings.maxLiveWorkers,
          hostChildLimit: policy.hostChildLimit,
          otherLive: this.#liveManagerCount(),
        }),
      });
    } catch (error) {
      outcome = { ok: false, code: 'SPAWN_THREW', reason: String(error?.message ?? error).slice(0, 300), delivered: false, invoked: true };
    }
    this.#settleRoleAttempt('worker', role, gate.probeKey, outcome, policy);
    this.#learnHostCapacity(outcome);

    const handle = outcome?.handle ?? null;
    if (outcome?.ok && outcome.delivered && outcome.sessionId && typeof handle?.dispose === 'function') {
      // 记住 handle：回收/取消/拒绝重做时要真的销毁这个执行体，而不是只擦掉卡片上的 id
      this.workerHandles.set(task.id, { sessionId: outcome.sessionId, dispose: () => handle.dispose() });
    } else if (outcome?.sessionId && !outcome.delivered) {
      // 会话建出来了、派活话没送到：把它销毁，别把并发名额留给一个空转的孤儿
      try {
        if (typeof handle?.dispose === 'function') await handle.dispose();
      } catch {
        /* 销毁失败只影响名额，不影响卡片状态 */
      }
      this.#log({
        type: 'worker_disposed',
        taskId: task.id,
        sessionId: outcome.sessionId,
        reason: `派活消息未送达（${outcome.code ?? 'ASSIGN_FAILED'}）`,
        via: 'handle',
      });
    }
    return this.#finishSpawn(task, outcome);
  }

  /** 把一次申请结果落到卡片与 journal 上（唯一的写回点）。 */
  #finishSpawn(task, outcome = {}) {
    const { handle, ...report } = outcome ?? {};
    void handle;
    const invoked = report.invoked === true;
    const callId = invoked ? 'call-worker-' + randomUUID() : null;
    const attemptedAt = invoked ? nowIso() : null;
    const role = task.workerId ?? task.suggestedRole ?? null;
    let applied = null;
    try {
      applied = this.#applySpawnOutcome(task, report);
    } catch {
      // 卡片已经不在（被并发取消）时不该把派发流程炸掉
    }
    this.#log({
      type: report.ok ? 'task_worker_spawned' : 'task_worker_spawn_failed',
      taskId: task.id,
      workerId: task.workerId,
      sessionId: report.sessionId ?? null,
      delivered: Boolean(report.delivered),
      code: report.code ?? null,
      reason: report.reason ?? null,
      action: applied?.action ?? null,
      blocked: Boolean(applied?.task?.spawnBlocked),
      callId, callType: 'worker', kind: 'worker', role,
      requestId: task.sourceRequestId ?? null, taskIds: [task.id], orderIds: [],
      attemptedAt, invoked, batchId: null, batchSize: 1,
      retryNotBefore: report.retryNotBefore ?? applied?.task?.retryNotBefore ?? null,
    });
    if (hardFailureOf(report) && applied?.task?.retryNotBefore) {
      this.#log({ type: 'subagent_hard_failure', kind: 'worker', callType: 'worker', role, callId, hard: hardFailureOf(report), code: report.code, retryNotBefore: applied.task.retryNotBefore, invoked, taskIds: [task.id], attemptedAt });
    }
    if (applied?.task?.spawnBlocked) {
      this.#log({
        type: 'task_spawn_blocked',
        level: 'error',
        taskId: task.id,
        workerId: task.workerId,
        spawnFailCount: applied.task.spawnFailCount,
        code: report.code ?? null,
      });
    }
    return { ...report, callId, invoked, action: applied?.action ?? null, task: applied?.task ?? null };
  }

  /**
   * 续租：领活的一方（Worker 会话或人）用它告诉看板「我还在这张卡上」。
   *
   * v2.2.0 起校验归属（P1-3）：v2.1.0 谁都能给任意卡续租，于是两张根本没执行体
   * 的卡（t-124/t-125）被无限续命。规矩：
   *   - 卡上有 workerSession 时，只有该会话本人（或人在面板上显式续租）能续；
   *   - 拿不到任何身份（独立 MCP 形态 / 旧宿主没有 initiator）时放行，并记为
   *     `unknown`——这是记账形态，不能因为探测不到身份就把功能锁死；
   *   - 卡上没有 workerSession（只记账派发）时放行。
   */
  heartbeat({ taskId, workerSession = null, agentId = null, human = false, by = null } = {}) {
    const minutes = readSettings(this.store).leaseMinutes ?? DEFAULT_LEASE_MINUTES;
    const actor = heartbeatActor(this.host, { workerSession, agentId, human, by });
    const task = this.store.withBoard((board) => {
      const { task: live } = this.#locate(board, taskId);
      if (live.status !== STATUS.WORK && live.status !== STATUS.REVIEW) {
        throw new ButlerError('ILLEGAL_HEARTBEAT', `只有 work/review 的卡需要续租，这张是 ${live.status}`);
      }
      const owner = live.workerSession ? String(live.workerSession) : null;
      if (owner && actor.id && !actor.human && actor.id !== owner) {
        throw new ButlerError('NOT_LEASE_OWNER', `${taskId} 的执行体是 ${owner}，${actor.id} 不是它的持有者（人可在面板显式续租）`, {
          owner,
          actor: actor.id,
        });
      }
      live.lease = heartbeatLease(live.lease, { minutes });
      live.leaseHeartbeatBy = actor.id ?? 'unknown';
      live.updatedAt = nowIso();
      // v2.9.0：续租同时刷新文件锁。
      // 旧版只续租约不续锁：锁 TTL 固定 10 分钟，跑超过 10 分钟的任务锁就自然过期，
      // 另一张卡可以拿到同一个文件并发改写，而卡上看一切正常。
      // 只刷新「本卡自己持有」的锁（taskId 相同），不碰别人的。
      const lockHolder = live.workerSession ?? live.workerId ?? null;
      const refreshed = [];
      for (const rel of live.targetFiles ?? []) {
        const key = lockKey(rel);
        const entry = board.locks?.[key];
        if (!entry || entry.taskId !== live.id) continue;
        if (lockHolder && entry.agentId !== lockHolder) continue;
        const next = acquireLock(board, this.store, {
          resourcePath: rel,
          agentId: entry.agentId,
          taskId: live.id,
          ttlMs: this.lockTtlMs,
        });
        refreshed.push({ resource: next.resource, expiresAt: next.expiresAt });
      }
      if (refreshed.length) live.locksRefreshedAt = nowIso();
      return { ...this.#publicTask(live), locksRefreshed: refreshed.length };
    });
    this.#log({
      type: 'lease_heartbeat',
      taskId: task.id,
      workerId: task.workerId,
      by: task.leaseHeartbeatBy ?? null,
      expiresAt: task.lease?.expiresAt ?? null,
    });
    return { task };
  }

  /**
   * 续跑（v2.1.0）：把租约过期的卡收回来。
   *
   * 与巡查的区别：巡查只报，这里真的动手——因为租约是**明确声明**（我领了这张卡，
   * 到期前会续），到期不续就不是「可能在长考」，而是「那边已经不在了」。
   * `dryRun:true` 只列出会回收谁，不动板子。
   *
   * v2.2.0 补充（P0-2 / P1-1）：
   *   - 回收前先销毁那个已经没人管的执行体，避免孤儿会话占满并发名额；
   *   - spawn_blocked 的卡不再参与自动循环，转人；
   *   - 重派尊重 retryNotBefore（指数退避），不做「一到点立刻重派」。
   */
  async reclaimStale({ dryRun = false, redispatch = false, taskId: onlyTaskId = null, by = 'watchdog' } = {}) {
    const board = this.store.readBoard();
    const byId = new Map(this.#allTasks(board).map((task) => [task.id, task]));
    const scoped = onlyTaskId ? this.#allTasks(board).filter((task) => task.id === onlyTaskId) : this.#allTasks(board);
    const expired = expiredLeases(scoped, Date.now());
    const skipped = [];
    const stale = [];
    for (const item of expired) {
      const task = byId.get(item.taskId);
      if (task?.spawnBlocked) {
        skipped.push({ taskId: item.taskId, code: 'SPAWN_BLOCKED', reason: '执行体连续失败已阻断，等人工处理' });
        continue;
      }
      stale.push(item);
    }
    if (dryRun) return { dryRun: true, count: stale.length, reclaimed: [], redispatched: [], stale, skipped };

    const reclaimed = [];
    const redispatched = [];
    for (const item of stale) {
      // 执行体已经没人续租了：先真的把它拆掉，再改卡片（P1-1）
      const disposed = await this.#disposeWorker(item.taskId, '租约过期，回收前销毁执行体');

      let outcome = null;
      try {
        outcome = this.store.withBoard((live) => {
          const { task } = this.#locate(live, item.taskId);
          if (task.status !== STATUS.WORK && task.status !== STATUS.REVIEW) return null;
          if (task.spawnBlocked) return null;
          const from = task.status;
          const freed = releaseTaskLocks(live, this.store, task.id);
          task.lastWorkerId = task.workerId ?? null;
          task.status = STATUS.QUEUE;
          task.workerId = null;
          task.workerSession = null;
          task.lease = null;
          task.leaseReclaimedAt = nowIso();
          task.updatedAt = nowIso();
          task.history.push({
            at: nowIso(),
            from,
            to: STATUS.QUEUE,
            by,
            note: `租约过期（${item.expiresAt ?? '未声明'}），回收${disposed.ok ? '并销毁执行体' : ''}，等待重派`,
          });
          return { task: this.#publicTask(task), freedLocks: freed, disposed };
        });
      } catch (error) {
        this.#log({ type: 'lease_reclaim_failed', taskId: item.taskId, code: error?.code ?? 'RECLAIM_FAILED', reason: String(error?.message ?? error).slice(0, 200) });
        continue;
      }
      if (!outcome) continue;
      reclaimed.push(outcome);
      this.#log({
        type: 'lease_reclaimed',
        taskId: outcome.task.id,
        workerId: outcome.task.lastWorkerId ?? null,
        freedLocks: outcome.freedLocks,
        disposed: Boolean(disposed.ok),
        orphanSession: disposed.sessionId ?? null,
      });

      if (!redispatch) continue;
      const workerId = outcome.task.lastWorkerId ?? outcome.task.suggestedRole ?? null;
      if (!workerId) {
        skipped.push({ taskId: outcome.task.id, code: 'NO_WORKER', reason: '没有 lastWorkerId / suggestedRole 可重派' });
        continue;
      }
      const notBefore = outcome.task.retryNotBefore ? Date.parse(outcome.task.retryNotBefore) : 0;
      if (notBefore && Date.now() < notBefore) {
        skipped.push({ taskId: outcome.task.id, code: 'RETRY_BACKOFF', retryNotBefore: outcome.task.retryNotBefore });
        continue;
      }
      try {
        const again = this.dispatchTask({ taskId: outcome.task.id, workerId, targetFiles: outcome.task.targetFiles });
        const worker = await this.#spawnForTask(again.task, { targetFiles: again.task.targetFiles });
        redispatched.push({ ...again, worker });
      } catch (error) {
        redispatched.push({ taskId: outcome.task.id, ok: false, code: error?.code ?? 'REDISPATCH_FAILED' });
      }
    }
    return { dryRun: false, count: stale.length, reclaimed, redispatched, stale, skipped };
  }

  submitArtifact({ taskId, artUrl, summary = '', selfCheckResult = '', self_check_result } = {}) {
    const selfCheck = selfCheckResult ?? self_check_result ?? '';

    const result = this.store.withBoard((board) => {
      const { project, task } = this.#locate(board, taskId);
      if (task.status !== STATUS.WORK && task.status !== STATUS.REVIEW) {
        throw new ButlerError(
          'ILLEGAL_SUBMIT',
          `任务当前是 ${task.status}，只有 work/review 可以提交工件（先 dispatch）`,
        );
      }
      // v2.1.0：工件路径落在授权范围外时**记录**而不是拒绝。
      // 为什么是软的：工件是交付物（报告、截图、导出目录），常常不在这张卡声明要改的
      // 那几个文件里；硬拦会让「交不了货」变成新的卡点。越界写文件这件事在派发时
      // 已经用 target_files + 锁 + scope 硬约束住了，提交这里只负责留痕。
      const rawArt = String(artUrl ?? '').trim();
      let mandateViolation = null;
      if (task.mandate?.scoped && rawArt && !rawArt.startsWith('art://')) {
        const check = checkMandate(task.mandate, [rawArt]);
        if (!check.ok) mandateViolation = check.violations;
      }
      const entry = this.#registerArtifact(board, project, { taskId: task.id, artUrl, summary });
      const { text, size, truncated } = this.#readArtifactEntry(entry);

      const { rules, notes } = parseAcceptance(task.acceptance);
      const gateReport = evaluateRules(rules, {
        text,
        size,
        targetFiles: task.targetFiles,
        root: this.store.root,
        notes,
      });
      gateReport.artifactRef = entry.ref;
      gateReport.truncated = truncated;
      gateReport.evaluatedAt = nowIso();

      const from = task.status;
      task.status = STATUS.REVIEW;
      task.artifact = {
        ref: entry.ref,
        artId: entry.artId,
        summary: clamp(summary, MAX_SUMMARY),
        selfCheck: clamp(selfCheck, MAX_SUMMARY),
        sha256: entry.sha256,
        bytes: entry.bytes,
        submittedAt: nowIso(),
      };
      task.gateReport = gateReport;
      if (mandateViolation) task.mandateWarnings = [...new Set([...(task.mandateWarnings ?? []), ...mandateViolation])];
      task.updatedAt = nowIso();
      task.history.push({ at: nowIso(), from, to: STATUS.REVIEW, by: task.workerId ?? 'worker', note: `提交 ${entry.ref}` });
      task.submissions.push({ ref: entry.ref, at: nowIso(), passed: gateReport.passed });
      project.updatedAt = nowIso();

      // v3：机判只是硬闸门，不再自动放行。所有提交都由直接上游管理者终审；
      // 没有管理者时留在人工队列，Router 不再拥有审批权。
      const reviewOrder = this.#newReviewOrder(board, project, task);

      return {
        task: this.#publicTask(task),
        gateReport,
        autoApproved: false,
        autoClosed: false,
        reviewAssignment: task.reviewAssignment,
        oversight: { id: reviewOrder.id, assigneeRole: reviewOrder.assigneeRole, status: reviewOrder.status },
      };
    });

    this.#log({
      type: 'artifact_submitted',
      taskId: result.task.id,
      projectId: result.task.projectId,
      workerId: result.task.workerId,
      artifact: result.task.artifact?.ref,
      gatePassed: result.gateReport.passed,
      autoApproved: result.autoApproved,
    });

    this.#log({
      type: 'review_assigned',
      taskId: result.task.id,
      orderId: result.oversight.id,
      managerRole: result.oversight.assigneeRole,
      status: result.oversight.status,
    });
    if (result.oversight.assigneeRole) setImmediate(() => { void this.#spawnOversight(result.oversight.id).catch(() => {}); });
    return result;
  }

  /**
   * 审查一张卡。approve 之后默认**立刻关闭**这张卡（status=cancelled + autoClosed），
   * 因为完成的卡留在泳道里会把还在跑的卡挤出视野。要留档就传 keepOpen:true。
   */
  reviewTask({ taskId, status, feedback = '', force = false, keepOpen = false, reviewer = 'router' } = {}) {
    const decision = String(status ?? '').trim().toLowerCase();
    if (!['approve', 'reject'].includes(decision)) {
      throw new ButlerError('INVALID_REVIEW', 'status 只能是 approve 或 reject');
    }

    const result = this.store.withBoard((board) => {
      const { project, task } = this.#locate(board, taskId);
      if (task.status !== STATUS.REVIEW) {
        throw new ButlerError('ILLEGAL_REVIEW', `任务当前是 ${task.status}，只有 review 状态可以审查`);
      }

      if (decision === 'reject') {
        const note = String(feedback ?? '').trim();
        if (!note) {
          throw new ButlerError('FEEDBACK_REQUIRED', '驳回必须提供 feedback 修改意见（否则 Worker 无从下手）');
        }
        assertTransition(task.status, STATUS.QUEUE, task.id);
        const from = task.status;
        task.status = STATUS.QUEUE;
        task.lastFeedback = note;
        task.rejectCount += 1;
        task.workerId = task.workerId ?? null;
        task.updatedAt = nowIso();
        task.history.push({ at: nowIso(), from, to: STATUS.QUEUE, by: reviewer, note: `驳回: ${clamp(note, 200)}` });
        project.updatedAt = nowIso();
        const freed = releaseTaskLocks(board, this.store, task.id);
        if (task.reviewAssignment?.id) {
          const order = (project.oversight ?? []).find((item) => item.id === task.reviewAssignment.id);
          if (order) this.#syncReviewOrder(board, order, { status: 'closed', decision: 'reject', feedback: note, decisionBy: reviewer });
          task.reviewAssignment.status = 'closed';
          task.reviewAssignment.decision = 'reject';
          task.reviewAssignment.feedback = note;
        }
        return { task: this.#publicTask(task), freedLocks: freed, decision };
      }

      const approval = this.#approveTaskInBoard(board, task, { force, keepOpen, reviewer });
      if (task.reviewAssignment?.id) {
        const order = (project.oversight ?? []).find((item) => item.id === task.reviewAssignment.id);
        if (order) this.#syncReviewOrder(board, order, { status: 'closed', decision: 'approve', decisionBy: reviewer, forced: Boolean(force) });
        task.reviewAssignment.status = 'closed';
        task.reviewAssignment.decision = 'approve';
      }
      return {
        task: this.#publicTask(task),
        decision,
        ...approval,
      };
    });

    this.#log({
      type: decision === 'approve' ? 'task_approved' : 'task_rejected',
      taskId: result.task.id,
      projectId: result.task.projectId,
      workerId: result.task.workerId,
      force: Boolean(force),
      reviewer,
      feedback: decision === 'reject' ? clamp(feedback, 500) : undefined,
    });

    if (decision === 'approve' && result.autoClosed) {
      this.#log({ type: 'task_auto_cancelled', taskId: result.task.id, projectId: result.task.projectId, workerId: result.task.workerId });
    }
    if (result.task.reviewAssignment?.id) this.#disposeManager(result.task.reviewAssignment.id);

    // 审查结果落定后这个执行体就没事可做了：驳回要重做（用新执行体），通过则收摊。
    // 不销毁的话它们会以孤儿会话的形式长期占着并发名额（P1-1）。
    if (this.workerHandles.has(result.task.id) || result.task.workerSession) {
      void this
        .#disposeWorker(result.task.id, decision === 'reject' ? '驳回重做，销毁旧执行体' : '审查通过，收摊')
        .catch(() => {});
    }

    // A reject coming from the UI (not from the Router's own tool call) is
    // invisible to the Router unless we park it in the inbox: the card silently
    // reappears in `queue` and the model only notices if it happens to poll.
    if (decision === 'reject' && reviewer === 'ui') {
      const entry = appendFeedback(this.store, {
        taskId: result.task.id,
        workerId: result.task.workerId ?? null,
        feedback: clamp(feedback, 2000),
        attempt: result.task.attempt ?? 1,
      });
      this.#log({ type: 'router_notice', taskId: result.task.id, projectId: result.task.projectId, attempt: entry.attempt });
      result.inboxEntry = entry;
    }
    return result;
  }

  cancelTask({ taskId, reason = '', by = 'router', expectedStatus = null, when = null } = {}) {
    const result = this.store.withBoard((board) => {
      const { project, task } = this.#locate(board, taskId);
      if (isTerminal(task.status)) throw new ButlerError('ALREADY_CLOSED', `任务已处于终态 ${task.status}`);
      // 自动清理在真正的写锁内复核，避免快照后卡被派走/改状态仍被误删。
      if (expectedStatus && task.status !== expectedStatus) {
        throw new ButlerError('CANCEL_GUARD_MISS', `任务状态为 ${task.status}，不再满足取消前置条件 ${expectedStatus}`);
      }
      if (typeof when === 'function' && !when(task)) {
        throw new ButlerError('CANCEL_GUARD_MISS', '任务不再满足取消条件');
      }
      assertTransition(task.status, STATUS.CANCELLED, task.id);
      const from = task.status;
      task.status = STATUS.CANCELLED;
      task.updatedAt = nowIso();
      task.history.push({ at: nowIso(), from, to: STATUS.CANCELLED, by, note: clamp(reason, 200) });
      project.updatedAt = nowIso();
      const freed = releaseTaskLocks(board, this.store, task.id);
      const closedOrders = [];
      for (const order of project.oversight ?? []) {
        if (order.taskId !== task.id || ['closed', 'resolved', 'cancelled'].includes(order.status)) continue;
        order.status = 'closed';
        order.updatedAt = nowIso();
        order.history = [...(order.history ?? []), { at: nowIso(), by, action: 'cancelled', note: clamp(reason, 160) }];
        closedOrders.push(order.id);
      }
      if (task.reviewAssignment) task.reviewAssignment = { ...task.reviewAssignment, status: 'closed' };
      return { task: this.#publicTask(task), freedLocks: freed, closedOrders };
    });
    this.#log({
      type: 'task_cancelled',
      taskId: result.task.id,
      projectId: result.task.projectId,
      reason: clamp(reason, 200),
      by,
      automatic: by === 'auto-cleanup',
    });
    // 卡关掉了，执行体也不该继续跑（P1-1）：best-effort 销毁，不阻塞取消返回。
    if (this.workerHandles.has(result.task.id) || result.task.workerSession) {
      void this.#disposeWorker(result.task.id, `任务取消：${clamp(reason, 60)}`).catch(() => {});
    }
    for (const orderId of result.closedOrders ?? []) this.#disposeManager(orderId);
    return result;
  }

  lockResource({ resourcePath, agentId, ttlMs, taskId = null } = {}) {
    const result = this.store.withBoard((board) => {
      const entry = acquireLock(board, this.store, {
        resourcePath,
        agentId,
        taskId,
        ttlMs: ttlMs ?? this.lockTtlMs,
      });
      return { lock: entry };
    });
    this.#log({ type: 'lock_acquired', resource: result.lock.resource, workerId: result.lock.agentId, taskId: result.lock.taskId });
    return result;
  }

  unlockResource({ resourcePath, agentId } = {}) {
    const result = this.store.withBoard((board) => releaseLock(board, this.store, { resourcePath, agentId }));
    if (result.released) {
      this.#log({ type: 'lock_released', resource: result.resource, workerId: agentId });
    }
    return result;
  }

  releaseWorker({ agentId } = {}) {
    if (!agentId) throw new ButlerError('INVALID_AGENT', 'agent_id 不能为空');
    const released = this.store.withBoard((board) => releaseAgentLocks(board, this.store, agentId));
    this.#log({ type: 'worker_released', workerId: agentId, resources: released });
    return { agentId, released };
  }

  /**
   * v2.9.2：可选分页。`count` 仍是有任务总数（老调用方与测试的语义），
   * `shown` 是本次真正返回的条数——工具层默认只发 40 条，避免 Router 一次把
   * 563 张卡的全字段文本（≈27k token）读进上下文。
   */
  listTasks({ projectId, status, limit = null, offset = 0 } = {}) {
    const board = this.store.readBoard();
    const wanted = status ? String(status).toLowerCase() : null;
    const out = [];
    for (const project of Object.values(board.projects)) {
      if (projectId && project.id !== sanitizeSegment(projectId)) continue;
      for (const task of Object.values(project.tasks ?? {})) {
        if (wanted && task.status !== wanted) continue;
        out.push(this.#publicTask(task));
      }
    }
    out.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
    const total = out.length;
    const start = Math.max(0, Math.min(total, Math.floor(Number(offset) || 0)));
    const take = limit === null || limit === undefined || limit === ''
      ? total
      : Math.max(0, Math.floor(Number(limit) || 0));
    const page = start || take < total ? out.slice(start, start + take) : out;
    const end = start + page.length;
    return {
      tasks: page,
      count: total,
      shown: page.length,
      offset: start,
      truncated: end < total,
      nextOffset: end < total ? end : null,
    };
  }

  readArtifact({ artUrl, maxBytes } = {}) {
    const board = this.store.readBoard();
    const raw = String(artUrl ?? '').trim();
    let entry = null;
    if (raw.startsWith('art://')) {
      const [, rest] = raw.split('art://');
      const [pidRaw, artRaw] = rest.split('/');
      const pid = sanitizeSegment(pidRaw);
      entry = board.projects[pid]?.artifacts?.[sanitizeSegment(artRaw)] ?? null;
    } else {
      const rel = path.relative(this.store.root, this.store.resolveInside(raw)).replace(/\\/g, '/');
      for (const project of Object.values(board.projects)) {
        entry = Object.values(project.artifacts ?? {}).find((item) => item.file === rel) ?? entry;
      }
    }
    if (!entry) throw new ButlerError('ARTIFACT_NOT_FOUND', `找不到工件: ${raw}`);
    const { text, size, truncated } = this.#readArtifactEntry(entry, maxBytes ?? this.maxArtifactBytes);
    return { ref: entry.ref, file: entry.file, bytes: size, truncated, text };
  }

  collectResults({ projectId, maxCharsPerTask = 600 } = {}) {
    const board = this.store.readBoard();
    const project = this.#locateByProject(board, projectId);
    const tasks = Object.values(project.tasks ?? {});
    // 「完成即收桌」把通过后的卡改成 cancelled：它仍然是做完了的活，
    // 统计和收结果都必须按完成算，否则 Router 一 approve 就把结果弄丢了。
    const archived = tasks.filter((task) => task.autoClosed).length;
    const raw = countByStatus(tasks);
    const stats = { ...raw, done: (raw.done ?? 0) + archived, archived };
    pruneLocks(board, this.store);

    const ready = tasks
      .filter((task) => task.status === STATUS.REVIEW || task.status === STATUS.DONE || task.autoClosed)
      .map((task) => ({
        id: task.id,
        title: task.title,
        status: task.status,
        worker: task.workerId,
        attempt: task.attempt,
        artifact: task.artifact?.ref ?? null,
        gatePassed: task.gateReport?.passed ?? null,
        gate: formatGateReport(task.gateReport),
        summary: clamp(task.artifact?.summary ?? '', maxCharsPerTask),
      }))
      .sort((a, b) => String(a.id).localeCompare(String(b.id)));

    const pending = tasks.filter((task) => task.status === STATUS.QUEUE).map((task) => ({ id: task.id, title: task.title }));
    const inWork = tasks.filter((task) => task.status === STATUS.WORK).map((task) => ({ id: task.id, worker: task.workerId }));

    return {
      projectId: project.id,
      stats,
      readyCount: ready.length,
      pendingCount: pending.length,
      inWorkCount: inWork.length,
      results: ready,
      pending,
      inWork,
      locks: listLocks(board),
      sidechannel: sidechannelStats(this.store),
      inbox: inboxSummary(this.store),
      settings: settingsSummary(this.store),
    };
  }

  /** 当前所有文件锁（监督面与测试读取用）。 */
  listLocks() {
    return listLocks(this.store.readBoard());
  }

  /**
   * v2.8.0：按需取一张卡的长文本全文（面板「展开全文」用）。
   *
   * boardSnapshot 为了控制 500ms 轮询的载荷，把工件摘要压到 300 字；驳回意见、
   * 自查结论、说明则原样下发但卡片上放不下。这里单独给一个只读出口，不进轮询。
   */
  taskText({ taskId } = {}) {
    const board = this.store.readBoard();
    const { task } = this.#locate(board, taskId);
    return {
      taskId: task.id,
      desc: task.desc ?? '',
      acceptanceCriteria: task.acceptance ?? '',
      lastFeedback: task.lastFeedback ?? null,
      artifactSummary: task.artifact?.summary ?? null,
      selfCheck: task.artifact?.selfCheck ?? null,
      workerSpawnNote: task.workerSpawnNote ?? null,
    };
  }

  /** v2.9.0：单张卡的完整公开投影（终态卡在轮询里是瘦身行，点开时按需取全文）。 */
  taskDetail({ taskId } = {}) {
    const board = this.store.readBoard();
    const { task } = this.#locate(board, taskId);
    return { task: this.#publicTask(task) };
  }

  /** Everything a kanban needs, in one read. */  boardSnapshot({ projectId } = {}) {
    const board = this.store.readBoard();
    // v2.3.2（B10 · 文档「待确认事项 1」）：这里原来调 pruneLocks(board, store)，
    // 而它会删磁盘上的锁镜像文件并 readdirSync 整个 .locks 目录——也就是说
    // 每 500ms 一次的 GET 在偷偷写文件。只读路径不该有副作用，剪枝改由真正
    // 需要它的写路径承担（acquireLock / assertTargetsFree 内部本来就会调），
    // 另外给巡查留一个显式入口 pruneLockMirrors()，需要时手动扫一次。
    const projects = [];
    for (const project of Object.values(board.projects)) {
      if (projectId && project.id !== sanitizeSegment(projectId)) continue;
      const tasks = Object.values(project.tasks ?? {}).map((task) => (
        // v2.9.0：终态卡只发「列表行」字段。线上 562 张卡里 460+ 张是 done/cancelled，
        // 每张都带 acceptance/desc/mandate/gate/lease/artifact 全文，是 2MB 载荷的主因；
        // 而且它们再也不可能变化（终态），每 500ms 重发一遍纯属浪费。
        // 展开某张终态卡时前端按 /api/task?task_id= 单独取全文。
        isTerminal(task.status) || task.autoClosed ? slimPublicTask(this.#publicTask(task)) : this.#publicTask(task)
      ));
      const lanes = Object.fromEntries(LANES.map((lane) => [lane.key, []]));
      const extras = { cancelled: [] };
      for (const task of tasks) {
        if (lanes[task.status]) lanes[task.status].push(task);
        // v2.8.0：旧版「完成即收桌」留下的 autoClosed 卡状态是 cancelled，但它们确实做完了。
        // 2.7.x 只把它们算进 stats.done，泳道里却永远看不到——顶部写「已完成 143」、
        // 泳道写「已完成 120 条」且那 23 张永远打不开。现在统一归入 done 泳道。
        else if (task.autoClosed) lanes.done.push(task);
        else if (extras[task.status]) extras[task.status].push(task);
      }
      projects.push({
        id: project.id,
        name: project.name ?? project.id,
        updatedAt: project.updatedAt,
        // v2.9.0：已结（resolved/closed/cancelled）监督单不再随每拍下发。线上 351 张里
        // 269 张是 closed，前端从来只渲染未结的那些，却每 500ms 陪跑 500KB。
        oversight: (project.oversight ?? [])
          .filter((order) => !projectId || order.projectId === projectId)
          .filter((order) => !OVERSIGHT_TERMINAL.has(order.status)),
        oversightOpen: (project.oversight ?? []).filter((order) => !OVERSIGHT_TERMINAL.has(order.status)).length,
        // done 含「完成即收桌」的归档卡：它们状态是 cancelled 但确实做完了。
        stats: (() => {
          const raw = countByStatus(tasks);
          const archived = tasks.filter((task) => task.autoClosed).length;
          return { ...raw, done: (raw.done ?? 0) + archived, archived };
        })(),
        lanes,
        cancelled: extras.cancelled,
        workers: [...new Set(tasks.map((task) => task.workerId).filter(Boolean))],
      });
    }
    const allTasks = Object.values(board.projects ?? {}).flatMap((project) => Object.values(project.tasks ?? {}));
    const allOrders = this.#allOversight(board);
    const openOrders = allOrders.filter((order) => !OVERSIGHT_TERMINAL.has(order.status));
    return {
      root: this.store.root,
      baseDir: this.store.base,
      laneDefs: LANES.map((lane) => ({ ...lane, count: 0 })),
      projects,
      locks: listLocks(board),
      inbox: inboxSummary(this.store),
      sidechannel: sidechannelStats(this.store),
      requests: requestsSummary(this.store),
      roster: rosterSummary(this.store, allTasks, allOrders),
      // v2.9.0：只下发未结监督单，已结数量单独给个计数（前端只展示未结）。
      oversight: openOrders,
      oversightCounts: { total: allOrders.length, open: openOrders.length },
      settings: settingsSummary(this.store),
      updatedAt: board.updatedAt,
    };
  }

  /**
   * 归档（P1-4）：把「早就结束」的卡搬出 board.json，避免它无界增长。
   *
   * 只动终态（done/cancelled）且超过 olderThanDays 的卡；搬进
   * `<base>/board-archive.jsonl`（一行一张卡，含项目与关闭原因），board 里删掉。
   * `dryRun:true` 只报数量，不动板子。
   *
   * v2.8.0：加一档「噪声终态卡」——自动清理取消的卡（auto_cleanup_dispatch_failed）
   * 只需 noiseOlderThanDays（默认 1 天）就归档。线上 423 张 cancelled 里有 278 张是
   * 这类卡，而它们全部产生于最近 7 天，7 天阈值等于永远不会归档，board.json 因此
   * 长期停在 3.1MB、每 500ms 轮询都要整读整解析。
   */
  archiveTasks({ projectId = null, olderThanDays = 7, noiseOlderThanDays = 1, dryRun = false, limit = 2000 } = {}) {
    const days = Math.max(1, Number(olderThanDays) || 7);
    const noiseDays = Math.max(1, Number(noiseOlderThanDays) || 1);
    const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
    const noiseCutoff = Date.now() - noiseDays * 24 * 60 * 60 * 1000;
    const cap = Math.max(1, Number(limit) || 2000);
    const isNoise = (task) => task.status === STATUS.CANCELLED
      && !task.autoClosed
      && /^auto_cleanup/.test(String(task.cancelReason ?? ''));
    const picked = [];
    const archiveFile = path.join(this.store.base, 'board-archive.jsonl');
    const result = this.store.withBoard((board) => {
      for (const [pid, project] of Object.entries(board.projects ?? {})) {
        if (projectId && pid !== projectId) continue;
        for (const task of Object.values(project.tasks ?? {})) {
          if (!isTerminal(task.status)) continue;
          const at = Date.parse(task.closedAt ?? task.updatedAt ?? '') || 0;
          if (!at) continue;
          if (at > cutoff && !(isNoise(task) && at <= noiseCutoff)) continue;
          picked.push({ projectId: pid, task });
          if (picked.length >= cap) break;
        }
        if (picked.length >= cap) break;
      }
      if (dryRun) return { dryRun: true, count: picked.length, olderThanDays: days, tasks: picked.map((row) => ({ taskId: row.task.id, projectId: row.projectId, status: row.task.status, closedAt: row.task.closedAt ?? row.task.updatedAt ?? null })) };

      // v2.3.2（C3）：删卡之前先整板备份一份（文档方案 1 的硬要求：
      // 「归档前先备份 board.json 到 board.json.bak-<ts>」）。备份在锁内做，
      // 保证拷到的就是即将被裁掉的那一份。
      const backupFile = picked.length ? this.store.backupBoardFile('archive') : null;
      const lines = picked.map((row) => JSON.stringify({ archivedAt: nowIso(), projectId: row.projectId, task: row.task }));
      if (lines.length) {
        this.store.rotateArchiveIfNeeded(archiveFile);
        fs.appendFileSync(archiveFile, `${lines.join('\n')}\n`, 'utf8');
      }
      for (const row of picked) {
        const project = board.projects?.[row.projectId];
        if (project?.tasks?.[row.task.id]) delete project.tasks[row.task.id];
        if (project) project.updatedAt = nowIso();
      }
      return {
        dryRun: false,
        count: picked.length,
        olderThanDays: days,
        archiveFile,
        backupFile,
        bytes: lines.reduce((n, line) => n + line.length + 1, 0),
        tasks: picked.map((row) => ({ taskId: row.task.id, projectId: row.projectId, status: row.task.status })),
      };
    });
    if (!dryRun && result.count > 0) {
      this.#log({ type: 'board_archived', count: result.count, olderThanDays: days, archiveFile });
    }
    return result;
  }

  /**
   * v2.3.2（C3，文档方案 1）：让归档自动发生。
   *
   * 生产事故的形状：board.json 464KB 里 99% 是终态卡，`archiveTasks()` 早就写好了，
   * 但全代码库只有 `POST /api/archive` 一个调用点——没有任何定时器或阈值触发它。
   * 于是每一次工具调用、每一次 HTTP 请求都要整读+整解析这块板子，成了所有耗时的公共分母。
   *
   * 阈值取文档原文：bytes > 256KB **且** 终态卡 > 50 张（两个条件必须同时成立，
   * 否则小项目会被反复归档，每次归档都要持锁整写一遍）。olderThanDays 默认 7 天。
   */
  archiveIfNeeded({ maxBytes = 256 * 1024, minTerminal = 50, olderThanDays = 7, noiseOlderThanDays = 1, limit = 2000 } = {}) {
    if (this.#archiving) return { skipped: 'busy' };
    const size = boardSizeOf(this.store);
    if (!size) return { skipped: 'no-board' };
    if (size.bytes <= maxBytes || size.terminal <= minTerminal) {
      return { skipped: 'below-threshold', bytes: size.bytes, terminal: size.terminal, maxBytes, minTerminal };
    }
    this.#archiving = true;
    try {
      const result = this.archiveTasks({ olderThanDays, noiseOlderThanDays, limit });
      this.#log({
        type: 'board_archive_auto',
        bytesBefore: size.bytes,
        terminalBefore: size.terminal,
        count: result.count,
        backupFile: result.backupFile ?? null,
      });
      return { ...result, bytesBefore: size.bytes, terminalBefore: size.terminal };
    } finally {
      this.#archiving = false;
    }
  }

  /**
   * v2.8.0：监督单收口与裁剪。
   *
   * 线上 494 张监督单里有 96 张一直没关闭，其中大量单的指派角色（frontend / docs /
   * enterprise.rd.2）在 2.7.0 组织精简后已经不存在，或者绑定的任务早已终态——没有任何人
   * 能把它们处理掉，它们只会一直占着 board.json 与每 500ms 一次的轮询载荷。
   *
   * 这里做两件事，都只动「已经不可能被处理」的单：
   *   1. 孤儿单自动关闭：绑定的任务已终态/不存在，或指派角色在当前组织里已不存在；
   *   2. 已关闭/已解决/已取消且超过 olderThanDays 的单搬进 `oversight-archive.jsonl`，
   *      从 board 里删掉。
   * 仍在处理中的单（unassigned/assigned/open/escalated/human）一律不碰。
   */
  pruneOversight({ olderThanDays = 3, dryRun = false, limit = 2000 } = {}) {
    const days = Math.max(1, Number(olderThanDays) || 3);
    const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
    const cap = Math.max(1, Number(limit) || 2000);
    const CLOSED = new Set(['resolved', 'closed', 'cancelled']);
    const roster = readRoster(this.store);
    const knownRoles = new Set([
      ...(roster.positions ?? []).map((item) => item.id),
      ...(roster.roles ?? []).map((item) => item.id),
    ]);
    const archiveFile = path.join(this.store.base, 'oversight-archive.jsonl');
    const closedOrphans = [];
    const archived = [];

    const scan = (board) => {
      for (const project of Object.values(board.projects ?? {})) {
        if (!Array.isArray(project.oversight)) continue;
        const keep = [];
        for (const order of project.oversight) {
          const task = order.taskId ? project.tasks?.[order.taskId] ?? null : null;
          const orphanReason = CLOSED.has(order.status)
            ? null
            : order.taskId && (!task || isTerminal(task.status))
              ? 'task_closed'
              : order.assigneeRole && knownRoles.size > 0 && !knownRoles.has(order.assigneeRole)
                ? 'orphan_role'
                : null;
          if (orphanReason) {
            order.status = 'closed';
            order.closedAt = nowIso();
            order.closedReason = orphanReason;
            order.updatedAt = nowIso();
            order.history = [...(order.history ?? []), {
              at: nowIso(),
              by: 'auto-prune',
              action: 'closed',
              note: orphanReason === 'task_closed'
                ? `绑定的任务已终态或不存在（${order.taskId}），本单自动关闭`
                : `指派角色 ${order.assigneeRole} 已不在当前组织里，本单自动关闭`,
            }];
            closedOrphans.push({ orderId: order.id, projectId: project.id, reason: orphanReason });
          }
          const at = Date.parse(order.closedAt ?? order.updatedAt ?? order.createdAt ?? '') || 0;
          if (CLOSED.has(order.status) && at && at <= cutoff) {
            if (archived.length < cap) {
              archived.push({ projectId: project.id, order });
              continue;
            }
          }
          keep.push(order);
        }
        project.oversight = keep;
        project.updatedAt = nowIso();
      }
      if (dryRun) {
        return { dryRun: true, closedOrphans, archived: archived.map((row) => row.order.id) };
      }
      if (archived.length) {
        this.store.rotateArchiveIfNeeded(archiveFile);
        fs.appendFileSync(
          archiveFile,
          `${archived.map((row) => JSON.stringify({ archivedAt: nowIso(), projectId: row.projectId, order: row.order })).join('\n')}\n`,
          'utf8',
        );
      }
      return { dryRun: false, closedOrphans, archived: archived.map((row) => row.order.id), archiveFile };
    };

    // dryRun 只读：不能拿 withBoard 去「试跑」——那会把关闭动作真的写进 board，
    // 第二次真正执行时就什么都收不到了。
    const result = dryRun ? scan(this.store.readBoard()) : this.store.withBoard(scan);

    if (!dryRun && (closedOrphans.length || archived.length)) {
      this.#log({
        type: 'oversight_pruned',
        closedOrphans: closedOrphans.length,
        archived: archived.length,
        olderThanDays: days,
      });
    }
    return { ...result, closedOrphans: closedOrphans.length, archived: archived.length };
  }

  readJournal(options) {
    return this.store.readJournal(options);
  }

  /** Worker-side-channel write: returns a receipt, never the message back. */
  logEvent({ taskId, level = 'info', message = '', workerId = null } = {}) {
    if (!taskId) throw new ButlerError('INVALID_TASK', 'logEvent 需要 taskId');
    const board = this.store.readBoard();
    const { task } = this.#locate(board, taskId);
    const receipt = appendEvent(this.store, {
      taskId: task.id,
      level,
      message,
      workerId: workerId ?? task.workerId ?? null,
    });
    return { taskId: task.id, status: task.status, ...receipt };
  }

  /** Worker pulls its own log tail — this output never enters the Router context. */
  workerLogs({ taskId, limit = 20 } = {}) {
    if (!taskId) throw new ButlerError('INVALID_TASK', 'workerLogs 需要 taskId');
    const board = this.store.readBoard();
    const { task } = this.#locate(board, taskId);
    const events = readEvents(this.store, task.id, { limit });
    return {
      taskId: task.id,
      count: events.length,
      events,
      stats: sidechannelStats(this.store),
      note: '这些日志只在这里回显；Router 只看到条数与字符数，不读入正文',
    };
  }

  /** Router acknowledges a rejection notice once it has acted on it. */
  ackFeedback({ taskId } = {}) {
    if (!taskId) throw new ButlerError('INVALID_TASK', 'ackFeedback 需要 taskId');
    const { removed, remaining } = clearFeedback(this.store, String(taskId));
    if (removed) this.#log({ type: 'inbox_ack', taskId: String(taskId) });
    return { taskId: String(taskId), removed, remaining };
  }

  inbox() {
    return inboxSummary(this.store);
  }

  sidechannel() {
    return sidechannelStats(this.store);
  }

  // --------------------------------------------------- 需求收件箱 / 组织（v1.2.0）

  #allTasks(board = null) {
    const live = board ?? this.store.readBoard();
    const rows = [];
    for (const project of Object.values(live.projects ?? {})) {
      for (const task of Object.values(project.tasks ?? {})) rows.push(task);
    }
    return rows;
  }

  /** 相对工作区根的存在性判断；越界路径一律视为不存在。 */
  #exists(relative) {
    try {
      const abs = path.resolve(this.store.root, String(relative ?? ''));
      const rel = path.relative(this.store.root, abs);
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return false;
      return fs.existsSync(abs);
    } catch {
      return false;
    }
  }

  /** 把一段需求正文压成一张卡的标题：首行、去编号、截 48 字。 */
  #titleOf(text) {
    const line = String(text ?? '')
      .split('\n')
      .map((row) => row.trim())
      .find(Boolean) ?? '';
    const cleaned = line.replace(/^\s*(?:\d{1,2}[.、)]|[-*•])\s*/, '').trim();
    if (!cleaned) return '未命名需求';
    return cleaned.length > 48 ? `${cleaned.slice(0, 48)}…` : cleaned;
  }

  /** 只读分析：类型 / 路径 / 建议验收 / 拆解 / 角色，并预先算好要建的卡。 */
  #planFor(request) {
    const roster = readRoster(this.store);
    // 只让「已启用 + 可派单 + 挂接到部门」的角色参与拆解；无归属角色不建卡。
    const enabled = roster.roles.filter((role) => role.enabled !== false && Boolean(resolveOwnership(roster, role)));
    const load = loadOf(roster, this.#allTasks());
    const plan = analyze(request.text, enabled, { exists: (relative) => this.#exists(relative) });
    // `analyze` 只给角色 id（纯函数不持有组织对象）；这里解析回角色对象，
    // 若 kind 无专职角色则按负载回落。
    const roleId = plan.role ?? selectRole(plan.kind, roster, load).role?.id ?? null;
    const role = enabled.find((item) => item.id === roleId) ?? null;
    const titles = plan.subtasks.length >= 2 ? plan.subtasks : [request.text];
    const cards = titles.map((raw) => ({
      title: this.#titleOf(raw),
      desc: `来自需求 ${request.id}（${plan.kindLabel}）${plan.paths.length ? ` · 相关文件 ${plan.paths.join(', ')}` : ''}`,
      acceptance_criteria: plan.acceptance,
      suggestedRole: role?.id ?? null,
    }));
    const ownership = role ? resolveOwnership(roster, role) : null;
    // 契约：plan.role 始终是「角色 id 字符串」（与 ingest.analyze 一致），
    // 组织对象另放 plan.roleDetail，避免调用方一会儿拿 id 一会儿拿对象。
    return {
      ...plan,
      role: role?.id ?? null,
      roleName: role?.name ?? null,
      organizationId: ownership?.organizationId ?? null,
      organizationName: ownership?.organizationName ?? null,
      roleDetail: role,
      cards,
    };
  }

  /**
   * 记录一条用户需求（由宿主 `agent/inbox/inserted` 事件驱动）。
   * 纯过滤 + 落盘，不做解析，不拿 board 锁。
   */
  /** 会话挖掘的节流状态（`.dsh-butler/scan.json`），读失败一律回默认值。 */
  scanState() {
    const file = path.join(this.store.base, 'scan.json');
    try {
      return { lastScanAt: null, scanned: 0, added: 0, ...JSON.parse(fs.readFileSync(file, 'utf8')) };
    } catch {
      return { lastScanAt: null, scanned: 0, added: 0 };
    }
  }

  /** 记下这次挖掘，供启动时限频判断。 */
  #writeScanState(patch) {
    const file = path.join(this.store.base, 'scan.json');
    const next = { ...this.scanState(), ...patch };
    this.store.ensureLayout();
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(next, null, 2), 'utf8');
    fs.renameSync(`${file}.tmp`, file);
    return next;
  }

  /**
   * 跨会话挖掘需求：扫描 DSH 的会话存档，把**用户真提过的需求**收进需求收件箱。
   * 只读会话文件，不碰 board；`persist:false` 时只预览不落盘。
   */
  scanSessions({ maxSessions = 8, hours = null, workspace = null, minChars = 10, persist = true, limit = 20 } = {}) {
    const startedAt = Date.now();
    const shaped = this.#scanParams({ maxSessions, hours, workspace, minChars, persist, limit });
    const mining = scanSessionArchives(shaped.params);
    return this.#fileMining(mining, shaped, startedAt);
  }

  /**
   * v2.3.2（C6 · 文档方案 6）：把「解压 + 提取」整段挪到 worker 线程。
   *
   * 主线程只负责入箱（appendRequest 要保证顺序与去重，不能跨线程写）。worker 起不来
   * （受限 sandbox、非 Node 运行时、worker_threads 被禁）就退回同步路径——功能一样，
   * 只是那一次会阻塞事件循环，等价于改动前的行为。
   */
  async scanSessionsAsync(options = {}) {
    const startedAt = Date.now();
    const shaped = this.#scanParams(options);
    let mining = null;
    try {
      const { Worker } = await import('node:worker_threads');
      mining = await new Promise((resolve, reject) => {
        const worker = new Worker(new URL('./scan-worker.js', import.meta.url), {
          workerData: shaped.params,
        });
        const timer = setTimeout(() => {
          try {
            worker.terminate();
          } catch {
            /* already gone */
          }
          reject(new Error('SCAN_TIMEOUT'));
        }, 120000);
        if (typeof timer.unref === 'function') timer.unref();
        worker.once('message', (message) => {
          clearTimeout(timer);
          Promise.resolve(worker.terminate()).catch(() => {});
          if (message?.ok) resolve(message.mining);
          else reject(new Error(String(message?.error ?? 'SCAN_FAILED')));
        });
        worker.once('error', (error) => {
          clearTimeout(timer);
          reject(error);
        });
      });
    } catch (error) {
      // worker 不可用：不阻断、不报错给用户，只是这次走同步。
      this.#log({ type: 'scan_worker_fallback', reason: String(error?.message || error) });
      return this.scanSessions(options);
    }
    return this.#fileMining(mining, shaped, startedAt);
  }

  /** 把 scanSessions 的入参收敛成「挖参数 + 落盘参数」两部分，两处共用。 */
  #scanParams({ maxSessions = 8, hours = null, workspace = null, minChars = 10, persist = true, limit = 20 } = {}) {
    const root = sessionsRoot();
    const params = {
      root,
      workspace,
      maxSessions: Math.max(1, Math.min(40, Number(maxSessions) || 8)),
      sinceHours: hours === null ? null : Number(hours),
      minChars: Math.max(4, Number(minChars) || 10),
      // 聊天机器人的会话不进挖掘：那些话由机器人自己回，搬进来看板只会多出无人认领的卡。
      includeIm: Boolean(readSettings(this.store).captureIm),
    };
    return { params, root, persist: Boolean(persist), limit: Math.max(1, Math.min(200, Number(limit) || 20)) };
  }

  /** 候选入箱 + 记账 + 汇总（同步/异步两条路共用）。 */
  #fileMining(mining, { root, persist, limit }, startedAt = Date.now()) {
    const candidates = mining.candidates.slice(0, Math.max(1, Math.min(200, Number(limit) || 20)));
    const added = [];
    const skipped = [];
    let autoAdded = [];
    if (persist) {
      for (const candidate of candidates) {
        const result = appendRequest(this.store, {
          text: candidate.text,
          sessionId: candidate.sessionId,
          sessionTitle: candidate.sessionTitle,
          source: 'session',
          at: candidate.at ? new Date(candidate.at).toISOString() : nowIso(),
          dedupeWindowMs: Number.POSITIVE_INFINITY,
          activeSession: Boolean(candidate.activeSession),
          inProgress: Boolean(candidate.inProgress),
        });
        if (result.entry && !result.duplicate) added.push(result.entry);
        else skipped.push({ text: candidate.text.slice(0, 60), reason: 'duplicate' });
      }
      if (added.length > 0) {
        this.#log({
          type: 'session_scanned',
          sessions: mining.scanned,
          candidates: mining.candidates.length,
          added: added.length,
        });
        // 挖出来的活也走同一条流水线：进箱即拆卡派角色，否则「收集了还得人再点」。
        autoAdded = added.map((entry) => this.#autoIngest(entry)).filter(Boolean);
      }
      this.#writeScanState({
        lastScanAt: nowIso(),
        scanned: mining.scanned,
        added: added.length,
        sessionsScanned: mining.stats.sessions,
      });
    }
    return {
      ok: true,
      root,
      persist,
      elapsedMs: Date.now() - startedAt,
      scanned: mining.scanned,
      failed: mining.failed,
      sessions: mining.sessions,
      candidates: mining.candidates.length,
      added: added.length,
      addedRequests: added.map((entry) => entry.id),
      autoIngested: autoAdded.filter((item) => item.ran && !item.failed).length,
      autoDispatched: autoAdded.reduce((sum, item) => sum + (item.dispatched ?? []).filter((d) => d.ok).length, 0),
      skipped: skipped.length,
      open: requestsSummary(this.store).count,
      hint:
        mining.candidates === 0
          ? `在 ${root} 下没找到可用的历史需求；确认会话目录存在，或把 maxSessions 调大`
          : `扫了 ${mining.scanned} 个会话，发现 ${mining.candidates.length} 条候选，入箱 ${added.length} 条`,
    };
  }

  captureRequest({ text, message, sessionId = null, sessionTitle = null, agentId = null, source = 'inbox' } = {}) {
    const body = String(text ?? (message ? textOf(message) : '') ?? '');
    // 聊天机器人（QQ/IM）有自己的会话与回复通道：它的需求由那个会话直接答，
    // 搬进收件箱只会变成没人认领的卡。默认不进，captureIm 打开才收。
    const im = message ? imSourceOf(message) : null;
    const allowIm = im ? Boolean(readSettings(this.store).captureIm) : false;
    if (message && shouldCapture(message) === false && !allowIm) {
      if (im) {
        return { captured: false, duplicate: false, reason: 'im-direct', im, open: requestsSummary(this.store).count };
      }
      // v2.0.0 Fast_Path：把「闲聊/寒暄/纯指令」与「被规则挡掉」分开，
      // 人才能确认系统是故意没接活，而不是漏了。
      const verdict = classify(message);
      return { captured: false, duplicate: false, reason: verdict.kind === 'chitchat' ? 'chitchat' : 'filtered', detail: verdict.reason, open: requestsSummary(this.store).count };
    }
    if (!body.trim()) {
      return { captured: false, duplicate: false, reason: 'empty', open: requestsSummary(this.store).count };
    }
    const { entry, duplicate, total } = appendRequest(this.store, {
      text: body,
      sessionId,
      sessionTitle,
      agentId,
      source,
      activeSession: true,
      // 事件链路抓到的是「此刻正在说的话」，本身就是进行中的活；
      // 手动粘贴/工具兜底同样算在推进，不必区分。
      inProgress: true,
    });
    const captured = Boolean(entry) && !duplicate;
    if (captured) {
      this.#log({ type: 'request_captured', requestId: entry.id, chars: entry.chars, source });
    }
    // v1.7.0：进箱即拆卡派发（autoIngest 默认开）。用户原话是「就算收集了也没有自动
    // 拆解派发」——收了还要人再点一次，等于把手工活往后挪一步。这里直接跑完。
    const auto = captured ? this.#autoIngest(entry) : null;
    // 注意：这里必须重新数一遍「待拆解」，不能用 appendRequest 返回的 total——
    // total 是台账总条数，而且是在自动拆卡之前取的。自动拆卡已经把这条消费掉了，
    // 回执还写「待拆解 1 条」会让调用方以为箱里还有活（tools.test 就是这么发现的）。
    return { captured, duplicate, entry, total, open: requestsSummary(this.store).count, auto };
  }

  /**
   * 需求 → 卡片 → 派给角色 的一条龙。任何一步失败都不抛给调用方：
   * 卡片没建成就留着需求在收件箱里等人工，日志记 `request_auto_failed` 说明原因。
   */
  #autoIngest(entry) {
    if (!entry?.id) return { ran: false, reason: 'no-entry' };
    if (!readSettings(this.store).autoIngest) return { ran: false, reason: 'disabled' };
    try {
      const result = this.ingestRequest({ requestId: entry.id, autoDispatch: true });
      const okDispatches = result.dispatched.filter((item) => item.ok);
      const failedDispatches = result.dispatched.filter((item) => !item.ok);
      this.#log({
        type: 'request_auto_ingested',
        requestId: entry.id,
        taskIds: result.tasks.map((task) => task.id),
        dispatched: okDispatches.length,
        roles: okDispatches.map((item) => item.workerId),
      });
      if (failedDispatches.length > 0) {
        this.#log({
          type: 'request_auto_failed',
          requestId: entry.id,
          stage: 'dispatch',
          code: failedDispatches[0].code ?? 'DISPATCH_FAILED',
          reason: failedDispatches.map((item) => `${item.taskId}:${item.code ?? 'FAILED'}`).join('; '),
          taskIds: failedDispatches.map((item) => item.taskId),
        });
      }
      return {
        ran: true,
        requestId: entry.id,
        taskIds: result.tasks.map((task) => task.id),
        count: result.count,
        dispatched: result.dispatched,
      };
    } catch (error) {
      this.#log({
        type: 'request_auto_failed',
        requestId: entry.id,
        code: error?.code ?? 'FAILED',
        reason: error?.message,
      });
      return { ran: true, failed: true, requestId: entry.id, code: error?.code ?? 'FAILED', reason: error?.message };
    }
  }

  /** 收件箱（默认全部，按状态可筛）。 */
  requests({ status } = {}) {
    const currentSessionId = this.#currentSessionId();
    const rows = listRequests(this.store, { status }).map((row) => decorateRequest(row, { currentSessionId }));
    return { requests: rows, count: rows.length, currentSessionId, summary: requestsSummary(this.store) };
  }

  /** 只读预览：这条需求会被拆成什么。 */
  analyzeRequest({ requestId } = {}) {
    const found = findRequest(this.store, requestId);
    if (!found) throw new ButlerError('REQUEST_NOT_FOUND', `需求不存在: ${String(requestId ?? '')}`);
    const request = decorateRequest(found, { currentSessionId: this.#currentSessionId() });
    return { request, plan: this.#planFor(request) };
  }

  /**
   * 拆解并建卡：需求台账 → 若干张 queue 状态的任务卡（不自动派发）。
   * 可传入 tasks 覆盖自动拆解结果（UI 允许用户改标题/验收后提交）。
   */
  ingestRequest(options = {}) {
    // 手动拆解、进箱即拆、定时清理共用同一把收件箱锁和同一个幂等入口。
    return withRequestLock(this.store, () => this.#ingestRequestLocked(options));
  }

  #ingestRequestLocked({ requestId, projectId, tasks, autoDispatch = false, sessionId = null, sessionTitle = null } = {}) {
    const request = findRequest(this.store, requestId);
    if (!request) throw new ButlerError('REQUEST_NOT_FOUND', `需求不存在: ${String(requestId ?? '')}`);
    if (request.status === 'ingested') throw new ButlerError('ALREADY_INGESTED', `需求 ${request.id} 已经拆解过`);
    if (request.status === 'ignored') throw new ButlerError('REQUEST_CLOSED', `需求 ${request.id} 已被忽略`);

    // 崩溃恢复：上次已经建了卡，却在把需求标成 ingested 之前中断。复用已有卡，
    // 只补齐需求台账，不再建一套卡 / 再派一次工。
    const existing = this.#allTasks().filter((task) => task.sourceRequestId === request.id);
    if (existing.length > 0) {
      const updated = updateRequest(this.store, request.id, {
        status: 'ingested',
        ingestedAt: request.ingestedAt ?? nowIso(),
        kind: request.kind ?? null,
        role: request.role ?? null,
        taskIds: existing.map((task) => task.id),
        cleanupPendingAt: null,
        cleanupDueAt: null,
      });
      this.#log({
        type: 'request_reconciled',
        requestId: request.id,
        taskIds: existing.map((task) => task.id),
      });
      const finalTasks = existing.map((task) => this.#publicTask(task));
      const dispatched = finalTasks.map((task) => (task.workerId
        ? { taskId: task.id, ok: true, workerId: task.workerId, target: 'existing' }
        : { taskId: task.id, ok: false, code: 'NOT_DISPATCHED', reason: '复用已有卡，未重复派发' }));
      return {
        request: updated,
        plan: {
          kind: updated.kind ?? 'code',
          kindLabel: '',
          paths: finalTasks.flatMap((task) => task.targetFiles ?? []),
          role: updated.role ?? null,
          roleName: '',
        },
        tasks: finalTasks,
        count: finalTasks.length,
        dispatched,
        reused: true,
      };
    }

    const plan = this.#planFor(request);
    // 会话可被调用方覆盖（面板上「派回这条会话」），默认用需求入箱时记下的那条。
    // 会话只用于溯源/面板定位，不再冒充 workerId 进入派发。
    const bindSessionId = sessionId ?? request.sessionId ?? null;
    const bindSessionTitle = sessionTitle ?? request.sessionTitle ?? null;
    const specs = Array.isArray(tasks) && tasks.length > 0
      ? tasks.map((item) => ({
          title: item.title ?? this.#titleOf(item.desc ?? request.text),
          desc: item.desc ?? '',
          acceptance_criteria: item.acceptance_criteria ?? item.acceptanceCriteria ?? plan.acceptance,
          suggestedRole: item.suggestedRole ?? item.suggested_role ?? plan.role ?? null,
        }))
      : plan.cards;

    // 整封需求先做完整预检：任何一项失败都不写卡、不动 request.status，避免留下半套卡。
    const settings = readSettings(this.store);
    const maxCards = Math.max(1, Math.min(20, Number(settings.maxCardsPerRequest) || 20));
    if (specs.length > maxCards) {
      throw new ButlerError(
        'TOO_MANY_CARDS',
        `这封需求拆出 ${specs.length} 张卡，超过上限 ${maxCards}；请手动缩小范围或分批拆解（不建卡，需求保留在收件箱）`,
        { count: specs.length, maxCards },
      );
    }
    const rosterForIngest = readRoster(this.store);
    for (const [index, spec] of specs.entries()) {
      const title = String(spec.title ?? '').trim();
      const criteria = String(spec.acceptance_criteria ?? '').trim();
      if (!title) throw new ButlerError('EMPTY_TITLE', `第 ${index + 1} 张卡缺少标题；未建卡`);
      if (!criteria) throw new ButlerError('EMPTY_ACCEPTANCE', `第 ${index + 1} 张卡「${title}」缺少验收标准；未建卡`);
      let resolved;
      try {
        resolved = this.#resolveCardOwnership(rosterForIngest, {
          text: [title, spec.desc, criteria].filter(Boolean).join('\n'),
          suggestedRole: spec.suggestedRole,
        });
      } catch (error) {
        throw new ButlerError(
          'OWNERSHIP_REQUIRED',
          `第 ${index + 1} 张卡「${title}」无法归属到部门：${error?.message ?? '角色未挂接部门'}；未建任何卡`,
          { index, roleRef: spec.suggestedRole ?? null },
        );
      }
      spec.suggestedRole = resolved.ownership.roleId;
    }

    // 入口收口：同一需求、同一角色、同一交付物的碎片才合卡；验收规则取并集。
    // 独立交付锚点不同，保持各自成卡、并行派发；关掉开关即恢复原样。
    const coalesced = coalesceDeliveryCards(specs, {
      enabled: subagentPolicyOf(settings).coalesceFragments,
      requestId: request.id,
    });
    const finalSpecs = coalesced.cards;

    const created = [];
    for (const spec of finalSpecs) {
      created.push(this.addTask({
        title: spec.title,
        desc: spec.desc,
        acceptanceCriteria: spec.acceptance_criteria,
        projectId,
        suggestedRole: spec.suggestedRole,
        sourceRequestId: request.id,
        sessionId: bindSessionId,
        sessionTitle: bindSessionTitle,
        mergedTitles: spec.mergedTitles ?? null,
      }));
    }
    if (coalesced.merged > 0) {
      this.#log({
        type: 'request_coalesced', requestId: request.id, originalCount: coalesced.originalCount,
        retainedCount: finalSpecs.length, mergedCount: coalesced.merged, journal: coalesced.journal,
      });
    }

    // v1.8.0：派发已经由 addTask 里的自动派发做掉了（识别类型 → 选部门 → dispatch），
    // 这里只负责把结果翻译成 `dispatched` 回执。只有一种情况需要自己派：
    // 组织表里 autoDispatch 被关了，但调用方明确要求 autoDispatch:true。
    // 那时 addTask 会返回 autoDispatch.reason === 'disabled'，我们补一次显式派发。
    const dispatched = [];
    for (const task of created) {
      const auto = task.autoDispatch ?? null;
      if (auto?.ran && auto.ok) {
        dispatched.push({ taskId: task.id, ok: true, workerId: auto.workerId, target: 'role' });
        continue;
      }
      if (auto?.ran && auto.ok === false) {
        dispatched.push({ taskId: task.id, ok: false, code: auto.code ?? 'FAILED', reason: auto.reason });
        continue;
      }
      if (!autoDispatch) {
        dispatched.push({ taskId: task.id, ok: false, code: 'NOT_DISPATCHED', reason: 'autoDispatch 已关，卡片留在待处理' });
        continue;
      }
      // 兜底：自动派发被关，但调用方要求派 —— 按建议角色/计划角色/会话派一次。
      const role = task.roleId || task.suggestedRole || null;
      if (!role) {
        dispatched.push({ taskId: task.id, ok: false, code: 'OWNERSHIP_REQUIRED' });
        continue;
      }
      try {
        this.dispatchTask({ taskId: task.id, workerId: role, targetFiles: plan.paths ?? [] });
        dispatched.push({ taskId: task.id, ok: true, workerId: role, target: 'role' });
      } catch (error) {
        dispatched.push({ taskId: task.id, ok: false, code: error?.code ?? 'FAILED', reason: error?.message });
      }
    }

    const updated = updateRequest(this.store, request.id, {
      status: 'ingested',
      ingestedAt: nowIso(),
      kind: plan.kind,
      role: plan.role ?? null,
      taskIds: created.map((task) => task.id),
      cleanupPendingAt: null,
      cleanupDueAt: null,
    });
    this.#log({ type: 'request_ingested', requestId: request.id, kind: plan.kind, taskIds: created.map((task) => task.id), originalCount: coalesced.originalCount, coalescedCount: coalesced.merged });

    // `created` 是派发前的快照；autoDispatch 后卡片已在 work 状态，
    // 直接回给调用方会让 UI 停在「待处理」直到下一次轮询。这里补上派发后的真实状态。
    const finalTasks = created.map((task) => {
      const outcome = dispatched.find((item) => item.taskId === task.id);
      if (!outcome?.ok) return task;
      return { ...task, status: 'work', workerId: outcome.workerId };
    });

    return {
      request: updated,
      plan: { kind: plan.kind, kindLabel: plan.kindLabel, paths: plan.paths, role: plan.role ?? null, roleName: plan.roleName },
      tasks: finalTasks,
      count: created.length,
      dispatched,
      coalesced: { originalCount: coalesced.originalCount, mergedCount: coalesced.merged, journal: coalesced.journal },
    };
  }

  /**
   * 巡查所有 open 需求：会话有活的自动拆解派发，没有活的累计 5 分钟清理。
   * 定时器与验证脚本共用此入口；每次运行结果都写 journal。
   */
  sweepBacklog(options = {}) {
    return sweepBacklogQueue({
      store: this.store,
      core: this,
      now: options.now ?? (() => Date.now()),
      lockTimeoutMs: options.lockTimeoutMs ?? 3000,
      batchLimit: options.batchLimit,
      // 仅供测试/复现注入清理失败；生产默认仍直接走 backlog 的 updateRequest。
      executeCleanup: options.executeCleanup,
      // 清理记录是验收审计，写盘失败必须暴露给轮次调用方；不能像诊断日志一样吞掉。
      logEvent: (event) => this.store.journalStrict(event),
    });
  }

  /**
   * 清理任务板上已有明确派发失败证据的待处理卡。
   * 与收件箱巡查分开计数、分别限批；真正删除仍走 cancelTask。
   */
  sweepFailedQueueTasks(options = {}) {
    return sweepQueueTasks({
      store: this.store,
      core: this,
      now: options.now ?? (() => Date.now()),
      batchLimit: options.batchLimit,
      executeTaskCleanup: options.executeTaskCleanup,
      logEvent: (event) => this.store.journalStrict(event),
    });
  }

  /** 忽略一条需求（不建卡）。 */
  ignoreRequest({ requestId, reason = '' } = {}) {
    const request = findRequest(this.store, requestId);
    if (!request) throw new ButlerError('REQUEST_NOT_FOUND', `需求不存在: ${String(requestId ?? '')}`);
    if (request.status === 'ingested') throw new ButlerError('ALREADY_INGESTED', `需求 ${request.id} 已经拆解过，不能忽略`);
    if (request.status === 'ignored') return { request, summary: requestsSummary(this.store) };
    const updated = updateRequest(this.store, request.id, { status: 'ignored', ignoredAt: nowIso(), reason: String(reason ?? '') });
    this.#log({ type: 'request_ignored', requestId: request.id, reason: String(reason ?? '') });
    return { request: updated, summary: requestsSummary(this.store) };
  }

  /** 组织结构 + 各角色负载。 */
  roster() {
    return rosterSummary(this.store, this.#allTasks(), this.#allOversight());
  }

  applyOrgTemplate({ templateId } = {}) {
    const result = applyTemplate(this.store, templateId);
    this.#log({ type: 'org_template_applied', templateId: result.templateId });
    return result;
  }

  /**
   * 单角色的「工作实况」：在制/待查/完工的卡、闸门战绩、旁路思考日志、时间线。
   * 数据全部来自已有台账（board / journal / sidechannel），不新增写路径。
   */
  /**
   * 自查自检（只读）：把「这张卡能不能收」逐条列清楚。
   * Router 收活前跑一次，Worker 提交前也能拿它自证——不让「看着差不多」蒙过去。
   */
  selfCheck({ taskId } = {}) {
    const board = this.store.readBoard();
    const { project, task } = this.#locate(board, taskId);
    const { rules, notes } = parseAcceptance(task.acceptance ?? '');
    const inReview = task.status === STATUS.REVIEW || task.status === STATUS.DONE;
    const items = [];
    const add = (key, label, ok, required, detail = '') => {
      items.push({ key, label, ok: Boolean(ok), required: Boolean(required), detail });
    };
    add('acceptance', '验收标准已写', String(task.acceptance ?? '').trim().length > 0, true, clamp(task.acceptance, 100));
    add(
      'machine',
      '存在可机判规则',
      rules.length > 0,
      true,
      rules.length > 0
        ? `规则 ${rules.length} 条${notes.length > 0 ? `，另有 ${notes.length} 行仅作备注` : ''}`
        : '零规则时闸门形同虚设，只能 force 人工通过',
    );
    add('worker', '已派发执行者', Boolean(task.workerId), false, task.workerId ? `@${task.workerId}` : '仍在队列，未派发');
    add(
      'files',
      '目标文件已声明',
      (task.targetFiles ?? []).length > 0,
      false,
      (task.targetFiles ?? []).join(', ') || '未声明目标文件（锁不住并发）',
    );
    add('artifact', '已提交工件', Boolean(task.artifact?.ref), inReview, task.artifact?.ref ?? '尚未提交');
    add(
      'gate',
      '硬闸门通过',
      task.gateReport?.passed === true,
      inReview,
      task.gateReport ? formatGateReport(task.gateReport) : '尚未跑闸门',
    );
    const blocking = items.filter((item) => item.required && !item.ok);
    const warned = items.filter((item) => !item.required && !item.ok);
    return {
      taskId: task.id,
      projectId: project.id,
      status: task.status,
      passed: blocking.length === 0,
      okCount: items.filter((item) => item.ok).length,
      total: items.length,
      items,
      blocking: blocking.map((item) => item.key),
      warnings: warned.map((item) => item.key),
      verdict: blocking.length === 0 ? '自查通过' : `自查未通过：${blocking.map((item) => item.label).join('、')}`,
    };
  }

  /** 管理者终审：只有监督单绑定的 manager 会话可调用，且不能 force。 */
  async managerDecision({ orderId = null, assignmentId = null, decision: rawDecision, feedback = '', actorSessionId = null } = {}) {
    const id = String(orderId ?? assignmentId ?? '').trim();
    const decision = String(rawDecision ?? '').trim().toLowerCase();
    if (!id) throw new ButlerError('ORDER_REQUIRED', '必须提供监督单 id');
    if (!['approve', 'reject'].includes(decision)) throw new ButlerError('INVALID_REVIEW', 'decision 只能是 approve 或 reject');
    const actor = actorSessionId ?? this.actorSessionId();
    if (!actor) throw new ButlerError('MANAGER_SESSION_REQUIRED', '只有监督单绑定的管理者会话可以终审');
    let previousWorker = null;
    const result = this.store.withBoard((board) => {
      let order = null;
      let project = null;
      for (const item of Object.values(board.projects ?? {})) {
        const found = (item.oversight ?? []).find((entry) => entry.id === id);
        if (found) {
          order = found;
          project = item;
          break;
        }
      }
      if (!order) throw new ButlerError('ORDER_NOT_FOUND', `监督单不存在: ${id}`);
      if (order.kind !== 'review') throw new ButlerError('NOT_REVIEW_ORDER', `${id} 不是待自查单`);
      if (order.status !== 'assigned') throw new ButlerError('ORDER_NOT_ACTIVE', `监督单当前状态 ${order.status}，不能重复决议`);
      if (order.managerSession !== actor) throw new ButlerError('NOT_ASSIGNED_MANAGER', '你不是本单绑定的管理者会话，无权终审');
      const task = project.tasks?.[order.taskId];
      if (!task || task.status !== STATUS.REVIEW) throw new ButlerError('ILLEGAL_REVIEW', '任务已不在待自查');
      const reviewer = `manager:${order.assigneeRole ?? 'unknown'}`;
      previousWorker = task.workerId ?? task.suggestedRole ?? null;
      if (decision === 'reject') {
        const note = String(feedback ?? '').trim();
        if (!note) throw new ButlerError('FEEDBACK_REQUIRED', '打回必须写具体修改意见');
        assertTransition(task.status, STATUS.QUEUE, task.id);
        task.status = STATUS.QUEUE;
        task.lastFeedback = note;
        task.rejectCount += 1;
        task.updatedAt = nowIso();
        task.history.push({ at: nowIso(), from: STATUS.REVIEW, to: STATUS.QUEUE, by: reviewer, note: `上级打回: ${clamp(note, 200)}` });
        releaseTaskLocks(board, this.store, task.id);
        this.#syncReviewOrder(board, order, { status: 'closed', decision: 'reject', feedback: note, decisionBy: reviewer });
        return { task: this.#publicTask(task), order: { ...order }, decision };
      }
      if (task.gateReport?.passed !== true || Number(task.gateReport?.evaluated ?? 0) === 0) {
        throw new ButlerError('MANAGER_GATE_FAILED', '硬闸门未通过或没有可机判规则：管理者只能打回或上报，不能通过');
      }
      const approval = this.#approveTaskInBoard(board, task, { force: false, reviewer });
      this.#syncReviewOrder(board, order, { status: 'closed', decision: 'approve', decisionBy: reviewer });
      return { task: this.#publicTask(task), order: { ...order }, decision, ...approval };
    });
    this.#log({
      type: decision === 'approve' ? 'task_approved' : 'task_rejected',
      taskId: result.task.id,
      projectId: result.task.projectId,
      workerId: previousWorker,
      force: false,
      reviewer: `manager:${result.order.assigneeRole ?? 'unknown'}`,
      orderId: id,
      feedback: decision === 'reject' ? clamp(feedback, 500) : undefined,
    });
    this.#log({ type: 'oversight_decided', orderId: id, kind: 'review', decision, managerRole: result.order.assigneeRole ?? null });
    this.#disposeManager(id);
    if (decision === 'reject') {
      await this.#disposeWorker(result.task.id, '上级打回，销毁旧执行体');
      if (previousWorker) {
        try {
          await this.dispatchTaskSpawned({ taskId: result.task.id, workerId: previousWorker, targetFiles: result.task.targetFiles });
        } catch (error) {
          this.#log({ type: 'manager_redispatch_failed', taskId: result.task.id, code: error?.code ?? 'REDISPATCH_FAILED', reason: String(error?.message ?? error).slice(0, 200) });
        }
      }
    } else if (this.workerHandles.has(result.task.id) || this.workerHandles.get(result.task.id)) {
      void this.#disposeWorker(result.task.id, '上级通过，收摊').catch(() => {});
    }
    return result;
  }

  #disposeManager(orderId) {
    const entry = this.managerHandles.get(orderId);
    if (!entry) return;
    this.managerHandles.delete(orderId);
    // 合批的处置单共享同一个管理者会话：只有最后一张绑定单释放时才销毁。
    if (entry.refs instanceof Set) {
      entry.refs.delete(orderId);
      if (entry.refs.size > 0) return;
    }
    setImmediate(() => {
      try {
        const out = entry.dispose?.();
        if (out?.catch) out.catch(() => {});
      } catch {
        /* 会话已结束 */
      }
    });
  }

  /** 管理者主动上报，或系统到期自动升级：交直属上级，到顶交人工。 */
  async managerEscalate({ orderId, reason = '', actorSessionId = null, automatic = false, by = null } = {}) {
    const id = String(orderId ?? '').trim();
    if (!id) throw new ButlerError('ORDER_REQUIRED', '必须提供监督单 id');
    const actor = actorSessionId ?? this.actorSessionId();
    const roster = readRoster(this.store);
    const created = this.store.withBoard((board) => {
      let order = null;
      let project = null;
      for (const item of Object.values(board.projects ?? {})) {
        const found = (item.oversight ?? []).find((entry) => entry.id === id);
        if (found) {
          order = found;
          project = item;
          break;
        }
      }
      if (!order) throw new ButlerError('ORDER_NOT_FOUND', `监督单不存在: ${id}`);
      if (['closed', 'resolved', 'cancelled', 'escalated', 'human'].includes(order.status)) {
        throw new ButlerError('ORDER_NOT_ACTIVE', `监督单当前状态 ${order.status}，不能升级`);
      }
      if (!automatic && order.managerSession !== actor) throw new ButlerError('NOT_ASSIGNED_MANAGER', '只有本单绑定的管理者会话可以升级');
      const note = String(reason ?? '').trim() || '管理者上报';
      const parent = order.assigneeRole ? nearestManager(roster, order.assigneeRole, { duty: order.kind === 'review' ? 'review' : 'patrol' }) : null;
      order.status = parent ? 'escalated' : 'human';
      order.escalatedReason = note;
      // v2.9.4：升级/交人工意味着「派不出去」这件事已经翻篇，旧的指派失败码留着只会误导面板。
      // 原值先搬进 history，再清空。
      if (order.managerError) {
        order.history = [...(order.history ?? []), { at: nowIso(), by: 'system', action: 'cleared_assign_error', note: `旧指派错误 ${order.managerError}${order.managerDetail ? `：${clamp(order.managerDetail, 120)}` : ''}` }];
        order.managerError = null;
        order.managerDetail = null;
        order.capacityWait = undefined;
      }
      order.updatedAt = nowIso();
      const actorLabel = by ?? (automatic ? 'system' : `manager:${order.assigneeRole}`);
      order.history = [...(order.history ?? []), { at: nowIso(), by: actorLabel, action: parent ? 'escalated' : 'human', note }];
      if (order.kind === 'review') {
        const task = project.tasks?.[order.taskId];
        if (task) task.reviewAssignment = { ...(task.reviewAssignment ?? {}), id: order.id, status: order.status };
      }
      if (!parent) return null;
      project.counters.oversight = Number(project.counters.oversight ?? 0) + 1;
      const nextId = `${order.kind === 'review' ? 'rv' : 'pt'}-${project.id}-${project.counters.oversight}`;
      const minutes = Math.max(1, Number(readSettings(this.store).oversightMinutes) || DEFAULT_OVERSIGHT_MINUTES);
      const next = {
        ...order,
        id: nextId,
        status: 'unassigned',
        assigneeRole: parent.id,
        assigneeName: parent.name,
        managerSession: null,
        managerError: null,
        decision: null,
        feedback: null,
        forced: false,
        decisionBy: null,
        actions: [],
        escalatedFrom: order.id,
        escalatedReason: note,
        createdAt: nowIso(),
        updatedAt: nowIso(),
        dueAt: new Date(Date.now() + minutes * 60000).toISOString(),
        history: [{ at: nowIso(), by: actorLabel, action: 'opened', note: `由 ${order.assigneeName ?? order.assigneeRole} 升级：${clamp(note, 160)}` }],
      };
      project.oversight.push(next);
      order.escalatedTo = next.id;
      if (order.kind === 'review') {
        const task = project.tasks?.[order.taskId];
        if (task) {
          task.reviewAssignment = {
            id: next.id,
            reviewerRole: parent.id,
            reviewerName: parent.name,
            status: 'unassigned',
            assignedAt: next.createdAt,
            dueAt: next.dueAt,
            managerSession: null,
            decision: null,
            feedback: null,
          };
        }
      }
      project.updatedAt = nowIso();
      return next.id;
    });
    this.#log({ type: 'oversight_escalated', orderId: id, toOrderId: created, automatic: Boolean(automatic), reason: clamp(reason, 200) });
    this.#disposeManager(id);
    if (created) setImmediate(() => { void this.#spawnOversight(created).catch(() => {}); });
    return { ok: true, orderId: id, escalatedTo: created, status: created ? 'escalated' : 'human' };
  }

  /** 为升级前已在待自查的旧卡补建监督单；幂等，不改动已关闭的历史决议。 */
  ensureReviewOrders() {
    const created = [];
    this.store.withBoard((board) => {
      for (const project of Object.values(board.projects ?? {})) {
        for (const task of Object.values(project.tasks ?? {})) {
          if (task.status !== STATUS.REVIEW) continue;
          const proj = this.#oversightProject(board, project.id);
          const active = proj.oversight.find((order) => order.kind === 'review' && order.taskId === task.id && !['closed', 'resolved', 'cancelled'].includes(order.status));
          if (active) {
            if (task.reviewAssignment?.id !== active.id) {
              task.reviewAssignment = {
                id: active.id,
                reviewerRole: active.assigneeRole ?? null,
                reviewerName: active.assigneeName ?? null,
                status: active.status,
                assignedAt: active.createdAt,
                dueAt: active.dueAt,
                managerSession: active.managerSession ?? null,
                decision: active.decision ?? null,
                feedback: active.feedback ?? null,
              };
            }
            continue;
          }
          const order = this.#newReviewOrder(board, project, task);
          created.push(order.id);
        }
      }
    });
    // 待自查补单始终逐单独立激活；巡查合批不得扩大为审查合批。
    const allOrders = this.oversightList();
    for (const orderId of created) {
      const order = allOrders.find((item) => item.id === orderId);
      if (!order?.assigneeRole) continue;
      setImmediate(() => { void this.#spawnOversight(orderId).catch(() => {}); });
    }
    return { created };
  }

  /** 巡查处置单：列出 / 建单 / 有界处置 / 到期升级。 */
  async runPatrol({ staleMinutes = null } = {}) {
    const ensured = this.ensureReviewOrders();
    const report = this.watchdog({ staleMinutes });
    const roster = readRoster(this.store);
    const tasks = this.#allTasks().map((task) => this.#publicTask(task));
    const findings = normalizeFindings(report, roster, tasks);
    const created = [];
    this.store.withBoard((board) => {
      for (const finding of findings) {
        const sourceTask = finding.taskId ? this.#allTasks(board).find((task) => task.id === finding.taskId) ?? null : null;
        const projectId = sourceTask?.projectId ?? this.defaultProject;
        const project = this.#oversightProject(board, projectId);
        const existing = project.oversight.find((order) => order.kind === 'patrol' && order.fingerprint === finding.fingerprint && !['closed', 'resolved', 'cancelled'].includes(order.status));
        if (existing) continue;
        project.counters.oversight = Number(project.counters.oversight ?? 0) + 1;
        const at = nowIso();
        const minutes = Math.max(1, Number(readSettings(this.store).oversightMinutes) || DEFAULT_OVERSIGHT_MINUTES);
        const order = {
          id: `pt-${project.id}-${project.counters.oversight}`,
          kind: 'patrol',
          projectId: project.id,
          taskId: finding.taskId ?? null,
          sessionId: sourceTask?.sessionId ?? null,
          roleId: finding.roleId ?? null,
          status: finding.ownerRole ? 'unassigned' : 'human',
          assigneeRole: finding.ownerRole ?? null,
          assigneeName: finding.ownerName ?? null,
          managerSession: null,
          managerError: null,
          findingKind: finding.kind,
          severity: finding.severity,
          detail: finding.detail,
          hint: finding.hint ?? null,
          fingerprint: finding.fingerprint,
          createdAt: at,
          updatedAt: at,
          dueAt: new Date(Date.now() + minutes * 60000).toISOString(),
          history: [{ at, by: finding.ownerRole ?? 'system', action: 'opened', note: `巡查发现，指派给 ${finding.ownerName ?? '人工'}` }],
          actions: [],
        };
        project.oversight.push(order);
        created.push(order.id);
      }
    });
    // 同轮同角色、同项目的巡查单有界组批，一次管理者激活逐单处置；不同角色/项目各自独立。
    const policy = subagentPolicyOf(readSettings(this.store));
    const byRole = new Map();
    const allOrders = this.oversightList();
    for (const orderId of created) {
      const order = allOrders.find((item) => item.id === orderId);
      if (!order?.assigneeRole) continue;
      const key = order.assigneeRole + ':' + order.projectId;
      if (!byRole.has(key)) byRole.set(key, []);
      byRole.get(key).push(orderId);
    }
    for (const ids of byRole.values()) {
      const size = policy.patrolBatchSize > 1 ? policy.patrolBatchSize : 1;
      for (let index = 0; index < ids.length; index += size) {
        const chunk = ids.slice(index, index + size);
        setImmediate(() => { void this.#spawnOversightGroup(chunk).catch(() => {}); });
      }
    }
    this.#log({ type: 'patrol_sweep', findings: findings.length, created: created.length });
    return { ...report, findings: findings, created: [...ensured.created, ...created], orders: this.oversightList() };
  }

  oversightList() {
    return this.#allOversight().sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')));
  }

  /** 定时补派：宿主暂时不可用或工位已满时，只重试尚未拿到会话的监督单，不回流 Router。 */
  async retryOversight({ force = false, now = Date.now() } = {}) {
    // v2.9.4：force 来自面板「重试指派」（人主动要求），顺带把「交人工」的单拉回队列。
    // 线上那种 human + SPAWN_FAILED 的卡原来只有「转交/关闭」两条路，工位空出来也回不来。
    // 只复活还有 assigneeRole 的（真没角色的只能人来看）；定期补派（force=false）不碰 human。
    const revived = force ? this.#reviveHumanOversight() : [];
    const all = this.oversightList().filter((order) => order.status === 'unassigned' && order.assigneeRole);
    // v2.9.1：尊重按单退避。force（面板「重试指派」）等于人主动要求，越过退避。
    const keyed = all.filter((order) => force || !(Date.parse(order.retryNotBefore ?? '') > now));
    const pending = keyed.filter((order) => !this.managerHandles.has(order.id));
    const skipped = all.length - pending.length;
    const policy = subagentPolicyOf(readSettings(this.store));
    const jobs = [];
    const byRole = new Map();
    for (const order of pending) {
      if (this.managerHandles.has(order.id)) continue;
      if (order.kind !== 'patrol' || policy.patrolBatchSize <= 1) {
        jobs.push({ ids: [order.id], promise: this.#spawnOversight(order.id) });
        continue;
      }
      const key = order.assigneeRole + ':' + order.projectId;
      if (!byRole.has(key)) byRole.set(key, []);
      byRole.get(key).push(order.id);
    }
    for (const ids of byRole.values()) {
      for (let index = 0; index < ids.length; index += policy.patrolBatchSize) {
        const chunk = ids.slice(index, index + policy.patrolBatchSize);
        jobs.push({ ids: chunk, promise: this.#spawnOversightGroup(chunk) });
      }
    }
    const settled = await Promise.all(jobs.map(async (job) => {
      try { return { ids: job.ids, outcome: await job.promise }; } catch (error) { return { ids: job.ids, outcome: { ok: false, code: String(error?.code ?? 'SPAWN_THREW'), reason: String(error?.message ?? error) } }; }
    }));
    const results = [];
    for (const item of settled) {
      for (const orderId of item.ids) {
        results.push({ orderId, ok: Boolean(item.outcome?.ok && item.outcome?.delivered), code: item.outcome?.code ?? null, suppressed: Boolean(item.outcome?.suppressed), callId: item.outcome?.callId ?? null });
      }
    }
    return { checked: all.length, revived, attempted: results.filter((item) => !item.suppressed).length, skipped, results };
  }

  /**
   * v2.9.4：把「交人工」且还有责任角色的监督单拉回队列。
   * 只改状态不改责任角色——派不派得出去仍由宿主当刻的名额决定。
   * 返回被复活的单 id，面板据此说「复活 N 张」。
   */
  #reviveHumanOversight() {
    const revived = [];
    this.store.withBoard((live) => {
      for (const project of Object.values(live.projects ?? {})) {
        for (const order of project.oversight ?? []) {
          if (order.status !== 'human' || !order.assigneeRole) continue;
          order.status = 'unassigned';
          order.managerError = null;
          order.managerDetail = null;
          order.capacityWait = undefined;
          order.assignAttempts = 0;
          order.retryNotBefore = null;
          order.updatedAt = nowIso();
          order.history = [...(order.history ?? []), { at: nowIso(), by: 'ui', action: 'revived', note: '人工点了「重试指派」：交人工单回到派发队列' }];
          revived.push(order.id);
        }
        if (revived.length) project.updatedAt = nowIso();
      }
    });
    return revived;
  }

  async managerPatrol({ orderId, action, reason = '', minutes = null, delta = 0, roleId = null, redispatch = false, actorSessionId = null } = {}) {
    const id = String(orderId ?? '').trim();
    if (!id) throw new ButlerError('ORDER_REQUIRED', '必须提供处置单 id');
    const act = String(action ?? '').trim();
    const allowed = ['nudge', 'extend', 'reclaim', 'adjust_capacity', 'escalate', 'resolve'];
    if (!allowed.includes(act)) throw new ButlerError('INVALID_ACTION', `不支持的处置动作: ${act}`);
    if (act === 'escalate') return this.managerEscalate({ orderId: id, reason, actorSessionId });
    const actor = actorSessionId ?? this.actorSessionId();
    let order = null;
    for (const item of this.oversightList()) if (item.id === id) order = item;
    if (!order) throw new ButlerError('ORDER_NOT_FOUND', `处置单不存在: ${id}`);
    if (order.kind !== 'patrol') throw new ButlerError('NOT_PATROL_ORDER', `${id} 不是巡查处置单`);
    if (order.status !== 'assigned' && act !== 'resolve') throw new ButlerError('ORDER_NOT_ACTIVE', `处置单当前状态 ${order.status}`);
    if (order.managerSession !== actor) throw new ButlerError('NOT_ASSIGNED_MANAGER', '只有本单绑定的管理者会话可以处置');
    if (act === 'resolve') {
      const fresh = {
        findings: normalizeFindings(this.watchdog(), readRoster(this.store), this.#allTasks().map((task) => this.#publicTask(task))),
      };
      if (findingStillPresent(fresh, order)) {
        throw new ButlerError('CONDITION_REMAINS', '重新巡查后问题仍然存在，不能关闭；请继续处理或升级');
      }
    }
    const at = nowIso();
    const note = String(reason ?? '').trim();
    const project = this.store.readBoard().projects[order.projectId];
    const task = order.taskId ? project?.tasks?.[order.taskId] : null;
    const roster = readRoster(this.store);
    const settings = readSettings(this.store);
    let extra = {};
    if (act === 'extend') {
      if ((order.actions ?? []).some((entry) => entry.action === 'extend')) throw new ButlerError('EXTEND_USED', '本处置单的延期机会已用完');
      if (!task || !['work', 'review'].includes(task.status)) throw new ButlerError('NO_ACTIVE_TASK', '对象不是执行中的任务，不能延期');
      const cap = Math.max(1, Number(settings.leaseMinutes) || DEFAULT_LEASE_MINUTES);
      const granted = Math.max(1, Math.min(cap, Number(minutes) || cap));
      this.store.withBoard((live) => {
        const { task: liveTask } = this.#locate(live, task.id);
        liveTask.lease = startLease({ owner: liveTask.workerId ?? liveTask.suggestedRole ?? 'worker', minutes: granted, by: `manager:${order.assigneeRole}` });
        liveTask.updatedAt = nowIso();
        liveTask.history.push({ at: nowIso(), from: liveTask.status, to: liveTask.status, by: `manager:${order.assigneeRole}`, note: `巡查授权延期 ${granted} 分钟：${clamp(note, 120)}` });
        live.projects[liveTask.projectId].updatedAt = nowIso();
      });
      extra = { minutes: granted };
    } else if (act === 'reclaim') {
      if (!task) throw new ButlerError('NO_TASK', '对象不是任务，不能回收');
      if (!expiredLeases([task], Date.now()).length && task.workerSession) throw new ButlerError('LEASE_ACTIVE', '租约仍有效且执行体存在，只能催办/延期/升级');
      const out = await this.reclaimStale({ redispatch, taskId: task.id, by: `manager:${order.assigneeRole}` });
      if (out.count === 0) throw new ButlerError('RECLAIM_SKIPPED', '该任务当前不满足回收条件（如已被阻断）');
      extra = { reclaimed: out.count, redispatched: out.redispatched?.length ?? 0 };
    } else if (act === 'adjust_capacity') {
      const targetId = roleId ?? order.roleId;
      const scope = subordinateRoles(roster, order.assigneeRole);
      if (!targetId || !scope.some((item) => item.id === targetId)) throw new ButlerError('OUT_OF_SCOPE', '只能调整自己管辖子树内的角色容量');
      const target = roster.positions.find((item) => item.id === targetId);
      const step = Number(delta) >= 0 ? 1 : -1;
      const next = Math.max(1, Math.min(20, Number(target.capacity) + step));
      upsertRole(this.store, { id: targetId, capacity: next });
      extra = { roleId: targetId, from: target.capacity, to: next };
    }
    const resolvedNow = act === 'resolve' ? true : false;
    this.store.withBoard((live) => {
      const foundProject = live.projects[order.projectId];
      const raw = (foundProject?.oversight ?? []).find((entry) => entry.id === id);
      if (!raw) return;
      raw.actions = [...(raw.actions ?? []), { at, by: `manager:${raw.assigneeRole}`, action: act, reason: note, ...extra }];
      raw.history = [...(raw.history ?? []), { at, by: `manager:${raw.assigneeRole}`, action: act, note }];
      raw.updatedAt = at;
      if (resolvedNow) raw.status = 'resolved';
      foundProject.updatedAt = at;
    });
    this.#log({ type: 'patrol_action', orderId: id, action: act, managerRole: order.assigneeRole, reason: clamp(note, 200), ...extra });
    if (resolvedNow) this.#disposeManager(id);
    return { ok: true, orderId: id, action: act, status: resolvedNow ? 'resolved' : order.status, ...extra };
  }

  /** 人工覆盖：巡查处置单由面板显式关闭，不等同于管理者复核消除。 */
  humanClosePatrol({ orderId, reason = '' } = {}) {
    const id = String(orderId ?? '').trim();
    const note = String(reason ?? '').trim() || '人工接管并关闭';
    const result = this.store.withBoard((board) => {
      let project = null;
      let order = null;
      for (const item of Object.values(board.projects ?? {})) {
        const found = (item.oversight ?? []).find((entry) => entry.id === id);
        if (found) { project = item; order = found; break; }
      }
      if (!order) throw new ButlerError('ORDER_NOT_FOUND', `监督单不存在: ${id}`);
      if (order.kind !== 'patrol') throw new ButlerError('NOT_PATROL_ORDER', '待自查单请用人工审查接口生效');
      if (['closed', 'resolved', 'cancelled'].includes(order.status)) throw new ButlerError('ORDER_NOT_ACTIVE', `处置单已是 ${order.status}`);
      const at = nowIso();
      order.status = 'resolved';
      order.resolvedBy = 'human';
      order.resolutionNote = note;
      order.updatedAt = at;
      order.actions = [...(order.actions ?? []), { at, by: 'human', action: 'override_close', reason: note }];
      order.history = [...(order.history ?? []), { at, by: 'human', action: 'override_close', note }];
      project.updatedAt = at;
      return { orderId: id, status: order.status, by: 'human' };
    });
    this.#log({ type: 'patrol_human_override', orderId: id, reason: clamp(note, 200) });
    this.#disposeManager(id);
    return result;
  }

  /** 到期未处理的监督单自动升级（定时器与测试共用）。 */
  async escalateDueOversight({ now = Date.now() } = {}) {
    const due = this.oversightList().filter((order) => ['assigned', 'unassigned'].includes(order.status) && order.assigneeRole && order.dueAt && Date.parse(order.dueAt) <= now);
    const results = [];
    for (const order of due) results.push(await this.managerEscalate({ orderId: order.id, reason: '超过处理期限，自动升级', automatic: true }));
    return { checked: due.length, escalated: results.filter((item) => item.status === 'escalated').length, human: results.filter((item) => item.status === 'human').length, results };
  }

  rolePanel({ roleId, limit = 60 } = {}) {
    const roster = this.roster();
    const role =
      roster.roles.find((item) => item.id === roleId) ??
      roster.roles.find((item) => item.name === roleId);
    if (!role) {
      throw new ButlerError('ROLE_NOT_FOUND', `没有这个角色：${roleId ?? '(空)'}`, {
        known: roster.roles.map((item) => item.id),
      });
    }

    const tasks = this.#allTasks().map((task) => this.#publicTask(task));
    const mine = tasks.filter(
      (task) => task.workerId === role.id || task.suggestedRole === role.id || task.suggestedRole === role.name,
    );
    const byStatus = { queue: [], work: [], review: [], done: [], cancelled: [] };
    for (const task of mine) (byStatus[task.status] ?? byStatus.queue).push(task);
    for (const list of Object.values(byStatus)) list.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));

    const mineIds = new Set(mine.map((task) => task.id));
    const gate = { passed: 0, failed: 0 };
    for (const task of mine) {
      if (!task.gate) continue;
      if (task.gate.passed) gate.passed += 1;
      else gate.failed += 1;
    }

    // 时间线：journal 里属于这个角色/这些卡的事件 + 旁路里的思考日志，合并按时间倒序
    const timeline = [];
    for (const entry of this.readJournal({ limit: 400 })) {
      if (entry.workerId !== role.id && !mineIds.has(entry.taskId)) continue;
      const described = describeEntry(entry);
      timeline.push({
        at: entry.at,
        kind: 'event',
        type: entry.type,
        taskId: entry.taskId ?? null,
        label: described.label,
        detail: described.detail,
        severity: described.severity,
      });
    }
    let sideChars = 0;
    for (const task of mine) {
      for (const event of readEvents(this.store, task.id, { limit: 40 })) {
        sideChars += event.chars ?? 0;
        timeline.push({
          at: event.at,
          kind: 'log',
          type: 'worker_log',
          taskId: task.id,
          label: `${task.id} ${event.level === 'error' ? '报错' : event.level === 'warn' ? '告警' : '思考'}`,
          detail: event.message,
          severity: event.level === 'error' ? 'error' : event.level === 'warn' ? 'warn' : 'info',
        });
      }
    }
    timeline.sort((a, b) => String(b.at).localeCompare(String(a.at)));

    const artifacts = mine
      .filter((task) => task.artifact)
      .map((task) => ({ ref: task.artifact.ref, taskId: task.id, title: task.title, summary: task.artifact.summary, at: task.artifact.at }))
      .sort((a, b) => String(b.at).localeCompare(String(a.at)));

    return {
      role,
      counts: {
        total: mine.length,
        queue: byStatus.queue.length,
        work: byStatus.work.length,
        review: byStatus.review.length,
        done: byStatus.done.length,
        cancelled: byStatus.cancelled.length,
      },
      gate,
      sidechannel: {
        events: timeline.filter((item) => item.kind === 'log').length,
        chars: sideChars,
        estTokens: Math.round(sideChars / 4),
      },
      tasks: byStatus,
      artifacts,
      timeline: timeline.slice(0, Math.max(1, Math.min(400, Number(limit) || 60))),
      updatedAt: nowIso(),
    };
  }

  /** 调整角色（新增或改 capacity/kinds/enabled）。 */
  setRole(patch = {}) {
    const { role } = upsertRole(this.store, patch);
    this.#log({ type: 'role_updated', role: role.id });
    return { role, roster: rosterSummary(this.store, this.#allTasks(), this.#allOversight()) };
  }

  /** 新增部门（组织页使用）；职位与角色归属只认这里落盘的部门 id。 */
  createDepartment({ name, id } = {}) {
    const { department } = addDepartment(this.store, { name, id });
    this.#log({ type: 'department_created', departmentId: department.id, name: department.name });
    return { department, roster: rosterSummary(this.store, this.#allTasks(), this.#allOversight()) };
  }

  updateDepartment({ departmentId, id, name } = {}) {
    const { department } = renameDepartment(this.store, departmentId ?? id, name);
    this.#log({ type: 'department_renamed', departmentId: department.id, name: department.name });
    return { department, roster: rosterSummary(this.store, this.#allTasks(), this.#allOversight()) };
  }

  removeDepartment({ departmentId, id } = {}) {
    const { removed } = deleteDepartment(this.store, departmentId ?? id);
    this.#log({ type: 'department_deleted', departmentId: removed.id, name: removed.name });
    return { removed, roster: rosterSummary(this.store, this.#allTasks(), this.#allOversight()) };
  }

  /** 读板级设置（目前只有「完成即关闭」）。 */
  settings() {
    return settingsSummary(this.store);
  }

  /**
   * 只覆盖传进来的键，别的保持不变。
   * 日志里把三个布尔开关都记上：排查「为什么卡没自动收桌」时，光看时间戳不够。
   */
  setSettings(patch = {}) {
    for (const alias of ['auto_cancel_on_done', 'auto_ingest', 'auto_dispatch', 'auto_delete_pending_requests', 'capture_im', 'spawn_workers', 'max_live_workers', 'lease_minutes', 'max_cards_per_request', 'subagent_policy']) {
      if (patch[alias] !== undefined && patch[alias] !== '' && !String(alias).startsWith('__')) {
        const camel = alias.replace(/_([a-z])/g, (_, letter) => letter.toUpperCase());
        if (patch[camel] === undefined) patch[camel] = patch[alias];
      }
    }
    const next = updateSettings(this.store, patch);
    this.#log({
      type: 'settings_updated',
      autoCancelOnDone: next.autoCancelOnDone,
      autoIngest: next.autoIngest,
      autoDispatch: next.autoDispatch,
      autoDeletePendingRequests: next.autoDeletePendingRequests,
      captureIm: next.captureIm,
      spawnWorkers: next.spawnWorkers,
      maxLiveWorkers: next.maxLiveWorkers,
      leaseMinutes: next.leaseMinutes,
      maxCardsPerRequest: next.maxCardsPerRequest,
      subagentPolicy: settingsSummary(this.store).subagentPolicy,
    });
    return { ...settingsSummary(this.store), ...next };
  }

  /**
   * 巡查（v2.0.0）：只读地扫一遍板子，告诉人/Router「哪里卡住了」。
   *
   * 刻意不自动修：卡住的卡可能是 Worker 正在长考，自动取消会误杀；
   * 这里只给 finding + hint，修不修由 Router 或人决定。
   */
  watchdog({ staleMinutes = null } = {}) {
    const allTasks = this.#allTasks().map((task) => this.#publicTask(task));
    const settings = settingsSummary(this.store);
    const roster = rosterSummary(this.store, allTasks);
    const requests = requestsSummary(this.store);
    const journal = this.readJournal({ limit: 200 });
    const report = scanWatchdog({
      tasks: allTasks,
      settings: { ...settings, staleMinutes: staleMinutes ?? settings.staleMinutes ?? DEFAULT_STALE_MINUTES },
      roster,
      requests,
      journal,
    });
    const organization = readRoster(this.store);
    const findings = normalizeFindings({ ...report, findings: report.findings.map((finding) => ({ ...finding, roleId: finding.kind === 'role_overloaded' ? finding.workerId : null })) }, organization, allTasks);
    return { ...report, findings, updatedAt: nowIso(), settings: { staleMinutes: report.staleMinutes, routerPromptExtraChars: settings.routerPromptExtraChars } };
  }

  /**
   * Router 运行时规范（v2.0.0）：巡查层可以「直接在线改提示词」。
   *
   * 只暴露两个旋钮：`routerPromptExtra`（追加到规范末尾的临时规则）与
   * `staleMinutes`（多久没动静算卡住）。真正的基础规范仍在 `lib/config.js`，
   * 由代码评审；这里改的是运行期补丁，可以随时清空。
   */
  rules() {
    const settings = settingsSummary(this.store);
    return {
      staleMinutes: settings.staleMinutes,
      routerPromptExtra: settings.routerPromptExtra,
      routerPromptExtraChars: settings.routerPromptExtraChars,
      note: 'routerPromptExtra 追加在 Router 规范末尾，用于临时改流程；清空传空字符串即可恢复',
    };
  }

  setRules({ staleMinutes, routerPromptExtra } = {}) {
    const patch = {};
    if (staleMinutes !== undefined && staleMinutes !== null && staleMinutes !== '') patch.staleMinutes = staleMinutes;
    if (routerPromptExtra !== undefined && routerPromptExtra !== null) patch.routerPromptExtra = routerPromptExtra;
    const next = updateSettings(this.store, patch);
    this.#log({ type: 'rules_updated', staleMinutes: next.staleMinutes, extraChars: String(next.routerPromptExtra ?? '').length });
    return { ...settingsSummary(this.store), ...next };
  }

  health() {
    let writable = true;
    try {
      const probe = path.join(this.store.base, `.probe-${process.pid}`);
      fs.writeFileSync(probe, 'ok');
      fs.unlinkSync(probe);
    } catch {
      writable = false;
    }
    return {
      ok: writable,
      version: PACKAGE_VERSION,
      root: this.store.root,
      baseDir: this.store.base,
      writable,
      lockTtlMs: this.lockTtlMs,
      node: process.version,
      lanes: LANES.map((lane) => lane.key),
      statuses: Object.values(STATUS),
      transitions: { queue: ['work', 'cancelled'], work: ['review', 'queue', 'cancelled'], review: ['done', 'queue', 'cancelled'], done: [], cancelled: [] },
      canTransition,
      inbox: inboxSummary(this.store),
      sidechannel: sidechannelStats(this.store),
      requests: requestsSummary(this.store),
      settings: settingsSummary(this.store),
      // P0-1：执行层是否真的可用，health 里如实报，别让看板/工具层再去猜。
      executor: this.executorStatus(),
      // P1-4：板子规模（无界增长的观测口）
      boardSize: boardSizeOf(this.store),
      // v2.3.2（B2 观测口）：锁等待/持有耗时，供方案 2 的取舍与实际测量使用。
      lock: { ...this.store.lockStats },
    };
  }

  /**
   * v2.3.2（B10）：显式的锁镜像剪枝。
   *
   * 原来这件事发生在 `boardSnapshot()` 里，于是每 500ms 一次的只读轮询都在删文件。
   * 现在改成由巡查（低频）显式调用一次——剪枝仍然会发生，但不再是「读一次板子的赠品」。
   */
  pruneLockMirrors() {
    try {
      const board = this.store.readBoard({ bypassCache: true });
      pruneLocks(board, this.store);
      return { ok: true };
    } catch (error) {
      return { ok: false, error: String(error?.message || error) };
    }
  }
}
