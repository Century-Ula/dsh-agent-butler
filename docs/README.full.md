# dsh-Agent-Butler

> **历史文档提示**：本文是 2.3.x 以前的长文档，保留用于回溯设计演进。其中「五角色」「最专职优先」「Router 审查」等内容不再是当前行为；当前为精简定稿组织（3 类常驻 Agent，仅 `tech-engineer` / `admin-frontdesk` 接交付卡），以 [README](../README.md) 为准。

把「一个会话扛下所有活」的高 Token 消耗，换成 **Router / Worker 双层协作**：前台管家只做拆解、派发、审查、汇总；部门 Worker 各自在独立上下文里干活，长文与代码全部落盘成 `art://` 工件，**回传只给引用和摘要**。

- 🧩 原生 DSH 插件（Host 工具 + Client 看板面板），无需额外服务即可用
- 💾 本地优先：零数据库，全部状态在 `<root>/.dsh-butler/` 下的 JSON 里，可 `git diff`、可直接删
- 🔒 真实并发控制：跨进程看板锁 + 资源锁（带 TTL、可重入、物理镜像）
- 🚦 强制闭环：`queue → work → review → done / reject`，驳回必须带反馈
- 🧪 可机判的硬闸门：验收标准写成 DSL，闸门先跑规则引擎，不让长文本进 Router
- 🪄 需求自动摄取（v1.2.0）：你在对话里说的需求会被**自动捕获**，系统预先生成验收标准、目标文件与建议角色，一键「拆解并派发」——不再手填任务卡
- 🏢 组织自适应（v1.2.0）：五角色容量表（`roster.json`），按「最专职优先 → 最空闲优先」选人，容量可调

---

## 30 秒上手

### 1. 装成 DSH 插件（推荐）

DSH → 插件 → 添加插件，指向本目录（绝对路径）：

```
C:\SSP\E\dsh-agent-butler
```

装完刷新页面，侧边栏出现 **dsh-Agent-Butler** 图标，点开即是四泳道看板。

> 若安装被环境策略拦下（例如审批被禁用），本目录等价于一个源码包：可以继续用下面的 MCP / 看板两种独立形态，或稍后在允许审批的会话里重试安装。

### 2. 独立 MCP 服务（给其他 MCP 客户端用）

```bash
# stdio，适合挂给别的 Agent / 编辑器
node server/mcp-server.mjs --transport stdio --root "C:\SSP\E\my-project"

# HTTP，自带健康检查与看板托管
node server/mcp-server.mjs --transport http --port 3978 --root "C:\SSP\E\my-project"
#   MCP  端点：http://127.0.0.1:3978/mcp
#   看板页面：http://127.0.0.1:3978/dsh-agent-butler/kanban  ← 插件形态下由 Host 托管
#   心跳检查：http://127.0.0.1:3978/health
```

### 3. 零依赖看板（只想看板、不装任何东西）

```bash
node server/mcp-server.mjs --transport http --port 3978 --root .
# 浏览器直接打开 server/kanban-standalone.html（它会连 3978 的 /api）
```

---

## 一次完整协作长什么样

```
你：给落地页加一个暗黑模式
```

0. **需求自动入箱（v1.2.0）** —— 这句话发出后，插件监听宿主的 `agent/inbox/inserted` 事件，把它写进 `.dsh-butler/requests.jsonl`（`r-001`），并预先算好：

   | 预计算 | 内容 |
   | --- | --- |
   | 类型 | `design` / `code` / `doc` / `research` / `ops` |
   | 建议角色 | `frontend`「前端」（最专职且未超载） |
   | 建议验收 | `min_bytes: 300` + `require: 暗黑模式` |
   | 相关文件 | `src/hero.jsx`（若你在句子里点到路径，自动提取） |

   面板顶部出现「待拆解 1」药丸，点「拆解并派发」一次完成建卡 + 派发；它也能由 Router 用 `butler_ingest_request{request_id, auto_dispatch:true}` 调起。**不需要你手填标题和验收标准。**

1. **Router 拆卡** —— 若要手工建卡，仍可用 `butler_add_task`，验收标准写成人能读、机器能判的形式：

   ```
   require: 暗黑模式
   regex: /prefers-color-scheme|data-theme/
   min_bytes: 400
   ```

2. **派发** —— `butler_dispatch_task{ task_id, worker_id, target_files: ["src/hero.jsx"] }`
   Worker 只收到「目标 + 验收标准 + 目标文件」，**不含任何聊天历史**。目标文件当场加锁，别的 Worker 抢同一文件会被 `RESOURCE_LOCKED` 顶回去。

3. **Worker 干活写盘** —— 长代码直接写文件，`butler_submit_artifact{ art_url: "src/hero.jsx", summary: "v1" }`，只回引用；闸门结果随回执返回。

