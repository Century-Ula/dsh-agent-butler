# 架构说明

本文说明 dsh-Agent-Butler 的实际实现：拓扑、状态机、交互时序、存储格式与并发模型。文档里的图与代码一一对应，改代码时请同步改这里。

---

## 0. 这个插件是什么 / 不是什么（v2.2.0 改写定位）

一句话：**它是一个「本地任务板 + 硬闸门 + 执行层」的三件套，不是一个会自己写代码的智能体。**

| 是 | 落点 | 不是什么 |
| --- | --- | --- |
| 记账与状态机 | `board.json` + `state-machine.js`（`queue → work → review → done/cancelled`） | 不是又一套 Agent 编排框架；它不开模型、不管重试策略，执行体由宿主提供 |
| 确定性验收 | `gates.js` 规则引擎（`require:` / `forbid:` / `regex:` / `json:` / `min_bytes:` / `file:`） | 不是代码评审员；语义判断留给绑定的直接上游管理者或人工 |
| 隔离执行体 | `executor.js`：`agents.create` 起 `worker-<taskId>`，第一条消息只装任务本身 | 不是上下文压缩器；它**拒绝接收历史**，而不是要求 Worker「忘掉」 |
| 有期限的占用 | `lease.js` + `butler_heartbeat` + 巡查处置单（管理者 `reclaim`） | 不是调度器；没有优先级队列、没有依赖图，超上限就老实等着 |
| 授权边界 | `mandate.js` + `target_files` 锁 | 不是沙箱；越界写文件靠 `scope` 拒绝 + 锁互斥，不做进程级隔离 |
| 工程透明度 | `journal.jsonl` / 旁路日志 / 巡查层 | 不是可观测平台；没有指标、没有 tracing 后端，只有 JSONL |

三条可复核的自证（想验证「它真的这么干」时跑这三条）：

```bash
grep -n "WORKER_ID_PREFIX\|assignmentText" lib/executor.js        # 隔离执行体：会话名形状 + 派活消息不含历史
grep -n "startLease\|expiredLeases" lib/core.js                   # 租约在派发时写入、过期能被枚举
grep -n "assertMandate" lib/core.js                               # 授权范围在派发时硬校验
```

**它明确不做的事**：不替你判断需求该不该做（那是 Fast_Path 与人的事）、不让 Router 自动审批或回收卡死任务（巡查生成处置单，由上游管理者决定催办/延期/回收/升级）、不保证跨机器协作（`art://` 是本地路径语义）、默认只监听 `127.0.0.1`（见 9. 已知边界）。

> **v2.4.0 权威说明**：终审权与巡查处置权已从 Router 上移到执行者的直接上游管理者。本文后文保留的历史实现细节若与本节、状态机图、§3 时序、§7.11 与 §8 工具清单冲突，以 v2.4.0 的代码和这些已更新章节为准。
>
> **v2.7.0 组织说明**：默认且唯一模板为 `lean` 精简定稿版——2 个一级部门、2 个二级组、5 个组织节点（含人工根 `gm`）与 3 类常驻 Agent。可派单入口只有 `tech-engineer`（技术中心技术组）与 `admin-frontdesk`（综合行政部行政前台组）；`tech-lead` / `admin-head` 只负责上游终审与巡查；旧 `frontend/backend/docs/research/review` 仅作为历史 id 迁移别名，不再出现在组织中。

---

## 1. 拓扑

```mermaid
graph TD
    User([用户]) <--> |对话 / 需求| Router[Butler Router 前台管家]

    subgraph MAIN["DSH 主会话（主上下文）"]
        Router
        Prompt["Router 提示词段<br/>systemPrompt.section order=55"]
    end

    subgraph LOCAL["本地优先管理层（进程内 + 磁盘）"]
        Core[ButlerCore<br/>编排 / 状态机 / 闸门]
        Store[BoardStore<br/>board.json 原子写]
        Locks[资源锁<br/>TTL + 可重入]
        Arts[(artifacts 工件库<br/>art:// 引用)]
        Journal[(journal.jsonl<br/>事件流)]
    end

    subgraph WORKERS["部门 Worker（各自独立上下文）"]
        W1[Worker A]
        W2[Worker B]
        W3[Worker C]
    end

    Prompt -.-> Router
    Manager[上游管理者会话<br/>绑定 review / patrol 监督单]
    Router <--> |30 个 butler_* 工具（Router 仅拆分派、汇报与只读查询）| Core
    Core --> |按汇报链创建并投递监督单| Manager
    Manager --> |终审 / 催办 / 延期 / 回收 / 调容量 / 升级| Core
    Core --> Store
    Core --> Locks
    Core --> Arts
    Core --> Journal

    Core --> |agents.create → worker-<taskId><br/>只装目标 + 验收 + 文件| W1
    Core --> |agents.create → worker-<taskId><br/>只装目标 + 验收 + 文件| W2
    Core --> |agents.create → worker-<taskId><br/>只装目标 + 验收 + 文件| W3

    W1 -.-> |只回 art:// + 摘要| Core
    W2 -.-> |只回 art:// + 摘要| Core
    W3 -.-> |只回 art:// + 摘要| Core

    classDef router fill:#eef,stroke:#446,stroke-width:2px;
    classDef worker fill:#efe,stroke:#464,stroke-width:1px;
    classDef storage fill:#ffe,stroke:#664,stroke-width:1px;
    class Router router;
    class W1,W2,W3 worker;
    class Store,Arts,Journal storage;
```

要点：

- Router 与 Worker **不共享上下文**，只共享磁盘上的任务板；
- 管理者是独立会话：它收到监督单（任务摘要、验收、工件引用或巡查发现），不是 Router 对话历史；终审及巡查动作必须由该监督单绑定的会话发出；
- 三条入口（DSH 插件工具、独立 MCP 服务、独立看板 HTML）都收敛到同一个 `ButlerCore`，因此共享同一块看板；
- Worker 的运行时噪音（重试、日志、临时文件）不产生任何 Router 侧 Token；
- 架构树状图（v2.3.0）：`lib/architecture.js` 用 `dsh.plugin-tree/1` 描述「插件 → 模块 → 功能项」三层，经 `GET /dsh-agent-butler/api/architecture` 下发；Web 面板「架构」页与独立看板「架构」页签共用同一套纯函数布局（`layoutTree`），契约、字段约束与新插件接入四步见 [TREE_VIEW.md](./TREE_VIEW.md)。

---

## 2. 状态机

```mermaid
stateDiagram-v2
    [*] --> queue: butler_add_task
    queue --> work: butler_dispatch_task<br/>（目标文件加锁）
    work --> review: butler_submit_artifact<br/>（跑硬闸门）
    review --> done: 管理者 approve（auto_cancel_on_done=false）
    review --> cancelled: 管理者 approve（默认自动收桌，计入 done）
    review --> queue: 管理者 reject<br/>（feedback 必填，attempt+1，自动重派）
    queue --> cancelled: 取消
    work --> cancelled: 取消
    review --> cancelled: 取消
    work --> queue: 释放（review 驳回同级回收）
    done --> [*]
    cancelled --> [*]
```

