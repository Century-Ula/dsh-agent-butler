import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { ButlerCore } from '../lib/core.js';
import { createButlerTools } from '../lib/tools.js';
import { readRoster, resolveOwnership } from '../lib/roster.js';
import { readSettings } from '../lib/settings.js';
import { tmpDir } from './_tmp.mjs';

function makeCore() {
  const root = tmpDir('butler-org-');
  const core = new ButlerCore({ rootDir: root });
  core.setSettings({ autoDispatch: false, autoIngest: false });
  return { root, core };
}

const hasOwner = (task) => Boolean(
  task.roleId && task.roleName && task.organizationId && task.organizationName,
);

test('归属：addTask 建卡时写入角色与部门的 id/名称快照', () => {
  const { core } = makeCore();
  const task = core.addTask({
    title: '实现订单导出接口',
    desc: '后端接口',
    suggestedRole: 'tech-engineer',
    acceptanceCriteria: 'require: ok',
  });
  assert.equal(task.status, 'queue');
  assert.equal(task.roleId, 'tech-engineer');
  assert.equal(task.roleName, '技术工程师');
  assert.equal(task.organizationId, 'tech-center');
  assert.equal(task.organizationName, '技术中心');
  assert.ok(hasOwner(task));
});

test('归属：未知角色或已停用角色不得建卡，也不得进入待处理队列', () => {
  const { core } = makeCore();
  assert.throws(
    () => core.addTask({ title: '未知角色', suggestedRole: 'ghost-role', acceptanceCriteria: 'require: ok' }),
    (error) => error.code === 'OWNERSHIP_REQUIRED',
  );
  assert.equal(core.listTasks().count, 0, '失败时不得留下任何卡片');
  core.setRole({ id: 'tech-engineer', enabled: false });
  assert.throws(
    () => core.addTask({ title: '停用角色', suggestedRole: 'tech-engineer', acceptanceCriteria: 'require: ok' }),
    (error) => error.code === 'OWNERSHIP_REQUIRED',
  );
  assert.equal(core.listTasks().count, 0);
});

test('归属：管理入口 setRole 不得写出无部门可派单角色，也不得静默停用已有派单角色', () => {
  const { core } = makeCore();
  // 复现原缺陷：无部门的新角色返回 enabled/dispatchable=true，但落盘后出现在 roster.roles 里却查不到。
  for (const patch of [
    { id: 'ghost', name: '无部门交付', enabled: true, dispatchable: true, duties: ['work'], kinds: ['code'] },
    { id: 'ghost', name: '无部门交付', departmentId: null, enabled: true, dispatchable: true, duties: ['work'], kinds: ['code'] },
  ]) {
    assert.throws(() => core.setRole(patch), (error) => error.code === 'INVALID_DEPARTMENT');
  }
  let roster = core.roster();
  assert.ok(!roster.roles.some((role) => role.id === 'ghost'), '被拒角色不得出现在可派单 roles');
  assert.ok(!roster.positions.some((position) => position.id === 'ghost'), '被拒角色不得落盘');
  assert.deepEqual(roster.roles.map((role) => role.id).sort(), ['admin-frontdesk', 'tech-engineer']);

  // 复现原缺陷：清空 admin-frontdesk 的部门不得把它静默停用并掉出 roles。
  for (const departmentId of [null, '', '   ']) {
    assert.throws(() => core.setRole({ id: 'admin-frontdesk', departmentId }), (error) => error.code === 'INVALID_DEPARTMENT');
  }
  roster = core.roster();
  const frontdesk = roster.roles.find((role) => role.id === 'admin-frontdesk');
  assert.ok(frontdesk, 'admin-frontdesk 必须仍在可派单 roles 里');
  assert.equal(frontdesk.enabled, true);
  assert.equal(frontdesk.dispatchable, true);
  assert.equal(frontdesk.departmentId, 'admin');
  assert.equal(readRoster(core.store).roles.length, 2);

  // 返回的 role 必须与重读一致：新建合法角色后既在 roles 里，字段也一致。
  const created = core.setRole({ id: 'agentteams', name: '自动化助手', departmentId: 'tech-center', agentClass: 'tech-engineer', kinds: ['ops'], capacity: 2 });
  assert.equal(created.role.enabled, true);
  assert.equal(created.role.dispatchable, true);
  assert.ok(created.roster.roles.some((role) => role.id === 'agentteams'));
  assert.deepEqual(created.role, readRoster(core.store).positions.find((position) => position.id === 'agentteams'));
});

