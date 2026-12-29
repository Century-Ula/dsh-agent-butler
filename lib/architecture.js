/**
 * 树状架构契约（`dsh.plugin-tree/1`）。
 *
 * 这里只放「真源」：Web 面板与独立看板都从 `/dsh-agent-butler/api/architecture`
 * 取同一棵树，而不是各自在渲染侧硬编码一遍层级关系。改结构只改这个文件。
 *
 * 设计约束：
 * - 纯函数、零第三方依赖、不读磁盘（文件是否存在由 tests/architecture.test.mjs 断言）；
 * - `normalizeTree` 永不抛异常：坏输入返回 problems，调用方自己决定怎么报；
 * - 每个节点的 `file` 都是仓库里真实存在的相对路径，树就是一张可点进去的地图。
 */

export const TREE_SCHEMA = 'dsh.plugin-tree/1';

/** root 记为第 1 层，因此 7 个模块是第 2 层、细节是第 3 层。 */
export const MAX_DEPTH = 3;
export const TITLE_MAX = 40;
export const NODE_KINDS = ['plugin', 'module', 'feature'];
export const NODE_STATUSES = ['ok', 'warn', 'idle'];

const KIND_SET = new Set(NODE_KINDS);
const STATUS_SET = new Set(NODE_STATUSES);

const node = ({ id, title, kind, status = 'ok', note, file, items = [], children = [], deps = [] }) => ({
  id,
  title,
  kind,
  status,
  note,
  file,
  items,
  children,
  deps,
});

// ---------------------------------------------------------------- ① 宿主内核

const hostKernel = node({
  id: 'module:host-kernel',
  title: '宿主内核',
  kind: 'module',
  note: '装配、板子事务、落盘、状态机、规则引擎都在这一层；巡查与组织表也住在内核里。',
  file: 'lib/core.js',
  items: [
    'lib/index.js 插件装配',
    'lib/core.js 板子核心',
    'lib/store.js 原子写',
    'lib/watchdog.js 巡查',
    'lib/roster.js 组织表',
    'lib/settings.js 板级开关',
    'lib/wake.js 唤醒路由',
    'lib/sidechannel.js 旁路日志',
  ],
  children: [
    node({
      id: 'feature:index',
      title: '插件装配',
      kind: 'feature',
      note: 'apply(ctx) 把工具、路由、执行层、面板资源挂上宿主；版本号只从 package.json 取。',
      file: 'lib/index.js',
      items: ['apply(ctx) 挂载四件套', 'inject tools+agents', 'VERSION = package.json'],
      deps: [
        { to: 'module:tools-surface', label: '注册 26 个工具' },
        { to: 'module:http-kanban', label: '注册 26 条路由' },
        { to: 'module:execution', label: '接管 spawn 执行体' },
        { to: 'module:web-panel', label: '注入 Web 面板资源' },
      ],
    }),
    node({
      id: 'feature:core',
      title: '板子核心',
      kind: 'feature',
      note: 'board.json 的唯一写入口：建卡、派发、审查、归档都从这里过一遍状态机与机判。',
      file: 'lib/core.js',
      items: ['board.json 事务', '卡片生命周期', 'collectResults 汇总'],
      deps: [
        { to: 'feature:store', label: '改动即时落盘' },
        { to: 'feature:state-machine', label: '状态迁移走状态机' },
        { to: 'feature:gates', label: '提交即跑机判' },
      ],
    }),
    node({
      id: 'feature:store',
      title: '落盘与原子写',
      kind: 'feature',
      note: 'projects/<id>/tasks 结构 + 原子写；并发写由文件锁串行化。',
      file: 'lib/store.js',
      items: ['原子写（临时文件 + rename）', 'projects/main/tasks 结构'],
      deps: [{ to: 'feature:watchdog', label: '并发写靠文件锁串行' }],
    }),
    node({
      id: 'feature:state-machine',
      title: '卡片状态机',
      kind: 'feature',
      note: 'queue → work → review → done，非法迁移直接拒，不做「尽力而为」。',
      file: 'lib/state-machine.js',
      items: ['合法迁移表', '非法迁移抛 BUTLER 错误'],
      deps: [],
    }),
    node({
      id: 'feature:gates',
      title: '规则引擎机判',
      kind: 'feature',
      note: '验收标准不是给人看的散文：每条规则都由这里机判，出 gateReport。',
      file: 'lib/gates.js',
      items: ['require/forbid/regex/json', 'min_bytes/file', 'gateReport 逐条判定'],
      deps: [],
    }),
    node({
      id: 'feature:watchdog',
      title: '巡查与组织',
      kind: 'feature',
      note: '巡查不自己造标准：读组织表的容量与板级开关，再判断哪条泳道卡住了。',
      file: 'lib/watchdog.js',
      items: [
        'lib/roster.js 五角色组织表',
        'lib/settings.js 板级开关',
        'lib/wake.js 唤醒路由',
        'lib/sidechannel.js 旁路日志',
        'lib/log-labels.js 日志中文标签',
        'lib/locks.js 文件锁',
      ],
      deps: [
        { to: 'feature:tool-org', label: '巡查读组织表与板级开关' },
        { to: 'feature:core', label: '读卡片找卡住的活' },
      ],
    }),
  ],
});