实现见 `lib/state-machine.js`：

| 状态 | 泳道 | 允许的下一步 |
| --- | --- | --- |
| `queue` | 待处理 | `work`、`cancelled` |
| `work` | 执行中 | `review`、`queue`、`cancelled` |
| `review` | 待自查 | `done`、`queue`、`cancelled` |
| `done` | 已完成 | —（终态） |
| `cancelled` | 已完成（灰显） | —（终态） |

非法跃迁抛 `ButlerError('ILLEGAL_TRANSITION')`，**不会**被静默吞掉——状态机是看板的正确性底线。

### 审查的硬约束（v2.4.0）

- `butler_submit_artifact` 只跑硬闸门并创建/刷新 `review` 监督单，**不自动通过也不自动关闭**；任务停在 `review` 等待直接上游管理者。
- 只有监督单绑定的管理者会话能调用 `butler_manager_review`；调用者不匹配 ⇒ `NOT_ASSIGNED_MANAGER`，不是 `review` 单 ⇒ `NOT_REVIEW_ORDER`，非活动状态 ⇒ `ORDER_NOT_ACTIVE`。
- `reject` 时 `feedback` 为空 ⇒ `FEEDBACK_REQUIRED`。打回后卡片回到队列并自动重派原执行角色，重提生成新的监督单。
- 管理者没有 `force`：闸门未通过或可机判规则为零时 `approve` ⇒ `MANAGER_GATE_FAILED`，只能打回或升级。人工例外只在面板显式操作并留痕。
- Router 的 `butler_review_task` 返回 `ROUTER_NOT_REVIEWER`，`butler_reclaim_stale` 返回 `ROUTER_NOT_PATROL`。

---

## 3. 交互时序（v2.4.0：管理者终审，含驳回）

```mermaid
sequenceDiagram
    autonumber
    participant U as 用户
    participant R as Router（主会话）
    participant C as ButlerCore
    participant W as Worker
    participant H as 宿主
    participant M as 绑定管理者会话

    U->>R: “给落地页加暗黑模式”
    R->>C: butler_add_task(title, acceptance_criteria)
    C-->>R: 卡片 t-001（queue）

    R->>C: butler_dispatch_task(t-001, workbuddy, ["src/hero.jsx"])
    C->>C: 校验目标文件未被占用 → 加锁
    C-->>R: task.status = work
    C->>W: 任务卡（仅目标 + 验收 + 文件，不含历史）

    activate W
    W->>W: 独立上下文写代码，落盘
    W->>C: butler_submit_artifact(t-001, "src/hero.jsx", summary)
    C->>C: 解析验收 DSL → 跑规则引擎
    C->>C: 生成 review 监督单，reviewerFor() 找到直接上游
    C-->>W: gateReport（未通过 1/3：缺少暗黑模式）
    C->>H: 按监督单创建 manager-* 会话
    H-->>M: 监督单（任务摘要 + 验收 + 工件引用），不含 Router 历史
    deactivate W

    R->>C: butler_collect_results(main)
    C-->>R: 仅摘要 + art:// 引用（不含全文）

    M->>C: butler_self_check + butler_manager_review(reject, "请增加暗黑模式开关")
    C->>C: 校验 managerSession；释放锁，attempt+1，状态回 queue
    C->>W: 自动重派原执行角色（带 feedback）

    W->>W: 按意见修改
    W->>C: butler_submit_artifact(t-001, "src/hero-v2.jsx", "已补暗黑模式")
    C-->>W: gateReport（通过 3/3）；新建 review 监督单，仍停在 review
    C->>H: 创建新管理者会话
    H-->>M: 新监督单

    M->>C: butler_manager_review(approve)
    C->>C: 校验闸门通过且有可机判规则 → 通过并按设置收桌
    C-->>M: decision = approve（默认 cancelled + autoClosed，计入 done）
    R->>U: butler_collect_results 汇报完成 + 展示 art:// 引用
```

---

## 4. 存储格式

```
<项目根>/.dsh-butler/
├── board.json        # 唯一真相
├── board.lock        # 跨进程写互斥
├── journal.jsonl     # 追加式事件流
├── inbox.jsonl       # 用户打回意见（v1.1.0，追加式，不占 board 锁）
├── router.json       # 最近一次驱动 butler_* 的会话 id（v1.1.0）
├── sidechannel/      # 每任务一条旁路日志 <taskId>.jsonl（v1.1.0）
├── requests.jsonl    # 自动捕获的用户需求台账（v1.2.0，追加式，不占 board 锁）
├── roster.json       # 组织表：五角色容量/接受类型（v1.2.0）
├── scan.json         # 上次会话挖掘的时间与结果（v1.3.0，用于 6 小时限频）
├── .locks/*.lock     # 资源锁物理镜像（sha1(资源路径).lock）
└── artifacts/...     # 工件本体
```

`inbox.jsonl`、`sidechannel/`、`requests.jsonl`、`roster.json` 刻意不写进 `board.json`：前两者是高频追加的日志，
`requests.jsonl` 是每条用户消息都可能命中的写入点，`roster.json` 由人手工调整且改动稀疏。
若混进唯一真相，每次写日志都要抢看板锁，`board.json` 会以日志速度膨胀。
代价是它们不参与事务回滚 —— 这是有意的取舍，换来的是派发路径不被日志拖慢。

`board.json` 结构（`lib/store.js` `emptyBoard()`）：

