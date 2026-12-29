/**
 * 组织结构（v2）：公司式部门 / 职位 / 汇报链。
 *
 * 精简定稿版只有 2 个部门、5 个组织节点、3 类常驻 Agent：
 * 技术负责人 / 技术工程师 / 行政前台。`roles` 只列出真正可派单的交付入口
 * （tech-engineer、admin-frontdesk）；管理岗只做审查/巡查，不占交付容量。
 */
import fs from 'node:fs';
import path from 'node:path';
import { nowIso } from './store.js';
import { DEFAULT_TEMPLATE_ID, cloneTemplate, getTemplate, templateList, LANES, isAgentClass } from './org-templates.js';

export const DEFAULT_ROLES = LANES.map((lane) => ({ ...lane, kinds: [...lane.kinds] }));

// 历史角色别名只用于旧卡/旧日志的归属展示，以及旧 supervisor 记录找当前管理者。
// 新卡不再接受旧 lane id；旧 27 部门/5 条 lane 都不会回到 positions。
export const LEGACY_ROLE_ALIASES = Object.freeze({
  frontend: { lean: 'tech-engineer' },
  backend: { lean: 'tech-engineer' },
  docs: { lean: 'tech-engineer' },
  research: { lean: 'tech-engineer' },
  review: { lean: 'tech-engineer' },
  'dept-board': { lean: 'gm' },
  'dept-gm-office': { lean: 'gm' },
  'dept-strategy': { lean: 'tech-lead' },
  'dept-hr': { lean: 'admin-head' },
  'dept-admin': { lean: 'admin-head' },
  'dept-finance': { lean: 'gm' },
  'dept-audit-risk': { lean: 'gm' },
  'dept-legal': { lean: 'gm' },
  'dept-marketing': { lean: 'gm' },
  'dept-brand-pr': { lean: 'gm' },
  'dept-sales': { lean: 'gm' },
  'dept-ka': { lean: 'gm' },
  'dept-product': { lean: 'tech-lead' },
  'dept-rd': { lean: 'tech-engineer' },
  'dept-data': { lean: 'tech-engineer' },
  'dept-operations': { lean: 'admin-head' },
  'dept-cs': { lean: 'admin-head' },
  'dept-procurement': { lean: 'admin-head' },
  'dept-supply-chain': { lean: 'admin-head' },
  'dept-manufacturing': { lean: 'gm' },
  'dept-quality': { lean: 'tech-lead' },
  'dept-warehouse': { lean: 'admin-head' },
  'dept-project': { lean: 'tech-lead' },
  'dept-it': { lean: 'tech-engineer' },
  'dept-culture': { lean: 'admin-head' },
  'dept-investment': { lean: 'gm' },
  'dept-chief-engineer': { lean: 'tech-lead' },
  'sme-general-mgmt': { lean: 'gm' },
  'sme-marketing-sales': { lean: 'gm' },
  'sme-product-tech': { lean: 'tech-engineer' },
  'sme-ops-cs': { lean: 'admin-head' },
  'sme-supply-chain': { lean: 'admin-head' },
});

/** 当前唯一模板下，旧 id → 新角色/管理节点 id 的兼容映射。 */
export function legacyRoleAliases(templateId) {
  return Object.fromEntries(Object.entries(LEGACY_ROLE_ALIASES).map(([source, target]) => [source, target.lean]));
}

const ROLE_FIELDS = [
  'name', 'kinds', 'capacity', 'enabled', 'note',
  'parentId', 'departmentId', 'tier', 'duties', 'dispatchable',
  'oversightCapacity', 'human', 'templateId', 'agentClass', 'groupId',
];

export function rosterFile(store) {
  return path.join(store.base, 'roster.json');
}

function normalizeKinds(kinds) {
  return Array.isArray(kinds) ? [...new Set(kinds.filter((kind) => typeof kind === 'string' && kind))] : [];
}