4. **Router 硬闸门自查** —— 规则引擎先判（关键字/正则/JSON 必含字段/字节数/文件存在），不通过就：

   ```
   butler_review_task{ task_id, status: "reject", feedback: "请增加暗黑模式开关" }
   ```

   驳回必须给反馈，否则 `FEEDBACK_REQUIRED`；任务回到 `queue`，锁自动释放，Worker 看到意见后重做。

5. **通过并汇总** —— `butler_review_task{ status: "approve" }` → `done`；`butler_collect_results` 一次拿到所有已完成任务的摘要与 `art://` 引用，Router 只读摘要就能向你汇报，**不必把全文读回上下文**。

---

## 工具一览（26 个）

| 工具 | 谁调 | 作用 |
| --- | --- | --- |
| `butler_add_task` | Router | 建任务卡，`acceptance_criteria` 用 DSL 写验收 |
| `butler_dispatch_task` | Router | 派给 Worker、锁住目标文件、写授权范围与租约，并**开一个隔离执行体**（`spawn:false` = 只记账；`scope` 声明可碰目录，越界报 `OUTSIDE_MANDATE`；`force:true` 解除 `spawn_blocked`） |
| `butler_heartbeat` | Worker | 续租：长任务不续租，卡就会被回收重派；v2.2.0 起校验归属（`NOT_LEASE_OWNER`） |
| `butler_reclaim_stale` | Router / 巡查 | 回收租约过期的卡：释放文件锁、退回 `queue`（`dry_run` 先预演，`redispatch` 按原 worker 重派）（v2.1.0） |
| `butler_submit_artifact` | Worker | 提交 `art://` 引用 + 摘要 + 自检，触发硬闸门 |
| `butler_review_task` | Router | `approve` 通过（**默认立刻收桌**，`keep_open` 才留档）/ `reject` 驳回（必带 `feedback`），可 `force` 强制 |
| `butler_cancel_task` | Router | 作废卡片（`需求作废/重复卡/误派发`），自动释放锁 |
| `butler_lock_resource` | 任意 | 单独锁资源，`ttl_ms` 到期自动可被回收 |
| `butler_unlock_resource` | 任意 | 释放自己持有的锁 |
| `butler_collect_results` | Router | 收集摘要，供向用户汇报 |
| `butler_list_tasks` | 任意 | 按项目/状态列任务 |
| `butler_read_artifact` | Router | 需要细节时才按需读工件（有字节上限） |
| `butler_log_event` | Worker | 把编译重试/工具日志写进**旁路**文件，回执只有几十字节 |
| `butler_worker_logs` | 任意 | Worker 日志按需回读（默认不进主上下文） |
| `butler_ack_feedback` | Router | 关闭「被用户打回」的收件箱提醒 |
| `butler_capture_request` | 兜底 | 无宿主事件时（独立 MCP 形态）手动把需求放进收件箱 |
| `butler_open_requests` | Router | 列自动捕获的需求（含预计算类型/验收/卡数/角色） |
| `butler_ingest_request` | Router | 需求 → 建卡（可 `auto_dispatch` 一步派发） | 
| `butler_ignore_request` | Router | 关掉无关/重复需求，避免持续打扰 |
| `butler_roster` | Router | 读组织表 / 调容量、接受类型、启停 |
| `butler_scan_sessions` | Router | 挖历史会话里的需求：读 DSH 会话存档，把没人接的活搬进收件箱（永久去重） |
| `butler_role_panel` | Router | 看某个角色在干什么：在制卡、闸门战绩、旁路思考与执行时间线（只读） |
| `butler_self_check` | Router / Worker | 按清单自查一张卡：验收可机判、已派发、工件已交、闸门结果（只读） |
| `butler_settings` | Router | 读/改四个开关：完成即关闭、自动拆卡、自动派发、QQ/IM 收不收（省略参数即只读） |
| `butler_watchdog` | 架构师 / QA 主管 | 巡查整块板：卡死、无主、派发失败、闸门未过、收件箱积压、角色超载、活跃会话过多（只读，给出 hint） |
| `butler_rules` | 架构师 / QA 主管 | 在线看/改巡查规矩：卡住阈值 `stale_minutes`、临时规范 `router_prompt_extra`（下一轮组装提示词即生效） |

### 旁路日志与打回收件箱（v1.1.0）

这两条是「上下文隔离」的可度量实现，而不是口号：

- **旁路日志**：`butler_log_event` 把过程日志写进 `.dsh-butler/sidechannel/<task>.jsonl`，工具回执只有 `{ok, ref: "side://…", bytes}`（实测 < 200 字节）。正文只有 Worker 自己、或 Router 明确调 `butler_worker_logs` 时才读回。
  `collectResults` / `boardSnapshot` 只暴露 `{events, chars, estTokens}`，`estTokens` 按 `chars / 4` 粗估 —— 我们**不宣称**某个百分比节省，只给出可核对字符数。