```jsonc
{
  "version": 1,
  "updatedAt": "2026-11-26T05:12:03.120Z",
  "counters": { "task": 3 },              // 看板级任务号，保证 t-001 全局唯一
  "projects": {
    "main": {
      "id": "main",
      "name": "main",
      "createdAt": "...",
      "updatedAt": "...",
      "counters": { "task": 3, "artifact": 2 },
      "tasks": [
        {
          "id": "t-001",
          "title": "落地页 hero 区加暗黑模式",
          "desc": "只动 hero 区",
          "status": "review",
          "acceptanceCriteria": "require: 暗黑模式\nmin_bytes: 400",
          "parsedRules": [{ "kind": "require", "value": "暗黑模式" }],
          "parsedNotes": [],
          "attempt": 2,
          "rejectCount": 1,
          "workerId": "workbuddy-frontend",
          "targetFiles": ["src/hero.jsx"],
          "mandate": { "scoped": true, "scope": ["src/"], "requestedBy": "workbuddy-frontend", "sessionId": "…", "expiresAt": "…" },
          "lease": { "owner": "workbuddy-frontend", "heartbeatAt": "…", "expiresAt": "…" },
          "workerSession": "worker-t-001-a1b2c3",
          "workerSpawnError": null,
          "workerAssignError": null,
          "leaseReclaimedAt": null,
          "artifact": { "ref": "art://main/art-0002", "summary": "已补暗黑模式", "at": "..." },
          "gateReport": { "passed": true, "evaluated": 3, "results": [], "notes": [] },
          "feedback": [{ "at": "...", "text": "请增加暗黑模式开关", "by": "router" }],
          "createdAt": "...",
          "updatedAt": "..."
        }
      ],
      "artifacts": [
        {
          "id": "art-0002",
          "ref": "art://main/art-0002",
          "taskId": "t-001",
          "path": "src/hero-v2.jsx",     // 相对项目根
          "absPath": "C:\\...\\src\\hero-v2.jsx",
          "bytes": 812,
          "sha256": "…",
          "summary": "已补暗黑模式",
          "at": "..."
        }
      ]
    }
  },
  "locks": {
    "src/hero.jsx": {
      "resource": "src/hero.jsx",
      "agentId": "workbuddy-frontend",
      "taskId": "t-001",
      "acquiredAt": "...",
      "refreshedAt": "...",
      "expiresAt": "..."                 // 到期即可被他人回收
    }
  }
}
```

`journal.jsonl` 每行一个事件，`type` 取值：

`task_added` · `task_dispatched` · `artifact_submitted` · `task_approved`（含 `forced: true` 的强制通过）· `task_rejected` · `task_cancelled` · `lock_acquired` · `lock_released` · `worker_released` · `router_notice`（UI 驳回写入收件箱）· `router_wake`（唤醒结果，含失败码）· `inbox_ack`（提醒已关闭）· `request_captured` · `request_ingested` · `request_ignored` · `role_updated` · `plugin_log`

类型词表由 `lib/log-labels.js` 单一维护，`tests/log-labels.test.mjs` 双向守护：代码里写出的 `type` 必须被词表收录，词表里的类型必须有代码产生；本文件若出现词表外的事件名同样会让测试变红。

> 任务卡对外只暴露 `artifact: {ref, summary, at}`；`bytes` / `sha256` 留在索引里，需要细节时用 `butler_read_artifact` 精确取，避免把大对象塞进上下文。

---

## 5. 并发模型

三层保护，各自解决不同问题：

1. **看板写锁 `board.lock`** —— 跨进程互斥。`fs.openSync(lock, 'wx')` 创建，写 pid + 时间戳；拿不到就 25 ms 轮询，5 s 超时抛 `BOARD_LOCK_TIMEOUT`；持有者崩溃留下的锁，mtime 超过 10 s 判陈旧并清理。
2. **原子写 board.json** —— 先写 `board.json.<pid>.<ts>.tmp` 再 `rename`。读者永远看不到半截 JSON；`withBoard(fn)` 里 `fn` 抛错则不落盘（状态跃迁不会「半个」生效）。
3. **资源锁** —— 逻辑锁在 `board.locks`，同时写 `.locks/<sha1>.lock` 物理镜像。规则：
   - 同 agent 重复获取 ⇒ 刷新 TTL（可重入，`reentrant: true`）；
   - 他人持有 ⇒ `RESOURCE_LOCKED`，`details` 带持有者与剩余秒数；
   - `expiresAt` 已过 ⇒ 自动回收；
   - 释放、驳回、取消、任务完成都会同步释放对应锁，避免死锁。

> 两个 Worker 抢同一文件时，第二个**在派发阶段**就被顶回去，不会出现「都写完再互相覆盖」。

---

## 6. 硬闸门（规则引擎）

`lib/gates.js` 把验收标准按行解析成规则，提交时逐条求值：

| 前缀 | 语义 | 失败样例 |
| --- | --- | --- |
| `require:` / `contains:` | 文本包含子串 | `缺少必需内容: 暗黑模式` |
| `forbid:` | 文本不含子串 | `出现禁止内容: TODO` |
| `regex:` | 正则命中（`/pat/flags` 或裸写） | `正则未命中: /data-theme/` |
| `json:` | 合法 JSON 且含 `required` 字段 | `缺少必填字段: steps` |
| `min_bytes:` / `max_bytes:` | 按真实文件字节数 | `字节数 120 < 400` |
| `file:` | 路径存在（相对项目根） | `文件不存在: dist/index.html` |

无法识别的行不会消失，而是进入 `notes`，并以「需人工语义审查」的形式回到 Router。**零规则时闸门显式声明不可机判**，绝不做「默认通过」的假阳性。

为什么不用模型判：闸门要的是确定性、毫秒级、零 Token。语义判断交给人工或最后一轮评审，两者职责不混。

---

## 7. Token 节省是怎么算的

| 机制 | 实现位置 | 效果 |
| --- | --- | --- |
| 上下文隔离 | `butler_dispatch_task` 只接 `task_id / worker_id / target_files`，任务卡里没有前序对话 | Router 不必重放历史，Worker 也不必读无关上下文 |
| 落盘 + 引用 | `submitArtifact` 存 `art://`，`collectResults` 只回摘要（默认 600 字符/任务） | 长文不进 Router 上下文；需要细节才 `read_artifact` |
| 订阅直通 | Worker 的日志/重试经 `butler_log_event` 写入 `.dsh-butler/sidechannel/<task>.jsonl`，回执只有 `{ok, ref, bytes}`（实测 108 字节） | Router 侧零环境噪音；正文只有显式调 `butler_worker_logs` 才读回 |
| 规则闸门 | `evaluateRules` 纯本地计算 | 审查不消耗语义推理 Token |
| 摘要上限 | `maxCharsPerTask`、`maxArtifactBytes` | 单次读入有硬上限，不会意外爆上下文 |

### 7.1 旁路日志的可核对口径

不看百分比，看三个数字：`sidechannel.events`（条数）、`sidechannel.chars`（字符数）、`sidechannel.estTokens`（`chars / 4` 粗估）。
`tests/core.test.mjs` 里的断言是「写入 4000 字符后 `board.json` 字节完全不变、`chars === 4000`、`estTokens === 1000`」，
`tools/smoke.mjs` 断言「正文 3924 字节进了旁路文件，工具回执只有 108 字节，且回执里不含正文片段」。

### 7.2 打回收件箱与唤醒

```mermaid
sequenceDiagram
    participant U as 用户（面板）
    participant H as /api/review
    participant B as board.json
    participant I as inbox.jsonl
    participant W as wake.js
    participant R as Router 会话

    U->>H: reject + feedback
    H->>B: 状态 review → queue，attempt+1，释放锁
    H->>I: appendFeedback()
    H->>W: tryWakeRouter()（5s 超时）
    alt 唤醒成功
        W->>R: subagents.sendMessage("【dsh-Agent-Butler 打回通知】…")
    else 无法唤醒
        W-->>H: {ok:false, code:"NO_SUBAGENTS|NO_ROUTER_SESSION|ROUTER_NOT_ATTACHED|SEND_FAILED"}
        Note over H: 写 journal，仍返回 200<br/>Router 下一轮从动态 prompt 行看到待处理数
    end
    H-->>U: {ok:true, task, freedLocks, inboxEntry, wake}
```