function normalizePosition(raw, fallbackTemplate) {
  const id = String(raw.id);
  const capacity = Number(raw.capacity);
  const oversight = Number(raw.oversightCapacity);
  const tier = ['governance', 'executive', 'management', 'staff', 'lane'].includes(raw.tier) ? raw.tier : 'staff';
  const duties = Array.isArray(raw.duties) && raw.duties.length > 0
    ? [...new Set(raw.duties.filter((duty) => typeof duty === 'string'))]
    : ['work'];
  // 可派单 = 真正承接交付（duties 含 work）；只做 review/patrol 的管理岗不占交付入口。
  const dispatchable = (raw.dispatchable === true || (!('dispatchable' in raw) && normalizeKinds(raw.kinds).length > 0))
    && duties.includes('work');
  return {
    id,
    name: typeof raw.name === 'string' && raw.name ? raw.name : id,
    departmentId: raw.departmentId ?? null,
    parentId: raw.parentId ?? null,
    tier,
    duties,
    kinds: normalizeKinds(raw.kinds),
    capacity: Number.isFinite(capacity) ? Math.max(1, Math.min(20, capacity)) : 1,
    oversightCapacity: Number.isFinite(oversight) ? Math.max(0, Math.min(100, oversight)) : 0,
    dispatchable,
    enabled: raw.enabled !== false,
    human: raw.human === true,
    templateId: DEFAULT_TEMPLATE_ID,
    agentClass: isAgentClass(raw.agentClass) ? raw.agentClass : null,
    groupId: typeof raw.groupId === 'string' && raw.groupId ? raw.groupId : null,
    note: typeof raw.note === 'string' ? raw.note : '',
  };
}

/** 一份全新的默认组织：唯一精简模板（2 部门 / 3 类常驻 Agent / 2 个派单入口）。 */
export function defaultRoster(templateId = DEFAULT_TEMPLATE_ID, updatedAt = null) {
  const template = cloneTemplate(templateId);
  const positions = template.positions;
  return {
    version: 2,
    updatedAt,
    templateId: template.id,
    departments: template.departments,
    positions,
    roles: positions.filter((position) => position.dispatchable && position.duties.includes('work')),
  };
}

/**
 * 旧版扁平 roles（27 部门 / 5 lane）不再恢复成职位：统一收敛到精简定稿组织。
 * 保留函数签名，避免旧调用方在升级期报错。
 */
function migrateV1(parsed) {
  return defaultRoster(DEFAULT_TEMPLATE_ID);
}

/** 读取组织；文件缺失/损坏回落默认。旧 v1 自动补齐部门与汇报链。 */
export function readRoster(store) {
  try {
    const parsed = JSON.parse(fs.readFileSync(rosterFile(store), 'utf8'));
    if (!parsed || typeof parsed !== 'object') return defaultRoster();
    let roster;
    if (Array.isArray(parsed.positions) && parsed.positions.length > 0) {
      const template = DEFAULT_TEMPLATE_ID;
      const departments = Array.isArray(parsed.departments) && parsed.departments.length > 0
        ? parsed.departments.filter((d) => d && typeof d.id === 'string').map((d) => ({ ...d }))
        : getTemplate(template).departments.map((d) => ({ ...d }));
      const departmentIds = new Set(departments.map((department) => department.id));
      const positions = [];
      for (const raw of parsed.positions) {
        if (!raw || typeof raw.id !== 'string') continue;
        if (LEGACY_ROLE_ALIASES[raw.id]) continue;
        const position = normalizePosition(raw, template);
        // 旧版已经落盘的 v2 文件可能带着「可派单但无合法部门」的自定义交付角色；
        // 读回时降级保留（不删除数据）。纯管理节点（只有 review/patrol 职责）
        // 不承接交付单，允许没有部门，不能在这里一并误停用。
        if (position.dispatchable && position.duties.includes('work') && !departmentIds.has(position.departmentId)) {
          position.dispatchable = false;
          position.enabled = false;
          position.tier = 'staff';
        }
        positions.push(position);
      }
      roster = {
        version: 2,
        updatedAt: parsed.updatedAt ?? null,
        templateId: template,
        departments,
        positions,
      };
    } else if (Array.isArray(parsed.roles) && parsed.roles.length > 0) {
      roster = migrateV1(parsed);
      roster.updatedAt = parsed.updatedAt ?? null;
    } else {
      return defaultRoster();
    }
    roster.roles = roster.positions.filter((position) => position.dispatchable && position.duties.includes('work'));
    return roster;
  } catch {
    return defaultRoster();
  }
}

