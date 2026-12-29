/**
 * dsh-agent-butler — the Host half.
 *
 * Wires three surfaces onto one ButlerCore instance so every entry point
 * (tool, HTTP, MCP) observes the same board, locks and state machine:
 *   1. nine `butler_*` tools for the Router
 *   2. `/dsh-agent-butler/api/*` JSON routes for the kanban
 *   3. one short system-prompt section stating the delegation contract
 *
 * The Client half (lib/client.js) owns rendering and registers itself through
 * `window.__ModuleLoader__`; nothing here touches the DOM.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ButlerCore } from './core.js';
import { createButlerTools } from './tools.js';
import { registerButlerRoutes } from './routes.js';
import { PACKAGE_VERSION, ROUTER_PROMPT, resolveConfig } from './config.js';
import { rememberRouter } from './wake.js';
import { BACKLOG_FIRST_SCAN_MS } from './backlog.js';
import { QUEUE_CLEANUP_FIRST_SCAN_MS } from './queue-cleanup.js';
import { migrateRosterFile } from './roster.js';

export const name = 'dsh-agent-butler';
/**
 * v2.2.0（P0-1）：执行层要用的 `agents` 必须声明，但**只能写成字符串数组**。
 *
 * 为什么声明：v2.1.0 只声明了 `tools`，而执行层在 `spawnWorker()` 里读
 * `ctx.agents.create` / `ctx.subagents.sendMessage`。Cordis 对未声明的服务在
 * **属性访问**时就抛 `cannot get property "agents" without inject`——被 core 记成
 * SPAWN_THREW，生产上 37 次派发 0 成功。
 *
 * 为什么不能写成 `{ required, optional }`（2.2.0 踩过的真坑）：本机 DSH 内嵌的
 * cordis 里 `Inject.resolve()` 只认字符串数组或 checkProto 标记的 Inject 实例，
 * 普通对象会被解析成空 map，插件 fiber **永远不进入 apply()**——工具、journal、
 * systemPrompt 全都不出现，而且不报错。实测三种写法：
 *   ['tools']                                   → apply 正常执行
 *   { required: ['tools'], optional: [...] }    → apply 永不执行
 * 所以可选依赖只能靠在 apply 内 `ctx.inject([...], cb)` 动态注入，不能靠对象声明。
 *
 * 为什么不把 `subagents` 写进来：它由 agent-teams 一类插件提供，写进这里会让整个
 * 插件等依赖而不加载（连 26 个工具都没有）。`serviceOf()` 走的是
 * `ctx.get('subagents')`——cordis 里「不需要 inject 声明的读取路径」，拿不到就
 * 降级为「能建会话但投不了派活消息」，由 executorStatus() 如实上报。
 */
export const inject = ['tools', 'agents'];
export const VERSION = PACKAGE_VERSION;

/**
 * 进程级实例槽（v2.3.2 / C1）。
 *
 * 宿主热重载会把插件在**同一个进程里装第二遍**：旧实例的路由、工具、定时器
 * 都还活着，新实例的 26 条路由于是全部 `duplicate exact route` 失败，
 * `/api/*` 继续由旧实例应答（生产 journal 2026-12-14T06:48:02Z 实证：
 * 26 条 route register failed + registered 0/26）。
 *
 * 这里用 Symbol.for 的全局槽记录「当前活着的那个实例」，第二次 apply 先把旧
 * 实例的清理函数逆序跑完，再占用槽位。只靠数组清零（v2.3.1 的写法）不会把
 * 路由从宿主路由表里摘掉，所以必须两端配合：routes.js 返回真正的注销函数，
 * 这里负责在 supersede 时调用它。
 */
export const INSTANCE_KEY = Symbol.for('dsh-agent-butler:instance');

const PACKAGE_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const RETRY_SWEEP_FIRST_MS = 10_000;
const RETRY_SWEEP_INTERVAL_MS = 30_000;

/** Exported for the standalone MCP server and for tests. */
export function createButler(config = {}) {
  return new ButlerCore(config);
}

