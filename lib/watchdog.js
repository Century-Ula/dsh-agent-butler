/**
 * 巡查层（v2.0.0）：外挂的架构师 / QA 主管视角。
 *
 * 为什么要有它：Router 和 Worker 都在「干活」，没人负责「看它们是否卡住」。
 * 卡片停在 review 三天、Worker 在 work 里原地打转、自动派发失败后没人手动补派、
 * 收件箱堆了 20 条没人拆 —— 这些都不会自己报错，只会慢慢烂在板上。
 *
 * 本模块只做纯计算：输入是已经读好的板子、journal、设置与组织表，输出是一串
 * finding。谁去修（自动取消 / 重新派发 / 提醒人）由调用方决定，这样巡查逻辑
 * 可以单测、也不会因为修一次就已经写坏板子。
 *
 * v2.1.0 加了 `lease_expired`：与 `stalled` 的区别是「有没有明确声明」。
 * 停滞只说明「没动静」，可能是长考；租约到期说明「领活的人承诺过会续，但没续」，
 * 所以前者只报，后者可以直接交给 reclaimStale() 回收重派。
 */

/** 默认「多久没动静算卡住」。45 分钟大致是一次深度任务的粒度，太短会误报。 */
export const DEFAULT_STALE_MINUTES = 45;

/** 上下文预算：同时活跃的会话超过这个数，人的注意力就开始崩（架构里写的是 3–5）。 */
export const MAX_ACTIVE_SESSIONS = 5;

/** 组织规模目标：架构文档写的是 20 人团队。它不是硬约束，只用来提示「容量对不上」。 */
export const TEAM_SIZE_TARGET = 20;

/** 收件箱积压阈值：超过就该催拆解，而不是继续往里塞。 */
export const INBOX_BACKLOG_LIMIT = 5;

const FATAL_STATUSES = new Set(['done', 'cancelled']);

const SEVERITY_ORDER = { error: 0, warn: 1, info: 2 };

function minutesSince(iso, now) {
  const time = Date.parse(iso ?? '');
  if (!Number.isFinite(time)) return null;
  return Math.max(0, Math.round((now - time) / 60000));
}

function pick(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : DEFAULT_STALE_MINUTES;
}

/**
 * 扫一遍板子，给出「需要人（或 Router）看一眼」的清单。
 *
 * @param {object} input
 * @param {Array} input.tasks 全部任务（`#publicTask` 形态）
 * @param {object} input.settings `settings.summary()` 的形态
 * @param {object} input.roster `roster.summary()` 的形态
 * @param {object} input.requests `requests.summary()` 的形态
 * @param {Array} input.journal 最近的 journal 条目（可空）
 * @param {number} [input.now] 单测注入的时间戳
 */