/** 原子写入 v2 组织文件。roles 只作兼容视图，不单独落盘。 */
export function writeRoster(store, roster) {
  fs.mkdirSync(store.base, { recursive: true });
  const positions = (Array.isArray(roster.positions) ? roster.positions : []).map((p) => normalizePosition(p, roster.templateId));
  const next = {
    version: 2,
    templateId: DEFAULT_TEMPLATE_ID,
    updatedAt: nowIso(),
    departments: Array.isArray(roster.departments)
      ? roster.departments.map((department) => ({ ...department, groups: Array.isArray(department.groups) ? department.groups.map((group) => ({ ...group })) : [] }))
      : [],
    positions,
  };
  const file = rosterFile(store);
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, file);
    return { ...next, roles: positions.filter((position) => position.dispatchable && position.duties.includes('work')) };
}

/**
 * 启动迁移：旧 v1 组织文件先备份原文件，再把规范化后的 v2 写回磁盘。
 * 对已经落盘的 v2 文件，只在仍含旧版伪部门或非法可派单角色时才重写；
 * 普通 v2 文件保持字节不变，避免每次启动制造无意义写入。
 */
export function migrateRosterFile(store) {
  const file = rosterFile(store);
  let rawText;
  let parsed;
  try {
    rawText = fs.readFileSync(file, 'utf8');
    parsed = JSON.parse(rawText);
  } catch {
    return { migrated: false, changed: false, reason: 'missing-or-unreadable' };
  }
  if (!parsed || typeof parsed !== 'object') return { migrated: false, changed: false, reason: 'invalid' };
  const legacy = !Array.isArray(parsed.positions) && Array.isArray(parsed.roles) && parsed.roles.length > 0;
  const polluted = Array.isArray(parsed.positions) && parsed.positions.some((position) => position && LEGACY_ROLE_ALIASES[position.id]);
  // 旧 enterprise / simple 模板或五条旧产线：直接收敛到唯一精简组织，不把旧职位当 custom 保留。
  const oldOrganization = parsed.templateId !== DEFAULT_TEMPLATE_ID
    || (Array.isArray(parsed.positions) && parsed.positions.some((position) => position && typeof position.id === 'string'
      && (/^(enterprise|simple)\./.test(position.id) || LEGACY_ROLE_ALIASES[position.id])));
  const departmentIds = new Set((Array.isArray(parsed.departments) ? parsed.departments : []).filter((d) => d && typeof d.id === 'string').map((d) => d.id));
  const orphanedDispatchable = Array.isArray(parsed.positions) && parsed.positions.some((position) => {
    if (!position || typeof position.id !== 'string' || LEGACY_ROLE_ALIASES[position.id]) return false;
    const normalized = normalizePosition(position, parsed.templateId);
    return normalized.dispatchable && normalized.duties.includes('work') && !departmentIds.has(normalized.departmentId);
  });
  if (!legacy && !polluted && !orphanedDispatchable && !oldOrganization) {
    return { migrated: false, changed: false, reason: 'current' };
  }
  const roster = defaultRoster(DEFAULT_TEMPLATE_ID);
  const backup = `${file}.pre-v2.bak`;
  if (fs.existsSync(backup)) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const alternate = `${file}.pre-v2-${stamp}.bak`;
    fs.copyFileSync(file, alternate);
    writeRoster(store, roster);
    return { migrated: true, changed: true, reason: legacy ? 'v1' : oldOrganization ? 'old-organization' : 'legacy-positions', backup: alternate };
  }
  fs.copyFileSync(file, backup);
  writeRoster(store, roster);
  return { migrated: true, changed: true, reason: legacy ? 'v1' : oldOrganization ? 'old-organization' : 'legacy-positions', backup };
}