// ---------------------------------------------------------------- ② 工具面

const toolsSurface = node({
  id: 'module:tools-surface',
  title: '工具面',
  kind: 'module',
  note: '26 个 butler_* 工具按「建卡→派活→收尾→组织→巡查」五组排布；单个工具读起来像一句人话。',
  file: 'lib/tools.js',
  items: ['26 个 butler_* 工具', 'toCoreArgs 归一化 snake_case'],
  deps: [{ to: 'module:host-kernel', label: '工具全部落到 core' }],
  children: [
    node({
      id: 'feature:tool-build',
      title: '建卡拆解',
      kind: 'feature',
      note: '需求进箱到卡片成型：拆卡、采集、忽略，一条链上的五个工具。',
      file: 'lib/tools.js',
      items: [
        'butler_add_task',
        'butler_ingest_request',
        'butler_capture_request',
        'butler_open_requests',
        'butler_ignore_request',
      ],
      deps: [],
    }),
    node({
      id: 'feature:tool-dispatch',
      title: '派发与执行',
      kind: 'feature',
      note: '派活即申请隔离执行体，并顺手把目标文件锁住。',
      file: 'lib/tools.js',
      items: [
        'butler_dispatch_task',
        'butler_heartbeat',
        'butler_lock_resource',
        'butler_unlock_resource',
        'butler_reclaim_stale',
      ],
      deps: [
        { to: 'feature:executor', label: '派发即申请执行体' },
        { to: 'feature:mandate', label: '按授权范围加锁' },
      ],
    }),
    node({
      id: 'feature:tool-review',
      title: '审查收尾',
      kind: 'feature',
      note: '提交工件自动跑闸门；approve 前先 self_check，不靠感觉放行。',
      file: 'lib/tools.js',
      items: [
        'butler_review_task',
        'butler_submit_artifact',
        'butler_self_check',
        'butler_cancel_task',
        'butler_ack_feedback',
      ],
      deps: [{ to: 'feature:gates', label: 'approve 前跑机判' }],
    }),
    node({
      id: 'feature:tool-org',
      title: '组织与规则',
      kind: 'feature',
      note: '五角色、板级开关、临时流程规则：改组织不改代码。',
      file: 'lib/tools.js',
      items: ['butler_roster', 'butler_rules', 'butler_settings', 'butler_role_panel'],
      deps: [{ to: 'feature:watchdog', label: '规则由巡查读取' }],
    }),
    node({
      id: 'feature:tool-oversight',
      title: '上游管理者权限',
      kind: 'feature',
      note: '待自查终审、巡查处置与升级由绑定监督单的上游管理者会话执行；Router 只读。v2.9.4：宿主工位满记 CAPACITY_WAIT（等空位自动重试），交人工单可一键拉回派发队列。',
      file: 'lib/tools.js',
      items: [
        'butler_manager_review',
        'butler_manager_escalate',
        'butler_manager_patrol',
        'butler_patrol',
        '重试指派（含复活交人工）',
      ],
      deps: [{ to: 'feature:route-org', label: '监督单由服务与面板展示' }],
    }),
    node({
      id: 'feature:tool-patrol',
      title: '巡查与采集',
      kind: 'feature',
      note: '看板自查、历史会话挖掘、结果汇总——都是只读侦察。',
      file: 'lib/tools.js',
      items: [
        'butler_watchdog',
        'butler_scan_sessions',
        'butler_collect_results',
        'butler_list_tasks',
        'butler_log_event',
        'butler_worker_logs',
        'butler_read_artifact',
      ],
      deps: [{ to: 'feature:watchdog', label: '透传巡查结果' }],
    }),
  ],
});

