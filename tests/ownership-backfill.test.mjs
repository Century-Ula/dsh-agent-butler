import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { BoardStore } from '../lib/store.js';
import { defaultRoster, readRoster, resolveOwnership } from '../lib/roster.js';
import {
  BACKFILL_JOURNAL_TYPE,
  OWNERSHIP_FIELDS,
  backfillOwnership,
  ownershipMissing,
  ownershipStats,
  planOwnershipBackfill,
} from '../lib/ownership-backfill.js';
import { tmpDir } from './_tmp.mjs';

function makeLegacyBoard() {
  const root = tmpDir('ab-ownership-backfill-');
  const store = new BoardStore(root);
  store.ensureLayout();
  const updatedAt = '2026-01-01T00:00:00.000Z';
  const board = store.emptyBoard(updatedAt);
  const historicalBase = {
    title: '历史卡',
    desc: '',
    acceptanceCriteria: 'require: ok',
    projectId: 'main',
    createdAt: '2026-01-01T00:00:00.000Z',
    history: [{ at: '2026-01-01T00:00:00.000Z', type: 'created', text: '创建任务卡' }],
  };
  board.projects.main = {
    id: 'main',
    name: 'main',
    tasks: {
      // 只有 suggestedRole（最常见的旧 cancelled 卡）
      't-001': { ...historicalBase, id: 't-001', status: 'cancelled', suggestedRole: 'admin-frontdesk', workerId: null, lastWorkerId: 'admin-frontdesk', cancelReason: '旧需求作废', rejectCount: 2 },
      // 只有 workerId（在途 work 卡）
      't-002': { ...historicalBase, id: 't-002', status: 'work', workerId: 'tech-engineer', suggestedRole: null, lease: { owner: 'tech-engineer', expiresAt: '2026-01-01T01:00:00.000Z' }, attempt: 3 },
      // 只有 lastWorkerId（旧 queue 卡）
      't-003': { ...historicalBase, id: 't-003', status: 'queue', workerId: null, lastWorkerId: 'admin-frontdesk', suggestedRole: '' },
      // roleId 优先于 suggestedRole
      't-004': { ...historicalBase, id: 't-004', status: 'review', roleId: 'tech-engineer', suggestedRole: 'admin-frontdesk', workerId: 'admin-frontdesk', workerSession: 'worker-t-004', artifact: { url: 'art://main/art-001' }, gateReport: { ok: true } },
      // 部分归属：已有 roleId / roleName 保留原值，只补组织两项
      't-005': { ...historicalBase, id: 't-005', status: 'done', roleId: 'admin-frontdesk', roleName: '历史快照名', suggestedRole: 'admin-frontdesk' },
      // 已经完整：一个字段都不动
      't-006': { ...historicalBase, id: 't-006', status: 'cancelled', roleId: 'tech-engineer', roleName: '技术工程师', organizationId: 'tech-center', organizationName: '技术中心', suggestedRole: 'tech-engineer' },
      // 解析不到：未知角色 / 会话执行体 id / 什么都缺 → 全部进 unresolved
      't-007': { ...historicalBase, id: 't-007', status: 'cancelled', suggestedRole: 'dept-ghost', workerId: 'worker-t-007-abc', lastWorkerId: 'unknown' },
      't-008': { ...historicalBase, id: 't-008', status: 'queue', suggestedRole: 'ghost-role' },
      't-009': { ...historicalBase, id: 't-009', status: 'cancelled' },
      // 另一条常驻入口：行政事务回填到行政前台
      't-010': { ...historicalBase, id: 't-010', status: 'cancelled', suggestedRole: 'admin-frontdesk' },
      // blocked spawn：workerId 是合法角色 → 用 workerId 解析
      't-011': { ...historicalBase, id: 't-011', status: 'queue', suggestedRole: null, workerId: 'tech-engineer', spawnBlocked: { code: 'SPAWN_FAILED', at: '2026-01-01T00:00:00.000Z' } },
    },
    counters: { next: 12 },
    artifacts: [],
  };
  board.locks = { 'src/only.jsx': { holder: 'tech-engineer', at: updatedAt } };
  store.writeBoard(board);
  return { root, store };
}