唤醒是**尽力而为**，永不阻塞看板写入，永不改成 5xx。真正的保证是动态 `ctx.systemPrompt.context`：只要 `inbox.count > 0`，
Router 的下一轮提示词里就会出现「有 N 条打回意见待处理」。处理完调 `butler_ack_feedback` 关闭。

---

### 7.3 需求自动摄取链路（v1.2.0）

```mermaid
sequenceDiagram
    participant U as 用户
    participant H as Host 事件
    participant P as index.js
    participant Q as requests.jsonl
    participant I as ingest.js
    participant R as roster.js
    participant C as Core

    U->>H: 发一条需求（role=user）
    H->>P: agent/inbox/inserted {agent, message}
    P->>I: shouldCapture(message)?
    alt 是插件自己的通知 / 命令 / 太短
        I-->>P: false → 丢弃（防自噬）
    else 是真实需求
        P->>Q: appendRequest（sha256 去重 10 分钟 / 裁剪 4000 字）
        Q-->>P: r-001
        Note over P: journal request_captured
    end
    U->>P: 点「拆解并派发」或 butler_ingest_request
    P->>I: analyze(text, enabledRoles, {exists})
    I-->>P: kind / paths / acceptance / subtasks / role
    P->>R: selectRole + loadOf
    R-->>P: tech-engineer（技术工程）/ admin-frontdesk（行政）——无命中则返回 null 留队列，不硬塞
    P->>C: addTask × N（写 sourceRequestId）
    C-->>P: t-002, t-003
    P->>Q: updateRequest(status:'ingested', taskIds)
```

三个刻意的设计点：

1. **过滤在纯函数里**：`shouldCapture` 不碰文件、不碰 ctx，因此可以单测到「自家通知被拒」这一条。红证：删掉 `SELF_NOTICE_PREFIX` 判断，`tests/requests.test.mjs` 立刻有一条变红。
2. **类型判定先打分再按路径加权**：只看措辞会把「给 src/hero.jsx 加暗黑模式开关」判成 `design`。命中代码扩展名（+3）后，交付款一定是代码。
3. **`file:` 规则只对不存在的路径生成**：`file:` 的语义是「该路径必须存在」，对已存在文件没有鉴别力，生成它等于给闸门塞一条永远通过的规则。

### 7.4 角色工作面板（v1.4.0）

```mermaid
sequenceDiagram
    participant U as 用户
    participant P as 面板（角色页签）
    participant H as Host 路由
    participant C as ButlerCore
    participant J as journal.jsonl
    participant S as sidechannel/

    U->>P: 点「角色」→ 技术工程师
    P->>H: GET /api/role?role=tech-engineer&limit=80
    H->>C: rolePanel({ roleId:'tech-engineer', limit })
    C->>J: readJournal({ limit:400 })
    C->>S: readEvents(taskId, { limit:40 }) × 该角色每张卡
    C->>C: 过滤 workerId / suggestedRole 命中的卡<br/>合并事件与旁路日志，按时间倒序
    C-->>H: { role, counts, gate, sidechannel, tasks, artifacts, timeline }
    H-->>P: 200 JSON
    P->>U: 统计卡 + 负载条 + 分组卡 + 时间线 + 工件
```

三个约束：

- **只读**：`rolePanel` 不派发、不改卡，也不写 journal。看与改分离，避免「看一眼」意外改变状态。
- **合并时间线**：宿主事件（派发/提交/审查）经 `describeEntry` 翻成中文标签，与 `sidechannel/` 的 Worker 过程日志按 `at` 合流倒序。分两组列表会丢掉「谁在什么时候想了什么」的因果感。
- **噪声仍在板外**：旁路日志不写 `board.json`、不拿看板锁，只在面板里可查——这正是它存在的理由。

### 7.5 跨会话需求挖掘（v1.3.0）

DSH 的会话存档是 `.dsh-butler` 之外唯一能追回「用户以前提过什么」的地方，所以本版把手动粘贴降级，改为主动挖。

```mermaid
sequenceDiagram
    participant P as 插件启动 / 面板按钮
    participant S as lib/sessions.js（只读）
    participant A as ~/.dsh/sessions/**
    participant C as ButlerCore
    participant B as requests.jsonl

    P->>S: scanSessions({maxSessions:8, persist:true})
    S->>A: 列 session-*/session.v4.jsonl.zstd（mtime 倒序）
    S->>S: 按 zstd 块头取帧边界（不解压块体）
    S->>S: 逐帧 zstdDecompressSync → 按行 JSON.parse
    S->>S: 取 user/message → 过滤注入文本 → turn/start 切段（一轮一句）→ 同文去重
    S-->>C: {sessions, candidates, failed, stats}
    C->>B: appendRequest(dedupeWindowMs: Infinity)（永久去重）
    C-->>P: {added, addedRequests, skipped, open}
```

三个关键约束：

1. **必须自己切帧**：`zlib.zstdDecompressSync()` 只返回第一帧；`createZstdDecompress()` 流式解第二帧直接抛 `ZSTD_error_prefix_unknown`。帧边界只能从块头结构推算（照抄 DSH 自己的 `scanZstdFrames`）。
2. **一轮只取开场那句**：`turn/start` 之后的第一条 `user/message` 才是需求，后续追问是执行细节；老会话没有 turn 记录时退化为全保留。
3. **注入文本必须滤掉**：运行上下文、`<system-reminder>`、后台任务完成通知都写成 `user/message`，不过滤会让任务板被系统提示词灌满（实测产生过 `r-002`/`r-003` 两条垃圾卡）。

失败隔离：单个会话损坏只让 `failed` +1，不影响其余会话；`persist:false` 预览不写盘，面板「扫描历史会话」默认预览后再落盘可控。

### 7.6 完成即收桌（v1.6.0）

```mermaid
sequenceDiagram
    participant W as Worker
    participant C as Core
    participant J as journal.jsonl
    W->>C: submit_artifact (闸门通过)
    C-->>W: status = review
    Note over C: Router 审核
    C->>J: task_approved
    alt autoCancelOnDone（默认）且未传 keep_open
        C->>C: done → cancelled（assertTransition）
        C->>C: autoClosed = true、cancelReason = 完成即关闭（自动）
        C->>J: task_auto_cancelled
        C-->>W: 通过并关闭（不再占泳道）
    else keep_open:true 或开关已关
        C-->>W: 通过（留档），status = done
    end
```

三条不变量（`tests/settings.test.mjs` 与 `tests/core.test.mjs` 盯着）：

