// 只读副本实测：把真实看板复制到临时目录后，用当前代码走一遍 2.5.0 的新行为，绝不改真实数据。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ButlerCore } from '../lib/core.js';
import { PACKAGE_VERSION } from '../lib/config.js';

const source = process.argv[2] || path.join(os.homedir(), '.dsh', 'profiles', 'desktop', '.dsh-butler');
if (!fs.existsSync(source)) throw new Error(`找不到真实数据目录：${source}`);
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'butler-live-'));
const target = path.join(root, '.dsh-butler');
fs.mkdirSync(target, { recursive: true });
for (const name of fs.readdirSync(source)) {
  if (!fs.statSync(path.join(source, name)).isFile()) continue;
  if (/\.(bak|tmp)/.test(name) || /-(20\d\d-|2026)/.test(name)) continue;
  fs.copyFileSync(path.join(source, name), path.join(target, name));
}
const core = new ButlerCore({ rootDir: root });
const before = core.boardSnapshot();
const project = before.projects[0];
const laneSummary = Object.fromEntries(Object.entries(project.lanes).map(([lane, cards]) => [lane, cards.length]));
const settings = before.settings;
const sample = Object.values(project.lanes).flat().slice(0, 6).map((task) => ({
  id: task.id, title: task.title, roleId: task.roleId ?? null, roleName: task.roleName ?? null,
  organizationId: task.organizationId ?? null, organizationName: task.organizationName ?? null,
  workerId: task.workerId ?? null, status: task.status,
}));
const roster = core.roster();
const summary = {
  version: PACKAGE_VERSION,
  copiedFrom: source,
  boardVersion: before.version ?? null,
  project: project.id,
  laneSummary,
  settings: {
    autoCancelOnDone: settings.autoCancelOnDone,
    autoDeletePendingRequests: settings.autoDeletePendingRequests,
    maxCardsPerRequest: settings.maxCardsPerRequest,
  },
  organization: { departments: roster.departments?.length, positions: roster.positions?.length, roles: roster.roles?.length },
  sample,
};

// 副本上走一遍新卡归属、枚举拆解、超限拒绝与部门维护。
core.setSettings({ autoDispatch: false, autoIngest: false });
const created = core.addTask({ title: '核验-后端导出接口', suggestedRole: 'backend', acceptanceCriteria: 'require: ok' });
summary.newTask = { id: created.id, roleId: created.roleId, roleName: created.roleName, organizationId: created.organizationId, organizationName: created.organizationName };
core.captureRequest({ text: '1. 核验需求一：实现导出接口\n2. 核验需求二：补充接口文档' });
const request = core.requests({ status: 'open' }).requests[0];
const ingested = core.ingestRequest({ requestId: request.id, autoDispatch: false });
summary.ingest = { count: ingested.count, owned: ingested.tasks.every((task) => task.roleId && task.roleName && task.organizationId && task.organizationName) };
const beforeBad = JSON.stringify(core.listTasks().tasks.filter((task) => task.id !== created.id && !ingested.tasks.some((t) => t.id === task.id)));
core.setSettings({ maxCardsPerRequest: 1 });
core.captureRequest({ text: '1. 核验超限一：新增页面\n2. 核验超限二：新增接口\n3. 核验超限三：更新手册' });
const oversized = core.requests({ status: 'open' }).requests.find((entry) => entry.text.includes('核验超限一'));
let overLimitCode = null;
try { core.ingestRequest({ requestId: oversized.id, autoDispatch: false }); } catch (error) { overLimitCode = error.code; }
summary.overLimit = { code: overLimitCode, requestStillOpen: core.requests({ status: 'open' }).requests.some((entry) => entry.id === oversized.id) };
core.createDepartment({ id: 'verify.dept', name: '核验临时部门' });
core.setRole({ id: 'verify.role', name: '核验职位', departmentId: 'verify.dept', kinds: ['code'], capacity: 1, enabled: true, dispatchable: true, duties: ['work'] });
const renamed = core.updateDepartment({ departmentId: 'verify.dept', name: '核验临时部门（已改名）' });
let busyCode = null;
try { core.removeDepartment({ departmentId: 'verify.dept' }); } catch (error) { busyCode = error.code; }
core.setRole({ id: 'verify.role', enabled: false });
const removed = core.removeDepartment({ departmentId: 'verify.dept' });
summary.department = { renamedTo: renamed.department.name, deleteWhileBusy: busyCode, deletedAfterDisable: removed.removed.id };
summary.cleanup = { beforeBadUnchanged: beforeBad === JSON.stringify(core.listTasks().tasks.filter((task) => task.id !== created.id && !ingested.tasks.some((t) => t.id === task.id))) };

console.log(JSON.stringify(summary, null, 2));
fs.rmSync(root, { recursive: true, force: true });
