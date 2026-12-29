/**
 * 管理者监督层：把「待自查」和「巡查」变成有归属、有权限、可升级的监督事项。
 *
 * 纯函数负责归属与文案；状态变更由 core 在写锁内完成。
 */
import { nearestManager } from './roster.js';

export const OVERSIGHT_KINDS = ['review', 'patrol'];
// v2.9.1：'human' 是合法状态——「找不到可审的角色/职位，只能交人工」。
// 旧版把它排除在枚举外（只在代码里当字符串用），于是校验、prune、面板状态表
// 都把它当「未知状态」：线上 25 张这样的单既不被收口也没人认领。
export const OVERSIGHT_STATUSES = ['unassigned', 'assigned', 'open', 'escalated', 'human', 'resolved', 'closed', 'cancelled'];
/** 已结状态：不再出现在轮询载荷里（前端只渲染未结的监督单）。 */
export const OVERSIGHT_TERMINAL = new Set(['resolved', 'closed', 'cancelled']);
export const DEFAULT_OVERSIGHT_MINUTES = 20;
export const MAX_LIVE_MANAGERS = 2;

/** 卡片执行角色的严格上游审查人；找不到就交人工（null）。 */
export function reviewerFor(roster, task) {
  const roleId = task?.workerId ?? task?.suggestedRole ?? null;
  if (!roleId) return null;
  const manager = nearestManager(roster, String(roleId), { duty: 'review' });
  if (!manager) return null;
  return { id: manager.id, name: manager.name };
}

/** 管理者本人负责的巡逻范围（自身子树）。 */
export function patrolScope(roster, managerId) {
  const positions = roster.positions ?? [];
  const children = new Map();
  for (const position of positions) {
    if (!position.parentId) continue;
    if (!children.has(position.parentId)) children.set(position.parentId, []);
    children.get(position.parentId).push(position);
  }
  const ids = new Set([managerId]);
  const walk = (id) => {
    for (const child of children.get(id) ?? []) {
      if (ids.has(child.id)) continue;
      ids.add(child.id);
      walk(child.id);
    }
  };
  walk(managerId);
  return ids;
}

function managerById(roster, id) {
  const position = (roster.positions ?? []).find((item) => item.id === id);
  if (!position || position.human) return null;
  if (position.enabled === false) return nearestManager(roster, position.parentId ?? position.id, { duty: 'patrol' });
  return position;
}

/**
 * 一条巡查发现归谁：任务类跟任务执行者，角色类跟角色自身，跨部门类跟职能负责人。
 * 负责人停用时沿自己的上级继续找，到顶返回 null（人工）。
 */
export function ownerForFinding(roster, finding, tasks = []) {
  if (finding.taskId) {
    const task = tasks.find((item) => item.id === finding.taskId);
    if (task) {
      const manager = nearestManager(roster, task.workerId ?? task.suggestedRole ?? '', { duty: 'patrol' });
      return manager ? { id: manager.id, name: manager.name, reason: '任务执行者的直接上游' } : null;
    }
  }
  if (finding.roleId) {
    const manager = nearestManager(roster, finding.roleId, { duty: 'patrol' });
    return manager ? { id: manager.id, name: manager.name, reason: '被超载角色的直接上游' } : null;
  }
  // 精简组织没有旧 enterprise.* 管理岗：团队规模问题交行政负责人（与行政前台同属
  // 常驻 Agent 类），错误突提交技术负责人；其余跨部门事项没有指定管理者，交人工。
  const roleId = finding.kind === 'team_size'
    ? 'admin-head'
    : finding.kind === 'error_burst'
      ? 'tech-lead'
      : null;
  if (!roleId) return null;
  const manager = managerById(roster, roleId);
  return manager ? { id: manager.id, name: manager.name, reason: '跨部门事项的职能负责人' } : null;
}

/** 去重指纹：同一对象、同一问题、同一版本只开一张处置单。 */
export function fingerprintOf(finding) {
  // 只认「哪类问题 + 哪个对象」，不把随时间变化的 detail 放进指纹：
  // 否则同一张超时卡每轮都会换指纹，既会重复建单，也会让 resolve 误判问题已消失。
  return [finding.kind ?? 'unknown', finding.taskId ?? '-', finding.roleId ?? finding.workerId ?? '-'].join('|');
}

/** 当前发现是否仍存在（用于处置单关闭前复核）。 */
export function findingStillPresent(report, order) {
  const fingerprint = order?.fingerprint;
  if (!fingerprint) return false;
  return (report.findings ?? []).some((finding) => fingerprintOf(finding) === fingerprint);
}

/** 规格化发现，补上归属与稳定指纹。 */
export function normalizeFindings(report, roster, tasks = []) {
  return (report.findings ?? []).map((finding) => {
    const owner = ownerForFinding(roster, finding, tasks);
    return {
      ...finding,
      roleId: finding.roleId ?? finding.workerId ?? null,
      ownerRole: owner?.id ?? null,
      ownerName: owner?.name ?? null,
      ownerReason: owner?.reason ?? '无可用管理者，交人工',
      fingerprint: fingerprintOf(finding),
    };
  });
}

