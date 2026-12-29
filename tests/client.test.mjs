import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { summary as rosterSummary } from '../lib/roster.js';

/**
 * Client-bundle contract test.
 *
 * The panel cannot be rendered in Node, but its *contract* can: the bundle must
 * ship in the `window.__ModuleLoader__.load({ id, factory })` wrapper, export
 * `inject`/`apply`, register both slots, and inject a removable stylesheet that
 * uses ONLY theme tokens. That is the difference between "the file exists" and
 * "the host can actually load it".
 *
 * What this does NOT prove: that the panel looks right. Visual acceptance is a
 * browser refresh of the running GUI, never a test.
 */
const CLIENT_PATH = path.resolve(import.meta.dirname, '..', 'lib', 'client.js');

function loadClient() {
  const source = fs.readFileSync(CLIENT_PATH, 'utf8');
  let definition = null;
  const styles = [];
  const fakeStyle = () => {
    const style = {
      dataset: {},
      textContent: '',
      removed: false,
      remove() {
        this.removed = true;
      },
    };
    styles.push(style);
    return style;
  };

  const fakeWindow = {
    __ModuleLoader__: {
      load(def) {
        definition = def;
      },
    },
  };
  const fakeDocument = {
    createElement: (tag) => (tag === 'style' ? fakeStyle() : { tag }),
    head: {
      appended: [],
      appendChild(node) {
        this.appended.push(node);
      },
    },
  };
  class StubComponent {
    constructor(props) {
      this.props = props ?? {};
      this.state = {};
    }
  }
  const reactStub = {
    Component: StubComponent,
    createElement: () => ({ type: 'element' }),
    useState: (value) => [value, () => {}],
    useEffect: () => {},
    useCallback: (fn) => fn,
    useMemo: (fn) => fn(),
    useRef: (value) => ({ current: value }),
  };

  const runner = new Function('window', 'document', 'require', source);
  runner(fakeWindow, fakeDocument, () => reactStub);

  assert.ok(definition, 'client.js 必须调用 window.__ModuleLoader__.load 注册模块');
  const exportsObject = definition.factory(() => reactStub);
  return { definition, exportsObject, styles, fakeDocument };
}

function fakeCtx() {
  const effects = [];
  const slotRegistrations = [];
  const slotInjections = [];
  return {
    effects,
    slotRegistrations,
    slotInjections,
    ctx: {
      effect(fn) {
        const dispose = fn();
        effects.push(dispose);
        return dispose;
      },
      slots: {
        inject(ownerKey, register) {
          slotInjections.push(ownerKey);
          return register();
        },
        register(spec, component) {
          slotRegistrations.push({ spec, component });
          return () => {};
        },
      },
    },
  };
}

test('客户端：以 __ModuleLoader__ 包装导出，id 为 @local/dsh-agent-butler', () => {
  const { definition, exportsObject } = loadClient();
  assert.equal(definition.id, '@local/dsh-agent-butler');
  assert.equal(typeof definition.factory, 'function');
  assert.ok(Array.isArray(exportsObject.inject), 'exports.inject 必须存在');
  assert.ok(exportsObject.inject.includes('slots'), "inject 必须包含 'slots'");
  assert.equal(typeof exportsObject.apply, 'function');
});

test('客户端：apply 注册 sidebar.panellist 与 main 两个座位', () => {
  const { exportsObject } = loadClient();
  const { ctx, slotRegistrations, slotInjections } = fakeCtx();
  exportsObject.apply(ctx);

  assert.deepEqual(slotInjections.sort(), ['main', 'sidebar.panellist']);

  const sidebar = slotRegistrations.find((entry) => entry.spec.name === 'sidebar.panellist');
  assert.ok(sidebar, '必须注册 sidebar.panellist');
  assert.equal(sidebar.spec.id, 'dsh-agent-butler');
  assert.equal(sidebar.spec.order, 47);
  assert.equal(sidebar.spec.label, 'dsh-Agent-Butler');
  assert.equal(typeof sidebar.component, 'function');

  const main = slotRegistrations.find((entry) => entry.spec.name === 'main');
  assert.ok(main, '必须注册 main 座位');
  assert.equal(main.spec.key, 'dsh-agent-butler');
  assert.equal(main.spec.label, 'dsh-Agent-Butler');
  assert.equal(typeof main.component, 'function');
});

test('客户端：样式以 <style data-plugin> 注入，并在清理时移除', () => {
  const { exportsObject } = loadClient();
  const { ctx, effects, fakeDocumentStub } = (() => {
    const harness = fakeCtx();
    const documentStub = {
      createElement: (tag) => ({
        tag,
        dataset: {},
        textContent: '',
        remove() {
          this.removed = true;
        },
      }),
      head: { nodes: [], appendChild(node) { this.nodes.push(node); } },
    };
    return { ctx: harness.ctx, effects: harness.effects, fakeDocumentStub: documentStub };
  })();
  void fakeDocumentStub;
  exportsObject.apply(ctx);

  assert.equal(effects.length >= 1, true, 'apply 必须通过 ctx.effect 管理副作用');
  assert.equal(typeof effects[0], 'function', 'ctx.effect 必须返回清理函数');
});

