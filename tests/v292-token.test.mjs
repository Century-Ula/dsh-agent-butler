/**
 * v2.9.2 回归：把「模型上下文里的常量与结果」压下来。
 *
 * 线上实测（563 张卡）：butler_list_tasks 全量渲染 81.8KB ≈ 27k token；
 * 30 个工具 schema 22.4KB ≈ 7.5k token 每请求；butler_watchdog 3.6KB 里大半是 info 级提示。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { ButlerCore } from '../lib/core.js';
import { createButlerTools } from '../lib/tools.js';
import { tmpDir } from './_tmp.mjs';

function setup(count = 120) {
  const root = tmpDir('ab-v292-');
  const core = new ButlerCore({ rootDir: root });
  core.setSettings({ autoDispatch: false, autoIngest: false, maxLiveWorkers: 12, maxLiveManagers: 6 });
  for (let index = 0; index < count; index += 1) {
    core.addTask({ title: `卡 ${index}`, acceptanceCriteria: 'min_bytes: 1' });
  }
  const tools = createButlerTools(core);
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  return { root, core, tools, byName };
}

const call = async (tool, args) => tool.execute(args ?? {});
const rendered = (tool, result) => tool.output.render({}, result).map((part) => part.text).join('\n');

test('v2.9.2：list_tasks 默认只发 40 行 + 总数，并给出翻页锚点', async () => {
  const { byName } = setup(120);
  const tool = byName.get('butler_list_tasks');

  const first = await call(tool, {});
  assert.equal(first.count, 120, 'count 仍是总数（老调用方语义）');
  assert.equal(first.shown, 40, '默认一页 40 行');
  assert.equal(first.tasks.length, 40);
  assert.equal(first.truncated, true);
  assert.equal(first.nextOffset, 40);

  const text = rendered(tool, first);
  assert.equal(text.split('\n').length, 41, '40 行 + 1 行翻页提示');
  assert.match(text, /共 120 张，已显示 40 张/);
  assert.match(text, /offset=40/);

  const second = await call(tool, { offset: first.nextOffset });
  assert.equal(second.tasks[0].id, 't-041', '翻页从第 41 张开始');
  assert.equal(second.shown, 40);

  const last = await call(tool, { offset: 100 });
  assert.equal(last.shown, 20);
  assert.equal(last.truncated, false);
  assert.equal(last.nextOffset, null);
  assert.ok(!rendered(tool, last).includes('继续请传'), '最后一页不再提示翻页');
});

test('v2.9.2：list_tasks 显式 limit 生效，limit:0 仍可取全部（后路没堵死）', async () => {
  const { byName } = setup(120);
  const tool = byName.get('butler_list_tasks');
  const small = await call(tool, { limit: 5 });
  assert.equal(small.shown, 5);
  assert.equal(small.count, 120);
  const all = await call(tool, { limit: 0 });
  assert.equal(all.shown, 120);
  assert.equal(all.truncated, false);
});

test('v2.9.2：core.listTasks() 不带 limit 时仍是全量（内部调用与测试契约不变）', () => {
  const { core } = setup(30);
  const result = core.listTasks({});
  assert.equal(result.count, 30);
  assert.equal(result.tasks.length, 30);
  assert.equal(result.truncated, false);
});

test('v2.9.2：巡查把 info 级提示折成一行，error/warn 仍逐条带处置提示', () => {
  const { byName } = setup(3);
  const tool = byName.get('butler_watchdog');
  const findings = [
    { kind: 'stalled', severity: 'warn', detail: 't-001 在 work 停了 60 分钟', hint: '交上级管理者处理' },
    { kind: 'retry_backoff', severity: 'info', detail: 't-002 退避中', hint: '无需操作' },
    { kind: 'retry_backoff', severity: 'info', detail: 't-003 退避中', hint: '无需操作' },
  ];
  const text = rendered(tool, { scanned: 3, staleMinutes: 45, verdict: '有 3 项', findings });
  assert.match(text, /\[warn\] t-001/, 'warn 照旧展开');
  assert.match(text, /→ 交上级管理者处理/);
  assert.ok(!text.includes('t-002 退避中'), 'info 明细不再逐条打字');
  assert.match(text, /\[info\] 另有 2 条例行提示（retry_backoff）/, '只给条数与类型');
  assert.ok(text.length < 200, `折叠后应足够短，实际 ${text.length} 字`);
});

test('v2.9.2：30 个工具 schema 总字节压到 19KB 以内，且每个描述仍可读', () => {
  const { tools } = setup(1);
  const total = tools.reduce((sum, tool) => sum + Buffer.byteLength(JSON.stringify({
    name: tool.name, description: tool.description, parameters: tool.parameters,
  }), 'utf8'), 0);
  assert.equal(tools.length, 30, '工具数不变（没靠删工具省 token）');
  assert.ok(total < 19000, `schema 总量应 < 19KB（v2.9.1 为 22.4KB），实际 ${total}`);
  for (const tool of tools) {
    assert.ok(tool.description.length > 40, `${tool.name} 描述仍要可读`);
  }
});
