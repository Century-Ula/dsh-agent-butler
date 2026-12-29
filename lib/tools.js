import { formatGateReport } from './gates.js';
import { laneLabel } from './state-machine.js';

const text = (value) => ({ type: 'text', text: String(value) });

const ok = (value) => ({ ok: true, ...value });

/** v2.9.2：list_tasks 默认分页大小。563 张卡全量渲染约 82KB（≈27k token），
 * 默认只发 40 行 + 总数，Router 需要更多时按 next_offset 翻页或 limit:0。 */
const LIST_TASKS_DEFAULT_LIMIT = 40;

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
    if (a.parent_id !== undefined || a.parentId !== undefined) patch.parentId = a.parent_id ?? a.parentId;
    if (a.department_id !== undefined || a.departmentId !== undefined) patch.departmentId = a.department_id ?? a.departmentId;
    if (a.duties !== undefined) patch.duties = a.duties;
    if (a.oversight_capacity !== undefined || a.oversightCapacity !== undefined) patch.oversightCapacity = a.oversight_capacity ?? a.oversightCapacity;
    if (a.dispatchable !== undefined) patch.dispatchable = a.dispatchable;
    if (a.tier !== undefined) patch.tier = a.tier;
    if (a.human !== undefined) patch.human = a.human;
    if (a.agent_class !== undefined || a.agentClass !== undefined) patch.agentClass = a.agent_class ?? a.agentClass;
    if (a.group_id !== undefined || a.groupId !== undefined) patch.groupId = a.group_id ?? a.groupId;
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
        '建卡（status=queue），Router 专用入口。acceptance_criteria 必填，按行写机判规则：require:/forbid:/regex:/json:/min_bytes:/file:；无前缀的行只当提示、不机检。',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string', description: '一行目标，命令式。' },
          desc: { type: 'string', description: '约束与边界；别粘聊天史（会破坏上下文隔离）。' },
          acceptance_criteria: { type: 'string', description: '换行分隔的规则 DSL，提交时硬闸门。' },
          project_id: { type: 'string', description: '项目桶，默认 main。' },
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
        '把待处理卡转执行中：锁目标文件、开隔离执行体（只给目标+验收+文件表，不给聊天史）、写授权范围与租约（执行体须用 butler_heartbeat 续租，否则巡查回收）。spawn:false 只记账。错误：RESOURCE_LOCKED、OUTSIDE_MANDATE。',
      parameters: {
        type: 'object',
        properties: {
          task_id: { type: 'string', description: '卡 id，如 t-001。' },
          worker_id: { type: 'string', description: '可派单职位 id，如 tech-engineer。' },
          target_files: { type: 'array', items: { type: 'string' }, description: '要写的文件（工作区相对），每个加锁且须在范围内。' },
          scope: { type: 'array', items: { type: 'string' }, description: '授权允许改的文件/目录前缀；省略=target_files。' },
          mandate_hours: { type: 'number', description: '授权小时，默认 24；过期重派报 MANDATE_EXPIRED。' },
          spawn: { type: 'boolean', description: 'false=只记账；省略按板级 spawnWorkers。' },
          force: { type: 'boolean', description: '解除 spawn_blocked 或跳过重派退避，仅人确认宿主已修好时用。' },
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
        'Worker 侧交活：工件引用 + 短摘要（长文写文件传路径，别塞进 summary）。闸门只记录不过审，每次提交生成一张待自查交上级管理者。返回 status、gateReport、reviewAssignment。',
      parameters: {
        type: 'object',
        properties: {
          task_id: { type: 'string', description: '提交的卡 id。' },
          art_url: { type: 'string', description: '工作区相对路径或已有 art:// 引用。' },
          summary: { type: 'string', description: '几百字内的摘要，长文放工件里。' },
          self_check_result: { type: 'string', description: '本地自检结论，如 node --test 12 passed。' },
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
            autoApproved: { type: 'boolean' },
            autoClosed: { type: 'boolean' },
          },
        },
        render: (_args, result) => {
          const verdict = result.gateReport?.passed
            ? `闸门通过；已进入待自查，等待 ${result.reviewAssignment?.reviewerName ?? '人工'} 终审，不会自动通过。`
            : '闸门未过；已进入待自查，由上级管理者决定打回或上报，不会自动通过。';
          return [
            text(
              `已提交 ${result.task.id}，art=${result.task.artifact?.ref}，status=${result.task.status}\n${renderGate(result.gateReport)}\n${verdict}`,
            ),
          ];
        },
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
        '已停用：Router 没有终审权。终审由卡片直接上游管理者用 butler_manager_review 做；人工覆盖只在面板 /api/review。Router 调用会被 ROUTER_NOT_REVIEWER 拒绝。',
      parameters: {
        type: 'object',
        properties: {
          task_id: { type: 'string', description: '待审卡 id。' },
          status: { type: 'string', enum: ['approve', 'reject'], description: 'approve=完成，reject=回队列。' },
          feedback: { type: 'string', description: '驳回必填：具体可执行的修法清单。' },
          force: { type: 'boolean', description: '仅人工面板覆盖可用，Router 禁用。' },
          keep_open: { type: 'boolean', description: '通过后保留在已完成；仅用户要留档时用。' },
        },
        required: ['task_id', 'status'],
      },
      output: {
        schema: { type: 'object', properties: { ok: { type: 'boolean' }, decision: { type: 'string' }, task: { type: 'object' } } },
        render: (_args, result) =>
          [
            text(
              `${result.decision === 'approve' ? '通过（已完成，记录已保留）' : '驳回'} ${result.task.id} -> ${result.task.status}${result.task.lastFeedback && result.decision === 'reject' ? `\n反馈: ${result.task.lastFeedback}` : ''}\n释放锁: ${result.freedLocks?.join(', ') || '无'}`,
            ),
          ],
      },
      isConcurrencySafe: () => false,
      timeoutMs: 30000,
      async execute(args) {
        // v3：终审权归执行者的直接上游管理者；Router 只能查看与催办。
        const error = new Error('Router 不再拥有终审权：任务已交给直接上游管理者，请用 butler_self_check 查看，等待 or 催办对应管理者');
        error.code = 'ROUTER_NOT_REVIEWER';
        throw error;
      },
    },

    {
      name: 'butler_settings',
      description:
        '读或改看板设置。默认开：auto_cancel_on_done（完成卡收起为矮条，不删档）、auto_ingest、auto_dispatch、auto_delete_pending_requests；默认关：capture_im。另有 spawn_workers / max_live_workers / lease_minutes / max_cards_per_request。传参即改，全省略即读。',
      parameters: {
        type: 'object',
        properties: {
          auto_cancel_on_done: { type: 'boolean', description: 'true=完成卡收起为矮条（默认，只改展示）；false=完整展示。' },
          auto_ingest: { type: 'boolean', description: 'true=进箱即拆卡（默认）；false=留收件箱。' },
          auto_dispatch: { type: 'boolean', description: 'true=建卡即按类型派发（默认）；false=停在待处理。' },
          auto_delete_pending_requests: { type: 'boolean', description: 'true=自动删宽限期满的待处理信（默认）；false=保留。' },
          capture_im: { type: 'boolean', description: 'false=IM 机器人需求不进收件箱（默认）；true=也收。' },
          spawn_workers: { type: 'boolean', description: 'true=派发时真的申请执行会话（默认）；false=只记账。' },
          max_live_workers: { type: 'number', description: '并发执行会话上限，0–10，默认 3。' },
          lease_minutes: { type: 'number', description: '租约分钟，5–1440，默认 30；过期由 reclaim 回收。' },
          max_cards_per_request: { type: 'number', description: '单封需求拆卡上限，1–20，默认 20。' },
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
            autoDeletePendingRequests: { type: 'boolean' },
            captureIm: { type: 'boolean' },
            spawnWorkers: { type: 'boolean' },
            maxLiveWorkers: { type: 'number' },
            leaseMinutes: { type: 'number' },
            maxCardsPerRequest: { type: 'number' },
            settings: { type: 'object' },
          },
        },
        render: (_args, result) =>
          [text(
            [
              `完成即收起：${result.autoCancelOnDone ? '开（已完成卡收起为矮条，可展开）' : '关（完整展示已完成泳道）'}`,
              `自动拆解派发：${result.autoIngest ? '开（进箱即建卡）' : '关（留在收件箱）'}`,
              `自动派发：${result.autoDispatch ? '开（建卡即按类型派给部门）' : '关（卡片停在待处理，等人派）'}`,
              `自动删除待处理信件：${result.autoDeletePendingRequests ? '开' : '关（保留在待拆解）'}`,
              `QQ/IM 需求：${result.captureIm ? '也进收件箱' : '不进收件箱（机器人自己答）'}`,
              `隔离执行体：${result.spawnWorkers ? `开（上限 ${result.maxLiveWorkers} 个）` : '关（只记账）'}`,
              `租约 ${result.leaseMinutes} 分钟`,
              `单封自动拆卡上限 ${result.maxCardsPerRequest} 张`,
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
        if (Object.prototype.hasOwnProperty.call(a, 'auto_delete_pending_requests')) patch.autoDeletePendingRequests = a.auto_delete_pending_requests;
        else if (Object.prototype.hasOwnProperty.call(a, 'autoDeletePendingRequests')) patch.autoDeletePendingRequests = a.autoDeletePendingRequests;
        if (Object.prototype.hasOwnProperty.call(a, 'capture_im')) patch.captureIm = a.capture_im;
        else if (Object.prototype.hasOwnProperty.call(a, 'captureIm')) patch.captureIm = a.captureIm;
        if (Object.prototype.hasOwnProperty.call(a, 'spawn_workers')) patch.spawnWorkers = a.spawn_workers;
        else if (Object.prototype.hasOwnProperty.call(a, 'spawnWorkers')) patch.spawnWorkers = a.spawnWorkers;
        if (Object.prototype.hasOwnProperty.call(a, 'max_live_workers')) patch.maxLiveWorkers = a.max_live_workers;
        else if (Object.prototype.hasOwnProperty.call(a, 'maxLiveWorkers')) patch.maxLiveWorkers = a.maxLiveWorkers;
        if (Object.prototype.hasOwnProperty.call(a, 'lease_minutes')) patch.leaseMinutes = a.lease_minutes;
        else if (Object.prototype.hasOwnProperty.call(a, 'leaseMinutes')) patch.leaseMinutes = a.leaseMinutes;
        if (Object.prototype.hasOwnProperty.call(a, 'max_cards_per_request')) patch.maxCardsPerRequest = a.max_cards_per_request;
        else if (Object.prototype.hasOwnProperty.call(a, 'maxCardsPerRequest')) patch.maxCardsPerRequest = a.maxCardsPerRequest;
        const changed = Object.keys(patch).length > 0;
        const settings = changed ? core.setSettings(patch) : core.settings();
        return ok({
          autoCancelOnDone: settings.autoCancelOnDone,
          autoIngest: settings.autoIngest,
          autoDispatch: settings.autoDispatch,
          autoDeletePendingRequests: settings.autoDeletePendingRequests,
          captureIm: settings.captureIm,
          spawnWorkers: settings.spawnWorkers,
          maxLiveWorkers: settings.maxLiveWorkers,
          leaseMinutes: settings.leaseMinutes,
          maxCardsPerRequest: settings.maxCardsPerRequest,
          settings,
          changed,
        });
      },
    },

    {
      name: 'butler_lock_resource',
      description:
        '改文件前先拿写锁（任意逻辑资源字符串都行）。同 agent 可重入，与他人冲突时给出持有者；ttl_ms 到期自动释放，死掉的 worker 不会永久占板。',
      parameters: {
        type: 'object',
        properties: {
          resource_path: { type: 'string', description: '工作区相对路径，如 src/hero.jsx。' },
          agent_id: { type: 'string', description: '申请锁的 worker 身份。' },
          ttl_ms: { type: 'number', description: '覆盖锁 TTL（默认取配置）。' },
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
      description: '释放本 agent 持有的一把锁。锁属于别的 agent 会明确报错（NOT_LOCK_OWNER），绝不静默抢占。',
      parameters: {
        type: 'object',
        properties: {
          resource_path: { type: 'string', description: '被锁的路径。' },
          agent_id: { type: 'string', description: '持锁者，负责释放。' },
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
        'Router 侧汇总：每张卡的紧凑结果（状态/执行者/art:// 引用/闸门结论/短摘要）+ queue/work 计数。只给引用与摘要，真要正文再用 butler_read_artifact。',
      parameters: {
        type: 'object',
        properties: {
          project_id: { type: 'string', description: '项目桶，默认 main。' },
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
      description: 'List cards with lane, worker, attempt and gate verdict. Optional project/status filter, paged: default 40 rows + total. Never reads artifact bodies.',
      parameters: {
        type: 'object',
        properties: {
          project_id: { type: 'string', description: 'One project only.' },
          status: { type: 'string', enum: ['queue', 'work', 'review', 'done', 'cancelled'], description: 'One lane only.' },
          limit: { type: 'number', description: 'Rows per page, default 40; 0 = all.' },
          offset: { type: 'number', description: 'Skip N rows (use next_offset).' },
        },
      },
      output: {
        schema: { type: 'object', properties: { ok: { type: 'boolean' }, count: { type: 'number' }, shown: { type: 'number' }, truncated: { type: 'boolean' }, tasks: { type: 'array' } } },
        render: (_args, result) => {
          const lines = result.shown
            ? result.tasks.map((task) => `${task.id} [${laneLabel(task.status)}] ${task.title} @${task.workerId ?? '-'} attempt=${task.attempt} gate=${task.gate ? (task.gate.passed ? 'pass' : 'FAIL') : 'n/a'}`)
            : ['（没有匹配的任务）'];
          if (result.truncated) {
            lines.push(`…共 ${result.count} 张，已显示 ${result.shown} 张；继续请传 offset=${result.nextOffset}（或 limit=0 取全部）`);
          }
          return [text(lines.join('\n'))];
        },
      },
      isConcurrencySafe: () => true,
      timeoutMs: 30000,
      async execute(args) {
        const spec = fromSpec.listTasks(args);
        const raw = args?.limit;
        // limit:0 是「要全部」的显式出口；不传则用默认分页。
        const limit = raw === undefined ? LIST_TASKS_DEFAULT_LIMIT : Number(raw) === 0 ? null : Number(raw);
        return ok(core.listTasks({ ...spec, limit, offset: args?.offset }));
      },
    },

    {
      name: 'butler_read_artifact',
      description:
        '按 art:// 引用或工作区路径读工件正文，按 max_bytes 截断并报截断。慎用：这是上下文隔离本来要避开的高开销路径。',
      parameters: {
        type: 'object',
        properties: {
          art_url: { type: 'string', description: 'art://<项目>/<工件> 或工作区相对路径。' },
          max_bytes: { type: 'number', description: '返回字节上限，默认 2 MiB。' },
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
        '彻底取消一张卡（queue/work/review → cancelled）并释放锁。只用于作废需求、重复、误派；活干错了别取消也别自己审，交上级管理者在待自查驳回。',
      parameters: {
        type: 'object',
        properties: {
          task_id: { type: 'string', description: '卡 id，如 t-001。' },
          reason: { type: 'string', description: '作废原因，短句，会写日志。' },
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
        'Worker 专用：往任务旁路追加一行（重试、工具噪声、自检备注）。只回极短回执（ref+字节），正文不进 Router 上下文——它只看到条数与总字数。',
      parameters: {
        type: 'object',
        properties: {
          task_id: { type: 'string', description: '事件所属卡。' },
          level: { type: 'string', enum: ['info', 'warn', 'error'], description: '级别，默认 info。' },
          message: { type: 'string', description: '一行噪声，别贴文档。' },
          worker_id: { type: 'string', description: '可选执行者标签，默认取卡上的。' },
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
      description: 'Worker 专用：读自己的旁路尾部，用于自查重试。Router 不要调（会破坏旁路隔离）。',
      parameters: {
        type: 'object',
        properties: {
          task_id: { type: 'string', description: '卡 id。' },
          limit: { type: 'number', description: '最近几条，默认 20。' },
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
      description: 'Router-only：处理完一张卡的打回意见后确认清掉，免得收件箱反复提醒。重派或取消后调用。',
      parameters: {
        type: 'object',
        properties: {
          task_id: { type: 'string', description: '已处理打回意见的卡。' },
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
        '兜底用：手工把一条需求放进入箱。收件箱一般由会话自动填充，只在没有宿主事件时用（独立 MCP、聊天回合外粘贴）。存用户原话，不要你的总结。',
      parameters: {
        type: 'object',
        properties: {
          text: { type: 'string', description: '需求原文，至少 8 字。' },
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
        'Router-only：读需求收件箱——会话里识别到的每条需求，已分类并给出建议验收、拆卡数与建议角色。回合开始时先读它，别让用户重述。',
      parameters: {
        type: 'object',
        properties: {
          status: { type: 'string', enum: ['open', 'ingested', 'ignored', 'all'], description: '默认 open。' },
          limit: { type: 'number', description: '最多几条，默认 10。' },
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
        'Router-only：把一封收件箱需求拆成待处理卡。不传 tasks 时由分析器决定拆法并写验收；传 tasks 只覆盖标题/验收。建卡后需另派发。',
      parameters: {
        type: 'object',
        properties: {
          request_id: { type: 'string', description: '收件箱条目 id，如 r-001。' },
          project_id: { type: 'string', description: '目标项目，默认当前项目。' },
          auto_dispatch: { type: 'boolean', description: '建卡即按建议角色派发，省一步。' },
          tasks: {
            type: 'array',
            description: '可选覆盖：[{title, desc, acceptance_criteria, suggested_role}]。',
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
      description: 'Router-only：丢弃一封不进卡的收件箱需求（重复/已做/闲聊）。别让过期条目一直挂着——面板会显示待拆解数。',
      parameters: {
        type: 'object',
        properties: {
          request_id: { type: 'string', description: '收件箱条目 id。' },
          reason: { type: 'string', description: '为什么不是活，如 重复需求 / 已在 t-004 覆盖。' },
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
        'Router/人工：查看或调整组织。list=定稿组织（2 部门 / 5 节点 / 3 类常驻 Agent）与负载；set=改职位；create/rename/delete_department=维护部门（非空不可删）；apply_template 仅 lean。',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list', 'set', 'apply_template', 'create_department', 'rename_department', 'delete_department'], description: 'Default list.' },
          template_id: { type: 'string', description: 'apply_template 目标，仅 lean。' },
          role: { type: 'string', description: 'set 的职位 id，如 tech-engineer。' },
          name: { type: 'string', description: '职位名或部门名。' },
          kinds: { type: 'array', items: { type: 'string' }, description: '可接类型：code|admin|doc|research|design|ops。' },
          capacity: { type: 'number', description: '并发卡数。' },
          enabled: { type: 'boolean', description: 'false=停用。' },
          note: { type: 'string', description: '备注。' },
          parent_id: { type: 'string', description: '上级职位 id，空=根。' },
          department_id: { type: 'string', description: '所属部门 id。' },
          duties: { type: 'array', items: { type: 'string' }, description: 'work/review/patrol。' },
          oversight_capacity: { type: 'number', description: '监督单上限。' },
          dispatchable: { type: 'boolean', description: '能否接交付任务。' },
          agent_class: { type: 'string', enum: ['tech-lead', 'tech-engineer', 'admin-frontdesk'], description: '常驻 Agent 类，仅这三类。' },
          group_id: { type: 'string', description: '二级组 id，如 tech-group。' },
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
              + `\n常驻 Agent 类：${(result.agentClasses ?? []).map((item) => item.name).join(' / ') || '—'}`
              + `\n合计：${result.totals?.roles ?? 0} 个可派单入口 · ${result.totals?.positions ?? 0} 个组织节点 · 在制 ${result.totals?.inflight ?? 0} · 容量 ${result.totals?.capacity ?? 0}`,
            ),
          ],
      },
      isConcurrencySafe: () => true,
      timeoutMs: 15000,
      async execute(args) {
        const action = String(args?.action ?? 'list');
        if (action === 'set') {
          return ok(core.setRole(fromSpec.setRole(args)));
        }
        if (action === 'apply_template') {
          return ok(core.applyOrgTemplate({ templateId: args?.template_id ?? args?.templateId }));
        }
        if (action === 'create_department') {
          return ok(core.createDepartment({ name: args?.name, id: args?.department_id ?? args?.departmentId }));
        }
        if (action === 'rename_department') {
          return ok(core.updateDepartment({ departmentId: args?.department_id ?? args?.departmentId, name: args?.name }));
        }
        if (action === 'delete_department') {
          return ok(core.removeDepartment({ departmentId: args?.department_id ?? args?.departmentId }));
        }
        return ok(core.roster());
      },
    },
    {
      name: 'butler_scan_sessions',
      description:
        'Router-only：从已写好的会话存档里挖还没建卡的需求，默认以「待拆解」入箱（只读、按原文去重，重复调用安全）。收件箱看着空但有积压、用户说「按之前会话」、或重启后用它；persist:false 只预览。',
      parameters: {
        type: 'object',
        properties: {
          max_sessions: { type: 'number', description: '读最近几个会话，默认 8，上限 40。' },
          hours: { type: 'number', description: '只看最近 N 小时改过的会话。' },
          workspace: { type: 'string', description: '限定一个工作区目录。' },
          min_chars: { type: 'number', description: '短于此的候选忽略，默认 10。' },
          limit: { type: 'number', description: '最多入箱几条，默认 20。' },
          persist: { type: 'boolean', description: '默认 true；false=只预览不写。' },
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
        'Router-only：把一个角色当活面板读——在制卡、闸门记录、旁路日志、合并时间线。旧泳道名只作历史别名，不参与派单。只读。',
      parameters: {
        type: 'object',
        properties: {
          role: { type: 'string', description: '角色 id 或名，如 tech-engineer / 技术工程师。' },
          limit: { type: 'number', description: '时间线条目数，默认 60，上限 400。' },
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
        '一张卡的只读自查清单：验收是否填、有无可机判规则、是否指派、目标文件是否声明、工件是否提交、硬闸门结论。不改卡；管理者终审前会跑，Router 只用来陈述事实。',
      parameters: {
        type: 'object',
        properties: {
          task_id: { type: 'string', description: '卡 id，如 t-003。' },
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
        '巡查一轮：报卡住/无执行体/派发失败/闸门未过/收件箱积压/角色超载/会话过多/错误风暴。只读，不取消不重派；返回带 severity 与处置提示的发现（info 级只给条数）。',
      parameters: {
        type: 'object',
        properties: {
          stale_minutes: { type: 'number', description: '卡住阈值分钟，默认取设置 45。' },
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
          // v2.9.2：info 级（退避中之类的例行提示）只给条数与类型，逐条 texts 是纯 token 噪声。
          const actionable = result.findings.filter((item) => item.severity !== 'info');
          const infos = result.findings.filter((item) => item.severity === 'info');
          const lines = actionable.map(
            (item) => `[${item.severity}] ${item.detail}${item.hint ? `\n    → ${item.hint}` : ''}`,
          );
          if (infos.length) {
            const kinds = [...new Set(infos.map((item) => item.kind))].join('/');
            lines.push(`[info] 另有 ${infos.length} 条例行提示（${kinds}），未展开`);
          }
          if (!actionable.length && infos.length) lines.unshift('没有需要处理的项。');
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
        '读或改运行时规则：stale_minutes（多久没动静算卡住）与 router_prompt_extra（临时流程补充，如「先别自动派给 docs」；空串清除）。只调流程，不改基础提示词。',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list', 'set'], description: 'list 默认，set 修改。' },
          stale_minutes: { type: 'number', description: '卡住阈值分钟，5–1440。' },
          router_prompt_extra: { type: 'string', description: '追加到 Router 的临时规则，空串清除。' },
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
        '续租你正在做的卡（work）。租约是「有人在干」的到期承诺：漏续则巡查生成监督单交上级管理者（催办/一次延期/回收）。长步骤之间调，不是开头调一次。',
      parameters: {
        type: 'object',
        properties: {
          task_id: { type: 'string', description: '你持有的卡 id。' },
          worker_session: { type: 'string', description: '卡上的 workerSession；不匹配报 NOT_LEASE_OWNER。' },
          human: { type: 'boolean', description: '人在面板上手动续租传 true。' },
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
        '已停用（Router）：租约过期不再由 Router 回收。只有监督单绑定的管理者能用 butler_manager_patrol 执行 reclaim；人工可从面板接管。Router 调用报 ROUTER_NOT_PATROL。',
      parameters: {
        type: 'object',
        properties: {
          dry_run: { type: 'boolean', description: 'true=只预览会回收的卡。' },
          redispatch: { type: 'boolean', description: 'true=回收后立刻按原角色重派。' },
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
        const error = new Error('Router 不再执行巡查处置：租约过期已转为对应管理者的处置单，请用 butler_patrol 查看');
        error.code = 'ROUTER_NOT_PATROL';
        throw error;
      },
    },

    {
      name: 'butler_manager_review',
      description: '管理者专用：对指派给你的待自查单做最终审查。只有监督单绑定的 manager 会话可以调用；approve 需要硬闸门通过且有可机判规则，reject 必须写 feedback。',
      parameters: {
        type: 'object',
        properties: {
          assignment_id: { type: 'string', description: '监督单 id（派活消息里给出）。' },
          decision: { type: 'string', enum: ['approve', 'reject'] },
          feedback: { type: 'string', description: '打回时必填。' },
        },
        required: ['assignment_id', 'decision'],
      },
      output: {
        schema: { type: 'object', properties: { ok: { type: 'boolean' }, decision: { type: 'string' } } },
        render: (_args, result) => [text(`${result.decision === 'approve' ? '已通过' : '已打回'} ${result.task?.id ?? ''}`)],
      },
      isConcurrencySafe: () => false,
      timeoutMs: 60000,
      async execute(args) {
        return ok(await core.managerDecision({
          assignmentId: args?.assignment_id ?? args?.assignmentId,
          decision: args?.decision,
          feedback: args?.feedback ?? '',
          actorSessionId: core.actorSessionId(),
        }));
      },
    },

    {
      name: 'butler_manager_escalate',
      description: '管理者专用：对指派给自己的待自查或巡查监督单，解释不了或超出权限时上交给直接上级，到顶则交人工队列。',
      parameters: {
        type: 'object',
        properties: {
          assignment_id: { type: 'string' },
          reason: { type: 'string' },
        },
        required: ['assignment_id'],
      },
      output: {
        schema: { type: 'object' },
        render: (_args, result) => [text(`已升级：${result.escalatedTo ?? '人工队列'}`)],
      },
      isConcurrencySafe: () => false,
      timeoutMs: 30000,
      async execute(args) {
        return ok(await core.managerEscalate({ orderId: args?.assignment_id ?? args?.assignmentId, reason: args?.reason ?? '', actorSessionId: core.actorSessionId() }));
      },
    },

    {
      name: 'butler_manager_patrol',
      description: '管理者专用：处理指派给自己的巡查处置单。动作限于 nudge/延一次/到期回收/本部门容量±1/升级/复核关闭；越权或条件仍存在会被拒绝。',
      parameters: {
        type: 'object',
        properties: {
          order_id: { type: 'string' },
          action: { type: 'string', enum: ['nudge', 'extend', 'reclaim', 'adjust_capacity', 'escalate', 'resolve'] },
          reason: { type: 'string' },
          minutes: { type: 'number' },
          delta: { type: 'number' },
          role_id: { type: 'string' },
          redispatch: { type: 'boolean' },
        },
        required: ['order_id', 'action'],
      },
      output: {
        schema: { type: 'object' },
        render: (_args, result) => [text(`${result.action} 完成：${result.orderId}（${result.status}）`)],
      },
      isConcurrencySafe: () => false,
      timeoutMs: 60000,
      async execute(args) {
        return ok(await core.managerPatrol({
          orderId: args?.order_id ?? args?.orderId,
          action: args?.action,
          reason: args?.reason ?? '',
          minutes: args?.minutes ?? null,
          delta: args?.delta ?? 0,
          roleId: args?.role_id ?? args?.roleId ?? null,
          redispatch: args?.redispatch ?? false,
          actorSessionId: core.actorSessionId(),
        }));
      },
    },

    {
      name: 'butler_patrol',
      description: 'Router/人工：查看监督单（action=list）或触发一次巡查建单（action=sweep）。只建单不处置，处置权在对应上游管理者。',
      parameters: {
        type: 'object',
        properties: { action: { type: 'string', enum: ['list', 'sweep'] } },
      },
      output: {
        schema: { type: 'object', properties: { ok: { type: 'boolean' }, orders: { type: 'array' } } },
        render: (_args, result) => {
          const orders = result.orders ?? [];
          return [text(orders.length === 0 ? '没有监督单。' : orders.map((order) => `${order.kind === 'review' ? '待自查' : '巡查'} ${order.id} [${order.status}] → ${order.assigneeName ?? '人工'}：${order.detail ?? ''}`).join('\n'))];
        },
      },
      isConcurrencySafe: () => false,
      timeoutMs: 30000,
      async execute(args) {
        if (String(args?.action ?? 'list') === 'sweep') {
          const report = await core.runPatrol({ staleMinutes: args?.stale_minutes ?? null });
          return ok({ ok: true, orders: report.orders, created: report.created });
        }
        return ok({ ok: true, orders: core.oversightList() });
      },
    },
  ];
}
