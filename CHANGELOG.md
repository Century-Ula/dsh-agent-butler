# Changelog

All notable changes to `dsh-agent-butler` are documented here.
Format follows [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/),
versions follow [SemVer](https://semver.org/lang/zh-CN/).

## [2.9.4] - 2026-12-29

截图里那排「待人工 + 指派失败 SPAWN_FAILED」的监督单：不是插件坏了，是**宿主工位满**被写成了
「指派失败」，而且交人工之后只能转交或关掉。这一版把原因写准、把退路打开。

### Fixed

- **容量拒绝被记成 SPAWN_FAILED（`lib/core.js`）**：journal 里 150 条 `SPAWN_FAILED`，reason 几乎全是 `subagent limit reached (active child limit: 6)`——共享工位满，不是管理者角色坏了。现在这类失败记 `managerError='CAPACITY_WAIT'` + `managerDetail`（宿主原话）+ `capacityWait:true`，派成功时三者一起清掉；真·角色错误仍按原码记录。
- **交人工单是死胡同（`lib/core.js`）**：`retryOversight()` 只挑 `status='unassigned'`，面板上 human 单点「重试指派」永远不动。现在 `force:true`（人主动点按钮）会把还有 `assigneeRole` 的 human 单拉回队列（清失败码、退避归零、history 留 `revived`），返回 `revived` 张数；定期补派（`force=false`）不碰 human——那是等人裁决的，不是等工位。
- **升级后旧失败码粘住（`lib/core.js`）**：升级/交人工时把旧 `managerError` 搬进 history（`cleared_assign_error`）再清空，面板不再把「已交人工」渲染成「指派失败」。

### Changed（面板）

- **失败码说人话（`lib/client.js`）**：新增 `ASSIGN_ERROR_LABELS`——`CAPACITY_WAIT`→「宿主工位已满」、`NO_HOST`→「宿主未就绪」、`SPAWN_FAILED`→「管理者会话没起来」…；容量类用中性标签并单独成句「等空位后会自动重试，也可点『重试指派』立即再试」，不再是红色「指派失败」。
- **每张交人工单自带「重试指派」**：不必先转交或关掉；分区统计新增「待人工 N 张可重试」，重试结果回报「复活交人工 N 张」。

### 回归与版本

- 新增 `tests/v294-oversight.test.mjs`（6 项：容量记 CAPACITY_WAIT、成功时清标记、force 复活 human 且不碰无角色单、force=false 不复活、升级清旧码进 history、面板文案与按钮形状）；全量 **422/422**，`arch-spec --check` 无漂移；版本号三处同步至 2.9.4。

## [2.9.3] - 2026-12-29

把面板「架构」页那张一直挂着「计划中」的卡接完：`feature:panel-tree`（架构树状图）从
`status:'idle'` 改为已实现。画布骨架（双侧脑图 + 折叠 + 缩放）本就在，这版补的是它缺的三块——
服务端统计上屏、节点详情可读、状态名与实现对齐。

### Added（渲染侧补齐）

- **服务端 `stats` 上屏（`lib/client.js`）**：`/api/architecture` 早就返回 `stats`（`treeStats()` 去重后数工具与路由），面板却只画本地节点计数，工具/路由数从未显示，也没人核对两边口径。现在顶栏是「节点 N · 模块 M · 功能项 F · 工具 T · 路由 R」；若服务端 `modules/features` 与画布计数不一致，直接打一条「统计口径不一致：服务端 a/b，画布 c/d」告警。
- **节点详情卡（`lib/client.js`）**：旧版 `note / items / deps` 只能靠 SVG 悬停 `title` 看，等于没写。现在画布下方有只读详情卡，列出选中节点的状态、`file`、`note`、`items` 清单与跨层依赖（依赖目标翻成节点标题），并在详情卡里提供「折叠此支 / 展开此支」。
- **交互改为单击选中、双击折叠**：原单击对 `hasChildren` 节点直接折叠，选不中节点、详情永远出不来。现在单击一律选中（节点加 `.selected` 高亮），双击才折叠；`archPick` 在载入/刷新后回到根节点，详情不会空着。
- **手动「刷新」按钮**：架构页是只读快照，切页只拉一次；加了刷新按钮，改完架构规格不必重启面板。

### Changed（规格与版本）

- **`lib/architecture.js`**：`feature:panel-tree` 去掉 `status:'idle'`，description 写清 v2.9.3 接完的范围，items 增列「note / items / deps 详情卡」。整棵树现已无「计划中」节点。
- 版本号三处同步（`lib/config.js`、`lib/architecture.js`、`package.json`）+ `tests/core.test.mjs` 断言 → **2.9.3**。

### 回归与版本

- 新增 `tests/v293-arch-panel.test.mjs`（3 项：规格里不再有 idle 节点、真实 `ARCHITECTURE` 树能被 `layoutMindmap` 完整摆出且计数与 `treeStats` 同口径（33 功能项 / 7 模块 / 30 工具 / 30 路由）、源码形状守住详情卡与双击折叠）；`tests/client.test.mjs` 追加一项交互回归（stats 上屏、单击选中不折叠、详情出 note/items/deps、双击折叠、漂移告警）。全量 **416/416** 通过，`arch-spec --check` 无漂移。

## [2.9.2] - 2026-12-29

只做一件事：把**模型上下文**里的钱省下来。2.9.0/2.9.1 压的是面板载荷与磁盘，模型侧一直没动；
实测 563 张卡时，工具返回文本 + 每请求都带的工具 schema 才是 token 大头。

### Changed（模型侧瘦身）

- **`butler_list_tasks` 默认分页（`lib/tools.js`、`lib/core.js`）**：旧版一调就把 563 张卡逐行渲染成 81.8KB（≈27k token）塞进上下文。现在默认只发 40 行 + 总数，末行给出 `offset=<next>` 翻页锚点；新增 `limit`（0=全部）与 `offset`；`core.listTasks()` 不带 `limit` 时仍返回全量，`count` 语义不变（总数，另给 `shown/truncated/nextOffset`）。线上全量一次从 ≈27k token 降到 ≈1k。
- **30 个工具 schema 压缩（`lib/tools.js`）**：描述与参数说明统一改成短句（`butler_settings` 2,558B→1,413B、`butler_roster` 2,487B→1,535B、`butler_dispatch_task` 1,666B→1,112B…），总数 22,441B → 18,169B（−19%，每请求省 ≈1.4k token）。工具数、参数名、枚举、必填项全部不变。
- **`butler_watchdog` 折叠 info 级（`lib/tools.js`）**：旧版把每条 `retry_backoff` 的 detail + hint 都打出来（3.6KB 里大半是它）。现在 error/warn 照旧逐条带处置提示，info 只留一行「另有 N 条例行提示（kind）」。`core.watchdog()` 返回值不变，面板与巡查逻辑不受影响。

### 回归与版本

- 新增 `tests/v292-token.test.mjs`（5 项：默认 40 行与翻页锚点、`limit`/`limit:0`、`core.listTasks()` 仍全量、info 折叠、schema 总量 < 19KB 且每个描述仍 > 40 字）；全量 **412/412** 通过，`arch-spec --check` 无漂移；版本号三处同步至 2.9.2。

## [2.9.1] - 2026-12-29

2.9.0 之后的第二刀：把 2.9.0 复查时留下的六处「看着有、其实永远不生效」的缺陷收口。

### Fixed

- **`status='human'` 不在监督单枚举里，25 张单没人收口（`lib/oversight.js`）**：找不到可审角色时单子会被标成 `human`（交人工），但 `OVERSIGHT_STATUSES` 没这一项，`pruneOversight()` 与前端状态表都把它当未知状态。现在进枚举并注明语义；它仍属未结（`OVERSIGHT_TERMINAL` 不含它），任务终态后会被 prune 关闭。
- **`unassigned` 监督单每轮重打一遍（`lib/core.js`）**：线上 16 张未分配单 + 31 条 `oversight_assign_failed`，全是定时补派把同一批单反复打到宿主上滚出来的。新增按单指数退避 `assignAttempts` / `retryNotBefore`（1/2/5/10/20/30 分钟封顶），成功即清零；`retryOversight()` 尊重退避、返回值新增 `skipped`（面板据此区分「没活」与「在退避」）。顺带修掉一个真 bug：`force:true`（面板「重试指派」）原来因过滤条件写反而**永远什么都不试**。
- **巡查永远显示「0 条规则失败」（`lib/core.js`、`lib/watchdog.js`）**：卡片投影 `gate` 里没有 `failed` 字段，`watchdog` 读 `task.gate.failed` 拿到 `undefined`。现在投影带 `failed`（失败条数）与 `failedRules`（前 3 条 `[kind] detail`），巡查据此报数并把第一条失败规则写进 detail。
- **`error_burst` 几乎不可能触发（`lib/watchdog.js`）**：它数的是 `entry.severity === 'error'`，而 journal 条目根本没有 `severity` 字段（严重级别由 `log-labels` 按 `type` 推出）。改为 `severityOf(type) === 'error'`，并额外把「warn 级但带失败码」（`FAIL|THREW|ERROR|CAP|QUOTA`）计入。
- **归档 jsonl 只增不减（`lib/store.js`、`lib/core.js`）**：`board-archive.jsonl` / `oversight-archive.jsonl` 没有轮转。新增 `store.rotateArchiveIfNeeded()`：超过 `ARCHIVE_MAX_BYTES`（20MB）整文件改名为 `.1`（只留一代），任务归档与监督单归档两处写前都调用。
- **每次写板都整板 2 缩进重写 3MB（`lib/store.js`）**：新增 `BIG_BOARD_TASKS`（200）：超过就紧凑 JSON 落盘（3MB → 约 1.8MB，写盘与后续 parse 同步变小），小板子仍保留缩进给人看；读回内容与顺序不变。

### 回归与版本

- 新增 `tests/v291-upgrade.test.mjs`（7 项：human 枚举与下发、按单退避与 force、退避递增封顶、闸门失败条数投影与巡查报数、`error_burst` 判级、归档轮转、大板紧凑落盘可回读）；全量 **407/407** 通过，`tools/arch-spec.mjs --check` 无漂移，`lib/*.js` 语法检查通过；版本号三处同步至 2.9.1。

## [2.9.0] - 2026-12-29

全模块复查后的一轮「止血 + 瘦身」：把会**吞掉需求**和会**浪费宿主名额**的两类问题收口，并把
每 500ms 一轮的轮询载荷与每次请求都带的工具 schema 压下来。

### Fixed

- **环境性失败把需求静默删掉（`lib/queue-cleanup.js` 语义不变，`lib/index.js`、`lib/settings.js`）**：`SPAWN_FAILED` / `ASSIGN_FAILED` / `WORKER_CAP` 这些「失败证据」线上几乎全部来自宿主环境（子会话名额满、父会话离线），卡本身是好的，旧版却按「永久失败」直接 `cancelTask`——线上 35 条 `queue_cleanup_record`、278 张 `auto_cleanup*` 噪声卡，都是这么来的。新增设置 `autoDeleteFailedQueueTasks`，**默认 false**：定时器到点直接跳过，卡留在待处理看得见。确需清板时 `butler_settings{auto_delete_failed_queue_tasks:true}`。
- **宿主真实名额 6 被写死成 8，导致「名额满」被当成角色坏了（`lib/call-policy.js`、`lib/core.js`、`lib/settings.js`）**：宿主报 `subagent limit reached (active child limit: 6)`（`cordis.patch.yml` 的 `maxActiveSubagents: 6`）。旧版 `hostChildLimit` 默认 8，于是每次派发都以为有余量，把注定被拒的申请打到宿主上，再被 `hardFailureOf` 归成 `'capacity'` → 整角色冻 5/15/45 分钟 + `spawnFailCount` 累到 2 直接 `spawn_blocked`（线上 33 次 `subagent_hard_failure hard:"capacity"`、9 次 `HARD_FAILURE_COOLDOWN`）。现在：默认对齐 6；新增 `capacityLimitOf()` / `isCapacityRejection()`；容量拒绝走「回队列 + 1/2/5 分钟短退避 + **不记失败次数**」；`#learnHostCapacity()` 从宿主报错里学到真实上限并写进设置（存量 `settings.json` 里等于旧默认 8 的值一次性迁移到 6，显式写入过的值不覆盖）。
- **跑超 10 分钟的任务文件锁自然失效，另一张卡能并发改同一个文件（`lib/core.js`）**：`core.heartbeat()` 原来只续租约不续锁（锁 TTL 固定 10 分钟）。现在续租时一并刷新「本卡自己持有」的锁（按 `taskId` 匹配，别人的锁不碰），返回 `locksRefreshed`。
- **自动拆卡的验收永远过不了闸门（`lib/ingest.js`）**：`suggestAcceptance()` 会把整句中文要求里的短语当 `require:` 硬规则（如 `require: 情绪或提问时不要硬套五段`），工件不可能逐字包含，闸门永远不过、卡永远卡在待自查。现在中文锚点降级为「参考锚点（不机检）：…」提示行，只有标识符式锚点（英文/含 `_-./`）才做硬规则；`min_bytes` / `file:` 仍照旧。
- **`Unexpected token '<'`（`lib/client.js`）**：宿主/网关出错时返回 HTML 错误页，卡片「展开全文」「自查」直接 `response.json()` 只会抛这句没信息量的话。统一走 `readJson()`：先读文本再解析，失败时报状态码与正文首行，并提示「多半是网关/会话失效」。同时 `call` / `fetchPoll` / `fetchBoard` 也改用它。

### Changed（载荷与 token 瘦身）

- **`/api/poll` 载荷 2059KB → 380KB（−82%）**：562 张卡里 460+ 张是终态卡，旧版每 500ms 把 `acceptance_criteria` / `desc` / `artifact` / `lease` / `mandate` / `gate` 全文重发一遍。现在终态卡（`done` / `cancelled` / `autoClosed`）在载荷里只发列表行（`id/title/status/roleName/autoClosed/cancelReason/updatedAt/slim:true` …），点开时按需 `GET /api/task?task_id=` 取整张卡（新增路由 + `core.taskDetail()`，前端 `DoneTask` 展开时自动拉取）。
- **已结监督单不再随轮询下发**：`boardSnapshot` 只带未结监督单，已结数量给 `oversightCounts{total,open}`（线上 351 张里 269 张是 `closed`，前端从来只渲染未结的）。
- **工具 schema 与 Router 规范压缩**：14 个工具的顶层 `description` 改写为等价短句（`butler_watchdog` 580→约 300 字节、`butler_dispatch_task` 544→约 330），`ROUTER_PROMPT` 9,046 → 6,221 字节；语义、错误码、默认值一条没删。
- **回归与版本**：新增 `tests/v290-upgrade.test.mjs`（7 项：容量拒绝分类与学习、终态卡瘦身与 `taskDetail`、监督单过滤、续租续锁、中文锚点降级、删卡默认关闭），路由 29 → 30（`/api/task`），log-labels 69 → 71（`host_capacity_learned` / `capacity_wait`），版本号同步至 2.9.0；全量 400/400 通过，`tools/arch-spec.mjs --check` 无漂移。

## [2.8.1] - 2026-12-29

2.8.0 上线（宿主重启加载新版本）后立刻暴露的一类遗留：**卡上挂着上一进程的执行体**。

### Fixed

- **宿主重启后 23 张卡卡在「执行中」却没人干（`lib/core.js`、`lib/index.js`）**：重启会带走上一进程里开着的全部 worker 会话，但卡上仍留着 `workerSession` 与一份**尚未到期**的租约（默认 30 分钟）。这段时间里：`sweepStrandedWork()` 只管「没有 `workerSession`」的空占位，所以不碰；巡查要等租约过期才判失联；管理者再回收一轮。面板就一直写「Worker 作业中…」。新增 `core.sweepOrphanWorkers()`：在 **apply 且换了进程**（`lib/index.js` 用 `.dsh-butler/host.pid` 对比 `process.pid`）时，把「`work` + 有 `workerSession` + 未被 `spawnBlocked` 钉住」的卡清掉会话/租约、释放任务锁、回队列并写 60 秒 `retryNotBefore`，交给到期重派 sweep 重开执行体。同进程热重载不触发，避免和还在跑的执行体抢活；`spawnBlocked`（人为钉住）与无会话的卡不动。
- **回归与版本**：新增 `tests/v281-orphan.test.mjs`（2 项：收回边界 + 幂等、journal 记账），log-labels 67 → 69（`orphan_requeued` / `orphan_sweep`），版本号同步至 2.8.1；全量 393/393 通过，`tools/arch-spec.mjs --check` 无漂移。

## [2.8.0] - 2026-12-28

线上收件箱面板（项目 main · 167 张卡）暴露的四类问题，一次收口。

### Fixed

- **「执行中」里有大量没人干的卡（`lib/core.js`、`lib/watchdog.js`、`lib/client.js`）**：工位已满（`WORKER_CAP`）时 2.7.x 把卡留在 `work`，而 `retryCooledTasks` 只看 `queue + retryNotBefore`，于是这些卡永远没人回头处理——面板写着「Worker 作业中…」，实际没有任何会话在干，只能等租约过期再由管理者回收（管理者会话本身也要抢同一个并发名额）。现在：`WORKER_CAP` 直接回队列并写 `retryNotBefore`（1/2/5 分钟退避，`capWaitCount` 计数），新增 `sweepStrandedWork()` 兜底回收历史遗留的同类卡，巡查新增 `no_session` 发现，卡片按证据显示「无执行体（WORKER_CAP），等待 sweep 收回重派」/「租约已过期」，没有执行体时「续租」按钮禁用（原来会给一张没人干的卡无限续命）。`DISABLED` / `NO_HOST` 仍然留在 `work`——那是「只记账派发」的形态。
- **顶部「已完成 143」与泳道「已完成 120 条」永远对不上（`lib/core.js`）**：旧版「完成即收桌」留下的 `autoClosed` 卡状态是 `cancelled`，统计把它们算进 `done`，泳道却只放 `status === 'done'`。现在 `autoClosed` 归入 done 泳道，泳道条数与顶部统计同口径。
- **卡片上只看得到「…[截断 31 字]」（`lib/core.js`、`lib/routes.js`、`lib/client.js`）**：轮询载荷里工件摘要压到 300 字且没有任何展开入口，驳回意见同样放不下。新增 `GET /api/task-text?task_id=`（不进 500ms 轮询）+ 卡片「展开全文 / 收起全文」；`#publicTask` 补 `artifact.summaryChars` / `summaryTruncated` / `lastFeedbackChars`，前端据此判断是否需要展开。
- **收件箱误捕获（`lib/ingest.js`、`lib/sessions.js`）**：线上最近 15 封需求里有 9 封是宿主注入或模型自己的草稿。新增过滤：Harness 重启续跑提示、`<goal_round>` / `<goal_complete>` 目标循环注入、「You are repeating the exact same tool call」告警、「时间线 · 工作控制」通知；`isMetaDraft()`（命中 ≥2 个扩写草稿标记才判为草稿，避免误杀真需求）；`isLowSignal()` 挡掉裸路径 / 裸链接 / 裸会话 id。斜杠命令仍归 `command`。
- **board.json 长期 3.1MB、10 个残留 tmp 约 30MB、494 张监督单里 96 张永远关不掉（`lib/core.js`、`lib/store.js`、`lib/index.js`）**：归档加一档「噪声终态卡」——`auto_cleanup*` 取消的卡 1 天即可归档（原来 7 天阈值对最近一周产生的 278 张噪声卡等于永不归档）；新增 `pruneOversight()` 自动关闭已不可能被处理的孤儿单（绑定任务已终态/不存在，或指派角色已不在组织里）并把关闭满 3 天的单搬进 `oversight-archive.jsonl`，dryRun 只读不落盘；`store.sweepStaleTmpFiles()` 在启动时清掉超过 30 分钟的 `board.json.*.tmp`。
- **回归与版本**：新增 `tests/v280-upgrade.test.mjs`（9 项），路由 28 → 29、log-labels 64 → 67、版本号同步至 2.8.0；全量 391/391 通过。

## [2.7.2] - 2026-12-25

### Fixed

- **已完成展开区条目被压成空白细条（`lib/client.js`）**：`.ab-done-item` 改为 `flex:0 0 auto;box-sizing:border-box;min-height:46px`，在 `max-height:38vh` 的纵向滚动区内不再参与压缩；每条保持 44–48px 正文行，显示箭头、卡片 ID · 标题与负责人/组织。
- **回归与版本**：`tests/done-collapse.test.mjs` 补充非收缩、外框最小高度与正文滚动契约；`tests/client.test.mjs` 补充 24 条已完成卡真实 React 渲染断言（24 个独立条目、全部标题可见）；版本同步至 2.7.2。

## [2.7.1] - 2026-12-25

### Fixed

- **组织页部门/职位区被压扁（`lib/client.js`）**：新增 `.ab-org-tree` / `.ab-org-oversight` / `.ab-org-order`，组织页只保留根 `.ab-panel` 为滚动容器；部门/职位区按自然高度参与外层滚动，不再使用内层 `ab-panel`、`maxHeight:280px` 与独立滚动条，矮视口下不会只剩上下 padding。
- **技术负责人等组织节点从表中消失（`lib/client.js`）**：新增纯展示模型 `buildOrgRows(roster)`，组织表改为遍历全部职位，按「组织职位 / 部门/组 / 常驻 Agent 类 / 接受类型或职责 / 负载或监督单 / 状态」展示 5 个组织节点与 3 类常驻 Agent。管理岗显示「管理岗」及监督单负载，人工根显示「人工节点（不创建 Agent）」，不再标成红色「不可派发」；派单岗仍显示在制/容量与进度条，缺失字段降级显示。
- **回归与版本**：`tests/client.test.mjs` 新增真实 lean 汇总展示模型、缺失字段/未归属/超载降级与组织页真实渲染/CSS 契约测试；版本同步至 2.7.1。

## [2.7.0] - 2026-12-25

### Changed

- **组织定稿精简版（`lib/org-templates.js`、`lib/roster.js`）**：唯一模板 `lean`，2 个一级部门（技术中心、综合行政部）、2 个二级组（技术组、行政前台组）、5 个组织节点（含人工根 `gm`）与 3 类常驻 Agent（`tech-lead`、`tech-engineer`、`admin-frontdesk`）。删除旧 enterprise（27 部门 / 131 职位）与 simple（6 部门 / 21 职位）模板及旧 `enterprise.*` 管理岗。
- **派单入口合并**：仅 `tech-engineer`（14 席，接受 code/doc/research/design/ops）与 `admin-frontdesk`（6 席，接受 admin）可接交付卡；`tech-lead` / `admin-head` 只负责终审与巡查，`gm` 为人工根节点。`ingest.KINDS` 新增 `admin`，行政/后勤/前台等关键词归行政；无匹配角色返回 `null` 并留在队列，不再硬塞第一个启用角色。
- **旧数据迁移与隔离**：插件启动或调用 `migrateRosterFile` 时把旧 `roster.json` 备份为 `roster.json.pre-v2*.bak` 并规范化成 lean；旧五 lane id 仅作读取迁移别名，不再进入组织或可派单列表；`apply_template` 旧 `enterprise`/`simple` 仅作兼容入口并统一收敛为 `lean`，未知模板抛 `INVALID_TEMPLATE`。
- **测试与文档**：更新 Core、工具、看板客户端与各回归测试至新组织，新增 `tests/roster-migration.test.mjs`；README、架构说明与 Router 提示词同步定稿组织。版本号三处同步至 2.7.0。

## [2.5.0] - 2026-12-24

### Added

- **角色与组织归属**：`addTask` / `ingestRequest` 建卡前解析角色与部门，写入 `roleId / roleName / organizationId / organizationName` 快照；未知、停用或未挂部门的角色抛 `OWNERSHIP_REQUIRED` 且不落半张卡。卡片在待处理、进行中、待自查及各阶段常显角色、组织标签。
- **部门维护**：`butler_roster` 新增 `create_department` / `rename_department` / `delete_department`，组织页支持新增、改名、删除部门与按部门新增职位。仅空部门（无启用职位）可删，停用后可删，历史卡保留归属快照。
- **拆解上限**：新增 `max_cards_per_request`（默认 20，范围 1–20，`settings` 路由与工具均可读写）；枚举需求不再静默截断，超出上限整封抛 `TOO_MANY_CARDS`，不改 board、不丢需求。

### Changed

- **自动删除物理落地**：待处理需求到期清理改为从 `requests.jsonl` 主台账删除并同步移除 open 镜像；关闭 `auto_delete_pending_requests` 只停清理。
- **已完成收起**：`auto_cancel_on_done` 默认开启时已完成泳道收成顶部 46px 矮条（点击展开），单卡 44–48px 可展开详情；关闭后完整展示且刷新保持；状态仍为 done，不删档。
- **版本同步**：`package.json`、`lib/config.js`、`lib/architecture.js` 升至 2.5.0。

### Tests

- 新增 `tests/organization-ownership.test.mjs`：归属快照、非法角色零落卡、枚举全保留与超限回滚、部门增改删、设置持久化、已完成收起 UI 契约。

## [2.4.0] — 2026-12-24

### Added

- **权力上移：终审与巡查由直接上游管理者执行（`lib/oversight.js`、`lib/core.js`、`lib/executor.js`）**：`butler_submit_artifact` 不再自动通过，每次提交生成绑定直接上游管理者的 `review` 监督单，由宿主在独立 `manager-*` 会话执行。只有绑定会话可通过 `butler_manager_review` 终审；硬闸门未过或可机判规则为零只能打回/上报；打回必须带 `feedback` 并自动重派原执行角色。新增 `butler_manager_escalate`、超期自动升级与升级到人工的收口链路。
- **巡查处置单（`lib/core.js`、`lib/routes.js`）**：`runPatrol`/`watchdog` 发现经稳定指纹去重后归口给任务执行者或职能的直接上游，管理者用 `butler_manager_patrol` 执行 `nudge` / 仅一次 `extend` / 条件受控的 `reclaim` / 子树内 `adjust_capacity ±1` / `resolve`（需复查问题消失）/ `escalate`。新增 `GET|POST /dsh-agent-butler/api/oversight` 与 `butler_patrol` 只读查看；Router 的 `butler_reclaim_stale` 调用返回 `ROUTER_NOT_PATROL`。
- **组织扩编与模板（`lib/org-templates.js`、`lib/roster.js`）**：默认 `enterprise` 模板提供 27 个部门、131 个职位（含五条兼容交付产线）；`simple` 模板提供 6 个部门、21 个职位。管理职位不占交付容量，只有启用且可派单的执行职位接卡；`butler_roster` 支持 `parent_id` / `department_id` / `duties` / `oversight_capacity` / `dispatchable` 与 `action:'apply_template'`。
- **界面与测试**：组织页展示部门/职位树与负载；待自查/巡查页展示监督单、绑定管理者与处置动作。工具测试覆盖 30 个工具规格、提交→管理者打回→自动重派→再提交→管理者通过全流程；新增权力归属与注册回归。

### Changed

- **Router 不再拥有终审权（`lib/tools.js`、`lib/config.js`）**：`butler_review_task` 保留旧参数规格但调用即抛 `ROUTER_NOT_REVIEWER`；`butler_submit_artifact` 返回 `reviewAssignment`，不再自动批准或关闭。Router 系统提示词改为只拆分派、只读查看 watchdog/patrol、如实报告卡点。
- **版本同步**：`package.json`、`lib/config.js PACKAGE_VERSION`、`lib/architecture.js` 均同步至 2.4.0，health 版本断言随之更新。

### Added（前序积压清理，随 2.4.0 发布）

- **积压巡查（`lib/backlog.js`、`lib/core.js`、`lib/index.js`）**：启动 15 秒后首扫，此后每 60 秒全量扫描主台账全部 `open` 需求。同会话有未终态工作时自动拆解并派发；无工作时标记待清理，首次命中起固定 5 分钟（不开放配置）后置为 `ignored`，期间出现工作则转为派发并撤销标记。已有同源任务卡时只补齐需求状态，不重复建卡或派发。关闭自动拆解派发时暂停处理且不重置截止时间。
- **收件箱跨进程写锁与原子状态写入（`lib/requests.js`）**：新增 `requests.jsonl.lock`（过期/死进程锁可回收、同进程嵌套重入）、`updateRequest/updateRequests` 均在锁内重读并原子写回；open 热点镜像增加主台账签名校验，失效时回读主台账，避免并发清理、手动拆解和新需求入箱互相覆盖。
- **可观测日志（`lib/backlog.js`、`lib/log-labels.js`）**：每轮记 `backlog_scan_completed`，有清理时记 `request_cleanup_completed`（时间、数量、需求编号），复用已建卡记 `request_reconciled`，单条失败与锁冲突记 `request_auto_failed` 并继续本轮；补齐四类中文标签。
- **测试与文档**：新增 `tests/backlog.test.mjs`（10 项），补充客户端入口与日志词表回归，更新本文件与 `README.md` 的操作/验证说明。

### Changed

- **界面入口去重（`lib/client.js`、`server/kanban-standalone.html`）**：删除重复的「自动派发」设置勾选框，只保留「自动拆解派发」。修正该开关的保存路径为插件自己的 `${API}/settings`，保存后显示明确的开启/关闭提示并刷新；关闭时后台巡查暂停拆卡与清理，保留积压信件等人工处理。
- **手动拆解同源需求（`lib/core.js`）**：`ingestRequest` 统一走收件箱锁；若上次已建卡但未收尾，只补状态并复用原卡，不再产生重复任务。

### Fixed

- 修复「自动拆解派发」勾选无响应：旧前端把设置 POST 到宿主根路径 `/settings`，未命中插件路由。

## [2.3.2] - 2026-12-16

- 发布维护：升级版本，同步健康检查/架构版本常量，修复发布包枚举并补齐校验；功能逻辑不变。
- English: Release maintenance: version bump, synchronized health-check and architecture version constants, fixed archive enumeration and added verification; no functional changes.

## [2.3.1] — 2026-12-14

这一版只修一件事：**收件箱满 200 行后，所有新需求同号 `r-201`**。`butler_ingest_request` 拿到的 `request_id` 因此可能指向另一条需求，`butler_ignore_request` 关掉的也可能是别人那条——「先关掉再拆」的收尾动作会把仍在待办的真实需求一并关掉。

### Fixed

- **需求编号回绕（`lib/requests.js`）**：`appendRequest()` 原先用 `rows.length + 1` 生成序号，而 `readRequests()` 只保留 `MAX_KEEP`（200）条；收件箱一满，序号就恒等于 201，整箱需求同号。改为 `nextSeq(rows)`：取现有最大序号 +1，再以 `while (taken.has(...)) seq += 1` 跳过已占用；历史遗留的重号不会让新编号再次撞上。
- **`tests/requests.test.mjs`**：新增「收件箱饱和后编号仍然唯一」回归——写入 `MAX_KEEP` 条后追加两条，断言两条新 id 互不相同、且都不落在既有 id 集合里。

### Added

- **`tools/repair-request-ids.mjs`**：一次性现场修复工具。默认 dry-run，只列出重号分组与将被改写的 id；`--apply` 才写盘，写前 `copyFileSync` 备份为 `<file>.bak-<ISO>`；`--no-junk` 只修编号不动内容。
  - 重号处理：保留首次出现的 id，后续重复按**当前最大序号 +1** 递增重编（不回收已用过的号，`repairedAt` 留痕）。
  - 噪音判定 `looksLikeNoise()` 命中三类运行期回显——`Agent <name> sent a message: 【dsh-Agent-Butler 派活】…`、`You are repeating the exact same tool call`、`Repeated tool call detected`——统一置为 `ignored` 并写 `reason`，避免它们一直占住 open 计数。
- 本次现场修复结果（留档）：200 行由「全部 `r-201`」修成 **200 个唯一 id**（`r-202`…`r-214` 按文件顺序递增重编），9 条噪音置 `ignored`，收件箱 open 由 12 降到 2（剩下的两条是真实待办）。

### Changed

- 版本号 2.3.0 → 2.3.1：`package.json`、`lib/config.js` 的 `PACKAGE_VERSION`（即 `/api/health` 报的值）、`lib/architecture.js` 的 `plugin.version` 三处同步；`tests/core.test.mjs` 的 health 版本断言随之更新，`tests/architecture.test.mjs` 会继续守住 `plugin.version === pkg.version`。

## [2.3.0] — 2026-11-28

这一版把「架构」从一张只能看的图，变成**可复用的交付物**：契约成文、生成器可跑、Web 面板与独立看板共用同一套纯函数布局；
并补上版本同步——架构页此前已合入，但版本号仍停在 2.2.1。本版 HTTP 面共 **26 条路由**（含新增的 `GET /dsh-agent-butler/api/architecture`）。

### Added

- **`docs/TREE_VIEW.md`**：`dsh.plugin-tree/1` 契约全文。节点字段 `id / title / kind / status / note / file / items / children / deps[{to,label}]` 的语义与约束（层级 ≤3、id 全局唯一、deps 必须指向存在的节点、title ≤40 字）、三层语义（插件 → 模块 → 功能项）、`layoutTree` 布局规则（竖向三层、父居子中、父子实线贝塞尔、跨层依赖虚线 + path 三角箭头、折叠 +N、缩放 0.4~1.6）、新插件接入四步、`--check` / `--json` 用法与错误码全集。
- **`tools/arch-spec.mjs`**：零依赖 spec 骨架生成器。读 `package.json`、扫 `lib/ server/ docs/ tests/` 产出可直接粘贴的树；`--check` 复用 `lib/architecture.js` 的 `normalizeTree`，叠加 `VERSION_DRIFT` 与「每个 `file` 路径真实存在」两项，任何漂移逐条打印 `code · path · message` 并 exit 1，无漂移 exit 0；`--json` 输出机器可读结果。
- **独立看板「架构」页签**：`server/kanban-standalone.html` 新增 `data-view="arch"` 页签与 `#arch` 容器，按需拉 `GET /api/architecture`（不进 3 秒轮询），布局/连线/折叠/缩放规则与 Web 面板一致，只使用既有 CSS 变量，不引入 CDN 或新色值。

### Changed

- 版本号 2.2.1 → 2.3.0：`package.json`、`lib/config.js` 的 `PACKAGE_VERSION`（即 `/api/health`）、`lib/architecture.js` 的 `plugin.version` 三处同步；`tests/core.test.mjs` 的 health 版本断言随之更新。
- `docs/ARCHITECTURE.md`：§1 拓扑补架构树说明并指向 `docs/TREE_VIEW.md`；§8 HTTP 表补 `GET /api/architecture`，Client 半记录 `layoutTree` 等纯函数。
- `README.md`：新增「架构树状图（v2.3.0）」小节与 `arch-spec` 用法；目录树补 `lib/architecture.js`、`docs/TREE_VIEW.md`、`tools/arch-spec.mjs`。

## [2.2.1] — 2026-11-28

2.2.0 修通了「宿主允许访问 agents/subagents」，重启后也确实注册了 26 个工具、执行层自报可用；
但生产上第一张真卡（`t-128`）派发时又撞上第二层故障，所以这一版只做一件事：**把派活消息真的送进执行体**。

### Fixed

- **P0-1 第二层：派活消息送不进去（`ASSIGN_FAILED`）**。2.2.0 用
  `agents.create()` 造会话、再 `subagents.sendMessage()` 投首条消息，生产返回
  `subagent "worker-t-128-zlzfj6" has no supported continuation state and cannot be resumed; choose a different target`
  ——`agents.create()` 造出来的是**没有 continuation state 的裸 agent**，宿主拒绝投递。
  改为优先走 `ctx.subagents.startActivation()`：一次调用同时建会话并投递首条 prompt，
  且必须落到带 `prepareContinuable()` 的本地 provider（本机默认注册 `spawn` / `fork`）。
  - provider 名不硬编码：`pickWorkerProvider()` 先看配置 `workerProvider`，再按
    `['spawn','fork','local','default']` 依次问 `subagents.getProvider()`，只挑真实注册过的；
  - 返回的 `activation.dispose()` 直接接进 P1-1 的销毁通道（`#disposeWorker`），
    所以回收 / 驳回 / 取消时能真的拆掉执行体，而不是只断链；
  - 失败分类不再一律降级：只有 `UNSUPPORTED_CAPABILITY`（宿主走不了本地 backend）
    才回退老的 `create + sendMessage`；`UNAUTHORIZED`（父会话不是 live agent）、
    `PROVIDER_CHANGED` 等如实报 `SPAWN_FAILED`，卡片回 `queue` + 退避 + 阻断，
    不走「假装派发成功」的降级路径；
  - `executorCapabilities()` 增加 `canActivate`，并把 `canCreate` / `canSend` 按新通道重算，
    工具回执与 `/api/executor` 不再误报「能建会话但投不了消息」。
- **`tests/hardening.test.mjs` 补三条回归**：`startActivation` 一步到位（断言不再调用
  `agents.create`、provider 名来自真实注册表、`childId === workerSession`）；没有
  `startActivation` 的老宿主仍走 `create + sendMessage`（向后兼容）；`startActivation`
  抛 `UNAUTHORIZED` 时卡片回 `queue` 且写 `retryNotBefore`，不静默降级。

## [2.2.0] — 2026-11-28

这一版不是加功能，是**修一次生产事故的根因**。审查报告（`dsh-agent-butler插件审查报告.docx`）核对了 22 个 lib 模块、`.dsh-butler` 运行数据与 5 张界面截图，结论是：记账层扎实，但 v2.1.0 的核心卖点「隔离执行体」在生产上 **37 次申请、0 次成功**，而且回收机制把这个失败放大成「派发 → 失败 → 回收 → 重派」的无限抖动环（同一批卡每 30 分钟循环一次，共 30 次）。

### Fixed

- **P0-1 执行层从未启动（兼容性）**：`lib/index.js` 只声明了 `inject: ['tools']`，而 `lib/executor.js` 要访问 `ctx.agents` / `ctx.subagents`，宿主因此在属性访问处抛 `cannot get property "agents" without inject`，`core.js` 记成 `SPAWN_THREW`。修法有三层：
  1. `inject` 补齐为字符串数组 `['tools', 'agents']`——两服务都是 DSH 核心，恒存在。**不能**写成对象形式 `{ required, optional }`：本机 cordis 的 `Inject.resolve()` 只认数组或 `Inject` 实例，对象会被解析成空 map，插件 fiber 永不进入 `apply()`（工具、journal、systemPrompt 全部静默消失，见同版本 `Fixed` 第 2 条）；`subagents` 也不写进声明，由 `ctx.get('subagents')` 读取，缺它就降级为「能建会话但投不了派活消息」；
  2. 新增 `executor.serviceOf(ctx, name)`：优先 `ctx.get(name)`（Cordis 官方 optional 访问，不需要 inject 声明），再回退属性访问——旧宿主与单元测试里的普通对象都还能用；
  3. `apply()` 里用 `ctx.inject(['agents','subagents'], scope => core.useHost(scope))` 把**已登记房间的子 ctx** 交给 core，并在 `apply complete` 之前打一行 `executor ready: available=… canCreate=… canSend=… live=n/max reason=…` 自检日志。执行层不可用时，看板顶部显示「执行层不可用：<reason>」，不再静默记账派发。
- **P0-1 回归（v2.2.0 自伤，已修）**：第一版 2.2.0 把 `inject` 写成 `{ required: ['tools'], optional: ['agents','subagents'] }`，本机 cordis 的 `Inject.resolve()` 只认字符串数组或 `Inject` 实例，普通对象被解析成空 map → 插件 fiber **永不进入 `apply()`**，重启后 26 个 `butler_*` 工具、journal 与 systemPrompt 段全部静默消失（不报错）。用裸 cordis 探针复现：`['tools']` → apply 正常执行；`{required, optional}` → apply 永不执行。已改回 `['tools','agents']`，并在 `tests/index.test.mjs` 加 `Array.isArray` 断言防回归。顺带发现同机 `dsh-blender-amx` 用同样的对象形式，其 15 个 `blender_*` 工具长期未注册。
- **执行层自检日志时序（v2.2.0 收尾修正）**：`executor ready:` 原先在 `apply()` 尾部同步打印，早于 `ctx.inject(['agents','subagents'], …)` 回调里的 `core.useHost(scope)`，于是生产 journal 先出现 `available=false reason=宿主没有 subagents.sendMessage`、几十毫秒后才出现 `available=true`（09:02:30.546Z / 09:02:31.839Z 实证）。现在自检移进动态注入回调（`executor ready (after inject): …`），`apply()` 尾部只在「旧宿主 / 注入失败」时补一行 `executor ready (no dynamic inject): …`，日志不再自相矛盾。
- **P0-2 回收 → 重派抖动环**：`#spawnForTask` 失败后卡片原先留在 `work` 继续计租约，30 分钟后必被 sweep 回收并立刻按原 worker 重派。
  - 失败码 `NO_AGENTS_SERVICE` / `SPAWN_FAILED` / `SPAWN_THREW` / `ASSIGN_FAILED` 现在**直接把卡还给 `queue`**，清 workerId / lease / workerSession 并释放文件锁，不留空转租约；
  - 第一次失败写 `retryNotBefore`（5 分钟退避），第二次连续失败写 `spawnBlocked` / `spawnBlockedAt`，自动重派一律停手（`SPAWN_BLOCKED`），巡查以 error 级上报；
  - `butler_dispatch_task{force:true}` 是人工解除入口（面板上的「强制重派」按钮）。force 只清阻断标记，不清失败计数——宿主没修好时这一次失败会立刻重新阻断，而不是让用户连点两次；
  - `WORKER_CAP` / `DISABLED` / `NO_HOST` 不算失败：卡留在 `work`，只写 note（这两种情况本来就没有执行体可销毁）。
- **P1-1 执行体只断链不销毁**：回收、驳回重做、审查通过、取消四条路径现在都会 `dispose()` 旧执行体（`workerHandles` 里的 `AgentHandle.dispose`，缺失时退回 `agents.get(id).dispose/close`，仍没有则 journal `worker_dispose_skipped`）。并发上限改为只统计**仍被 board 认领**的会话，孤儿不再永久占用 `maxLiveWorkers`。
- **P1-2 文件锁镜像泄漏**：`pruneLocks()` 原先只删 board 内存条目，`.locks/*.lock` 越积越多（生产已积 20 个）。现在传 `store` 时同步 unlink 过期镜像，并清理 `.locks/` 里不再被 board 引用的孤儿文件；旧的 `pruneLocks(board, at)` 纯函数调用方式保留。
- **P1-3 心跳没有归属校验**：任何会话都能给任意卡续租。`heartbeat()` 现在解析调用者（显式 `worker_session`/`agent_id` → `agents.currentInitiator()` → `human`），与卡上的 `workerSession` 不一致即抛 `NOT_LEASE_OWNER`；面板手动续租以 `human:true` 显式放行并记入 `leaseHeartbeatBy`。
- **P2-7 独立看板 XSS**：`server/kanban-standalone.html` 三处 `innerHTML` 拼接 `error.message` 改为 `textContent`。
- **ETag 永远对不上的两个根因**（报告未点名，是本次加 304 测试时才暴露的）：`readBoard()` 在文件不存在时给空板生成新的 `updatedAt`，`readRoster()` 在 roster 未落盘时同样如此——响应体每次都变。现在两者在「没有文件」时返回 `null` 时间戳。

### Added

- `core.executorStatus()` 与 `GET /dsh-agent-butler/api/executor`：如实报告 `available / canCreate / canSend / spawnWorkers / liveWorkers / orphans / reason`。
- `core.archiveTasks({olderThanDays=7, dryRun, limit})` 与 `POST /dsh-agent-butler/api/archive`：终态卡片搬进 `board-archive.jsonl`（每行一条），从热板移除；`health()` 同时报告 `boardSize`（字节 / 卡片数 / history 条数）。
- journal 轮转：单文件超 5 MB（`JOURNAL_MAX_BYTES`）即改名为 `journal-<时间戳>.jsonl`，只保留最近 5 份；`readJournal()` 跨轮转文件倒读，`limit` 语义不变。
- `GET /api/board` 支持弱 ETag（`W/"…"`）与 `if-none-match` → `304`；前端轮询命中 304 时不再重渲染。
- 可选访问控制：设置环境变量 `DSH_BUTLER_TOKEN` 后，所有 `/dsh-agent-butler/api/*` 请求必须带 `x-butler-token` 头或 `?token=`，否则 `401 UNAUTHORIZED`。**默认不启用**（未设变量时行为不变）。
- 巡查新增 `spawn_blocked`（error）与 `retry_backoff`（info）两类 finding，都带可执行的 hint。
- 事件词表 32 → 37：`worker_disposed` / `worker_dispose_failed` / `worker_dispose_skipped` / `task_spawn_blocked` / `board_archived`。
- 卡片新字段：`spawnFailCount` / `spawnBlocked` / `spawnBlockedAt` / `retryNotBefore` / `workerSpawnNote` / `leaseHeartbeatBy`。
- `tests/hardening.test.mjs`（11 个用例）：严格 Proxy 宿主上的 inject 回归、抖动环抑制、退避、心跳归属、锁镜像清理、journal 轮转、归档、ETag/304、token 401；夹具统一清理临时目录。

### Changed

- `butler_dispatch_task` 增 `force`；`butler_heartbeat` 增 `worker_session` / `human`（`required` 仍是 `task_id`，老调用不受影响）。
- `/api/heartbeat` 默认以人身份续租（面板点击），`?human=0` 可关。
- 看板 UI：执行层横幅、`执行体阻断 ×N` 徽标与「强制重派」按钮、退避剩余时间、续租人展示；日志时间统一本地格式、hover 给出 ISO；「粘贴」兜底通道从「巡查」页移到收件箱页顶部；角色页「负载」只算在制/队列，完成与取消单独列示。
- `lib/requests.js` 已有 `MAX_KEEP=200` / `MAX_TEXT=4000` 上限（约 ≤800 KB），**不做轮转**，请求历史仍是原文（审计价值高于空间）。

## [Unreleased]

### 变更

- **品牌统一更名为 `dsh-Agent-Butler`**（严格大小写与连字符）：文档、看板文案、面板标题、侧边栏与主座位标签（`ctx.slots.register({ label })`）、路由系统提示、插件唤醒通知前缀（`【dsh-Agent-Butler …`）以及 `ctx.set('dshAgentButler')` 服务键全部改用新名称。
- **兼容旧归档**：`lib/ingest.js` 新增并导出 `LEGACY_SELF_NOTICE_PREFIX = '【Agent Butler'`，`NOTICE_PATTERNS` 同时保留新旧两个前缀，`shouldCapture` / `classify` 改走 `isSelfNotice()`，避免 `butler_scan_sessions` 把历史会话里的旧通知重新当成用户需求；新增对应单元测试（228 → 229）。
- **不改动的外部契约**：npm 包名 `@local/dsh-agent-butler`、插件 id `dsh-agent-butler`、HTTP 路由 `/dsh-agent-butler/*`、Client 槽位与命名空间、状态目录 `.dsh-butler/`、工具名 `butler_*`、systemPrompt 段名 `agent-butler:*`、版本号 `2.1.0`。这些是已安装环境与 profile 依赖的稳定标识，改名会让现有安装失效，详见 README「命名约定」。
- `package.json` 的 `description`、`icon.svg` 的 `aria-label`、`locale/zh.json` 与 `locale/en.json` 的 `meta.title` 一并换成新品牌名。
- **历史运行数据不重写**：profile 下的 `.dsh-butler/board.json`（历史卡片描述）、`.dsh-butler/requests.jsonl`（用户原话需求）、`.dsh-butler/demo/butler-ready.md`（Router 侧一次性写入的演示工件，仓库内无生成器）保持原样——它们记录的是用户原话与历史运行结果，改名会篡改记录本身。

## [2.1.0] — 2026-11-27

用户点名的差距是两句原话式的判断：**「Worker 不再是隔离执行体」**（派活只是向既有会话发消息，历史还在一起）与 **「调度可靠性不在同一个量级」**（卡进了 `work` 就能躺几个小时，没人知道那边是否还活着）。

v2.1.0 只补这一件事的两半：**派出去的活真的开了一个干净的执行体，而且那个执行体必须持续证明自己还在。** 不讲新话术，改的是「卡在 work」这件事的定义。

### Added

- `lib/executor.js`（执行层）：`spawnWorker()` 用 `ctx.agents.create` 申请一个 **新** 会话 `worker-<taskId>-<rand>`，它的上下文从零开始，第一条消息只装目标 + 验收标准 + 目标文件 + 工作目录 + 工作方式（`assignmentText()` 刻意不接收任何历史参数）；投递用 `ctx.subagents.sendMessage`，20 秒超时（`ASSIGN_TIMEOUT_MS`）。返回结构永远是值不抛错：`{ok, code, reason, delivered, liveWorkers}`。并发执行体默认上限 3（`DEFAULT_MAX_LIVE_WORKERS`）。
- `lib/lease.js`（租约，纯函数 + 注入 `now`）：`startLease` / `heartbeatLease` / `leaseExpired` / `expiredLeases`，默认 30 分钟，夹在 5–1440（`MIN/MAX_LEASE_MINUTES`）。派发时写 `task.lease`（`lib/core.js:404`）。
- `lib/mandate.js`（授权范围）：`buildMandate` / `assertMandate`，把「这张卡能碰哪些文件」固化在卡上。空 scope 语义是 **没声明范围**，此时标 `scoped: false` 而不是假装有边界。越界在 **派发** 时硬拒（`OUTSIDE_MANDATE`），在 **提交** 时只留痕（`mandateViolation`）——工件是交付物，常常不在这张卡声明要改的那几个文件里，硬拦会把「交不了货」变成新的卡点。
- `butler_heartbeat{task_id}`：续租。Worker 长任务期间自己续，不续就被回收。
- `butler_reclaim_stale{dry_run?, redispatch?}`：把过期租约的卡释放文件锁、回到 `queue`（可选按原 worker 重派）。这是「巡查只报」与「续跑真的动手」的分界线 ⇒ 工具 24 → 26。
- `GET|POST /dsh-agent-butler/api/heartbeat` 与 `/api/reclaim` ⇒ 路由 21 → 23。
- `settings.spawnWorkers`（默认 `true`）、`settings.maxLiveWorkers`（默认 3）、`settings.leaseMinutes`（默认 30）；`butler_settings` 同时接受 snake_case 与 camelCase。
- 巡查新增 finding `lease_expired`：与 `stalled` 的区别是 **有没有明确声明**——租约过期说明持有人承诺续租却没续，不是「也许还在想」。
- 事件词表 27 → 32（`lease_heartbeat` / `lease_reclaimed` / `lease_reclaim_failed` / `lock_released` / `worker_released`）。
- 卡片新字段：`mandate` / `lease` / `workerSession` / `workerSpawnError` / `workerAssignError`。

### Changed

- `dispatchTask()` 收缩为 **同步记账**（改状态、拿锁、写 mandate 与租约）；申请执行体拆到 `dispatchTaskSpawned()`（`#spawnForTask`）。分开的理由写在代码注释里：申请会话慢且异步，而「卡在 work」必须永远同步成功——执行体申请失败只写回卡上，不回滚已经拿到的锁。
- `butler_dispatch_task` 增 `spawn`（`false` = 只记账）与 `scope` 参数，工具描述改成说明「只喂任务本身，绝不复制对话历史」。
- 执行体不可用时不再假装派发成功：`NO_AGENTS_SERVICE` / `SPAWN_FAILED` / `ASSIGN_FAILED` / `WORKER_CAP` / `DISABLED` 五种 code 如实写进卡片的 `workerSpawnError` / `workerAssignError` 与 journal。

### Fixed

- 超过并发上限时不再静默排队：回 `WORKER_CAP` 并说明「活着几个、上限几个」，卡留在 `work` 等下一次续跑。
- 回收过期租约时连带释放该卡持有的文件锁，否则一次崩溃会让文件被永久占用。

### Tests

- 228 个单元测试（+10）：新增 `tests/execution.test.mjs` 10 条（隔离执行体的 sessionId 形状、派活消息不含历史、上限、投递失败降级、租约边界与续租、授权范围越界、回收释放锁）。
- `tools/smoke.mjs` v2.1.0 段：`OUTSIDE_MANDATE` 越界被拒、`src/` 内的文件可派发且写入租约、心跳把到期时间后推、过期租约被 reclaim 回 `queue`。

## [未排期] backlog

v2.1.0 之后，`work` 道上的 14 张卡（t-023…t-036）里只有执行层那三张真的落了地；其余是 **还没做** 的需求，内容迁移到这里，卡已作废，避免「板子说有 13 个前端在做活」这种假状态。2.2.0 已消化其中一项（HTTP 访问控制，见上），其余仍在排队。

- **Router 的角色匹配决策**（原 t-023）：`butler_roles` 把「这条活该给谁」完全交给模型判断。考虑给 `ingest.classify()` 之外再补一层可复核的匹配记录（为什么给了这个角色），而不是只留一句回执。
- ~~**HTTP 路由访问控制**（原 t-027）~~：2.2.0 已做——设 `DSH_BUTLER_TOKEN` 后所有 API 需带 token，未设则维持原行为。仍需补「仅本机来源」的默认收紧。
- **摘要脱敏与来源标注**（原 t-028）：`butler_digest` 可能把同工作区其它会话的内容带进摘要，需要 redact + 标注来源。
- **审计轮转**（原 t-029）：journal 已按 5 MB 轮转（2.2.0），`requests.jsonl` 仍有 200 条上限但无日期索引。
- **状态 stale 标记**（原 t-030）：宿主异常退出会留下错误的 `running`，需要启动时按 pid/时间戳修正。
- **工具描述瘦身**（原 t-031）：26 个工具的描述都进每个会话的上下文，管家以外的会话用不到。
- **派活回执**（原 t-032）：现在只表示「送达」，不表示「做完」，建议加一张「我派出去的活」列表。
- **批量派活与模板**（原 t-033）：一次多派 + 复用验收模板。
- **强化 dryRun**（原 t-034）：目前只有 `reclaim` 支持，其余应输出「预演结果」而不只是解析参数。
- **Fast_Path 漏了裸「继续」**（原 t-035）：一次以「继续」开头的消息仍被建成卡并派给前端——`isChitchat()` 的判定拿不到纯指令文本（标题里带上了会话 id 前缀）。应在捕获阶段就剥掉会话元信息再判。

## [2.0.0] — 2026-11-26

用户给了一份 JSON 架构说明（`DeepSeek Super-agent 双层架构`，Team_Size 20），并选择「按这份架构改造插件」：Router 只接话分派、Worker 上下文隔离、新增 Watchdog 巡查层、组织铺到 20 席。

### Added

- `lib/watchdog.js`（纯函数、零依赖）：`scanWatchdog()` 报 `stalled` / `no_worker` / `dispatch_failed` / `gate_failed` / `inbox_backlog` / `role_overloaded` / `too_many_sessions` / `team_size` / `error_burst`，每条带 `hint`；**只报不改**。
- `butler_watchdog{stale_minutes?}`（只读）与 `butler_rules{action:'list'|'set'}`（在线改规矩）⇒ 工具 22 → 24。
- `GET|POST /api/watchdog`（GET 扫描、POST 改规则并回最新巡查）⇒ 路由 20 → 21。
- 面板与独立看板新增「巡查」页：统计卡 + findings 列表 + 在线改规矩（卡住阈值 / 临时规范）。
- `settings.staleMinutes`（默认 45，夹在 5–1440）与 `settings.routerPromptExtra`（≤4000 字）：后者自动接在 `# Runtime rules (Watchdog, v2.0.0)` 之后，下一次组装提示词即生效。
- `lib/index.js` 每 10 分钟 sweep 一次（首次延迟 90 秒），error 级写 `watchdog_finding`；新增动态上下文 `agent-butler:watchdog`（只报 error，warn 不进常驻提示）。
- `lib/ingest.js` 增 `classify()` / `isChitchat()`：Fast_Path 把寒暄、感谢、单字确认、emoji、裸「继续」挡在收件箱外，回执 `reason:'chitchat'`。

### Changed

- `DEFAULT_ROLES` 容量按 20 席重排（frontend 6 / backend 5 / docs 3 / research 3 / review 3）。
- `ROUTER_PROMPT` 新增 `# Your lane (v2.0.0)`：Fast path 一句话回完、Slow path 按交付物边界拆票、不自己动手做活、对外回复 ≤100 字、看到巡查行先清再做新活、超载用 `butler_roster` 而不是默默排队。
- `agent-butler:router` 提示段改为函数形态，支持运行时追加 Watchdog 规则。
- `lib/log-labels.js` 词表 25 → 27（`watchdog_finding` / `rules_updated`），`settings_updated` 不再把未传的开关显示成「关」。

### Fixed

- `classify()` 误引 `lib/sessions.js` 才有的 `NOISE_PATTERNS`（`node --check` 不报，运行时会 `ReferenceError`）⇒ 改用 ingest 内的 `IDLE_INSTRUCTION_PATTERNS`。
- 巡查页误用 `stat()`，而 Panel 里的辅助函数是 `statCard()`（`ReferenceError: stat is not defined`）。

### Tests

- 218 个单元测试（+14）：`tests/watchdog.test.mjs` 12 条（含用真实锁冲突造出 `dispatch_failed`）、`ingest` Fast_Path 3 条、`routes` 的 `/api/watchdog`。
- `tools/smoke.mjs` 74 项断言：干净板子不硬凑 finding、躺 3 小时的卡被报 `stalled`（阈值 600 分钟不报）、在线改阈值 45 → 25 立即生效、组织容量合计 20 且不报 `team_size`。

## [1.9.0] — 2026-11-26

用户原话：「QQ机器人的需求不用走收件箱，直接给用户出内容」。

### Added

- `lib/ingest.js` 增 `imSourceOf(message)` 与 `IM_RPC_PREFIXES`（`qq-` / `im-` / `wechat-` / `telegram-` …）：认 `source.rpcId` 判断这条话是不是聊天机器人投进来的；`shouldCapture` 直接挡掉。
- `lib/sessions.js` 增 `isImWorkspace()`：`--…-.dsh-im--` 工作区整条跳过，普通工作区里带 `qq-` rpcId 的 `user/message` 也逐条剔除；`extractRequirements` / `scanSessions` 都支持 `includeIm`。
- 新设置 `captureIm`（默认 `false`）：`butler_settings{capture_im}`、`POST /api/settings {"capture_im":…}`、`GET /api/settings` 均可读写；`butler_settings` 回执多一行「QQ/IM 需求：不进收件箱（机器人自己答）」。
- 组织页（插件面板 + 独立看板）各加一行说明，解释为什么 QQ 的消息不在收件箱里。

### Changed

- `captureRequest` 对 IM 消息回 `reason: 'im-direct'`（区别于普通 `filtered`），且**不写台账**；打开 `captureIm` 后才按普通需求处理。

### Tests

- 204 个单元测试（+6）：`ingest`（qq/wechat/telegram 挡掉、`wake-fresh` 不误杀）、`sessions`（IM 工作区跳过、混合工作区里按消息剔除）、`core`（`im-direct` 且台账零留痕、打开后才收）、`settings`（默认 false、不牵连其它开关）、`routes`（读写 `capture_im`）。
- `tools/smoke.mjs` 65 项断言（+1）：`v1.9.0 QQ/IM 需求默认不进收件箱（reason=im-direct，打开后才收）`。

## [1.8.0] — 2026-11-26

用户原话：「这个派发改为自动派发，识别什么部门，就派发给什么部门」。`butler_add_task` 建完卡即判断类型并派给对应部门，`queue` 里不再需要人点「派发」。

### Added

- **建卡即自动派人**：`addTask` 在拿锁之后调用 `#autoDispatchCard`，用 `ingest.analyze` 判出种类（code/doc/research/design/ops），从 `roster.json` 里挑对应角色直接 `dispatchTask`；回执写「已自动派发给 前端（frontend）（识别为代码活）」。必须在锁外调用——`dispatchTask` 自己会再拿一次看板锁，锁内调用会等自己超时。
- `settings.autoDispatch`（默认 `true`）与 `butler_settings{auto_dispatch}`，组织页第三个勾选框（面板 + 独立看板）。与 `autoIngest` 正交：一个管「需求 → 卡」，一个管「卡 → 角色」。
- 日志词表新增 `task_auto_dispatched` / `task_auto_dispatch_failed`（23 → 25 类）；`settings_updated` 的文案改为同时反映三个开关。
- 工具测试 4 条、路由测试 2 条、core 测试 3 条覆盖：按类型选角色、开关关掉后停在 `queue`、撞锁失败留痕不丢卡、回执文案。

### Changed

- `butler_add_task` 的回执重写：成功写派给了哪个部门 + 种类 + 锁定文件；开关关掉写「自动派发已关闭」；失败写「自动派发失败：CODE · 原因（卡片仍在待处理，可手动派发）」。
- `ingestRequest` 不再自己循环 `dispatchTask`，改为读每张卡的 `autoDispatch` 结果翻译成 `dispatched`，避免同一张卡被派两次。
- 面板与独立看板的 `queue` 卡改为「自动派发中… / 自动派发失败」文本 + 「手动派发 / 重新派发」次按钮，卡上直接显示失败原因。
- `detectKind` 增加位置决胜：同分时取关键词出现更早的那一类。中文需求动词通常在句首，「调研同类插件的组织编排做法」是调研活，句尾提到的「插件」只是对象。

### Fixed

- `addTask` 在自动派发失败时返回的是建卡瞬间的快照，`autoDispatchError` 还没钉上去，调用方看到「`status: queue` 且没有失败原因」；改为只要真的尝试过派发就重读一次卡。
- `/api/settings` 增加 `auto_dispatch` / `autoDispatch` 两个独立分支（否则面板改这个开关会得到空 patch）。

### Tests

- 198 个单元测试全绿；smoke 四段全绿，新增 v1.8.0 小节（文档活 → `docs`、关掉后停在 `queue`、撞锁失败留痕且卡还在）。

## [1.7.0] — 2026-11-26

用户原话：「没有收集已经在工作的需求任务与已经开始执行的任务。就算收集了也没有自动拆解派发发给那五个角色」。

### Added
- **需求自动拆解派发**：`autoIngest` 默认开启。`butler_capture_request` / 事件捕获 / `butler_scan_sessions` 挖到的需求，入箱后立即建卡并派给角色（`target: 'role'`），回执直接写「已入箱 → 自动拆卡 N 张，已派发 N 张（frontend）」。
- **在制任务也被收集**：`scanSessions({ activeHours: 12 })` 对最近跑过的会话额外取「最后一句有效需求」，候选标 `inProgress`、收件箱行显示「进行中」药丸。理由：开场那句之外，中间那些「继续/改成这样」是执行细节，但会话还在跑时最后那句就是此刻真正在做的活。
- `butler_settings{auto_ingest}` 与组织页第二个勾选框（面板 + 独立看板），可关掉自动、回退人工拆解。
- 事件词表新增 `request_auto_ingested` / `request_auto_failed`（21 → 23 类）。

### Changed
- **派发优先级反转**：`ingestRequest` 由「`sessionId` 优先」改为「角色优先」——原来等于把卡派回会话自己，等于没分工；`sessionId` 改为只做来源追溯。
- `butler_capture_request` 回执三态重写（自动成功 / 自动失败 / 去重），并把 `open` 改成**自动拆卡之后**重新统计的待拆解数。

### Fixed
- `captureRequest` 回执里的 `open` 用的是 `appendRequest` 的台账总条数、且在自动拆卡之前取的，导致「刚被消费掉」还说「待拆解 1 条」（`tests/tools.test.mjs` 抓到的）。
- `/api/settings` 的 patch 用 `else if` 串联，只传 `auto_ingest` 时得到空 patch、写请求被静默当成只读；改为四个独立 `if`。

### Tests
- 192 个单元测试全绿；smoke 四段全绿，新增 v1.7.0 断言（自动拆卡 + 派角色 + 收件箱清零 + 路由 `/api/capture` 自动链路）。
- 三条既有用例改为先 `setSettings({ autoIngest:false })` 走手动链路（它们测的本来就是手动路径），另加一条专门的自动链路用例。

## [1.6.0] — 2026-11-26

用户要求（原文）：**「需求任务做完，不要堵任务，。完成后要自动取消哦」**。`approve` 通过后卡片默认立刻归档，不再占泳道。

### Added

- `butler_settings{auto_cancel_on_done?}`（第 22 个工具）：读/改「完成即关闭」，省略参数即只读。
- `GET|POST /dsh-agent-butler/api/settings`（第 20 条路由）：`{auto_cancel_on_done: boolean}`，GET 只读、POST 修改。
- `core.settings()` / `core.setSettings(patch)`；`health()` 与 `boardSnapshot()` 都带上 `settings`，面板与独立看板才能画开关。
- `lib/settings.js`：独立 `settings.json`（tmp+rename 原子写、坏 JSON 回落默认、只改传进来的字段），与 `board.json` 抢锁无关。
- 面板「组织」页底部与独立看板的组织视图都加了同一个开关：勾掉即恢复「通过后停在已完成」。
- 日志词表新增 `task_auto_cancelled`（完成即收桌）与 `settings_updated`（改设置），共 21 类。
- 测试：新增 `tests/settings.test.mjs`（8 条：默认值、独立文件、原子写、坏 JSON 回落、部分更新、journal、health/snapshot 透出）+ core/tools/routes 各一组自动关闭用例；用例 179 → 191。

### Changed

- `butler_review_task`：`approve` 默认把卡片改为 `cancelled` + `autoClosed: true`，回执写「通过并关闭 … 不再占泳道」；传 `keep_open: true` 才停在 `done`。新增参数 `keep_open`，描述同步改写。
- `boardSnapshot().projects[].stats.done` 含归档卡，另给 `archived` 计数；`collectResults()` 的 `stats.done` 同样含归档卡，`results` 仍返回这些卡——**approve 之后立刻收结果不会丢**。
- `TRANSITIONS.done` 从 `[]` 改为 `['cancelled']`，并导出 `ARCHIVE_TRANSITIONS`；`cancelled` 仍没有出边，归档卡不能回到 `queue/work`。
- 路由里「同路径 GET/POST」的三个 handler（roster / settings / scan）在没有 `req.method` 时按「带没带 body」判断，避免写操作被静默降级成只读。

### Fixed

- `boardSnapshot` 一直没有透出 `settings`（只有 `health` 有）：面板开关读不到值会永远显示未勾选。
- `stats.done` 原先把归档卡算成 0，用户会在面板上看到「已完成 0」却明明做完了。
- **面板整块空白**（用户反馈「怎么刷不出来了，卡了？」）：组织页那个勾选框把 `style` 写成了字符串（`style: 'display:flex;…'`），真实 React 只接受对象，渲染期直接抛错、slot 被清空，而假 React 的测试收字符串所以没红。已改为对象写法，并把「字符串 style / 空对象子节点 / 非法组件类型」三条列成渲染冒烟的硬断言（`problemsIn()`），这类错误以后不会再悄悄溜过测试。
- 面板新增错误边界（`PanelBoundary` + `ButlerPanel`）：再遇到渲染期异常时不会整块变白，而是显示「dsh-Agent-Butler 面板渲染出错」+ 堆栈 + 「数据没丢，可用 `/dsh-agent-butler/kanban` 打开」。

## [1.5.0] — 2026-11-26

用户要求（原文）：**「1）收集过来的需求加上一个时间标准，什么时候提的需求。是早上，中午，还是晚上。2）收件箱里的需求改为识别用户正在开始哪个会话。在分配执行那个会话的需求任务。3）其中要加强自查自检。」**

### Added

- `lib/requests.js` 新增 `timeOfDay()`（本地八段：凌晨/早上/上午/中午/下午/傍晚/晚上/深夜）与 `decorateRequest()`（派生 `timeLabel` / `isCurrentSession` / `sessionLabel`，**不落盘**，老台账不用迁移）。
- 卡片的 `sessionId` / `sessionTitle` / `createdLabel`：需求来自哪个会话就记在该卡上。
- `butler_self_check{task_id*}`（第 21 个工具）+ `GET /api/selfcheck`：六项清单（验收 / 可机判规则 / 派发 / 目标文件 / 工件 / 闸门），只读，回「自查通过」或点名缺项。
- 面板与独立看板：收件箱行显示时段与会话药丸（当前会话高亮），卡片上多一个「自查」按钮就地展开清单。

### Changed

- `butler_ingest_request{auto_dispatch}` 的 worker 选择改为 **原会话优先**（`sessionId` → 建议角色 → 角色池兜底），`dispatched` 每条带 `target: 'session' | 'role'`：用户在哪条会话说的事，就在哪条会话推进。
- `/api/ingest` 透传 `session_id` / `session_title` 覆盖。
- `lib/config.js` 的 Router 段新增三条（approve 前先自查、需求带时段与会话、派回原会话）。
- 测试：新增 `tests/timeline.test.mjs`（11 条）；用例 168 → 179。

## [1.4.1] — 2026-11-26

用户要求（原文）：**「看板应该改为收件箱名字」**。

### Changed

- 面板页签 `看板` → `收件箱`，标题 `dsh-Agent-Butler 任务板` → `dsh-Agent-Butler 收件箱`；独立看板的 `<title>` / `<h1>` / 页签同步。
- 测试：新增一条契约用例，断言页签里不再有「看板」字面量且独立看板标题已改；用例 167 → 168。

## [1.4.0] — 2026-11-26

用户要求（原文）：**「希望增加一个可以查看任意角色（前端、后端、文档、硏究、验收）在工作工程中的思考与执行形况、单一正在插件上新增一个类似图3一样的角色工作面板」**。这一版加了「角色」页签：任选一个部门角色，看它在制什么、闸门战绩如何、想过什么、交了什么工件。

### Added

- `butler_role_panel{role*, limit?}`（第 20 个工具）：只读汇总某角色的卡、闸门战绩、旁路日志统计、合并时间线、工件列表。
- `core.rolePanel({ roleId, limit })`：按 `id` 或中文名定位角色，合并 `journal.jsonl`（宿主事件，经 `describeEntry` 翻译）与 `sidechannel/`（Worker 过程日志）为一条倒序时间线；未知角色抛 `ROLE_NOT_FOUND` 并附候选列表。
- `GET /dsh-agent-butler/api/role?role=&limit=`（第 18 条路由）。
- 面板新增「角色」页签：五张统计卡 + 负载条 + 执行中/待自查/已完成分组 + 思考与执行时间线 + 产出工件；独立看板同步。
- 测试：`tests/client.test.mjs` 增加**真渲染冒烟**（假 React + 按序号存 state，空数据与满数据各渲染一遍），`tests/core.test.mjs` / `tests/routes.test.mjs` 覆盖面板口径与错误码；用例 162 → 167。

### Fixed

- 「拆解并派发」按钮在深色主题下是一个没有文字的蓝块：`solid-primary` 的 `background: brand` 与 `color: bg-base` 撞成同一层。改用 `primary`（品牌色描边 + 常规文字色）。
- 独立看板里组织视图的占比条一直没有样式（`.bar` 只写了结构没写 CSS，条根本画不出来），补上 `.bar/.bar i/.bar.over`。
- 挖掘质量：助手口吻（「我为您制作了以下三种图表」）、整篇文档粘贴（代码围栏或 ≥40% 结构行）、空泛续做（「继续处理剩余待处理任务」）不再被当成需求入箱——它们分别产生过 r-009（2949 字助手输出）、r-010（"Document End. HARNESS…"）、r-011。
- 词表新增 `worker_log`（旁路日志在角色时间线里的类型），漂移守护测试因此没有例外。

### Notes

- 角色面板是**只读**的：它不派发、不改卡。调整分工仍然走 `butler_roster`，审查仍然走 `butler_review_task`。
- 面板视觉仍需在真实 GUI 里刷新确认；`tests/client.test.mjs` 只证明「能加载、能注册、能渲染不抛异常、只用主题变量」，不证明好看。

## [1.3.0] — 2026-11-26

用户要求（原文）：**「手动粘贴需求，应该改为。用户在dsh上开启新的会话，或原本项目的会话中，自动检测并搜索需求。举例比如参考这个会话 session-8da2ca7b-f526-48e8-a150-f94c93e4270c」**。这一版把手动粘贴从主位撤下，改成主动读 DSH 的会话存档去挖需求。

### Added

- **跨会话挖掘**：`lib/sessions.js`（零依赖、只读）。DSH 会话文件是**多帧 zstd 顺序拼接**，`zlib.zstdDecompressSync()` 只解第一帧，因此先按 zstd 块头做结构扫描取精确帧边界，再逐帧解压、按行解析；撕裂末帧只报告不抛错。
- **需求抽取**：从 `user/message` 记录取文本，用 `turn/start` 切段且**一轮只取开场那句**（追问属执行细节）；过滤宿主注入文本（`Current runtime context…`、`<system-reminder>`、后台任务完成通知…）、寒暄与纯确认话术；同文去重。
- **`butler_scan_sessions`**（18 → 19 个工具）：`{max_sessions, hours, workspace, min_chars, persist, limit}`，默认入箱、**永久去重**（`dedupeWindowMs: Infinity`），回执给出「扫描 N 个会话 · 候选 N 条 · 新入箱 N 条」以及每个会话抽到几条。
- **自动扫描**：`lib/index.js` 启动后延迟 4 秒、6 小时内最多一次地扫「最近 8 个会话」，结果写 `.dsh-butler/scan.json`；所有失败都被吞掉并记日志，不会拦住插件加载。
- **`GET|POST /api/scan`**（16 → 17 条路由）：GET 只预览（`persist:false`），POST 落盘。
- **来源可追**：需求台账新增 `sessionId` / `sessionTitle`，面板与独立看板都显示「来源会话《标题》」，会话挖掘来的需求点进卡片还能靠 `sourceRequestId` 追回。
- **测试**：新增 `tests/sessions.test.mjs`（15 个，含多帧边界、撕裂帧、注入文本过滤、一轮一句、损坏会话不拖垮整次扫描）；总量 **147 → 162**。

### Changed

- 面板主位按钮：`手动粘贴需求` → **`扫描历史会话`**，粘贴降级为次级的「粘贴」开关。
- 需求收件箱副标题改为「来自你的对话与历史会话」。
- 版本号 `1.2.0 → 1.3.0`。

### Notes

- 挖掘是**只读**的：不动会话文件、不写 `board.json`、不拿看板锁。
- `lib/sessions.js` 的帧扫描逻辑照抄自 DSH 自身的 `@deepseek-ai/dsh-session-persistence-jsonl`（只读块头，不解压），因此格式升级时要一起看。
- 会话存档可能很大（实测 74 个会话 108.6MB），所以默认只扫最近 8 个、单文件上限 48MB。

## [1.2.0] — 2026-11-26

用户要求（原文）：**「这个插件中的新建任务卡，应该改为。自动识别检测 DSH 当前用户所提交的执行需求，提升 DSH 的工作效率以及组织架构，结构调整的能力。而不是新建任务卡」**。所以这一版删掉了手动建卡入口，改成「需求自动入箱 → 预计算 → 一键拆解派发 + 组织表」。

### Added

- **需求自动摄取**：`lib/requests.js` 维护 `.dsh-butler/requests.jsonl`（`r-001` 递增、10 分钟同文去重、4000 字符裁剪、保留最近 200 条、不拿看板锁）。`lib/index.js` 在 `ctx.effect` 内订阅宿主事件 `agent/inbox/inserted`，把用户消息写进台账。
- **结构化预计算**：`lib/ingest.js`（纯函数，0 import）判定 `code/doc/research/design/ops`、提取文件路径、生成 DSL 验收标准、按标号/分号拆解子任务、给出建议角色。类型判定在关键词打分之后**再用文件扩展名加权**（提到 `src/hero.jsx` 就判 `code`）。
- **组织表**：`lib/roster.js` 五个默认角色（前端/后端/文档/研究/验收），带 `kinds` 与 `capacity`；`selectRole` 顺序为「能力集越小越优先 → 越空闲越优先」，并按 `work+review` 计在制负载。
- **5 个新工具**：`butler_capture_request`（兜底手动入箱，独立 MCP 形态下没有宿主事件时的唯一入口）、`butler_open_requests`、`butler_ingest_request{request_id, auto_dispatch}`、`butler_ignore_request`、`butler_roster{action:'list'|'set'}`（13 → 18）。`auto_dispatch` 把「建卡 + 派发」合成一步，锁冲突只记失败不回滚建卡。
- **5 条新 HTTP 路由**（11 → 16）：`GET /api/requests`、`POST /api/capture`（兜底手填）、`POST /api/ingest`、`POST /api/ignore`、`GET|POST /api/roster`（同路径按 method 分流）。
- **动态提示**：`systemPrompt.context({name:'agent-butler:requests', order:59})` 在有未拆解需求时注入一行提示，清空后自动消失——Router 不需要轮询。
- **事件词表**：`lib/log-labels.js` 单一维护 17 类事件的中文标签/`detail`/`severity`，`/api/logs` 由宿主补齐字段后再下发，浏览器不再自己拼类型名。
- **测试**：新增 `tests/{ingest,requests,roster,log-labels}.test.mjs`，`tools.test.mjs`/`routes.test.mjs`/`core.test.mjs`/`client.test.mjs` 同步扩写；总量 **73 → 138**，`tools/smoke.mjs` 55 项断言四段全绿。

### Changed

- **面板重做**：删除「＋ 新建任务卡」与提交表单，改为「需求收件箱（自动侦测）」＋「待拆解 N」药丸；新增「组织」标签页（角色/接受类型/负载/占比/状态）；手动建卡降级为折叠的「手动粘贴需求（兜底）」。
- **布局修复**：截图里泳道与日志之间约 500px 空白，根因是 `.ab-lanes{align-items:start;overflow:auto}` 让容器撑高而泳道停留在 `min-height`。改为 `align-items:stretch` + `.ab-lane{overflow:hidden}` + `.ab-lane-body{flex:1;overflow:auto}`，`tests/client.test.mjs` 断言这条 CSS 契约。
- **日志可读性**：连续同类同任务事件折叠成 `×N`（`plugin_log` 一秒五条曾把 `task_added` 淹掉），并显示人话标签与 detail。
- `lib/core.js` 契约统一：`plan.role` 恒为**角色 id 字符串**，角色详情另放 `plan.roleDetail`，`plan.roleName` 为名字（此前同一字段在不同路径下时而是对象时而是字符串）。
- 版本号 `1.1.0 → 1.2.0`（`package.json`、`lib/config.js` 的 `PACKAGE_VERSION`），Route 提示词补 5 条 v1.2.0 规则。

### Fixed

开发期由新增测试暴露并修掉的 10 个真实缺陷（不是风格问题）：

1. `PATH_RE` 把 `js` 排在 `jsx` 前，`src/hero.jsx` 被截成 `src/hero.js`，`file:` 规则指向不存在的路径。
2. `suggestAcceptance` 返回数组，流进 `addTask → gates` 被 `String()` 拼成逗号分隔的单行，规则全部失效。
3. `textOf('裸字符串')` 返回空串。
4. `analyze()` 返回 `subtasks` 而非 `cards`，调用方按 `cards` 取值拿到 `undefined`。
5. 枚举行正则阈值 `{6,}` 让「1. 做登录页」这类短行漏判。
6. 锚点取整句（「请帮我加上暗黑模式开关」），`require:` 几乎不可能命中 → 新增填充词剥离。
7. `design` 关键词过窄，「渐变动效背景」被判成 `code`。
8. 只看措辞会让「给 src/hero.jsx 加暗黑模式开关」判成 `design` → 引入扩展名加权。
9. `selectRole` 只比空闲度，声明全部能力的 `review` 抢走所有活 → 改为专职优先。
10. `docs/ARCHITECTURE.md` 的 journal 词表含 4 个从未实现的类型（`resource_locked`/`resource_unlocked`/`locks_released`/`force_approved`），与实际代码漂移 → 修正并由测试守护。

实机接线阶段又补了两处：

11. `butler_ingest_request` 的回执只写「建卡 N 张」，不写派发结果，`auto_dispatch:true` 时调用方无法从回执判断卡片进没进 `work`（只能等下一次轮询）→ 回执补「已派发 N 张（t-002→frontend）」/「未派发 N 张（原因）」，并由 `tests/tools.test.mjs` 断言。
12. 插件热重载后 `webServer` 拒绝重复 exact 路由，16 条全部注册失败但日志只写 `registered 0/16`，看不出是「旧实例还占着路径」→ 失败原因归类，全部为 `duplicate exact route` 时额外记一条明确提示：重启 DSH 才能统一路由，期间 `/api/*` 可能由旧版本应答。
13. 宿主把机器文本当 `role: 'user'` 投进 inbox，实测「background job … finished」被当成需求入箱（r-002/r-003 就是这么来的）→ 新增 `isHarnessNotice()`：按签名排除压缩摘要、时间戳采样、计划模式切换、后台任务完成、system-reminder、技能目录、中断提示，以及同时命中多个上下文标记的大段注入块；用户自己在句子里提到这些词仍照收（有测试）。

### Notes

- 需求摄取依赖宿主事件 `agent/inbox/inserted`；若宿主未提供该事件，插件降级为「只接受手动粘贴」，并在日志里说明原因，不假装已捕获。
- 自噬防护是硬要求：插件自己发出的 `【dsh-Agent-Butler …` 通知绝不能再被捕获，否则会形成自我派发的死循环。删掉这行过滤会让 `tests/requests.test.mjs` 变红（已实测）。
- 组织表只是**建议**：`selectRole` 给的是推荐 Worker 名，不代表真实工位；容量超限不会阻止派发，只会在面板标「超载」。

## [1.1.0] — 2026-11-26

补齐 v1.0.0 遗留的四件事：Router 无法取消卡片、用户打回后 Router 不知情、面板只「写得出来」却无法验证、以及「订阅直通」只有说法没有实现。

### Added

- **`butler_cancel_task{ task_id, reason? }`**：Router 终于能取消卡片（`cancelled` 并释放该任务持有的锁）。此前只有 UI 和 HTTP 路由能取消，工具集里没有对应入口。仅用于需求作废 / 重复卡 / 误派发，返工请走 `butler_review_task{status:"reject"}`。
- **打回收件箱（`lib/inbox.js` + `lib/wake.js`）**：用户在面板点「打回重做」时，意见写入 `.dsh-butler/inbox.jsonl`，插件尝试用 `subagents.sendMessage` 唤醒 Router（5 秒超时，尽力而为）；唤醒失败按 `NO_SUBAGENTS` / `NO_ROUTER_SESSION` / `ROUTER_NOT_ATTACHED` / `SEND_FAILED` 如实降级并写 journal，绝不 500。兜底：动态 `systemPrompt.context` 行，Router 下一轮必然看到「有 N 条打回意见待处理」。
- **`butler_ack_feedback{ task_id }`**：处理完提醒后关闭收件箱条目。
- **旁路日志（`lib/sidechannel.js`）**：`butler_log_event` 把编译重试/工具日志写进 `.dsh-butler/sidechannel/<task>.jsonl`，回执只有 `{ok, ref, bytes}`（实测 108 字节），正文不回传；`butler_worker_logs` 按需回读。`collectResults` / `boardSnapshot` 新增 `sidechannel:{events, chars, estTokens}`（`chars/4` 粗估）——**只给可核对字符数，不宣称任何百分比**。
- **两套看板徽标**：面板与独立看板都显示「待处理驳回 N」「旁路 N 条 · 已隔离 M 字符」。
- **两个新 HTTP 路由**：`GET /api/inbox`、`POST /api/ack`（共 11 条）。
- **`tests/client.test.mjs`**：在 Node 里跑 loader 包装，验证 `id` / `inject` / `apply` / 两个座位注册 / 样式注入与移除 / 无字面色值 / 无 `document.body`。
- 工具总数 9 → 13；测试 73 → 88；冒烟四段新增取消、旁路回执字节数、收件箱计数、MCP 13 工具断言。

### Changed

- `health()` / `boardSnapshot()` / `collectResults()` 增加 `version`、`inbox`、`sidechannel` 字段。
- `reviewTask` 仅在 `reviewer === 'ui'` 时写收件箱（Router 自己的驳回它已经知道，不必再提醒自己）。
- 任一 `butler_*` 工具被调用时都会记住驱动它的会话 id（`.dsh-butler/router.json`），供后续唤醒使用。

### Notes

- 唤醒是**尽力而为**：目标会话已关闭、跨树、或 5 秒超时都会失败；失败不影响看板写入，只是退回到「下一轮提示词可见」。
- 旁路统计的 `estTokens` 是 `chars / 4` 的粗估；v1.0.0 文档里「节省 37%」的说法从未在本项目中测量过，v1.1.0 起不再复述该数字。

## [1.0.0] — 2026-11-26

首个可用版本。目标是把单会话的高昂 Token 消耗，转化为「上下文隔离 + 按需路由 + 落盘引用」的本地协作网络。

### Added

**原生 DSH 插件（主形态）**
- Bundle 清单：`package.json`（`dsh.bundle.patch` + `dsh.client.platform=web`）、`cordis.patch.yml`、`icon.svg`、`locale/{zh,en}.json`。
- 9 个 `butler_*` 工具（`lib/tools.js`），全部通过 `ctx.tools.register()` 在 `ctx.effect` 内注册，`isConcurrencySafe` 按读写语义区分。
- Router System Prompt 段（`lib/config.js` → `ROUTER_PROMPT`），以 `ctx.systemPrompt.section({ order: 55 })` 注入主会话。
- Host HTTP 路由（`lib/routes.js`）：`/dsh-agent-butler/api/{health,board,tasks,logs,add_task,dispatch,review,cancel}` 与 `/dsh-agent-butler/kanban`。
- Client 看板面板（`lib/client.js`）：`sidebar.panellist` 图标入口 + `main` 中央面板，四泳道、行内派发、行内「打回重做」、Worker 分屏日志、3 秒轮询。

**本地优先存储（零数据库）**
- `<root>/.dsh-butler/board.json` 单文件状态，`tmp + rename` 原子写。
- `board.lock` 跨进程互斥（`wx` 创建、5 s 超时、10 s 判陈旧）。
- `.locks/<sha1>.lock` 作为逻辑资源锁的物理镜像，便于 `ls` 直观看锁。
- `artifacts/<project>/<artId>.<ext>` 工件库，`sha256` + 字节数落索引。
- `journal.jsonl` 追加式事件流，可按 `taskId` / `workerId` / `projectId` 回放。

**状态机与硬闸门**
- `queue → work → review → done`，`review --reject--> queue`（驳回必须带反馈，`attempt+1`），任意非终态可 `cancelled`。
- 非法跃迁抛 `ILLEGAL_TRANSITION`，不会静默写坏看板。
- 验收标准 DSL：`require:` / `forbid:` / `regex:` / `json:` / `min_bytes:` / `max_bytes:` / `file:`，零规则时明确回「需人工语义审查」而不是假通过。

**独立 MCP 服务（副形态）**
- `server/mcp-server.mjs`：`--transport stdio|http`，JSON-RPC 2.0，`initialize` / `tools/list` / `tools/call` / `ping`，HTTP 端另有 `GET /health`。
- 复用同一套 `ButlerCore`，与插件形态共享 `.dsh-butler/` 看板，两种入口不会打架。

**独立看板（副形态）**
- `server/kanban-standalone.html`：零依赖、零构建，含配置向导与一键自检，`prefers-color-scheme` 明暗自适应。

**质量保障**
- `tests/*.test.mjs`：73 个用例覆盖状态机、闸门 DSL、资源锁、存储原子性、核心编排、工具层与 HTTP 层。
- `tools/smoke.mjs`：四段端到端冒烟（核心 / Host 路由 / MCP 服务 / 产物一致性）。

### Fixed during development

- 工具层参数是 `snake_case`（`acceptance_criteria`、`task_id`），核心层是 `camelCase`，直接透传会让每次 `butler_add_task` 都以 `INVALID_ACCEPTANCE` 失败 → 新增 `fromSpec` 映射表统一转译。
- **HTTP 层踩了与上面同源的坑**：插件面板与独立看板都发 `snake_case`，而路由把 body 原样交给核心，导致网页上点「新建任务卡」「派发」「驳回」全部 400 —— 工具测试覆盖不到，靠端到端冒烟才暴露 → 导出 `toCoreArgs` 并让 9 个 mapper 同时兼容两种命名，HTTP 与工具层从此共用一套词汇表，并补 `tests/routes.test.mjs` 做回归。
- 任务 id 原按项目各自计数，多项目并存时 `t-001` 会撞车、`#locate()` 可能取错项目 → 改为看板级全局计数。
- `node --test tests/` 在 Node v24 会把目录当模块解析而报错 → 脚本改为 `node --test tests/*.test.mjs`。
- `submitArtifact` 的 `artUrl` 曾错误回退到 `selfCheckResult`；前端「取消」曾伪装成一次 reject 调用 → 分别修正为真实 `artUrl` 与独立 `POST /api/cancel`。

### Known limitations

- 看板面板轮询间隔固定 3 s，未接入 SSE/WebSocket 推送。
- 语义级验收（「代码是否优雅」）不做自动判定，只标为待人工审查。
- 跨机器协作未纳入本版本范围（工件引用为本地 `art://` 路径）。