1. **不丢结果**：`boardSnapshot().projects[].stats.done` 与 `collectResults().stats.done` 都把归档卡算作完成，另给 `archived` 计数；`results` 里仍然有这些卡。
2. **不是重开的后门**：`TRANSITIONS.done` 只多了 `cancelled` 一条出边，`cancelled` 仍无出边；归档卡 `dispatchTask` 会抛 `ILLEGAL_TRANSITION`。
3. **开关可逆**：`settings.json` 独立于 `board.json`（tmp+rename 原子写，坏 JSON 回落默认），`butler_settings{auto_cancel_on_done}` 与面板开关改的是同一份值。


### 7.7 自动拆解派发（v1.7.0）

```mermaid
sequenceDiagram
    participant U as 用户会话
    participant H as Host 事件 agent/inbox/inserted
    participant C as ButlerCore
    participant P as 角色池 roster.json
    U->>H: 用户发出需求
    H->>C: captureRequest(message)
    C->>C: shouldCapture / 去重 / 落 requests.jsonl
    C->>C: #autoIngest(entry) —— autoIngest 默认 true
    alt 自动成功
        C->>P: selectRole(kind) → workerId
        C->>C: addTask + dispatchTask(target: 'role')
        C-->>H: journal request_auto_ingested
    else 任一步失败
        C-->>H: journal request_auto_failed
        Note over C: 需求留在收件箱等人工拆解，绝不吞掉
    end
```

三条约束：

1. **角色优先于会话**：`workerId = suggestedRole || plan.role || sessionId`。v1.6.0 之前是会话优先，等于把卡派回会话自己，看着有 owner 其实没分工。
2. **可关**：`butler_settings{auto_ingest:false}` 或组织页勾选框，回退成人工点「拆解并派发」。
3. **失败不吞需求**：自动链路整体 try/catch，失败只记日志并保留 `status: open`；调用方回执会写「自动拆解失败：CODE —— 留在收件箱等人工拆解」。

### 7.8 建卡即自动派人（v1.8.0）

```mermaid
sequenceDiagram
    participant R as Router
    participant C as ButlerCore.addTask
    participant S as settings.json
    participant P as roster.json
    participant L as 资源锁
    R->>C: addTask(title, 验收, suggestedRole?)
    C->>C: withBoard(...) 建卡 status=queue（锁内，只写卡）
    Note over C: 必须在锁外做派发：dispatchTask 自己会再拿一次看板锁
    C->>S: readSettings().autoDispatch
    alt autoDispatch = false
        C-->>R: {ran:false, reason:'disabled'}，卡留在 queue
    else 开启
        C->>P: analyze(text) 判种类 + 选对应角色
        C->>L: dispatchTask(targetFiles=plan.paths)
        alt 派发成功
            C->>C: journal task_auto_dispatched
            C-->>R: 重读卡片（status=work）+ {ok:true, workerId, kindLabel}
        else 撞锁 / 无角色
            C->>C: 把 autoDispatchError / autoDispatchNote 钉在卡上
            C-->>R: 卡仍在 queue + {ok:false, code}
        end
    end
```

三条约束：

1. **派发在锁外**：`dispatchTask` 会自己 `withBoard`，若在 `addTask` 的锁内调用，会等自己持有的锁直到超时。所以先建卡、再出锁、再派发。
2. **失败不丢卡**：派发失败只把 `autoDispatchError` / `autoDispatchNote` 钉在卡上并记 `task_auto_dispatch_failed`，卡留在 `queue`，人可以「重新派发」。绝不因为没人接就把卡删掉。
3. **两个开关正交**：`autoIngest` 管「需求 → 卡」，`autoDispatch` 管「卡 → 角色」，各自有独立设置与独立勾选框；关一个不会牵连另一个（`tests/tools.test.mjs` 有断言）。

### 7.9 聊天机器人的需求不进板（v1.9.0）

```mermaid
sequenceDiagram
    participant IM as dsh-im / QQ 桥
    participant H as 宿主事件 agent/inbox/inserted
    participant C as ButlerCore.captureRequest
    participant S as settings.json
    participant R as 需求收件箱
    IM->>H: user/message（source.rpcId = "qq-…"）
    H->>C: captureRequest({ message })
    C->>C: imSourceOf(message) → "rpcId:qq"
    C->>S: readSettings().captureIm（默认 false）
    alt captureIm = false
        C-->>H: {captured:false, reason:"im-direct"}（不写台账）
        Note over IM: 那条会话自己回答，Butler 完全不介入
    else captureIm = true（用户显式接管）
        C->>R: appendRequest(...) + 按需自动拆卡
        C-->>H: {captured:true, ...}
    end
```

三条约束：

1. **默认不接管**：`captureIm` 默认 `false`。聊天机器人有它自己的回复通道，把 QQ 群里的话搬上任务板只会多出没人认领的卡、还会跟原会话正在做的事打架。
2. **挖掘侧同样跳过**：`--…-.dsh-im--` 工作区整条不读；普通工作区里带 `qq-` / `wechat-` / `telegram-` 前缀 `rpcId` 的消息也逐条剔除。否则「不说话就没人知道」的历史 QQ 会话仍会漏进收件箱。
3. **能说清为什么没收**：`reason: "im-direct"` 与普通 `filtered` 区分开，并且不写台账 —— 被挡掉的话不会在 `requests.jsonl` 里留下影子。

### 7.10 巡查层（v2.0.0）

```mermaid
sequenceDiagram
    participant U as 用户
    participant R as Router
    participant W as Worker
    participant D as Watchdog
    participant S as settings.json

    Note over D: 每 10 分钟 sweep 一次（首次延迟 90 秒）
    D->>D: scanWatchdog(tasks, settings, roster, requests, journal)
    alt 发现 error 级
        D->>R: 动态上下文「【dsh-Agent-Butler 巡查】发现 N 项…」
        D->>S: journal watchdog_finding
    else 只有 warn / info
        Note over D: 不进常驻提示，避免变背景噪声
    end
    U->>R: 「前端那块怎么卡住了？」
    R->>D: butler_watchdog
    D-->>R: findings + hint（只读，不改卡）
    R->>D: butler_rules{action:'set', stale_minutes, router_prompt_extra}
    D->>S: 落盘，下一次组装提示词时接在 # Runtime rules 之后
```

三条约束：

1. **只报不改**：安静的 Worker 可能只是长考，自动取消会误杀。巡查给结论和 hint，处置权留在 Router 与人。
2. **阈值可在线调**：`stale_minutes` 默认 45（5–1440），天然更慢的项目（比如建模）自己调；`?stale_minutes=` 可只影响这一次查询。
3. **改规则 ≠ 替人决定**：`router_prompt_extra` 只能补规范文字（≤4000 字），改不了状态机、锁和闸门；清空即回到代码里的默认规范。