// ---------------------------------------------------------------- ③ HTTP 与看板

const httpKanban = node({
  id: 'module:http-kanban',
  title: 'HTTP 与看板',
  kind: 'module',
  note: '28 条端点：27 条 JSON + 1 条 HTML；路由只做转调，业务全在 core。',
  file: 'lib/routes.js',
  items: ['28 条端点：27 条 JSON + 1 条 HTML', 'server/kanban-standalone.html 独立看板', '轻量指纹 ETag：/api/board 与 /api/poll 命中 304 不再序列化'],
  deps: [{ to: 'module:host-kernel', label: '路由只做转调' }],
  children: [
    node({
      id: 'feature:route-read',
      title: '只读板面',
      kind: 'feature',
      note: '看板轮询的那批接口，全部只读；/api/poll 把 5 个接口合成 1 个。',
      file: 'lib/routes.js',
      items: [
        '/dsh-agent-butler/api/health',
        '/dsh-agent-butler/api/board',
        '/dsh-agent-butler/api/poll',
        '/dsh-agent-butler/api/executor',
        '/dsh-agent-butler/api/tasks',
        '/dsh-agent-butler/api/task',
        '/dsh-agent-butler/api/task-text',
        '/dsh-agent-butler/api/logs',
      ],
      deps: [],
    }),
    node({
      id: 'feature:route-task',
      title: '建卡与派发',
      kind: 'feature',
      note: '和工具面共用同一个 core 动作，只是入参从 camelCase 换成 snake_case。',
      file: 'lib/routes.js',
      items: [
        '/dsh-agent-butler/api/add_task',
        '/dsh-agent-butler/api/dispatch',
        '/dsh-agent-butler/api/capture',
        '/dsh-agent-butler/api/ingest',
        '/dsh-agent-butler/api/ignore',
      ],
      deps: [{ to: 'feature:tool-dispatch', label: '同一个 core 动作' }],
    }),
    node({
      id: 'feature:route-review',
      title: '审查与收件箱',
      kind: 'feature',
      note: '审查、自检、确认返工、作废、收件箱读取。',
      file: 'lib/routes.js',
      items: [
        '/dsh-agent-butler/api/review',
        '/dsh-agent-butler/api/selfcheck',
        '/dsh-agent-butler/api/ack',
        '/dsh-agent-butler/api/cancel',
        '/dsh-agent-butler/api/inbox',
      ],
      deps: [{ to: 'feature:tool-review', label: '同一套审查语义' }],
    }),
    node({
      id: 'feature:route-org',
      title: '组织与巡查',
      kind: 'feature',
      note: '角色面板、组织表、板级开关、巡查报告、租约续期与回收。',
      file: 'lib/routes.js',
      items: [
        '/dsh-agent-butler/api/requests',
        '/dsh-agent-butler/api/roster',
        '/dsh-agent-butler/api/role',
        '/dsh-agent-butler/api/settings',
        '/dsh-agent-butler/api/watchdog',
        '/dsh-agent-butler/api/heartbeat',
        '/dsh-agent-butler/api/reclaim',
        '/dsh-agent-butler/api/oversight',
      ],
      deps: [{ to: 'feature:watchdog', label: '透传巡查报告' }],
    }),
    node({
      id: 'feature:route-static',
      title: '采集与静态看板',
      kind: 'feature',
      note: '历史会话挖掘、旧卡归档、独立看板 HTML，以及本张卡新增的架构契约。',
      file: 'lib/routes.js',
      items: [
        '/dsh-agent-butler/api/scan',
        '/dsh-agent-butler/api/archive',
        '/dsh-agent-butler/api/architecture',
        '/dsh-agent-butler/kanban',
      ],
      deps: [{ to: 'feature:route-read', label: '架构树供只读渲染' }],
    }),
  ],
});