export function apply(ctx, config = {}) {
  const resolved = resolveConfig(ctx, config);
  const core = new ButlerCore(resolved);
  // v2.1.0：把宿主能力交给 core —— 没有这一句，派发永远只能在卡上写标签。
  try {
    core.useHost(ctx);
  } catch {
    /* 绑定失败时执行层会如实回 NO_HOST，不影响记账 */
  }

  const log = (line) => {
    try {
      core.store.journal({ type: 'plugin_log', message: String(line) });
    } catch {
      /* diagnostics must never break activation */
    }
  };

  log(`apply: root=${resolved.rootDir} project=${resolved.defaultProject}`);
  // v2.8.0：先清掉上次崩溃留下的 board.json.*.tmp（线上实测 10 个、约 30MB 的纯垃圾）。
  try {
    const swept = core.store.sweepStaleTmpFiles();
    if (swept.removed) log(`stale tmp swept: ${swept.removed} 个文件，${swept.bytes} 字节`);
  } catch (error) {
    log(`stale tmp sweep failed: ${String(error?.message ?? error)}`);
  }
  // v2.8.1：冷启动对账。宿主重启会带走上一进程的全部 worker 会话，卡上却还挂着
  // `workerSession` 和一份未到期的租约（默认 30 分钟），这段时间面板写「Worker 作业中…」
  // 而没人会回来交活。用 host.pid 判断「换了进程」才动手，同进程热重载不动。
  try {
    const pidFile = path.join(core.store.base, 'host.pid');
    let prevPid = null;
    try {
      prevPid = Number(fs.readFileSync(pidFile, 'utf8').trim()) || null;
    } catch {
      /* 首次运行没有记录，按冷启动处理 */
    }
    try {
      fs.writeFileSync(pidFile, String(process.pid), 'utf8');
    } catch {
      /* 写不了 pid 只是下次判断退化为冷启动，不影响主流程 */
    }
    if (!prevPid || prevPid !== process.pid) {
      const orphan = core.sweepOrphanWorkers();
      if (orphan.checked) log(`orphan sweep (cold start): 检查 ${orphan.checked} 张，收回 ${orphan.requeued} 张挂着失联执行体的卡`);
    }
  } catch (error) {
    log(`orphan sweep failed: ${String(error?.message ?? error)}`);
  }
  try {
    const migration = migrateRosterFile(core.store);
    if (migration.migrated) {
      log(`roster migrated: reason=${migration.reason} backup=${migration.backup}`);
    }
  } catch (error) {
    log(`roster migration failed: ${String(error?.message ?? error)}`);
  }

  // 进程级单例（v2.3.2 / C1）：见 INSTANCE_KEY 的注释。
  const startedAt = new Date().toISOString();
  const lifecycle = { disposers: [], disposed: false };
  /** 同一个 cleanup 只允许跑一次：effect 卸载与 supersede 都会碰它。 */
  const once = (fn) => {
    let done = false;
    return () => {
      if (done) return;
      done = true;
      fn();
    };
  };
  const trackEffect = (fn) => {
    ctx.effect(() => {
      const dispose = fn();
      if (typeof dispose !== 'function') return () => {};
      const guarded = once(dispose);
      lifecycle.disposers.push(guarded);
      return guarded;
    });
  };
  const instance = {
    pid: process.pid,
    startedAt,
    version: PACKAGE_VERSION,
    dispose() {
      if (lifecycle.disposed) return;
      lifecycle.disposed = true;
      for (const dispose of [...lifecycle.disposers].reverse()) {
        try {
          dispose();
        } catch {
          /* already gone */
        }
      }
      lifecycle.disposers.length = 0;
      if (globalThis[INSTANCE_KEY] === instance) {
        try {
          delete globalThis[INSTANCE_KEY];
        } catch {
          globalThis[INSTANCE_KEY] = null;
        }
      }
    },
  };
  const previousInstance = globalThis[INSTANCE_KEY];
  if (previousInstance && previousInstance !== instance && typeof previousInstance.dispose === 'function') {
    try {
      previousInstance.dispose();
      log(
        `instance superseded: previous pid=${previousInstance.pid} startedAt=${previousInstance.startedAt} ` +
          `version=${previousInstance.version} → pid=${instance.pid} startedAt=${instance.startedAt}`,
      );
      try {
        core.note('instance_superseded', {
          previousPid: previousInstance.pid ?? null,
          previousStartedAt: previousInstance.startedAt ?? null,
          previousVersion: previousInstance.version ?? null,
          pid: instance.pid,
          startedAt: instance.startedAt,
        });
      } catch {
        /* journal 写不进去不影响接管 */
      }
    } catch (error) {
      log(`instance supersede failed: ${error?.message || error}`);
    }
  }
  globalThis[INSTANCE_KEY] = instance;
  // 插件卸载时把自己从槽里摘掉，别让下一次热重载看到一条已经 disposed 的实例。
  ctx.effect(() => () => instance.dispose());

  // v2.2.0（P0-1 第二半）：动态注入一份「已登记 agents/subagents」的子上下文交给 core。
  // 模块级数组 inject 已经让 ctx.agents 合法；这里对 subagents（不写进模块声明的可选
  // 依赖）尤其重要——拿不到时回调不触发，执行层保持降级而不是崩溃。旧宿主没有
  // ctx.inject 时直接跳过，靠 serviceOf() 的 ctx.get(name) 兜底。
  // v2.2.1：自检结论必须写在「宿主已经绑好」之后，否则会先打一行 available=false 再打
  // 一行 available=true——日志顺序自己打自己的脸（生产 journal 09:02:30/09:02:31 实证）。
  let executorReadyLogged = false;
  const logExecutorReady = (phase) => {
    try {
      const status = core.executorStatus();
      executorReadyLogged = true;
      log(
        `executor ready (${phase}): available=${status.available} canCreate=${status.canCreate} canSend=${status.canSend} ` +
          `spawnWorkers=${status.spawnWorkers} live=${status.liveWorkers}/${status.maxLiveWorkers}${status.reason ? ` reason=${status.reason}` : ''}`,
      );
    } catch {
      /* 自检失败不影响激活 */
    }
  };
  if (typeof ctx.inject === 'function') {
    try {
      ctx.inject(['agents', 'subagents'], (scope) => {
        core.useHost(scope);
        logExecutorReady('after inject');
      });
    } catch (error) {
      log(`executor: 动态注入失败（${String(error?.message ?? error).slice(0, 120)}），退回属性访问`);
    }
  }

  // 1) Tools -----------------------------------------------------------------
  trackEffect(() => {
    const disposers = [];
    for (const base of createButlerTools(core)) {
      // Every tool call is also the moment we learn which session is driving
      // the board, so a UI reject has an address to wake later.
      const definition = {
        ...base,
        async execute(args, rest) {
          try {
            rememberRouter(core.store, ctx, { source: `tool:${base.name}` });
          } catch {
            /* remembering is best effort */
          }
          return base.execute(args, rest);
        },
      };
      try {
        const dispose = ctx.tools.register(definition);
        if (typeof dispose === 'function') disposers.push(dispose);
      } catch (error) {
        log(`tool register failed (${definition.name}): ${error?.message || error}`);
      }
    }
    log(`registered ${disposers.length || 'unknown'} butler tools`);
    return () => {
      for (const dispose of disposers) {
        try {
          dispose();
        } catch {
          /* already gone */
        }
      }
    };
  });

  // 2) Requirement capture ---------------------------------------------------
  // DSH emits `agent/inbox/inserted` whenever a message lands in an agent's live
  // inbox. That is the only hook needed: the user's own words become inbox rows
  // without the Router retyping them, and a filter drops our own wake notices.
  ctx.effect(() => {
    if (typeof ctx.on !== 'function') {
      log('agent/inbox/inserted unavailable: ctx.on missing — 需求收件箱只接受手动粘贴');
      return () => {};
    }
    let dispose;
    try {
      dispose = ctx.on('agent/inbox/inserted', (payload) => {
        try {
          const result = core.captureRequest({
            message: payload?.message,
            sessionId: payload?.agent?.id ?? null,
            agentId: payload?.agent?.id ?? null,
            source: 'inbox',
          });
          if (result?.captured) log(`request captured ${result.entry?.id} (${result.entry?.chars} chars)`);
        } catch (error) {
          // Capture must never break a user turn.
          log(`request capture failed: ${error?.message || error}`);
        }
      });
    } catch (error) {
      log(`request capture wiring failed: ${error?.message || error}`);
      return () => {};
    }
    return () => {
      try {
        if (typeof dispose === 'function') dispose();
      } catch {
        /* already gone */
      }
    };
  });

  // 2b) Cross-session mining (v1.3.0) ---------------------------------------
  // A brand-new conversation has an empty inbox even when the project is full of
  // unclaimed work. Mining the session archives on startup closes that gap without
  // the user re-typing anything; it is deferred off the load path, rate-limited and
  // best-effort, because a slow or unreadable archive must never block the plugin.
  ctx.effect(() => {
    const SCAN_MIN_INTERVAL_MS = 6 * 3600 * 1000;
    const state = (() => {
      try {
        return core.scanState();
      } catch {
        return { lastScanAt: null };
      }
    })();
    const last = state.lastScanAt ? Date.parse(state.lastScanAt) : 0;
    if (last && Date.now() - last < SCAN_MIN_INTERVAL_MS) {
      log('session mining skipped: scanned recently');
      return () => {};
    }
    const timer = setTimeout(async () => {
      try {
        // v2.3.2（C6 · 文档方案 6）：解压 + 提取搬进 worker，主线程不再被 0.7–3.3 秒堵死。
        // worker 起不来时 scanSessionsAsync 自己退回同步路径，行为与改动前一致。
        const result = await core.scanSessionsAsync({ maxSessions: 8, persist: true, limit: 12 });
        log(`session mining: scanned ${result.scanned} sessions, filed ${result.added} requests`);
      } catch (error) {
        log(`session mining failed: ${error?.message || error}`);
      }
    }, 4000);
    if (typeof timer.unref === 'function') timer.unref();
    return () => clearTimeout(timer);
  });

  // 2c) 管理者巡查（v3.0） ----------------------------------------------------
  // 巡查只建处置单并指派给问题所有者的直接上游；不再由定时器直接回收/重派卡片。
  // 回收、延期、调容量都必须由绑定该单的管理者在一张单内有界地决定。
  const watchdogState = { last: null };
  ctx.effect(() => {
    const PATROL_INTERVAL_MS = 5 * 60 * 1000;
    let busy = false;
    const patrol = async () => {
      if (busy) return;
      busy = true;
      try {
        const report = await core.runPatrol();
        watchdogState.last = core.watchdog();
        await core.retryOversight();
        const escalations = await core.escalateDueOversight();
        try {
          core.pruneLockMirrors();
        } catch {
          /* 剪枝失败不影响巡查 */
        }
        if (report.created?.length || escalations.checked) {
          log(`patrol: findings ${report.findings?.length ?? 0}, new orders ${report.created?.length ?? 0}, escalated ${escalations.checked}`);
        }
      } catch (error) {
        log(`patrol sweep failed: ${error?.message || error}`);
      } finally {
        busy = false;
      }
    };
    const firstSweep = setTimeout(() => { void patrol(); }, 90 * 1000);
    if (typeof firstSweep.unref === 'function') firstSweep.unref();
    const timer = setInterval(() => { void patrol(); }, PATROL_INTERVAL_MS);
    if (typeof timer.unref === 'function') timer.unref();
    return () => {
      clearTimeout(firstSweep);
      clearInterval(timer);
    };
  });

  // 3) Optional web surfaces -------------------------------------------------
  // 2d) 归档自动触发（v2.3.2 / C3 · 文档方案 1）------------------------------
  // board.json 无界增长是所有耗时的公共分母：归档能力 archiveTasks() 早就有，
  // 但除了 POST /api/archive 没有任何调用点，于是一块 464KB、99% 是终态卡的板子
  // 每轮询都要整读整解析。这里只加触发，不动归档逻辑本身。
  // 启动后 8 秒跑一次（避开加载峰），之后每 6 小时一次；阈值判定在 core.archiveIfNeeded。
  ctx.effect(() => {
    const run = (phase) => {
      try {
        const result = core.archiveIfNeeded();
        if (result?.count) {
          log(
            `board archive (${phase}): ${result.count} 张卡已归档，board.json ${result.bytesBefore}B（终态 ${result.terminalBefore} 张）→ 见 /api/health boardSize`,
          );
        } else if (phase === 'startup') {
          log(`board archive (${phase}): skipped ${result?.skipped ?? 'unknown'}`);
        }
      } catch (error) {
        log(`board archive failed (${phase}): ${error?.message || error}`);
      }
      // v2.8.0：监督单同步收口——关掉已不可能被处理的孤儿单（角色已删除 / 任务已终态），
      // 并把关闭满 3 天的单搬出 board。线上 494 张单里 96 张永远关不掉，一直在占载荷。
      try {
        const pruned = core.pruneOversight();
        if (pruned.closedOrphans || pruned.archived) {
          log(`oversight prune (${phase}): 关闭孤儿单 ${pruned.closedOrphans} 张，归档 ${pruned.archived} 张`);
        }
      } catch (error) {
        log(`oversight prune failed (${phase}): ${error?.message || error}`);
      }
    };
    const first = setTimeout(() => run('startup'), 8000);
    first.unref?.();
    const timer = setInterval(() => run('scheduled'), 6 * 60 * 60 * 1000);
    timer.unref?.();
    return () => {
      clearTimeout(first);
      clearInterval(timer);
    };
  });

  // 2e) 积压巡查（Unreleased）-------------------------------------------------
  // 启动 15 秒后首扫，此后按配置周期（默认 15 分钟）扫一遍 open 需求，
  // 每轮最多处理配置的批量（默认 200 条），超出部分顺延：
  // 会话有工作 → 自动拆解派发；无工作 → 标待清理，满固定 5 分钟后清除并写日志。
  // 定时器只负责触发；规则、锁、幂等和日志都在 core.sweepBacklog()，测试可直接调用。
  ctx.effect(() => {
    let inFlight = false;
    const intervalMs = resolved.requestCleanupIntervalMinutes * 60_000;
    const batchLimit = resolved.requestCleanupBatchLimit;
    const run = (phase) => {
      if (inFlight) return;
      inFlight = true;
      try {
        const result = core.sweepBacklog({ batchLimit });
        if (result.dispatched || result.cleaned || result.failed || result.deferred || phase === 'startup') {
          log(
            `backlog sweep (${phase}): scanned ${result.scanned}, dispatched ${result.dispatched}, ` +
              `pending ${result.pendingMarked}, cleaned ${result.cleaned}, failed ${result.failed}, ` +
              `deferred ${result.deferred}, limit ${result.batchLimit}` +
              (result.enabled ? '' : ' (disabled)'),
          );
        }
      } catch (error) {
        const detail = String(error?.message ?? error);
        try {
          core.note('backlog_scan_failed', {
            at: new Date().toISOString(),
            phase,
            code: error?.code ?? 'BACKLOG_SCAN_FAILED',
            reason: detail,
          });
        } catch (journalError) {
          log(`backlog scan failure could not be journaled: ${journalError?.message ?? journalError}`);
        }
        log(`backlog sweep failed (${phase}): ${detail}`);
      } finally {
        inFlight = false;
      }
    };
    const first = setTimeout(() => run('startup'), BACKLOG_FIRST_SCAN_MS);
    first.unref?.();
    const timer = setInterval(() => run('scheduled'), intervalMs);
    timer.unref?.();
    return () => {
      clearTimeout(first);
      clearInterval(timer);
    };
  });

  // 2f) 任务板待处理失败卡自动清理 ------------------------------------------
  // 与收件箱清理独立计时、独立限批；只处理 queue 且满足 core.cancelTask 复核条件的卡。
  // 启动 15 秒后首轮，其后按 queueCleanupIntervalMinutes（默认 15 分钟）循环。
  ctx.effect(() => {
    let inFlight = false;
    const intervalMs = resolved.queueCleanupIntervalMinutes * 60_000;
    const batchLimit = resolved.queueCleanupBatchLimit;
    const run = (phase) => {
      if (inFlight) return;
      // v2.9.0：默认不删卡。线上这些「失败证据」几乎全是宿主环境（子会话名额满、
      // 父会话离线），删掉等于把用户的需求静默作废。要清板就在设置里显式打开。
      try {
        if (core.settings().autoDeleteFailedQueueTasks !== true) return;
      } catch {
        return;
      }
      inFlight = true;
      try {
        const result = core.sweepFailedQueueTasks({ batchLimit });
        if (result.cancelled || result.failed || result.deferred || phase === 'startup') {
          log(
            `queue cleanup (${phase}): candidates ${result.candidateTotal}, eligible ${result.eligibleTotal}, ` +
              `scanned ${result.scanned}, hits ${result.hits}, cancelled ${result.cancelled}, ` +
              `missed ${result.missed}, failed ${result.failed}, deferred ${result.deferred}, ` +
              `limit ${result.batchLimit}`,
          );
        }
      } catch (error) {
        const detail = String(error?.message ?? error);
        try {
          core.store.journalStrict({
            type: 'queue_cleanup_round_failed',
            at: new Date().toISOString(),
            phase,
            code: error?.code ?? 'QUEUE_CLEANUP_ROUND_FAILED',
            reason: detail,
          });
        } catch (journalError) {
          log(`queue cleanup failure could not be journaled: ${journalError?.message ?? journalError}`);
        }
        log(`queue cleanup failed (${phase}): ${detail}`);
      } finally {
        inFlight = false;
      }
    };
    const first = setTimeout(() => run('startup'), QUEUE_CLEANUP_FIRST_SCAN_MS);
    first.unref?.();
    const timer = setInterval(() => run('scheduled'), intervalMs);
    timer.unref?.();
    return () => {
      clearTimeout(first);
      clearInterval(timer);
    };
  });

  // 2f) 到期重派 sweep：retryNotBefore 不只是一个展示字段。
  // 退避/同角色短冷却到期的卡由这里按工位空位重新派发；spawn_blocked 不碰。
  ctx.effect(() => {
    let busy = false;
    const run = async () => {
      if (busy) return;
      busy = true;
      try {
        // v2.8.0：先把「在 work/review 却没有执行体」的卡收回队列。2.7.x 只看 queue +
        // retryNotBefore，这类卡永远没人回头处理，只能等租约过期再由管理者回收。
        const stranded = core.sweepStrandedWork();
        if (stranded.requeued) log(`stranded sweep: 收回 ${stranded.requeued} 张无执行体的卡`);
        const result = await core.retryCooledTasks();
        if (result.redispatched || result.skipped) {
          log(`retry sweep: checked ${result.checked}, redispatched ${result.redispatched}, skipped ${result.skipped}`);
        }
      } catch (error) {
        log(`retry sweep failed: ${error?.message || error}`);
      } finally {
        busy = false;
      }
    };
    const first = setTimeout(() => { void run(); }, RETRY_SWEEP_FIRST_MS);
    first.unref?.();
    const timer = setInterval(() => { void run(); }, RETRY_SWEEP_INTERVAL_MS);
    timer.unref?.();
    return () => {
      clearTimeout(first);
      clearInterval(timer);
    };
  });

  if (resolved.serveRoutes) {
    // v2.3.2（C1）：路由注销函数必须进 lifecycle.disposers——supersede 时先把它跑掉，
    // 新实例才有干净的路径可注册。effect 卸载时同一个 once 守卫保证只跑一次。
    // 宿主可能在同一个实例里把 inject 回调触发两次（实测 07:53:15 冷启动：
    // apply 只跑一次，却出现 26 条 duplicate exact route）。路由表是全进程共享的，
    // 同一实例只允许装一次；换实例时由 supersede→dispose 先把旧路由摘掉。
    let routesInstalled = false;
    const installRoutes = (scope) => {
      if (routesInstalled) return () => {};
      try {
        const dispose = registerButlerRoutes(scope, {
          core,
          packageRoot: PACKAGE_ROOT,
          journalLimit: resolved.journalLimit,
          log,
        });
        routesInstalled = true;
        if (typeof dispose === 'function') {
          const guarded = once(dispose);
          lifecycle.disposers.push(guarded);
          return guarded;
        }
      } catch (error) {
        log(`routes wiring failed: ${error?.message || error}`);
      }
      return () => {};
    };
    const wire = (scope) => {
      try {
        if (typeof scope.effect === 'function') scope.effect(() => installRoutes(scope));
        else installRoutes(scope);
      } catch (error) {
        log(`routes wiring failed: ${error?.message || error}`);
      }
      return () => {};
    };

    try {
      if (typeof ctx.inject === 'function') {
        ctx.inject(['webServer'], wire);
      } else if (ctx.webServer) {
        ctx.effect(() => wire(ctx));
      }
    } catch (error) {
      log(`webServer injection failed: ${error?.message || error}`);
    }
  }

  // 4) Optional prompt section ----------------------------------------------
  if (resolved.promptSection) {
    const installPrompt = (scope) => {
      try {
        scope.effect(() =>
          scope.systemPrompt.section({
            name: 'agent-butler:router',
            order: 55,
            interpolate: false,
            // 函数形态（不是字符串）：巡查层可以在线改 `routerPromptExtra`，
            // 规则要在下一次组装提示词时就生效，而不是等重启。
            text: () => {
              try {
                const extra = core.rules().routerPromptExtra;
                return extra ? `${ROUTER_PROMPT}\n\n# Runtime rules (Watchdog, v2.1.0)\n\n${extra}` : ROUTER_PROMPT;
              } catch {
                return ROUTER_PROMPT;
              }
            },
          }),
        );
        // Open requirements: the Router sees the backlog without polling the
        // tool. One line, and empty (invisible) when nothing is waiting.
        scope.effect(() =>
          scope.systemPrompt.context({
            name: 'agent-butler:requests',
            order: 59,
            text: () => {
              try {
                const pending = core.requests({ status: 'open' });
                if (!pending.count) return '';
                const head = pending.requests
                  .slice(0, 3)
                  .map((row) => `${row.id}「${String(row.text).replace(/\s+/g, ' ').slice(0, 60)}」`)
                  .join('；');
                return `【dsh-Agent-Butler 需求收件箱】有 ${pending.count} 条待拆解需求：${head}。请用 butler_open_requests 查看，butler_ingest_request 建卡，无关的用 butler_ignore_request 关掉。`;
              } catch {
                return '';
              }
            },
          }),
        );
        // Guaranteed delivery path for UI rejections: the wake message is best
        // effort, this line is not. It is empty (and therefore invisible) while
        // the inbox is clean.
        scope.effect(() =>
          scope.systemPrompt.context({
            name: 'agent-butler:inbox',
            order: 60,
            text: () => {
              try {
                const pending = core.inbox();
                if (!pending.count) return '';
                const latest = pending.latest;
                const head = latest ? `最近一条：${latest.taskId}「${String(latest.feedback).slice(0, 120)}」` : '';
                return `【dsh-Agent-Butler 收件箱】有 ${pending.count} 条打回意见待处理（任务 ${pending.taskIds.join(', ')}）。${head} 请用 butler_list_tasks 查看后重新派发或 butler_cancel_task，处理完用 butler_ack_feedback 关闭提醒。`;
              } catch {
                return '';
              }
            },
          }),
        );
        // 巡查层的可见出口：只报 error 级（卡死/状态坏了），warn 级别留给
        // `butler_watchdog` 主动查询——常驻提示里塞 warn 会变成背景噪声。
        scope.effect(() =>
          scope.systemPrompt.context({
            name: 'agent-butler:watchdog',
            order: 61,
            text: () => {
              try {
                const report = watchdogState.last;
                if (!report) return '';
                const errors = report.findings.filter((item) => item.severity === 'error');
                if (errors.length === 0) return '';
                const head = errors.slice(0, 3).map((item) => `${item.taskId ?? '-'} ${item.detail}`).join('；');
      return `【dsh-Agent-Butler 巡查】发现 ${errors.length} 项卡死/异常：${head}。用 butler_watchdog 与 butler_patrol 查看卡在谁手里；处置由对应上游管理者执行，Router 只报告，不审批、不回收。`;
              } catch {
                return '';
              }
            },
          }),
        );
      } catch (error) {
        log(`prompt section failed: ${error?.message || error}`);
      }
      return () => {};
    };

    try {
      if (typeof ctx.inject === 'function') {
        ctx.inject(['systemPrompt'], installPrompt);
      } else if (ctx.systemPrompt) {
        ctx.effect(() => installPrompt(ctx));
      }
    } catch (error) {
      log(`systemPrompt injection failed: ${error?.message || error}`);
    }
  }

  // Expose the instance for other plugins/tests without creating a global.
  try {
    ctx.set?.('dshAgentButler', core);
  } catch {
    /* optional */
  }

  // 执行层自检结论写进 journal：用户/审查者一眼能看到「这次装上去到底能不能派活」，
  // 而不是等到 37 次派发失败之后才发现 inject 少声明了一个服务（P0-1）。
  // 正常路径已在 ctx.inject 回调里打印（那一刻宿主才真正绑好）；这里只兜旧宿主/注入失败
  // 的情况，避免再出现「先 false 后 true」的自相矛盾。
  if (!executorReadyLogged) logExecutorReady('no dynamic inject');

  log('apply complete');
}

export default { apply, createButler, inject, name, VERSION };
