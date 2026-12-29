import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { BoardStore } from '../lib/store.js';
import { tmpDir } from './_tmp.mjs';
import {
  DEFAULT_ROLES,
  applyTemplate,
  defaultRoster,
  loadOf,
  migrateRosterFile,
  nearestManager,
  readRoster,
  removeRole,
  resolveOwnership,
  rosterFile,
  selectRole,
  summary,
  upsertRole,
} from '../lib/roster.js';

function makeStore() {
  const root = tmpDir('ab-roster-');
  const store = new BoardStore(root);
  store.ensureLayout();
  return { root, store };
}

test('roster：精简定稿组织只有 2 部门、5 节点、3 类常驻 Agent、2 个派单入口', () => {
  const roster = defaultRoster();
  assert.equal(roster.templateId, 'lean');
  assert.deepEqual(roster.departments.map((item) => item.id), ['tech-center', 'admin']);
  assert.deepEqual(roster.positions.map((item) => item.id), ['gm', 'tech-lead', 'tech-engineer', 'admin-head', 'admin-frontdesk']);
  assert.deepEqual(roster.roles.map((role) => role.id), ['tech-engineer', 'admin-frontdesk']);
  assert.equal(DEFAULT_ROLES.length, 2);
  const covered = new Set(roster.roles.flatMap((role) => role.kinds));
  for (const kind of ['code', 'admin', 'doc', 'research', 'design', 'ops']) {
    assert.ok(covered.has(kind), `应有人接 ${kind}`);
  }
  assert.equal(roster.positions.find((item) => item.id === 'tech-lead').dispatchable, false, '管理岗不接交付单');
  assert.equal(roster.positions.find((item) => item.id === 'gm').human, true);
});

test('roster：缺失或损坏时回落缺省而不是抛错', () => {
  const { store } = makeStore();
  assert.equal(readRoster(store).positions.length, 5);
  fs.writeFileSync(rosterFile(store), '{ 半截 json', 'utf8');
  assert.equal(readRoster(store).positions.length, 5);
  assert.ok(!fs.existsSync(store.boardFile), '组织表不应该写 board.json');
});

test('roster：upsertRole 只覆盖传入字段（不传就不清空）', () => {
  const { store } = makeStore();
  const { role } = upsertRole(store, { id: 'tech-engineer', capacity: 4 });
  assert.equal(role.capacity, 4);
  assert.equal(role.name, '技术工程师', '未传 name 时保留原名');
  assert.deepEqual(role.kinds, ['code', 'doc', 'research', 'design', 'ops'], '未传 kinds 时保留原能力');
  assert.equal(role.agentClass, 'tech-engineer');
  assert.equal(role.groupId, 'tech-group');
  const { role: renamed } = upsertRole(store, { id: 'tech-engineer', name: '技术工程师（研发交付）' });
  assert.equal(renamed.name, '技术工程师（研发交付）');
  assert.equal(renamed.capacity, 4, '改名不应重置容量');
});

test('roster：容量夹在 1..20，agentClass 只允许三类，id 必填', () => {
  const { store } = makeStore();
  const { role } = upsertRole(store, {
    id: 'automation-helper', name: '自动化助手', departmentId: 'tech-center', groupId: 'tech-group',
    agentClass: 'tech-engineer', kinds: ['ops'], capacity: 99,
  });
  assert.equal(role.capacity, 20);
  assert.equal(role.agentClass, 'tech-engineer');
  assert.equal(readRoster(store).roles.length, 3);
  assert.throws(() => upsertRole(store, { capacity: 3 }), (error) => error.code === 'INVALID_ROLE');
  assert.throws(
    () => upsertRole(store, { id: 'bad.class', name: '第四类常驻', departmentId: 'tech-center', agentClass: 'review-bot', kinds: ['code'] }),
    (error) => error.code === 'INVALID_AGENT_CLASS',
  );
  const { role: tiny } = upsertRole(store, { id: 'automation-helper', capacity: 0 });
  assert.equal(tiny.capacity, 1);
});

test('roster：无部门/非法部门的新可派单角色被拒 INVALID_DEPARTMENT，且不写盘', () => {
  const { store } = makeStore();
  upsertRole(store, { id: 'tech-engineer', capacity: 2 });
  const before = fs.readFileSync(rosterFile(store), 'utf8');
  for (const patch of [
    { id: 'ghost', name: '野角色', enabled: true, dispatchable: true, duties: ['work'], kinds: ['code'] },
    { id: 'ghost', name: '野角色', departmentId: null, enabled: true, dispatchable: true, duties: ['work'], kinds: ['code'] },
    { id: 'ghost', name: '野角色', departmentId: 'enterprise.rd', enabled: true, dispatchable: true, duties: ['work'], kinds: ['code'] },
  ]) {
    assert.throws(() => upsertRole(store, patch), (error) => error.code === 'INVALID_DEPARTMENT');
  }
  assert.equal(fs.readFileSync(rosterFile(store), 'utf8'), before, '被拒的写入不得改动组织文件');
  assert.ok(!readRoster(store).positions.some((position) => position.id === 'ghost'));
});

