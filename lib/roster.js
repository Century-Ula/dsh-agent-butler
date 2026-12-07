/**
 * 组织结构（v1.2.0）
 *
 * 目标：让 Router 不只是「派活」，而是知道**谁该接**。
 * 每个角色声明自己接哪些类型的需求（kinds）与在制容量（capacity），
 * 派发时可以据此选择负载最低的匹配角色，UI 的「组织」视图直接读这份文件。
 *
 * 存储：`.dsh-butler/roster.json`（小文件，整体读写；不拿 board 锁）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { nowIso } from './store.js';

/**
 * 默认组织：五条产线，覆盖 ingest 的五种需求类型。
 *
 * v2.0.0 按架构文档的「20 人团队」重排容量：6+5+3+3+3 = 20。
 * 容量不是「已经招了这么多人」，而是「这条产线最多能同时压多少活」——
 * 超过就会被巡查层标成 `role_overloaded`。
 */
export const DEFAULT_ROLES = [
  { id: 'frontend', name: '前端', kinds: ['code', 'design'], capacity: 6, enabled: true, note: '页面/组件/样式' },
  { id: 'backend', name: '后端', kinds: ['code', 'ops'], capacity: 5, enabled: true, note: '接口/脚本/部署' },
  { id: 'docs', name: '文档', kinds: ['doc'], capacity: 3, enabled: true, note: '说明/教程/变更记录' },
  { id: 'research', name: '研究', kinds: ['research'], capacity: 3, enabled: true, note: '方案调研/对比/评估' },
  { id: 'review', name: '验收', kinds: ['ops', 'code', 'doc', 'research', 'design'], capacity: 3, enabled: true, note: '硬闸门与回归' },
];

/** 角色允许改动的字段。 */
const ROLE_FIELDS = ['name', 'kinds', 'capacity', 'enabled', 'note'];

/** 组织文件绝对路径。 */
export function rosterFile(store) {
  return path.join(store.base, 'roster.json');
}

/**
 * 一份全新的默认组织。
 *
 * v2.2.0（P1-4）：`updatedAt` 默认是 null，不再是 `nowIso()`。
 * 之前「文件还没落盘」时每读一次就生成一个新时间戳，boardSnapshot 的
 * 响应体因此每次都变，ETag 永远对不上——3 秒轮询永远 200，缓存形同虚设。
 */
export function defaultRoster(updatedAt = null) {
  return {
    version: 1,
    updatedAt,
    roles: DEFAULT_ROLES.map((role) => ({ ...role, kinds: [...role.kinds] })),
  };
}

/** 读取组织；文件缺失/损坏一律回落到默认组织（不抛错，UI 不能因此白屏）。 */
export function readRoster(store) {
  try {
    const raw = fs.readFileSync(rosterFile(store), 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || !Array.isArray(parsed.roles) || parsed.roles.length === 0) return defaultRoster();
    return {
      version: Number(parsed.version) || 1,
      updatedAt: parsed.updatedAt ?? null,
      roles: parsed.roles
        .filter((role) => role && typeof role.id === 'string')
        .map((role) => ({
          id: role.id,
          name: typeof role.name === 'string' && role.name ? role.name : role.id,
          kinds: Array.isArray(role.kinds) ? role.kinds.filter((kind) => typeof kind === 'string') : [],
          capacity: Number.isFinite(role.capacity) ? Math.max(1, Number(role.capacity)) : 1,
          enabled: role.enabled !== false,
          note: typeof role.note === 'string' ? role.note : '',
        })),
    };
  } catch {
    return defaultRoster();
  }
}

/** 原子写入组织。 */
export function writeRoster(store, roster) {
  fs.mkdirSync(store.base, { recursive: true });
  const next = { ...roster, version: 1, updatedAt: nowIso() };
  const file = rosterFile(store);
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, file);
  return next;
}

/**
 * 新增或调整一个角色。
 * @param {object} patch 至少含 id；其余字段按 ROLE_FIELDS 覆盖
 */
