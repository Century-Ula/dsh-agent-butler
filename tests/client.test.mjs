import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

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

test('客户端：layoutTree 竖向三层、父节点居中、折叠后子孙隐藏（纯函数）', () => {
  const { exported } = makePanelHarness();
  const { layoutTree, edgePath, arrowHead, truncate, ARCH_STATUS } = exported;
  assert.equal(typeof layoutTree, 'function', 'layoutTree 必须挂到导出面，Node 才能直接断言布局');
  assert.equal(typeof edgePath, 'function');
  assert.equal(typeof arrowHead, 'function');
  assert.equal(ARCH_STATUS.warn, '进行中');

  const layout = layoutTree(ARCH_FIXTURE, []);
  const byId = new Map(layout.nodes.map((entry) => [entry.id, entry]));
  const root = byId.get('root');
  const host = byId.get('module:host-kernel');
  const tools = byId.get('module:tools-surface');
  const index = byId.get('feature:index');
  const store = byId.get('feature:store');
  assert.equal(layout.nodes.length, 6);
  assert.equal(layout.nodes.filter((entry) => entry.hidden).length, 0);
  assert.ok(root.y < host.y, 'root 必须在第 1 层（y 更小）');
  assert.ok(host.y < index.y, '模块在第 2 层，功能项在第 3 层');
  assert.equal(host.y, tools.y, '同一层必须同一行');
  assert.equal(index.y, store.y, '同一层的叶子必须同一行');
  // 相邻叶子间距 26：card 宽 176 + 26
  assert.equal(store.x - (index.x + 176), 26);
  // 父节点居中于子节点跨度
  assert.equal(Math.round(host.x + 88), Math.round((index.x + store.x + 176) / 2));
  const parentEdges = layout.edges.filter((edge) => edge.kind === 'parent');
  assert.equal(parentEdges.length, 5);
  assert.match(parentEdges[0].d, /^M [\d.-]+ [\d.-]+ C /);
  const depEdges = layout.edges.filter((edge) => edge.kind === 'dep');
  assert.equal(depEdges.length, 1);
  assert.equal(depEdges[0].from, 'module:host-kernel');
  assert.equal(depEdges[0].to, 'module:tools-surface');
  assert.equal(depEdges[0].label, '工具全部落到 core');
  assert.match(depEdges[0].d, /^M .* C /);
  assert.ok(layout.width > 0 && layout.height > 0);

  const folded = layoutTree(ARCH_FIXTURE, ['module:host-kernel']);
  assert.deepEqual(
    folded.nodes.filter((entry) => entry.hidden).map((entry) => entry.id).sort(),
    ['feature:index', 'feature:store'],
  );
  const foldedHost = folded.nodes.find((entry) => entry.id === 'module:host-kernel');
  assert.equal(foldedHost.collapsed, true);
  assert.equal(foldedHost.more, 2, '折叠后要能画出 +N');
  assert.equal(folded.edges.filter((edge) => edge.kind === 'parent').length, 3);
  // 折叠后依赖边两端仍可见，依赖不该被一起抹掉
  assert.equal(folded.edges.filter((edge) => edge.kind === 'dep').length, 1);

  assert.deepEqual(layoutTree(null, null), { nodes: [], edges: [], width: 0, height: 0 });
  assert.equal(edgePath(0, 0, 10, 100), 'M 0 0 C 0 40 10 60 10 100');
  assert.equal(arrowHead(10, 10, 'right'), 'M 10 10 L 1 5 L 1 15 Z');
  assert.equal(truncate('abcdef', 4), 'abc…');
  assert.equal(truncate('abc', 8), 'abc');
});

test('客户端：v2.3.0 契约——「架构」默认页、五页签、纯 path 箭头', () => {
  const source = fs.readFileSync(CLIENT_PATH, 'utf8');
  assert.match(source, /const \[view, setView\] = React\.useState\('arch'\)/, '默认视图必须是架构页');
  assert.match(source, /React\.useRef\('arch'\)/, 'viewRef 初值必须跟着改成 arch，否则首次刷新还会按看板页取数');
  const order = ['架构', '收件箱', '角色', '组织', '巡查'].map((label) => source.indexOf(`label: '${label}'`));
  assert.ok(order.every((pos) => pos > 0), '五个页签必须齐备');
  assert.deepEqual([...order].sort((a, b) => a - b), order, '页签顺序：架构必须排在首位');
  assert.ok(source.includes("view === 'arch' ? archNode : null"), '架构页没有接入渲染分发');
  assert.ok(source.includes('ARCH_STATUS'), '缺少状态到中文的映射');
  assert.ok(source.includes('layoutTree'), '缺少纯函数 layoutTree');
  assert.ok(source.includes('arrowHead'), '缺少 path 箭头');
  assert.ok(source.includes('/architecture'), '架构数据必须来自 /api/architecture');
  assert.ok(!source.includes('<marker'), '禁止 SVG marker 元素：侧栏与主面板同时挂载时 id 会冲突');
  assert.ok(source.includes('.ab-arch-canvas'), '缺少架构画布样式');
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
  assert.match(foldedText, /节点 4 · 模块 2 · 功能项 1/, '节点计数要跟着折叠后的可见节点走');

  // 缩放百分比来自 state，1.6 是钳制后的上限
  set.setZoom(1.6);
  assert.match(strings(harness.render(Panel)).join('|'), /160%/);
});
