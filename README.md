# dsh-Agent-Butler（2.7.0）

> DeepSeek Harness 的 Router / Worker / 管理者协作插件：本地任务板、硬门禁验收、分权监督、组织架构与看板 UI。

## 功能说明

dsh-Agent-Butler 把「我派活」变成一个有状态的板子：Router 拆需求、建卡、派卡、汇总；Worker 在隔离执行体里干活并通过 `butler_submit_artifact` 交付；**待自查由执行者的直接上游管理者终审，巡查处置也由对应管理者执行**。插件注册 **30 个 `butler_*` 工具**，覆盖建卡、派发、续租、提交、自查、管理者终审与巡查处置、角色面板、需求收件箱。验收规则由确定性规则引擎执行，一行一条 `require:` / `forbid:` / `regex:` / `json:` / `min_bytes:` / `file:`，不靠肉眼；但机器闸门通过**不等于**任务通过，只是具备被上级批准的条件。

HTTP 面共 **28 处注册端点**（含 `GET /dsh-agent-butler/api/architecture`、`/api/oversight`）。2.3.0 的架构树契约 `docs/TREE_VIEW.md` 与生成器 `tools/arch-spec.mjs` 继续保留。

## 权力归属（2.4.0）

- **待自查 → 直接上游管理者**：`butler_submit_artifact` 只生成硬闸门结果，并把卡片与一条 `review` 监督单交给 `reviewerFor()` 找到的直接上游（沿汇报链取第一个承担 `review` 职责的启用职位）。管理者由宿主在独立会话中执行，只有监督单绑定的 `managerSession` 能用 `butler_manager_review` 通过或打回。
- **终审约束**：硬闸门未通过或可机判规则为零时，管理者只能打回或上报，不能通过；`reject` 必须填写 `feedback`，卡片退回队列并自动重派回原执行角色（`attempt+1`）。`approve` 仍遵守 `auto_cancel_on_done`，默认自动收桌。人工例外只在面板显式操作。
- **Router 不再终审或回收**：`butler_review_task` 调用返回 `ROUTER_NOT_REVIEWER`；`butler_reclaim_stale` 调用返回 `ROUTER_NOT_PATROL`。两者保留参数规格只用于兼容旧调用，不再改动任务或租约。Router 只读 `butler_watchdog` / `butler_patrol{action:'list'}` 并向人报告。
- **巡查 → 上游处置单**：巡查发现（超时、租约过期、超载、队列积压、执行层异常等）经去重指纹生成 `patrol` 处置单，指派给对象或职能的上游管理者。管理者用 `butler_manager_patrol` 执行 `nudge`、`extend`（仅一次且不超过租约时长）、`reclaim`（仅租约过期或执行体不存在）、`adjust_capacity`（仅本部门子树角色 ±1）、`resolve`（重新巡查确认问题消失后才可关闭）或 `escalate`（沿汇报链升级，到顶转人工）。超期未处理的监督单由 `escalateDueOversight` 自动升级。

## 组织架构（2.7.0 定稿精简版）

**默认且唯一模板是 `lean`**。旧的 27 部门 / 131 职位 enterprise 与 6 部门 simple 模板已删除；插件启动或调用 `migrateRosterFile` 时会把旧 `roster.json` 迁移为 lean，并把旧文件备份为 `roster.json.pre-v2*.bak`（已存在同名备份时带时间戳）。

```text
总经理/分管副总（gm，人工根节点）
├─ 技术中心 / 技术组
│  ├─ 技术负责人/技术总监（tech-lead，只终审与巡查）
│  └─ 技术工程师（tech-engineer，唯一技术交付入口）
└─ 综合行政部 / 行政前台组
   ├─ 行政负责人/行政经理（admin-head，只终审与巡查）
   └─ 行政前台（admin-frontdesk，唯一行政交付入口）
```