### 7.11 执行层：真的开一个干净的执行体（v2.1.0 设计 / v2.2.0 修通）

v2.0.0 的派发只做三件事：改状态、记 `workerId`、锁文件。卡片上的 `workerId` 只是一个标签，**没有任何会话真的在干这件活**——这就是卡能在 `work` 里躺三百分钟的原因。v2.1.0 把这条链路补齐：

```mermaid
sequenceDiagram
    participant R as Router
    participant C as ButlerCore
    participant H as 宿主（agents / subagents）
    participant W as worker-<taskId> 会话
    participant L as lease 字段

    R->>C: butler_dispatch_task{task_id, worker_id, target_files, scope?}
    C->>C: buildMandate() → scope 越界则 OUTSIDE_MANDATE（硬拒）
    C->>C: 状态 queue→work · 拿文件锁 · attempt+1
    C->>L: startLease(30 分钟)
    Note over C: 到这里派发**已经成功**（同步部分结束，锁不回滚）
    C->>H: subagents.startActivation({provider, childId: worker-t-001-xxxx, prompt: assignmentText, parent})
    Note over C,H: v2.2.1 起优先走这条通道——一次调用建会话 + 投首条消息，<br/>且落到带 prepareContinuable() 的本地 provider，子会话才有 continuation state
    H-->>W: 目标 + 验收 + 文件 + 工作目录（**不含任何历史**）
    alt 宿主没有 agents.create / 建会话失败 / 投递失败 / 超上限
        C->>C: 写 workerSpawnError / workerAssignError + journal
        Note over C: 回 code（NO_AGENTS_SERVICE / SPAWN_FAILED / ASSIGN_FAILED / WORKER_CAP / DISABLED），不假装成功
    end
    loop 长任务期间
        W->>C: butler_heartbeat{task_id} → 到期时间后推
    end
    Note over W,C: 停止心跳 ⇒ 租约过期 ⇒ 巡查生成 patrol 处置单 ⇒ 绑定管理者 reclaim 释放锁并退回 queue
```

四条写成代码的约束：

1. **隔离是结构上的，不是提示词层面的**：`assignmentText()` 不接收任何会话历史参数——不是「要求 Worker 忘掉」，而是没东西可记。会话名 `worker-<taskId>-<rand>` 让「谁在做哪张卡」在宿主侧也能一眼认出来（`WORKER_ID_PREFIX`）。
2. **派发永不因为执行体失败而回滚**：`dispatchTask()`（同步）与 `dispatchTaskSpawned()`（异步申请执行体）刻意分开。理由在 `lib/core.js` 的注释里——申请会话慢且可能失败，而「卡在 work」必须永远同步成功；否则一次宿主抖动就会把刚拿到的锁退回去，让另一张卡抢进来。
3. **并发有上限**：默认 3 个 `worker-*` 会话（`maxLiveWorkers`，对应架构里「只保留 3–5 个活跃 Session」）。超了回 `WORKER_CAP`，卡留在 `work` 等下一次续跑，而不是静默排队。
4. **租约过期 ≠ 卡死**：`stalled` 是「看起来很久没动」，`lease_expired` 是「持有人承诺续租却没续」。两者都只生成巡查处置单，不自动改卡；只有处置单绑定的上游管理者可 `reclaim`（且仅租约过期或执行体不存在时允许），Router 调用旧回收工具返回 `ROUTER_NOT_PATROL`。延期 `extend` 每单仅一次且不超过租约时长。

授权范围（`lib/mandate.js`）的松紧是刻意不对称的：**派发硬拒**（越界 `OUTSIDE_MANDATE`，因为那是在声明要改哪些文件），**提交只留痕**（`mandateViolation`，因为工件常常落在声明之外，硬拦会让「交不了货」变成新的卡点）。空 `scope` 的语义是「没声明范围」，卡上标 `scoped: false`，不假装有边界。

#### 7.11.1 这一层为什么在生产一次都没跑起来（v2.2.0）

上面四条约束是对的，但它们全建立在一个没写下来的前提上：**执行层能访问宿主服务**。v2.1.0 的 `lib/index.js` 只声明了 `inject: ['tools']`，而 7.11 的每一步都要碰 `ctx.agents` / `ctx.subagents`——Cordis 在属性访问处直接抛 `cannot get property "agents" without inject`，`core.#spawnForTask` 把它兜成 `SPAWN_THREW`，于是 37 次派发对应 0 个执行体。单元测试全绿是因为夹具传的是普通对象，不经过 Cordis 的 inject 校验；这就是「228 绿 / 37 红」的来历。

v2.2.0 的三层修法：

1. `inject = ['tools', 'agents']`——字符串数组形式。`tools`/`agents` 是 DSH 核心服务，恒存在；**不能写成 `{ required, optional }` 对象形式**：本机 cordis 的 `Inject.resolve()` 只认数组或 `Inject` 实例，对象会被解析成空 map，插件 fiber 永不进入 `apply()`（v2.2.0 实测，工具/journal/提示词全部静默消失）。`subagents` 不写进声明（它由 agent-teams 提供，写死会让缺它的宿主整块不加载），交给 `serviceOf()` 的 `ctx.get('subagents')`；
2. `executor.serviceOf(ctx, name)` 先 `ctx.get(name)`（Cordis 官方 optional 访问，不需要声明），再 try/catch 回退属性访问——旧宿主、普通对象夹具都还能用；
3. `apply()` 用 `ctx.inject(['agents','subagents'], scope => core.useHost(scope))`，让 `core.host` 指向**已登记这几个房间的子 ctx**，并在 `apply complete` 前打 `executor ready: available=… canCreate=… canSend=… live=n/max reason=…`。`executorStatus()` 把 `available / reason` 暴露给 `GET /api/executor` 与看板横幅，执行层不可用时不再静默记账。

失败路径也随之改写（P0-2）：硬失败（`NO_AGENTS_SERVICE` / `SPAWN_FAILED` / `SPAWN_THREW` / `ASSIGN_FAILED`）把卡还给 `queue` 并清租约；第一次失败写 `retryNotBefore`（5 分钟），第二次连续失败写 `spawnBlocked`，自动重派停手（`SPAWN_BLOCKED`），人工 `force:true` 解除。回收 / 驳回 / 通过 / 取消四条路径都 `dispose()` 旧执行体，并发只统计**仍被 board 认领**的会话，孤儿不再永久占用 `maxLiveWorkers`。

## 8. 对外接口

### 工具（Host 半，`lib/tools.js`）

9 个基础工具 + 4 个 v1.1.0 工具 + 5 个 v1.2.0 工具 + 1 个 v1.3.0 工具 + 1 个 v1.4.0 工具 + 1 个 v1.5.0 工具 + 1 个 v1.6.0 工具 + 2 个 v2.0.0 工具 + 2 个 v2.1.0 工具 + 4 个 v2.4.0 工具（共 30 个），参数名严格按规格。

