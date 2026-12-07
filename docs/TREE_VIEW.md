# 树状架构图契约（`dsh.plugin-tree/1`）

从 v2.3.0 起，**新插件默认以树状架构图呈现**：`spec` 与代码同一次提交，
`tools/arch-spec.mjs --check` 负责拦住「图画得出来、事实已经漂移」的情况。

这份文档是契约本身，不是渲染说明。渲染端（Web 面板 `lib/client.js` 的
`layoutTree()` 与独立看板 `server/kanban-standalone.html` 的 `layoutTree()`）
都只消费同一棵树，不允许各自发明字段。

---

## 1. 契约

```json
{
  "schema": "dsh.plugin-tree/1",
  "plugin": { "id": "dsh-agent-butler", "name": "dsh-Agent-Butler", "version": "2.3.0", "summary": "…", "file": "lib/index.js" },
  "root": { "id": "root", "title": "dsh-Agent-Butler", "kind": "plugin", "status": "ok", "children": [] }
}
```

### 1.1 顶层

| 字段 | 类型 | 必填 | 约束 |
| --- | --- | --- | --- |
| `schema` | string | 是 | 固定 `dsh.plugin-tree/1`；不匹配报 `SCHEMA_MISMATCH` |
| `plugin.id` | string | 是 | 插件 id，与包名解耦 |
| `plugin.name` | string | 是 | 展示名，建议与品牌名一致 |
| `plugin.version` | string | 是 | **必须与 `package.json` 的 `version` 一致**（单测会断言） |
| `plugin.summary` | string | 否 | 一句话定位 |
| `plugin.file` | string | 否 | 插件入口，仓库相对路径且必须存在 |
| `root` | node | 是 | 唯一根节点，`kind` 固定 `plugin`，第 1 层 |

### 1.2 节点字段

| 字段 | 类型 | 必填 | 语义与约束 |
| --- | --- | --- | --- |
| `id` | string | 是 | **全局唯一**、非空；建议 `module:<名字>` / `feature:<名字>` 前缀 |
| `title` | string | 是 | 展示标题，**≤ 40 字**（`TITLE_MAX`），超长报 `TITLE_TOO_LONG` |
| `kind` | string | 是 | `plugin` \| `module` \| `feature`，其它值报 `KIND_INVALID` |
| `status` | string | 是 | `ok` \| `warn` \| `idle`，其它值报 `STATUS_INVALID` |
| `note` | string | 否 | 一句补充说明，仅供 tooltip / 文档使用 |
| `file` | string | 否 | 仓库相对路径；`--check` 会逐条校验存在性 |
| `items` | string[] | 否 | 节点内条目（工具名 / 路由 / 子能力），不参与层级计算 |
| `children` | node[] | 否 | 子节点；层级最深 3 层（root 第 1 层） |
| `deps` | `{to,label}`[] | 否 | 跨层依赖；`to` **必须指向树里已存在的节点 id**，否则 `DEP_UNKNOWN` |

### 1.3 规范化规则（`normalizeTree`）

- 校验失败返回 `{ ok: false, tree: null, problems: [...] }`，每条 problem 形如
  `{ code, path, message }`，`path` 是 JSONPath（如 `$.root.children[2].title`）。
- 错误码全集：`SPEC_NOT_OBJECT`、`SCHEMA_MISMATCH`、`PLUGIN_MISSING`、`PLUGIN_FIELD`、
  `ROOT_MISSING`、`NODE_NOT_OBJECT`、`NODE_CYCLE`、`NODE_ID_EMPTY`、`NODE_ID_DUPLICATE`、
  `DEPTH_EXCEEDED`、`TITLE_EMPTY`、`TITLE_TOO_LONG`、`KIND_INVALID`、`STATUS_INVALID`、
  `ITEMS_INVALID`、`CHILDREN_INVALID`、`DEPS_INVALID`、`DEP_INVALID`、`DEP_UNKNOWN`。
- 通过后返回**规范化副本**：缺失的 `items` / `children` / `deps` 补成 `[]`，
  因此渲染端可以无条件 `node.children.forEach(...)`。

---

## 2. 三层语义

| 层 | `kind` | 放什么 | 例子 |
| --- | --- | --- | --- |
| 1 | `plugin` | 插件本身，整棵树的根 | `dsh-Agent-Butler` |
| 2 | `module` | 一个可独立解释的模块（通常对应 `lib/*.js`） | 宿主内核、工具面、HTTP 与看板 |
| 3 | `feature` | 模块内的功能项（工具、路由、子能力） | `butler_add_task`、`/api/architecture` |

规则：

- 一层放一个 `plugin`，不要出现第二个 `plugin` 节点；
- `module` 的 `children` 只能是 `feature`；
- 功能项不再向下展开——第 4 层会被 `DEPTH_EXCEEDED` 拒绝。

### 2.1 状态胶囊