// ---------------------------------------------------------------- ④ Web 面板

const webPanel = node({
  id: 'module:web-panel',
  title: 'Web 面板',
  kind: 'module',
  note: '面板只读 HTTP 层，不自己算状态；架构树状图的数据来自 /api/architecture。',
  file: 'lib/client.js',
  items: ['lib/client.js 面板脚本', '轮询 /api/board（弱 ETag）'],
  deps: [{ to: 'module:http-kanban', label: '面板只读 HTTP 层' }],
  children: [
    node({
      id: 'feature:panel-tree',
      title: '架构树状图',
      kind: 'feature',
      note: 'v2.9.3 接完：面板消费 /api/architecture，画双侧脑图 + 服务端 stats + 节点详情（单击选中、双击折叠、缩放），并可手动刷新。',
      file: 'lib/client.js',
      items: ['消费 /api/architecture', 'tree + stats 渲染', 'note / items / deps 详情卡'],
      deps: [{ to: 'feature:route-static', label: '数据来自 /api/architecture' }],
    }),
    node({
      id: 'feature:panel-inbox',
      title: '收件箱泳道',
      kind: 'feature',
      note: '待拆解需求按来源分堆，点一下就能拆成卡。',
      file: 'lib/client.js',
      items: ['/api/inbox 轮询', '一键拆卡'],
      deps: [],
    }),
    node({
      id: 'feature:panel-role',
      title: '角色面板',
      kind: 'feature',
      note: '一个部门在干什么：在飞的卡 + 闸门记录 + 旁路推理时间线。',
      file: 'lib/client.js',
      items: ['/api/role 面板', '时间线合并'],
      deps: [{ to: 'feature:route-org', label: '读角色视图' }],
    }),
    node({
      id: 'feature:panel-org',
      title: '组织视图',
      kind: 'feature',
      note: '五角色 20 席，容量与负载直接可调。',
      file: 'lib/client.js',
      items: ['/api/roster 读写', '容量/负载条'],
      deps: [{ to: 'feature:route-org', label: '读组织表' }],
    }),
    node({
      id: 'feature:panel-patrol',
      title: '巡查页',
      kind: 'feature',
      note: '巡查发现按严重度分组，每条带 hint。',
      file: 'lib/client.js',
      items: ['/api/watchdog 报告', 'hint 直达操作'],
      deps: [{ to: 'feature:watchdog', label: '消费巡查结果' }],
    }),
  ],
});

// ---------------------------------------------------------------- ⑤ 执行层

