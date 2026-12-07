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
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ButlerCore } from './core.js';
import { createButlerTools } from './tools.js';
import { registerButlerRoutes } from './routes.js';
import { PACKAGE_VERSION, ROUTER_PROMPT, resolveConfig } from './config.js';
import { rememberRouter } from './wake.js';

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

const PACKAGE_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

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
  ctx.effect(() => {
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
    const timer = setTimeout(() => {
      try {
        const result = core.scanSessions({ maxSessions: 8, persist: true, limit: 12 });
        log(`session mining: scanned ${result.scanned} sessions, filed ${result.added} requests`);
      } catch (error) {
        log(`session mining failed: ${error?.message || error}`);
      }
    }, 4000);
    if (typeof timer.unref === 'function') timer.unref();
    return () => clearTimeout(timer);
  });

  // 2c) Watchdog sweep (v2.0.0) ---------------------------------------------
  // 巡查层的「定时消息驱动」：每 10 分钟自己扫一遍，只把 error 级别的发现写进
  // journal（卡死、work 失败等）。刻意不做自动修复——安静的 Worker 可能只是在
  // 长考，自动取消会误杀；把判断留给 Router 或人。
  const watchdogState = { last: null };
  ctx.effect(() => {
    const SWEEP_INTERVAL_MS = 10 * 60 * 1000;
    const sweep = () => {
      try {
        const report = core.watchdog();
        watchdogState.last = report;
        for (const finding of report.findings.filter((item) => item.severity === 'error').slice(0, 5)) {
          core.note('watchdog_finding', { kind: finding.kind, taskId: finding.taskId, detail: finding.detail });
        }
      } catch (error) {
        log(`watchdog sweep failed: ${error?.message || error}`);
      }
    };
    // v2.1.0 续跑：巡查只报，这里真的回收。
    // 租约是「我领了这张卡、到期前会续」的明确声明，没续就不是长考，是那边没了。
    //
    // v2.2.0（P0-2）：这里不再无条件重派。core.reclaimStale 自己会跳过
    // spawn_blocked、尊重退避时间，并把「申请失败」的卡送回队列——所以这个定时器
    // 不会再把「派发→失败→回收→重派」的抖动环转下去。
    const reclaim = async () => {
      try {
        const out = await core.reclaimStale({ redispatch: true });
        if (out.count > 0) {
          const skipped = Array.isArray(out.skipped) ? out.skipped : [];
          log(
            `lease sweep: reclaimed ${out.count} (redispatch ${out.redispatched.length}` +
              (skipped.length ? `, skipped ${skipped.map((item) => item.code).join('/')}` : '') +
              ')',
          );
        }
      } catch (error) {
        log(`lease sweep failed: ${error?.message || error}`);
      }
    };

    const first = setTimeout(() => {
      void reclaim();
    }, 120 * 1000);
    const firstSweep = setTimeout(sweep, 90 * 1000);
    if (typeof firstSweep.unref === 'function') firstSweep.unref();
    if (typeof first.unref === 'function') first.unref();
    const timer = setInterval(sweep, SWEEP_INTERVAL_MS);
    if (typeof timer.unref === 'function') timer.unref();
    const reclaimTimer = setInterval(() => {
      void reclaim();
    }, SWEEP_INTERVAL_MS);
    if (typeof reclaimTimer.unref === 'function') reclaimTimer.unref();
    return () => {
      clearTimeout(firstSweep);
      clearTimeout(first);
      clearInterval(timer);
      clearInterval(reclaimTimer);
    };
  });

  // 3) Optional web surfaces -------------------------------------------------
  if (resolved.serveRoutes) {
    const wire = (scope) => {
      try {
        scope.effect(() =>
          registerButlerRoutes(scope, {
            core,
            packageRoot: PACKAGE_ROOT,
            journalLimit: resolved.journalLimit,
            log,
          }),
        );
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
                return `【dsh-Agent-Butler 巡查】发现 ${errors.length} 项卡死/异常：${head}。用 butler_watchdog 看完整清单（含 hint），再决定打回、重派或取消。`;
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
