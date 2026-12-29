import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { apply, inject, name, VERSION, createButler, INSTANCE_KEY } from '../lib/index.js';
import { tmpDir } from './_tmp.mjs';

/**
 * `apply()` 是插件唯一真正的入口，而它只有在宿主里跑起来才会暴露问题
 * （工具注册失败、事件名写错、prompt 段与上下文没挂上）。
 * 这里用一个极小的假 ctx 把它跑一遍，把「重启 DSH 才能发现」的接线错误提前到单元测试。
 */
function harness(root, servicesIn = null) {
  const registered = [];
  const listeners = new Map();
  const sections = [];
  const contexts = [];
  const disposers = [];
  const routes = [];
  // 传入 services 时模拟「宿主确实登记了这些服务」的 ctx：ctx.inject 只有依赖齐全才回调
  // （cordis 的语义），ctx.get 则永远可以只读地取服务。
  const services = servicesIn ?? {};

  const ctx = {
    workingDirectory: { defaultDirectory: root },
    get(name) {
      return services[name];
    },
    inject(deps, callback) {
      const missing = deps.filter((dep) => !services[dep] && !(dep in ctx));
      if (missing.length) return () => {};
      const scope = { ...ctx };
      for (const dep of deps) if (services[dep]) scope[dep] = services[dep];
      callback(scope);
      return () => {};
    },
    effect(fn, label) {
      const dispose = fn();
      if (typeof dispose === 'function') disposers.push({ label, dispose });
      return () => {};
    },
    on(event, handler) {
      if (!listeners.has(event)) listeners.set(event, []);
      listeners.get(event).push(handler);
      return () => {
        const list = listeners.get(event) ?? [];
        listeners.set(event, list.filter((item) => item !== handler));
      };
    },
    tools: {
      register(definition) {
        registered.push(definition);
        return () => {
          const index = registered.indexOf(definition);
          if (index >= 0) registered.splice(index, 1);
        };
      },
    },
    webServer: {
      register(route) {
        routes.push(route);
        return () => {};
      },
    },
    systemPrompt: {
      getSectionOrder: (key) => (key === 'DELIVERABLE_FILE_REFERENCES' ? 70 : 50),
      getContextOrder: () => 60,
      section(section) {
        sections.push(section);
        return () => {};
      },
      context(context) {
        contexts.push(context);
        return () => {};
      },
    },
  };

  const tempRoot = fs.mkdtempSync(path.join(root, 'butler-'));
  apply(ctx, { rootDir: tempRoot, defaultProject: 'main' });

  return { ctx, tempRoot, registered, listeners, sections, contexts, routes, disposers };
}

function base(servicesIn = null) {
  const root = tmpDir('butler-index-');
  return { root, ...harness(root, servicesIn) };
}

/** 一个「宿主管线齐全」的最小服务集：agents 能建会话、subagents 能投消息。 */
function liveServices() {
  const agents = {
    currentInitiator: () => undefined,
    get: () => undefined,
    list: () => [],
    create: async (options) => ({
      agent: { id: options.sessionId },
      dispose: async () => {},
    }),
  };
  const subagents = { sendMessage: async () => 'msg-1' };
  return { agents, subagents };
}

