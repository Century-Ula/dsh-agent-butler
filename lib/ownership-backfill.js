/**
 * 存量任务卡「归属快照」回填（幂等、只加不改）。
 *
 * 背景：v2 归属快照字段 roleId / roleName / organizationId / organizationName 只写进了
 * 新建卡与派发流程；旧版本留下的卡（含 cancelled / 已归档的）没有这四个字段，
 * 界面与 #publicTask 只能显示「未归属」。本模块提供一个受支持的维护实现：
 *
 *   - 解析顺序固定为 roleId → suggestedRole → workerId → lastWorkerId，
 *     每一跳都只调用 roster.resolveOwnership（精确 id / 名称 / 旧别名表映射），
 *     不靠前缀猜测，也不编造部门。
 *   - 只补「空着的」归属字段；任何已有非空值都不覆盖，其余字段（status / history /
 *     lease / workerId / lastWorkerId / locks / artifact / gate ...）一律不碰。
 *   - 解析不到的卡列进 unresolved 清单（含缺失字段与尝试过的引用），不硬填。
 *   - apply=false（默认）只做只读预演，不取板锁、不备份、不写盘、不记 journal。
 *   - apply=true 时持有 BoardStore 物理板锁：先在锁内重新读取并计算，确认有可补项后
 *     用 BoardStore.backupBoardFile 备份当前 board.json，再用 BoardStore.writeBoard
 *     原子写回；没有任何可补项时整次调用不写盘、不产生备份（严格幂等）。
 *     写盘成功后用 BoardStore.journalStrict 记一条 type='ownership_backfilled' 的汇总。
 *
 * 注意：对运行中的现场看板执行 apply=true 前需取得人工/责任人的明确授权；默认
 * 入口 tools/backfill-ownership.mjs 是 dry-run，加 --apply 才落盘。
 */
import path from 'node:path';
import { ButlerError } from './store.js';
import { readRoster, resolveOwnership } from './roster.js';

export const OWNERSHIP_FIELDS = Object.freeze(['roleId', 'roleName', 'organizationId', 'organizationName']);
export const OWNERSHIP_REF_FIELDS = Object.freeze(['roleId', 'suggestedRole', 'workerId', 'lastWorkerId']);
export const BACKFILL_JOURNAL_TYPE = 'ownership_backfilled';

function present(value) {
  return value !== null && value !== undefined && String(value).trim() !== '';
}

function projectsOf(board) {
  return Object.entries(board?.projects ?? {}).filter(([, project]) => project && typeof project === 'object');
}

function tasksOf(project) {
  const tasks = project?.tasks;
  return tasks && typeof tasks === 'object' ? Object.entries(tasks) : [];
}

/** 返回任务卡缺失（空 / null / undefined / 纯空白）的归属字段名。 */
export function ownershipMissing(task) {
  if (!task || typeof task !== 'object') return [...OWNERSHIP_FIELDS];
  return OWNERSHIP_FIELDS.filter((field) => !present(task[field]));
}

/** 只读统计：按泳道给出总数 / 完整 / 缺归属（missing 按「缺任一归属字段的卡数」计）。 */
export function ownershipStats(board) {
  const byStatus = {};
  let total = 0;
  let complete = 0;
  let missing = 0;
  let partial = 0;
  for (const [, project] of projectsOf(board)) {
    for (const [, task] of tasksOf(project)) {
      if (!task || typeof task !== 'object') continue;
      total += 1;
      const missingFields = ownershipMissing(task);
      const status = typeof task.status === 'string' && task.status ? task.status : 'unknown';
      if (!byStatus[status]) byStatus[status] = { total: 0, complete: 0, missing: 0 };
      byStatus[status].total += 1;
      if (missingFields.length === 0) {
        complete += 1;
        byStatus[status].complete += 1;
      } else {
        missing += 1;
        byStatus[status].missing += 1;
        if (missingFields.length < OWNERSHIP_FIELDS.length) partial += 1;
      }
    }
  }
  return { total, complete, missing, partial, byStatus };
}

