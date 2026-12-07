# dsh-Agent-Butler（2.3.0）

> DeepSeek Harness 的 Router / Worker 两层协作插件：本地任务板、硬门禁验收、工件库与看板 UI。

## 功能说明

dsh-Agent-Butler 把「我派活」变成一个有状态的板子：Router 拆需求、建卡、派卡、验收，Worker 在隔离执行体里干活并通过 `butler_submit_artifact` 交付。插件注册 **26 个 `butler_*` 工具**，覆盖建卡（`butler_add_task`）、派发（`butler_dispatch_task`）、续租（`butler_heartbeat`）、提交（`butler_submit_artifact`）、验收（`butler_review_task`）、巡查（`butler_watchdog`）、角色面板（`butler_role_panel`）、需求收件箱（`butler_open_requests` / `butler_ingest_request`）。验收由规则引擎执行，一行一条 `require:` / `forbid:` / `regex:` / `json:` / `min_bytes:` / `file:`，不靠肉眼。2.3.0 新增架构树契约 `docs/TREE_VIEW.md`、生成器 `tools/arch-spec.mjs` 与独立看板的「架构」页签，HTTP 面共 26 条路由（含 `GET /dsh-agent-butler/api/architecture`）。

## 安装方式

要求 **Node.js ≥ 20**，零运行时依赖、无需构建。三选一：

1. DSH 插件管理 →「安装本地路径」→ 选中本目录 → 重载插件并刷新页面；
2. 在 profile 的 `package.json` 加 `"@local/dsh-agent-butler": "link:C:/SSP/E/dsh-agent-butler"`，并把 `dsh-agent-butler` 登记进 `dsh.profile.bundles`；
3. 把 `cordis.patch.yml` 里的 `insert` 行并进 profile 的 `cordis.patch.yml`。

打包产物 `dsh-agent-butler-2.3.0.zip` 随本仓库 Release 附件发布（下载：https://github.com/Century-Ula/dsh-agent-butler/releases/tag/v2.3.0），本地生成位置为 `C:/SSP/E/releases/dsh-agent-butler-2.3.0.zip`（构建命令见仓库根目录 `packaging/pack.mjs`）。

## 使用方法

装好后最短的一次自检（离线、不需要任何凭据，1 秒内跑完）：

```bash
cd dsh-agent-butler
node tools/smoke.mjs
```

本机实测输出末行为：

```text
✅ smoke 全绿：核心 / 路由 / MCP / 产物 四段通过
```

真实用法是一条流水线：`butler_add_task`（写 `acceptance_criteria`）→ `butler_dispatch_task`（声明 `target_files` 与 `scope`）→ Worker 中途 `butler_heartbeat` 续租 → `butler_submit_artifact` → Router 先 `butler_self_check` 再 `butler_review_task`。

## 配置项说明

| 配置项 | 默认值 | 说明 |
| --- | --- | --- |
| `auto_cancel_on_done` | `true` | `approve` 后立即关闭卡片 |
| `auto_ingest` | `true` | 需求进箱即拆卡 |
| `auto_dispatch` | `true` | 建卡后按类型自动派给对应角色 |
| `capture_im` | `false` | 是否把 QQ/IM 聊天机器人的话收进收件箱 |
| `spawn_workers` | `true` | 派发时是否申请隔离执行体 |
| `max_live_workers` | `3` | 同时存活的执行体上限（0–10） |
| `lease_minutes` | `30` | 租约时长，到期未续租会被 `butler_reclaim_stale` 回收 |
| `stale_minutes` | `45` | 多久没有动作算卡住（5–1440），由 `butler_rules` 设置 |

板面数据落盘在 `.dsh-butler/`：`roster.json`（角色与容量）、`journal.jsonl`（派发/验收流水）。所有开关都可用 `butler_settings` 现场读写，无需重启。

## 版本与更新记录

- **2.3.0（2026-11-28）**：新增 `docs/TREE_VIEW.md` 架构树契约、`tools/arch-spec.mjs` 生成器（`--check` 做版本漂移与文件存在性校验）、独立看板「架构」页签与 `GET /api/architecture`；`package.json`、`lib/config.js`、`lib/architecture.js` 三处版本号同步至 2.3.0。
- **2.2.x**：引入隔离执行体与 Mandate/租约，spawn 失败回退队列并支持 `force` 重派。
- **2.1.0**：新增巡查层（`butler_watchdog`）与租约回收。
- 完整记录见 `CHANGELOG.md`；旧版长文档已完整保留在 `docs/README.full.md`。