const execution = node({
  id: 'module:execution',
  title: '执行层',
  kind: 'module',
  note: '每个 worker-<taskId> 都是真实隔离会话；租约到期就回收，不养孤儿。',
  file: 'lib/executor.js',
  items: ['worker-<taskId> 隔离会话', '租约续期与回收'],
  deps: [{ to: 'module:host-kernel', label: '执行结果写回卡片' }],
  children: [
    node({
      id: 'feature:executor',
      title: '执行体申请',
      kind: 'feature',
      note: '只把目标 + 验收 + 文件清单交给执行体，绝不转发聊天历史。',
      file: 'lib/executor.js',
      items: ['subagents.startActivation', 'NO_AGENTS_SERVICE / SPAWN_FAILED 分类'],
      deps: [{ to: 'feature:sessions', label: '执行体跑在宿主会话上' }],
    }),
    node({
      id: 'feature:lease',
      title: '租约与回收',
      kind: 'feature',
      note: '租约是「有人在干」的凭证；过期不是「可能在思考」，是违约。',
      file: 'lib/lease.js',
      items: ['heartbeat 续租', '过期即回收'],
      deps: [{ to: 'feature:executor', label: '回收即释放执行体' }],
    }),
    node({
      id: 'feature:mandate',
      title: '授权范围',
      kind: 'feature',
      note: 'scope 之外的改动在派发时就被拒，而不是提交时才吵。',
      file: 'lib/mandate.js',
      items: ['scope 目录前缀', 'OUTSIDE_MANDATE 拒绝'],
      deps: [{ to: 'feature:lease', label: '授权随卡走' }],
    }),
    node({
      id: 'feature:sessions',
      title: '执行体会话',
      kind: 'feature',
      note: '会话命名与卡绑定，回收时能点名关掉。',
      file: 'lib/sessions.js',
      items: ['worker-<taskId> 命名', '会话 cwd 跟随卡'],
      deps: [],
    }),
  ],
});

// ---------------------------------------------------------------- ⑥ 需求管道

const intake = node({
  id: 'module:intake',
  title: '需求管道',
  kind: 'module',
  note: '从「用户说了一句话」到「板上多了一张卡」：采集、判定、拆解。',
  file: 'lib/ingest.js',
  items: ['收件箱 → 卡片', '需求判定与去重'],
  deps: [{ to: 'module:host-kernel', label: '需求落成卡片' }],
  children: [
    node({
      id: 'feature:inbox',
      title: '收件箱',
      kind: 'feature',
      note: '会话里抓到的需求先落这里；IM 群里的话默认不收，由那个会话自己回答。',
      file: 'lib/inbox.js',
      items: ['agent/inbox/inserted', 'capture_im 默认 false'],
      deps: [],
    }),
    node({
      id: 'feature:requests',
      title: '需求判定',
      kind: 'feature',
      note: '重复、超范围、纯闲聊都在这一步被拦下，不让脏需求变成脏卡。',
      file: 'lib/requests.js',
      items: ['kind 分类', '重复/超范围 → ignore'],
      deps: [{ to: 'feature:inbox', label: '读收件箱条目' }],
    }),
    node({
      id: 'feature:ingest',
      title: '拆卡派发',
      kind: 'feature',
      note: '一条需求可以拆成多张卡，按 kind 选角色；验收标准由这里预生成。',
      file: 'lib/ingest.js',
      items: ['一需求多卡', '按 kind 选角色'],
      deps: [{ to: 'feature:requests', label: '拆卡前先判定需求' }],
    }),
  ],
});

// ---------------------------------------------------------------- ⑦ 文档与测试

const docsTests = node({
  id: 'module:docs-tests',
  title: '文档与测试',
  kind: 'module',
  note: '文档说清分层，测试守住分层；本张卡的契约报告也归档在这里。',
  file: 'docs/ARCHITECTURE.md',
  items: ['docs/ 三份文档', 'node --test tests/*.test.mjs', 'tools/smoke.mjs 四段'],
  deps: [{ to: 'module:host-kernel', label: '文档描述内核分层' }],
  children: [
    node({
      id: 'feature:docs',
      title: '分层文档',
      kind: 'feature',
      note: '给接手的人看的三份：分层、细节、路由提示词。',
      file: 'docs/ARCHITECTURE.md',
      items: ['docs/ARCHITECTURE.md', 'docs/DETAIL.md', 'docs/ROUTER_SYSTEM_PROMPT.md'],
      deps: [],
    }),
    node({
      id: 'feature:test-suite',
      title: '测试套件',
      kind: 'feature',
      note: '一条命令跑完全量，不依赖网络与外部服务。',
      file: 'tests/routes.test.mjs',
      items: ['node:test + node:assert', 'node --test tests/*.test.mjs'],
      deps: [],
    }),
    node({
      id: 'feature:arch-test',
      title: '架构契约测试',
      kind: 'feature',
      note: 'id 唯一、深度 ≤3、deps 命中、file 真实存在、26 个工具名齐全，外加三种坏 spec。',
      file: 'tests/architecture.test.mjs',
      items: ['唯一 id / 深度 ≤3 / deps 命中', 'file 必须真实存在', '26 个 butler_* 齐全'],
      deps: [{ to: 'module:tools-surface', label: '校验 26 个工具名' }],
    }),
    node({
      id: 'feature:smoke',
      title: 'smoke 四段',
      kind: 'feature',
      note: '存储 → 路由 → MCP → 产物一致性，发版前跑一遍。',
      file: 'tools/smoke.mjs',
      items: ['stage 1/4 存储', 'stage 2/4 路由', 'stage 3/4 MCP', 'stage 4/4 产物一致性'],
      deps: [{ to: 'feature:test-suite', label: '与单测互补' }],
    }),
  ],
});

