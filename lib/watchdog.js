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

import { severityOf } from './log-labels.js';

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
            ? '由卡片所属部门的上游管理者在「待自查」监督单里终审（通过或打回）；Router 只报告，不审批。'
            : '由卡片所属部门的上游管理者在巡查处置单里决定催办、延期或回收，并先核对执行体日志；Router 只报告。',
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
        hint: '由卡片的直属上游管理者在巡查处置单里决定催办、延期或回收重派；Router 不回收、不续租。',
      });
    }

    if (task.status === 'work' && !task.workerId) {
      findings.push({
        kind: 'no_worker',
        severity: 'error',
        taskId: task.id,
        workerId: null,
        detail: `${task.id} 在 work，但没有 workerId`,
        hint: '由上游管理者在巡查处置单里核对无执行人的卡片并决定重派、更正或作废；不要由 Router 直接改卡。',
      });
    }

    // v2.8.0：在 work/review 却没有执行体。2.7.x 只看 workerId，于是「派发成功、执行体
    // 没开出来」的卡（WORKER_CAP 等）不会产生任何发现，只能等 45 分钟后的 stalled。
    // 只在有证据时报：申请被工位上限挡住，或租约已经过期。
    // DISABLED / NO_HOST（只记账派发）不算异常——那种形态本来就没人开会话。
    if ((task.status === 'work' || task.status === 'review') && !task.workerSession
      && (task.workerSpawnError === 'WORKER_CAP' || task.leaseExpired === true)) {
      findings.push({
        kind: 'no_session',
        severity: 'error',
        taskId: task.id,
        workerId: task.workerId ?? null,
        detail: `${task.id} 在 ${task.status} 却没有执行体${task.workerSpawnError ? `（${task.workerSpawnError}）` : '（租约已过期）'}`,
        hint: '没有会话在干这张卡：由上游管理者在巡查处置单里回收重派，或等自动 sweep 把卡收回队列后按工位补派。',
      });
    }

    if (task.status === 'queue' && task.autoDispatchError) {
      findings.push({
        kind: 'dispatch_failed',
        severity: 'warn',
        taskId: task.id,
        workerId: null,
        detail: `${task.id} 自动派发失败：${task.autoDispatchError}${task.autoDispatchNote ? ` · ${task.autoDispatchNote}` : ''}`,
        hint: '由上游管理者核对角色归属、容量与接受类型并在权限内调整；Router 不直接改派或改组织。',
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
        hint: '先修好宿主执行服务（注入/子代理服务）；恢复后由上游管理者或人工按原角色重派，不要反复 force。',
      });
    } else if (task.status === 'queue' && task.retryNotBefore) {
      findings.push({
        kind: 'retry_backoff',
        severity: 'info',
        taskId: task.id,
        workerId: null,
        detail: `${task.id} 上次执行体申请失败，退避中，最早 ${task.retryNotBefore} 重派`,
        hint: '这是自动退避，通常无需操作；若持续失败，由上游管理者检查宿主执行服务。',
      });
    }

    if (task.status === 'review' && task.gate && task.gate.passed === false) {
      const failedCount = Number(task.gate.failed ?? (Array.isArray(task.gate.failedRules) ? task.gate.failedRules.length : 0));
      findings.push({
        kind: 'gate_failed',
        severity: 'warn',
        taskId: task.id,
        workerId: task.workerId ?? null,
        detail: `${task.id} 硬闸门未通过（${failedCount} 条规则失败${Array.isArray(task.gate.failedRules) && task.gate.failedRules.length ? `：${task.gate.failedRules[0]}` : ''}）`,
        hint: '由对应上游管理者在待自查监督单中打回并写明缺失项；闸门未过不能通过，也不要 force。',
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
      hint: '由 Router 在下一个对话回合处理需求收件箱；超过自动拆解上限时留给人工分批。',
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
        hint: '由该角色所属部门的上游管理者在巡查处置单里决定是否 ±1 调容或调配；Router 只报告。',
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
      hint: '由人工减少活跃会话，或由对应上游管理者处理过期执行体；Router 不直接回收。',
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
      hint: '组织与容量由人工在组织页维护；容量只是上限，不会自动招人。',
    });
  }

  // v2.9.1：原来数的是 `entry.severity === 'error'`，而 journal 条目里根本没有
  // severity 字段（严重级别是 log-labels 按 type 推出来的），所以这个发现永远不触发。
  // 现在按 type 查词表的 severity，并把「带失败码的事件」也算进去（有些事件是 warn 级
  // 但携带 code，比如 oversight_assign_failed）。
  const recent = (journal ?? []).slice(-20);
  const failedBurst = recent.filter((entry) => {
    if (!entry) return false;
    if (entry.severity === 'error') return true;
    if (severityOf(entry.type) === 'error') return true;
    return Boolean(entry.code) && /FAIL|THREW|ERROR|CAP|QUOTA/.test(String(entry.code).toUpperCase());
  }).length;
  if (failedBurst >= 5) {
    findings.push({
      kind: 'error_burst',
      severity: 'warn',
      taskId: null,
      workerId: null,
      detail: `最近 20 条事件里有 ${failedBurst} 条失败`,
      hint: '先看宿主与旁路日志定位共性原因，再由对应管理者处理；不要由 Router 直接批量重派。',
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
