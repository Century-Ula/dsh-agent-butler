import fs from 'node:fs';
import path from 'node:path';
import { BoardStore, ButlerError, nowIso, sanitizeSegment } from './store.js';
import { STATUS, LANES, assertTransition, canTransition, countByStatus, isTerminal } from './state-machine.js';
import { DEFAULT_LOCK_TTL_MS, acquireLock, assertTargetsFree, listLocks, pruneLocks, releaseAgentLocks, releaseLock, releaseTaskLocks } from './locks.js';
import { evaluateRules, formatGateReport, parseAcceptance } from './gates.js';
import { PACKAGE_VERSION } from './config.js';
import { appendFeedback, clearFeedback, summary as inboxSummary } from './inbox.js';
import { describeEntry } from './log-labels.js';
import { appendEvent, readEvents, stats as sidechannelStats } from './sidechannel.js';
import { readSettings, summary as settingsSummary, updateSettings } from './settings.js';
import { appendRequest, decorateRequest, findRequest, listRequests, timeOfDay, summary as requestsSummary, updateRequest } from './requests.js';
import { readRouter } from './wake.js';
import { analyze, classify, imSourceOf, textOf, shouldCapture } from './ingest.js';
import { loadOf, readRoster, selectRole, summary as rosterSummary, upsertRole } from './roster.js';
import { scanSessions as scanSessionArchives, sessionsRoot } from './sessions.js';
import { DEFAULT_STALE_MINUTES, scanWatchdog } from './watchdog.js';
import { DEFAULT_LEASE_MINUTES, expiredLeases, heartbeatLease, leaseExpired, startLease } from './lease.js';
import { DEFAULT_MANDATE_HOURS, assertMandate, buildMandate, checkMandate, describeMandate, normalizeRel } from './mandate.js';
import { spawnWorker, executorCapabilities, liveWorkerAgents, serviceOf } from './executor.js';

const MAX_ARTIFACT_READ = 2 * 1024 * 1024;
const MAX_SUMMARY = 4000;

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
    return { bytes: stat.size, tasks: tasks.length, historyEntries };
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
 * The Butler core: one object that owns the board, the state machine, the
 * locks and the gate engine. Host tools, HTTP routes and the standalone MCP
 * server all call exactly these methods, so behaviour cannot drift between
 * surfaces.
 */