- **3 类常驻 Agent**：技术负责人 Agent（`tech-lead`）、技术工程师 Agent（`tech-engineer`）、行政前台 Agent（`admin-frontdesk`）。`gm` 是人工节点，不占常驻 Agent、不接交付卡。复杂任务由执行层临时建子 Agent，用完释放；不按每个职位建常驻 Agent。
- **唯一派单规则**：`code/doc/research/design/ops` 全部交给 `tech-engineer`（14 席，研发/开发/测试/运维/UI 由任务指定）；`admin` 交给 `admin-frontdesk`（6 席，行政/后勤/秘书/资产/前台合并）。没有匹配能力时返回空归属、卡片留在队列，不再硬塞给第一个角色。
- **职位族表**：技术中心含技术负责人/技术总监、技术工程师、测试运维工程师、UI/UX 设计师、技术项目协调/架构师（可由技术负责人兼任，不单设常驻）；综合行政部含行政负责人/行政经理、行政专员、前台/行政前台。职位族只用于描述职责，不等于常驻 Agent。
- **管理接口**：`butler_roster{action:'list'}` 查看部门/职位树与负载；`butler_roster{action:'set'}` 调整职位；`apply_template` 只产出 `lean`，旧 `enterprise`/`simple` 仅作兼容入口并同样收敛为 `lean`，未知模板抛 `INVALID_TEMPLATE`。`create_department` / `rename_department` / `delete_department` 仍可用，但有启用职位的部门不可删。
- **旧角色只会被迁移，不再展示**：`frontend/backend/docs/research/design` 映射为 `tech-engineer`，`ops` 映射为 `admin-frontdesk`；旧 27 部门已整体移除。被停用的旧职位只归档在历史文件里，不出现在 `departments` / `positions` / `roles`。

## 角色与组织归属（2.5.0）

- **建卡先归属**：`butler_add_task` 与 `butler_ingest_request` 在写卡前解析「角色 + 部门」；未知角色、已停用角色、未挂部门的角色直接抛 `OWNERSHIP_REQUIRED`，不留下半张卡。新卡写入 `roleId / roleName / organizationId / organizationName` 快照，界面在每个阶段常显「角色」「组织」两个标签。
- **枚举不截断**：`splitRequest()` 保留需求里的全部枚举项。`max_cards_per_request`（默认 20，范围 1–20）是唯一上限；超出时整封拒绝为 `TOO_MANY_CARDS`，不改 `board.json`、需求留在收件箱，由人缩小范围或分批拆解。
- **手动派发同样受约束**：`butler_dispatch_task` 接收 `workerId` 或显式 `roleId` 时都会解析部门归属，不合法即拒绝并说明原因；面板下拉改为提交选中的角色 id，而不是把整个角色对象塞进请求。

## 已完成泳道收起与自动清理（2.5.0）

- **收起不删档**：`auto_cancel_on_done` 默认开启时，已完成泳道在顶部收起为 **46px** 高的矮条（点击可展开临时查看）；展开后每条已完成卡也是 **44–48px** 的矮条，可点开详情。卡片状态仍是 `done`，不删除、不清空 `autoClosed` 记录；取消勾选后不再自动收起，改为完整展示已完成泳道，刷新或重新进入页面都保持该选择。
- **空间阈值**：收起态只占 46px，仅用于查看；完整泳道在展开后临时占用，不与待处理/进行中/待自查争夺主要视口。面板通过 CSS 与 `board.snapshot.settings.autoCancelOnDone` 驱动，不改工作表数据。
- **自动删除是真删**：`auto_delete_pending_requests` 开启时，到期且无在途工作的待处理需求从主台账 `requests.jsonl` 物理删除，并从 `requests-open.jsonl` 镜像同步移除；关闭后只停止清理，不影响自动拆解与派发。

## 安装方式

要求 **Node.js ≥ 20**，零运行时依赖、无需构建。三选一：

1. DSH 插件管理 →「安装本地路径」→ 选中本目录 → 重载插件并刷新页面；
2. 在 profile 的 `package.json` 加 `"@local/dsh-agent-butler": "link:<本目录>"`，并把 `dsh-agent-butler` 登记进 `dsh.profile.bundles`；
3. 把 `cordis.patch.yml` 里的 `insert` 行并进 profile 的 `cordis.patch.yml`。

## 使用方法

装好后先跑离线测试：

```bash
cd dsh-agent-butler
npm test
```

> 说明：`tools/smoke.mjs` 是早期版本的行为脚本，仍包含旧版「自动收桌为 cancelled」「Router 终审」等已废弃语义，不再作为当前版本的验收入口；以 `npm test` 与 `tools/arch-spec.mjs --check` 为准。

主流程：`butler_add_task`（写 `acceptance_criteria`）→ `butler_dispatch_task`（声明 `target_files` 与 `scope`）→ Worker 中途 `butler_heartbeat` 续租 → `butler_submit_artifact` → 生成待自查监督单 → 绑定的上游管理者 `butler_self_check` 后 `butler_manager_review`。

## 配置项说明