function pluginLogs(root) {
  const file = path.join(root, '.dsh-butler', 'journal.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

test('apply()：执行层自检在宿主绑好之后只打印一次，不出现「先不可用后可用」', () => {
  const { tempRoot } = base(liveServices());

  const entries = pluginLogs(tempRoot);
  const ready = entries.filter(
    (entry) => entry.type === 'plugin_log' && String(entry.message).startsWith('executor ready'),
  );
  assert.equal(
    ready.length,
    1,
    `自检只应打印一次，实际：${ready.map((entry) => entry.message).join(' | ')}`,
  );
  assert.match(ready[0].message, /available=true/, `自检必须反映绑定后的真实状态：${ready[0].message}`);

  const completeIndex = entries.findIndex((entry) => String(entry.message ?? '').trim() === 'apply complete');
  assert.ok(completeIndex >= 0, '必须有 apply complete');
  const readyIndex = entries.findIndex((entry) =>
    String(entry.message ?? '').startsWith('executor ready'),
  );
  assert.ok(readyIndex < completeIndex, '自检要在 apply complete 之前落盘');
});

test('apply()：拿不到 agents/subagents 时自检如实报不可用（不撒谎成可用）', () => {
  const { tempRoot } = base();

  const ready = pluginLogs(tempRoot).filter(
    (entry) => entry.type === 'plugin_log' && String(entry.message).startsWith('executor ready'),
  );
  assert.equal(ready.length, 1, '降级路径也要恰好打印一次');
  assert.match(ready[0].message, /available=false/, '没有宿主服务就该如实报不可用');
  assert.match(ready[0].message, /reason=/, '不可用必须给出原因');
});

test('apply()：导出面符合宿主预期（name / VERSION / inject）', () => {
  assert.equal(name, 'dsh-agent-butler');
  assert.match(VERSION, /^\d+\.\d+\.\d+$/);
  // v2.2.0（P0-1）：执行层要读 agents/subagents，必须在模块级 inject 里声明，
  // 否则 Cordis 在属性访问时就抛 "cannot get property ... without inject"。
  // 但声明**只能写字符串数组**：本机 cordis 的 Inject.resolve() 只认数组/Inject 实例，
  // 写成 { required, optional } 会让插件 fiber 永不进入 apply()（2.2.0 踩过，实测）。
  // subagents 不写进来——它由 agent-teams 提供，写死会让缺它的宿主整块不加载；
  // 改用 serviceOf() 的 ctx.get('subagents') 读取，拿不到就降级。
  assert.ok(Array.isArray(inject), 'inject 必须是字符串数组，对象形式会让 apply 永不执行');
  assert.deepEqual(inject, ['tools', 'agents']);
});

  test('apply()：注册 30 个工具，每个都是完整定义', () => {
  const { registered } = base();
    assert.equal(registered.length, 30);
    assert.equal(new Set(registered.map((tool) => tool.name)).size, 30);
  for (const tool of registered) {
    assert.ok(tool.name.startsWith('butler_'), tool.name);
    assert.ok(tool.description.length > 40, `${tool.name} 描述太短`);
    assert.equal(tool.parameters.type, 'object');
    assert.equal(typeof tool.execute, 'function');
    assert.equal(typeof tool.output.render, 'function');
  }
});

test('apply()：订阅了宿主事件 agent/inbox/inserted，并且真的能捕获需求', () => {
  const { listeners, tempRoot } = base();
  const handlers = listeners.get('agent/inbox/inserted') ?? [];
  assert.equal(handlers.length, 1, '必须只订阅一次，否则每条消息会重复入箱');

  handlers[0]({
    agent: { id: 'session-1' },
    message: { role: 'user', content: '请帮我给 src/hero.jsx 加上暗黑模式开关，尊重系统偏好' },
  });

  const ledger = path.join(tempRoot, '.dsh-butler', 'requests.jsonl');
  assert.ok(fs.existsSync(ledger), '需求必须落盘到 requests.jsonl');
  const rows = fs
    .readFileSync(ledger, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, 'r-001');
  assert.equal(rows[0].sessionId, 'session-1');
  assert.match(rows[0].text, /暗黑模式开关/);
});

test('apply()：自家打回通知不会被再次捕获（防自噬）', () => {
  const { listeners, tempRoot } = base();
  const handler = listeners.get('agent/inbox/inserted')[0];
  handler({
    agent: { id: 'session-1' },
    message: { role: 'user', content: '【dsh-Agent-Butler 打回通知】任务 t-001 被前台驳回（第 1 次返工）。' },
  });
  const ledger = path.join(tempRoot, '.dsh-butler', 'requests.jsonl');
  const exists = fs.existsSync(ledger);
  assert.equal(exists ? fs.readFileSync(ledger, 'utf8').trim() : '', '', '自家通知不得入箱');
});

test('apply()：注册 Router 提示段与两条动态上下文（空箱时为空串）', () => {
  const { sections, contexts } = base();
  assert.equal(sections.length, 1);
  assert.equal(sections[0].name, 'agent-butler:router');
  assert.equal(sections[0].order, 55);
  assert.equal(sections[0].interpolate, false);
  // v2.0.0：text 改成函数形态，巡查层在线改 routerPromptExtra 才能下一次组装即生效
  const routerText = typeof sections[0].text === 'function' ? sections[0].text() : sections[0].text;
  assert.match(routerText, /butler_add_task/);
  assert.match(routerText, /butler_ingest_request/, '提示词必须教会 Router 用摄取链路');
  assert.match(routerText, /butler_watchdog/, 'v2.0.0 提示词要教 Router 用巡查');
  assert.match(routerText, /100/, 'v2.0.0 要求对外回复 ≤100 字');

  assert.deepEqual(contexts.map((item) => item.name), ['agent-butler:requests', 'agent-butler:inbox', 'agent-butler:watchdog']);
  for (const context of contexts) {
    assert.equal(context.text(), '', `${context.name} 在空箱时必须为空串，否则宿主会显示空提示`);
  }
});

test('apply()：有需求时动态上下文给出可执行指引', async () => {
  const { registered, contexts } = base();
  // v1.7.0 默认进箱即拆卡，这里要验证的是「有需求时提示行出现」，
  // 所以先用 butler_settings 关掉自动流水线（顺带把这个开关也测了）。
  const settings = registered.find((item) => item.name === 'butler_settings');
  const turnedOff = await settings.execute({ auto_ingest: false });
  assert.equal(turnedOff.autoIngest, false);
  const capture = registered.find((item) => item.name === 'butler_capture_request');
  const captured = await capture.execute({ text: '请帮我给 src/hero.jsx 加上暗黑模式开关，尊重系统偏好' });
  assert.equal(captured.captured, true);

  const requestsLine = contexts.find((item) => item.name === 'agent-butler:requests').text();
  assert.match(requestsLine, /待拆解/);
  assert.match(requestsLine, /butler_open_requests/);
  assert.match(requestsLine, /butler_ingest_request/);

  // 拆解之后这行必须消失（否则 Router 每轮都被提醒一次）
  const ingest = registered.find((item) => item.name === 'butler_ingest_request');
  await ingest.execute({ request_id: captured.entry.id });
  assert.equal(contexts.find((item) => item.name === 'agent-butler:requests').text(), '');
});

test('apply()：注册 HTTP 路由，并挂上 kanban', () => {
  const { routes } = base();
  const paths = routes.map((route) => route.path);
  assert.ok(paths.includes('/dsh-agent-butler/api/health'));
  assert.ok(paths.includes('/dsh-agent-butler/api/requests'));
  assert.ok(paths.includes('/dsh-agent-butler/kanban'));
  assert.ok(routes.length >= 18);
});

test('apply()：清理函数全部可执行（热重载不残留）', () => {
  const { disposers } = base();
  assert.ok(disposers.length >= 3);
  for (const { dispose } of disposers) {
    assert.equal(typeof dispose, 'function');
    assert.doesNotThrow(() => dispose());
  }
});

/**
 * v2.3.2（C1）回归：同一进程里第二次 apply = 宿主把插件装了第二遍。
 *
 * 旧实例的路由不清掉时，新实例 26 条全部 `duplicate exact route` 失败，
 * `/api/*` 继续由旧实例应答。这里用 Map + 重复抛错的假 webServer 还原宿主语义，
 * 断言第二次 apply 之前旧实例已被 supersede（路由表被真正交还、journal 留痕）。
 */
test('apply()：同进程二次装载会先 supersede 旧实例，路由不再 duplicate', () => {
  const makeHost = () => {
    const table = new Map();
    let duplicates = 0;
    const ctx = {
      workingDirectory: { defaultDirectory: tmpDir('butler-supersede-') },
      get: () => undefined,
      inject(deps, callback) {
        // cordis 语义：依赖齐全才回调。这里 webServer 就挂在 ctx 上，所以直接给 scope。
        const scope = { ...ctx };
        callback(scope);
        return () => {};
      },
      effect(fn) {
        const dispose = fn();
        return () => {
          if (typeof dispose === 'function') dispose();
        };
      },
      on: () => () => {},
      tools: { register: () => () => {} },
      webServer: {
        register(route) {
          if (table.has(route.path)) {
            duplicates += 1;
            throw new Error(`webserver: duplicate exact route ${route.path}`);
          }
          table.set(route.path, route.handler);
          return () => table.delete(route.path);
        },
      },
    };
    return { ctx, table, duplicates: () => duplicates };
  };

  const first = makeHost();
  apply(first.ctx, { rootDir: first.ctx.workingDirectory.defaultDirectory, defaultProject: 'main' });
  const routeCount = first.table.size;
  assert.ok(routeCount > 0, '第一个实例应注册路由');
  assert.equal(globalThis[INSTANCE_KEY]?.pid, process.pid, '实例槽应指向当前进程的实例');

  const second = makeHost();
  apply(second.ctx, { rootDir: second.ctx.workingDirectory.defaultDirectory, defaultProject: 'main' });

  assert.equal(first.duplicates(), 0, '第二个实例不应撞上第一个实例遗留的路由');
  assert.equal(second.table.size, routeCount, '第二个实例应拿回同样多的端点');
  assert.equal(first.table.size, 0, '旧实例的路由必须被交还宿主');

  const logs = pluginLogs(second.ctx.workingDirectory.defaultDirectory);
  assert.ok(
    logs.some((entry) => entry.type === 'instance_superseded'),
    'journal 里必须留下 instance_superseded 记录',
  );

  try {
    delete globalThis[INSTANCE_KEY];
  } catch {
    /* 隔离失败不影响断言 */
  }
});
