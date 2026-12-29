/**
 * 日志中文标签与噪声折叠（v1.2.0）
 *
 * 起因：面板把 journal 的原始 `type` 直接当正文渲染（`plugin_log 001` × 5 行），
 * 用户看到的是一串英文标识符，真正的事件（task_added / task_rejected）被埋掉。
 * 这里把「类型 → 人话」的映射收敛成单一数据源：
 * - 宿主侧（本文件）供 HTTP `/api/logs` 与测试使用；
 * - 浏览器 bundle 内嵌一份副本（client bundle 无法 import 宿主 ESM），
 *   由 `tests/log-labels.test.mjs` 做 parity 校验，防止两边漂移。
 *
 * 另一个职责是**漂移守护**：`tests/log-labels.test.mjs` 会扫描 `lib/*.js` 中
 * 所有 `type: '...'` 字面量，断言它们全部出现在 LOG_LABELS 里，反之亦然。
 */

/**
 * 类型词表。severity 只用于取色：
 * - ok   成功链路（绿）
 * - info 中性事件（默认色）
 * - warn 需要注意（打回、唤醒失败）
 * - error 出错
 */
export const LOG_LABELS = {
  task_added: { label: '新建任务', severity: 'info', template: (e) => `${e.title ? `「${e.title}」` : ''}规则 ${e.ruleCount ?? 0} 条` },
  task_dispatched: { label: '派发任务', severity: 'info', template: (e) => `→ ${e.workerId ?? '?'} · 文件 ${(e.targetFiles ?? []).length} 个` },
  artifact_submitted: { label: '提交工件', severity: 'info', template: (e) => `${e.artifact ?? ''}${e.gatePassed === false ? ' · 闸门未通过' : e.gatePassed === true ? ' · 闸门通过' : ''}` },
  task_approved: {
    label: '验收通过',
    severity: 'ok',
    template: (e) => (e.reviewer === 'auto-gate' ? '机器闸门自动通过' : e.forced ? '强制执行' : '通过'),
  },
  task_rejected: { label: '打回重做', severity: 'warn', template: (e) => (e.feedback ? `意见：${shorten(e.feedback, 40)}` : '') },
  router_notice: { label: '打回入箱', severity: 'warn', template: () => '已写入需求收件箱' },
  router_wake: { label: '唤醒前台', severity: 'info', template: (e) => (e.ok === false ? `未唤醒（${e.code ?? '?'}）` : '已唤醒 Router') },
  task_cancelled: { label: '取消任务', severity: 'warn', template: (e) => (e.reason ? `原因：${shorten(e.reason, 40)}` : '') },
  task_auto_cancelled: { label: '完成即收桌', severity: 'ok', template: () => '通过后自动关闭，不占泳道' },
  settings_updated: {
    label: '改设置',
    severity: 'info',
    template: (e) => [
      e.autoCancelOnDone === undefined ? null : `完成即关闭 ${e.autoCancelOnDone ? '开' : '关'}`,
      e.autoIngest === undefined ? null : `自动拆卡 ${e.autoIngest ? '开' : '关'}`,
      e.autoDispatch === undefined ? null : `自动派发 ${e.autoDispatch ? '开' : '关'}`,
      e.autoDeletePendingRequests === undefined ? null : `自动删除待处理信件 ${e.autoDeletePendingRequests ? '开' : '关'}`,
      e.captureIm === undefined ? null : `QQ 进箱 ${e.captureIm ? '开' : '关'}`,
    ].filter(Boolean).join(' · ') || '已更新',
  },
  // v2.0.0 巡查层：定时扫出来的问题与「在线改规矩」分开记，
  // 这样回看 journal 能分清「系统发现了什么」和「人改了什么」。
  task_worker_spawned: {
    label: '起执行体',
    severity: 'ok',
    template: (e) => `${e.sessionId ?? ''}${e.delivered ? ' 已收到派活' : ' 派活未送达'}`.trim(),
  },
  task_worker_spawn_failed: {
    label: '执行体失败',
    severity: 'error',
    template: (e) => `${e.code ?? ''}${e.reason ? ' · ' + shorten(e.reason, 60) : ''}`.trim(),
  },
  lease_heartbeat: {
    label: '续租',
    severity: 'info',
    template: (e) => `${e.taskId ?? ''} 续到 ${e.expiresAt ?? '?'}`.trim(),
  },
  lease_reclaimed: {
    label: '租约回收',
    severity: 'warn',
    template: (e) => `${e.taskId ?? ''} 回到待处理${e.workerId ? '（原 ' + e.workerId + '）' : ''}`,
  },
  lease_reclaim_failed: {
    label: '回收失败',
    severity: 'error',
    template: (e) => `${e.code ?? ''}${e.reason ? ' · ' + shorten(e.reason, 60) : ''}`.trim(),
  },
  oversight_member_assigned: {
    label: '监督单指派',
    severity: 'info',
    template: (e) => `${e.orderId ?? ''} → ${e.assigneeRole ?? e.assignee ?? '?'}`.trim(),
  },
  subagent_hard_failure: {
    label: '执行体申请失败',
    severity: 'error',
    template: (e) => `${e.callType ?? ''}${e.role ? ' · ' + e.role : ''} · ${e.code ?? 'FAILURE'}`.trim(),
  },
  // v2.9.0：从宿主拒绝文案里学到真实子会话上限（多半从默认 6 skip 到别的值）。
  host_capacity_learned: {
    label: '学到宿主名额上限',
    severity: 'info',
    template: (e) => `子会话上限 ${e.previous ?? '?'} → ${e.limit ?? '?'}`,
  },
  // v2.9.0：名额满不再算失败，回队列等名额。
  capacity_wait: {
    label: '名额满回队列',
    severity: 'warn',
    template: (e) => `${e.taskId ?? ''}${e.code ? ' · ' + e.code : ''}${e.at ? ' · 最早 ' + e.at : ''}`.trim(),
  },
  request_coalesced: {
    label: '合并重复需求',
    severity: 'info',
    template: (e) => `${e.requestId ?? ''}${e.originalCount ? ` · 合并 ${e.originalCount} 条` : ''}`.trim(),
  },
  // v2.2.0：执行体生命周期（P1-1）与抖动环抑制（P0-2）、归档（P1-4）各记一笔，
  // 这样「为什么这张卡没人干」在日志里能一眼看出来。
  worker_disposed: {
    label: '销毁执行体',
    severity: 'info',
    template: (e) => `${e.sessionId ?? ''}${e.reason ? ' · ' + shorten(e.reason, 40) : ''}`.trim(),
  },
  worker_dispose_failed: {
    label: '销毁失败',
    severity: 'warn',
    template: (e) => `${e.sessionId ?? ''}${e.reason ? ' · ' + shorten(e.reason, 60) : ''}`.trim(),
  },
  worker_dispose_skipped: {
    label: '无法销毁',
    severity: 'warn',
    template: (e) => `${e.sessionId ?? ''}（宿主没暴露销毁能力，只能等它自己结束）`,
  },
  task_spawn_blocked: {
    label: '执行体阻断',
    severity: 'error',
    template: (e) => `${e.taskId ?? ''} 连续 ${e.spawnFailCount ?? '?'} 次失败（${e.code ?? '?'}），已停自动重派`,
  },
  board_archived: {
    label: '归档旧卡',
    severity: 'info',
    template: (e) => `${e.count ?? 0} 张 · 超过 ${e.olderThanDays ?? '?'} 天`,
  },
  // v2.3.2（C3）：归档从「只有 HTTP 手动触发」变成「启动 + 每 6 小时自动跑」，
  // 自动那次要能和手动那次分开看，所以单独一个 type。
  board_archive_auto: {
    label: '自动归档',
    severity: 'info',
    template: (e) => `${e.count ?? 0} 张 · 板子 ${e.bytesBefore ?? '?'}B / 终态 ${e.terminalBefore ?? '?'} 张`,
  },
  // v2.8.0：WORKER_CAP 的卡不再留在 work 空占工位，由 sweep 收回队列等工位。
  stranded_requeued: {
    label: '无执行体收回队列',
    severity: 'warn',
    template: (e) => `${e.taskId ?? ''} · ${e.code ?? '?'} · 最早 ${e.retryNotBefore ?? '?'} 重派`,
  },
  stranded_sweep: {
    label: '无执行体清扫',
    severity: 'info',
    template: (e) => `检查 ${e.checked ?? 0} 张 · 收回 ${e.requeued ?? 0} 张`,
  },
  // v2.8.0：监督单收口——关掉已不可能被处理的孤儿单，并把关闭满 N 天的单搬出 board。
  oversight_pruned: {
    label: '监督单收口',
    severity: 'info',
    template: (e) => `关闭孤儿单 ${e.closedOrphans ?? 0} 张 · 归档 ${e.archived ?? 0} 张`,
  },
  // v2.8.1：宿主重启带走了执行体会话，卡上却还挂着 workerSession 与未到期租约。
  orphan_requeued: {
    label: '失联执行体收回队列',
    severity: 'warn',
    template: (e) => `${e.taskId ?? ''} · 旧会话 ${e.workerSession ?? '?'} · 最早 ${e.retryNotBefore ?? '?'} 重派`,
  },
  orphan_sweep: {
    label: '冷启动执行体对账',
    severity: 'info',
    template: (e) => `检查 ${e.checked ?? 0} 张 · 收回 ${e.requeued ?? 0} 张`,
  },
  // v2.3.2（C1）：同进程热重载时新实例接管旧实例，旧路由已被交还宿主。
  instance_superseded: {
    label: '实例接管',
    severity: 'warn',
    template: (e) => `旧 pid ${e.previousPid ?? '?'}（${e.previousVersion ?? '?'}）→ 新 pid ${e.pid ?? '?'}（${e.previousStartedAt ?? ''}）`,
  },
  // v2.3.2（C6）：会话挖掘的 worker 起不来，退回同步路径（会阻塞一次事件循环）。
  scan_worker_fallback: {
    label: '挖掘退回同步',
    severity: 'warn',
    template: (e) => `${shorten(String(e.reason ?? ''), 60)}`,
  },
  // v2.4.0 权力上移：待自查终审与巡查处置交给上游管理者。
  review_assigned: { label: '待自查指派', severity: 'info', template: (e) => `${e.taskId ?? ''} → ${e.assigneeName ?? e.assigneeRole ?? '?'}` },
  oversight_assigned: { label: '监督单指派', severity: 'info', template: (e) => `${e.orderId ?? ''} → ${e.assigneeName ?? e.assigneeRole ?? '?'}` },
  oversight_assign_failed: { label: '监督单指派失败', severity: 'warn', template: (e) => `${e.orderId ?? ''} · ${e.code ?? '?'}${e.reason ? ` · ${shorten(String(e.reason), 60)}` : ''}` },
  oversight_decided: { label: '监督单终审', severity: 'ok', template: (e) => `${e.orderId ?? ''} · ${e.decision ?? '?'}${e.reviewer ? ` · ${e.reviewer}` : ''}` },
  oversight_escalated: { label: '监督单升级', severity: 'warn', template: (e) => `${e.orderId ?? ''} → ${e.toName ?? e.toRole ?? '上级'}` },
  manager_redispatch_failed: { label: '管理者重派失败', severity: 'warn', template: (e) => `${e.taskId ?? ''} · ${e.code ?? '?'}${e.reason ? ` · ${shorten(String(e.reason), 60)}` : ''}` },
  patrol_sweep: { label: '管理者巡查', severity: 'info', template: (e) => `${e.patrolId ?? ''} · 发现 ${e.findings ?? 0} 项` },
  patrol_action: { label: '巡查处置', severity: 'info', template: (e) => `${e.patrolId ?? ''} · ${e.action ?? '?'}${e.taskId ? ` · ${e.taskId}` : ''}` },
  patrol_human_override: { label: '人工覆盖监督单', severity: 'warn', template: (e) => `${e.orderId ?? e.patrolId ?? ''} · ${shorten(String(e.reason ?? ''), 40)}` },
  org_template_applied: { label: '切换组织模板', severity: 'info', template: (e) => `${e.to ?? e.templateId ?? '?'} · ${e.positions ?? 0} 个职位` },
  rules_updated: { label: '改规则', severity: 'info', template: (e) => `卡住阈值 ${e.staleMinutes ?? '?'} 分钟 · 临时规则 ${e.extraChars ?? 0} 字` },
  lock_acquired: { label: '加锁', severity: 'info', template: (e) => `${e.resource ?? ''} ← ${e.agentId ?? ''}` },
  lock_released: { label: '解锁', severity: 'info', template: (e) => `${e.resource ?? ''}` },
  worker_released: { label: '释放 Worker', severity: 'info', template: (e) => `${e.agentId ?? ''} · 释放 ${(e.released ?? []).length} 个锁` },
  inbox_ack: { label: '处理打回', severity: 'ok', template: (e) => `已关闭 ${e.removed ?? 0} 条，剩 ${e.remaining ?? 0} 条` },
  request_captured: { label: '捕获需求', severity: 'info', template: (e) => `${e.chars ?? 0} 字 · 来自${e.source === 'panel' ? '面板' : '对话'}` },
  request_ingested: { label: '拆解需求', severity: 'ok', template: (e) => `${e.kind ?? '?'} → 建卡 ${(e.taskIds ?? []).length} 张` },
  request_ignored: { label: '忽略需求', severity: 'warn', template: (e) => (e.reason ? `原因：${shorten(e.reason, 40)}` : '') },
  request_deleted: { label: '自动删除待处理信件', severity: 'warn', template: (e) => (e.reason ? `原因：${shorten(e.reason, 40)}` : '已从收件箱物理删除') },
  role_updated: { label: '调整组织', severity: 'info', template: (e) => `角色 ${e.role ?? '?'}` },
  department_created: { label: '新增部门', severity: 'info', template: (e) => `部门 ${e.name ?? '?'}（${e.departmentId ?? '?'}）` },
  department_renamed: { label: '重命名部门', severity: 'info', template: (e) => `部门 ${e.name ?? '?'}（${e.departmentId ?? '?'}）` },
  department_deleted: { label: '删除部门', severity: 'warn', template: (e) => `部门 ${e.name ?? '?'}（${e.departmentId ?? '?'}）` },
  // v1.8.0：建卡即自动派人。和 request_auto_ingested（需求→卡）分开记，
  // 因为这两个开关可以各自关掉，日志要看得出是哪一层没跑。
  task_auto_dispatched: {
    label: '自动派发',
    severity: 'ok',
    template: (entry) => `${entry.taskId ?? ''} → ${entry.workerId ?? '?'}${entry.kindLabel ? ` · ${entry.kindLabel}活` : ''}`,
  },
  task_auto_dispatch_failed: {
    label: '自动派发失败',
    severity: 'error',
    template: (entry) => `${entry.taskId ?? ''} · ${entry.code ?? 'FAILED'}${entry.reason ? ` · ${entry.reason}` : ''}`,
  },
  request_auto_ingested: {
    label: '自动拆卡',
    severity: 'ok',
    template: (entry) => `建卡 ${(entry.taskIds ?? []).length} 张 · 派发 ${entry.dispatched ?? 0} 张${(entry.roles ?? []).length ? `（${entry.roles.join('、')}）` : ''}`,
  },
  request_auto_failed: {
    label: '自动拆卡失败',
    severity: 'error',
    template: (entry) => `${entry.code ?? 'FAILED'} · ${entry.reason ?? '需求留在收件箱等人工'}`,
  },
  request_reconciled: {
    label: '补齐拆解状态',
    severity: 'warn',
    template: (entry) => `复用已有卡 ${(entry.taskIds ?? []).join('、') || '0 张'}，未重复派发`,
  },
  backlog_scan_completed: {
    label: '积压巡查',
    severity: 'info',
    template: (entry) => entry.disabled
      ? `扫描 ${entry.scanned ?? 0} 条 · 自动拆解派发已关闭，未处理`
      : `扫描 ${entry.scanned ?? 0} 条 · 有工作 ${entry.withWork ?? 0} · 派发 ${entry.dispatched ?? 0} · 待清理 ${entry.pendingMarked ?? 0}（等待 ${entry.waiting ?? 0}） · 清理 ${entry.cleaned ?? 0} · 失败 ${entry.failed ?? 0}`,
  },
  request_cleanup_completed: {
    label: '清理无工作需求',
    severity: 'warn',
    template: (entry) => `${entry.cleanedAt ?? '?'} · 清理 ${entry.count ?? 0} 条${(entry.requestIds ?? []).length ? `：${entry.requestIds.join('、')}` : ''}`,
  },
  request_cleanup_record: {
    label: '待处理需求检测',
    severity: 'info',
    template: (entry) => `${entry.requestId ?? '?'} · ${entry.decision ?? '?'} → ${entry.result?.status ?? '?'}` +
      `${entry.result?.code ? `（${entry.result.code}）` : ''}${entry.hitCondition?.code ? ` · ${entry.hitCondition.code}` : ''}`,
  },
  queue_cleanup_round_completed: {
    label: '失败待处理卡巡查',
    severity: 'info',
    template: (entry) => `候选 ${entry.candidateTotal ?? 0} · 扫描 ${entry.scanned ?? 0} · 命中 ${entry.hits ?? 0} · 取消 ${entry.cancelled ?? 0} · 未命中 ${entry.missed ?? 0} · 失败 ${entry.failed ?? 0} · 顺延 ${entry.deferred ?? 0}`,
  },
  queue_cleanup_record: {
    label: '失败待处理卡检测',
    severity: 'info',
    template: (entry) => `${entry.taskId ?? '?'} · ${entry.detectedAt ?? '?'} · ${entry.decision ?? '?'} → ${entry.result?.status ?? '?'}` +
      `${entry.result?.code ? `（${entry.result.code}）` : ''}${entry.hitCondition?.rules?.length ? ` · ${entry.hitCondition.rules.join(', ')}` : ''}` +
      `${entry.result?.reason ? ` · ${shorten(String(entry.result.reason), 100)}` : ''}`,
  },
  queue_cleanup_round_failed: {
    label: '失败待处理卡巡查失败',
    severity: 'error',
    template: (entry) => `${entry.at ?? '?'} · ${entry.code ?? 'QUEUE_CLEANUP_ROUND_FAILED'} · ${shorten(String(entry.reason ?? ''), 120)}`,
  },
  backlog_scan_failed: {
    label: '积压巡查失败',
    severity: 'error',
    template: (entry) => `${entry.at ?? '?'} · ${entry.code ?? 'BACKLOG_SCAN_FAILED'} · ${shorten(String(entry.reason ?? ''), 120)}`,
  },
  session_scanned: { label: '挖掘会话', severity: 'info', template: (e) => `扫描 ${e.sessions ?? 0} 个会话 · 入箱 ${e.added ?? 0} 条` },
  plugin_log: { label: '插件事件', severity: 'info', template: (e) => `${e.message ?? ''}` },
  // 不是 journal 事件，而是旁路日志在角色面板时间线里的类型；
  // 收进词表是为了让「代码写出的每个 type 都能被翻译」这条守护不留例外。
  worker_log: { label: '旁路日志', severity: 'info', template: (e) => `${e.message ?? ''}` },
};

