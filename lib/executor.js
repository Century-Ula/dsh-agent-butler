/**
 * Executor（执行层）：v2.1.0 新增。
 *
 * v2.0.0 及以前，`dispatchTask()` 只做三件事：改状态、记 workerId、锁文件。
 * 卡片上的 workerId 是一个标签，没有任何会话真的在干这件活——这也是为什么
 * 一张卡能在 work 里躺 300 分钟没人发现。
 *
 * 这里补上真正的执行层：每张卡派发时，向宿主申请一个**新的**执行会话
 * `worker-<taskId>-<rand>`，它的上下文从零开始，只收到一条派活消息：
 * 目标 + 验收标准 + 目标文件 + 已完成工件的 art:// 引用。父会话的多轮历史
 * 不会流过去——隔离是结构上的，不是靠提示词要求 Worker「忘掉」。
 *
 * 关键约束（写进代码而不是文档）：
 * 1. 只喂任务本身，绝不复制对话历史；
 * 2. 送不出去不算派发失败——卡已经在 work、锁已经拿到，把它记在卡上（
 *    `workerSpawnError` / `workerAssignError`）并 journal，比抛错回滚更诚实；
 * 3. 有上限：同时活着的 worker 会话不超过 `maxLiveWorkers`（默认 3，对应
 *    架构里「只保留最近 3–5 个活跃 Session」），超了就留在 work 等下一次续跑。
 */

export const WORKER_ID_PREFIX = 'worker-';
export const MANAGER_ID_PREFIX = 'manager-';
export const ASSIGN_TIMEOUT_MS = 20000;
export const DEFAULT_MAX_LIVE_WORKERS = 3;

const rand = () => Math.random().toString(36).slice(2, 8);

export function workerSessionId(taskId) {
  const safe = String(taskId ?? 'task').replace(/[^a-zA-Z0-9_-]/g, '-');
  return `${WORKER_ID_PREFIX}${safe}-${rand()}`;
}

export function managerSessionId(oversightId) {
  const safe = String(oversightId ?? 'oversight').replace(/[^a-zA-Z0-9_-]/g, '-');
  return `${MANAGER_ID_PREFIX}${safe}-${rand()}`;
}

/** 派活消息：只装这张卡需要的东西。刻意不接收任何会话历史参数。 */
export function assignmentText({ task, project = 'main', root = '', targetFiles = [] } = {}) {
  const lines = [
    `【dsh-Agent-Butler 派活】任务 ${task?.id ?? '?'}（项目 ${project}）`,
    '',
    `目标：${task?.title ?? '(无标题)'}`,
  ];
  if (task?.desc) lines.push(`说明：${task.desc}`);
  lines.push('', '验收标准（提交工件会被规则引擎机判，务必逐条满足）：');
  const criteria = String(task?.acceptance ?? '').split(/\r?\n/).filter((line) => line.trim());
  if (criteria.length === 0) lines.push('- （未声明机判规则，需人工审查）');
  else criteria.forEach((line) => lines.push(`- ${line.trim()}`));
  if (targetFiles.length) {
    lines.push('', '目标文件（只改这些，越界会被授权范围拒绝）：');
    targetFiles.forEach((file) => lines.push(`- ${file}`));
  }
  lines.push(
    '',
    `工作目录：${root || '(未知)'}`,
    '',
    '工作方式：',
    '1. 只做这张卡，不要接别的活；需要改授权范围外的文件，先回报而不是直接改。',
    '2. 过程日志用 butler_log_event 写旁路（不进 Router 的口袋）；进度卡住时长超过租约会被回收重派，所以长任务期间用 butler_heartbeat 续租。',
    '3. 完成时用 butler_submit_artifact 提交工件（art_url 可以是工作区相对路径），闸门会自动跑。',
    '4. 遇到阻塞先用 butler_list_tasks 看自己的卡，再决定重派还是取消——不要静默停下。',
  );
  return lines.join('\n');
}

/**
 * Resolve one optional host service without tripping Cordis' inject guard.
 *
 * `ctx.agents` / `ctx.subagents` are hard-injected services: reading the
 * property on a context that did not declare them throws
 * `cannot get property "agents" without inject`. That is exactly the failure
 * mode that made 37/37 production dispatches die before v2.2.0. The documented
 * optional form is `ctx.get(name)` (undefined-checked), so prefer it and only
 * fall back to property access inside a try/catch (plain-object hosts in tests
 * and in the standalone MCP server).
 */