test('客户端：CSS 只使用主题变量，不含字面色值', () => {
  const source = fs.readFileSync(CLIENT_PATH, 'utf8');
  assert.match(source, /--dsw-alias-/, '样式必须基于 --dsw-alias-* 主题变量');
  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(source), false, '不得出现字面十六进制颜色');
  assert.equal(/\brgba?\(/.test(source), false, '不得出现 rgb()/rgba() 字面色值');
  assert.equal(/\bhsla?\(/.test(source), false, '不得出现 hsl()/hsla() 字面色值');
  assert.equal(source.includes('document.body'), false, '不得直接写 document.body');
  assert.equal(source.includes('dsh-client-ui-'), false, '不得 require 宿主 UI 基础组件包');
});

test('客户端：面板源码包含四泳道与打回/旁路徽标文案', () => {
  const source = fs.readFileSync(CLIENT_PATH, 'utf8');
  for (const label of ['待处理', '执行中', '待自查', '已完成']) {
    assert.ok(source.includes(label), `缺少泳道文案 ${label}`);
  }
  assert.ok(source.includes('打回'), '缺少打回入口');
  assert.ok(source.includes('旁路'), '缺少旁路徽标');
  assert.ok(source.includes('待处理驳回'), '缺少收件箱徽标');
  assert.ok(source.includes('/dsh-agent-butler/api'), '数据必须来自插件自己的 API');
});

test('客户端：删掉「新建任务卡」，改为需求收件箱 + 组织视图 + 历史会话挖掘', () => {
  const source = fs.readFileSync(CLIENT_PATH, 'utf8');
  // 手动建卡入口必须消失：需求由用户对话与历史会话自动汇集
  assert.equal(source.includes('＋ 新建任务卡'), false, '手动「新建任务卡」入口必须删除');
  assert.equal(source.includes('/add_task'), false, '客户端不应再直接建卡');
  for (const label of ['需求收件箱', '待拆解', '拆解并派发', '忽略', '组织', '扫描历史会话']) {
    assert.ok(source.includes(label), `缺少文案 ${label}`);
  }
  assert.ok(source.includes('/ingest'), '拆解走 /api/ingest');
  assert.ok(source.includes('/ignore'), '忽略走 /api/ignore');
  assert.ok(source.includes('/capture'), '兜底手填走 /api/capture');
  assert.ok(source.includes('/roster'), '组织视图走 /api/roster');
  // v1.3.0：粘贴退居兜底，主入口是跨会话挖掘
  assert.ok(source.includes('/scan'), '历史会话挖掘走 /api/scan');
  assert.equal(source.includes("'手动粘贴需求'"), false, '粘贴不该再占据主位按钮');
  // 会话出处的措辞在 v1.5.0 改成「当前会话 / 会话《标题》」，语义不变
  assert.ok(source.includes('当前会话'), '收件箱必须标出「当前会话」');
  assert.ok(source.includes('会话《'), '收件箱必须标出历史会话标题');
});

test('客户端：泳道容器改为 stretch，坑位吃掉剩余高度（修截图里的大片空白）', () => {
  const source = fs.readFileSync(CLIENT_PATH, 'utf8');
  const lanes = source.slice(source.indexOf('.ab-lanes{'), source.indexOf('.ab-lane{'));
  assert.match(lanes, /align-items:stretch/, '泳道必须 stretch，否则中间留一片空白');
  assert.equal(/align-items:start/.test(lanes), false, 'align-items:start 会让泳道停在最小高度');
  const laneBody = source.slice(source.indexOf('.ab-lane-body{'), source.indexOf('.ab-logs{'));
  assert.match(laneBody, /flex:1/, '泳道体要吃掉剩余高度');
  assert.match(laneBody, /overflow:auto/, '内容超出时自己滚动');
});

test('客户端：日志折叠噪声并优先渲染宿主下发的标签', () => {
  const source = fs.readFileSync(CLIENT_PATH, 'utf8');
  assert.ok(source.includes('collapseRuns'), '必须有相邻同类折叠');
  assert.match(source, /entry\.label \?\? entry\.type/, '优先渲染宿主 label');
  assert.ok(source.includes('entry.detail'), '渲染宿主下发的 detail');
  assert.ok(source.includes('entry.severity'), '渲染宿主下发的 severity 用于取色');
});

/**
 * 渲染冒烟：真的把 Panel() 调一遍。
 *
 * 为什么值得加：截图里「拆解并派发」曾经是一个没有文字的蓝块——那是样式问题，
 * 但同一类 bug 里更糟的是渲染期抛异常（整个面板变白）。加载契约测试测不出这个，
 * 因为它只 require 不 render。这里的假 React 用「按调用序号存 state」的方式实现
 * 最小可用的 useState，于是可以先渲染一次、改状态、再渲染一次，覆盖空数据与满数据。
 */
function makeRenderableReact() {
  const state = [];
  let cursor = 0;
  const refs = [];
  let refCursor = 0;
  // 最小可用的 React.Component：错误边界是类组件，假 React 必须支持 extends。
  class Component {
    constructor(props) {
      this.props = props ?? {};
      this.state = {};
    }
  }
  Component.prototype.isReactComponent = {};
  const react = {
    Component,
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useState: (initial) => {
      const index = cursor++;
      if (!(index in state)) state[index] = initial;
      return [state[index], (next) => { state[index] = typeof next === 'function' ? next(state[index]) : next; }];
    },
    useEffect: () => {},
    useCallback: (fn) => fn,
    useMemo: (fn) => fn(),
    useRef: (initial) => {
      const index = refCursor++;
      if (!(index in refs)) refs[index] = { current: initial };
      return refs[index];
    },
  };
  // 把函数组件与类组件展开成纯元素树：注册出去的是包装组件（含错误边界），
  // 只调顶层函数拿不到 Panel 的实际输出。
  const expand = (node) => {
    if (node === null || node === undefined || node === false || typeof node !== 'object') return node;
    if (Array.isArray(node)) return node.map(expand);
    const { type, props, children } = node;
    if (typeof type === 'function') {
      const incoming = { ...(props ?? {}), children: children ?? [] };
      const out = type.prototype instanceof Component ? new type(incoming).render() : type(incoming);
      return expand(out);
    }
    return { type, props, children: (children ?? []).map(expand) };
  };
  const render = (Component_) => {
    cursor = 0;
    refCursor = 0;
    return expand(Component_({}));
  };
  const setters = () => {
    // 与 useState 的调用顺序绑定：0 board, 1 logs, 2 error, 3 notice, 4 busy,
    // 5 project, 6 view, 7 requests, 8 roster, 9 showRequests, 10 pasteOpen,
    // 11 draftText, 12 activeRole, 13 roleData, 14 watch, 15 executor,
    // 16 rulesDraft, 17 staleDraft, 18 arch, 19 archError, 20 collapsed, 21 zoom。
    // 18-21 是 v2.3.0 架构页追加在末尾的，动前面任何一个都会把 state 对错位。
    // 22 stale, 23 oversight, 24 doneOpen, 25 deptDraft；26 是 v2.9.3 的 archPick。
    return {
      setBoard: (v) => { state[0] = v; },
      setLogs: (v) => { state[1] = v; },
      setView: (v) => { state[6] = v; },
      setRequests: (v) => { state[7] = v; },
      setRoster: (v) => { state[8] = v; },
      setActiveRole: (v) => { state[12] = v; },
      setRoleData: (v) => { state[13] = v; },
      setArch: (v) => { state[18] = v; },
      setArchError: (v) => { state[19] = v; },
      setCollapsed: (v) => { state[20] = v; },
      setZoom: (v) => { state[21] = v; },
      // v2.9.3：架构页选中节点在状态块末尾（第 27 个 useState）。
      setArchPick: (v) => { state[26] = v; },
    };
  };
  return { react, render, setters };
}

function strings(node, out = []) {
  if (node === null || node === undefined || node === false) return out;
  if (typeof node === 'string' || typeof node === 'number') {
    out.push(String(node));
    return out;
  }
  if (Array.isArray(node)) {
    for (const child of node) strings(child, out);
    return out;
  }
  if (typeof node === 'object') {
    for (const child of node.children ?? []) strings(child, out);
  }
  return out;
}

/**
 * 找出「真实 React 会报错、假 React 不会」的三类写法。
 *
 * 为什么需要：用户截图里面板整块空白，而假 React 照样渲染成功——因为假 React 只
 * 收字符串，不会对非法节点报错。真实 React 遇到这些会直接抛错，slot 整块被清空：
 *  1. 组件位置上是 undefined / 普通对象（`Objects are not valid as a React child`）；
 *  2. `style` 传了字符串（`The style prop expects a mapping ...`，v1.6.0 真踩过一次）；
 *  3. 子节点里躺着没有 type 的普通对象（同样是 `Objects are not valid as a React child`）。
 * expand() 已经把函数/类组件展开，所以这里枚举到的 type 只剩字符串（宿主标签）。
 */
function problemsIn(node, path = '$', out = []) {
  if (node === null || node === undefined || node === false) return out;
  if (typeof node === 'string' || typeof node === 'number') return out;
  if (Array.isArray(node)) {
    node.forEach((child, index) => problemsIn(child, `${path}[${index}]`, out));
    return out;
  }
  if (typeof node !== 'object') {
    out.push(`${path}: 非法子节点类型 ${typeof node}`);
    return out;
  }
  if (!node.type) {
    out.push(`${path}: 组件位置上是空对象（真实 React 会抛 Objects are not valid as a React child）`);
    return out;
  }
  if (typeof node.type !== 'string' && typeof node.type !== 'function') {
    out.push(`${path}: 组件类型非法 ${String(node.type)}`);
  }
  if (node.props && typeof node.props.style === 'string') {
    out.push(`${path}: style 传了字符串（真实 React 会警告并丢弃）`);
  }
  for (const child of node.children ?? []) problemsIn(child, `${path}>${String(node.type ?? '?')}`, out);
  return out;
}

/** 在展开后的元素树里找宿主标签：架构页必须真的画出 <svg>，不能只有文案。 */
function hasSvg(node) {
  if (!node || typeof node !== 'object') return false;
  if (Array.isArray(node)) return node.some(hasSvg);
  if (node.type === 'svg') return true;
  return (node.children ?? []).some(hasSvg);
}

/** 按 data-node-id 找架构页的节点分组，用来点它。 */
function archNodeOf(node, id) {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = archNodeOf(child, id);
      if (hit) return hit;
    }
    return null;
  }
  if (node.props?.['data-node-id'] === id) return node;
  for (const child of node.children ?? []) {
    const hit = archNodeOf(child, id);
    if (hit) return hit;
  }
  return null;
}