export const ARCHITECTURE = {
  schema: TREE_SCHEMA,
  plugin: {
    id: 'dsh-agent-butler',
    name: 'dsh-Agent-Butler',
    version: '2.9.4',
    summary: 'Router/Worker 两层协作 · 30 工具',
    file: 'lib/index.js',
  },
  root: node({
    id: 'root',
    title: 'dsh-Agent-Butler',
    kind: 'plugin',
    note: 'Router 拆卡派活、Worker 隔离执行：30 个工具与 27 条 HTTP 端点共用这一棵树。',
    file: 'lib/index.js',
    items: ['Router/Worker 两层协作', '30 个 butler_* 工具', '27 条 /dsh-agent-butler 端点'],
    children: [hostKernel, toolsSurface, httpKanban, webPanel, execution, intake, docsTests],
    deps: [],
  }),
};

const isText = (value) => typeof value === 'string' && value.trim() !== '';

/**
 * 校验并规范化一棵架构树。
 *
 * @param {unknown} spec
 * @returns {{ ok: boolean, tree: object|null, problems: Array<{code: string, path: string, message: string}> }}
 */
export function normalizeTree(spec) {
  const problems = [];
  const bad = (code, path, message) => problems.push({ code, path, message });

  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
    bad('SPEC_NOT_OBJECT', '$', '架构契约必须是一个对象');
    return { ok: false, tree: null, problems };
  }
  if (spec.schema !== TREE_SCHEMA) {
    bad('SCHEMA_MISMATCH', '$.schema', `schema 必须是 ${TREE_SCHEMA}，实际是 ${String(spec.schema)}`);
  }
  const plugin = spec.plugin;
  if (!plugin || typeof plugin !== 'object' || Array.isArray(plugin)) {
    bad('PLUGIN_MISSING', '$.plugin', '缺少 plugin 元信息');
  } else {
    for (const key of ['id', 'name', 'version']) {
      if (!isText(plugin[key])) bad('PLUGIN_FIELD', `$.plugin.${key}`, `plugin.${key} 不能为空`);
    }
  }
  if (!spec.root || typeof spec.root !== 'object' || Array.isArray(spec.root)) {
    bad('ROOT_MISSING', '$.root', '缺少 root 节点');
    return { ok: false, tree: null, problems };
  }

  const nodes = [];
  const ids = new Map();
  const seen = new Set();

  const visit = (current, depth, at) => {
    if (!current || typeof current !== 'object' || Array.isArray(current)) {
      bad('NODE_NOT_OBJECT', at, '节点必须是对象');
      return;
    }
    if (seen.has(current)) {
      bad('NODE_CYCLE', at, '节点被复用/成环，树必须是严格树');
      return;
    }
    seen.add(current);

    const id = isText(current.id) ? current.id.trim() : '';
    if (!id) bad('NODE_ID_EMPTY', at, '节点缺少 id');
    else if (ids.has(id)) bad('NODE_ID_DUPLICATE', at, `id 重复：${id}（首次出现于 ${ids.get(id)}）`);
    else ids.set(id, at);

    if (depth > MAX_DEPTH) bad('DEPTH_EXCEEDED', at, `层级 ${depth} 超过上限 ${MAX_DEPTH}（root 记为第 1 层）`);

    if (!isText(current.title)) bad('TITLE_EMPTY', at, '节点缺少 title');
    else if (current.title.length > TITLE_MAX) bad('TITLE_TOO_LONG', at, `title 超过 ${TITLE_MAX} 字：${current.title}`);

    if (!KIND_SET.has(current.kind)) bad('KIND_INVALID', at, `kind 必须是 ${NODE_KINDS.join('/')}，实际是 ${String(current.kind)}`);
    if (!STATUS_SET.has(current.status)) bad('STATUS_INVALID', at, `status 必须是 ${NODE_STATUSES.join('/')}，实际是 ${String(current.status)}`);
    if (current.items !== undefined && (!Array.isArray(current.items) || current.items.some((item) => typeof item !== 'string'))) {
      bad('ITEMS_INVALID', at, 'items 必须是字符串数组');
    }
    if (current.children !== undefined && !Array.isArray(current.children)) {
      bad('CHILDREN_INVALID', at, 'children 必须是数组');
    }
    if (current.deps !== undefined) {
      if (!Array.isArray(current.deps)) bad('DEPS_INVALID', at, 'deps 必须是数组');
      else {
        current.deps.forEach((dep, index) => {
          if (!dep || typeof dep !== 'object' || !isText(dep.to)) {
            bad('DEP_INVALID', `${at}.deps[${index}]`, 'dep 必须形如 { to, label }');
          }
        });
      }
    }

    nodes.push({ node: current, depth, at, id });
    const children = Array.isArray(current.children) ? current.children : [];
    children.forEach((child, index) => visit(child, depth + 1, `${at}.children[${index}]`));
  };

  visit(spec.root, 1, '$.root');

  // 第二遍：所有 id 收集完后，deps 才能判断「指向的节点是否存在」。
  for (const entry of nodes) {
    const deps = Array.isArray(entry.node.deps) ? entry.node.deps : [];
    deps.forEach((dep, index) => {
      if (!dep || typeof dep !== 'object' || !isText(dep.to)) return;
      if (!ids.has(dep.to)) {
        bad('DEP_UNKNOWN', `${entry.at}.deps[${index}]`, `deps 指向不存在的节点：${dep.to}`);
      }
    });
  }

  const ok = problems.length === 0;
  return { ok, tree: ok ? JSON.parse(JSON.stringify(spec.root)) : null, problems };
}

