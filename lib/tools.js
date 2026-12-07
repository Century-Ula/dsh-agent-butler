import { formatGateReport } from './gates.js';
import { laneLabel } from './state-machine.js';

const text = (value) => ({ type: 'text', text: String(value) });

const ok = (value) => ({ ok: true, ...value });

/**
 * Tool parameters are snake_case because that is the product spec (and what the
 * MCP variant exposes to every client). Core methods are camelCase. Every tool
 * funnels through these mappers so the two vocabularies cannot drift apart.
 *
 * Each mapper accepts BOTH spellings: the HTTP routes and the two UIs post
 * snake_case, while internal callers may hand over camelCase. Returning
 * `undefined` for a missing field is intentional — core validation owns the
 * error messages (`INVALID_ACCEPTANCE`, `FEEDBACK_REQUIRED`, ...).
 */
const fromSpec = {
  addTask: (a = {}) => ({
    title: a.title,
    desc: a.desc,
    acceptanceCriteria: a.acceptance_criteria ?? a.acceptanceCriteria ?? a.acceptance,
    projectId: a.project_id ?? a.projectId,
  }),
  dispatchTask: (a = {}) => ({
    taskId: a.task_id ?? a.taskId,
    workerId: a.worker_id ?? a.workerId,
    targetFiles: a.target_files ?? a.targetFiles,
    scope: a.scope,
    mandateHours: a.mandate_hours ?? a.mandateHours,
    spawn: a.spawn,
    // v2.2.0（P0-2）：force 是「人修好宿主之后显式解除 spawn_blocked / 退避」的开关
    force: a.force ?? false,
  }),
  submitArtifact: (a = {}) => ({
    taskId: a.task_id ?? a.taskId,
    artUrl: a.art_url ?? a.artUrl,
    summary: a.summary,
    selfCheckResult: a.self_check_result ?? a.selfCheckResult,
  }),
  reviewTask: (a = {}) => ({
    taskId: a.task_id ?? a.taskId,
    status: a.status,
    feedback: a.feedback ?? '',
    force: a.force,
    keepOpen: a.keep_open ?? a.keepOpen ?? false,
  }),
  lockResource: (a = {}) => ({
    resourcePath: a.resource_path ?? a.resourcePath,
    agentId: a.agent_id ?? a.agentId,
    ttlMs: a.ttl_ms ?? a.ttlMs,
  }),
  unlockResource: (a = {}) => ({
    resourcePath: a.resource_path ?? a.resourcePath,
    agentId: a.agent_id ?? a.agentId,
  }),
  cancelTask: (a = {}) => ({
    taskId: a.task_id ?? a.taskId,
    reason: a.reason,
    by: a.by,
  }),
  collectResults: (a = {}) => ({ projectId: a.project_id ?? a.projectId }),
  listTasks: (a = {}) => ({ projectId: a.project_id ?? a.projectId, status: a.status }),
  readArtifact: (a = {}) => ({ artUrl: a.art_url ?? a.artUrl, maxBytes: a.max_bytes ?? a.maxBytes }),
  logEvent: (a = {}) => ({
    taskId: a.task_id ?? a.taskId,
    level: a.level,
    message: a.message,
    workerId: a.worker_id ?? a.workerId,
  }),
  workerLogs: (a = {}) => ({ taskId: a.task_id ?? a.taskId, limit: a.limit }),
  ackFeedback: (a = {}) => ({ taskId: a.task_id ?? a.taskId }),
  // v2.2.0（P1-3）：续租要带上调用者身份，否则任何一个会话都能给任意卡续命。
  // 工具 schema 的 required 仍然只有 task_id（旧调用方式不变），身份是可选申报：
  // Worker 会话传自己的 session id，人在面板上续租传 human=true。
  heartbeat: (a = {}) => ({
    taskId: a.task_id ?? a.taskId,
    workerSession: a.worker_session ?? a.workerSession,
    agentId: a.agent_id ?? a.agentId,
    human: a.human ?? false,
    by: a.by,
  }),
  reclaimStale: (a = {}) => ({
    dryRun: a.dry_run ?? a.dryRun ?? false,
    redispatch: a.redispatch ?? false,
  }),
  captureRequest: (a = {}) => ({
    text: a.text,
    message: a.message,
    sessionId: a.session_id ?? a.sessionId,
    agentId: a.agent_id ?? a.agentId,
    source: a.source,
  }),
  requests: (a = {}) => ({ status: a.status === 'all' ? undefined : (a.status ?? 'open') }),
  analyzeRequest: (a = {}) => ({ requestId: a.request_id ?? a.requestId }),
  ingestRequest: (a = {}) => ({
    requestId: a.request_id ?? a.requestId,
    projectId: a.project_id ?? a.projectId,
    tasks: a.tasks,
    autoDispatch: a.auto_dispatch ?? a.autoDispatch ?? false,
  }),
  ignoreRequest: (a = {}) => ({ requestId: a.request_id ?? a.requestId, reason: a.reason }),
  scanSessions: (a = {}) => ({
    maxSessions: a.max_sessions ?? a.maxSessions,
    hours: a.hours ?? null,
    workspace: a.workspace ?? null,
    minChars: a.min_chars ?? a.minChars ?? 10,
    persist: a.persist ?? true,
    limit: a.limit ?? 20,
  }),
  rolePanel: (a = {}) => ({ roleId: a.role_id ?? a.roleId ?? a.role, limit: a.limit }),
  selfCheck: (a = {}) => ({ taskId: a.task_id ?? a.taskId }),
  watchdog: (a = {}) => ({
    staleMinutes: a.stale_minutes ?? a.staleMinutes ?? null,
  }),
  rules: (a = {}) => {
    const patch = {};
    if (a.stale_minutes !== undefined || a.staleMinutes !== undefined) {
      patch.staleMinutes = a.stale_minutes ?? a.staleMinutes;
    }
    if (Object.prototype.hasOwnProperty.call(a, 'router_prompt_extra')) patch.routerPromptExtra = a.router_prompt_extra;
    else if (Object.prototype.hasOwnProperty.call(a, 'routerPromptExtra')) patch.routerPromptExtra = a.routerPromptExtra;
    const action = String(a.action ?? (Object.keys(patch).length ? 'set' : 'list'));
    return { action, patch };
  },
  setRole: (a = {}) => {
    // 只带上真正传了的字段：upsertRole 以「字段是否出现」判断是否覆盖，
    // 传 undefined 会把角色名清空。
    const patch = { id: a.id ?? a.role };
    if (a.name !== undefined) patch.name = a.name;
    if (a.kinds !== undefined) patch.kinds = a.kinds;
    if (a.capacity !== undefined) patch.capacity = a.capacity;
    if (a.enabled !== undefined) patch.enabled = a.enabled;
    if (a.note !== undefined) patch.note = a.note;
    return patch;
  },
};

/** Exported so the HTTP layer speaks the exact same vocabulary as the tools. */
export const toCoreArgs = fromSpec;

/**
 * Tool definitions for the DSH host. Parameter names follow the product spec
 * exactly (`title/desc/acceptance_criteria`, `task_id/worker_id/target_files`,
 * `art_url/summary/self_check_result`, `status/feedback`, `resource_path/agent_id`,
 * `project_id`) so the Router prompt and the MCP variant stay word-for-word
 * compatible.
 */