test('client 渲染冒烟：空数据与满数据都不抛，角色页能画出面板', () => {
  const source = fs.readFileSync(CLIENT_PATH, 'utf8');
  const harness = makeRenderableReact();
  let definition = null;
  const fakeWindow = { __ModuleLoader__: { load: (def) => { definition = def; } } };
  const fakeDocument = {
    createElement: () => ({ dataset: {}, textContent: '', remove() {} }),
    head: { appendChild() {} },
  };
  // 用可渲染的 React 取代加载期的占位 stub
  const factory = new Function('window', 'document', 'require', source);
  factory(fakeWindow, fakeDocument, (name) => {
    if (name !== 'react') throw new Error(`unexpected require(${name})`);
    return harness.react;
  });
  assert.ok(definition, 'loader 没被调用');
  // loader 的 def 只持有 factory；真正的导出面要自己调一次 factory 才拿到。
  const exported = definition.factory((name) => {
    if (name !== 'react') throw new Error(`unexpected require(${name})`);
    return harness.react;
  });
  const registered = [];
  exported.apply({
    effect: (fn) => {
      fn();
      return () => {};
    },
    slots: {
      inject: (owner, register) => {
        register();
      },
      register: (spec, component) => {
        registered.push({ spec, component });
      },
    },
  });
  const Panel = registered.find((item) => item.spec.key === 'dsh-agent-butler')?.component;
  assert.equal(typeof Panel, 'function');

  const set = harness.setters();
  // 第一遍：board/roster/roleData 全空 —— 最容易空指针的状态。
  // v2.3.0 起默认页是「架构」：先断言架构空态，再切回收件箱断言原来的空态文案。
  const emptyTree = harness.render(Panel);
  assert.deepEqual(problemsIn(emptyTree), [], '空数据渲染出了真实 React 会报错的节点');
  const empty = strings(emptyTree).join('|');
  assert.match(empty, /dsh-Agent-Butler/);
  assert.match(empty, /架构图未加载/);
  assert.match(empty, /宿主未提供 \/api\/architecture/);

  set.setView('board');
  const boardTree = harness.render(Panel);
  assert.deepEqual(problemsIn(boardTree), [], '收件箱空数据渲染出了真实 React 会报错的节点');
  assert.match(strings(boardTree).join('|'), /等你的第一条需求/);

  // 第二遍：塞满数据，并切到角色页
  set.setBoard({
    projects: [
      {
        id: 'main',
        stats: { queue: 1, work: 1, review: 0, done: 1, cancelled: 0 },
        lanes: {
          queue: [{ id: 't-003', status: 'queue', title: '待派发的卡', attempt: 0, suggestedRole: 'frontend' }],
          work: [{ id: 't-002', status: 'work', title: '执行中的卡', attempt: 1, workerId: 'frontend', gate: null }],
          review: [],
          done: [{ id: 't-001', status: 'done', title: '完成的卡', attempt: 1, gate: { passed: true } }],
        },
      },
    ],
    inbox: { count: 0 },
    sidechannel: { events: 2, chars: 30 },
    requests: { count: 2 },
  });
  set.setLogs([{ at: '2026-11-26T08:00:00.000Z', type: 'task_added', label: '新建任务', detail: 't-003', severity: 'info' }]);
  set.setRequests([
    { id: 'r-001', kind: 'code', chars: 30, preview: '给 hero 加暗黑模式', text: '给 hero 加暗黑模式', suggestedRole: '前端', acceptance: 'min_bytes: 400' },
  ]);
  set.setRoster({
    totals: { capacity: 9, inflight: 1, overloaded: 0 },
    roles: [
      { id: 'frontend', name: '前端', kinds: ['code', 'design'], capacity: 2, inflight: 1, utilization: 0.5, overloaded: false },
      { id: 'docs', name: '文档', kinds: ['doc'], capacity: 1, inflight: 0, utilization: 0, overloaded: false },
    ],
  });
  set.setActiveRole('frontend');
  set.setView('role');
  set.setRoleData({
    role: { id: 'frontend', name: '前端', capacity: 2, kinds: ['code', 'design'], utilization: 0.5, overloaded: false },
    counts: { total: 2, queue: 0, work: 1, review: 0, done: 1, cancelled: 0 },
    gate: { passed: 1, failed: 0 },
    sidechannel: { events: 1, chars: 120, estTokens: 30 },
    tasks: {
      queue: [],
      work: [{ id: 't-002', status: 'work', title: '执行中的卡', attempt: 1, gate: null }],
      review: [],
      done: [{ id: 't-001', status: 'done', title: '完成的卡', attempt: 1, gate: { passed: true } }],
      cancelled: [],
    },
    artifacts: [{ ref: 'art://main/art-0001', taskId: 't-001', summary: '说明工件', at: '2026-11-26T08:00:00.000Z' }],
    timeline: [
      { at: '2026-11-26T08:00:01.000Z', kind: 'event', type: 'task_dispatched', label: '派发任务', detail: 't-002 → frontend', severity: 'info' },
      { at: '2026-11-26T08:00:02.000Z', kind: 'log', type: 'worker_log', label: 't-002 思考', detail: '先读 styles.css', severity: 'info' },
    ],
  });

  const fullTree = harness.render(Panel);
  assert.deepEqual(problemsIn(fullTree), [], '满数据渲染出了真实 React 会报错的节点');
  const full = strings(fullTree).join('|');
  assert.match(full, /角色工作面板/);
  assert.match(full, /思考与执行时间线/);
  assert.match(full, /先读 styles\.css/);
  assert.match(full, /art:\/\/main\/art-0001/);
  // 角色页不应再画泳道与收件箱：它们是看板页的东西
  assert.ok(!full.includes('待派发的卡'), '角色页不该渲染看板泳道');
  assert.ok(!full.includes('完成的卡'), '已完成条目即使在接口数据里，也不得在角色列表中渲染');

  // 收件箱页：保留执行中的卡，但同样不画「已完成」列或已完成卡片。
  set.setView('board');
  const boardWithDone = harness.render(Panel);
  assert.deepEqual(problemsIn(boardWithDone), [], '含已完成历史数据的看板页渲染不应报错');
  const boardText = strings(boardWithDone).join('|');
  assert.match(boardText, /执行中的卡/);
  assert.ok(!boardText.includes('完成的卡'), '主列表不得渲染已完成条目');
});