| `status` | 胶囊文案 | 含义 |
| --- | --- | --- |
| `ok` | 已实现 | 代码与文档都已落地 |
| `warn` | 进行中 | 有实现但有已知缺口 / 正在改 |
| `idle` | 计划中 | 只在契约里占位，还没有代码 |

颜色只属于渲染层：Web 面板复用 `--ok / --warn / --idle` 设计令牌，
独立看板复用同名 CSS 变量，**契约层不携带任何颜色值**。

---

## 3. 布局与连线规则

`layoutTree(tree, collapsedIds)` 是纯函数（不碰 DOM、不读时间），
Web 面板与独立看板各有一份等价实现：

- **竖向三层**：`y = PAD + (depth - 1) * (H + GAP_Y)`，节点 `176 × 58`，
  横向间距 `26`，纵向间距 `76`，画布内边距 `24`；
- **叶子铺 x**：按先序从左到右铺开，兄弟之间留 `GAP_X`；
- **父居子中**：父节点的 x 取可见子节点跨度中点（`(left + right + W) / 2 - W / 2`）；
- **父子连线**：三次贝塞尔 `M x1 y1 C x1 y1+40 x2 y2-40 x2 y2`，控制点在两端点正上/正下方；
- **依赖连线**：横向控制点的贝塞尔虚线 + `path` 三角箭头，`deps[i].label` 作为 `<title>` 说明；
- **折叠**：点节点折叠其子树，节点右下角显示 `+N`（被折叠的子孙数），
  子孙仍以 `hidden: true` 留在 `nodes` 里但不渲染；
- **缩放**：`0.4 ~ 1.6`，只缩放 SVG 的 `width/height`，不改 `viewBox`；
- **禁止 SVG `<marker>` 与新增 DOM id**：侧栏与主面板可能同时挂载同一个 bundle，
  `id` 一定会撞；箭头用 `arrowHead()` 生成 `path` 三角，不用 marker。

渲染顺序固定：父子实线 → 依赖虚线 + 箭头 → 节点卡片。这样节点永远压在线上面。

---

## 4. 新插件接入四步

1. **写 spec**：在插件仓库放一份 `dsh.plugin-tree/1` 树（可直接 `node tools/arch-spec.mjs <插件目录>`
   生成骨架再改），`plugin.version` 与 `package.json` 同步；
2. **挂端点**：宿主 HTTP 暴露 `GET /<plugin-id>/api/architecture`，返回
   `{ ok: true, schema, plugin, tree, stats }`；坏契约返回 `500 + ARCH_SPEC_INVALID`，
   不要把半截树发给渲染端；
3. **加页签**：Web 面板与独立看板各加一个「架构」页签（`data-view="arch"`），
   两者都用 `layoutTree()` 渲染，不复制布局逻辑；
4. **加漂移守护**：单测断言 `plugin.version === pkg.version`，CI 跑
   `node tools/arch-spec.mjs --check`；spec 与代码必须在同一个提交里。

约定沿用：**以后新插件默认以树状架构图呈现**；图不是装饰，是契约的一部分。

---

## 5. 生成器与漂移检查

```bash
# 生成可粘贴的 spec 骨架（读 package.json，扫 lib/ server/ docs/ tests/）
node tools/arch-spec.mjs .

# 机器校验：normalizeTree + 每个 file 路径存在性 + 版本一致
node tools/arch-spec.mjs --check

# 输出 JSON（给其他工具消费）
node tools/arch-spec.mjs --json
```

`--check` 有漂移时逐条打印 `code · path · message` 并以 `1` 退出；无漂移打印
`✓ 架构契约无漂移` 并以 `0` 退出。CI 只看退出码即可。

---

## 6. 本插件的树（节选）

```text
dsh-Agent-Butler · plugin · ok · lib/index.js
├── 宿主内核 · module · ok · lib/core.js
│   ├── 插件装配 · feature · ok · lib/index.js
│   ├── 编排与状态机 · feature · ok · lib/core.js
│   ├── 落盘与原子写 · feature · ok · lib/store.js
│   ├── 验收 DSL · feature · ok · lib/gates.js
│   └── 巡查层 · feature · ok · lib/watchdog.js
├── 工具面 · module · ok · lib/tools.js
│   └── 26 个 butler_* 工具 · feature · ok
├── HTTP 与看板 · module · ok · lib/routes.js
│   └── GET /dsh-agent-butler/api/architecture · feature · ok
├── Web 面板 · module · ok · lib/client.js
│   └── 架构页（layoutTree 渲染）· feature · ok
├── 执行层 · module · ok · lib/executor.js
├── 需求摄取 · module · ok · lib/ingest.js
└── 文档与测试 · module · ok · docs/ARCHITECTURE.md
    ├── 229 个单测 · feature · ok · tests/
    └── smoke 四段 · feature · ok · tools/smoke.mjs
```

完整 40 节点（root + 7 模块 + 32 功能项）以 `lib/architecture.js` 的
`ARCHITECTURE` 为准；本图只演示层级与状态，不复制全部条目。