function planTask(roster, projectId, key, task) {
  const missingFields = ownershipMissing(task);
  if (missingFields.length === 0) return { state: 'complete', missingFields };
  const refs = [];
  for (const field of OWNERSHIP_REF_FIELDS) {
    if (!present(task[field])) continue;
    const ref = String(task[field]).trim();
    if (!refs.includes(ref)) refs.push(ref);
  }
  let ownership = null;
  let resolvedBy = null;
  for (const ref of refs) {
    const found = resolveOwnership(roster, ref);
    if (found) {
      ownership = found;
      resolvedBy = ref;
      break;
    }
  }
  if (!ownership) return { state: 'unresolved', missingFields, refs };
  const patch = {};
  for (const field of OWNERSHIP_FIELDS) {
    if (!missingFields.includes(field)) continue;
    if (present(ownership[field])) patch[field] = ownership[field];
  }
  if (Object.keys(patch).length === 0) return { state: 'unresolved', missingFields, refs };
  // 只读提示：已有非空值与本次解析结果不一致时如实记录，但保留原值（只加不改）。
  const preserved = {};
  for (const field of OWNERSHIP_FIELDS) {
    if (missingFields.includes(field)) continue;
    if (present(ownership[field]) && task[field] !== ownership[field]) {
      preserved[field] = { kept: task[field], resolved: ownership[field] };
    }
  }
  return { state: 'update', missingFields, refs, resolvedBy, patch, preserved };
}

/**
 * 对一组任务卡做回填计划（纯函数，不写盘）。
 * 返回的 updates 只包含要补的字段；unresolved 是解析不到归属的卡清单。
 */
export function planOwnershipBackfill(roster, tasks) {
  const updates = [];
  const unresolved = [];
  const conflicts = [];
  let total = 0;
  let complete = 0;
  let missing = 0;
  let index = 0;
  for (const item of tasks ?? []) {
    const task = item && typeof item === 'object' ? item : {};
    const key = task.id ?? String(index);
    index += 1;
    total += 1;
    const result = planTask(roster, null, key, task);
    if (result.state === 'complete') {
      complete += 1;
      continue;
    }
    missing += 1;
    if (result.state === 'unresolved') {
      unresolved.push({
        id: task.id ?? key,
        status: task.status ?? null,
        suggestedRole: task.suggestedRole ?? null,
        workerId: task.workerId ?? null,
        lastWorkerId: task.lastWorkerId ?? null,
        missing: result.missingFields,
        triedRefs: result.refs,
      });
      continue;
    }
    updates.push({
      id: task.id ?? key,
      key,
      projectId: null,
      status: task.status ?? null,
      resolvedBy: result.resolvedBy,
      patch: result.patch,
      ...(Object.keys(result.preserved).length ? { preserved: result.preserved } : {}),
    });
    if (Object.keys(result.preserved).length) conflicts.push({ id: task.id ?? key, preserved: result.preserved });
  }
  return { total, complete, missing, updates, unresolved, conflicts };
}

/** 对整个看板（所有项目）做回填计划（纯函数，不写盘）。 */
export function planBoardOwnership(roster, board) {
  const updates = [];
  const unresolved = [];
  const conflicts = [];
  let total = 0;
  let complete = 0;
  let missing = 0;
  for (const [projectId, project] of projectsOf(board)) {
    for (const [key, task] of tasksOf(project)) {
      if (!task || typeof task !== 'object') continue;
      total += 1;
      const result = planTask(roster, projectId, key, task);
      if (result.state === 'complete') {
        complete += 1;
        continue;
      }
      missing += 1;
      if (result.state === 'unresolved') {
        unresolved.push({
          id: task.id ?? key,
          projectId,
          status: task.status ?? null,
          suggestedRole: task.suggestedRole ?? null,
          workerId: task.workerId ?? null,
          lastWorkerId: task.lastWorkerId ?? null,
          missing: result.missingFields,
          triedRefs: result.refs,
        });
        continue;
      }
      updates.push({
        id: task.id ?? key,
        key,
        projectId,
        status: task.status ?? null,
        resolvedBy: result.resolvedBy,
        patch: result.patch,
        ...(Object.keys(result.preserved).length ? { preserved: result.preserved } : {}),
      });
      if (Object.keys(result.preserved).length) conflicts.push({ projectId, id: task.id ?? key, preserved: result.preserved });
    }
  }
  return { total, complete, missing, updates, unresolved, conflicts };
}