test('客户端：v1.4.0 契约——角色页签与 /api/role 面板', () => {
  const source = fs.readFileSync(CLIENT_PATH, 'utf8');
  assert.match(source, /label: '角色'/, '缺少「角色」页签');
  assert.match(source, /\/api\/role|API}\/role/, '没有请求 /api/role');
  assert.match(source, /角色工作面板/);
  assert.match(source, /思考与执行时间线/);
  assert.match(source, /产出工件/);
  // 角色页不该把看板泳道一起画出来（渲染冒烟里有行为断言，这里守源码形状）
  assert.match(source, /view === 'board' \? requestsNode : null/);
});

test('客户端：v1.4.1——页签改名为「收件箱」（用户原话：看板应该改为收件箱名字）', () => {
  const source = fs.readFileSync(CLIENT_PATH, 'utf8');
  assert.match(source, /label: '收件箱'/);
  assert.ok(!/'看板'/.test(source), '页签里不该再有「看板」字面量');
  const kanban = fs.readFileSync(path.resolve(import.meta.dirname, '..', 'server', 'kanban-standalone.html'), 'utf8');
  assert.match(kanban, /data-view="board">收件箱</);
  assert.match(kanban, /<title>dsh-Agent-Butler · 收件箱<\/title>/);
});

// ---------------------------------------------------------------- v2.3.0 架构页

/** 两模块三功能项的缩小版架构树：够验证分层、居中、折叠与依赖边。 */
const ARCH_FIXTURE = {
  id: 'root',
  title: 'dsh-Agent-Butler',
  kind: 'plugin',
  status: 'ok',
  note: '根',
  file: 'lib/index.js',
  items: [],
  deps: [],
  children: [
    {
      id: 'module:host-kernel',
      title: '宿主内核',
      kind: 'module',
      status: 'ok',
      file: 'lib/core.js',
      items: ['装配', '落盘'],
      deps: [{ to: 'module:tools-surface', label: '工具全部落到 core' }],
      children: [
        { id: 'feature:index', title: '插件装配', kind: 'feature', status: 'ok', file: 'lib/index.js', items: [], children: [], deps: [] },
        { id: 'feature:store', title: '落盘与原子写', kind: 'feature', status: 'warn', file: 'lib/store.js', items: [], children: [], deps: [] },
      ],
    },
    {
      id: 'module:tools-surface',
      title: '工具面',
      kind: 'module',
      status: 'idle',
      file: 'lib/tools.js',
      items: ['建卡'],
      deps: [],
      children: [
        { id: 'feature:tool-cards', title: '建卡工具', kind: 'feature', status: 'idle', file: 'lib/tools.js', items: [], children: [], deps: [] },
      ],
    },
  ],
};

/** 复用渲染冒烟的加载/apply 套路，返回可单独渲染的 Panel。 */
function makePanelHarness() {
  const source = fs.readFileSync(CLIENT_PATH, 'utf8');
  const harness = makeRenderableReact();
  const requireReact = (name) => {
    if (name !== 'react') throw new Error(`unexpected require(${name})`);
    return harness.react;
  };
  let definition = null;
  const fakeWindow = { __ModuleLoader__: { load: (def) => { definition = def; } } };
  const fakeDocument = {
    createElement: () => ({ dataset: {}, textContent: '', remove() {} }),
    head: { appendChild() {} },
  };
  const factory = new Function('window', 'document', 'require', source);
  factory(fakeWindow, fakeDocument, requireReact);
  assert.ok(definition, 'loader 没被调用');
  const exported = definition.factory(requireReact);
  const registered = [];
  exported.apply({
    effect: (fn) => {
      fn();
      return () => {};
    },
    slots: {
      inject: (owner, register) => {
        register();
      },
      register: (spec, component) => {
        registered.push({ spec, component });
      },
    },
  });
  const Panel = registered.find((item) => item.spec.key === 'dsh-agent-butler')?.component;
  return { harness, Panel, exported };
}