/**
 * 先序遍历整棵树（root 优先）。
 * @returns {number} 访问到的节点数
 */
export function walkTree(tree, fn) {
  if (!tree || typeof tree !== 'object' || typeof fn !== 'function') return 0;
  let visited = 0;
  const seen = new Set();
  const step = (current, depth, parent) => {
    if (!current || typeof current !== 'object' || seen.has(current)) return;
    seen.add(current);
    fn(current, depth, parent);
    visited += 1;
    const children = Array.isArray(current.children) ? current.children : [];
    for (const child of children) step(child, depth + 1, current);
  };
  step(tree, 1, null);
  return visited;
}

/**
 * 树的规模统计。tools/routes 按 `items` 里的字面量去重计数：
 * 工具项必须是裸的 `butler_*` 名，路由项必须是裸的 `/dsh-agent-butler/...` 路径。
 */
export function treeStats(tree) {
  const stats = { modules: 0, features: 0, tools: 0, routes: 0 };
  const tools = new Set();
  const routes = new Set();
  walkTree(tree, (current) => {
    if (current.kind === 'module') stats.modules += 1;
    if (current.kind === 'feature') stats.features += 1;
    const items = Array.isArray(current.items) ? current.items : [];
    for (const item of items) {
      if (/^butler_[a-z_]+$/.test(item)) tools.add(item);
      else if (item.startsWith('/dsh-agent-butler/')) routes.add(item);
    }
  });
  stats.tools = tools.size;
  stats.routes = routes.size;
  return stats;
}

export default { TREE_SCHEMA, ARCHITECTURE, normalizeTree, walkTree, treeStats, MAX_DEPTH, NODE_KINDS, NODE_STATUSES };