export function upsertRole(store, patch = {}) {
  const id = String(patch.id ?? '').trim();
  if (!id) {
    const error = new Error('角色 id 不能为空');
    error.code = 'INVALID_ROLE';
    throw error;
  }
  const roster = readRoster(store);
  const index = roster.roles.findIndex((role) => role.id === id);
  const base = index >= 0 ? roster.roles[index] : { id, name: id, kinds: [], capacity: 1, enabled: true, note: '' };
  const merged = { ...base };
  for (const field of ROLE_FIELDS) {
    if (!(field in patch)) continue;
    if (field === 'kinds') {
      merged.kinds = Array.isArray(patch.kinds) ? patch.kinds.filter((kind) => typeof kind === 'string') : [];
    } else if (field === 'capacity') {
      const capacity = Number(patch.capacity);
      merged.capacity = Number.isFinite(capacity) ? Math.max(1, Math.min(20, capacity)) : 1;
    } else if (field === 'enabled') {
      merged.enabled = patch.enabled !== false;
    } else {
      merged[field] = String(patch[field] ?? '');
    }
  }
  if (index >= 0) roster.roles[index] = merged;
  else roster.roles.push(merged);
  const written = writeRoster(store, roster);
  return { role: merged, roster: written };
}

/** 删除一个角色（至少保留一个）。 */
export function removeRole(store, id) {
  const roster = readRoster(store);
  const next = roster.roles.filter((role) => role.id !== String(id ?? ''));
  if (next.length === 0) {
    const error = new Error('至少要保留一个角色');
    error.code = 'INVALID_ROLE';
    throw error;
  }
  return writeRoster(store, { ...roster, roles: next });
}

/**
 * 按角色统计负载。
 * @param {object} roster readRoster 结果
 * @param {Array} tasks 全部任务（含 suggestedRole / workerId / status）
 */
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

/**
 * 为某类需求挑一个角色：先按 kinds 匹配、再按 enabled、最后按在制数与容量的余量。
 * @returns {{role: object|null, reason: string}}
 */
export function selectRole(kind, roster, load = new Map()) {
  const enabled = roster.roles.filter((role) => role.enabled !== false);
  if (enabled.length === 0) return { role: null, reason: '没有启用的角色' };
  const matched = enabled.filter((role) => role.kinds.includes(kind));
  const pool = matched.length > 0 ? matched : enabled;
  const scored = pool
    .map((role) => {
      const inflight = load.get(role.id)?.inflight ?? 0;
      const free = Math.max(0, role.capacity - inflight);
      return {
        role,
        inflight,
        free,
        util: inflight / Math.max(1, role.capacity),
        // 专精度：一个角色声明的能力越多，它越是「兜底通才」。文档需求应该先给
        // 只接文档的角色，而不是给什么都接的验收角色——否则通才会把所有活吸走。
        specificity: Array.isArray(role.kinds) ? role.kinds.length : 99,
      };
    })
    .sort((a, b) => {
      if (a.specificity !== b.specificity) return a.specificity - b.specificity;
      if (b.free !== a.free) return b.free - a.free;
      if (a.util !== b.util) return a.util - b.util;
      return a.role.id.localeCompare(b.role.id);
    });
  const best = scored[0];
  return {
    role: best.role,
    reason: matched.length > 0
      ? `kind=${kind} 匹配 ${pool.length} 个角色，优先最专职（能力集最小）再比空闲度`
      : `无 ${kind} 专职角色，回落全局最空闲`,
  };
}

/** 组织概况：角色 + 负载 + 分配建议，给 UI「组织」视图与 boardSnapshot 用。 */
export function summary(store, tasks = []) {
  const roster = readRoster(store);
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
  return {
    updatedAt: roster.updatedAt,
    roles,
    totals: {
      roles: roles.length,
      enabled: roles.filter((role) => role.enabled !== false).length,
      capacity: roles.reduce((sum, role) => sum + (role.enabled === false ? 0 : role.capacity), 0),
      inflight: roles.reduce((sum, role) => sum + role.inflight, 0),
      overloaded: roles.filter((role) => role.overloaded).length,
    },
  };
}

export default {
  DEFAULT_ROLES,
  rosterFile,
  defaultRoster,
  readRoster,
  writeRoster,
  upsertRole,
  removeRole,
  loadOf,
  selectRole,
  summary,
};