/** 所有已知类型。 */
export function logTypes() {
  return Object.keys(LOG_LABELS);
}

/** 是否已知类型。 */
export function isLogType(type) {
  return Object.prototype.hasOwnProperty.call(LOG_LABELS, String(type ?? ''));
}

/** 取中文标签；未知类型原样返回，绝不吞掉信息。 */
export function labelOf(type) {
  return LOG_LABELS[type]?.label ?? String(type ?? 'event');
}

/** 取严重级别；未知类型按 info。 */
export function severityOf(type) {
  return LOG_LABELS[type]?.severity ?? 'info';
}

/** 截断过长文本，保留省略号。 */
function shorten(text, max) {
  const value = String(text ?? '');
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

/**
 * 把一条 journal 记录翻译成可展示的三段：标签 / 细节 / 严重级别。
 * detail 里已经包含 taskId 的短码与类型特有细节，UI 不需要再拼原始字段。
 */
export function describeEntry(entry = {}) {
  const type = String(entry.type ?? 'event');
  const spec = LOG_LABELS[type];
  const detail = spec?.template ? String(spec.template(entry) ?? '') : '';
  return {
    type,
    label: spec?.label ?? type,
    severity: spec?.severity ?? 'info',
    detail,
    taskId: entry.taskId ?? null,
  };
}

/**
 * 折叠连续同类噪声：相邻且 (type, taskId) 相同的记录合并为一条，带 count。
 * 只折叠相邻，不跨事件折叠——顺序本身是信息。
 */
export function collapseRuns(entries = []) {
  const out = [];
  for (const entry of entries) {
    const key = `${entry?.type ?? ''}|${entry?.taskId ?? ''}`;
    const last = out[out.length - 1];
    if (last && last.__key === key) {
      last.count += 1;
      continue;
    }
    out.push({ ...entry, count: 1, __key: key });
  }
  for (const row of out) delete row.__key;
  return out;
}

/** 按 worker 分列（与 UI 的日志分栏一致），返回 [workerId, entries[]][]。 */
export function groupByWorker(entries = []) {
  const map = new Map();
  for (const entry of entries) {
    const who = entry?.workerId || 'router';
    if (!map.has(who)) map.set(who, []);
    map.get(who).push(entry);
  }
  return [...map.entries()];
}

export default {
  LOG_LABELS,
  logTypes,
  isLogType,
  labelOf,
  severityOf,
  describeEntry,
  collapseRuns,
  groupByWorker,
};