/** 新增或调整一个角色/职位。旧字段继续可用，新字段用于组织树。 */
export function upsertRole(store, patch = {}) {
  const id = String(patch.id ?? '').trim();
  if (!id) {
    const error = new Error('角色 id 不能为空');
    error.code = 'INVALID_ROLE';
    throw error;
  }
  if ('agentClass' in patch && patch.agentClass !== null && patch.agentClass !== '' && !isAgentClass(patch.agentClass)) {
    const error = new Error(`常驻 Agent 类只能是 tech-lead / tech-engineer / admin-frontdesk：${String(patch.agentClass)}`);
    error.code = 'INVALID_AGENT_CLASS';
    throw error;
  }
  const roster = readRoster(store);
  if ('departmentId' in patch && patch.departmentId !== null && String(patch.departmentId).trim() !== '') {
    const departmentId = String(patch.departmentId).trim();
    if (!roster.departments.some((department) => department.id === departmentId)) {
      const error = new Error(`部门不存在：${departmentId}`);
      error.code = 'INVALID_DEPARTMENT';
      throw error;
    }
  }
  const index = roster.positions.findIndex((position) => position.id === id);
  const base = index >= 0
    ? roster.positions[index]
    : normalizePosition({ id, name: id, kinds: [], capacity: 1, enabled: true, dispatchable: true, tier: 'lane' }, 'custom');
  const merged = { ...base, kinds: [...base.kinds], duties: [...base.duties] };
  for (const field of ROLE_FIELDS) {
    if (!(field in patch)) continue;
    if (field === 'kinds') merged.kinds = normalizeKinds(patch.kinds);
    else if (field === 'duties') merged.duties = normalizeKinds(patch.duties);
    else if (field === 'capacity') {
      const capacity = Number(patch.capacity);
      merged.capacity = Number.isFinite(capacity) ? Math.max(1, Math.min(20, capacity)) : 1;
    } else if (field === 'oversightCapacity') {
      const value = Number(patch.oversightCapacity);
      merged.oversightCapacity = Number.isFinite(value) ? Math.max(0, Math.min(100, value)) : 0;
    } else if (field === 'enabled' || field === 'dispatchable' || field === 'human') {
      merged[field] = patch[field] !== false && (field === 'enabled' ? patch[field] !== false : patch[field] === true || (field === 'enabled'));
      if (field === 'enabled') merged.enabled = patch.enabled !== false;
      if (field === 'dispatchable') merged.dispatchable = patch.dispatchable === true;
      if (field === 'human') merged.human = patch.human === true;
    } else if (field === 'agentClass' || field === 'groupId') {
      merged[field] = patch[field] === null || patch[field] === undefined || patch[field] === '' ? null : String(patch[field]);
    } else {
      merged[field] = String(patch[field] ?? '');
    }
  }
  if (merged.human) merged.enabled = false;
  // 写盘前按落盘后的真实语义校验：可派单、启用中的「交付」职位必须有非空且
  // 存在于部门清单里的 departmentId。否则 readRoster 会把这条记录降级停用，
  // 表现为「upsertRole 返回 enabled/dispatchable=true，重读却不在 roles 里」。
  const candidate = normalizePosition(merged, roster.templateId);
  const candidateDepartmentId = candidate.departmentId === null || candidate.departmentId === undefined
    ? ''
    : String(candidate.departmentId).trim();
  const departmentExists = candidateDepartmentId !== ''
    && roster.departments.some((department) => department.id === candidateDepartmentId);
  if (candidate.dispatchable && candidate.enabled !== false && candidate.duties.includes('work') && !departmentExists) {
    const error = new Error(
      candidateDepartmentId
        ? `部门不存在：${candidateDepartmentId}`
        : `可派单职位「${candidate.name || id}」必须归属一个部门`,
    );
    error.code = 'INVALID_DEPARTMENT';
    throw error;
  }
  if (index >= 0) roster.positions[index] = merged;
  else roster.positions.push(merged);
  const written = writeRoster(store, roster);
  // 返回值以重读为准：让管理入口展示的 role 与 readRoster / rosterSummary 看到的一致。
  const persisted = readRoster(store).positions.find((position) => position.id === id);
  return { role: persisted ?? merged, roster: written };
}

/** 删除一个可派单角色（至少保留一个）。管理节点不可经此接口误删。 */
export function removeRole(store, id) {
  const roster = readRoster(store);
  const target = roster.positions.find((position) => position.id === String(id ?? ''));
  if (target && (!target.dispatchable || !target.duties?.includes('work'))) {
    const error = new Error('管理/职能职位不能作为派单角色删除');
    error.code = 'INVALID_ROLE';
    throw error;
  }
  const next = roster.positions.filter((position) => position.id !== String(id ?? ''));
  if (next.filter((position) => position.dispatchable && position.duties.includes('work')).length === 0) {
    const error = new Error('至少要保留一个角色');
    error.code = 'INVALID_ROLE';
    throw error;
  }
  return writeRoster(store, { ...roster, positions: next });
}