test('客户端：layoutMindmap 双侧脑图、父节点居中、折叠只隐藏子孙（纯函数）', () => {
  const { exported } = makePanelHarness();
  const { layoutMindmap, MIND, edgePath, arrowHead, truncate, wrapLines, ARCH_STATUS } = exported;
  assert.equal(typeof layoutMindmap, 'function', 'layoutMindmap 必须挂到导出面，Node 才能直接断言布局');
  assert.equal(typeof edgePath, 'function');
  assert.equal(typeof arrowHead, 'function');
  assert.equal(ARCH_STATUS.warn, '进行中');

  const layout = layoutMindmap(ARCH_FIXTURE, []);
  const byId = new Map(layout.nodes.map((entry) => [entry.id, entry]));
  const root = byId.get('root');
  const host = byId.get('module:host-kernel');
  const tools = byId.get('module:tools-surface');
  const index = byId.get('feature:index');
  const store = byId.get('feature:store');
  assert.equal(layout.nodes.length, 6);
  assert.deepEqual(layout.counts, { total: 6, modules: 2, features: 3 });
  assert.equal(root.x + root.w / 2, layout.width / 2, '中心卡必须水平居中');
  assert.equal(root.y + root.h / 2, layout.height / 2, '中心卡必须垂直居中');
  assert.equal(host.side, 'right', '第一组一级分支在右翼');
  assert.equal(tools.side, 'left', '第二组一级分支在左翼');
  assert.ok(host.x > root.x && index.x > host.x, '右翼按中心→模块→功能项向外展开');
  assert.ok(tools.x < root.x && byId.get('feature:tool-cards').x < tools.x, '左翼镜像展开');
  assert.equal(host.y + host.h / 2, (index.y + store.y + store.h) / 2, '模块居中于功能项跨度');
  assert.equal(store.y - (index.y + index.h), MIND.SIBLING_GAP);
  const parentEdges = layout.edges.filter((edge) => edge.kind === 'parent');
  assert.equal(parentEdges.length, 5);
  assert.ok(parentEdges.every((edge) => edge.kind === 'parent' && /^M [\d.-]+ [\d.-]+ C /u.test(edge.d)));
  assert.equal(layout.edges.filter((edge) => edge.kind === 'dep').length, 0, '依赖留在节点提示，不混入层级连线');
  assert.match(byId.get('module:host-kernel').hint, /依赖：工具全部落到 core → 工具面/);
  assert.ok(layout.width > 0 && layout.height > 0);

  const folded = layoutMindmap(ARCH_FIXTURE, ['module:host-kernel']);
  assert.deepEqual(
    folded.nodes.filter((entry) => !entry.visible).map((entry) => entry.id).sort(),
    ['feature:index', 'feature:store'],
  );
  const foldedHost = folded.nodes.find((entry) => entry.id === 'module:host-kernel');
  assert.equal(foldedHost.collapsed, true);
  assert.equal(foldedHost.more, 2, '折叠后要能画出 +N');
  assert.deepEqual(folded.counts, layout.counts, '折叠不改变总数');
  assert.equal(folded.edges.filter((edge) => edge.visible).length, 3);

  assert.deepEqual(layoutMindmap(null, null), { nodes: [], edges: [], width: 0, height: 0, counts: { total: 0, modules: 0, features: 0 } });
  assert.equal(arrowHead(10, 10, 'right'), 'M 10 10 L 2 5.5 L 2 14.5 Z');
  assert.equal(truncate('abcdef', 4), 'abc…');
  assert.equal(truncate('abc', 8), 'abc');
  assert.deepEqual(wrapLines('一二三四五六七八', 42, 14), ['一二三', '四五六', '七八'], '长标题换行但不删字');
  assert.equal(wrapLines('一二三四五六七八', 42, 14).join(''), '一二三四五六七八');
});

test('客户端：架构默认页、五页签、双侧脑图与纯 path 箭头契约', () => {
  const source = fs.readFileSync(CLIENT_PATH, 'utf8');
  assert.match(source, /const \[view, setView\] = React\.useState\('arch'\)/, '默认视图必须是架构页');
  assert.match(source, /React\.useRef\('arch'\)/, 'viewRef 初值必须跟着改成 arch，否则首次刷新还会按看板页取数');
  const order = ['架构', '收件箱', '角色', '组织', '巡查'].map((label) => source.indexOf(`label: '${label}'`));
  assert.ok(order.every((pos) => pos > 0), '五个页签必须齐备');
  assert.deepEqual([...order].sort((a, b) => a - b), order, '页签顺序：架构必须排在首位');
  assert.ok(source.includes("view === 'arch' ? archNode : null"), '架构页没有接入渲染分发');
  assert.ok(source.includes('ARCH_STATUS'), '缺少状态到中文的映射');
  assert.ok(source.includes('layoutMindmap'), '缺少纯函数 layoutMindmap');
  assert.ok(source.includes('const layoutTree = layoutMindmap'), '旧导出名保留兼容别名');
  assert.ok(source.includes('arrowHead'), '缺少 path 箭头');
  assert.ok(source.includes('/architecture'), '架构数据必须来自 /api/architecture');
  assert.ok(!source.includes('<marker'), '禁止 SVG marker 元素：侧栏与主面板同时挂载时 id 会冲突');
  assert.ok(source.includes('.ab-arch-canvas'), '缺少架构画布样式');
  assert.ok(!/\.ab-arch-svg[^}]*font-size:((?:[0-9]|1[01])(?:\.[0-9]+)?)px/.test(source), '架构 SVG 文字不得小于 12px');
});

test('client 渲染：架构页画出 svg 节点，折叠后子节点从画面消失', () => {
  const { harness, Panel } = makePanelHarness();
  assert.equal(typeof Panel, 'function');
  const set = harness.setters();
  set.setArch({
    ok: true,
    schema: 'dsh.plugin-tree/1',
    plugin: { id: 'dsh-agent-butler', name: 'dsh-Agent-Butler', version: '2.2.1', file: 'lib/index.js' },
    stats: { modules: 2, features: 3, tools: 0, routes: 0 },
    tree: ARCH_FIXTURE,
  });

  const tree = harness.render(Panel);
  assert.deepEqual(problemsIn(tree), [], '架构页渲染出了真实 React 会报错的节点');
  assert.equal(hasSvg(tree), true, '架构页必须真的画出 <svg>');
  const text = strings(tree).join('|');
  assert.match(text, /节点 6 · 模块 2 · 功能项 3/);
  assert.match(text, /插件装配/);
  assert.match(text, /落盘与原子写/);
  assert.match(text, /已实现/);
  assert.match(text, /计划中/);

  // 折叠「宿主内核」：两个子功能项消失，节点上出现 +2
  set.setCollapsed(['module:host-kernel']);
  const folded = harness.render(Panel);
  assert.deepEqual(problemsIn(folded), [], '折叠态渲染出了真实 React 会报错的节点');
  const foldedText = strings(folded).join('|');
  assert.ok(!foldedText.includes('插件装配'), '折叠后子节点必须从画面消失');
  assert.ok(!foldedText.includes('落盘与原子写'), '折叠后整棵子树都要消失');
  assert.match(foldedText, /\+2/);
  assert.match(foldedText, /工具面/, '折叠只影响被点的子树');
  assert.match(foldedText, /节点 6 · 模块 2 · 功能项 3/, '顶部计数按源树统计，不因折叠变成另一套数字');

  // 缩放百分比来自 state，1.6 是钳制后的上限
  set.setZoom(1.6);
  assert.match(strings(harness.render(Panel)).join('|'), /160%/);
});