test('roster：清空 admin-frontdesk 的 departmentId 被拒，仍在 roles 中且归属不变', () => {
  const { store } = makeStore();
  upsertRole(store, { id: 'tech-engineer', capacity: 4 });
  const before = fs.readFileSync(rosterFile(store), 'utf8');
  for (const departmentId of [null, '', '   ']) {
    assert.throws(() => upsertRole(store, { id: 'admin-frontdesk', departmentId }), (error) => error.code === 'INVALID_DEPARTMENT');
  }
  assert.equal(fs.readFileSync(rosterFile(store), 'utf8'), before);
  const admins = readRoster(store).roles.find((role) => role.id === 'admin-frontdesk');
  assert.ok(admins);
  assert.equal(admins.departmentId, 'admin');
  assert.equal(admins.enabled, true);
});

test('roster：返回与重读一致；纯管理岗无部门但不占交付入口', () => {
  const { store } = makeStore();
  const created = upsertRole(store, { id: 'qa.lead', name: 'QA 主管', duties: ['review', 'patrol'], enabled: true, capacity: 2 });
  const reread = readRoster(store);
  assert.deepEqual(created.role, reread.positions.find((position) => position.id === 'qa.lead'));
  assert.equal(created.role.enabled, true);
  assert.equal(created.role.dispatchable, false, '只做审查巡查的管理节点不接交付卡');
  assert.ok(!reread.roles.some((role) => role.id === 'qa.lead'));
});

test('roster：停用且无部门的交付岗落盘即降级为非派单职位', () => {
  const { store } = makeStore();
  const { role } = upsertRole(store, { id: 'custom.off', name: '临时停用', enabled: false, dispatchable: true, duties: ['work'], departmentId: '' });
  assert.equal(role.enabled, false);
  assert.equal(role.dispatchable, false);
  assert.deepEqual(role, readRoster(store).positions.find((position) => position.id === 'custom.off'));
  const reopened = upsertRole(store, { id: 'custom.off', enabled: true });
  assert.equal(reopened.role.dispatchable, false);
  assert.ok(!readRoster(store).roles.some((item) => item.id === 'custom.off'));
});

test('roster：loadOf 只统计当前交付入口，work/review 计在制、done 单列', () => {
  const roster = defaultRoster();
  const tasks = [
    { suggestedRole: 'tech-engineer', status: 'work' },
    { suggestedRole: 'tech-engineer', status: 'review' },
    { suggestedRole: 'tech-engineer', status: 'done' },
    { suggestedRole: 'tech-engineer', status: 'cancelled' },
    { suggestedRole: 'admin-frontdesk', status: 'queue' },
    { suggestedRole: 'frontend', status: 'queue' },
  ];
  const load = loadOf(roster, tasks);
  assert.deepEqual(load.get('tech-engineer'), { inflight: 2, done: 1, cancelled: 1, total: 4 });
  assert.deepEqual(load.get('admin-frontdesk'), { inflight: 0, done: 0, cancelled: 0, total: 1 });
  assert.equal(load.has('frontend'), false, '旧产线不再是派单桶');
});

test('roster：selectRole 按 kinds 选技术或行政，无匹配/全停用返回 null', () => {
  const roster = defaultRoster();
  const empty = loadOf(roster, []);
  for (const kind of ['code', 'doc', 'research', 'design', 'ops']) {
    assert.equal(selectRole(kind, roster, empty).role.id, 'tech-engineer');
  }
  assert.equal(selectRole('admin', roster, empty).role.id, 'admin-frontdesk');
  assert.equal(selectRole('unknown', roster, empty).role, null);

  // 技术工程师满载也仍是唯一能接 code 的入口，不会把研发塞给行政。
  const busy = loadOf(roster, Array.from({ length: 20 }, () => ({ suggestedRole: 'tech-engineer', status: 'work' })));
  assert.equal(selectRole('code', roster, busy).role.id, 'tech-engineer');

  const disabled = { ...roster, roles: roster.roles.map((role) => ({ ...role, enabled: false })) };
  const none = selectRole('code', disabled, empty);
  assert.equal(none.role, null);
  assert.match(none.reason, /没有启用/);
});

test('roster：summary 给出精简组织概况、负载占比与超载标记', () => {
  const { store } = makeStore();
  const tasks = [
    ...Array.from({ length: 15 }, () => ({ suggestedRole: 'tech-engineer', status: 'work' })),
    { suggestedRole: 'admin-frontdesk', status: 'done' },
  ];
  const summed = summary(store, tasks);
  const tech = summed.roles.find((role) => role.id === 'tech-engineer');
  assert.equal(tech.inflight, 15);
  assert.equal(tech.capacity, 14);
  assert.equal(tech.overloaded, true);
  assert.ok(tech.utilization >= 1);
  assert.equal(summed.totals.roles, 2);
  assert.equal(summed.totals.overloaded, 1);
  assert.equal(summed.totals.departments, 2);
  assert.equal(summed.totals.positions, 5);
  assert.equal(summed.totals.agentClasses, 3);
  assert.equal(summed.totals.managers, 2);
  assert.equal(summed.agentClasses.length, 3);
  assert.equal(summed.templates.length, 1);
  assert.equal(summed.templates[0].id, 'lean');
});