- **打回收件箱**：用户在面板上点「打回重做」时，意见写进 `.dsh-butler/inbox.jsonl`，插件尝试用 `subagents.sendMessage` 唤醒 Router（尽力而为，5 秒超时）；即使唤醒失败，Router 下一轮也会从动态 prompt 行看到「有 N 条打回意见待处理」。处理完用 `butler_ack_feedback` 关闭提醒。

### 需求自动摄取与组织表（v1.2.0）

- **谁捕获**：插件在 `ctx.effect` 内订阅宿主事件 `agent/inbox/inserted`，只看 `role === 'user'` 的消息；过滤掉 <8 字符、以 `/` 开头的命令、以及**插件自己发出的 `【dsh-Agent-Butler` 通知**（防自噬，`tests/requests.test.mjs` 里有红/绿对照证明这条守护有效）。
- **怎么结构化**：`lib/ingest.js` 是纯函数（0 import，可单独测）——类型判定会先按关键词打分，再用句子里提到的文件扩展名加权（`src/hero.jsx` 命中即判 `code`，因为交付物一定是改代码）；验收标准按类型给 `min_bytes`，再补一个 `require:` 锚点（已剥掉「请帮我/加上」这类填充词），只有句子点到**工作区尚不存在**的路径时才加 `file:` 规则（已存在的文件做 `file:` 几乎必过，没有鉴别力）。
- **怎么组织**：`lib/roster.js` 五个默认角色 frontend/backend/docs/research/review，各有 `kinds` 与 `capacity`；选人顺序是 **能力集越小越优先（专职优先）→ 越空闲越优先**。这条排序是被测试逼出来的：按「只比空闲」排时，声明了全部 5 种能力的 `review` 会把文档、设计的活全抢走。
- **台账分离**：`requests.jsonl` / `roster.json` / `inbox.jsonl` / `sidechannel/` 都在 `board.json` 之外，写入不拿看板锁——代价是没有跨文件事务，收益是日志级写入不会拖慢派发。

### 验收标准 DSL

| 写法 | 判定 |
| --- | --- |
| `require: 暗黑模式` | 工件文本必须包含该子串（`contains:` 同义） |
| `forbid: TODO` | 不得包含该子串 |
| `regex: /data-theme="dark"/i` | 正则命中（也支持不带斜杠的裸写） |
| `json: {"required":["title","steps"]}` | 工件须是合法 JSON 且含必填字段 |
| `min_bytes: 400` / `max_bytes: 20000` | 按真实文件字节数判 |
| `file: dist/index.html` | 该路径必须存在（相对项目根） |
| 其他任意行 | 不参与机判，进入「需人工语义审查」备注 |

> 零条可机判规则时，闸门会明确回「没有机器可判定的规则，需人工语义审查」，**不会假装通过**。

---

## 做完即收桌（v1.6.0）

用户的原话是「需求任务做完，不要堵任务，完成后要自动取消哦」。所以 `approve` 的默认行为变了：

| 场景 | 结果 | 怎么恢复 |
| --- | --- | --- |
| `butler_review_task{status:"approve"}` | 卡片状态 `cancelled` + `autoClosed: true`，**立刻离开泳道** | 想要留档就传 `keep_open: true` |
| `approve` + `keep_open: true` | 停在 `done` 泳道，`autoClosed: false` | — |
| 想去掉自动关闭 | `butler_settings{auto_cancel_on_done:false}`，之后通过都停在 `done` | 再设回 `true` |

三条不变量（都有测试盯着）：

1. **做完的活不会被统计漏掉**：`boardSnapshot().stats.done` 含归档卡，另有 `archived` 单独计数；`collectResults()` 仍会把这些卡当结果返回——`approve` 之后立刻收结果不会丢。
2. **收桌不是重开的后门**：`done → cancelled` 是唯一新增的流转，`cancelled` 依然没有出边，归档卡不能回到 `queue/work`。
3. **面板上看得见**：卡片回执写「通过并关闭 … 不再占泳道」，日志里多一类「完成即收桌」；组织页底部有同一个开关，勾掉就恢复留档行为。

## 自动拆解派发（v1.7.0）

用户原话：「没有收集已经在工作的需求任务与已经开始执行的任务。就算收集了也没有自动拆解派发发给那五个角色」。所以 v1.7.0 把「收集 → 拆卡 → 派活」缝成一条线：

| 环节 | 之前 | 现在（v1.7.0） |
| --- | --- | --- |
| 需求进箱 | 停在收件箱等人点「拆解并派发」 | 默认**立刻**拆卡并派给最合适的角色（`autoIngest: true`） |
| 派给谁 | `sessionId` 优先 → 其实是派回会话，等于没分工 | 角色优先：`suggestedRole` / `plan.role` → 派给那五个部门角色中的一个，`sessionId` 只用于追溯 |
| 在制的活 | 只取每轮开场句，最后那句正在做的事没被收集 | `activeHours:12` 内跑过的会话额外取「最后一句有效需求」，打上「进行中」标签 |
| 想自己拆 | — | 组织页第二个勾选框关掉自动（`butler_settings{auto_ingest:false}`），回退成人工点拆解 |