export function serviceOf(ctx, name) {
  if (!ctx) return null;
  try {
    if (typeof ctx.get === 'function') {
      const value = ctx.get(name);
      if (value) return value;
    }
  } catch {
    /* get() is optional; fall through to property access */
  }
  try {
    return ctx?.[name] ?? null;
  } catch {
    return null;
  }
}

/** Every live host session whose id looks like a butler worker. */
export function liveWorkerAgents(ctx) {
  try {
    const agents = serviceOf(ctx, 'agents');
    const list = agents?.list?.();
    return Array.isArray(list) ? list.filter((agent) => String(agent?.id ?? '').startsWith(WORKER_ID_PREFIX)) : [];
  } catch {
    return [];
  }
}

function normalizeWorkspace(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  return value.trim().replace(/[\\/]+$/, '').replace(/\//g, '\\').toLowerCase();
}

function agentWorkspace(agent) {
  const candidates = [
    agent?.cwd,
    agent?.workingDirectory,
    agent?.workspace,
    agent?.meta?.cwd,
    agent?.meta?.workingDirectory,
    agent?.record?.cwd,
    agent?.record?.workingDirectory,
    agent?.session?.cwd,
    agent?.session?.workingDirectory,
    agent?.config?.cwd,
  ];
  return candidates.find((value) => typeof value === 'string' && value.trim()) ?? null;
}

/**
 * 当 currentInitiator / 任务来源会话 / Router 当前会话都不可用时，退而选择
 * 一个同工作区的在线根会话作为执行体的父会话。必须确实读到相同 cwd；
 * 读不到工作区、或只看到 worker-/manager- 子会话时不猜，返回 null。
 */
export function pickFallbackParentAgent(agents, { rootDir, excludeId = null } = {}) {
  const target = normalizeWorkspace(rootDir);
  if (!target) return null;
  let list;
  try {
    list = agents?.list?.();
  } catch {
    return null;
  }
  if (!Array.isArray(list)) return null;
  for (const agent of list) {
    const id = String(agent?.id ?? agent?.sessionId ?? '');
    if (!id || id === excludeId) continue;
    if (id.startsWith(WORKER_ID_PREFIX) || id.startsWith(MANAGER_ID_PREFIX)) continue;
    if (agent?.parentSession || agent?.parentId || agent?.origin === 'subagent') continue;
    if (normalizeWorkspace(agentWorkspace(agent)) !== target) continue;
    return { id, agent };
  }
  return null;
}

/**
 * 解析这次派发可用的在线父会话。startActivation 必须挂在在线会话下；
 * 定时重派在宿主启动、没有任何在线根会话时不能拿「当前调用者」去碰运气。
 * 返回 null 表示此刻没有可用的父会话。
 */
export function resolveWorkerParent({ agents, core, task, sessionId = null } = {}) {
  const candidates = [];
  try {
    const initiator = agents?.currentInitiator?.();
    if (initiator?.id) candidates.push(String(initiator.id));
  } catch {
    /* 不在 initiator 边界内（定时器/事件回调） */
  }
  if (task?.sessionId) candidates.push(String(task.sessionId));
  try {
    const router = core?.currentSessionId?.();
    if (router) candidates.push(String(router));
  } catch {
    /* 核心未记录当前会话 */
  }
  for (const id of candidates) {
    try {
      const parent = agents?.get?.(id);
      if (parent) return { parentId: id, parent, parentSource: 'direct' };
    } catch {
      /* 该候选会话不在线，换下一个 */
    }
  }
  const fallback = pickFallbackParentAgent(agents, { rootDir: core?.root, excludeId: sessionId });
  if (fallback) {
    return {
      parentId: fallback.id,
      parent: agents?.get?.(fallback.id) ?? fallback.agent,
      parentSource: 'workspace-root-fallback',
    };
  }
  return null;
}

/** 此刻是否至少有一个能接活的消息投递父会话（只读预检）。 */
export function hasAssignableParent(ctx, core, task) {
  const agents = serviceOf(ctx, 'agents');
  return resolveWorkerParent({ agents, core, task }) !== null;
}

/**
 * 候选 provider 名。只有带 `prepareContinuable()` 的本地 backend 才能用
 * `startActivation` 带上预留 childId 并保证首条消息被接收；`spawn` 与 `fork`
 * 是本机 DSH 默认注册的两个（见 dsh-subagent-spawn-in-process / dsh-subagent-fork-in-process）。
 */
const WORKER_PROVIDER_CANDIDATES = ['spawn', 'fork', 'local', 'default'];

/** 挑一个真实注册过的 provider；拿不到就回 null（别瞎猜 name 直接调用）。 */
function pickWorkerProvider(subagents, core) {
  const configured = (() => {
    try {
      return core?.config?.workerProvider ?? null;
    } catch {
      return null;
    }
  })();
  const names = configured ? [String(configured), ...WORKER_PROVIDER_CANDIDATES] : WORKER_PROVIDER_CANDIDATES;
  if (typeof subagents?.getProvider !== 'function') return WORKER_PROVIDER_CANDIDATES[0];
  for (const name of names) {
    try {
      if (subagents.getProvider(name)) return name;
    } catch {
      /* provider 未注册会抛，继续试下一个 */
    }
  }
  return null;
}

/** 带超时的宿主调用；超时只是 abort，错误由调用方归类。 */
async function withSignalTimeout(ms, run) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  timer.unref?.();
  try {
    return await run(controller.signal);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 申请一个执行会话并把派活消息送进去。
 * 返回结构永远是值，不抛错：
 *   { ok, sessionId?, code?, reason?, delivered, liveWorkers }
 */
export async function spawnWorker({
  ctx,
  core,
  task,
  targetFiles = [],
  signal,
  liveWorkers = null,
  maxLiveWorkers = null,
  mode = 'worker',
  prompt = null,
  sessionId: forcedSessionId = null,
} = {}) {
  const settings = core?.settings?.() ?? {};
  const agents = serviceOf(ctx, 'agents');
  const subagents = serviceOf(ctx, 'subagents');
  // startActivation 自己会建会话，所以只要有它，缺 agents.create 也还能工作。
  const canStartActivation = typeof subagents?.startActivation === 'function';
  if (typeof agents?.create !== 'function' && !canStartActivation) {
    return { ok: false, code: 'NO_AGENTS_SERVICE', reason: '宿主没有 agents.create（不是 DSH 宿主，或该服务未加载）', delivered: false, liveWorkers: 0, invoked: false };
  }
  const cap = Math.max(0, Number(maxLiveWorkers ?? settings.maxLiveWorkers ?? DEFAULT_MAX_LIVE_WORKERS));
  // `liveWorkers` lets the caller subtract orphans (sessions the board no longer
  // owns). Without it we fall back to every `worker-*` session in the host.
  const live = Array.isArray(liveWorkers) ? liveWorkers.length : Number.isFinite(liveWorkers) ? liveWorkers : liveWorkerAgents(ctx).length;
  if (live >= cap) {
    return { ok: false, code: 'WORKER_CAP', reason: `已达并发执行体上限 ${cap}（活着 ${live} 个）`, delivered: false, liveWorkers: live, invoked: false };
  }
  const sessionId = forcedSessionId ?? (mode === 'manager' ? managerSessionId(task?.id) : workerSessionId(task?.id));

  // 父会话：优先问宿主「谁在驱动这次调用」，其次用任务记录的来源会话
  // （自动入箱在事件回调里触发，没有 initiator；来源会话此刻仍在线），
  // 最后才退到 core 记录的全局会话。只接受 agents.get 能取到的在线会话；
  // 都不在线时如实回 ASSIGN_FAILED，而不是假装派成功了。
  const resolved = resolveWorkerParent({ agents, core, task, sessionId });
  const parentId = resolved?.parentId ?? null;
  const parent = resolved?.parent ?? null;
  const parentSource = resolved?.parentSource ?? null;
  const text = prompt ?? assignmentText({ task, project: task?.projectId ?? 'main', root: core.root, targetFiles });

  // 首选通道：ctx.subagents.startActivation —— 「一次调用同时建会话并投递首条
  // prompt」，且必须走带 prepareContinuable() 的本地 provider，子会话因此有
  // continuation state，后续 sendMessage / resume 才被宿主接受。
  // 只用 agents.create() 造出来的裸 agent 没有这层状态，生产上会回
  // `has no supported continuation state and cannot be resumed`（2026-11-28 实测
  // 于 t-128：会话建出来了，派活消息被拒，卡片回队列）。
  if (canStartActivation) {
    const provider = pickWorkerProvider(subagents, core);
    if (!provider) {
      return {
        ok: false,
        code: 'NO_AGENTS_SERVICE',
        reason: '宿主没有可用的 subagent provider（spawn / fork 都没注册）',
        delivered: false,
        liveWorkers: live,
        invoked: false,
      };
    }
    if (!parent) {
      return {
        ok: false,
        code: 'ASSIGN_FAILED',
        reason: '找不到可用父会话（currentInitiator / 来源会话 / Router 会话均离线，且没有同工作区在线根会话）',
        delivered: false,
        liveWorkers: live,
        invoked: false,
      };
    }
    try {
      const activation = await withSignalTimeout(ASSIGN_TIMEOUT_MS, (signalAt) => subagents.startActivation({
        provider,
        label: mode === 'manager' ? 'butler-manager' : 'butler-worker',
        prompt: [{ type: 'text', text }],
        parent,
        signal: signalAt,
        delivery: 'caller',
        childId: sessionId,
        cwd: core.root,
      }));
      const childId = String(activation?.childId ?? sessionId);
      return {
        ok: true,
        sessionId: childId,
        delivered: true,
        code: null,
        reason: null,
        handle: { sessionId: childId, dispose: () => activation?.dispose?.() },
        liveWorkers: live + 1,
        parentSource,
        invoked: true,
      };
    } catch (error) {
      const reason = String(error?.message ?? error).slice(0, 300);
      // 只有「这个宿主走不了本地 backend」才退回裸 agents.create；
      // 父会话不匹配 / provider 被替换这类错误要如实上报，让卡片回队列 + 退避，
      // 而不是拿降级路径把真实故障掩盖成「已派发」。
      if (!/UNSUPPORTED_CAPABILITY|local backend/i.test(reason)) {
        return { ok: false, code: 'SPAWN_FAILED', reason, delivered: false, liveWorkers: live, invoked: true };
      }
    }
  }

  let handle;
  try {
    handle = await agents.create({
      sessionId,
      meta: {
        cwd: core.root,
        ...(parentId ? { parentSession: parentId } : {}),
        origin: 'subagent',
        delegationDepth: 1,
      },
      signal,
    });
  } catch (error) {
    return {
      ok: false,
      code: 'SPAWN_FAILED',
      reason: String(error?.message ?? error).slice(0, 300),
      delivered: false,
      liveWorkers: live,
      invoked: true,
    };
  }

  let delivered = false;
  let assignError = null;
  if (parent && typeof subagents?.sendMessage === 'function') {
    try {
      const timeout = new AbortController();
      const timer = setTimeout(() => timeout.abort(), ASSIGN_TIMEOUT_MS);
      timer.unref?.();
      try {
        await subagents.sendMessage(parent, sessionId, [{ type: 'text', text }], { signal: timeout.signal });
        delivered = true;
      } finally {
        clearTimeout(timer);
      }
    } catch (error) {
      assignError = String(error?.message ?? error).slice(0, 300);
    }
  } else {
    assignError = parent ? 'subagents.sendMessage 不可用' : '找不到可用父会话（currentInitiator / 来源会话 / Router 会话均离线，且没有同工作区在线根会话）';
  }

  return {
    ok: true,
    sessionId,
    delivered,
    code: delivered ? null : 'ASSIGN_FAILED',
    reason: delivered ? null : assignError,
    handle,
    liveWorkers: live + 1,
    invoked: true,
  };
}

/**
 * 宿主支持哪一种执行体能力——工具回执里如实说明，不假装支持。
 * `ownedSessions`（可选）只数当前板子真正拥有的 worker 会话，
 * 这样历史孤儿不会把并发名额永久占满（P1-1）。
 */
export function executorCapabilities(ctx, { ownedSessions = null } = {}) {
  const all = liveWorkerAgents(ctx);
  const live = ownedSessions ? all.filter((agent) => ownedSessions.has(String(agent?.id ?? ''))).length : all.length;
  const agents = serviceOf(ctx, 'agents');
  const subagents = serviceOf(ctx, 'subagents');
  const canActivate = typeof subagents?.startActivation === 'function';
  return {
    // startActivation 自己建会话，所以缺 agents.create 时它仍然算「能开执行体」。
    canCreate: typeof agents?.create === 'function' || canActivate,
    // 投递首条消息有两条路：startActivation 直接带 prompt，或老的 sendMessage。
    canSend: typeof subagents?.sendMessage === 'function' || canActivate,
    canActivate,
    liveWorkers: live,
    totalWorkerSessions: all.length,
    orphans: ownedSessions ? all.length - live : 0,
  };
}