export class ButlerCore {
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
        return { action: 'spawned', task: this.#publicTask(live) };
      }
      // DISABLED / NO_HOST / WORKER_CAP：这是「此刻不开执行体」，不是失败，
      // 卡留在 work 等下一次续跑，计数不累加。
      if (!failureCodes.has(outcome.code)) {
        if (outcome.sessionId) live.workerSession = outcome.sessionId;
        live.workerSpawnError = outcome.code ?? null;
        live.workerAssignError = null;
        live.workerSpawnNote = clamp(outcome.reason ?? '', 200);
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
        ? { ref: task.artifact.ref, summary: clamp(task.artifact.summary, 300), at: task.artifact.submittedAt }
        : null,
      gate: task.gateReport
        ? { passed: task.gateReport.passed, evaluated: task.gateReport.evaluated, verdict: formatGateReport(task.gateReport) }
        : null,
      lastFeedback: task.lastFeedback ?? null,
      rejectCount: task.rejectCount ?? 0,
      // 「完成即收桌」的卡状态是 cancelled，但它做完了：调用方要能区分「取消」与「归档」。
      autoClosed: Boolean(task.autoClosed),
      cancelReason: task.cancelReason ?? null,
      suggestedRole: task.suggestedRole ?? null,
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
      mandate: task.mandate ?? null,
      mandateNote: describeMandate(task.mandate),
      // v1.8.0：自动派发的结果。失败时把错误码留在卡上，UI 才能给「重新派发」按钮，
      // 而不是让用户看着一张卡不知道为什么没动静。
      autoDispatchError: task.autoDispatchError ?? null,
      autoDispatchNote: task.autoDispatchNote ?? null,
      sourceRequestId: task.sourceRequestId ?? null,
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

  addTask({ title, desc = '', acceptanceCriteria, acceptance, projectId, suggestedRole = null, sourceRequestId = null, sessionId = null, sessionTitle = null, skipAutoDispatch = false } = {}) {
    const criteria = acceptanceCriteria ?? acceptance;
    if (!title || !String(title).trim()) throw new ButlerError('INVALID_TITLE', 'title 不能为空');
    if (!criteria || !String(criteria).trim()) {
      throw new ButlerError('INVALID_ACCEPTANCE', 'acceptance_criteria 不能为空：没有验收标准就无法硬闸门自查');
    }

    const { rules, notes } = parseAcceptance(criteria);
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
        suggestedRole: suggestedRole ? String(suggestedRole) : null,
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
          suggestedRole,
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
    const roles = (roster.roles ?? []).filter((role) => role.enabled !== false);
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
  dispatchTask({ taskId, workerId, targetFiles = [], scope = null, mandateHours = DEFAULT_MANDATE_HOURS, force = false } = {}) {
    if (!workerId || !String(workerId).trim()) throw new ButlerError('INVALID_WORKER', 'worker_id 不能为空');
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

  /** 申请执行体并投递派活消息；任何失败都只写回卡片 + journal，不抛。 */
  async #spawnForTask(task, { spawn = true, targetFiles = [] } = {}) {
    const settings = readSettings(this.store);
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
    let outcome;
    try {
      outcome = await spawnWorker({
        ctx: this.host,
        core: this,
        task,
        targetFiles,
        // 只把「板子还认领着的」会话计入并发，孤儿会话不该永久占名额（P1-1）
        liveWorkers: this.#liveWorkerBreakdown().live.length,
        maxLiveWorkers: settings.maxLiveWorkers,
      });
    } catch (error) {
      outcome = { ok: false, code: 'SPAWN_THREW', reason: String(error?.message ?? error).slice(0, 300), delivered: false };
    }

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
    });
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
    return { ...report, action: applied?.action ?? null, task: applied?.task ?? null };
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
      return this.#publicTask(live);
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
  async reclaimStale({ dryRun = false, redispatch = false } = {}) {
    const board = this.store.readBoard();
    const byId = new Map(this.#allTasks(board).map((task) => [task.id, task]));
    const expired = expiredLeases(this.#allTasks(board), Date.now());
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
            by: 'watchdog',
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

      return { task: this.#publicTask(task), gateReport };
    });

    this.#log({
      type: 'artifact_submitted',
      taskId: result.task.id,
      projectId: result.task.projectId,
      workerId: result.task.workerId,
      artifact: result.task.artifact?.ref,
      gatePassed: result.gateReport.passed,
    });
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
        return { task: this.#publicTask(task), freedLocks: freed, decision };
      }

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
      project.updatedAt = nowIso();
      const freed = releaseTaskLocks(board, this.store, task.id);
      // 「做完就收桌」：approve 通过的卡默认立刻关闭，否则泳道会越堆越多，
      // 人反而看不见还在跑的那几张。keepOpen:true 可保留在「已完成」留档。
      const auto = Boolean(readSettings(this.store).autoCancelOnDone) && !keepOpen;
      if (auto) {
        assertTransition(task.status, STATUS.CANCELLED, task.id);
        task.status = STATUS.CANCELLED;
        task.autoClosed = true;
        task.cancelReason = '完成即关闭（自动）';
        task.updatedAt = nowIso();
        task.history.push({
          at: nowIso(),
          from: STATUS.DONE,
          to: STATUS.CANCELLED,
          by: 'auto',
          note: '完成后自动关闭，不让完成的卡堵住板面',
        });
      }
      return {
        task: this.#publicTask(task),
        freedLocks: freed,
        decision,
        autoClosed: auto,
        completedAt: task.closedAt ?? null,
      };
    });

    this.#log({
      type: decision === 'approve' ? 'task_approved' : 'task_rejected',
      taskId: result.task.id,
      projectId: result.task.projectId,
      workerId: result.task.workerId,
      force: Boolean(force),
      feedback: decision === 'reject' ? clamp(feedback, 500) : undefined,
    });

    if (decision === 'approve' && result.autoClosed) {
      this.#log({ type: 'task_auto_cancelled', taskId: result.task.id, projectId: result.task.projectId, workerId: result.task.workerId });
    }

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

  cancelTask({ taskId, reason = '', by = 'router' } = {}) {
    const result = this.store.withBoard((board) => {
      const { project, task } = this.#locate(board, taskId);
      if (isTerminal(task.status)) throw new ButlerError('ALREADY_CLOSED', `任务已处于终态 ${task.status}`);
      assertTransition(task.status, STATUS.CANCELLED, task.id);
      const from = task.status;
      task.status = STATUS.CANCELLED;
      task.updatedAt = nowIso();
      task.history.push({ at: nowIso(), from, to: STATUS.CANCELLED, by, note: clamp(reason, 200) });
      project.updatedAt = nowIso();
      const freed = releaseTaskLocks(board, this.store, task.id);
      return { task: this.#publicTask(task), freedLocks: freed };
    });
    this.#log({ type: 'task_cancelled', taskId: result.task.id, projectId: result.task.projectId });
    // 卡关掉了，执行体也不该继续跑（P1-1）：best-effort 销毁，不阻塞取消返回。
    if (this.workerHandles.has(result.task.id) || result.task.workerSession) {
      void this.#disposeWorker(result.task.id, `任务取消：${clamp(reason, 60)}`).catch(() => {});
    }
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

  listTasks({ projectId, status } = {}) {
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
    return { tasks: out, count: out.length };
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

  /** Everything a kanban needs, in one read. */
  boardSnapshot({ projectId } = {}) {
    const board = this.store.readBoard();
    pruneLocks(board, this.store);
    const projects = [];
    for (const project of Object.values(board.projects)) {
      if (projectId && project.id !== sanitizeSegment(projectId)) continue;
      const tasks = Object.values(project.tasks ?? {}).map((task) => this.#publicTask(task));
      const lanes = Object.fromEntries(LANES.map((lane) => [lane.key, []]));
      const extras = { cancelled: [] };
      for (const task of tasks) {
        if (lanes[task.status]) lanes[task.status].push(task);
        else if (extras[task.status]) extras[task.status].push(task);
      }
      projects.push({
        id: project.id,
        name: project.name ?? project.id,
        updatedAt: project.updatedAt,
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
    return {
      root: this.store.root,
      baseDir: this.store.base,
      laneDefs: LANES.map((lane) => ({ ...lane, count: 0 })),
      projects,
      locks: listLocks(board),
      inbox: inboxSummary(this.store),
      sidechannel: sidechannelStats(this.store),
      requests: requestsSummary(this.store),
      roster: rosterSummary(this.store, allTasks),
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
   */
  archiveTasks({ projectId = null, olderThanDays = 7, dryRun = false, limit = 2000 } = {}) {
    const days = Math.max(1, Number(olderThanDays) || 7);
    const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
    const cap = Math.max(1, Number(limit) || 2000);
    const picked = [];
    const archiveFile = path.join(this.store.base, 'board-archive.jsonl');
    const result = this.store.withBoard((board) => {
      for (const [pid, project] of Object.entries(board.projects ?? {})) {
        if (projectId && pid !== projectId) continue;
        for (const task of Object.values(project.tasks ?? {})) {
          if (!isTerminal(task.status)) continue;
          const at = Date.parse(task.closedAt ?? task.updatedAt ?? '') || 0;
          if (!at || at > cutoff) continue;
          picked.push({ projectId: pid, task });
          if (picked.length >= cap) break;
        }
        if (picked.length >= cap) break;
      }
      if (dryRun) return { dryRun: true, count: picked.length, olderThanDays: days, tasks: picked.map((row) => ({ taskId: row.task.id, projectId: row.projectId, status: row.task.status, closedAt: row.task.closedAt ?? row.task.updatedAt ?? null })) };

      const lines = picked.map((row) => JSON.stringify({ archivedAt: nowIso(), projectId: row.projectId, task: row.task }));
      if (lines.length) fs.appendFileSync(archiveFile, `${lines.join('\n')}\n`, 'utf8');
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
        bytes: lines.reduce((n, line) => n + line.length + 1, 0),
        tasks: picked.map((row) => ({ taskId: row.task.id, projectId: row.projectId, status: row.task.status })),
      };
    });
    if (!dryRun && result.count > 0) {
      this.#log({ type: 'board_archived', count: result.count, olderThanDays: days, archiveFile });
    }
    return result;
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
    const enabled = roster.roles.filter((role) => role.enabled !== false);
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
    // 契约：plan.role 始终是「角色 id 字符串」（与 ingest.analyze 一致），
    // 组织对象另放 plan.roleDetail，避免调用方一会儿拿 id 一会儿拿对象。
    return { ...plan, role: role?.id ?? null, roleName: role?.name ?? null, roleDetail: role, cards };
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
    const root = sessionsRoot();
    const mining = scanSessionArchives({
      root,
      workspace,
      maxSessions: Math.max(1, Math.min(40, Number(maxSessions) || 8)),
      sinceHours: hours === null ? null : Number(hours),
      minChars: Math.max(4, Number(minChars) || 10),
      // 聊天机器人的会话不进挖掘：那些话由机器人自己回，搬进来看板只会多出无人认领的卡。
      includeIm: Boolean(readSettings(this.store).captureIm),
    });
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
      this.#log({
        type: 'request_auto_ingested',
        requestId: entry.id,
        taskIds: result.tasks.map((task) => task.id),
        dispatched: okDispatches.length,
        roles: okDispatches.map((item) => item.workerId),
      });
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
  ingestRequest({ requestId, projectId, tasks, autoDispatch = false, sessionId = null, sessionTitle = null } = {}) {
    const request = findRequest(this.store, requestId);
    if (!request) throw new ButlerError('REQUEST_NOT_FOUND', `需求不存在: ${String(requestId ?? '')}`);
    if (request.status === 'ingested') throw new ButlerError('ALREADY_INGESTED', `需求 ${request.id} 已经拆解过`);
    if (request.status === 'ignored') throw new ButlerError('REQUEST_CLOSED', `需求 ${request.id} 已被忽略`);

    const plan = this.#planFor(request);
    // 会话可被调用方覆盖（面板上「派回这条会话」），默认用需求入箱时记下的那条。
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

    const created = [];
    for (const spec of specs) {
      created.push(this.addTask({
        title: spec.title,
        desc: spec.desc,
        acceptanceCriteria: spec.acceptance_criteria,
        projectId,
        suggestedRole: spec.suggestedRole,
        sourceRequestId: request.id,
        sessionId: bindSessionId,
        sessionTitle: bindSessionTitle,
      }));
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
      const role = task.suggestedRole || plan.role || null;
      const workerId = role || task.sessionId || null;
      if (!workerId) {
        dispatched.push({ taskId: task.id, ok: false, code: 'NO_ROLE' });
        continue;
      }
      try {
        this.dispatchTask({ taskId: task.id, workerId, targetFiles: plan.paths ?? [] });
        dispatched.push({ taskId: task.id, ok: true, workerId, target: role ? 'role' : 'session' });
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
    });
    this.#log({ type: 'request_ingested', requestId: request.id, kind: plan.kind, taskIds: created.map((task) => task.id) });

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
    };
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
    return rosterSummary(this.store, this.#allTasks());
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
    return { role, roster: rosterSummary(this.store, this.#allTasks()) };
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
    const next = updateSettings(this.store, patch);
    this.#log({
      type: 'settings_updated',
      autoCancelOnDone: next.autoCancelOnDone,
      autoIngest: next.autoIngest,
      autoDispatch: next.autoDispatch,
      captureIm: next.captureIm,
      spawnWorkers: next.spawnWorkers,
      maxLiveWorkers: next.maxLiveWorkers,
      leaseMinutes: next.leaseMinutes,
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
    return { ...report, updatedAt: nowIso(), settings: { staleMinutes: report.staleMinutes, routerPromptExtraChars: settings.routerPromptExtraChars } };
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
    };
  }
}