function countFields(updates) {
  const fieldsFilled = Object.fromEntries(OWNERSHIP_FIELDS.map((field) => [field, 0]));
  for (const update of updates) {
    for (const field of Object.keys(update.patch ?? {})) {
      if (field in fieldsFilled) fieldsFilled[field] += 1;
    }
  }
  return fieldsFilled;
}

function brief(stats) {
  return { total: stats.total, complete: stats.complete, missing: stats.missing, partial: stats.partial };
}

/**
 * 执行（或只读预演）归属回填。
 * @param {import('./store.js').BoardStore} store
 * @param {{apply?: boolean, tag?: string, keep?: number}} options
 */
export function backfillOwnership(store, { apply = false, tag = 'ownership-backfill', keep = 50 } = {}) {
  if (!apply) {
    const roster = readRoster(store);
    const board = store.readBoard({ bypassCache: true });
    const stats = ownershipStats(board);
    const plan = planBoardOwnership(roster, board);
    return {
      applied: false,
      dryRun: true,
      mode: 'dry-run',
      tag,
      backup: null,
      journaled: false,
      journalError: null,
      before: stats,
      after: stats,
      fieldsFilled: countFields(plan.updates),
      plan,
    };
  }

  const release = store.acquireBoardLock();
  let backup = null;
  let before = null;
  let after = null;
  let plan = null;
  let applied = false;
  try {
    // 锁内重新读组织与看板：计划基于即将写入的那一版数据。
    const roster = readRoster(store);
    const board = store.readBoard({ bypassCache: true });
    before = ownershipStats(board);
    plan = planBoardOwnership(roster, board);
    if (plan.updates.length > 0) {
      // 先备份当前 board.json；备份失败直接中止，绝不无备份写盘。
      backup = store.backupBoardFile(tag, keep);
      if (!backup) throw new ButlerError('BACKUP_FAILED', '回填前备份 board.json 失败，已中止，未写盘');
      let changed = 0;
      for (const update of plan.updates) {
        const task = board.projects?.[update.projectId]?.tasks?.[update.key];
        if (!task || typeof task !== 'object') continue;
        for (const [field, value] of Object.entries(update.patch)) {
          // 写入前再确认一次「只加不改」：已有非空值不覆盖。
          if (!present(task[field]) && present(value)) task[field] = value;
        }
        changed += 1;
      }
      if (changed > 0) {
        store.writeBoard(board);
        applied = true;
      }
    }
    after = applied ? ownershipStats(board) : before;
  } finally {
    release();
  }

  const fieldsFilled = countFields(applied ? plan.updates : []);
  let journaled = false;
  let journalError = null;
  if (applied) {
    try {
      store.journalStrict({
        type: BACKFILL_JOURNAL_TYPE,
        tag,
        backup: path.basename(backup),
        updated: plan.updates.length,
        fieldsFilled,
        before: brief(before),
        after: brief(after),
        unresolved: plan.unresolved.length,
        unresolvedIds: plan.unresolved.map((item) => item.id),
        conflicts: plan.conflicts.length,
      });
      journaled = true;
    } catch (error) {
      journalError = error instanceof Error ? error.message : String(error);
    }
  }

  return {
    applied,
    dryRun: false,
    mode: 'apply',
    tag,
    backup,
    journaled,
    journalError,
    before,
    after,
    fieldsFilled,
    plan,
  };
}

export default {
  OWNERSHIP_FIELDS,
  OWNERSHIP_REF_FIELDS,
  BACKFILL_JOURNAL_TYPE,
  ownershipMissing,
  ownershipStats,
  planOwnershipBackfill,
  planBoardOwnership,
  backfillOwnership,
};