test('回填计划：按 roleId→suggestedRole→workerId→lastWorkerId 解析，只给缺的字段打补丁', () => {
  const roster = defaultRoster();
  const tasks = {
    a: { id: 't-001', status: 'cancelled', suggestedRole: 'admin-frontdesk', workerId: null, lastWorkerId: 'admin-frontdesk' },
    b: { id: 't-002', status: 'work', workerId: 'tech-engineer' },
    c: { id: 't-003', status: 'queue', lastWorkerId: 'admin-frontdesk' },
    d: { id: 't-004', status: 'review', roleId: 'tech-engineer', suggestedRole: 'admin-frontdesk', workerId: 'admin-frontdesk' },
    e: { id: 't-005', status: 'done', roleId: 'admin-frontdesk', roleName: '历史快照名' },
    f: { id: 't-006', status: 'cancelled', roleId: 'tech-engineer', roleName: '技术工程师', organizationId: 'tech-center', organizationName: '技术中心' },
    g: { id: 't-007', status: 'cancelled', suggestedRole: 'ghost-role', workerId: 'worker-t-007-abc' },
  };
  const plan = planOwnershipBackfill(roster, Object.values(tasks));
  const byId = Object.fromEntries(plan.updates.map((update) => [update.id, update]));
  assert.equal(plan.total, 7);
  assert.equal(plan.complete, 1);
  assert.equal(plan.missing, 6);

  const frontdesk = resolveOwnership(roster, 'admin-frontdesk');
  assert.equal(frontdesk.roleId, 'admin-frontdesk');
  assert.ok(frontdesk.organizationId && frontdesk.organizationName);
  assert.deepEqual(byId['t-001'].patch, frontdesk);
  assert.equal(byId['t-001'].resolvedBy, 'admin-frontdesk');
  assert.deepEqual(byId['t-002'].patch, resolveOwnership(roster, 'tech-engineer'));
  assert.equal(byId['t-002'].resolvedBy, 'tech-engineer');
  assert.deepEqual(byId['t-003'].patch, resolveOwnership(roster, 'admin-frontdesk'));
  assert.equal(byId['t-004'].resolvedBy, 'tech-engineer', 'roleId 必须先于 suggestedRole / workerId');
  assert.equal(byId['t-004'].patch.roleId, undefined, '已有非空的 roleId 不在补丁里，只加不改');
  assert.deepEqual(byId['t-004'].patch, {
    roleName: resolveOwnership(roster, 'tech-engineer').roleName,
    organizationId: resolveOwnership(roster, 'tech-engineer').organizationId,
    organizationName: resolveOwnership(roster, 'tech-engineer').organizationName,
  });

  // 只加不改：已有非空值不覆盖；不一致只记录为 preserved。
  assert.deepEqual(byId['t-005'].patch, {
    organizationId: resolveOwnership(roster, 'admin-frontdesk').organizationId,
    organizationName: resolveOwnership(roster, 'admin-frontdesk').organizationName,
  });
  assert.equal(byId['t-005'].patch.roleId, undefined);
  assert.equal(byId['t-005'].patch.roleName, undefined);
  assert.ok(byId['t-005'].preserved.roleName, '不一致的已有值保留并留痕');
  assert.equal(byId['t-005'].preserved.roleName.kept, '历史快照名');

  assert.deepEqual(plan.unresolved.map((item) => item.id), ['t-007']);
  assert.deepEqual(plan.unresolved[0].missing, OWNERSHIP_FIELDS);
  assert.deepEqual(plan.unresolved[0].triedRefs, ['ghost-role', 'worker-t-007-abc']);
});

test('回填 dry-run：只读统计，不改 board.json、不备份、不记 journal', () => {
  const { store } = makeLegacyBoard();
  const original = fs.readFileSync(store.boardFile, 'utf8');
  const journalBefore = fs.existsSync(store.journalFile) ? fs.readFileSync(store.journalFile, 'utf8') : '';
  const result = backfillOwnership(store);
  assert.equal(result.dryRun, true);
  assert.equal(result.applied, false);
  assert.equal(result.backup, null);
  assert.equal(result.journaled, false);
  assert.equal(fs.readFileSync(store.boardFile, 'utf8'), original);
  const backups = fs.readdirSync(store.base).filter((name) => name.startsWith('board.json.bak-'));
  assert.equal(backups.length, 0);
  const journalAfter = fs.existsSync(store.journalFile) ? fs.readFileSync(store.journalFile, 'utf8') : '';
  assert.equal(journalAfter, journalBefore);
  assert.equal(result.plan.updates.length, 7);
  assert.equal(result.plan.unresolved.length, 3);
  assert.equal(result.before.total, 11);
  assert.equal(result.before.missing, 10);
  assert.equal(result.before.complete, 1);
});