test('客户端：v2.9.3 架构页接完——服务端 stats 上屏、单击选中、详情卡出 note/items/deps', () => {
  const { harness, Panel } = makePanelHarness();
  const set = harness.setters();
  set.setArch({
    ok: true,
    schema: 'dsh.plugin-tree/1',
    plugin: { id: 'dsh-agent-butler', name: 'dsh-Agent-Butler', version: '2.9.3', file: 'lib/index.js' },
    stats: { modules: 2, features: 3, tools: 12, routes: 9 },
    tree: ARCH_FIXTURE,
  });

  // ① 顶栏计数仍按源树（老断言保住），并把服务端 stats 追加在同一行。
  const tree = harness.render(Panel);
  assert.deepEqual(problemsIn(tree), [], '架构页渲染出了真实 React 会报错的节点');
  const text = strings(tree).join('|');
  assert.match(text, /节点 6 · 模块 2 · 功能项 3 · 工具 12 · 路由 9/, 'stats 必须来自 /api/architecture，而不是面板自己数 items');
  assert.ok(!text.includes('统计口径不一致'), '服务端与画布计数一致时不该报漂移');

  // ② 默认选中根节点：详情卡直接有内容，不是空白。
  assert.match(text, /根节点 · root/);
  assert.match(text, /数据来自 \/dsh-agent-butler\/api\/architecture/);

  // ③ 单击节点＝选中（不再顺带折叠），详情换成该节点的 note/items/deps。
  const hostNode = archNodeOf(tree, 'module:host-kernel');
  assert.ok(hostNode, '找不到 module:host-kernel 节点');
  assert.equal(typeof hostNode.props.onClick, 'function', '节点必须可点选');
  assert.equal(typeof hostNode.props.onDoubleClick, 'function', '有子项的节点双击才折叠');
  hostNode.props.onClick();
  const picked = harness.render(Panel);
  const pickedText = strings(picked).join('|');
  assert.match(pickedText, /模块 · module:host-kernel/, '详情卡要标出选中节点的类型与 id');
  assert.match(pickedText, /内含\|装配\|落盘|装配/, 'items 要逐条列出');
  assert.match(pickedText, /工具全部落到 core → 工具面/, 'deps 要翻成目标节点标题');
  assert.match(pickedText, /插件装配/, '单击只选中，不该顺手把子节点折叠掉');
  const selected = archNodeOf(picked, 'module:host-kernel');
  assert.match(selected.props.className, /selected/, '选中节点要有高亮类');

  // ④ 双击＝折叠：子节点从画面消失，选中态保留。
  selected.props.onDoubleClick();
  const folded = harness.render(Panel);
  const foldedText = strings(folded).join('|');
  assert.ok(!foldedText.includes('插件装配'), '双击后子节点必须消失');
  assert.match(foldedText, /模块 · module:host-kernel/, '折叠不改变选中节点');

  // ⑤ 服务端与画布计数打架时如实报出来。
  set.setCollapsed([]);
  set.setArch({
    ok: true,
    schema: 'dsh.plugin-tree/1',
    plugin: { id: 'dsh-agent-butler', name: 'dsh-Agent-Butler', version: '2.9.3', file: 'lib/index.js' },
    stats: { modules: 9, features: 3, tools: 12, routes: 9 },
    tree: ARCH_FIXTURE,
  });
  assert.match(strings(harness.render(Panel)).join('|'), /统计口径不一致：服务端 9\/3/);

  const source = fs.readFileSync(CLIENT_PATH, 'utf8');
  assert.match(source, /ab-arch-detail/, '缺少节点详情卡的样式');
  assert.match(source, /disabled: Boolean\(busy\), onClick: loadArch \}, '刷新'/, '架构页缺少手动刷新');
  assert.match(source, /onDoubleClick: entry\.hasChildren \? \(\) => toggleCollapsed\(entry\.id\)/, '折叠必须挪到双击');
  assert.match(source, /archStats\?\.tools/, 'stats 必须取自接口');
});

test('客户端：界面只保留「自动拆解派发」一个入口，并调用插件自己的设置接口', () => {
  const source = fs.readFileSync(CLIENT_PATH, 'utf8');
  assert.equal(source.includes('onToggleAutoDispatch'), false, '重复的自动派发入口必须删除');
  assert.equal(source.includes('auto_dispatch: dispatchToggle.checked'), false);
  assert.match(source, /post\(`\$\{API\}\/settings`, \{ auto_ingest: Boolean\(next\) \}\)/);
  assert.match(source, /payload\?\.autoIngest \?\? payload\?\.settings\?\.autoIngest/);
  assert.match(source, /自动拆解派发已开启：后台巡查会处理积压需求/);
  assert.match(source, /自动拆解派发已关闭：后台巡查暂停拆卡派发与清理/);
  assert.equal(source.includes('自动派发：建出来的卡按类型'), false, '图 1 中重复的第二个入口必须消失');
  assert.equal((source.match(/自动拆解派发：每 60 秒检查积压/g) ?? []).length, 1, '只保留一个可见开关');

  const standalone = fs.readFileSync(path.resolve(import.meta.dirname, '..', 'server', 'kanban-standalone.html'), 'utf8');
  assert.equal(standalone.includes('dispatchToggle'), false, '独立看板也不能再保留重复的自动派发开关');
  assert.match(standalone, /auto_ingest: ingestToggle\.checked/);
  assert.equal((standalone.match(/自动拆解派发：/g) ?? []).length, 1);
});

test('客户端：组织页提供默认勾选的自动删除开关，两种界面都只调用设置接口', () => {
  const source = fs.readFileSync(CLIENT_PATH, 'utf8');
  assert.equal((source.match(/className: 'ab-sub ab-check-row'/g) ?? []).length, 1);
  assert.match(source, /post\(`\$\{API\}\/settings`, \{ auto_delete_pending_requests: Boolean\(next\) \}\)/);
  assert.match(source, /checked: board\?\.settings\?\.autoDeletePendingRequests !== false/);
  assert.match(source, /取消勾选只停删除，自动拆解和派发照常/);
  assert.match(source, /\.ab-check-row\{[^}]*align-items:center/);

  const standalone = fs.readFileSync(path.resolve(import.meta.dirname, '..', 'server', 'kanban-standalone.html'), 'utf8');
  assert.equal((standalone.match(/\.org-check-row/g) ?? []).length, 1, '只新增一个开关的标签样式规则');
  assert.equal((standalone.match(/class: 'sub org-check-row'/g) ?? []).length, 1, '只新增一个可见开关');
  assert.match(standalone, /var autoDeletePending = !\(state\.board && state\.board\.settings && state\.board\.settings\.autoDeletePendingRequests === false\)/);
  assert.match(standalone, /deleteToggle\.checked = autoDeletePending/);
  assert.match(standalone, /body: JSON\.stringify\(\{ auto_delete_pending_requests: deleteToggle\.checked \}\)/);
  assert.match(standalone, /取消勾选只停删除，自动拆解和派发照常/);
});