两条不出事的保证：自动拆解任何一步失败都会记 `request_auto_failed` 并把需求留在收件箱等人工，**不会吞需求**；卡片仍然写 `sourceRequestId` 与 `sessionId`，事后能追回是哪句话、哪个会话来的。

## 巡查层：外挂的架构师视角（v2.0.0）

这份插件按四层架构改了一遍：Router 只接话分派（对外 ≤100 字）、Worker 上下文隔离照旧、**新增 Watchdog 巡查层**、组织按 20 席铺开。

| 层 | 在插件里落到哪 | 关键约束 |
| --- | --- | --- |
| Router | `ROUTER_PROMPT` 的两级过滤（Fast_Path 直接回 / Slow_Path 拆票）+ `routerPromptExtra` 运行时追加 | 自己在写工件就说明该建卡；回复人类 ≤100 字 |
| Worker | 状态机 + 资源锁 + `art://`（v1.x 原有能力） | 上下文隔离，讨论绕过 Router 直达 Worker |
| Watchdog | `lib/watchdog.js` + `butler_watchdog` + 面板「巡查」页 + 每 10 分钟 sweep | **只报不改**：安静的 Worker 可能只是长考，自动取消会误杀 |
| Infrastructure | `board.json` / `requests.jsonl` / `sidechannel/` 本地落盘，活跃会话超 5 条被点名 | 没有数据库，删目录即重置 |

巡查会报这几类：`stalled`（work 超阈值=error，review 超阈值=warn）、`no_worker`（在制却没写是谁在做）、`dispatch_failed`（自动派发撞锁/无角色）、`gate_failed`（闸门没过还在 review）、`inbox_backlog`（待拆解 ≥5）、`role_overloaded`、`too_many_sessions`（活跃会话 >5，对应「只留 3–5 个活跃 Session」）、`team_size`（组织容量 ≠ 20）、`error_burst`（旁路日志连续报错）。

在线改规矩是这一层的「权限」：`butler_rules{action:'set', router_prompt_extra:'…'}` 写进去的规范会在下一次组装提示词时接在 `# Runtime rules (Watchdog, v2.0.0)` 后面；`stale_minutes` 用来适配天然更慢的项目（默认 45 分钟，5–1440 之间）。

## 修掉「执行层从未启动」的根因（v2.2.0）

v2.1.0 的执行层在纸面上完整，在生产上一次都没跑起来：`lib/index.js` 只声明了 `inject: ['tools']`，而执行层要访问 `ctx.agents` / `ctx.subagents`，宿主因此在属性访问处直接抛 `cannot get property "agents" without inject`——37 次派发、0 次执行体。更糟的是失败后的卡留在 `work` 继续计租约，30 分钟后被回收、立刻重派，于是同一批卡每半小时循环一次。

v2.2.0 修的是这条链上的每一环：

| 症状 | 根因 | 现在的行为 |
| --- | --- | --- |
| 37/37 派发失败，原因一模一样 | 服务没登记进 `inject` | 声明补齐为字符串数组 `['tools','agents']`（**不能写成 `{required, optional}` 对象形式**，那会让 `apply` 永不执行；`subagents` 不写进声明，由 `serviceOf()` 走 `ctx.get('subagents')` 读取）；`serviceOf()` 先走 `ctx.get(name)`（Cordis 官方免声明访问），旧宿主也还能用；`apply` 打一行 `executor ready:` 自检，看板顶部在执行层不可用时直接显示「执行层不可用：<原因>」 |
| 失败卡留在执行中，租约照走 | 申请失败不回队列 | 硬失败（`NO_AGENTS_SERVICE` / `SPAWN_FAILED` / `SPAWN_THREW` / `ASSIGN_FAILED`）直接把卡还给 `queue`，清租约、释放锁 |
| 派发 → 失败 → 回收 → 重派，无限循环 | 回收 sweep 固定 `redispatch:true`，没有退避与上限 | 第一次失败退避 5 分钟（`RETRY_BACKOFF`），第二次连续失败标 `spawn_blocked`，自动重派停手；人工修好宿主后 `butler_dispatch_task{force:true}` 显式解除 |
| 执行体只断链不销毁，孤儿占满并发名额 | 回收路径没调 `dispose()` | 回收 / 驳回 / 通过 / 取消都会销毁旧执行体；并发只统计仍被认领的会话 |
| 任何会话都能给任意卡续租 | `heartbeat` 不校验调用者 | 与卡上 `workerSession` 不一致即 `NOT_LEASE_OWNER`，面板续租以 `human:true` 显式放行 |
| `.locks/*.lock` 越积越多 | `pruneLocks()` 不删物理镜像 | 传 `store` 时同步 unlink，并清理孤儿锁文件 |