export function createButlerTools(core) {
  const renderGate = (report) => (report ? formatGateReport(report) : '（未执行闸门）');

  return [
    {
      name: 'butler_add_task',
      description:
        'Create a task card on the Butler board (status=queue). Router-only entry point. acceptance_criteria is REQUIRED and is executed as a cheap rule engine, so write one rule per line: "require: <substring>", "forbid: <substring>", "regex: /pat/flags", "json: {\"required\":[\"a\"]}", "min_bytes: N", "file: <workspace-relative path>". Lines without a known prefix are kept as notes and are NOT machine-checked.',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'One-line goal. Keep it imperative: "add dark mode to hero section".' },
          desc: { type: 'string', description: 'Constraints and boundaries. Do NOT paste conversation history here — that defeats context isolation.' },
          acceptance_criteria: {
            type: 'string',
            description: 'Newline-separated rule DSL (see tool description). This is the hard gate the Router will re-check on submit.',
          },
          project_id: { type: 'string', description: 'Optional project bucket, default "main".' },
        },
        required: ['title', 'acceptance_criteria'],
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            ok: { type: 'boolean' },
            id: { type: 'string' },
            parsedRules: { type: 'array' },
            autoDispatch: { type: 'object' },
          },
        },
        render: (_args, result) => {
          const auto = result.autoDispatch ?? null;
          // v1.8.0：建卡即自动派发，回执必须说清「派给谁了 / 为什么没派」，
          // 否则调用方会以为还得自己再点一次派发（用户提的就是这个问题）。
          const tail = !auto || (auto.ran === false && auto.reason === 'disabled')
            ? '\n自动派发已关闭，卡片停在待处理，等人手动派发'
            : auto.ok
              ? `\n已自动派发给 ${auto.workerName ? `${auto.workerName}（${auto.workerId}）` : auto.workerId}（识别为${auto.kindLabel ?? auto.kind}活）${auto.targetFiles?.length ? `，锁定 ${auto.targetFiles.join(', ')}` : ''}`
              : `\n自动派发失败：${auto.code}${auto.reason ? ` · ${auto.reason}` : ''}（卡片仍在待处理，可手动派发）`;
          return [text(`任务已创建 ${result.id}（${result.projectId}）status=${result.status}${tail}\n可机判规则 ${result.parsedRules?.length ?? 0} 条${result.parsedNotes?.length ? `，仅提示 ${result.parsedNotes.length} 行` : ''}`)];
        },
      },
      isConcurrencySafe: () => false,
      timeoutMs: 30000,
      async execute(args) {
        return ok(core.addTask(fromSpec.addTask(args)));
      },
    },

    {
      name: 'butler_dispatch_task',
      description:
        'Move a queued task to work, lock its target files, and (v2.1.0) spawn an isolated worker session named worker-<taskId> that receives ONLY goal + acceptance + file list as its first message — never the chat history. The card also gets a Mandate (授权范围) and a lease; the worker must call butler_heartbeat before the lease expires or the card is reclaimed. Pass spawn:false to book the card without opening a session. Fails with RESOURCE_LOCKED when a target file is owned by another worker, or OUTSIDE_MANDATE when target_files fall outside scope.',
      parameters: {
        type: 'object',
        properties: {
          task_id: { type: 'string', description: 'Card id, e.g. "t-001".' },
          worker_id: { type: 'string', description: 'Worker identity, e.g. "frontend" or "workbuddy-frontend".' },
          target_files: {
            type: 'array',
            items: { type: 'string' },
            description: 'Workspace-relative files this worker will write. Each one gets a lock and must stay inside scope.',
          },
          scope: {
            type: 'array',
            items: { type: 'string' },
            description: 'Mandate 授权范围：允许改动的文件或目录前缀。省略则等于 target_files。传空数组表示「不声明范围」。',
          },
          mandate_hours: { type: 'number', description: '授权有效期（小时，默认 24）。过期后重新派发会被 MANDATE_EXPIRED 拒绝；提交工件时越界/过期只留痕，不拒绝交付。' },
          spawn: { type: 'boolean', description: 'false = 只记账不开执行体；省略则按板级 spawnWorkers 设置。' },
          force: {
            type: 'boolean',
            description:
              'v2.2.0：解除 spawn_blocked（连续申请失败被阻断）或跳过重派退避。只在人确认宿主已修好时使用；每次都会被记为一次显式强制。',
          },
        },
        required: ['task_id', 'worker_id'],
      },
      output: {
        schema: {
          type: 'object',
          properties: { ok: { type: 'boolean' }, task: { type: 'object' }, locks: { type: 'array' }, worker: { type: 'object' } },
        },
        render: (_args, result) => {
          const worker = result.worker ?? null;
          const lines = [
            `已派发 ${result.task.id} -> ${result.task.workerId}（第 ${result.task.attempt} 次）`,
            `status=${result.task.status}｜锁定 ${result.locks.length} 个资源: ${result.locks.map((lock) => lock.resource).join(', ') || '无'}`,
          ];
          if (worker?.sessionId && worker.delivered) lines.push(`执行体 ${worker.sessionId} 已收到派活消息（上下文从零开始）`);
          else if (worker?.sessionId) lines.push(`执行体 ${worker.sessionId} 已创建，但派活消息没送到：${worker.code} · ${worker.reason ?? ''}`);
          else lines.push(`未开执行体：${worker?.code ?? 'SPAWN_SKIPPED'}${worker?.reason ? ` · ${worker.reason}` : ''}`);
          if (result.task.spawnBlocked) {
            lines.push(
              `⚠ 执行体已阻断（连续 ${result.task.spawnFailCount} 次失败：${result.task.workerSpawnError ?? '?'}）。修好宿主后带 force:true 重派，或让 Router 换角色。`,
            );
          } else if (result.task.retryNotBefore) {
            lines.push(`下次自动重派最早 ${result.task.retryNotBefore}（退避中；急用可带 force:true）。`);
          }
          if (result.task.mandateNote) lines.push(result.task.mandateNote);
          if (result.task.lease?.expiresAt) lines.push(`租约到 ${result.task.lease.expiresAt}（到期不续就是真断了，会被回收重派）`);
          return [text(lines.join('\n'))];
        },
      },
      isConcurrencySafe: () => false,
      timeoutMs: 45000,
      async execute(args) {
        const options = fromSpec.dispatchTask(args);
        const result =
          typeof core.dispatchTaskSpawned === 'function'
            ? await core.dispatchTaskSpawned(options)
            : core.dispatchTask(options);
        return ok(result);
      },
    },

    {
      name: 'butler_submit_artifact',
      description:
        'Worker-side: submit the produced artifact reference plus a short summary, moving the card to review. Put long output on disk and pass its workspace-relative path (it is registered as art://<project>/<artId>) — do NOT paste the whole document into summary. The response carries gateReport, the rule-engine verdict the Router will use instead of reading the artifact.',
      parameters: {
        type: 'object',
        properties: {
          task_id: { type: 'string', description: 'Card id being submitted.' },
          art_url: { type: 'string', description: 'Workspace-relative file path, or an existing art:// ref.' },
          summary: { type: 'string', description: 'Short human summary (<= a few hundred chars). Long text belongs in the artifact.' },
          self_check_result: { type: 'string', description: 'What the worker verified locally, e.g. "ran node --test: 12 passed".' },
        },
        required: ['task_id', 'art_url', 'summary'],
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            ok: { type: 'boolean' },
            task: { type: 'object' },
            gateReport: { type: 'object', properties: { passed: { type: 'boolean' }, evaluated: { type: 'number' } } },
          },
        },
        render: (_args, result) =>
          [
            text(
              `已提交 ${result.task.id}，art=${result.task.artifact?.ref}，status=${result.task.status}\n${renderGate(result.gateReport)}\n${
                result.gateReport?.passed ? '可以 approve。' : '闸门未过，应 reject 并给出具体修改意见。'
              }`,
            ),
          ],
      },
      isConcurrencySafe: () => false,
      timeoutMs: 60000,
      async execute(args) {
        return ok(core.submitArtifact(fromSpec.submitArtifact(args)));
      },
    },

    {
      name: 'butler_review_task',
      description:
        'Router-side review of a card in review status. approve passes it and — by default — immediately closes the card (status=cancelled, autoClosed=true) so finished work stops occupying a swim lane; pass keep_open=true to keep it visible under 已完成. reject REQUIRES feedback (empty feedback is an error) and sends it back to queue with attempt+1. approve is refused while the hard gate fails unless force=true, which is recorded in the journal. Read gateReport first — do not re-read the whole artifact.',
      parameters: {
        type: 'object',
        properties: {
          task_id: { type: 'string', description: 'Card id under review.' },
          status: { type: 'string', enum: ['approve', 'reject'], description: 'approve -> done, reject -> queue.' },
          feedback: { type: 'string', description: 'Required for reject: concrete, actionable fix list for the worker.' },
          force: { type: 'boolean', description: 'Override a failing gate on approve (audited in journal.jsonl).' },
          keep_open: { type: 'boolean', description: 'Keep an approved card under 已完成 instead of closing it. Use only when the user asked for an archive.' },
        },
        required: ['task_id', 'status'],
      },
      output: {
        schema: { type: 'object', properties: { ok: { type: 'boolean' }, decision: { type: 'string' }, task: { type: 'object' } } },
        render: (_args, result) =>
          [
            text(
              `${result.decision === 'approve' ? (result.autoClosed ? '通过并关闭' : '通过（留档）') : '驳回'} ${result.task.id} -> ${result.task.status}${result.task.lastFeedback && result.decision === 'reject' ? `\n反馈: ${result.task.lastFeedback}` : ''}\n释放锁: ${result.freedLocks?.join(', ') || '无'}${result.autoClosed ? '\n卡片已自动关闭，不再占泳道（要留档下次传 keep_open=true）' : ''}`,
            ),
          ],
      },
      isConcurrencySafe: () => false,
      timeoutMs: 30000,
      async execute(args) {
        return ok(core.reviewTask(fromSpec.reviewTask(args)));
      },
    },

    {
      name: 'butler_settings',
      description:
        'Read or change board settings. Three switches default true — auto_cancel_on_done (approve 后立刻关闭卡片), auto_ingest (需求进箱后立刻拆卡), auto_dispatch (建出来的卡按类型立刻派给对应部门) — plus capture_im, which defaults FALSE: QQ/IM 聊天机器人的话不进收件箱，由那个会话自己回答（打开才会收进来）。Pass any to change it; omit all to just read.',
      parameters: {
        type: 'object',
        properties: {
          auto_cancel_on_done: {
            type: 'boolean',
            description: 'true = approve 后立刻关闭卡片（默认）；false = 保留在已完成。省略则不改。',
          },
          auto_ingest: {
            type: 'boolean',
            description: 'true = 需求进箱即拆卡（默认）；false = 留在收件箱等人工拆解。省略则不改。',
          },
          auto_dispatch: {
            type: 'boolean',
            description: 'true = 建出来的卡按类型立刻派给对应部门（默认）；false = 卡片停在待处理，由人手动派发。省略则不改。',
          },
          capture_im: {
            type: 'boolean',
            description:
              'false = QQ/IM 聊天机器人的需求不进收件箱，由那个会话直接回答（默认）；true = 也收进来。省略则不改。',
          },
          spawn_workers: {
            type: 'boolean',
            description: 'true = 派发时真的向宿主申请隔离执行会话（默认）；false = 只记账，不开执行体。省略则不改。',
          },
          max_live_workers: {
            type: 'number',
            description: '同时活着的执行会话上限（0–10，默认 3）。到顶了卡留在 work，等下一次续跑。省略则不改。',
          },
          lease_minutes: {
            type: 'number',
            description: '租约时长（5–1440 分钟，默认 30）。到期不续租的卡会被 butler_reclaim_stale 回收重派。省略则不改。',
          },
        },
        required: [],
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            ok: { type: 'boolean' },
            autoCancelOnDone: { type: 'boolean' },
            autoIngest: { type: 'boolean' },
            autoDispatch: { type: 'boolean' },
            captureIm: { type: 'boolean' },
            spawnWorkers: { type: 'boolean' },
            maxLiveWorkers: { type: 'number' },
            leaseMinutes: { type: 'number' },
            settings: { type: 'object' },
          },
        },
        render: (_args, result) =>
          [text(
            [
              `完成即关闭：${result.autoCancelOnDone ? '开（approve 后自动收桌）' : '关（保留在已完成）'}`,
              `自动拆解派发：${result.autoIngest ? '开（进箱即建卡）' : '关（留在收件箱）'}`,
              `自动派发：${result.autoDispatch ? '开（建卡即按类型派给部门）' : '关（卡片停在待处理，等人派）'}`,
              `QQ/IM 需求：${result.captureIm ? '也进收件箱' : '不进收件箱（机器人自己答）'}`,
              `隔离执行体：${result.spawnWorkers ? `开（上限 ${result.maxLiveWorkers} 个）` : '关（只记账）'}`,
              `租约 ${result.leaseMinutes} 分钟`,
            ].join('｜') + (result.changed ? '（已更新）' : ''),
          )],
      },
      isConcurrencySafe: () => true,
      timeoutMs: 15000,
      async execute(args) {
        const a = args ?? {};
        const patch = {};
        if (Object.prototype.hasOwnProperty.call(a, 'auto_cancel_on_done')) patch.autoCancelOnDone = a.auto_cancel_on_done;
        else if (Object.prototype.hasOwnProperty.call(a, 'autoCancelOnDone')) patch.autoCancelOnDone = a.autoCancelOnDone;
        if (Object.prototype.hasOwnProperty.call(a, 'auto_ingest')) patch.autoIngest = a.auto_ingest;
        else if (Object.prototype.hasOwnProperty.call(a, 'autoIngest')) patch.autoIngest = a.autoIngest;
        if (Object.prototype.hasOwnProperty.call(a, 'auto_dispatch')) patch.autoDispatch = a.auto_dispatch;
        else if (Object.prototype.hasOwnProperty.call(a, 'autoDispatch')) patch.autoDispatch = a.autoDispatch;
        if (Object.prototype.hasOwnProperty.call(a, 'capture_im')) patch.captureIm = a.capture_im;
        else if (Object.prototype.hasOwnProperty.call(a, 'captureIm')) patch.captureIm = a.captureIm;
        if (Object.prototype.hasOwnProperty.call(a, 'spawn_workers')) patch.spawnWorkers = a.spawn_workers;
        else if (Object.prototype.hasOwnProperty.call(a, 'spawnWorkers')) patch.spawnWorkers = a.spawnWorkers;
        if (Object.prototype.hasOwnProperty.call(a, 'max_live_workers')) patch.maxLiveWorkers = a.max_live_workers;
        else if (Object.prototype.hasOwnProperty.call(a, 'maxLiveWorkers')) patch.maxLiveWorkers = a.maxLiveWorkers;
        if (Object.prototype.hasOwnProperty.call(a, 'lease_minutes')) patch.leaseMinutes = a.lease_minutes;
        else if (Object.prototype.hasOwnProperty.call(a, 'leaseMinutes')) patch.leaseMinutes = a.leaseMinutes;
        const changed = Object.keys(patch).length > 0;
        const settings = changed ? core.setSettings(patch) : core.settings();
        return ok({
          autoCancelOnDone: settings.autoCancelOnDone,
          autoIngest: settings.autoIngest,
          autoDispatch: settings.autoDispatch,
          captureIm: settings.captureIm,
          spawnWorkers: settings.spawnWorkers,
          maxLiveWorkers: settings.maxLiveWorkers,
          leaseMinutes: settings.leaseMinutes,
          settings,
          changed,
        });
      },
    },

    {
      name: 'butler_lock_resource',
      description:
        'Take a writer lock on a file (or any logical resource string) before editing it. Re-entrant for the same agent, conflicts with everyone else with a concrete holder name, and expires after ttl_ms so a dead worker cannot block the board forever.',
      parameters: {
        type: 'object',
        properties: {
          resource_path: { type: 'string', description: 'Workspace-relative path, e.g. "src/hero.jsx".' },
          agent_id: { type: 'string', description: 'Worker identity requesting the lock.' },
          ttl_ms: { type: 'number', description: 'Override the lock TTL (default from config).' },
        },
        required: ['resource_path', 'agent_id'],
      },
      output: {
        schema: { type: 'object', properties: { ok: { type: 'boolean' }, lock: { type: 'object' } } },
        render: (_args, result) =>
          [text(`已锁定 ${result.lock.resource} -> ${result.lock.agentId}（${result.lock.reentrant ? '续期' : '新锁'}，到期 ${new Date(result.lock.expiresAt).toISOString()}）`)],
      },
      isConcurrencySafe: () => false,
      timeoutMs: 30000,
      async execute(args) {
        return ok(core.lockResource(fromSpec.lockResource(args)));
      },
    },

    {
      name: 'butler_unlock_resource',
      description: 'Release one lock this agent owns. Fails loudly if the lock belongs to a different agent rather than silently stealing it.',
      parameters: {
        type: 'object',
        properties: {
          resource_path: { type: 'string', description: 'The path that was locked.' },
          agent_id: { type: 'string', description: 'The holder that releases it.' },
        },
        required: ['resource_path', 'agent_id'],
      },
      output: {
        schema: { type: 'object', properties: { ok: { type: 'boolean' }, released: { type: 'boolean' } } },
        render: (_args, result) => [text(result.released ? `已释放 ${result.resource}` : `未释放：${result.reason}`)],
      },
      isConcurrencySafe: () => false,
      timeoutMs: 30000,
      async execute(args) {
        return ok(core.unlockResource(fromSpec.unlockResource(args)));
      },
    },

    {
      name: 'butler_collect_results',
      description:
        'Router-side roll-up: compact per-card results (status, worker, art:// ref, gate verdict, short summary) plus queue/work counts. Returns refs and summaries only — read an artifact with butler_read_artifact when, and only when, you actually need its body.',
      parameters: {
        type: 'object',
        properties: {
          project_id: { type: 'string', description: 'Project bucket, default "main".' },
        },
      },
      output: {
        schema: { type: 'object', properties: { ok: { type: 'boolean' }, stats: { type: 'object' }, results: { type: 'array' } } },
        render: (_args, result) => {
          const lines = [
            `项目 ${result.projectId}｜queue ${result.stats.queue} / work ${result.stats.work} / review ${result.stats.review} / done ${result.stats.done}`,
          ];
          if (!result.results.length) lines.push('暂无已提交结果。');
          for (const item of result.results) {
            lines.push(`- ${item.id} [${laneLabel(item.status)}] ${item.title} @${item.worker ?? '-'} art=${item.artifact ?? '-'} gate=${item.gatePassed === null ? 'n/a' : item.gatePassed ? 'pass' : 'FAIL'}`);
          }
          if (result.pendingCount) lines.push(`待处理 ${result.pendingCount} 张：${result.pending.map((task) => task.id).join(', ')}`);
          if (result.locks.length) lines.push(`在锁资源 ${result.locks.length} 个`);
          return [text(lines.join('\n'))];
        },
      },
      isConcurrencySafe: () => true,
      timeoutMs: 30000,
      async execute(args) {
        return ok(core.collectResults(fromSpec.collectResults(args)));
      },
    },

    {
      name: 'butler_list_tasks',
      description: 'List cards with their lane, worker, attempt and gate verdict. Optional project and status filters. Cheap: never reads artifact bodies.',
      parameters: {
        type: 'object',
        properties: {
          project_id: { type: 'string', description: 'Restrict to one project.' },
          status: { type: 'string', enum: ['queue', 'work', 'review', 'done', 'cancelled'], description: 'Restrict to one lane.' },
        },
      },
      output: {
        schema: { type: 'object', properties: { ok: { type: 'boolean' }, count: { type: 'number' }, tasks: { type: 'array' } } },
        render: (_args, result) =>
          [
            text(
              result.count
                ? result.tasks
                    .map((task) => `${task.id} [${laneLabel(task.status)}] ${task.title} @${task.workerId ?? '-'} attempt=${task.attempt} gate=${task.gate ? (task.gate.passed ? 'pass' : 'FAIL') : 'n/a'}`)
                    .join('\n')
                : '（没有匹配的任务）',
            ),
          ],
      },
      isConcurrencySafe: () => true,
      timeoutMs: 30000,
      async execute(args) {
        return ok(core.listTasks(fromSpec.listTasks(args)));
      },
    },

    {
      name: 'butler_read_artifact',
      description:
        'Read an artifact body by art:// ref or workspace-relative path, bounded by max_bytes and reporting truncation. Use it deliberately — this is the expensive path that context isolation exists to avoid.',
      parameters: {
        type: 'object',
        properties: {
          art_url: { type: 'string', description: 'art://<project>/<artId> or a workspace-relative path.' },
          max_bytes: { type: 'number', description: 'Upper bound on bytes returned (defaults to config max, 2 MiB).' },
        },
        required: ['art_url'],
      },
      output: {
        schema: { type: 'object', properties: { ok: { type: 'boolean' }, ref: { type: 'string' }, bytes: { type: 'number' }, text: { type: 'string' } } },
        render: (_args, result) =>
          [
            text(
              `${result.ref}（${result.bytes} 字节${result.truncated ? '，已截断' : ''}）\n${result.text.slice(0, 16000)}${
                result.text.length > 16000 ? '\n…[卡片内展示已截断，完整内容见文件]' : ''
              }`,
            ),
          ],
      },
      isConcurrencySafe: () => true,
      timeoutMs: 30000,
      async execute(args) {
        return ok(core.readArtifact(fromSpec.readArtifact(args)));
      },
    },

    {
      name: 'butler_cancel_task',
      description:
        'Cancel a card outright (queue/work/review → cancelled) and release its locks. Use it only when the requirement is void, the card is a duplicate, or it was dispatched by mistake. If the work is merely wrong, do NOT cancel: use butler_review_task with status="reject" so the worker gets concrete feedback and the card returns to the queue.',
      parameters: {
        type: 'object',
        properties: {
          task_id: { type: 'string', description: 'Card id, e.g. "t-001".' },
          reason: { type: 'string', description: 'Why the card is void. Short; it is journalled.' },
        },
        required: ['task_id'],
      },
      output: {
        schema: { type: 'object', properties: { ok: { type: 'boolean' }, task: { type: 'object' }, freedLocks: { type: 'array' } } },
        render: (_args, result) =>
          [text(`已取消 ${result.task.id}（status=${laneLabel(result.task.status)}，释放锁 ${result.freedLocks.length} 个）`)],
      },
      isConcurrencySafe: () => false,
      timeoutMs: 30000,
      async execute(args) {
        return ok(core.cancelTask(fromSpec.cancelTask(args)));
      },
    },

    {
      name: 'butler_log_event',
      description:
        'Worker-only: append one line to the task side-channel (compile retries, tool chatter, self-check notes). Returns a tiny receipt (ref + bytes) and NOTHING of the message, so this noise never enters the Router context. The Router only ever sees the event count and the isolated character total.',
      parameters: {
        type: 'object',
        properties: {
          task_id: { type: 'string', description: 'Card this event belongs to.' },
          level: { type: 'string', enum: ['info', 'warn', 'error'], description: 'Severity, default info.' },
          message: { type: 'string', description: 'One line of runtime noise. Keep it a line, not a document.' },
          worker_id: { type: 'string', description: 'Optional worker label; defaults to the card worker.' },
        },
        required: ['task_id', 'message'],
      },
      output: {
        schema: { type: 'object', properties: { ok: { type: 'boolean' }, ref: { type: 'string' }, bytes: { type: 'number' } } },
        render: (_args, result) => [text(`${result.taskId} 旁路已记录 ${result.level}（${result.bytes} 字节，ref=${result.ref}）`)],
      },
      isConcurrencySafe: () => true,
      timeoutMs: 15000,
      async execute(args) {
        return ok(core.logEvent(fromSpec.logEvent(args)));
      },
    },

    {
      name: 'butler_worker_logs',
      description:
        'Worker-only: pull the tail of its own side-channel. Use it inside the worker to inspect its own retries; the Router should not call this (that would defeat the bypass).',
      parameters: {
        type: 'object',
        properties: {
          task_id: { type: 'string', description: 'Card id.' },
          limit: { type: 'number', description: 'How many trailing events, default 20.' },
        },
        required: ['task_id'],
      },
      output: {
        schema: { type: 'object', properties: { ok: { type: 'boolean' }, count: { type: 'number' }, events: { type: 'array' } } },
        render: (_args, result) => [
          text(
            result.count
              ? result.events.map((event) => `${event.at} [${event.level}] ${event.message}`).join('\n')
              : '（旁路暂无事件）',
          ),
        ],
      },
      isConcurrencySafe: () => true,
      timeoutMs: 15000,
      async execute(args) {
        return ok(core.workerLogs(fromSpec.workerLogs(args)));
      },
    },

    {
      name: 'butler_ack_feedback',
      description:
        'Router-only: acknowledge the pending rejection notices for one card after acting on them, clearing them from the inbox. Call it when you have re-dispatched or cancelled the card, so the inbox does not keep nagging you.',
      parameters: {
        type: 'object',
        properties: {
          task_id: { type: 'string', description: 'Card whose rejection notices are handled.' },
        },
        required: ['task_id'],
      },
      output: {
        schema: { type: 'object', properties: { ok: { type: 'boolean' }, removed: { type: 'number' }, remaining: { type: 'number' } } },
        render: (_args, result) =>
          [text(`已处理 ${result.taskId} 的 ${result.removed} 条打回意见（收件箱剩余 ${result.remaining} 条）`)],
      },
      isConcurrencySafe: () => false,
      timeoutMs: 15000,
      async execute(args) {
        return ok(core.ackFeedback(fromSpec.ackFeedback(args)));
      },
    },

    {
      name: 'butler_capture_request',
      description:
        'Fallback-only: put one requirement into the inbox by hand. The inbox fills itself from the conversation (agent/inbox/inserted), so use this ONLY when no host event is available — e.g. the standalone MCP server, or the user pasted a requirement outside the normal chat turn. Never use it to rewrite what the user said: store their words, not your summary.',
      parameters: {
        type: 'object',
        properties: {
          text: { type: 'string', description: 'The requirement, verbatim (at least 8 characters).' },
        },
        required: ['text'],
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            ok: { type: 'boolean' },
            captured: { type: 'boolean' },
            duplicate: { type: 'boolean' },
            open: { type: 'number' },
          },
        },
        render: (_args, result) => {
          if (result.duplicate) return [text(`已在收件箱里（10 分钟内同文去重，待拆解 ${result.open} 条）`)];
          if (!result.captured) return [text(`未入箱（${result.reason ?? 'unknown'}，待拆解 ${result.open} 条`)];
          // v1.7.0：入箱后若开了 autoIngest，这里要如实说它已经自己拆卡派发了，
          // 否则调用方会以为还躺在收件箱里等人拆。
          const auto = result.auto;
          if (auto?.ran && !auto.failed) {
            const okCount = (auto.dispatched ?? []).filter((item) => item.ok).length;
            const roles = (auto.dispatched ?? []).filter((item) => item.ok).map((item) => item.workerId);
            return [text(
              `已入箱 ${result.entry.id}（${result.entry.chars} 字）→ 自动拆卡 ${auto.count ?? auto.taskIds?.length ?? 0} 张，已派发 ${okCount} 张${roles.length ? `（${roles.join('、')}）` : ''}`,
            )];
          }
          if (auto?.failed) {
            return [text(`已入箱 ${result.entry.id}，但自动拆解失败：${auto.code}（${auto.reason ?? ''}）——留在收件箱等人工拆解`)];
          }
          return [text(`已入箱 ${result.entry.id}（${result.entry.chars} 字，待拆解 ${result.open} 条）`)];
        },
      },
      isConcurrencySafe: () => true,
      timeoutMs: 15000,
      async execute(args) {
        return ok(core.captureRequest(fromSpec.captureRequest({ ...args, source: 'tool' })));
      },
    },

    {
      name: 'butler_open_requests',
      description:
        'Router-only: read the requirement inbox — every user request detected from the conversation, already classified. Each open entry carries its kind, suggested acceptance criteria, how many cards it would split into, and the suggested role. Call this at the start of a turn instead of asking the user to retype their request.',
      parameters: {
        type: 'object',
        properties: {
          status: { type: 'string', enum: ['open', 'ingested', 'ignored', 'all'], description: 'Default open.' },
          limit: { type: 'number', description: 'Max entries returned, default 10.' },
        },
      },
      output: {
        schema: {
          type: 'object',
          properties: { ok: { type: 'boolean' }, count: { type: 'number' }, requests: { type: 'array' } },
        },
        render: (_args, result) => {
          if (!result.requests.length) return [text('需求收件箱为空：等用户提出下一个需求，系统会自动捕获。')];
          return result.requests.map((row) =>
            text(
              `${row.id} · ${row.kindLabel ?? '未分类'} · ${row.cards} 卡 · 建议角色 ${row.roleName ?? '—'} · ${row.chars} 字`
              + ` · ${row.timeLabel ?? '—'} · ${row.sessionLabel ?? (row.isCurrentSession ? '当前会话' : '—')}`
              + `\n   「${row.preview}」`
              + (row.acceptance ? `\n   建议验收：${row.acceptance.split('\n').join(' / ')}` : ''),
            ),
          );
        },
      },
      isConcurrencySafe: () => true,
      timeoutMs: 15000,
      async execute(args) {
        const { status } = fromSpec.requests(args);
        const rows = core.requests({ status });
        const limit = Math.max(1, Math.min(50, Number(args?.limit) || 10));
        const requests = rows.requests.slice(0, limit).map((row) => {
          let plan = null;
          if (row.status === 'open') {
            try {
              plan = core.analyzeRequest({ requestId: row.id }).plan;
            } catch {
              plan = null;
            }
          }
          return {
            id: row.id,
            at: row.at,
            // 什么时候提的（早上/中午/晚上）——收件箱是人的时间线，不是秒级日志
            timeLabel: row.timeLabel ?? null,
            // 哪个会话提的：当前会话 vs 历史会话（挖掘出来的）
            sessionId: row.sessionId ?? null,
            sessionTitle: row.sessionTitle ?? null,
            sessionLabel: row.sessionLabel ?? null,
            isCurrentSession: Boolean(row.isCurrentSession),
            status: row.status,
            chars: row.chars,
            preview: row.text.slice(0, 160),
            kind: plan?.kind ?? row.kind ?? null,
            kindLabel: plan?.kindLabel ?? null,
            // `plan.role` 是角色 id 字符串（契约见 core.#planFor），不是对象
            role: plan?.role ?? row.role ?? null,
            roleName: plan?.roleName ?? null,
            // 与 /api/requests 同名，UI 与 Router 读同一字段
            suggestedRole: plan?.roleName ?? plan?.role ?? null,
            cards: plan?.cards?.length ?? (row.taskIds ?? []).length,
            acceptance: plan?.acceptance ?? null,
            paths: plan?.paths ?? [],
          };
        });
        return ok({ requests, count: requests.length, summary: rows.summary });
      },
    },

    {
      name: 'butler_ingest_request',
      description:
        'Router-only: turn one inbox request into queue cards. Without `tasks` the analyzer decides the split (one card, or one per enumerated sub-item) and writes acceptance criteria you can then hard-gate. Pass `tasks` only to override titles/criteria. Cards land in `queue`; dispatch them separately.',
      parameters: {
        type: 'object',
        properties: {
          request_id: { type: 'string', description: 'Inbox entry id, e.g. r-001.' },
          project_id: { type: 'string', description: 'Target project, default the configured one.' },
          auto_dispatch: {
            type: 'boolean',
            description: 'Dispatch each new card to its suggested role right away (one step instead of two).',
          },
          tasks: {
            type: 'array',
            description: 'Optional override: [{ title, desc, acceptance_criteria, suggested_role }].',
            items: {
              type: 'object',
              properties: {
                title: { type: 'string' },
                desc: { type: 'string' },
                acceptance_criteria: { type: 'string' },
                suggested_role: { type: 'string' },
              },
            },
          },
        },
        required: ['request_id'],
      },
      output: {
        schema: {
          type: 'object',
          properties: { ok: { type: 'boolean' }, count: { type: 'number' }, tasks: { type: 'array' } },
        },
        render: (_args, result) => {
          // 派发结果必须出现在回执里：否则调用方只能靠下一次轮询才知道卡片进没进 work。
          const dispatched = Array.isArray(result.dispatched) ? result.dispatched : [];
          const okDispatch = dispatched.filter((item) => item?.ok);
          const failed = dispatched.filter((item) => !item?.ok);
          const parts = [
            `已拆解 ${result.request.id}（${result.plan.kindLabel}）→ 建卡 ${result.count} 张：`
              + result.tasks.map((task) => `${task.id}「${task.title}」`).join('、'),
          ];
          if (okDispatch.length > 0) {
            parts.push(`已派发 ${okDispatch.length} 张（${okDispatch.map((item) => `${item.taskId}→${item.workerId ?? '?'}`).join('、')}）`);
          }
          if (failed.length > 0) {
            parts.push(`未派发 ${failed.length} 张（${failed.map((item) => `${item.taskId}:${item.code ?? 'FAILED'}`).join('、')}）`);
          }
          if (dispatched.length === 0) parts.push('未自动派发');
          if (result.plan.role) parts.push(`建议角色 ${result.plan.roleName ?? result.plan.role}`);
          return [text(parts.join('｜'))];
        },
      },
      isConcurrencySafe: () => false,
      timeoutMs: 30000,
      async execute(args) {
        return ok(core.ingestRequest(fromSpec.ingestRequest(args)));
      },
    },

    {
      name: 'butler_ignore_request',
      description:
        'Router-only: drop an inbox request without creating cards (duplicate, already done, chit-chat). Prefer this over leaving stale entries open — the panel shows an open count.',
      parameters: {
        type: 'object',
        properties: {
          request_id: { type: 'string', description: 'Inbox entry id.' },
          reason: { type: 'string', description: 'Why it is not work, e.g. 重复需求 / 已在 t-004 覆盖.' },
        },
        required: ['request_id'],
      },
      output: {
        schema: { type: 'object', properties: { ok: { type: 'boolean' }, summary: { type: 'object' } } },
        render: (_args, result) => [text(`已忽略 ${result.request.id}（待拆解剩 ${result.summary.count} 条）`)],
      },
      isConcurrencySafe: () => false,
      timeoutMs: 15000,
      async execute(args) {
        return ok(core.ignoreRequest(fromSpec.ignoreRequest(args)));
      },
    },

    {
      name: 'butler_roster',
      description:
        'Router-only: inspect or tune the org structure. `action:list` returns roles with capacity and current load; `action:set` creates/updates one role (kinds/capacity/enabled). Use it when one lane is overloaded or a new kind of work appears.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list', 'set'], description: 'Default list.' },
          role: { type: 'string', description: 'Role id for set, e.g. frontend.' },
          name: { type: 'string', description: 'Display name.' },
          kinds: { type: 'array', items: { type: 'string' }, description: 'Kinds it accepts: code|doc|research|design|ops.' },
          capacity: { type: 'number', description: 'Concurrent cards it can hold.' },
          enabled: { type: 'boolean', description: 'Take it out of rotation when false.' },
          note: { type: 'string', description: 'Free-form note.' },
        },
      },
      output: {
        schema: { type: 'object', properties: { ok: { type: 'boolean' }, roles: { type: 'array' }, totals: { type: 'object' } } },
        render: (_args, result) =>
          [
            text(
              (result.roles ?? [])
                .map((role) => `${role.enabled === false ? '·' : '●'} ${role.id}「${role.name}」 ${role.inflight}/${role.capacity}${role.overloaded ? ' 超载' : ''} · ${(role.kinds ?? []).join('/')}`)
                .join('\n')
              + `\n合计：${result.totals?.roles ?? 0} 个角色 · 在制 ${result.totals?.inflight ?? 0} · 容量 ${result.totals?.capacity ?? 0}`,
            ),
          ],
      },
      isConcurrencySafe: () => true,
      timeoutMs: 15000,
      async execute(args) {
        if (String(args?.action ?? 'list') === 'set') {
          return ok(core.setRole(fromSpec.setRole(args)));
        }
        return ok(core.roster());
      },
    },
    {
      name: 'butler_scan_sessions',
      description:
        'Router-only: mine ALREADY-WRITTEN DSH conversations for requirements the user stated but nobody carded yet. Reads the session archives (read-only) and, by default, files new findings into the requirement inbox so they show up as 待拆解. Use it when the inbox is empty but the project clearly has backlog, when the user says "按照之前会话里的需求" / "把之前的活接上", or right after a restart. `persist:false` previews without writing. Findings are deduped forever by exact text, so calling it again is cheap and safe.',
      parameters: {
        type: 'object',
        properties: {
          max_sessions: { type: 'number', description: 'How many newest conversations to read (default 8, max 40).' },
          hours: { type: 'number', description: 'Only conversations modified in the last N hours (default: no limit).' },
          workspace: { type: 'string', description: 'Restrict to one workspace directory, e.g. "C:\\SSP\\E". Default: all workspaces.' },
          min_chars: { type: 'number', description: 'Ignore candidate messages shorter than this (default 10).' },
          limit: { type: 'number', description: 'Max candidates to file (default 20).' },
          persist: { type: 'boolean', description: 'Default true. false = preview only, nothing written.' },
        },
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            ok: { type: 'boolean' },
            scanned: { type: 'number' },
            candidates: { type: 'number' },
            added: { type: 'number' },
            open: { type: 'number' },
            sessions: { type: 'array' },
          },
        },
        render: (_args, result) =>
          [
            text(
              `扫描 ${result.scanned ?? 0} 个会话（${result.elapsedMs ?? 0}ms）· 候选 ${result.candidates ?? 0} 条 · 新入箱 ${result.added ?? 0} 条 · 待拆解 ${result.open ?? 0} 条\n`
              + (result.sessions ?? [])
                  .slice(0, 8)
                  .map((session) => `  · ${String(session.title ?? '(无标题)').slice(0, 28)} — 需求 ${session.requirements ?? 0} 条`)
                  .join('\n')
              + `\n${result.hint ?? ''}`,
            ),
          ],
      },
      isConcurrencySafe: () => false,
      timeoutMs: 60000,
      async execute(args) {
        return ok(core.scanSessions(fromSpec.scanSessions(args)));
      },
    },
    {
      name: 'butler_role_panel',
      description:
        'Router-only: read one department role (frontend / backend / docs / research / review) as a live work panel — its in-flight cards, gate record, side-channel reasoning log and a merged timeline. Use it when the user asks "前端现在在干什么" / "看看研究角色的进度", or before rebalancing work with `butler_roster`. Read-only: it never dispatches or mutates cards.',
      parameters: {
        type: 'object',
        properties: {
          role: { type: 'string', description: 'Role id or name, e.g. "frontend" / "前端".' },
          limit: { type: 'number', description: 'How many timeline entries to return (default 60, max 400).' },
        },
        required: ['role'],
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            ok: { type: 'boolean' },
            role: { type: 'object' },
            counts: { type: 'object' },
            gate: { type: 'object' },
            sidechannel: { type: 'object' },
            timeline: { type: 'array' },
          },
        },
        render: (_args, result) => {
          const role = result.role ?? {};
          const counts = result.counts ?? {};
          const gate = result.gate ?? {};
          const side = result.sidechannel ?? {};
          const head =
            `${role.name ?? role.id ?? '角色'}（${role.id ?? '?'}）· 在制 ${counts.work ?? 0}/${role.capacity ?? '?'}` +
            ` · 待自查 ${counts.review ?? 0} · 已完成 ${counts.done ?? 0}` +
            ` · 闸门 ${gate.passed ?? 0}/${(gate.passed ?? 0) + (gate.failed ?? 0)}` +
            (side.events ? ` · 旁路 ${side.events} 条（${side.chars ?? 0} 字符）` : '');
          const lines = (result.timeline ?? [])
            .slice(0, 6)
            .map((item) => `  ${String(item.at ?? '').slice(11, 19)} [${item.label ?? item.type}] ${String(item.detail ?? '').slice(0, 80)}`);
          return [text([head, ...lines].join('\n'))];
        },
      },
      isConcurrencySafe: () => true,
      timeoutMs: 15000,
      async execute(args) {
        return ok(core.rolePanel(fromSpec.rolePanel(args)));
      },
    },

    {
      name: 'butler_self_check',
      description:
        'Check one card against the quality checklist before accepting it or submitting it: acceptance filled in, machine-checkable rules present, worker assigned, target files declared, artifact submitted, hard-gate result. Read-only — it never changes the card. Run it before `butler_review_task{status:"approve"}` so a rejection is a decision, not a surprise.',
      parameters: {
        type: 'object',
        properties: {
          task_id: { type: 'string', description: 'Card id, e.g. "t-003".' },
        },
        required: ['task_id'],
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            ok: { type: 'boolean' },
            taskId: { type: 'string' },
            status: { type: 'string' },
            passed: { type: 'boolean' },
            verdict: { type: 'string' },
            items: { type: 'array' },
          },
        },
        render: (_args, result) => {
          const lines = result.items.map(
            (item) => `${item.ok ? '✔' : item.required ? '✖' : '!'} ${item.label}${item.detail ? `：${item.detail}` : ''}`,
          );
          return [text(`${result.taskId} [${result.status}] ${result.verdict}（${result.okCount}/${result.total}）\n${lines.join('\n')}`)];
        },
      },
      isConcurrencySafe: () => true,
      timeoutMs: 15000,
      async execute(args) {
        return ok({ ok: true, ...core.selfCheck(fromSpec.selfCheck(args)) });
      },
    },

    {
      name: 'butler_watchdog',
      description:
        'Supervision sweep (v2.0.0): scan the whole board and report what is stuck — cards sitting in work/review longer than the stale threshold, work cards with no worker, failed auto-dispatches, review cards whose hard gate failed, inbox backlog, overloaded roles, too many concurrent sessions, error bursts. Read-only: it never cancels or re-dispatches anything, because a quiet Worker may simply be thinking. Returns findings with severity and a concrete `hint` for each. Run it when the user asks "是不是卡住了" / "还有哪些在跑", before reporting a batch of work as done, or on a periodic nudge.',
      parameters: {
        type: 'object',
        properties: {
          stale_minutes: {
            type: 'number',
            description: 'Override "no movement for N minutes = stuck" (default comes from settings, 45).',
          },
        },
        required: [],
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            ok: { type: 'boolean' },
            scanned: { type: 'number' },
            verdict: { type: 'string' },
            summary: { type: 'object' },
            findings: { type: 'array' },
          },
        },
        render: (_args, result) => {
          const head = `巡查 ${result.scanned} 张卡（卡住阈值 ${result.staleMinutes} 分钟）｜${result.verdict}`;
          if (result.findings.length === 0) return [text(`${head}\n没有需要处理的项。`)];
          const lines = result.findings.map(
            (item) => `[${item.severity}] ${item.detail}${item.hint ? `\n    → ${item.hint}` : ''}`,
          );
          return [text(`${head}\n${lines.join('\n')}`)];
        },
      },
      isConcurrencySafe: () => true,
      timeoutMs: 20000,
      async execute(args) {
        return ok({ ok: true, ...core.watchdog(fromSpec.watchdog(args)) });
      },
    },

    {
      name: 'butler_rules',
      description:
        'Read or change the runtime rules the Watchdog is allowed to touch (v2.0.0): `stale_minutes` (how long without movement counts as stuck) and `router_prompt_extra` (a short block appended to this Router\'s own instructions, for temporary process changes such as "先别自动派发给 docs"). Action "list" just reads. Pass an empty string to clear the extra rules and fall back to the reviewed defaults in `lib/config.js`. Do not use it to rewrite the base prompt.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list', 'set'], description: 'list (default) or set.' },
          stale_minutes: { type: 'number', description: 'How long without movement counts as stuck, 5–1440.' },
          router_prompt_extra: {
            type: 'string',
            description: 'Extra rules appended to the Router prompt; empty string clears them.',
          },
        },
        required: [],
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            ok: { type: 'boolean' },
            action: { type: 'string' },
            staleMinutes: { type: 'number' },
            routerPromptExtra: { type: 'string' },
            routerPromptExtraChars: { type: 'number' },
          },
        },
        render: (_args, result) => {
          const lines = [
            `卡住阈值：${result.staleMinutes} 分钟`,
            `临时规则：${result.routerPromptExtraChars ? `${result.routerPromptExtraChars} 字` : '（未设置）'}`,
          ];
          if (result.routerPromptExtraChars) lines.push(`— ${result.routerPromptExtra}`);
          if (result.action === 'set') lines.push('已更新（下一次组装提示词时生效）');
          return [text(lines.join('\n'))];
        },
      },
      isConcurrencySafe: () => false,
      timeoutMs: 15000,
      async execute(args) {
        const mapped = fromSpec.rules(args);
        if (mapped.action === 'set') {
          return ok({ ok: true, action: 'set', ...core.setRules(mapped.patch) });
        }
        return ok({ ok: true, action: 'list', ...core.rules() });
      },
    },

    {
      name: 'butler_heartbeat',
      description:
        'Renew the lease on a card you are working on (work/review). The lease is what makes "this card is being worked on" a claim with an expiry: miss it and butler_reclaim_stale will take the card back and hand it to someone else. Call it between long steps, not once at the start.',
      parameters: {
        type: 'object',
        properties: {
          task_id: { type: 'string', description: 'Card id you are holding, e.g. "t-007".' },
          worker_session: {
            type: 'string',
            description: 'Worker 会话 id（卡上 workerSession 的那个）。v2.2.0 起用来校验「你是不是这张卡的持有者」，不匹配会被 NOT_LEASE_OWNER 拒绝。',
          },
          human: { type: 'boolean', description: '人在面板上手动续租时传 true：人显式放行，并记为 human。' },
        },
        required: ['task_id'],
      },
      output: {
        schema: { type: 'object', properties: { ok: { type: 'boolean' }, task: { type: 'object' } } },
        render: (_args, result) =>
          [
            text(
              `已续租 ${result.task.id}（${result.task.workerId ?? '未指派'}）到 ${result.task.lease?.expiresAt ?? '?'}` +
                (result.task.leaseHeartbeatBy ? `（by ${result.task.leaseHeartbeatBy}）` : ''),
            ),
          ],
      },
      isConcurrencySafe: () => true,
      timeoutMs: 15000,
      async execute(args) {
        return ok(core.heartbeat(fromSpec.heartbeat(args)));
      },
    },

    {
      name: 'butler_reclaim_stale',
      description:
        'Reclaim cards whose lease expired: release their file locks and put them back in the queue (optionally re-dispatch to the same worker). This is the difference between 巡查 (只报) and 续跑 (真的动手): an expired lease means the holder promised to renew and did not, so it is not "maybe still thinking". Use dry_run first when unsure.',
      parameters: {
        type: 'object',
        properties: {
          dry_run: { type: 'boolean', description: 'true = 只列出会被回收的卡，不动板子（默认 false）。' },
          redispatch: { type: 'boolean', description: 'true = 回收后立刻按原 worker/建议角色重新派发（默认 false，留在待处理等人）。' },
        },
        required: [],
      },
      output: {
        schema: {
          type: 'object',
          properties: { ok: { type: 'boolean' }, count: { type: 'number' }, reclaimed: { type: 'array' }, redispatched: { type: 'array' } },
        },
        render: (_args, result) => {
          if (result.dryRun) {
            const ids = (result.stale ?? []).map((item) => `${item.taskId}(${item.workerId ?? '无主'})`).join('、');
            return [text(result.count === 0 ? '没有租约过期的卡。' : `预览：${result.count} 张卡会被回收：${ids}`)];
          }
          if (result.count === 0) return [text('没有租约过期的卡。')];
          const lines = [`已回收 ${result.reclaimed.length} 张（释放锁后回到待处理）`];
          for (const item of result.reclaimed) {
            lines.push(`- ${item.task.id}（原 ${item.task.lastWorkerId ?? '无主'}，释放 ${item.freedLocks.length} 个锁）`);
          }
          if (result.redispatched.length) {
            lines.push(`已重派 ${result.redispatched.length} 张：` + result.redispatched.map((item) => item.task?.id ?? item.taskId).join('、'));
          }
          const skipped = Array.isArray(result.skipped) ? result.skipped : [];
          if (skipped.length) {
            lines.push(`跳过 ${skipped.length} 张：` + skipped.map((item) => `${item.taskId}(${item.code})`).join('、'));
          }
          return [text(lines.join('\n'))];
        },
      },
      isConcurrencySafe: () => false,
      timeoutMs: 60000,
      async execute(args) {
        return ok({ ok: true, ...(await core.reclaimStale(fromSpec.reclaimStale(args))) });
      },
    },
  ];
}
