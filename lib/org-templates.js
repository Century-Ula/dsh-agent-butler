/**
 * 组织模板（精简定稿版）：两级部门、八个职位族、三类常驻 Agent。
 *
 * - 技术中心：技术负责人（管理，不接交付单）、技术工程师（可派单）。
 * - 综合行政部：行政负责人（管理）、行政前台（可派单）。
 * - 测试运维/UI-UX 不是新的常驻角色，由技术工程师按任务承担；技术项目协调/架构师
 *   由技术负责人兼任。行政专员/前台同样由行政前台 Agent 承担。
 * - 总经理是 human 节点，只作汇报根，不创建 Agent。
 *
 * 旧模板 id（enterprise / simple）仅作为只读兼容别名，统一解析到 lean。
 * 纯数据 + 纯函数，不读磁盘。
 */

export const DEFAULT_TEMPLATE_ID = 'lean';

export const AGENT_CLASS_IDS = Object.freeze(['tech-lead', 'tech-engineer', 'admin-frontdesk']);

export const AGENT_CLASSES = Object.freeze([
  Object.freeze({
    id: 'tech-lead',
    name: '技术负责人 Agent',
    positions: ['tech-lead'],
    note: '技术中心统筹、分派、把关；兼任技术项目协调/架构师。',
  }),
  Object.freeze({
    id: 'tech-engineer',
    name: '技术工程师 Agent',
    positions: ['tech-engineer'],
    note: '统一承接研发/开发/测试/运维/UI-UX，按任务指定专长。',
  }),
  Object.freeze({
    id: 'admin-frontdesk',
    name: '行政前台 Agent',
    positions: ['admin-head', 'admin-frontdesk'],
    note: '行政、后勤、资产、接待与前台合并处理；负责人岗只做管理/审查。',
  }),
]);

const DEPARTMENTS = [
  {
    id: 'tech-center',
    name: '技术中心',
    headRoleId: 'tech-lead',
    templateId: 'lean',
    groups: [{ id: 'tech-group', name: '技术组', templateId: 'lean' }],
  },
  {
    id: 'admin',
    name: '综合行政部',
    headRoleId: 'admin-head',
    templateId: 'lean',
    groups: [{ id: 'admin-frontdesk-group', name: '行政前台组', templateId: 'lean' }],
  },
];

const POSITIONS = [
  {
    id: 'gm',
    name: '总经理/分管副总',
    departmentId: null,
    parentId: null,
    tier: 'governance',
    duties: ['review', 'patrol'],
    kinds: [],
    capacity: 1,
    oversightCapacity: 0,
    dispatchable: false,
    enabled: true,
    human: true,
    templateId: 'lean',
    agentClass: null,
    groupId: null,
    note: '汇报树根节点，由人担任；不创建 Agent，不参与派单与审查。',
  },
  {
    id: 'tech-lead',
    name: '技术负责人/技术总监',
    departmentId: 'tech-center',
    parentId: 'gm',
    tier: 'executive',
    duties: ['review', 'patrol'],
    kinds: [],
    capacity: 1,
    oversightCapacity: 12,
    dispatchable: false,
    enabled: true,
    human: false,
    templateId: 'lean',
    agentClass: 'tech-lead',
    groupId: 'tech-group',
    note: '技术中心负责人；统筹技术战略、架构、研发开发、交付与团队；兼任技术项目协调/架构师；只做管理、审查与巡查，不接交付卡。',
  },
  {
    id: 'tech-engineer',
    name: '技术工程师',
    departmentId: 'tech-center',
    parentId: 'tech-lead',
    tier: 'lane',
    duties: ['work'],
    kinds: ['code', 'doc', 'research', 'design', 'ops'],
    capacity: 14,
    oversightCapacity: 0,
    dispatchable: true,
    enabled: true,
    human: false,
    templateId: 'lean',
    agentClass: 'tech-engineer',
    groupId: 'tech-group',
    note: '技术组唯一交付入口：研发/开发/前端/后端/全栈/移动端/嵌入式，以及测试/自动化/运维/DevOps、UI/UX，按任务指定专长。',
  },
  {
    id: 'admin-head',
    name: '行政负责人/行政经理',
    departmentId: 'admin',
    parentId: 'gm',
    tier: 'executive',
    duties: ['review', 'patrol'],
    kinds: [],
    capacity: 1,
    oversightCapacity: 12,
    dispatchable: false,
    enabled: true,
    human: false,
    templateId: 'lean',
    agentClass: 'admin-frontdesk',
    groupId: 'admin-frontdesk-group',
    note: '综合行政部负责人；统筹行政、办公、后勤、资产、接待；只做管理、审查与巡查，不接交付卡。',
  },
  {
    id: 'admin-frontdesk',
    name: '行政前台',
    departmentId: 'admin',
    parentId: 'admin-head',
    tier: 'lane',
    duties: ['work'],
    kinds: ['admin'],
    capacity: 6,
    oversightCapacity: 0,
    dispatchable: true,
    enabled: true,
    human: false,
    templateId: 'lean',
    agentClass: 'admin-frontdesk',
    groupId: 'admin-frontdesk-group',
    note: '行政前台组唯一交付入口：行政专员/后勤/秘书/资产与前台/访客/电话/快递/会议室/公司形象合并处理。',
  },
];

