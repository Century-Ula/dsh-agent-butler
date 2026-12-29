import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { ButlerCore } from '../lib/core.js';
import { migrateRosterFile, readRoster, resolveOwnership, summary } from '../lib/roster.js';
import { pickFallbackParentAgent, spawnWorker } from '../lib/executor.js';
import { tmpDir } from './_tmp.mjs';

test('旧组织迁移：v1 组织整体收敛为精简版，旧产线与伪部门不保留，并备份原文件', () => {
  const root = tmpDir('butler-legacy-');
  try {
    const core = new ButlerCore({ rootDir: root });
    const legacy = {
      version: 1,
      updatedAt: '2026-12-23T00:00:00.000Z',
      roles: [
        { id: 'frontend', name: '前端', kinds: ['code', 'design'], capacity: 7, enabled: true },
        { id: 'backend', name: '后端', kinds: ['code', 'ops'], capacity: 4, enabled: true },
        { id: 'docs', name: '文档', kinds: ['doc'], capacity: 5, enabled: true },
        { id: 'research', name: '研究', kinds: ['research'], capacity: 2, enabled: true },
        { id: 'review', name: '验收', kinds: ['ops', 'code', 'doc', 'research', 'design'], capacity: 3, enabled: true },
        { id: 'dept-rd', name: '研发部', kinds: ['code'], capacity: 1, enabled: true },
        { id: 'dept-board', name: '董事会/股东会', kinds: ['doc'], capacity: 1, enabled: true },
        { id: 'sme-supply-chain', name: '供应链部', kinds: ['ops'], capacity: 1, enabled: false },
        { id: 'custom-old', name: '旧自定义角色', kinds: ['ops'], capacity: 2, enabled: true },
      ],
    };
    const file = path.join(core.store.base, 'roster.json');
    fs.writeFileSync(file, JSON.stringify(legacy, null, 2));

    const result = migrateRosterFile(core.store);
    assert.equal(result.migrated, true);
    assert.equal(result.changed, true);
    assert.equal(result.reason, 'v1');
    assert.ok(fs.existsSync(result.backup));
    assert.deepEqual(JSON.parse(fs.readFileSync(result.backup, 'utf8')), legacy);

    const roster = readRoster(core.store);
    assert.equal(roster.version, 2);
    assert.equal(roster.templateId, 'lean');
    assert.equal(roster.departments.length, 2);
    assert.equal(roster.positions.length, 5, '2 位管理者 + 2 个派单入口 + 1 位总经理');
    assert.deepEqual(roster.roles.map((role) => role.id).sort(), ['admin-frontdesk', 'tech-engineer']);
    assert.equal(roster.roles.some((role) => /^(dept-|sme-)/.test(role.id)), false);
    assert.equal(roster.positions.some((position) => /^(dept-|sme-)/.test(position.id)), false);
    assert.equal(roster.positions.some((position) => position.id === 'custom-old'), false, '旧模板里的自定义职位随整体替换一起清出');
    assert.equal(roster.roles.length, 2);

    // 旧角色的 id 只保留为到新入口的说明性别名，不再能作为可派单角色；resolveOwnership 不会把旧 lane 重定向过去。
    assert.equal(resolveOwnership(roster, 'frontend'), null);
    assert.equal(resolveOwnership(roster, 'dept-rd'), null);
    const aliases = summary(roster).legacyAliases;
    assert.equal(aliases.frontend, 'tech-engineer');
    assert.equal(aliases['dept-rd'], 'tech-engineer');
    assert.equal(aliases['sme-supply-chain'], 'admin-head');
    assert.equal(roster.positions.some((position) => position.id === 'tech-lead' || position.id === 'admin-head'), true);
    assert.equal(resolveOwnership(roster, 'tech-engineer').organizationName, '技术中心');
    assert.equal(resolveOwnership(roster, 'admin-frontdesk').organizationName, '综合行政部');

    // 已迁移的 v2 文件不再重写，也不制造第二份备份。
    const before = fs.readFileSync(file, 'utf8');
    const second = migrateRosterFile(core.store);
    assert.equal(second.migrated, false);
    assert.equal(second.changed, false);
    assert.equal(fs.readFileSync(file, 'utf8'), before);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('旧组织迁移：v2 里无合法部门的交付角色读取时被降级，迁移时整份收敛并留备份', () => {
  const root = tmpDir('butler-orphan-');
  try {
    const core = new ButlerCore({ rootDir: root });
    const base = core.roster();
    const polluted = {
      ...base,
      positions: [
        ...base.positions,
        { id: 'orphan-delivery', name: '孤儿交付', departmentId: null, parentId: null, tier: 'lane', duties: ['work'], kinds: ['code'], capacity: 1, dispatchable: true, enabled: true },
      ],
      roles: [...base.roles, { id: 'orphan-delivery', name: '孤儿交付', departmentId: null, parentId: null, tier: 'lane', duties: ['work'], kinds: ['code'], capacity: 1, dispatchable: true, enabled: true }],
    };
    const file = path.join(core.store.base, 'roster.json');
    fs.writeFileSync(file, JSON.stringify(polluted, null, 2));

    // 读取阶段只做安全降级：孤儿职位保留在数据里，但不可派单、不作为归属。
    const pollutedRoster = readRoster(core.store);
    const orphan = pollutedRoster.positions.find((position) => position.id === 'orphan-delivery');
    assert.ok(orphan, '读取阶段保留数据');
    assert.equal(orphan.dispatchable, false);
    assert.equal(orphan.enabled, false);
    assert.equal(pollutedRoster.roles.some((role) => role.id === 'orphan-delivery'), false);
    assert.equal(resolveOwnership(pollutedRoster, 'orphan-delivery'), null);

    // 迁移阶段：存在无部门交付职位即视为脏组织，整份重置为精简版并备份原文件。
    const result = migrateRosterFile(core.store);
    assert.equal(result.migrated, true);
    assert.equal(result.reason, 'legacy-positions');
    assert.ok(fs.existsSync(result.backup));
    const roster = readRoster(core.store);
    assert.equal(roster.positions.some((position) => position.id === 'orphan-delivery'), false);
    assert.deepEqual(roster.roles.map((role) => role.id).sort(), ['admin-frontdesk', 'tech-engineer']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('执行体父会话兜底：只选同工作区的在线根会话，跳过 worker/manager 与不同目录', () => {
  const root = 'C:\\DSH\\GR KA CJ';
  const agents = {
    list: () => [
      { id: 'worker-t-1-abcdef', cwd: root },
      { id: 'manager-oversight-1', cwd: root },
      { id: 'elsewhere', cwd: 'C:\\DSH\\OTHER' },
      { id: 'sub', cwd: root, parentSession: 'root-1' },
      { id: 'root-1', cwd: 'c:/dsh/gr ka cj/' },
    ],
  };
  const picked = pickFallbackParentAgent(agents, { rootDir: root, excludeId: 'worker-t-x' });
  assert.equal(picked?.id, 'root-1');
  assert.equal(pickFallbackParentAgent({ list: () => [] }, { rootDir: root }), null);
  assert.equal(pickFallbackParentAgent(agents, { rootDir: '' }), null);
});

test('执行体父会话兜底：来源会话全离线时仍能派给同工作区在线根会话', async () => {
  const root = tmpDir('butler-parent-fallback-');
  try {
    const core = new ButlerCore({ rootDir: root });
    core.setSettings({ autoDispatch: false, autoIngest: false });
    const onlineRoot = { id: 'root-online', cwd: core.root };
    const activations = [];
    core.useHost({
      agents: {
        currentInitiator: () => undefined,
        get: (id) => (id === onlineRoot.id ? onlineRoot : undefined),
        list: () => [onlineRoot],
      },
      subagents: {
        getProvider: () => ({ name: 'spawn' }),
        startActivation: async (spec) => {
          activations.push(spec);
          return { childId: spec.childId, dispose: async () => {} };
        },
        sendMessage: async () => {},
      },
    });
    const task = { id: 't-77', title: '兜底派活', acceptance: 'require: ok', sessionId: 'offline-origin', projectId: 'main' };
    const result = await spawnWorker({ ctx: core.host ?? undefined, core, task });
    // spawnWorker 的 ctx 由宿主绑定读取；若这个版本需显式 ctx，则直接验证结果的父会话来源。
    assert.equal(result.parentSource, 'workspace-root-fallback');
    assert.equal(activations.length, 1);
    assert.equal(activations[0].parent, onlineRoot);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