test('回填 apply：先备份、只补四个归属字段、其余字段与锁原样保留，并写一条 journal 汇总', () => {
  const { store } = makeLegacyBoard();
  const original = fs.readFileSync(store.boardFile, 'utf8');
  const beforeBoard = JSON.parse(original);
  const result = backfillOwnership(store, { apply: true });

  assert.equal(result.applied, true);
  assert.equal(result.dryRun, false);
  assert.equal(result.journaled, true);
  assert.ok(result.backup, '应先生成备份');
  assert.equal(fs.readFileSync(result.backup, 'utf8'), original, '备份必须是写盘前的 board.json 字节');

  const afterRaw = fs.readFileSync(store.boardFile, 'utf8');
  const afterBoard = JSON.parse(afterRaw);
  const beforeTasks = beforeBoard.projects.main.tasks;
  const afterTasks = afterBoard.projects.main.tasks;
  assert.deepEqual(Object.keys(afterTasks).sort(), Object.keys(beforeTasks).sort());

  // 1) 解析得到的卡全部补齐；unresolved 保持原样。
  const UNRESOLVED = ['t-007', 't-008', 't-009'];
  for (const [id, before] of Object.entries(beforeTasks)) {
    const after = afterTasks[id];
    if (UNRESOLVED.includes(id)) {
      assert.deepEqual(ownershipMissing(after), OWNERSHIP_FIELDS, `${id} 解析不到，不得硬填`);
      assert.deepEqual(after, before, `${id} 必须原样保留`);
      continue;
    }
    assert.deepEqual(ownershipMissing(after), [], `${id} 回填后四个归属字段必须齐全`);
    // 2) 四个归属字段之外的任何字段都不能变（status/history/lease/workerId/lastWorkerId/artifact/gate/...）。
    const strip = (task) => {
      const copy = { ...task };
      for (const field of OWNERSHIP_FIELDS) delete copy[field];
      return copy;
    };
    assert.deepEqual(strip(after), strip(before), `${id} 除归属字段外一律不得改动`);
    // 3) 已有非空归属值不得被覆盖。
    for (const field of OWNERSHIP_FIELDS) {
      if (before[field] !== undefined && before[field] !== null && String(before[field]).trim() !== '') {
        assert.equal(after[field], before[field], `${id}.${field} 已有值不得被覆盖`);
      }
    }
  }
  // 抽查关键快照
  assert.equal(afterTasks['t-004'].roleId, 'tech-engineer');
  assert.equal(afterTasks['t-004'].roleName, '技术工程师');
  assert.deepEqual(afterTasks['t-004'].lease, undefined);
  assert.deepEqual(afterTasks['t-004'].artifact, beforeTasks['t-004'].artifact);
  assert.deepEqual(afterTasks['t-004'].gateReport, beforeTasks['t-004'].gateReport);
  assert.equal(afterTasks['t-005'].roleName, '历史快照名', '已有 roleName 必须保留');
  assert.ok(afterTasks['t-005'].organizationId && afterTasks['t-005'].organizationName);
  assert.deepEqual(afterTasks['t-002'].lease, beforeTasks['t-002'].lease);
  assert.equal(afterTasks['t-002'].workerId, 'tech-engineer');
  assert.equal(afterTasks['t-002'].attempt, 3);
  assert.equal(afterTasks['t-001'].cancelReason, '旧需求作废');
  assert.equal(afterTasks['t-001'].rejectCount, 2);
  assert.deepEqual(afterTasks['t-011'].spawnBlocked, beforeTasks['t-011'].spawnBlocked);
  assert.equal(afterTasks['t-010'].roleId, 'admin-frontdesk');
  assert.equal(afterTasks['t-010'].organizationId, 'admin');
  assert.equal(afterTasks['t-010'].organizationName, '综合行政部');

  // 4) 板级其他内容不变：锁、项目其它键。
  assert.deepEqual(afterBoard.locks, beforeBoard.locks);
  assert.deepEqual(afterBoard.projects.main.counters, beforeBoard.projects.main.counters);
  assert.deepEqual(afterBoard.projects.main.artifacts, beforeBoard.projects.main.artifacts);
  assert.equal(afterBoard.version, beforeBoard.version);

  // 5) 统计：11 张卡里 7 张补齐 + 1 张原本完整 = 8 完整，3 张 unresolved。
  assert.equal(result.before.missing, 10);
  assert.equal(result.before.partial, 2, 't-004 只带 roleId、t-005 只带 roleId/roleName，都是半缺卡');
  assert.equal(result.after.total, 11);
  assert.equal(result.after.missing, 3);
  assert.equal(result.after.complete, 8, '原本完整的 1 张 + 本次补齐的 7 张');
  assert.equal(result.after.partial, 0);
  assert.equal(result.after.byStatus.cancelled.total, 5);
  assert.equal(result.after.byStatus.cancelled.missing, 2, 't-007 与 t-009 仍未解析');
  assert.equal(result.after.byStatus.work.missing, 0);
  assert.equal(result.after.byStatus.review.missing, 0);
  assert.equal(result.after.byStatus.done.missing, 0);
  assert.equal(result.after.byStatus.queue.missing, 1, 't-008 仍未解析');
  assert.equal(result.after.byStatus.cancelled.complete, 3);
  assert.equal(result.after.byStatus.queue.complete, 2);
  assert.equal(result.plan.updates.length, 7);
  assert.deepEqual(result.plan.unresolved.map((item) => item.id).sort(), UNRESOLVED);

  // 6) journal 恰好一条汇总。
  const journalLines = fs.readFileSync(store.journalFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  const events = journalLines.filter((event) => event.type === BACKFILL_JOURNAL_TYPE);
  assert.equal(events.length, 1);
  assert.equal(events[0].updated, 7);
  assert.equal(events[0].unresolved, 3);
  assert.equal(events[0].before.missing, 10);
  assert.equal(events[0].after.missing, 3);
  assert.equal(events[0].backup, path.basename(result.backup));
  assert.equal(events[0].fieldsFilled.roleId > 0, true);
  assert.deepEqual(events[0].unresolvedIds.sort(), UNRESOLVED);
});

test('回填幂等：第二次 apply 不写盘、不新增备份、不重复记 journal', () => {
  const { store } = makeLegacyBoard();
  const first = backfillOwnership(store, { apply: true });
  assert.equal(first.applied, true);
  const afterFirst = fs.readFileSync(store.boardFile, 'utf8');
  const backupsAfterFirst = fs.readdirSync(store.base).filter((name) => name.startsWith('board.json.bak-'));
  const journalAfterFirst = fs.readFileSync(store.journalFile, 'utf8');
  assert.equal(backupsAfterFirst.length, 1);

  const second = backfillOwnership(store, { apply: true });
  assert.equal(second.applied, false, '没有再可补的卡时不得写盘');
  assert.equal(second.backup, null, '空跑不得产生新备份');
  assert.equal(second.journaled, false);
  assert.equal(second.plan.updates.length, 0);
  assert.equal(second.plan.unresolved.length, 3, '解析不到的卡每次如实列出，但不硬填');
  assert.equal(second.before.missing, 3);
  assert.equal(second.after.missing, 3);
  assert.equal(fs.readFileSync(store.boardFile, 'utf8'), afterFirst, 'board.json 字节完全相同');
  assert.deepEqual(
    fs.readdirSync(store.base).filter((name) => name.startsWith('board.json.bak-')),
    backupsAfterFirst,
    '备份清单不变',
  );
  assert.equal(fs.readFileSync(store.journalFile, 'utf8'), journalAfterFirst, 'journal 不得追加条目');
});

test('回填 stats：ownershipMissing / ownershipStats 把 null、空串、纯空白都算缺失', () => {
  const board = {
    projects: {
      main: {
        tasks: {
          a: { id: 'a', status: 'work', roleId: 'tech-engineer', roleName: '技术工程师', organizationId: 'tech-center', organizationName: '技术中心' },
          b: { id: 'b', status: 'work', roleId: ' ', roleName: null, organizationId: '', organizationName: undefined },
          c: { id: 'c', status: 'done', roleId: 'admin-frontdesk', roleName: '行政前台', organizationId: null, organizationName: '综合行政部' },
        },
      },
    },
  };
  assert.deepEqual(ownershipMissing(board.projects.main.tasks.a), []);
  assert.deepEqual(ownershipMissing(board.projects.main.tasks.b), OWNERSHIP_FIELDS);
  assert.deepEqual(ownershipMissing(board.projects.main.tasks.c), ['organizationId']);
  const stats = ownershipStats(board);
  assert.equal(stats.total, 3);
  assert.equal(stats.complete, 1);
  assert.equal(stats.missing, 2);
  assert.equal(stats.partial, 1);
  assert.deepEqual(stats.byStatus.work, { total: 2, complete: 1, missing: 1 });
  assert.deepEqual(stats.byStatus.done, { total: 1, complete: 0, missing: 1 });
});

test('回填后可读回一致：补齐后的归属与 resolveOwnership 结果一致', () => {
  const { store } = makeLegacyBoard();
  backfillOwnership(store, { apply: true });
  const roster = readRoster(store);
  const board = store.readBoard({ bypassCache: true });
  const t2 = board.projects.main.tasks['t-002'];
  assert.deepEqual(
    { roleId: t2.roleId, roleName: t2.roleName, organizationId: t2.organizationId, organizationName: t2.organizationName },
    resolveOwnership(roster, 'tech-engineer'),
  );
  const t11 = board.projects.main.tasks['t-011'];
  assert.deepEqual(
    { roleId: t11.roleId, roleName: t11.roleName, organizationId: t11.organizationId, organizationName: t11.organizationName },
    resolveOwnership(roster, 'tech-engineer'),
  );
});