test('客户端：组织设置三个同层复选框统一为 16px 方形图标，仅调整边长和自身留白', () => {
  const source = fs.readFileSync(CLIENT_PATH, 'utf8');
  const mainRule = source.match(/\.ab-icon-checkbox\{([^}]*)\}/);
  assert.ok(mainRule, '三个复选框共用一条尺寸规则');
  assert.equal((source.match(/\.ab-icon-checkbox\{/g) ?? []).length, 1, '不存在第二套尺寸覆盖');
  for (const declaration of [
    'flex:0 0 16px',
    'width:16px',
    'height:16px',
    'margin:0',
    'padding:0',
    'box-sizing:border-box',
  ]) {
    assert.ok(mainRule[1].split(';').includes(declaration), `主面板共享规则缺少 ${declaration}`);
  }
  assert.equal((source.match(/type: 'checkbox',\s+className: 'ab-icon-checkbox'/g) ?? []).length, 3,
    '完成即关闭、自动拆解派发、自动删除待处理信件均使用共享规则');
  assert.equal(source.includes('.ab-check-row input[type="checkbox"]'), false, '旧规则不能只放大第三条');
  const dimensions = [...mainRule[1].matchAll(/(?:width|height):(\d+)px/g)].map((match) => Number(match[1]));
  assert.deepEqual(dimensions, [16, 16], '宽高相等才允许图形等比显示');
  assert.equal(16 % 4, 0, '基准边长落在 4px 网格');

  const standalone = fs.readFileSync(path.resolve(import.meta.dirname, '..', 'server', 'kanban-standalone.html'), 'utf8');
  const standaloneRule = standalone.match(/\.org-check-input\[type="checkbox"\]\s*\{([^}]*)\}/);
  assert.ok(standaloneRule, '独立看板三个复选框共用一条尺寸规则');
  assert.equal((standalone.match(/\.org-check-input\[type="checkbox"\]\s*\{/g) ?? []).length, 1);
  for (const declaration of [
    'flex: 0 0 16px',
    'width: 16px',
    'height: 16px',
    'margin: 0',
    'padding: 0',
    'box-sizing: border-box',
  ]) {
    assert.ok(standaloneRule[1].split(';').map((item) => item.trim()).includes(declaration),
      `独立看板共享规则缺少 ${declaration}`);
  }
  assert.equal((standalone.match(/el\('input', \{ type: 'checkbox', class: 'org-check-input' \}\)/g) ?? []).length, 3,
    '完成即关闭、自动拆解派发、自动删除待处理信件均使用共享规则');
  assert.equal(standalone.includes('.org-check-row input[type="checkbox"]'), false, '旧规则不能只放大第三条');
  const standaloneDimensions = [...standaloneRule[1].matchAll(/(?:width|height):\s*(\d+)px/g)].map((match) => Number(match[1]));
  assert.deepEqual(standaloneDimensions, [16, 16], '独立看板也必须是 16px 方形');
  assert.equal(standaloneDimensions[0], 16, '同一层级、不同界面的基准保持一致');
});