/** 职位族是说明性映射，不创建额外 Agent；真正可派单的只有两个 lane。 */
export const POSITION_FAMILIES = Object.freeze([
  { id: 'tech-lead', family: '技术负责人/技术总监', departmentId: 'tech-center', groupId: 'tech-group', agentClass: 'tech-lead', note: '统筹技术战略、架构、研发开发、交付、团队' },
  { id: 'tech-engineer', family: '技术工程师', departmentId: 'tech-center', groupId: 'tech-group', agentClass: 'tech-engineer', note: '研发/开发/前端/后端/全栈/移动端/嵌入式，按任务指定' },
  { id: 'test-ops-engineer', family: '测试运维工程师', departmentId: 'tech-center', groupId: 'tech-group', agentClass: 'tech-engineer', note: '测试/自动化/运维/DevOps' },
  { id: 'ui-ux-designer', family: 'UI/UX设计师', departmentId: 'tech-center', groupId: 'tech-group', agentClass: 'tech-engineer', note: '界面与交互设计' },
  { id: 'tech-project-architect', family: '技术项目协调/架构师', departmentId: 'tech-center', groupId: 'tech-group', agentClass: 'tech-lead', note: '可由技术负责人兼任，不单设常驻' },
  { id: 'admin-head', family: '行政负责人/行政经理', departmentId: 'admin', groupId: 'admin-frontdesk-group', agentClass: 'admin-frontdesk', note: '行政、办公、后勤、资产、接待统筹' },
  { id: 'admin-specialist', family: '行政专员', departmentId: 'admin', groupId: 'admin-frontdesk-group', agentClass: 'admin-frontdesk', note: '行政/后勤/秘书/资产合并' },
  { id: 'receptionist', family: '前台/行政前台', departmentId: 'admin', groupId: 'admin-frontdesk-group', agentClass: 'admin-frontdesk', note: '访客、电话、快递、会议室、公司形象' },
]);

function clonePosition(position) {
  return {
    ...position,
    kinds: [...position.kinds],
    duties: [...position.duties],
  };
}

export const LEAN_TEMPLATE = Object.freeze({
  id: DEFAULT_TEMPLATE_ID,
  name: '精简定稿组织（2 部门 / 3 类常驻 Agent）',
  departments: DEPARTMENTS.map((department) => ({ ...department, groups: (department.groups ?? []).map((group) => ({ ...group })) })),
  positions: POSITIONS.map(clonePosition),
  agentClasses: AGENT_CLASSES.map((item) => ({ ...item, positions: [...item.positions] })),
  positionFamilies: POSITION_FAMILIES.map((item) => ({ ...item })),
});

/** 兼容旧导入名：旧模板 id 现在都指向唯一精简模板。 */
export const ENTERPRISE_TEMPLATE = LEAN_TEMPLATE;
export const SIMPLE_TEMPLATE = LEAN_TEMPLATE;

export const ORG_TEMPLATES = Object.freeze({ lean: LEAN_TEMPLATE });

/** 兼容旧调用：真正可派单的两条交付 lane。*/
export const LANES = Object.freeze(
  POSITIONS.filter((position) => position.dispatchable).map((position) => ({
    id: position.id,
    name: position.name,
    kinds: [...position.kinds],
    capacity: position.capacity,
    note: position.note,
    departmentId: position.departmentId,
    parentId: position.parentId,
    tier: position.tier,
    duties: [...position.duties],
    oversightCapacity: position.oversightCapacity,
    dispatchable: true,
    enabled: true,
    human: false,
    templateId: 'lean',
    agentClass: position.agentClass,
  })),
);

/** 模板视图（只读副本，避免调用方修改常量）。 */
export function templateList() {
  return Object.values(ORG_TEMPLATES).map((template) => ({
    id: template.id,
    name: template.name,
    departments: template.departments.length,
    positions: template.positions.length,
    lanes: template.positions.filter((p) => p.dispatchable).length,
    agentClasses: template.agentClasses.length,
  }));
}

/** 旧模板 id 仅作兼容别名，统一解析到唯一精简模板。 */
export function getTemplate(id) {
  const key = String(id ?? '');
  return ORG_TEMPLATES[key] ?? LEAN_TEMPLATE;
}

export function cloneTemplate(id) {
  const template = getTemplate(id);
  return {
    id: template.id,
    name: template.name,
    departments: template.departments.map((department) => ({ ...department, groups: (department.groups ?? []).map((group) => ({ ...group })) })),
    positions: template.positions.map(clonePosition),
    agentClasses: template.agentClasses.map((item) => ({ ...item, positions: [...item.positions] })),
    positionFamilies: template.positionFamilies.map((item) => ({ ...item })),
  };
}

export function isAgentClass(value) {
  return AGENT_CLASS_IDS.includes(String(value ?? ''));
}

export default {
  ORG_TEMPLATES,
  DEFAULT_TEMPLATE_ID,
  templateList,
  getTemplate,
  cloneTemplate,
  LANES,
  AGENT_CLASSES,
  AGENT_CLASS_IDS,
  POSITION_FAMILIES,
  isAgentClass,
};
