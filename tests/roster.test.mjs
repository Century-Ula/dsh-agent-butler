import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { BoardStore } from '../lib/store.js';
import { tmpDir } from './_tmp.mjs';
import {
  DEFAULT_ROLES,
  defaultRoster,
  loadOf,
  readRoster,
  removeRole,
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

test('roster：缺省五个角色，能力覆盖五类需求', () => {
  const roster = defaultRoster();
  assert.equal(roster.roles.length, 5);
  assert.deepEqual(roster.roles.map((role) => role.id), ['frontend', 'backend', 'docs', 'research', 'review']);
  assert.equal(DEFAULT_ROLES.length, 5);
  const covered = new Set(roster.roles.flatMap((role) => role.kinds));
  for (const kind of ['code', 'doc', 'research', 'design', 'ops']) {
    assert.ok(covered.has(kind), `应有人接 ${kind}`);
  }
});

test('roster：缺失或损坏时回落缺省而不是抛错', () => {
  const { store } = makeStore();
  assert.equal(readRoster(store).roles.length, 5);
  fs.writeFileSync(rosterFile(store), '{ 半截 json', 'utf8');
  assert.equal(readRoster(store).roles.length, 5);
  assert.ok(!fs.existsSync(store.boardFile), '组织表不应该写 board.json');
});

test('roster：upsertRole 只覆盖传入字段（不传就不清空）', () => {
  const { store } = makeStore();
  const { role } = upsertRole(store, { id: 'frontend', capacity: 4 });
  assert.equal(role.capacity, 4);
  assert.equal(role.name, '前端', '未传 name 时保留原名');
  assert.deepEqual(role.kinds, ['code', 'design'], '未传 kinds 时保留原能力');
  const { role: renamed } = upsertRole(store, { id: 'frontend', name: '前端体验' });
  assert.equal(renamed.name, '前端体验');
  assert.equal(renamed.capacity, 4, '改名不应重置容量');
});

test('roster：新建角色、id 必填、容量被夹在 1..20', () => {
  const { store } = makeStore();
  const { role } = upsertRole(store, { id: 'agentteams', name: '多智能体', kinds: ['ops'], capacity: 99 });
  assert.equal(role.capacity, 20);
  assert.equal(readRoster(store).roles.length, 6);
  assert.throws(() => upsertRole(store, { capacity: 3 }), (error) => error.code === 'INVALID_ROLE');
  const { role: tiny } = upsertRole(store, { id: 'tiny', capacity: 0 });
  assert.equal(tiny.capacity, 1);
});

test('roster：loadOf 把 work/review 计为在制，done 单独计', () => {
  const roster = defaultRoster();
  const tasks = [
    { suggestedRole: 'frontend', status: 'work' },
    { suggestedRole: 'frontend', status: 'review' },
    { suggestedRole: 'frontend', status: 'done' },
    { suggestedRole: 'frontend', status: 'cancelled' },
    { suggestedRole: 'backend', status: 'queue' },
    { suggestedRole: null, status: 'queue' },
  ];
  const load = loadOf(roster, tasks);
  assert.deepEqual(load.get('frontend'), { inflight: 2, done: 1, cancelled: 1, total: 4 });
  assert.deepEqual(load.get('backend'), { inflight: 0, done: 0, cancelled: 0, total: 1 });
  assert.deepEqual(load.get('docs'), { inflight: 0, done: 0, cancelled: 0, total: 0 });
});

test('roster：selectRole 先按 kinds 匹配再按空闲度，全停用才返回 null', () => {
  const roster = defaultRoster();
  const empty = loadOf(roster, []);
  assert.equal(selectRole('doc', roster, empty).role.id, 'docs');
  assert.equal(selectRole('research', roster, empty).role.id, 'research');

  // 前端已满 2 张在制：design 类仍应留在 kinds 命中池里，但优先给最空闲的命中角色
  const busy = loadOf(roster, [
    { suggestedRole: 'frontend', status: 'work' },
    { suggestedRole: 'frontend', status: 'work' },
  ]);
  const picked = selectRole('design', roster, busy);
  assert.ok(['frontend', 'review'].includes(picked.role.id), `应落在能接 design 的角色里，实际 ${picked.role.id}`);

  const disabled = { ...roster, roles: roster.roles.map((role) => ({ ...role, enabled: false })) };
  const none = selectRole('code', disabled, empty);
  assert.equal(none.role, null);
  assert.match(none.reason, /没有启用/);
});

test('roster：summary 给出负载占比与超载标记', () => {
  const { store } = makeStore();
  // v2.0.0：docs 默认容量从 1 提到 3（20 人团队），超载要压到 4 张才成立
  const tasks = [
    { suggestedRole: 'docs', status: 'work' },
    { suggestedRole: 'docs', status: 'work' },
    { suggestedRole: 'docs', status: 'work' },
    { suggestedRole: 'docs', status: 'work' },
    { suggestedRole: 'frontend', status: 'done' },
  ];
  const summed = summary(store, tasks);
  const docs = summed.roles.find((role) => role.id === 'docs');
  assert.equal(docs.inflight, 4);
  assert.equal(docs.capacity, 3);
  assert.equal(docs.overloaded, true);
  assert.ok(docs.utilization >= 1);
  assert.equal(summed.totals.roles, 5);
  assert.equal(summed.totals.overloaded, 1);
});

test('roster：removeRole 至少保留一个角色', () => {
  const { store } = makeStore();
  const roster = readRoster(store);
  let remaining = roster;
  for (const role of roster.roles.slice(1)) remaining = removeRole(store, role.id);
  assert.equal(remaining.roles.length, 1);
  assert.throws(() => removeRole(store, 'frontend'), (error) => error.code === 'INVALID_ROLE');
});