| 配置项 | 默认值 | 说明 |
| --- | --- | --- |
| `auto_cancel_on_done` | `true` | 完成后默认收起为 46px 矮条；关闭则完整展示已完成，不删档、不改状态 |
| `auto_ingest` | `true` | 需求进箱即拆卡；同时控制积压巡查 |
| `auto_dispatch` | `true` | 建卡后按类型自动派给对应角色 |
| `auto_delete_pending_requests` | `true` | 自动删除宽限期已满且无在途工作的待处理需求 |
| `capture_im` | `false` | 是否把 QQ/IM 聊天机器人的话收进收件箱 |
| `spawn_workers` | `true` | 派发时是否申请隔离执行体 |
| `max_live_workers` | `3` | 同时存活的执行体上限（0–10） |
| `lease_minutes` | `30` | 租约时长；到期未续租由巡查生成处置单，交上游管理者回收 |
| `stale_minutes` | `45` | 多久没有动作算卡住（5–1440），由 `butler_rules` 设置 |
| `max_cards_per_request` | `20` | 单封需求自动拆卡上限（1–20）；超出整封拒绝并留在收件箱 |

板面数据落盘在 `.dsh-butler/`：`roster.json`（组织树与容量）、`journal.jsonl`（派发/监督/验收流水）。所有开关都可用 `butler_settings` 现场读写，无需重启。

## 积压自动检测与清理

界面只保留一个「自动拆解派发」开关（`auto_ingest`），重复的「自动派发」入口已移除；后者是建卡后的自动派人，由 `auto_dispatch` 控制。该开关调用插件自己的 `/dsh-agent-butler/api/settings`，成功后有状态提示并刷新。

- **周期**：插件启动 15 秒后首扫，此后每 60 秒一次。每轮全量读取全部 `open` 信件，逐条在锁内重读判定，单条异常记录失败并继续其余信件。
- **有工作**：同一 `sessionId` 下有其他未终态任务时自动拆卡并按角色派发；已有同源任务卡时只补齐状态，不重复建卡/派发。
- **无工作**：先标记待清理并记下固定 5 分钟截止时间；期内出现工作则转为拆解派发并撤销标记；到期仍无工作才置为 `ignored`（`reason = auto_cleanup_no_session_work`）并留审计字段。
- **观测**：每轮记录 `backlog_scan_completed`、`request_cleanup_completed`、`request_reconciled`、`request_auto_failed` 等事件；面板「巡查」页显示中文摘要。

## 验证方式

1. `npm test`：覆盖任务全生命周期、终审归属与权限、打回重派、巡查处置动作、组织模板、路由与客户端渲染。
2. `node tools/arch-spec.mjs --check`：校验文档/版本漂移与文件存在性。
3. 打开面板「组织 / 待自查 / 巡查」页：组织页按部门展示职位树并支持新增/改名/删除部门及新增职位；卡片常显角色与组织；「已完成」默认只占顶部 46px，取消「完成即收起」后完整展示；提交工件后「待自查」出现绑定管理者的监督单；「巡查」页显示处置单及管理者动作。

## 版本与更新记录