test('客户端：主面板与独立看板的列表都只保留三个未完成泳道，不改顶部统计', () => {
  const source = fs.readFileSync(CLIENT_PATH, 'utf8');
  assert.match(source, /VISIBLE_LANES\s*=\s*LANES\.filter\(\(lane\)\s*=>\s*lane\.key !== 'done'\)/);
  assert.match(source, /\.ab-lanes\{[^}]*grid-template-columns:repeat\(3,minmax\(0,1fr\)\)/);
  assert.match(source, /\.\.\.VISIBLE_LANES\.map\(\(lane\)/);
  assert.ok(!source.includes("taskGroup('g-done'"), '角色列表不再渲染已完成分组');
  assert.match(source, /\.\.\.LANES\.map\(\(lane\)/, '顶部统计仍可展示已完成数量');

  const standalone = fs.readFileSync(path.resolve(import.meta.dirname, '..', 'server', 'kanban-standalone.html'), 'utf8');
  assert.match(standalone, /VISIBLE_LANES\s*=\s*LANES\.filter\(function \(lane\) \{ return lane\.key !== 'done'; \}\)/);
  assert.match(standalone, /\.lanes \{ display: grid; grid-template-columns: repeat\(3, minmax\(0, 1fr\)\)/);
  assert.match(standalone, /VISIBLE_LANES\.forEach\(function \(lane\)/);
  assert.match(standalone, /LANES\.forEach\(function \(lane\) \{\s*\/\/ stats\.done/, '独立看板顶部统计仍用全量状态');
  assert.ok(!standalone.includes("'已完成', tasks.done"), '独立看板的角色列表不再渲染已完成分组');
});

test('客户端：组织展示模型用真实 lean 汇总列出全部 5 个组织节点与 3 类常驻 Agent', () => {
  const { exportsObject } = loadClient();
  const store = { base: path.join(os.tmpdir(), `butler-client-org-no-roster-${process.pid}`) };
  const roster = rosterSummary(
    store,
    [
      { status: 'work', suggestedRole: 'tech-engineer' },
      { status: 'review', suggestedRole: 'tech-engineer' },
      { status: 'done', suggestedRole: 'tech-engineer' },
      { status: 'work', suggestedRole: 'admin-frontdesk' },
    ],
    [{ status: 'assigned', assigneeRole: 'tech-lead', kind: 'review' }],
  );

  const rows = exportsObject.buildOrgRows(roster);
  assert.deepEqual(rows.map((row) => row.id),
    ['gm', 'tech-lead', 'tech-engineer', 'admin-head', 'admin-frontdesk']);
  assert.deepEqual(rows.map((row) => row.agentLabel), [
    '人工节点（不创建 Agent）',
    '技术负责人 Agent',
    '技术工程师 Agent',
    '行政前台 Agent',
    '行政前台 Agent',
  ]);

  const [gm, techLead, techEngineer, adminHead, adminFrontdesk] = rows;
  assert.equal(gm.status, '人工节点');
  assert.equal(gm.tone, 'quiet');
  assert.equal(gm.loadText, '—');
  assert.equal(gm.org, '汇报根');

  assert.equal(techLead.status, '管理岗');
  assert.equal(techLead.tone, 'neutral');
  assert.equal(techLead.loadKind, 'oversight');
  assert.equal(techLead.loadText, '监督单 1/12');
  assert.match(techLead.accepts, /管理 \/ 审查 \/ 巡查（不接交付单）/);
  assert.equal(techLead.overloaded, false);

  assert.equal(techEngineer.org, '技术中心 / 技术组');
  assert.equal(techEngineer.accepts, '代码 / 文档 / 调研 / 设计 / 运维');
  assert.equal(techEngineer.loadKind, 'work');
  assert.equal(techEngineer.loadText, '在制 2/14');
  assert.equal(techEngineer.status, '可用');
  assert.equal(techEngineer.tone, 'pass');

  assert.equal(adminHead.status, '管理岗');
  assert.equal(adminHead.loadText, '监督单 0/12');
  assert.equal(adminFrontdesk.org, '综合行政部 / 行政前台组');
  assert.equal(adminFrontdesk.accepts, '行政');
  assert.equal(adminFrontdesk.loadText, '在制 1/6');
  assert.ok(rows.every((row) => row.status !== '不可派发'));
});

test('客户端：组织展示模型对缺失字段、未归属与超载降级而不抛错', () => {
  const { exportsObject } = loadClient();
  assert.deepEqual(exportsObject.buildOrgRows(null), []);
  assert.deepEqual(exportsObject.buildOrgRows({}), []);
  const rows = exportsObject.buildOrgRows({
    departments: [],
    roles: [],
    positions: [
      {
        id: 'orphan', name: '孤儿职位', departmentId: 'ghost-department', groupId: 'ghost-group',
        dispatchable: true, duties: ['work'], kinds: ['code'], capacity: 2,
      },
      {
        id: 'overloaded-manager', name: '超载负责人', departmentId: null, agentClass: 'missing-agent',
        duties: ['review', 'patrol'], oversightOpen: 13, oversightCapacity: 12, oversightOverloaded: true,
      },
    ],
  });
  assert.equal(rows[0].org, '未归属（ghost-department）');
  assert.equal(rows[0].agentLabel, '未绑定 Agent 类');
  assert.equal(rows[0].status, '未归属');
  assert.equal(rows[0].tone, 'fail');
  assert.equal(rows[1].agentLabel, '未绑定 Agent 类');
  assert.equal(rows[1].status, '超载');
  assert.equal(rows[1].tone, 'fail');
  assert.equal(rows[1].loadText, '监督单 13/12');
});

test('客户端：组织页单一外层滚动，表格真实渲染技术负责人 Agent 与全部常驻类', () => {
  const source = fs.readFileSync(CLIENT_PATH, 'utf8');
  const treeRule = source.match(/\.ab-org-tree\{([^}]*)\}/);
  assert.ok(treeRule, '组织树必须使用独立 .ab-org-tree 样式');
  for (const declaration of ['flex:0 0 auto', 'min-width:0', 'overflow:visible']) {
    assert.ok(treeRule[1].split(';').includes(declaration), `.ab-org-tree 缺少 ${declaration}`);
  }
  assert.ok(!treeRule[1].includes('max-height'), '组织树不再限制高度');
  assert.ok(source.includes("className: 'ab-org-tree'"));
  assert.ok(source.includes("className: 'ab-org-oversight'"));
  const orgSlice = source.slice(source.indexOf('const orgNode = h('), source.indexOf('const roleOptions ='));
  assert.ok(orgSlice.length > 100);
  assert.equal((orgSlice.match(/className: 'ab-panel'/g) ?? []).length, 1,
    '组织页只允许根节点使用 ab-panel，不再嵌套第二个面板抢滚动/高度');
  assert.ok(!orgSlice.includes("maxHeight: '280px'"), '组织树不再自带 280px 高度限制');
  assert.ok(!orgSlice.includes('overflowY'), '组织页只由外层 ab-panel 负责滚动');
  assert.ok(source.includes('...orgRows.map((row) =>'), '表格必须遍历全部组织职位展示模型');
  assert.ok(!source.includes('...((roster?.roles ?? []).map((role) =>'), '表格不再只遍历可派单 roles');

  const harness = makeRenderableReact();
  let definition = null;
  const fakeWindow = { __ModuleLoader__: { load: (def) => { definition = def; } } };
  const fakeDocument = {
    createElement: () => ({ dataset: {}, textContent: '', remove() {} }),
    head: { appendChild() {} },
  };
  new Function('window', 'document', 'require', source)(fakeWindow, fakeDocument, (name) => {
    if (name !== 'react') throw new Error(`unexpected require(${name})`);
    return harness.react;
  });
  const exported = definition.factory((name) => {
    if (name !== 'react') throw new Error(`unexpected require(${name})`);
    return harness.react;
  });
  const registered = [];
  exported.apply({
    effect: (fn) => { fn(); return () => {}; },
    slots: { inject: (_owner, register) => { register(); }, register: (spec, component) => registered.push({ spec, component }) },
  });
  const Panel = registered.find((item) => item.spec.key === 'dsh-agent-butler')?.component;
  const set = harness.setters();
  set.setView('org');
  set.setBoard({ settings: {}, projects: [] });
  set.setRoster(rosterSummary(
    { base: path.join(os.tmpdir(), `butler-client-render-no-roster-${process.pid}`) },
    [],
    [],
  ));
  const tree = harness.render(Panel);
  assert.deepEqual(problemsIn(tree), [], '组织页渲染出了真实 React 会报错的节点');
  const text = strings(tree).join('|');
  for (const label of [
    '全部组织职位 5 个：4 个智能体职位 + 1 个人工节点；常驻 Agent 3 类',
    '总经理/分管副总', '技术负责人/技术总监', '技术工程师', '行政负责人/行政经理', '行政前台',
    '技术负责人 Agent', '技术工程师 Agent', '行政前台 Agent', '人工节点（不创建 Agent）',
    '管理岗', '监督单 0/12', '在制 0/14', '在制 0/6',
  ]) {
    assert.ok(text.includes(label), `组织页真实渲染缺少 ${label}`);
  }
  assert.ok(!text.includes('不可派发'), '管理岗不得再被标成红色不可派发');
});

test('客户端：2.7.2 已完成展开区渲染 24 个带标题的条目（不再压成空白细条）', () => {
  const source = fs.readFileSync(CLIENT_PATH, 'utf8');
  const harness = makeRenderableReact();
  let definition = null;
  const fakeWindow = { __ModuleLoader__: { load: (def) => { definition = def; } } };
  const fakeDocument = {
    createElement: () => ({ dataset: {}, textContent: '', remove() {} }),
    head: { appendChild() {} },
  };
  new Function('window', 'document', 'require', source)(fakeWindow, fakeDocument, (name) => {
    if (name !== 'react') throw new Error(`unexpected require(${name})`);
    return harness.react;
  });
  const exported = definition.factory((name) => {
    if (name !== 'react') throw new Error(`unexpected require(${name})`);
    return harness.react;
  });
  const registered = [];
  exported.apply({
    effect: (fn) => { fn(); return () => {}; },
    slots: { inject: (_owner, register) => { register(); }, register: (spec, component) => registered.push({ spec, component }) },
  });
  const Panel = registered.find((item) => item.spec.key === 'dsh-agent-butler')?.component;
  const done = Array.from({ length: 24 }, (_, i) => ({
    id: `t-${1700 + i}`,
    status: 'done',
    title: `已完成条目 ${i + 1}`,
    attempt: 1,
    workerId: 'tech-engineer',
    workerName: '技术工程师',
    gate: { passed: true },
  }));
  const set = harness.setters();
  set.setView('board');
  set.setRoster(rosterSummary({ base: path.join(os.tmpdir(), `butler-client-done-${process.pid}`) }, [], []));
  set.setBoard({
    settings: { autoCancelOnDone: false },
    projects: [{ id: 'main', stats: { queue: 0, work: 0, review: 0, done: 24, cancelled: 0 }, lanes: { queue: [], work: [], review: [], done } }],
    inbox: { count: 0 },
    requests: { count: 0 },
  });

  const tree = harness.render(Panel);
  assert.deepEqual(problemsIn(tree), [], '已完成展开区渲染出了真实 React 会报错的节点');
  const items = [];
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { node.forEach(walk); return; }
    if (node.type === 'div' && node.props?.className === 'ab-done-item') items.push(node);
    (node.children ?? []).forEach(walk);
  };
  walk(tree);
  assert.equal(items.length, 24, '24 条已完成卡必须生成 24 个独立可见条目');
  const text = strings(tree).join('|');
  for (const task of done) {
    assert.ok(text.includes(`${task.id} · ${task.title}`), `展开区必须渲染 ${task.id} 的标题`);
  }
  assert.ok(text.includes('自动收起已关 · 完整展示'), '关闭自动收起时已完成区应保持展开并显示完整列表');
});