export function scanWatchdog({
  tasks = [],
  settings = {},
  roster = {},
  requests = {},
  journal = [],
  now = Date.now(),
} = {}) {
  const staleMinutes = pick(settings.staleMinutes);
  const findings = [];

  for (const task of tasks) {
    if (!task || FATAL_STATUSES.has(task.status)) continue;
    const idle = minutesSince(task.updatedAt ?? task.createdAt, now);

    if (task.status === 'work' || task.status === 'review') {
      if (idle !== null && idle >= staleMinutes) {
        findings.push({
          kind: 'stalled',
          severity: task.status === 'review' ? 'warn' : 'error',
          taskId: task.id,
          workerId: task.workerId ?? null,
          detail: `${task.id} 在 ${task.status} 停了 ${idle} 分钟（阈值 ${staleMinutes}）`,
          hint: task.status === 'review'
            ? '提交了却没人验收：用 butler_review_task 通过或打回，别让它挂在板上'
            : '用 butler_worker_logs 看它到底在干什么；确实卡住就 butler_review_task 打回重做',
        });
      }
    }

    // 租约过期：领活的一方声明过「到期前会续租」，没续就是真断了，不是长考。
    if ((task.status === 'work' || task.status === 'review') && task.leaseExpired === true) {
      const expiredFor = minutesSince(task.lease?.expiresAt, now);
      findings.push({
        kind: 'lease_expired',
        severity: 'error',
        taskId: task.id,
        workerId: task.workerId ?? null,
        detail: `${task.id} 租约已过期${expiredFor === null ? '' : ` ${expiredFor} 分钟`}（执行体 ${task.workerSession ?? '未创建'}）`,
        hint: '用 butler_reclaim_stale 收回并重派；确认还在干活就先 butler_heartbeat 续租',
      });
    }

    if (task.status === 'work' && !task.workerId) {
      findings.push({
        kind: 'no_worker',
        severity: 'error',
        taskId: task.id,
        workerId: null,
        detail: `${task.id} 在 work，但没有 workerId`,
        hint: '状态坏了：用 butler_cancel_task 收掉再重新拆一次，别让它永久占着执行中',
      });
    }

    if (task.status === 'queue' && task.autoDispatchError) {
      findings.push({
        kind: 'dispatch_failed',
        severity: 'warn',
        taskId: task.id,
        workerId: null,
        detail: `${task.id} 自动派发失败：${task.autoDispatchError}${task.autoDispatchNote ? ` · ${task.autoDispatchNote}` : ''}`,
        hint: '用 butler_dispatch_task 手动指定角色，或 butler_roster 调整容量/接受类型',
      });
    }

    // v2.2.0（P0-2）：执行体连续申请失败被阻断的卡不会自己好，必须有人修宿主
    // 再显式重派。巡查以 error 级点名，附上当时的错误码，省得再翻 journal。
    if (task.spawnBlocked) {
      findings.push({
        kind: 'spawn_blocked',
        severity: 'error',
        taskId: task.id,
        workerId: task.workerId ?? task.lastWorkerId ?? null,
        detail: `${task.id} 执行体连续 ${task.spawnFailCount ?? '?'} 次申请失败（${task.workerSpawnError ?? '未知'}），已停止自动重派`,
        hint: '先看 journal 里的 task_worker_spawn_failed 修好宿主（inject/服务），再 butler_dispatch_task{force:true} 重派；或换角色/取消',
      });
    } else if (task.status === 'queue' && task.retryNotBefore) {
      findings.push({
        kind: 'retry_backoff',
        severity: 'info',
        taskId: task.id,
        workerId: null,
        detail: `${task.id} 上次执行体申请失败，退避中，最早 ${task.retryNotBefore} 重派`,
        hint: '这是自动退避，不用处理；急用可 butler_dispatch_task{force:true}',
      });
    }

    if (task.status === 'review' && task.gate && task.gate.passed === false) {
      findings.push({
        kind: 'gate_failed',
        severity: 'warn',
        taskId: task.id,
        workerId: task.workerId ?? null,
        detail: `${task.id} 硬闸门未通过（${task.gate.failed ?? 0} 条规则失败）`,
        hint: '用 butler_review_task{status:"reject"} 打回，并写清楚缺什么；不要为了过得快就 force',
      });
    }
  }

  const openCount = Number(requests?.count ?? 0);
  if (openCount > INBOX_BACKLOG_LIMIT) {
    findings.push({
      kind: 'inbox_backlog',
      severity: 'warn',
      taskId: null,
      workerId: null,
      detail: `收件箱积压 ${openCount} 条待拆解（阈值 ${INBOX_BACKLOG_LIMIT}）`,
      hint: '用 butler_ingest_request 批量拆卡，无关的用 butler_ignore_request 关掉',
    });
  }

  for (const role of roster?.roles ?? []) {
    const inflight = Number(role.inflight ?? 0);
    const capacity = Math.max(1, Number(role.capacity ?? 1));
    if (role.enabled !== false && inflight > capacity) {
      findings.push({
        kind: 'role_overloaded',
        severity: 'warn',
        taskId: null,
        workerId: role.id,
        detail: `${role.name ?? role.id} 在制 ${inflight} > 容量 ${capacity}`,
        hint: '调大该角色容量，或把一部分活分给其它角色（butler_roster{action:"set"}）',
      });
    }
  }

  const activeSessions = new Set(
    tasks
      .filter((task) => task && !FATAL_STATUSES.has(task.status) && task.sessionId)
      .map((task) => task.sessionId),
  );
  if (activeSessions.size > MAX_ACTIVE_SESSIONS) {
    findings.push({
      kind: 'too_many_sessions',
      severity: 'info',
      taskId: null,
      workerId: null,
      detail: `同时有 ${activeSessions.size} 个会话的活在跑（建议 ≤ ${MAX_ACTIVE_SESSIONS}）`,
      hint: '人的注意力是瓶颈：先收掉旧会话的卡，再开新的',
    });
  }

  const capacity = Number(roster?.totals?.capacity ?? 0);
  if (capacity > 0 && capacity !== TEAM_SIZE_TARGET) {
    findings.push({
      kind: 'team_size',
      severity: 'info',
      taskId: null,
      workerId: null,
      detail: `当前组织容量 ${capacity}，架构目标是 ${TEAM_SIZE_TARGET}`,
      hint: '要扩容用 butler_roster{action:"set", capacity}；容量只是上限，不会自动招人',
    });
  }

  const recent = (journal ?? []).slice(-20);
  const failedBurst = recent.filter((entry) => entry?.severity === 'error').length;
  if (failedBurst >= 5) {
    findings.push({
      kind: 'error_burst',
      severity: 'warn',
      taskId: null,
      workerId: null,
      detail: `最近 20 条事件里有 ${failedBurst} 条错误`,
      hint: '先看 butler_worker_logs 定位共性原因，再决定是修流程还是修配置',
    });
  }

  findings.sort((a, b) => (SEVERITY_ORDER[a.severity] ?? 9) - (SEVERITY_ORDER[b.severity] ?? 9));

  return {
    scanned: tasks.length,
    staleMinutes,
    findings,
    summary: {
      total: findings.length,
      error: findings.filter((item) => item.severity === 'error').length,
      warn: findings.filter((item) => item.severity === 'warn').length,
      info: findings.filter((item) => item.severity === 'info').length,
      activeSessions: activeSessions.size,
      capacity,
    },
    verdict: findings.length === 0
      ? '巡查通过：没有卡住的卡、没有超载的角色、收件箱没有积压'
      : `巡查发现 ${findings.length} 项（error ${findings.filter((i) => i.severity === 'error').length} / warn ${findings.filter((i) => i.severity === 'warn').length} / info ${findings.filter((i) => i.severity === 'info').length}）`,
  };
}

export default { scanWatchdog, DEFAULT_STALE_MINUTES, MAX_ACTIVE_SESSIONS, TEAM_SIZE_TARGET, INBOX_BACKLOG_LIMIT };