基础与 v1.1.0：`butler_add_task{title,desc,acceptance_criteria,project_id}`、`butler_dispatch_task{task_id,worker_id,target_files}`、`butler_submit_artifact{task_id,art_url,summary,self_check_result}`、`butler_review_task{task_id,status,feedback,force,keep_open}`、`butler_lock_resource{resource_path,agent_id,ttl_ms}`、`butler_unlock_resource{resource_path,agent_id}`、`butler_collect_results{project_id}`、`butler_list_tasks{project_id,status}`、`butler_read_artifact{art_url,max_bytes}`、`butler_cancel_task{task_id,reason}`、`butler_log_event{task_id,level,message,worker_id}`、`butler_worker_logs{task_id,limit}`、`butler_ack_feedback{task_id}`。

v1.2.0 新增：`butler_capture_request{text}`、`butler_open_requests{status,limit}`、`butler_ingest_request{request_id,project_id,auto_dispatch,tasks[]}`、`butler_ignore_request{request_id,reason}`、`butler_roster{...}`。v2.4.0 起 `butler_roster` 扩展为 `{action, template_id, role, name, kinds, capacity, enabled, note, parent_id, department_id, duties, oversight_capacity, dispatchable}`：`list` 返回交付产线、组织、部门与负载；`set` 可新建/调整职位（可绑定上级、部门、职责与可接任务类型）；`apply_template{template_id:'enterprise'|'simple'}` 切换模板（含五条兼容交付产线）。

v1.3.0 新增：`butler_scan_sessions{max_sessions,hours,workspace,min_chars,persist,limit}` —— 读 DSH 会话存档挖需求，默认入箱且**永久去重**（`dedupeWindowMs: Infinity`），回执给出每个会话抽到几条。

v1.4.0 新增：`butler_role_panel{role,limit}` —— 只读汇总某个角色的在制卡、闸门战绩、旁路日志统计、合并时间线与工件，供「角色」页签渲染。

v1.5.0 新增：`butler_self_check{task_id}` —— 单卡六项自查清单（验收 / 可机判规则 / 派发 / 目标文件 / 工件 / 闸门），只读。

v1.6.0 新增：`butler_settings{auto_cancel_on_done}` —— 读/改「完成即关闭」，省略参数即只读。

v1.8.0（参数扩展）：`butler_settings{auto_cancel_on_done, auto_ingest, auto_dispatch}` —— 三个开关，`autoDispatch` 控制「建卡即按类型派给部门」，默认 `true`。

v1.9.0（参数扩展）：`butler_settings{..., capture_im}` —— 第四个开关，默认 **`false`**：QQ/IM 聊天机器人的话不进收件箱，由那条会话自己回答（详见 7.9）。

v2.0.0 新增：`butler_watchdog{stale_minutes}`（只读巡查，返回 findings + hint，**只报不改**）、`butler_rules{action:'list'|'set', stale_minutes, router_prompt_extra}`（在线改巡查阈值与临时规范，下一轮组装提示词即生效）。

v2.0.0（参数扩展）：`butler_settings` 另可读写 `stale_minutes` / `router_prompt_extra`，与上面四个布尔开关一起放在 `settings.json`。

v2.1.0 新增：`butler_heartbeat{task_id}`（续租，把 `lease.expiresAt` 按 `leaseMinutes` 往后推）、`butler_reclaim_stale{dry_run,redispatch}`（v2.4.0 起停用，固定返回 `ROUTER_NOT_PATROL`；租约过期改为巡查生成处置单，由绑定的上游管理者回收）。

v2.1.0（参数扩展）：`butler_dispatch_task{task_id,worker_id,target_files,scope,mandate_hours,spawn}` —— `scope` 是授权范围（省略即等于 `target_files`，空数组表示不声明范围），`spawn:false` 只记账不开执行体；`butler_settings` 另可读写 `spawn_workers` / `max_live_workers` / `lease_minutes`。

v2.2.0（参数扩展）：`butler_dispatch_task` 增 `force`（解除 `spawn_blocked`、跳过退避；宿主没修好时不要连点）；`butler_heartbeat` 增 `worker_session` / `human`——不传时按 `agents.currentInitiator()` 推断调用者，与卡上 `workerSession` 不一致即 `NOT_LEASE_OWNER`，`human:true` 是面板手动续租的显式放行。

v2.4.0（权力上移）：`butler_submit_artifact` 只跑硬闸门并生成/刷新 `review` 监督单，不再自动通过；返回值含 `reviewAssignment`。新增 `butler_manager_review{assignment_id,decision,feedback}`（绑定管理者终审，无 force；闸门未过、可机判规则为零、驳回无 feedback 均拒绝）、`butler_manager_escalate{assignment_id,reason}`（沿汇报链升级，到顶转人工）、`butler_manager_patrol{order_id,action,reason,minutes,delta,role_id,redispatch}`（nudge / extend / reclaim / adjust_capacity / escalate / resolve；仅绑定管理者可调用，extend 每单一次，resolve 要求原条件已消失）与 `butler_patrol{action:'list'|'sweep'}`（只读清单 / 手动触发巡查）。Router 的 `butler_review_task` 固定返回 `ROUTER_NOT_REVIEWER`。

> **v2.4.0 已删除旧的版本行为**：`butler_review_task` 不再能审核通过/驳回；`butler_submit_artifact` 不再触发自动通过；`/api/review` 仅保留为人工面板的显式覆盖通道并留痕。

> `butler_ingest_request` 的 `auto_dispatch:true` 把「建卡 + 派发」合成一步（UI 的「拆解并派发」走同一路径）。
> 逐卡派发失败**不回滚建卡**，只在返回值里记 `{taskId, ok:false, code, reason}` —— 锁冲突不该让已经建好的卡白费。