配套的新东西：`GET /api/executor`（执行层能力自检）、`POST /api/archive` + `butler_…` 归档（终态卡搬进 `board-archive.jsonl`）、journal 超 5 MB 轮转、`GET /api/board` 支持弱 ETag（命中 `if-none-match` 回 304，前端不再每次重渲染）、可选 `DSH_BUTLER_TOKEN` 鉴权（设了才生效，不带 token 回 401）。工具仍是 26 个，只是 `butler_dispatch_task` 多了 `force`、`butler_heartbeat` 多了 `worker_session` / `human`；路由 23 → 25。

## 派出去的活真的有人在干（v2.1.0）

v2.0.0 有一句话是骗人的：卡片进了 `work`、写了 `workerId`、锁了文件——**但没有任何会话真的在干这件活**。`workerId` 只是个标签，所以一张卡能躺 300 分钟没人发现。v2.1.0 补的是执行层：

| 缺的那一半 | 补上的东西 | 落到哪 |
| --- | --- | --- |
| 派活只是向既有会话发消息，历史还在一起 | `spawnWorker()` 申请 **新** 会话 `worker-<taskId>-<rand>`，第一条消息只装目标 + 验收 + 目标文件 + 工作目录；`assignmentText()` 刻意不接收任何历史参数 | `lib/executor.js` |
| 谁在干这张卡是个永久标签 | **租约**：派发时写 `task.lease`，默认 30 分钟（5–1440），不续就过期 | `lib/lease.js` |
| 锁只防「两个人改同一个文件」，不防「改了自己不该改的文件」 | **授权范围**：`scope` 固化在卡上，派发时越界直接 `OUTSIDE_MANDATE` | `lib/mandate.js` |

配套的两个工具与两条路由：`butler_heartbeat`（续租）、`butler_reclaim_stale`（回收过期租约：释放锁、退 `queue`、可选按原 worker 重派）⇒ 工具 24 → 26、路由 21 → 23。巡查也多一类 finding `lease_expired`——它和 `stalled` 的区别是 **有没有明确声明**：租约过期说明持有人承诺续租却没续，不是「也许还在想」。

三个新开关（`butler_settings` 或 `POST /api/settings`）：

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `spawnWorkers` | `true` | 派发时真的开执行体；`false` = 只记账（老行为，适合只想看板） |
| `maxLiveWorkers` | `3` | 同时活着的执行体上限，超了回 `WORKER_CAP`，卡留在 `work` 等下次续跑 |
| `leaseMinutes` | `30` | 租约长度，夹在 5–1440 |

**做不到的事会如实回执**，不假装派发成功：`NO_AGENTS_SERVICE`（宿主没有 `subagents.startActivation` / `agents.create`，独立 MCP 形态就是这样）、`SPAWN_FAILED`、`ASSIGN_FAILED`（建了会话但消息没投进去）、`WORKER_CAP`、`DISABLED`。这些 code 会写进卡片的 `workerSpawnError` / `workerAssignError`，卡片状态与锁都不会被回滚——「卡在 work」这件事永远同步成功，失败的只是「有人在干」。

> 提交工件时授权范围是 **软的**：越界只留痕（`mandateViolation`），不拒绝。工件是交付物，常常不在这张卡声明要改的那几个文件里，硬拦会把「交不了货」变成新的卡点。

## QQ 机器人的需求不进收件箱（v1.9.0）

用户原话：「QQ机器人的需求不用走收件箱，直接给用户出内容」。QQ / IM 的消息走的是聊天机器人自己的会话，它有自己的回复通道；把这些话搬上任务板只会多出没人认领的卡，还会跟那条会话正在做的事打架。

| 消息来源 | 收件箱 |
| --- | --- |
| 本机 DSH（桌面 Web UI） | 收 |
| 内部唤醒（`wake-fresh-…`） | 收（它不是聊天机器人） |
| QQ / 微信 / Telegram 等桥（`source.rpcId` 形如 `qq-…`） | **不收**，由那条会话自己答 |

想反过来接管时：`butler_settings{capture_im:true}`，或 `POST /api/settings {"capture_im":true}`。

两条不出事的保证：

1. **历史挖掘同样跳过**：`--…-.dsh-im--` 工作区整条不读，普通工作区里带 `qq-` 的 `rpcId` 消息也单独剔除 —— 否则「不说话就没人知道」的老 QQ 会话仍会漏进收件箱。
2. **能说清为什么没收**：回执给 `reason: 'im-direct'`（区别于普通 `filtered`），日志里也不留痕，不会污染台账。

## 派发也不用点了（v1.8.0）

用户原话：「这个派发改为自动派发，识别什么部门，就派发给什么部门」。v1.8.0 把「卡 → 部门」这一步也接上：`butler_add_task` 建完卡会立刻判断这是代码 / 文档 / 调研 / 设计 / 运维哪类活，再派给 `roster.json` 里对应的部门。