export function managerReviewText({ task, assignment, managerName, project }) {
  return [
    `【dsh-Agent-Butler 待自查】监督单 ${assignment.id}`,
    `你是「${managerName ?? assignment.reviewerName}」，受组织汇报链指派，对任务 ${task.id} 做最终审查。`,
    '',
    `任务：${task.title}`,
    `执行角色：${task.workerId ?? task.suggestedRole ?? '未知'} · 项目：${project}`,
    `工件：${task.artifact?.ref ?? '（未提交，不应出现）'}`,
    `硬闸门：${task.gateReport?.passed ? '通过' : '未通过'}`,
    '',
    '验收标准：',
    ...String(task.acceptance ?? '').split(/\r?\n/).filter(Boolean).map((line) => `- ${line}`),
    '',
    '工作方式：',
    '1. 先调用 butler_self_check 查看同一份清单，再读工件核对；不要修改执行者的工件。',
    `2. 通过：butler_manager_review{assignment_id:"${assignment.id}", decision:"approve"}。`,
    `3. 打回：butler_manager_review{assignment_id:"${assignment.id}", decision:"reject", feedback:"具体、可执行的修改点"}。`,
    '4. 闸门未过或缺机判规则时不能通过，只能打回或上报；拿不准就升级，不要猜测。',
    `5. 做不了/超时：butler_manager_escalate{assignment_id:"${assignment.id}", reason:"..."}。`,
  ].join('\n');
}

export function managerPatrolText({ order, managerName }) {
  return [
    `【dsh-Agent-Butler 巡查处置单】${order.id}`,
    `你是「${managerName ?? order.assigneeName}」，这张处置单归你负责。`,
    '',
    `问题：${order.severity} · ${order.kind}`,
    `对象：${order.taskId ? `任务 ${order.taskId}` : order.roleId ? `角色 ${order.roleId}` : '全盘'}`,
    `详情：${order.detail}`,
    `建议：${order.hint ?? ''}`,
    `到期：${order.dueAt}`,
    '',
    '你可以用 butler_manager_patrol 查看本单，并执行受权动作：',
    '- nudge：催办，不改变任务状态；',
    '- extend：仅一次、不超过租约时长的延期；',
    '- reclaim：仅在租约过期或执行体不存在时，回收并可按原角色重派；',
    '- adjust_capacity：只能对本部门子角色做 ±1 的容量调整；',
    '- escalate：直属上级接手。',
    '关闭本单前系统会重新巡查；问题还在就只能继续或升级。不要 force，不要越权取消任务。',
  ].join('\n');
}

/**
 * 同一经理、同一角色的一批巡查处置单：一次激活，逐单核验、逐单处置。
 * 简报只列可核对事实；不替经理下结论，也不允许跨角色合并。
 */
export function managerPatrolBatchText({ orders = [], managerName, batchId, briefs = [] } = {}) {
  const lines = [
    `【dsh-Agent-Butler 巡查批次】${batchId ?? orders.map((order) => order.id).join(',')}`,
    `你是「${managerName ?? orders[0]?.assigneeName ?? ''}」，本批 ${orders.length} 张处置单都归你负责；同角色才合批。`,
    '工作方式：逐单调用 butler_manager_patrol 查看并执行受权动作；每单仍须你自己核验，不许只凭摘要放行或关闭。',
    '批次只共享这一次激活，不改变权限、处置动作、重新巡查或升级规则；不要 force，不要越权取消任务。',
  ];
  for (const order of orders) {
    const brief = briefs.find((item) => item.orderId === order.id) ?? {};
    lines.push(
      '',
      `### 处置单 ${order.id}`,
      `问题：${order.severity} · ${order.kind} · 责任角色：${order.assigneeRole ?? '未知'} · 角色：${order.roleId ?? '-'}`,
      `对象：${order.taskId ? `任务 ${order.taskId}` : order.roleId ? `角色 ${order.roleId}` : '全盘'} · 卡状态：${brief.taskStatus ?? '未知'} · 持有者：${brief.holder ?? '无'} · 租约：${brief.leaseExpiresAt ?? '无'}`,
      ...(Array.isArray(brief.roleWorkers) && brief.roleWorkers.length ? [`该角色在岗：${brief.roleWorkers.map((item) => `${item.taskId}=${item.holder ?? '无'}（租约 ${item.leaseExpiresAt ?? '无'}）`).join('；')}`] : []),
      `详情：${order.detail}`,
      `建议：${order.hint ?? ''} · 到期：${order.dueAt}`,
      `最近事件：${brief.lastEventAt ?? '无'} ${brief.lastEventType ?? ''} · 硬闸门：${brief.gatePassed == null ? '无记录' : brief.gatePassed ? '通过' : '未通过'}（${brief.gateEvaluated ?? 0} 项）`,
      `已尝试动作：${Array.isArray(brief.actions) && brief.actions.length ? brief.actions.join('；') : '无'}`,
    );
  }
  return lines.join('\n');
}

export default {
  reviewerFor,
  ownerForFinding,
  fingerprintOf,
  findingStillPresent,
  normalizeFindings,
  patrolScope,
  managerReviewText,
  managerPatrolText,
  managerPatrolBatchText,
};