test('拆解：枚举需求全部保留，每张卡都有归属；超过可调上限时整封留箱不半建卡', () => {
  const { core } = makeCore();
  core.captureRequest({ text: '1. 实现订单导出接口\n2. 修复支付回调验签\n3. 补充接口文档说明' });
  const [first] = core.requests({ status: 'open' }).requests;
  const result = core.ingestRequest({ requestId: first.id, autoDispatch: false });
  assert.equal(result.count, 3);
  for (const task of result.tasks) assert.ok(hasOwner(task), `${task.id} 必须有角色与组织归属`);
  const original = fs.readFileSync(core.store.boardFile, 'utf8');

  core.setSettings({ maxCardsPerRequest: 2 });
  assert.equal(readSettings(core.store).maxCardsPerRequest, 2);
  core.captureRequest({ text: '1. 新增销售看板页面\n2. 新增客户导入接口\n3. 更新部署操作手册' });
  const pending = core.requests({ status: 'open' }).requests;
  const before = core.listTasks().count;
  assert.throws(
    () => core.ingestRequest({ requestId: pending[0].id, autoDispatch: false }),
    (error) => error.code === 'TOO_MANY_CARDS',
  );
  assert.equal(core.listTasks().count, before, '超过上限不得建出半套卡');
  assert.equal(fs.readFileSync(core.store.boardFile, 'utf8'), original, '失败时 board.json 不得被改写');
  assert.ok(core.requests({ status: 'open' }).requests.some((entry) => entry.id === pending[0].id), '需求仍留在收件箱');
  assert.equal(core.setSettings({ maxCardsPerRequest: 99 }).maxCardsPerRequest, 20);
  assert.equal(core.setSettings({ maxCardsPerRequest: 0 }).maxCardsPerRequest, 1);
});

test('部门：新增、重命名、按部门挂角色、非空禁删、停用后可删，工具入口同样可用', async () => {
  const { core } = makeCore();
  const tools = new Map(createButlerTools(core).map((tool) => [tool.name, tool]));
  const rosterTool = tools.get('butler_roster');
  const created = await rosterTool.execute({ action: 'create_department', department_id: 'test.rd', name: '测试研发部' });
  assert.equal(created.department.id, 'test.rd');
  assert.match(rosterTool.parameters.properties.action.enum.join(','), /create_department/);

  core.setRole({
    id: 'custom.dev', name: '自定义开发', departmentId: 'test.rd',
    kinds: ['code'], capacity: 1, enabled: true, dispatchable: true, duties: ['work'],
  });
  const owned = resolveOwnership(readRoster(core.store), 'custom.dev');
  assert.deepEqual(owned, {
    roleId: 'custom.dev', roleName: '自定义开发', organizationId: 'test.rd', organizationName: '测试研发部',
  });
  const task = core.addTask({ title: '自定义角色任务', suggestedRole: 'custom.dev', acceptanceCriteria: 'require: ok' });
  assert.equal(task.organizationName, '测试研发部');

  const renamed = await rosterTool.execute({ action: 'rename_department', department_id: 'test.rd', name: '质量平台部' });
  assert.equal(renamed.department.name, '质量平台部');
  assert.equal(resolveOwnership(readRoster(core.store), 'custom.dev').organizationName, '质量平台部');
  assert.throws(() => core.removeDepartment({ departmentId: 'test.rd' }), (error) => error.code === 'DEPARTMENT_NOT_EMPTY');

  // 停用后不再占编，可删除；已有卡仍保留原归属快照，不因组织改名/删除而丢历史。
  core.setRole({ id: 'custom.dev', enabled: false });
  const removed = await rosterTool.execute({ action: 'delete_department', department_id: 'test.rd' });
  assert.equal(removed.removed.id, 'test.rd');
  const archived = core.listTasks().tasks.find((entry) => entry.id === task.id);
  assert.equal(archived.organizationName, '测试研发部');
  assert.ok(hasOwner(archived));
});

test('设置开关持久化：auto_cancel_on_done 控制的是展示收起，不是删档或改状态', () => {
  const { core } = makeCore();
  assert.equal(core.settings().autoCancelOnDone, true);
  const off = core.setSettings({ auto_cancel_on_done: false });
  assert.equal(off.autoCancelOnDone, false);
  assert.equal(readSettings(core.store).autoCancelOnDone, false);
  assert.equal(core.setSettings({ auto_cancel_on_done: true }).autoCancelOnDone, true);
});

test('界面契约：已完成泳道默认 46px 收起、单卡 44–48px 矮条，归属标签常显', () => {
  const source = fs.readFileSync(path.resolve(import.meta.dirname, '..', 'lib', 'client.js'), 'utf8');
  assert.match(source, /\.ab-done-lane\.collapsed\{height:46px\}/);
  assert.match(source, /\.ab-done-row\{[^}]*min-height:44px;max-height:48px/);
  assert.match(source, /const autoCollapse = board\?\.settings\?\.autoCancelOnDone !== false/);
  assert.match(source, /autoCollapse \? \(collapsed \? '已收起 · 点击展开' : '点击收起'\) : '自动收起已关 · 完整展示'/);
  assert.match(source, /`角色 \$\{ownership\.roleName \|\| '未归属'\}`/);
  assert.match(source, /`组织 \$\{ownership\.organizationName \|\| '未归属'\}`/);
});