| 你会看到 | 说明 |
| --- | --- |
| 建完卡就在「执行中」 | 回执写「已自动派发给 前端（frontend）（识别为代码活）」，不用再点「派发」 |
| 卡片停在「待处理」 | 只有两种可能：开关被关了（回执写「自动派发已关闭」），或派发失败（卡片带 `自动派发失败：RESOURCE_LOCKED`，可点「重新派发」） |
| 想去掉这个行为 | 组织页第三个勾选框，或 `butler_settings{auto_dispatch:false}` |

三条不出事的保证：

1. **认错部门也不会丢卡**：派发失败（例如目标文件被别的 Worker 锁着）只把失败原因钉在卡上，卡片留在 `queue`，`task_auto_dispatch_failed` 进日志，人点一下就能重派。
2. **两个开关互不牵连**：`autoIngest` 管「需求 → 卡」，`autoDispatch` 管「卡 → 角色」；关一个不会顺手把另一个也关掉（有断言盯着）。
3. **回执不说谎**：卡片是自动派发之后重新读出来的，不会出现「`status: queue` 但 `autoDispatch.ok: true`」这种自相矛盾。

## 收件箱的三个细节（v1.5.0）

| 你想知道 | 在哪里看 | 背后怎么算 |
| --- | --- | --- |
| 什么时候提的 | 需求行上的 `早上 / 中午 / 晚上…` | `timeOfDay(at)` 按本地钟点分段：0–6 凌晨、6–9 早上、9–11 上午、11–13 中午、13–17 下午、17–19 傍晚、19–23 晚上、23–24 深夜 |
| 哪个会话提的 | `当前会话` 高亮 / `会话《标题》` | 捕获时记 `sessionId`；`router.json` 里的会话 id 就是「现在正在用插件的那个会话」 |
| 派到哪去执行 | 卡片上的 `@会话 xxx` | `auto_dispatch` 优先派给需求所属会话（`workerId = sessionId`），没有会话才退回角色池 |
| 这张卡能不能收 | 卡片「自查」按钮 | `butler_self_check` 列 6 项，分阻塞项（验收/可机判规则/工件/闸门）与警告项（派发/目标文件） |

刻意取舍：**自查是只读的**，它不改状态、不写 journal——「检查」和「通过」必须分成两个动作，否则「看一眼」就等于「放行」。

## 跨会话需求挖掘（v1.3.0）

新开一个会话时，收件箱永远是空的——可项目里明明还有没接的活。这个版本改成主动去挖：

| 你会看到 | 它做的事 |
| --- | --- |
| 面板右上「扫描历史会话」 | 读 DSH 的会话存档（`~/.dsh/sessions/**/session.v4.jsonl.zstd`），把用户真提过的需求抽出来 |
| 启动后自动扫一次 | 每 6 小时最多一次，延迟 4 秒执行，不挡插件加载 |
| 收件箱的来源标注 | 每条需求标明来自「本次对话」/「历史会话《标题》」/「手动粘贴」 |
| 永久去重 | 同一句话跨会话反复出现只入箱一次，所以多按几次没有任何副作用 |

实现要点（都能在测试里复核）：

- 会话文件是**多个 zstd 帧顺序拼接**，`zlib.zstdDecompressSync()` 只解第一帧。`lib/sessions.js` 先按块头做结构扫描拿到精确帧边界，再逐帧解压；撕裂的末帧只报告、不抛错。
- 一轮对话只取**开场那句**：靠 `turn/start` 记录切段，追问属于执行细节，不再生成新卡。
- 宿主注入的运行上下文（`Current runtime context…`、`<system-reminder>`、后台任务完成通知…）同样以 `user/message` 形式落盘，必须过滤，否则任务板会被系统提示词灌满。

## 角色工作面板（v1.4.0）

面板顶部的「角色」页签回答一个问题：**这个部门此刻到底在干什么。**

| 区域 | 内容 | 数据来源 |
| --- | --- | --- |
| 五张统计卡 | 在制/容量、待自查、已完成、闸门战绩、旁路思考条数与字符 | `butler_role_panel` / `GET /api/role` |
| 负载条 | 该角色负载占容量的比例，超载变告警色 | `roster.json` + 卡片状态 |
| 分组卡 | 执行中 / 待自查 / 已完成，带 attempt 与闸门结果 | 卡片的 `workerId` / `suggestedRole` |
| 思考与执行时间线 | 宿主事件（派发、提交、审查）与 Worker 旁路日志**合并后倒序** | `journal.jsonl` + `sidechannel/` |
| 产出工件 | 该角色经手的 `art://` 引用与摘要 | 工件索引 |

三个刻意的取舍：