/** 新增部门：名称必填且不可重名，id 由服务端生成后永久稳定。 */
export function addDepartment(store, patch = {}) {
  const name = String(patch.name ?? '').trim();
  if (!name) {
    const error = new Error('部门名称不能为空');
    error.code = 'INVALID_DEPARTMENT';
    throw error;
  }
  const roster = readRoster(store);
  if (roster.departments.some((department) => department.name === name)) {
    const error = new Error(`部门已存在：${name}`);
    error.code = 'DEPARTMENT_EXISTS';
    throw error;
  }
  const slug = String(patch.id ?? '').trim().replace(/[^a-zA-Z0-9._-]/g, '');
  let id = slug || `dept.${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  while (roster.departments.some((department) => department.id === id)) id = `${id}_${Math.random().toString(36).slice(2, 5)}`;
  const department = { id, name };
  const written = writeRoster(store, { ...roster, departments: [...roster.departments, department] });
  return { department, roster: written };
}

/** 重命名部门：id 不变，所有挂在该部门的角色归属自动跟随。 */
export function renameDepartment(store, departmentId, name) {
  const targetId = String(departmentId ?? '').trim();
  const nextName = String(name ?? '').trim();
  if (!targetId || !nextName) {
    const error = new Error('部门 id 与新名称均不能为空');
    error.code = 'INVALID_DEPARTMENT';
    throw error;
  }
  const roster = readRoster(store);
  const index = roster.departments.findIndex((department) => department.id === targetId);
  if (index < 0) {
    const error = new Error(`部门不存在：${targetId}`);
    error.code = 'DEPARTMENT_NOT_FOUND';
    throw error;
  }
  if (roster.departments.some((department, i) => i !== index && department.name === nextName)) {
    const error = new Error(`部门已存在：${nextName}`);
    error.code = 'DEPARTMENT_EXISTS';
    throw error;
  }
  roster.departments[index] = { ...roster.departments[index], name: nextName };
  const written = writeRoster(store, roster);
  return { department: roster.departments[index], roster: written };
}

/** 删除部门：仍有职位挂在下面时拒绝，避免产生无归属角色。 */
export function deleteDepartment(store, departmentId) {
  const targetId = String(departmentId ?? '').trim();
  const roster = readRoster(store);
  const target = roster.departments.find((department) => department.id === targetId);
  if (!target) {
    const error = new Error(`部门不存在：${targetId}`);
    error.code = 'DEPARTMENT_NOT_FOUND';
    throw error;
  }
  // 只有仍启用的职位才算占用：停用/归档职位不参与派单，允许先停用再删除空部门。
  const occupied = roster.positions.filter((position) => position.departmentId === targetId && position.enabled !== false);
  if (occupied.length > 0) {
    const error = new Error(`部门「${target.name}」下仍有 ${occupied.length} 个启用中的职位，请先转移或停用后再删除`);
    error.code = 'DEPARTMENT_NOT_EMPTY';
    throw error;
  }
  const written = writeRoster(store, { ...roster, departments: roster.departments.filter((department) => department.id !== targetId) });
  return { removed: target, roster: written };
}

/** 当前模板（只读元数据）。 */
export function templates() {
  return templateList();
}

/**
 * 应用组织模板：唯一真实模板为 lean。旧模板 id 只作兼容入口，
 * 无论从哪个旧 id 进入都整体替换为精简定稿组织，旧部门/职位不再保留为可派单或启用节点。
 */
export function applyTemplate(store, templateId) {
  const requested = String(templateId ?? '');
  if (!['lean', 'enterprise', 'simple'].includes(requested)) {
    const error = new Error(`没有这个组织模板：${String(templateId ?? '')}`);
    error.code = 'INVALID_TEMPLATE';
    throw error;
  }
  const current = readRoster(store);
  const nextTemplate = cloneTemplate(DEFAULT_TEMPLATE_ID);
  const nextIds = new Set(nextTemplate.positions.map((position) => position.id));
  const removedPositions = current.positions.filter((position) => !nextIds.has(position.id)).length;
  const roster = { ...nextTemplate, templateId: DEFAULT_TEMPLATE_ID };
  const written = writeRoster(store, roster);
  return {
    templateId: DEFAULT_TEMPLATE_ID,
    departments: written.departments,
    roles: written.roles,
    positions: nextTemplate.positions.length,
    removedPositions,
    roster: written,
  };
}

/** 按交付角色统计工作负载。 */
export function loadOf(roster, tasks = []) {
  const map = new Map(roster.roles.map((role) => [role.id, { inflight: 0, done: 0, cancelled: 0, total: 0 }]));
  for (const task of tasks) {
    const roleId = task?.suggestedRole ?? null;
    const bucket = roleId ? map.get(roleId) : null;
    if (!bucket) continue;
    bucket.total += 1;
    if (task.status === 'work' || task.status === 'review') bucket.inflight += 1;
    else if (task.status === 'done') bucket.done += 1;
    else if (task.status === 'cancelled') bucket.cancelled += 1;
  }
  return map;
}

/** 选可派单角色：能力命中、启用、可派单；没有命中就留队列，不再乱塞给通才。 */
export function selectRole(kind, roster, load = new Map()) {
  const enabled = (roster.roles ?? []).filter((role) => role.enabled !== false && role.dispatchable !== false);
  if (enabled.length === 0) return { role: null, reason: '没有启用的角色' };
  const matched = enabled.filter((role) => role.kinds.includes(kind));
  if (matched.length === 0) return { role: null, reason: `没有能承接 ${kind} 的已启用角色` };
  const best = matched
    .map((role) => {
      const inflight = load.get(role.id)?.inflight ?? 0;
      const free = Math.max(0, role.capacity - inflight);
      return { role, inflight, free, util: inflight / Math.max(1, role.capacity), specificity: role.kinds.length };
    })
    .sort((a, b) => {
      if (a.specificity !== b.specificity) return a.specificity - b.specificity;
      if (b.free !== a.free) return b.free - a.free;
      if (a.util !== b.util) return a.util - b.util;
      return a.role.id.localeCompare(b.role.id);
    })[0];
  return { role: best.role, reason: `kind=${kind} 匹配 ${matched.length} 个可派单角色，优先最专职再比空闲度` };
}

/** 沿汇报链找最近的可用上游管理者（严格上溯，不返回自己，不返回人工）。 */
export function nearestManager(roster, roleId, { duty = 'review' } = {}) {
  const positions = roster.positions ?? [];
  const byId = new Map(positions.map((position) => [position.id, position]));
  const start = byId.get(roleId) ?? positions.find((position) => position.name === roleId);
  if (!start) {
    const aliasId = legacyRoleAliases(roster.templateId)[String(roleId ?? '')];
    const head = aliasId ? byId.get(aliasId) : null;
    if (!head) return null;
    // 旧版伪部门代表「整个部门」，所以它的负责人就是部门负责人本身；
    // 若该负责人未启用（简化版仅启用部分管理者），再沿其上级继续找。
    if (head.enabled !== false && head.human !== true && Array.isArray(head.duties) && head.duties.includes(duty)) return head;
    let current = head;
    const seen = new Set([head.id]);
    while (current?.parentId) {
      if (seen.has(current.parentId)) return null;
      const parent = byId.get(current.parentId);
      if (!parent) return null;
      seen.add(parent.id);
      if (parent.enabled !== false && parent.human !== true && Array.isArray(parent.duties) && parent.duties.includes(duty)) return parent;
      current = parent;
    }
    return null;
  }
  let current = start;
  const seen = new Set([start.id]);
  while (current?.parentId) {
    if (seen.has(current.parentId)) return null;
    const parent = byId.get(current.parentId);
    if (!parent) return null;
    seen.add(parent.id);
    if (parent.enabled !== false && parent.human !== true && Array.isArray(parent.duties) && parent.duties.includes(duty)) return parent;
    current = parent;
  }
  return null;
}

/** 某管理者负责的交付产线（子树内、可派单角色）。 */
export function subordinateRoles(roster, managerId) {
  const positions = roster.positions ?? [];
  const children = new Map();
  for (const position of positions) {
    if (!position.parentId) continue;
    if (!children.has(position.parentId)) children.set(position.parentId, []);
    children.get(position.parentId).push(position);
  }
  const result = [];
  const seen = new Set();
  const walk = (id) => {
    if (seen.has(id)) return;
    seen.add(id);
    for (const child of children.get(id) ?? []) {
      if (child.dispatchable) result.push(child);
      walk(child.id);
    }
  };
  walk(managerId);
  return result;
}

/** 组织概况：兼容旧 roles/loads，同时给出完整部门、职位、管理负载与模板列表。 */
export function summary(store, tasks = [], oversight = []) {
  const roster = readRoster(store);
  const template = getTemplate(roster.templateId);
  const load = loadOf(roster, tasks);
  const roles = roster.roles.map((role) => {
    const bucket = load.get(role.id) ?? { inflight: 0, done: 0, cancelled: 0, total: 0 };
    return {
      ...role,
      ...bucket,
      free: Math.max(0, role.capacity - bucket.inflight),
      overloaded: bucket.inflight > role.capacity,
      utilization: Number((bucket.inflight / Math.max(1, role.capacity)).toFixed(2)),
    };
  });
  const openOversight = (oversight ?? []).filter((item) => !['resolved', 'closed', 'cancelled'].includes(item.status));
  const positions = roster.positions.map((position) => {
    const mine = openOversight.filter((item) => item.assigneeRole === position.id);
    return {
      ...position,
      oversightOpen: mine.length,
      oversightReview: mine.filter((item) => item.kind === 'review').length,
      oversightPatrol: mine.filter((item) => item.kind === 'patrol').length,
      oversightOverloaded: position.duties?.includes('review') && mine.length > (position.oversightCapacity || 12),
      seniority: position.tier,
    };
  });
  return {
    updatedAt: roster.updatedAt,
    version: 2,
    templateId: roster.templateId,
    templates: templates(),
    departments: roster.departments,
    agentClasses: template.agentClasses,
    positionFamilies: template.positionFamilies,
    legacyAliases: legacyRoleAliases(roster.templateId),
    roles,
    positions,
    totals: {
      roles: roles.length,
      enabled: roles.filter((role) => role.enabled !== false).length,
      capacity: roles.reduce((sum, role) => sum + (role.enabled === false ? 0 : role.capacity), 0),
      inflight: roles.reduce((sum, role) => sum + role.inflight, 0),
      overloaded: roles.filter((role) => role.overloaded).length,
      positions: positions.length,
      departments: roster.departments.length,
      managers: positions.filter((position) => position.duties?.includes('review') && position.human !== true).length,
      agentClasses: template.agentClasses.length,
      oversightOpen: openOversight.length,
    },
  };
}

/**
 * 把角色落到组织：可派单角色必须同时在组织表里有合法部门。
 * roleRef 只接受当前启用且可派单的职位 id/显示名；旧 lane / 旧部门 id 不再
 * 被静默重定向为新角色，避免新需求继续写进已退场的组织标识。无合法部门不归属。
 */
export function resolveOwnership(roster, roleRef) {
  if (!roster || roleRef === null || roleRef === undefined || roleRef === '') return null;
  const ref = typeof roleRef === 'object' ? roleRef.id : String(roleRef).trim();
  if (!ref) return null;
  const positions = Array.isArray(roster.positions) ? roster.positions : [];
  const candidates = positions.filter((position) => position.dispatchable && position.enabled !== false && position.duties?.includes('work'));
  let role = candidates.find((position) => position.id === ref)
    ?? candidates.find((position) => position.name === ref)
    ?? null;
  if (!role) return null;
  const departmentId = role.departmentId ?? null;
  const organization = (roster.departments ?? []).find((department) => department.id === departmentId) ?? null;
  if (!organization) return null;
  return {
    roleId: role.id,
    roleName: role.name ?? role.id,
    organizationId: organization.id,
    organizationName: organization.name ?? organization.id,
  };
}

export default {
  DEFAULT_ROLES,
  rosterFile,
  defaultRoster,
  readRoster,
  writeRoster,
  migrateRosterFile,
  legacyRoleAliases,
  LEGACY_ROLE_ALIASES,
  upsertRole,
  removeRole,
  loadOf,
  selectRole,
  nearestManager,
  subordinateRoles,
  summary,
  templates,
  applyTemplate,
  resolveOwnership,
};