### HTTP（`lib/routes.js`，挂在 Host `webServer`）

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/dsh-agent-butler/api/health` | 自检：根目录、可写性、锁 TTL |
| GET | `/dsh-agent-butler/api/architecture` | 架构树（`dsh.plugin-tree/1` 树 + 统计；坏契约 500 `ARCH_SPEC_INVALID`）（v2.3.0） |
| GET | `/dsh-agent-butler/api/board` | 看板快照（可 `?project=`）；带弱 ETag，`if-none-match` 命中回 `304`（v2.2.0） |
| GET | `/dsh-agent-butler/api/tasks` | 任务列表（可 `?project=&status=`） |
| GET | `/dsh-agent-butler/api/logs` | journal（可 `?limit=&task=`） |
| POST | `/dsh-agent-butler/api/add_task` | 建卡 |
| POST | `/dsh-agent-butler/api/dispatch` | 派发 |
| POST | `/dsh-agent-butler/api/review` | 人工显式覆盖（force/keep_open 留痕）；正常终审走管理者的 `butler_manager_review` |
| POST | `/dsh-agent-butler/api/cancel` | 取消 |
| GET | `/dsh-agent-butler/api/inbox` | 打回意见收件箱 |
| POST | `/dsh-agent-butler/api/ack` | 关闭某条打回提醒 |
| GET | `/dsh-agent-butler/api/requests` | 自动捕获的需求（默认 `status=open`，带预计算类型/验收/角色） |
| POST | `/dsh-agent-butler/api/capture` | 兜底：手动粘贴一段需求入箱 |
| POST | `/dsh-agent-butler/api/ingest` | 需求 → 建卡（可 `auto_dispatch`） |
| POST | `/dsh-agent-butler/api/ignore` | 忽略需求 |
| GET/POST | `/dsh-agent-butler/api/roster` | 读组织表 / 调容量 |
| GET/POST | `/dsh-agent-butler/api/scan` | 挖历史会话（GET 只预览 `persist:false`，POST 落盘） |
| GET | `/dsh-agent-butler/api/selfcheck` | 单卡自查清单（`task_id`，未知任务 400 `TASK_NOT_FOUND`） |
| GET | `/dsh-agent-butler/api/role` | 单个角色的工作面板（`role` 传 id 或中文名，未知角色 400 `ROLE_NOT_FOUND`） |
| GET/POST | `/dsh-agent-butler/api/settings` | 读/改四个开关 + 五个旋钮：`auto_cancel_on_done` / `auto_ingest` / `auto_dispatch` / `capture_im` / `stale_minutes` / `router_prompt_extra` / `spawn_workers` / `max_live_workers` / `lease_minutes` |
| GET/POST | `/dsh-agent-butler/api/watchdog` | GET 只读巡查（`?stale_minutes=` 仅本次生效）；POST 改巡查规矩（阈值 / 临时规范）并回最新巡查 |
| GET/POST | `/dsh-agent-butler/api/heartbeat` | 续租（`task_id`，可选 `worker_session` / `human`；GET 读 query，POST 读 body）（v2.2.0 起校验归属） |
| GET/POST | `/dsh-agent-butler/api/reclaim` | 回收租约过期的卡：GET 等价 `dry_run=1` 只预演，POST 才真的释放锁并退回 `queue`（`redispatch=1` 顺便重派）（v2.1.0；v2.4.0 起面板仍可用，Router 工具调用被拒绝） |
| GET/POST | `/dsh-agent-butler/api/oversight` | GET 只读监督单/巡查结果；POST 仅人工触发巡查（`sweep`）、补派未绑定会话的监督单或显式人工接管关闭巡逻单（v2.4.0） |
| GET | `/dsh-agent-butler/api/executor` | 执行层能力自检：`available / canCreate / canSend / spawnWorkers / liveWorkers / orphans / reason`（v2.2.0） |
| POST | `/dsh-agent-butler/api/archive` | 归档终态旧卡到 `board-archive.jsonl`（`older_than_days` / `dry_run` / `project_id`）（v2.2.0） |
| GET | `/dsh-agent-butler/kanban` | 独立看板 HTML |

> `/api/roster`、`/api/settings`、`/api/scan`、`/api/watchdog` 的 GET 与 POST 都合并成**一个 handler**：`register({kind:'exact'})` 没有 method 字段，同路径注册两条会互相覆盖，因此 handler 内按 `req.method` 分流；拿不到 `req.method` 时按「带没带 body」判断，写操作不会被静默降级成只读。
> `/api/logs` 返回的每条事件都经过 `describeEntry()` 补齐 `label/detail/severity` —— 浏览器 bundle 不能 import 宿主 ESM，词表只能由宿主下发。

路由注册对 Host 形态做了能力探测（`register` / `registerRoute` / `addRoute` / `route`），单条失败只记日志、不炸插件加载。

### Client 半（`lib/client.js`）

`window.__ModuleLoader__.load({ id: '@local/dsh-agent-butler', factory })` 预打包纯 JS：

- `sidebar.panellist` → 侧边栏图标入口（`order: 47`）
- `main` → 中央看板面板（`key: 'dsh-agent-butler'`）
- v2.3.0 增「架构」页签（默认页）：`ARCH_STATUS` / `layoutTree` / `edgePath` / `depPath` / `arrowHead` / `truncate` 全是纯函数，`archNode()` 是架构页的渲染入口（消费 `layoutTree` 的 `{nodes, edges, width, height}`）——不碰 DOM、不新增 DOM id、箭头用 path 而非 SVG marker（同页多处挂载时 marker id 会冲突），与独立看板同一套布局。
- 样式只在 `ctx.effect` 内注入 `<style data-plugin="dsh-agent-butler">`，卸载时移除；仅用 `--dsw-alias-*` 设计令牌，不写死颜色；不向 `document.body` 追加节点。

---

## 9. 已知边界

- 面板轮询固定 3 s，未接 SSE/WebSocket。
- 语义级验收不自动判定（明确标注为人工审查项）。
- `art://` 是本地路径语义，跨机器协作不在本版本范围。
- 独立 MCP 服务的 HTTP 模式不提供鉴权，默认只监听 `127.0.0.1`。
- 需求摄取依赖宿主事件 `agent/inbox/inserted`；宿主不提供该事件时降级为「只接受手动粘贴」，并在日志中说明，不会假装已捕获。
- 组织表给的是**建议** Worker 名，不代表真实工位；容量超限不阻止派发，只在面板标「超载」。
- 自动生成的验收标准是启发式（类型 → `min_bytes`、句子 → `require:` 锚点），对含糊需求可能不够严格；Router 可在 `butler_ingest_request` 的 `tasks[]` 里覆盖。
- **执行体依赖宿主能力**：`spawnWorker()` 优先要 `ctx.subagents.startActivation`（+ 一个注册过的本地 provider，如 `spawn` / `fork`），拿不到才回退 `ctx.agents.create` + `ctx.subagents.sendMessage`。独立 MCP 形态没有这些服务，只会记账并回 `NO_AGENTS_SERVICE`——不会假装派了活。
- **并发上限是硬的，但不排队**：同时活着的 `worker-*` 会话超过 `maxLiveWorkers`（默认 3）时回 `WORKER_CAP`，卡留在 `work` 等下一次续跑；没有优先级队列，先来先等。
- **租约只在有人续租时延长**：宿主休眠、进程挂掉期间租约照常流逝，所以长任务必须自己 `butler_heartbeat`；反过来说，`lease_expired` 只能证明「没人续」，不能证明「活没干完」。
- **授权范围是路径前缀比较**，不是文件系统权限：它防「改错文件」，不防「恶意改文件」；真正的互斥仍靠 `target_files` 锁。
- 工件提交时的授权范围是**软**约束（只记 `mandateViolation`），因为交付物常常不落在声明要改的文件里。