1. **只读**：面板不派发、不改卡。要看进度就查，要调整就用 `butler_roster` / `butler_review_task`，两条路分开。
2. **合并而不是拼接**：事件与旁路日志按时间合流，否则「谁在什么时候想了什么」会被两组列表拆散。
3. **噪声留在这里**：Worker 的过程日志仍然不进 Router 上下文，只在这个面板里可查——这正是它存在的意义。

前后端各有一个契约测试：`tests/client.test.mjs` 用假 React 把 `Panel()` 真渲染两遍（空数据 + 满数据），`tests/routes.test.mjs` 断言 `/api/role` 同时返回事件与旁路日志。截图里「拆解并派发」曾是一个没有文字的蓝块（`solid-primary` 在深色主题下底色与文字撞成同一层），现在改用品牌色描边的 `primary`。

## 架构树状图（v2.3.0）

插件把自己画成一棵 **`dsh.plugin-tree/1`** 的树：插件 → 模块 → 功能项，三层封顶。
同一份 spec 同时供 Web 面板的「架构」页与独立看板的「架构」页签使用，
布局是纯函数 `layoutTree()`（竖向三层、父居子中、父子实线贝塞尔、跨层依赖虚线 + 三角箭头、折叠 +N、缩放 0.4~1.6）。

```bash
# 生成可粘贴的 spec 骨架（读 package.json，扫 lib/ server/ docs/ tests/）
node tools/arch-spec.mjs .

# 漂移检查：normalizeTree + 每个 file 是否真实存在 + plugin.version 与 package.json 一致
node tools/arch-spec.mjs --check   # 有漂移逐条打印并 exit 1
```

新插件接入默认走四步（写 spec → 挂 `GET /api/architecture` → 面板加「架构」页签 → 加 spec 漂移测试），
细节与字段约束见 [docs/TREE_VIEW.md](docs/TREE_VIEW.md)。


```
dsh-agent-butler/
├── package.json              # bundle 清单：dsh.bundle.patch + dsh.client
├── cordis.patch.yml          # 插入插件行
├── icon.svg                  # 插件图标
├── locale/{zh,en}.json       # 插件市场元数据
├── lib/
│   ├── index.js              # apply(ctx)：工具 / 路由 / 提示词
│   ├── config.js             # Config 默认值 + Router 提示词
│   ├── core.js               # 业务编排（状态机 × 闸门 × 锁 × 工件）
│   ├── state-machine.js       # 状态与合法跃迁
│   ├── locks.js              # 资源锁（TTL / 可重入 / 物理镜像）
│   ├── lease.js              # 租约：谁在做这张卡，是有期限的声明（v2.1.0）
│   ├── mandate.js            # 授权范围：这张卡能碰哪些文件（v2.1.0）
│   ├── executor.js           # 隔离执行体：申请新会话 + 投派活消息 + 服务探测（v2.2.0）
│   ├── gates.js              # 验收 DSL 解析与规则引擎
│   ├── sidechannel.js        # 旁路日志（过程噪声不进主上下文）
│   ├── inbox.js              # 用户打回意见收件箱
│   ├── wake.js               # 尽力唤醒 Router（含失败降级）
│   ├── store.js              # JSON 存储 + 跨进程看板锁 + journal
│   ├── requests.js           # 自动捕获的需求台账（jsonl，不拿看板锁）
│   ├── ingest.js             # 需求 → 类型/验收/角色（纯函数，0 import）
│   ├── sessions.js           # 跨会话挖掘：zstd 多帧扫描 + 需求抽取
│   ├── roster.js             # 组织表（五角色容量，专职优先选人）
│   ├── watchdog.js           # 巡查层：只报不改（卡死/无主/超载/积压）
│   ├── log-labels.js         # 事件词表：类型 → 人话标签/detail/severity
│   ├── tools.js              # 26 个 butler_* 工具定义
│   ├── routes.js             # Host HTTP 路由（26 条，含 /api/architecture）
│   ├── client.js             # 看板面板（Client 半，预打包纯 JS）
│   └── architecture.js       # dsh.plugin-tree/1 架构树契约（v2.3.0）
├── server/
│   ├── mcp-server.mjs        # 独立 MCP 服务（stdio / http）
│   └── kanban-standalone.html# 零依赖看板
├── docs/
│   ├── DETAIL.md             # 说明书（插件市场详情页）
│   ├── ARCHITECTURE.md       # 架构 / 状态机 / 时序 / 存储格式
│   ├── TREE_VIEW.md          # 树状图契约 + 新插件接入四步（v2.3.0）
│   └── ROUTER_SYSTEM_PROMPT.md # 前台管家 System Prompt（可直接复用）
├── tests/                    # 229 个单元测试（含 HTTP 回归 / 客户端契约 / 词表漂移守护 / 巡查 / 执行层 / 插件接线）
└── tools/
    ├── smoke.mjs             # 四段端到端冒烟
    └── arch-spec.mjs         # 树状 spec 生成 / --check 漂移拦截（v2.3.0）
```