test('roster：removeRole 不可删管理节点，至少保留一个派单入口', () => {
  const { store } = makeStore();
  for (const id of ['gm', 'tech-lead', 'admin-head']) {
    assert.throws(() => removeRole(store, id), (error) => error.code === 'INVALID_ROLE');
  }
  const remaining = removeRole(store, 'tech-engineer');
  assert.deepEqual(remaining.roles.map((role) => role.id), ['admin-frontdesk']);
  assert.throws(() => removeRole(store, 'admin-frontdesk'), (error) => error.code === 'INVALID_ROLE');
});

test('roster：汇报链严格上溯，旧产线别名只用于找当前管理者', () => {
  const roster = defaultRoster();
  assert.equal(nearestManager(roster, 'tech-engineer')?.id, 'tech-lead');
  assert.equal(nearestManager(roster, 'admin-frontdesk')?.id, 'admin-head');
  assert.equal(nearestManager(roster, 'tech-lead'), null, 'gm 是人工，不接 Agent 管理单');
  assert.equal(nearestManager(roster, 'frontend')?.id, 'tech-lead', '旧技术卡仍能找到技术负责人');
  assert.equal(nearestManager(roster, 'research')?.id, 'tech-lead');
});

test('roster：resolveOwnership 只接受当前启用且可派单的职位，不重定向旧 lane', () => {
  const { store } = makeStore();
  const roster = readRoster(store);
  assert.equal(resolveOwnership(roster, 'tech-engineer')?.organizationId, 'tech-center');
  assert.equal(resolveOwnership(roster, 'admin-frontdesk')?.organizationId, 'admin');
  assert.equal(resolveOwnership(roster, 'frontend'), null);
  assert.equal(resolveOwnership(roster, 'enterprise.rd.0'), null);
  assert.equal(resolveOwnership(roster, 'tech-lead'), null);
  upsertRole(store, { id: 'tech-engineer', enabled: false });
  assert.equal(resolveOwnership(readRoster(store), 'tech-engineer'), null);
});

test('roster：applyTemplate 整体替换为精简定稿组织，旧模板入口不再保留旧部门/职位', () => {
  const { store } = makeStore();
  upsertRole(store, { id: 'legacy-extra', name: '历史角色', departmentId: 'tech-center', kinds: ['code'] });
  const result = applyTemplate(store, 'enterprise');
  assert.equal(result.templateId, 'lean');
  assert.equal(result.removedPositions, 1);
  const roster = readRoster(store);
  assert.equal(roster.templateId, 'lean');
  assert.deepEqual(roster.departments.map((item) => item.id), ['tech-center', 'admin']);
  assert.deepEqual(roster.positions.map((item) => item.id), ['gm', 'tech-lead', 'tech-engineer', 'admin-head', 'admin-frontdesk']);
  assert.deepEqual(roster.roles.map((item) => item.id), ['tech-engineer', 'admin-frontdesk']);
  assert.deepEqual(summary(store, []).templates.map((item) => item.id), ['lean']);
});

test('roster：启动迁移把旧 27 部门文件收敛到精简组织并备份原文件', () => {
  const { store } = makeStore();
  fs.mkdirSync(store.base, { recursive: true });
  fs.writeFileSync(rosterFile(store), JSON.stringify({
    version: 2, templateId: 'enterprise', updatedAt: '2026-01-01T00:00:00.000Z',
    departments: [{ id: 'enterprise.rd', name: '研发部' }],
    positions: [
      { id: 'enterprise.gm.0', name: '总经理', departmentId: null, parentId: null, tier: 'governance', duties: ['review', 'patrol'] },
      { id: 'enterprise.rd.0', name: '研发总监', departmentId: 'enterprise.rd', parentId: 'enterprise.gm.0', tier: 'management', duties: ['review', 'patrol'] },
      { id: 'enterprise.rd.1', name: '前端', departmentId: 'enterprise.rd', parentId: 'enterprise.rd.0', tier: 'lane', kinds: ['code', 'design'], capacity: 6 },
      { id: 'custom.keep', name: '自建岗位', departmentId: 'enterprise.rd', parentId: 'enterprise.rd.0', tier: 'staff', kinds: ['ops'], capacity: 3 },
    ],
  }), 'utf8');
  const result = migrateRosterFile(store);
  assert.equal(result.migrated, true);
  assert.equal(result.reason, 'old-organization');
  assert.ok(fs.existsSync(result.backup));
  const roster = readRoster(store);
  assert.equal(roster.templateId, 'lean');
  assert.deepEqual(roster.departments.map((item) => item.id), ['tech-center', 'admin']);
  assert.deepEqual(roster.positions.map((item) => item.id), ['gm', 'tech-lead', 'tech-engineer', 'admin-head', 'admin-frontdesk']);
  assert.equal(migrateRosterFile(store).changed, false, '已收敛的文件不再重复改写');
});
