import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { BoardStore } from '../lib/store.js';
import { tmpDir } from './_tmp.mjs';
import {
  LEGACY_ROLE_ALIASES,
  applyTemplate,
  migrateRosterFile,
  nearestManager,
  readRoster,
  resolveOwnership,
  rosterFile,
  selectRole,
} from '../lib/roster.js';
import { DEFAULT_TEMPLATE_ID, ORG_TEMPLATES } from '../lib/org-templates.js';

function makeStore() {
  const root = tmpDir('ab-roster-migrate-');
  const store = new BoardStore(root);
  store.ensureLayout();
  return { root, store };
}

test('迁移：旧 enterprise roster 读取时只保留精简定稿组织并留备份', () => {
  const { store } = makeStore();
  const legacy = {
    version: 2,
    templateId: 'enterprise',
    updatedAt: '2026-12-24T00:00:00.000Z',
    departments: [
      { id: 'enterprise.rd', name: '研发部', templateId: 'enterprise' },
      { id: 'enterprise.gm', name: '总经办', templateId: 'enterprise' },
    ],
    positions: [
      { id: 'frontend', name: '前端', departmentId: 'enterprise.rd', parentId: 'enterprise.gm', kinds: ['code'], capacity: 4, enabled: true, dispatchable: true, duties: ['work'] },
      { id: 'research', name: '研究', departmentId: 'enterprise.rd', parentId: 'enterprise.gm', kinds: ['research'], capacity: 2, enabled: true, dispatchable: true, duties: ['work'] },
      { id: 'enterprise.gm.0', name: 'CEO', departmentId: 'enterprise.gm', enabled: true, human: true, duties: ['review'] },
      { id: 'custom-old-role', name: '旧自定义岗', departmentId: 'enterprise.rd', enabled: true, kinds: ['code'] },
    ],
  };
  fs.writeFileSync(rosterFile(store), JSON.stringify(legacy, null, 2), 'utf8');

  const migrated = migrateRosterFile(store);
  assert.equal(migrated.migrated, true);
  assert.ok(fs.existsSync(migrated.backup), '迁移函数应返回真实备份路径');
  const roster = readRoster(store);
  assert.equal(roster.templateId, 'lean');
  assert.deepEqual(roster.departments.map((d) => d.id), ['tech-center', 'admin']);
  assert.deepEqual(roster.positions.map((p) => p.id), ['gm', 'tech-lead', 'tech-engineer', 'admin-head', 'admin-frontdesk']);
  assert.deepEqual(roster.roles.map((r) => r.id), ['tech-engineer', 'admin-frontdesk']);
  assert.ok(!roster.positions.some((p) => ['frontend', 'research', 'custom-old-role', 'enterprise.gm.0'].includes(p.id)));

  const backups = fs.readdirSync(store.base).filter((name) => name.startsWith('roster.json.pre-v2') && name.endsWith('.bak'));
  assert.ok(backups.length >= 1, '迁移前必须留备份');
  const backup = JSON.parse(fs.readFileSync(path.join(store.base, backups[0]), 'utf8'));
  assert.equal(backup.templateId, 'enterprise');
  assert.equal(backup.departments.length, 2);
});

test('模板：只有 lean 为真实模板，旧 id 只作兼容入口并统一收敛', () => {
  assert.equal(DEFAULT_TEMPLATE_ID, 'lean');
  assert.deepEqual(Object.keys(ORG_TEMPLATES), ['lean']);
  for (const legacyId of ['lean', 'enterprise', 'simple']) {
    const { store } = makeStore();
    const applied = applyTemplate(store, legacyId);
    assert.equal(applied.templateId, 'lean');
    assert.deepEqual(applied.roster.departments.map((d) => d.id), ['tech-center', 'admin']);
    assert.deepEqual(applied.roster.roles.map((r) => r.id), ['tech-engineer', 'admin-frontdesk']);
    assert.equal(applied.removedPositions, 0);
  }
  const { store } = makeStore();
  assert.throws(() => applyTemplate(store, 'enterprise-removed'), (error) => error.code === 'INVALID_TEMPLATE');
});

test('归属：旧 lane 不再接新卡，行政需求只落行政前台', () => {
  const { store } = makeStore();
  const roster = readRoster(store);
  for (const legacy of ['frontend', 'backend', 'research', 'review', 'enterprise.gm.0']) {
    assert.equal(resolveOwnership(roster, legacy), null, `${legacy} 不得再接新卡`);
  }
  for (const legacy of ['frontend', 'backend', 'docs', 'research', 'review']) {
    assert.ok(legacy in LEGACY_ROLE_ALIASES, '旧五 lane 只保留历史别名');
  }
  assert.equal(resolveOwnership(roster, 'tech-engineer').organizationId, 'tech-center');
  assert.equal(resolveOwnership(roster, 'admin-frontdesk').organizationId, 'admin');
  for (const kind of ['code', 'doc', 'research', 'design', 'ops']) {
    assert.equal(selectRole(kind, roster).role.id, 'tech-engineer');
  }
  assert.equal(selectRole('admin', roster).role.id, 'admin-frontdesk');
});

test('管理链：上游 manager 仍解析到新组织节点', () => {
  const { store } = makeStore();
  const roster = readRoster(store);
  // 兼容入口：旧 lane 只用于把历史监督单指向新负责人，不产生可派单角色
  assert.equal(resolveOwnership(roster, 'frontend'), null);
  assert.equal(nearestManager(roster, 'tech-engineer', { duty: 'review' }).id, 'tech-lead');
  assert.equal(nearestManager(roster, 'admin-frontdesk', { duty: 'review' }).id, 'admin-head');
  assert.equal(nearestManager(roster, 'tech-lead', { duty: 'review' }), null);
});