---

## 命名约定

品牌名统一写作 **`dsh-Agent-Butler`**（严格大小写与连字符），出现在文档、看板、面板标题、系统提示与插件自己发出的通知里。

以下标识属于对外契约，**故意不随品牌改名**，否则已安装环境与 profile 依赖会失效：

| 标识 | 值 | 原因 |
| --- | --- | --- |
| npm 包名 | `@local/dsh-agent-butler` | npm 包名不允许大写；profile 以 `link:` 指向它 |
| 插件 id | `dsh-agent-butler` | 必须与 `cordis.patch.yml` 的 `insert.id` 一致 |
| HTTP 路由 | `/dsh-agent-butler/api/*`、`/dsh-agent-butler/kanban` | 已安装客户端与书签依赖 |
| Client 槽位 / 命名空间 | `SLOT_ID`、`NS` = `dsh-agent-butler` | 影响已渲染面板的注册键 |
| 状态目录 | `.dsh-butler/` | 改名等于丢掉现有看板数据 |
| 工具名前缀 | `butler_*` | 模型提示与外部调用方已固化 |
| 系统提示段名 | `agent-butler:router` 等 | 段名用于覆盖与排查 |

旧版自噬前缀 `【Agent Butler` 仍被 `lib/ingest.js` 识别（`LEGACY_SELF_NOTICE_PREFIX`），用于过滤历史会话归档里的旧通知，避免 `butler_scan_sessions` 误摄入。

---

## 配置项

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `rootDir` | `''` | 看板根目录；留空用会话工作目录，再退回 `process.cwd()` |
| `defaultProject` | `main` | 未指定 `project_id` 时的项目 |
| `lockTtlMs` | `600000` | 资源锁默认 TTL（10 分钟） |
| `maxArtifactBytes` | `2097152` | 单次读工件上限（2 MiB） |
| `promptSection` | `true` | 是否注入 Router 提示词段 |
| `serveRoutes` | `true` | 是否注册 HTTP 路由 |
| `journalLimit` | `400` | 看板日志接口的默认条数 |
| `spawnWorkers` | `true` | 派发时是否真的申请隔离执行体（`false` = 只记账） |
| `maxLiveWorkers` | `3` | 同时活着的执行体上限（`worker-*` 会话计数） |
| `leaseMinutes` | `30` | 租约长度，夹在 5–1440；过期没续租的卡会被 `butler_reclaim_stale` 回收 |

---

## 验证

```bash
node --test tests/*.test.mjs                    # 228 个单元测试（一次性；会为每个文件 spawn 子进程）
for f in tests/*.test.mjs; do node "$f"; done   # 等价跑法：进程内逐个执行，不 spawn
node tools/smoke.mjs                            # 四段端到端冒烟
node tools/smoke.mjs --skip-mcp                 # 环境禁止子进程时：跳过 MCP 段，跑其余三段
node --check lib/*.js                           # 语法检查
```

> **在禁止子进程的沙箱里**（例如某些 Agent 沙箱）：`node --test tests/*.test.mjs` 会报 `Error: spawn EPERM`，因为 test runner 为每个文件起一个进程；`tools/smoke.mjs` 的 stage 3 也要起 MCP HTTP 子进程。此时用上面的 `for` 循环跑单测（结果等价），smoke 请在普通终端执行。这不是插件的问题，但写进这里，免得下一个人以为测试挂了。

> v1.2.0 的「红证」：把 `lib/ingest.js` 里的自噬过滤注释掉，`tests/requests.test.mjs` 会有一条变红（`shouldCapture 与捕获链路的自噬防护一致`），恢复后全绿——守护不是摆设。
>
> 客户端契约测试（`tests/client.test.mjs`）只证明「能被宿主加载、两个座位注册正确、样式只用主题变量」；
> **面板是否长得对，只能由你刷新页面亲眼确认**，测试不能替代这一步。

---

## 设计取舍（为什么这么写）

- **为什么不用数据库**：看板是几十到几百条小 JSON，SQLite 会引入原生依赖与迁移成本；单文件 + 原子写已足够，还能直接 `git diff` 审阅任务历史。
- **为什么要「落盘 + 引用」**：Token 花在「把长文搬进上下文」上。工件落盘后，Router 只读摘要即可决策，需要细节时用 `butler_read_artifact` 精确取一段。
- **为什么闸门用 DSL 而不是让模型读**：闸门是**确定性**检查，规则引擎毫秒级、零 Token；语义判断留给人工或最后一次评审，两者不混。
- **为什么驳回必须带反馈**：没有反馈的驳回等于让 Worker 重掷骰子，会白白烧掉一整轮 Token。
- **为什么锁要有 TTL**：Worker 是进程，会崩。锁不设过期，一次崩溃就能把文件永久占用。

---

## License

MIT