- **2.9.4（2026-12-29）**：监督单「待人工 + 指派失败」的收口。①宿主工位满不再记成 `SPAWN_FAILED`，改记 `CAPACITY_WAIT` 并保留宿主原话，面板显示「宿主工位已满 · 等空位自动重试」；②交人工（`human`）但仍有责任角色的单，可一键「重试指派」拉回队列（`retry` 返回 `revived` 张数），定期补派不碰 human；③升级/交人工时把旧失败码搬进 history 再清空，不再把「已交人工」渲染成「指派失败」。三处版本号同步至 2.9.4。
- **2.9.3（2026-12-29）**：架构页接完（`feature:panel-tree` 从「计划中」转已实现）。①顶栏计数追加服务端 `stats` 的「工具 / 路由」，两边口径不一致时直接告警；②画布下方新增只读节点详情卡，列出 `note`、`items`、跨层 `deps`（依赖目标翻成标题），并可「折叠此支 / 展开此支」；③交互改为单击选中、双击折叠（原单击即折叠，详情永远出不来），选中节点高亮；④新增手动「刷新」。三处版本号同步至 2.9.3。
- **2.9.2（2026-12-29）**：只省模型上下文。①`butler_list_tasks` 默认分页 40 行 + 总数 + `offset` 锚点（旧版一次 563 张 → 81.8KB ≈ 27k token，现在 ≈1k），`limit:0` 可取全部；②30 个工具 schema 与参数说明压成短句，22,441B → 18,169B（每请求省 ≈1.4k token），工具数/参数名/枚举不变；③`butler_watchdog` 的 info 级发现折成一行条数（error/warn 仍逐条带提示）。三处版本号同步至 2.9.2。
- **2.9.1（2026-12-29）**：把六处「看着有、其实永远不生效」的缺陷收口。①`status='human'` 进监督单枚举，25 张交人工的单能被 prune 与面板正常识别；②`unassigned` 监督单按单指数退避（1/2/5/10/20/30 分钟封顶），成功清零，`retryOversight()` 返回 `skipped`；顺手修掉 `force:true` 因过滤写反而永远不试的真 bug；③卡片投影补 `gate.failed` / `failedRules`，巡查不再恒报「0 条规则失败」；④`error_burst` 改按 `severityOf(type)` 与失败码判级（journal 条目本就没有 `severity` 字段），终于会触发；⑤归档 jsonl 超 20MB 轮转为 `.1`（只留一代）；⑥超过 200 张卡的板子紧凑 JSON 落盘（3MB → 约 1.8MB），小板子保留缩进。三处版本号同步至 2.9.1。
- **2.9.0（2026-12-29）**：止血 + 瘦身。①「派发失败」的待处理卡不再被定时器静默删除（`autoDeleteFailedQueueTasks` 默认关，线上这些失败码几乎全是宿主环境问题）；②宿主真实子会话上限 6 不再被写死成 8，名额满改成回队列短退避 + 从宿主报错里学习真实上限，不再冻整角色；③续租同时刷新本卡的文件锁（旧版跑超 10 分钟锁就自然失效）；④自动拆卡不再把整句中文要求当 `require:` 硬闸门；⑤HTML 错误页不再抛 `Unexpected token '<'`；⑥`/api/poll` 载荷 2059KB → 380KB（终态卡只发列表行，点开按需 `GET /api/task`；已结监督单不再随轮询下发），14 个工具描述与 `ROUTER_PROMPT` 压缩。三处版本号同步至 2.9.0。
- **2.8.1（2026-12-29）**：冷启动对账——宿主重启会带走上一进程的全部 worker 会话，卡上却还留着 `workerSession` 和未到期租约（默认 30 分钟），这半小时面板写「Worker 作业中…」而没人回来交活。新增 `sweepOrphanWorkers()`：apply 时用 `host.pid` 判断换了进程才动手，把这类卡清掉会话/租约、回队列并写 60 秒 `retryNotBefore` 重派；同进程热重载与 `spawnBlocked` 的卡不动。
- **2.8.0（2026-12-28）**：工位已满的卡不再假装「执行中」，回队列等工位并由 sweep 补派；`autoClosed` 卡进入已完成泳道，泳道条数与顶部统计同口径；卡片长文本可「展开全文」（新增 `GET /api/task-text`）；收件箱过滤宿主重启/目标循环/重复调用告警/时间线通知与模型扩写草稿、裸路径与裸链接；归档加「噪声终态卡 1 天」一档、启动清残留 tmp、监督单孤儿收口与裁剪。
- **2.7.0（2026-12-25）**：组织收缩为精简定稿版 `lean`（2 部门 / 2 组 / 3 类常驻 Agent，`tech-engineer` + `admin-frontdesk` 接交付卡）；删除旧 enterprise/simple 模板；新增 `admin` 需求类型与行政关键词识别；旧 roster 自动迁移并备份为 `roster.json.pre-v2*.bak`；全部测试同步新组织。
- **2.5.0（2026-12-24）**：每张卡强制角色+部门归属并常显；需求枚举拆解不截断、单封上限可调且超限整封拒绝；自动删除改为物理删除；已完成泳道默认 46px 收起且可切回完整留档；新增部门/职位维护。
- **2.4.0（2026-12-24）**：终审与巡查处置权上移到直接上游管理者；新增独立管理会话、监督单、巡查处置单与升级链；新增企业（27 部门 / 131 职位）与简化版（6 部门 / 21 职位）组织模板；Router 的审批与租约回收工具停用；三处版本号同步至 2.4.0。
- **2.3.x**：架构树契约与独立看板「架构」页、需求编号修复、发布校验。
- **2.2.x**：隔离执行体与 Mandate/租约，spawn 失败回退队列并支持 `force` 重派。
- **2.1.0**：新增只读巡查层（`butler_watchdog`）与租约概念。
- 完整记录见 `CHANGELOG.md`；`docs/README.full.md` 是 2.3.x 以前的历史长文档，其中 Router 审批/回收的旧流程以本 README 与 2.4.0 变更记录为准。

<!-- sponsor-buttons:start -->
<p align="center"><strong>Set up sponsor button 设置赞助商按钮</strong></p>
<p align="center">
  <a href="docs/sponsor/wechat-pay.jpg"><img src="docs/sponsor/wechat-pay-button.png" alt="微信支付" width="180" height="180"></a>
  <a href="docs/sponsor/alipay.jpg"><img src="docs/sponsor/alipay-button.png" alt="支付宝" width="180" height="180"></a>
</p>
<!-- sponsor-buttons:end -->
