import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { ARCHITECTURE, TREE_SCHEMA, normalizeTree, treeStats } from './architecture.js';
import { toCoreArgs } from './tools.js';
import { tryWakeRouter } from './wake.js';
import { describeEntry } from './log-labels.js';

/**
 * HTTP surface for the kanban UI and for external tooling.
 *
 * The host's webServer shape differs across DSH builds (`registerRoute` /
 * `addRoute` / `route` / `register`), so registration is capability probed and
 * every route is registered independently: one unsupported shape must never
 * take down the tool half of the plugin.
 */
export function registerButlerRoutes(ctx, { core, packageRoot, journalLimit = 400, log = () => {} }) {
  const server = ctx?.webServer;
  if (!server) {
    log('no webServer service; skipping /dsh-agent-butler routes');
    return () => {};
  }

  const apiName = ['register', 'registerRoute', 'addRoute', 'route'].find((name) => typeof server[name] === 'function');
  if (!apiName) {
    log(`no usable webServer route API (keys=${Object.keys(server).join(',')})`);
    return () => {};
  }

  const registered = [];
  // v2.3.2（C1）：宿主返回的注销函数，以及「注册成功但没有返回值」的路径（退回能力探测）。
  const disposers = [];
  const probeTargets = [];

  const sendJson = (res, statusCode, payload) => {
    const body = JSON.stringify(payload, null, 2);
    if (res && typeof res.setHeader === 'function' && typeof res.end === 'function') {
      res.statusCode = statusCode;
      res.setHeader('content-type', 'application/json; charset=utf-8');
      res.setHeader('cache-control', 'no-store');
      res.end(body);
      return undefined;
    }
    return body;
  };

  const sendHtml = (res, statusCode, html) => {
    if (res && typeof res.setHeader === 'function' && typeof res.end === 'function') {
      res.statusCode = statusCode;
      res.setHeader('content-type', 'text/html; charset=utf-8');
      res.end(html);
      return undefined;
    }
    return html;
  };

  const fail = (res, error) => {
    const statusCode = error?.code === 'BOARD_LOCK_TIMEOUT' ? 503 : error?.name === 'ButlerError' ? 400 : 500;
    return sendJson(res, statusCode, {
      ok: false,
      code: error?.code ?? 'INTERNAL',
      error: String(error?.message ?? error),
      details: error?.details ?? null,
    });
  };

  const query = (req) => {
    const raw = req?.url ?? '';
    const index = raw.indexOf('?');
    const target = index >= 0 ? raw.slice(index + 1) : '';
    const params = new URLSearchParams(target);
    return {
      get(name, fallback = undefined) {
        const value = params.get(name);
        return value === null ? fallback : value;
      },
    };
  };

  const readBody = (req) =>
    new Promise((resolve, reject) => {
      if (!req || typeof req.on !== 'function') {
        resolve({});
        return;
      }
      if (req.body && typeof req.body === 'object') {
        resolve(req.body);
        return;
      }
      const chunks = [];
      const timer = setTimeout(() => reject(new Error('读取请求体超时')), 5000);
      req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
      req.on('end', () => {
        clearTimeout(timer);
        const raw = Buffer.concat(chunks).toString('utf8').trim();
        if (!raw) {
          resolve({});
          return;
        }
        try {
          resolve(JSON.parse(raw));
        } catch (error) {
          reject(new Error(`请求体不是合法 JSON: ${error.message}`));
        }
      });
      req.on('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
    });

  /**
   * v2.2.0（P1-4）：/api/board 带弱 ETag。看板每 3 秒轮询一次，板子没变时回
   * 304，而不是把同一份几万字节的 JSON 重新序列化+传输一遍。
   */
  const sendJsonConditional = (req, res, payload, fingerprint = null) => {
    const ifNoneMatch = req?.headers?.['if-none-match'] ?? req?.headers?.['If-None-Match'];
    const canRespond = Boolean(res) && typeof res.setHeader === 'function' && typeof res.end === 'function';

    // v2.3.2（C4 · 文档方案 4）：先拿轻量指纹算 ETag，再决定要不要序列化。
    // 旧顺序是「完整序列化 340KB → sha1 → 才比对 if-none-match」，所以即使命中 304
    // 服务端仍要白付 27.9ms；现在指纹来自文件 stat（见 surfaceFingerprint），
    // 命中就直接收工，连 JSON.stringify 都不做。
    if (canRespond && fingerprint) {
      const weak = `W/"${fingerprint}"`;
      res.setHeader('etag', weak);
      res.setHeader('cache-control', 'no-cache');
      if (ifNoneMatch && String(ifNoneMatch) === weak) {
        res.statusCode = 304;
        res.end();
        return undefined;
      }
      const body = JSON.stringify(payload, null, 2);
      res.statusCode = 200;
      res.setHeader('content-type', 'application/json; charset=utf-8');
      res.end(body);
      return undefined;
    }

    const body = JSON.stringify(payload, null, 2);
    const etag = `W/"${crypto.createHash('sha1').update(body).digest('hex').slice(0, 24)}"`;
    if (canRespond) {
      res.setHeader('etag', etag);
      res.setHeader('cache-control', 'no-cache');
      if (ifNoneMatch && String(ifNoneMatch) === etag) {
        res.statusCode = 304;
        res.end();
        return undefined;
      }
      res.statusCode = 200;
      res.setHeader('content-type', 'application/json; charset=utf-8');
      res.end(body);
      return undefined;
    }
    return body;
  };

  /**
   * v2.3.2（C4 · 文档方案 4）：一处数据的「轻量指纹」。
   *
   * 为什么用文件 stat 而不是「板子上的某些字段」：字段清单漏一个，前端就会
   * 该刷新时不刷新（比 304 失效更糟）。butler 的所有数据都落在固定几个文件里，
   * 任何一次写都会改 size/mtime，所以「这几个文件的 (size, mtime) 组合」就是
   * 一份既便宜又不会漏的指纹。进程内写次数（store.writeCount）补上同一毫秒
   * 内同尺寸写入的边角。
   */
  const statTag = (file) => {
    try {
      const stat = fs.statSync(file);
      return `${stat.size}@${Math.round(stat.mtimeMs)}`;
    } catch {
      return '-';
    }
  };

  // v2.3.2（C5 · 文档方案 8）：analyzeRequest 的 plan 缓存。
  // key 必须带 roster 的 stat：角色容量一改，建议角色就可能变，漏了就会「改了容量
  // 但建议不变」。上限 64 条，超出按插入顺序丢最老的一条。
  const planCache = new Map();
  const planCacheKey = (row) =>
    `${crypto.createHash('sha1').update(String(row?.text ?? '')).digest('hex').slice(0, 16)}:${statTag(path.join(core.baseDir, 'roster.json'))}`;

  const surfaceFingerprint = (core, extras = '') => {
    try {
      const base = core.baseDir;
      const names = [
        'board.json',
        'roster.json',
        'router.json',
        'settings.json',
        'requests.jsonl',
        'journal.jsonl',
      ];
      const parts = names.map((name) => `${name}=${statTag(path.join(base, name))}`);
      // 轮转文件：journal 轮转后体积归零，只靠 journal.jsonl 的 stat 会看起来「没变」。
      let rotated = 0;
      try {
        rotated = fs.readdirSync(base).filter((name) => /^journal.*\.jsonl$/.test(name)).length;
      } catch {
        rotated = 0;
      }
      parts.push(`rotated=${rotated}`, `writes=${core.store?.writeCount ?? 0}`);
      // 旁路统计也要算进来（板子上会显示事件数），但只取目录自身的签名 +
      // 文件个数：逐文件 stat 正是 B7 想省掉的那笔开销。
      // 注意不要把 requests-open.jsonl / requests-stats.json 这类**派生文件**
      // 计入指纹——它们本身是读路径写出来的，一加进来 304 就永远命不中。
      try {
        const sideDir = path.join(base, 'sidechannel');
        const sideNames = fs.readdirSync(sideDir).filter((name) => name.endsWith('.jsonl'));
        parts.push(`side=${statTag(sideDir)}#${sideNames.length}`);
      } catch {
        parts.push('side=-');
      }
      if (extras) parts.push(extras);
      return crypto.createHash('sha1').update(parts.join('|')).digest('hex').slice(0, 24);
    } catch {
      return null;
    }
  };

  /**
   * v2.2.0（P2-8 第一刀）：可选共享令牌。
   *
   * 设了 `DSH_BUTLER_TOKEN` 就必须带 `x-butler-token` 头或 `?token=`，否则 401；
   * 没设时保持 v2.1.0 的行为（本机单用户、DSH 自带监听回环）。这是「先有门」，
   * 不是完整鉴权方案——完整方案（HMAC/会话绑定）仍排在 2.3.0 backlog。
   */
  const requiredToken = String(process.env.DSH_BUTLER_TOKEN ?? '').trim();
  const authorized = (req) => {
    if (!requiredToken) return true;
    const header = req?.headers?.['x-butler-token'] ?? req?.headers?.['X-Butler-Token'];
    if (header && String(header) === requiredToken) return true;
    try {
      return new URL(String(req?.url ?? '/'), 'http://localhost').searchParams.get('token') === requiredToken;
    } catch {
      return false;
    }
  };

  const htmlPath = path.join(packageRoot, 'server', 'kanban-standalone.html');

  const routes = [
    {
      path: '/dsh-agent-butler/api/health',
      handler: async (_req, res) => sendJson(res, 200, { ok: true, ...core.health() }),
    },
    {
      path: '/dsh-agent-butler/api/board',
      handler: async (req, res) => {
        try {
          const projectId = query(req).get('project');
          // v2.3.2（C4）：指纹先算，命中 304 就不再序列化这块板子。
          const fingerprint = surfaceFingerprint(core, `board:${projectId ?? ''}`);
          return sendJsonConditional(req, res, { ok: true, ...core.boardSnapshot({ projectId }) }, fingerprint);
        } catch (error) {
          return fail(res, error);
        }
      },
    },
    {
      // v2.3.2（C4 · 文档方案 4）：把前端每拍要打的 5 个接口合并成 1 个。
      // 5 个接口各自整读各自的数据，一轮下来 34 次 readFileSync；聚合后
      // 公共的那一份板子只读一次，往返也从 5 个降到 1 个。
      // 每个子块独立 try/catch：一个块炸了不该把整屏打成 500。
      path: '/dsh-agent-butler/api/poll',
      method: 'GET',
      handler: async (req, res) => {
        try {
          const params = query(req);
          const projectId = params.get('project');
          const limit = Math.min(Number(params.get('logLimit', journalLimit)) || journalLimit, 2000);
          const fingerprint = surfaceFingerprint(core, `poll:${projectId ?? ''}:${limit}`);
          const blockErrors = {};
          const block = (name, fn) => {
            try {
              return fn();
            } catch (error) {
              blockErrors[name] = String(error?.message || error);
              return null;
            }
          };
          // 先判 304：指纹一致时连子块都不拉。
          const ifNoneMatch = req?.headers?.['if-none-match'] ?? req?.headers?.['If-None-Match'];
          if (fingerprint && ifNoneMatch && String(ifNoneMatch) === `W/"${fingerprint}"`
            && res && typeof res.setHeader === 'function' && typeof res.end === 'function') {
            res.setHeader('etag', `W/"${fingerprint}"`);
            res.setHeader('cache-control', 'no-cache');
            res.statusCode = 304;
            res.end();
            return undefined;
          }
          const payload = {
            ok: true,
            board: block('board', () => core.boardSnapshot({ projectId })),
            logs: block('logs', () => ({
              entries: core
                .readJournal({ limit, taskId: params.get('task'), projectId })
                .map((entry) => ({ ...entry, ...describeEntry(entry) })),
            })),
            requests: block('requests', () => core.requests({ status: 'open' })),
            roster: block('roster', () => core.roster()),
            executor: block('executor', () => core.executorStatus()),
          };
          if (Object.keys(blockErrors).length) payload.blockErrors = blockErrors;
          return sendJsonConditional(req, res, payload, fingerprint);
        } catch (error) {
          return fail(res, error);
        }
      },
    },
    {
      // v2.9.0：终态卡在 /api/poll 里只发列表行字段（省载荷），点开时按需取整张卡。
      path: '/dsh-agent-butler/api/task',
      method: 'GET',
      handler: async (req, res) => {
        try {
          const taskId = query(req).get('task_id');
          return sendJson(res, 200, { ok: true, ...core.taskDetail({ taskId }) });
        } catch (error) {
          return fail(res, error);
        }
      },
    },
    {
      // v2.8.0：面板轮询载荷里的工件摘要只带 300 字，卡片点「展开全文」时按需取全文。
      path: '/dsh-agent-butler/api/task-text',
      handler: async (req, res) => {
        try {
          const taskId = query(req).get('task_id');
          return sendJson(res, 200, { ok: true, ...core.taskText({ taskId }) });
        } catch (error) {
          return fail(res, error);
        }
      },
    },
    {
      // P0-1：执行层是否真的可用（看板顶部横幅、外部探活用）
      path: '/dsh-agent-butler/api/executor',
      handler: async (_req, res) => {
        try {
          return sendJson(res, 200, { ok: true, ...core.executorStatus() });
        } catch (error) {
          return fail(res, error);
        }
      },
    },
    {
      path: '/dsh-agent-butler/api/tasks',
      handler: async (req, res) => {
        try {
          const params = query(req);
          return sendJson(res, 200, {
            ok: true,
            ...core.listTasks({ projectId: params.get('project'), status: params.get('status') }),
          });
        } catch (error) {
          return fail(res, error);
        }
      },
    },
    {
      path: '/dsh-agent-butler/api/logs',
      handler: async (req, res) => {
        try {
          const params = query(req);
          const limit = Math.min(Number(params.get('limit', journalLimit)) || journalLimit, 2000);
          return sendJson(res, 200, {
            ok: true,
            // Labels travel with the entry: the browser bundle cannot import this
            // module, so the host is the single source of truth for wording.
            entries: core
              .readJournal({
                limit,
                taskId: params.get('task'),
                workerId: params.get('worker'),
                projectId: params.get('project'),
              })
              .map((entry) => ({ ...entry, ...describeEntry(entry) })),
          });
        } catch (error) {
          return fail(res, error);
        }
      },
    },
    {
      path: '/dsh-agent-butler/api/add_task',
      method: 'POST',
      handler: async (req, res) => {
        try {
          const body = await readBody(req);
          return sendJson(res, 200, { ok: true, ...core.addTask(toCoreArgs.addTask(body)) });
        } catch (error) {
          return fail(res, error);
        }
      },
    },
    {
      path: '/dsh-agent-butler/api/dispatch',
      method: 'POST',
      handler: async (req, res) => {
        try {
          const body = await readBody(req);
          const options = toCoreArgs.dispatchTask(body);
          // v2.1.0：派发顺手开执行体。spawn:false 时退回纯记账。
          const result =
            typeof core.dispatchTaskSpawned === 'function'
              ? await core.dispatchTaskSpawned(options)
              : core.dispatchTask(options);
          return sendJson(res, 200, { ok: true, ...result });
        } catch (error) {
          return fail(res, error);
        }
      },
    },
    {
      path: '/dsh-agent-butler/api/review',
      method: 'POST',
      handler: async (req, res) => {
        try {
          const body = await readBody(req);
          const result = core.reviewTask({ ...toCoreArgs.reviewTask(body), reviewer: 'ui' });
          let wake = null;
          if (result.inboxEntry) {
            // UI reject: the Router cannot see it by itself, so try to deliver a
            // short notice. Failure is not an error — the dynamic prompt line
            // covering the pending count is the guaranteed path.
            try {
              wake = await tryWakeRouter(ctx, core, result.inboxEntry);
            } catch (error) {
              wake = { ok: false, code: 'WAKE_THREW', reason: String(error?.message ?? error) };
            }
            core.note('router_wake', { taskId: result.task.id, ok: Boolean(wake?.ok), code: wake?.code ?? null });
          }
          return sendJson(res, 200, { ok: true, ...result, wake });
        } catch (error) {
          return fail(res, error);
        }
      },
    },
    {
      path: '/dsh-agent-butler/api/inbox',
      method: 'GET',
      handler: async (_req, res) => {
        try {
          return sendJson(res, 200, { ok: true, inbox: core.inbox() });
        } catch (error) {
          return fail(res, error);
        }
      },
    },
    {
      path: '/dsh-agent-butler/api/ack',
      method: 'POST',
      handler: async (req, res) => {
        try {
          const body = await readBody(req);
          return sendJson(res, 200, { ok: true, ...core.ackFeedback(toCoreArgs.ackFeedback(body)) });
        } catch (error) {
          return fail(res, error);
        }
      },
    },
    {
      path: '/dsh-agent-butler/api/cancel',
      method: 'POST',
      handler: async (req, res) => {
        try {
          const body = await readBody(req);
          return sendJson(res, 200, { ok: true, ...core.cancelTask({ ...toCoreArgs.cancelTask(body), by: 'ui' }) });
        } catch (error) {
          return fail(res, error);
        }
      },
    },
    {
      path: '/dsh-agent-butler/api/selfcheck',
      method: 'GET',
      handler: async (req, res) => {
        try {
          const taskId = query(req).get('task_id') ?? query(req).get('taskId');
          return sendJson(res, 200, { ok: true, ...core.selfCheck({ taskId }) });
        } catch (error) {
          return fail(res, error);
        }
      },
    },
    {
      path: '/dsh-agent-butler/api/requests',
      method: 'GET',
      handler: async (req, res) => {
        try {
          const status = query(req).get('status') ?? 'open';
          const listing = core.requests({ status: status === 'all' ? undefined : status });
          // Open entries carry their plan so the panel can show kind / acceptance
          // / role without a second round trip per row.
          const enriched = listing.requests.map((row) => {
            if (row.status !== 'open') return row;
            try {
              // v2.3.2（C5 · 文档方案 8）：analyzeRequest 每次 14.8ms（整读 requests
              // + 整读 board + 读 roster + 全文正则）。3 条 open 就是 40ms，每拍重来；
              // 而积压正是巡查项——积压越多越慢是正反馈。这里按「需求文本 sha +
              // roster 文件的 stat」缓存 plan：文本没变、角色容量没动，plan 就不会变。
              const cacheKey = planCacheKey(row);
              const cached = planCache.get(row.id);
              let plan;
              if (cached && cached.key === cacheKey) {
                plan = cached.plan;
              } else {
                ({ plan } = core.analyzeRequest({ requestId: row.id }));
                planCache.set(row.id, { key: cacheKey, plan });
                if (planCache.size > 64) planCache.delete(planCache.keys().next().value);
              }
              return {
                ...row,
                kind: plan.kind,
                kindLabel: plan.kindLabel,
                acceptance: plan.acceptance,
                suggestedRole: plan.roleName ?? plan.role ?? null,
                cards: plan.cards?.length ?? 0,
              };
            } catch {
              return row;
            }
          });
          return sendJson(res, 200, { ok: true, ...listing, requests: enriched });
        } catch (error) {
          return fail(res, error);
        }
      },
    },
    {
      // Fallback path for the manual paste box: same pipeline, different source.
      path: '/dsh-agent-butler/api/capture',
      method: 'POST',
      handler: async (req, res) => {
        try {
          const body = await readBody(req);
          const text = String(body.text ?? body.message ?? '').trim();
          return sendJson(res, 200, { ok: true, ...core.captureRequest({ text, source: 'manual' }) });
        } catch (error) {
          return fail(res, error);
        }
      },
    },
    {
      path: '/dsh-agent-butler/api/ingest',
      method: 'POST',
      handler: async (req, res) => {
        try {
          const body = await readBody(req);
          return sendJson(res, 200, { ok: true, ...core.ingestRequest({ ...toCoreArgs.ingestRequest(body), sessionId: body?.session_id ?? body?.sessionId ?? null, sessionTitle: body?.session_title ?? body?.sessionTitle ?? null }) });
        } catch (error) {
          return fail(res, error);
        }
      },
    },
    {
      path: '/dsh-agent-butler/api/ignore',
      method: 'POST',
      handler: async (req, res) => {
        try {
          const body = await readBody(req);
          return sendJson(res, 200, { ok: true, ...core.ignoreRequest(toCoreArgs.ignoreRequest(body)) });
        } catch (error) {
          return fail(res, error);
        }
      },
    },
    {
      // One path, both verbs: the `register` shape has no method field, so two
      // entries on the same path would collide.
      path: '/dsh-agent-butler/api/roster',
      handler: async (req, res) => {
        try {
          const wantsWrite = String(req?.method ?? (req?.body ? 'POST' : 'GET')).toUpperCase() === 'POST';
          if (wantsWrite) {
            const body = await readBody(req);
            const action = String(body?.action ?? '').toLowerCase();
            if (action === 'apply_template' || body?.template_id || body?.templateId) {
              return sendJson(res, 200, {
                ok: true,
                ...core.applyOrgTemplate({ templateId: body.template_id ?? body.templateId }),
              });
            }
            if (action === 'create_department' || action === 'add_department') {
              return sendJson(res, 200, { ok: true, ...core.createDepartment({ name: body?.name, id: body?.id }) });
            }
            if (action === 'update_department' || action === 'rename_department') {
              return sendJson(res, 200, { ok: true, ...core.updateDepartment({ departmentId: body?.department_id ?? body?.departmentId ?? body?.id, name: body?.name }) });
            }
            if (action === 'delete_department' || action === 'remove_department') {
              return sendJson(res, 200, { ok: true, ...core.removeDepartment({ departmentId: body?.department_id ?? body?.departmentId ?? body?.id }) });
            }
            return sendJson(res, 200, { ok: true, ...core.setRole(toCoreArgs.setRole(body)) });
          }
          return sendJson(res, 200, { ok: true, ...core.roster() });
        } catch (error) {
          return fail(res, error);
        }
      },
    },
    {
      path: '/dsh-agent-butler/api/role',
      handler: async (req, res) => {
        try {
          const query = new URL(req.url ?? '/', 'http://127.0.0.1').searchParams;
          const roleId = query.get('role') ?? query.get('role_id') ?? '';
          const limit = Number(query.get('limit') ?? 60);
          return sendJson(res, 200, { ok: true, ...core.rolePanel({ roleId, limit }) });
        } catch (error) {
          return fail(res, error);
        }
      },
    },
    {
      path: '/dsh-agent-butler/api/settings',
      handler: async (req, res) => {
        try {
          // 没有 method 时按「带了 body」判 POST：设置是写操作，静默退化成只读最坑人。
          const wantsWrite = String(req?.method ?? (req?.body ? 'POST' : 'GET')).toUpperCase() === 'POST';
          if (wantsWrite) {
            const body = await readBody(req);
            const patch = {};
            const has = (key) => Object.prototype.hasOwnProperty.call(body ?? {}, key);
            // 每个开关独立判断：用 else-if 会让「只传 auto_ingest」得到空 patch，
            // 于是写请求被静默当成只读，用户会以为开关坏了（v1.7.0 修）。
            if (has('auto_cancel_on_done')) patch.autoCancelOnDone = Boolean(body.auto_cancel_on_done);
            if (has('autoCancelOnDone')) patch.autoCancelOnDone = Boolean(body.autoCancelOnDone);
            if (has('auto_ingest')) patch.autoIngest = Boolean(body.auto_ingest);
            if (has('autoIngest')) patch.autoIngest = Boolean(body.autoIngest);
            if (has('auto_dispatch')) patch.autoDispatch = Boolean(body.auto_dispatch);
            if (has('autoDispatch')) patch.autoDispatch = Boolean(body.autoDispatch);
            if (has('auto_delete_pending_requests')) patch.autoDeletePendingRequests = Boolean(body.auto_delete_pending_requests);
            if (has('autoDeletePendingRequests')) patch.autoDeletePendingRequests = Boolean(body.autoDeletePendingRequests);
            // v1.9.0：QQ/IM 聊天机器人的话是否也进收件箱（默认不进）。
            if (has('capture_im')) patch.captureIm = Boolean(body.capture_im);
            if (has('captureIm')) patch.captureIm = Boolean(body.captureIm);
            // v2.0.0：巡查判据（多久没动静算卡住）
            if (has('stale_minutes')) patch.staleMinutes = Number(body.stale_minutes);
            if (has('staleMinutes')) patch.staleMinutes = Number(body.staleMinutes);
            if (has('router_prompt_extra')) patch.routerPromptExtra = String(body.router_prompt_extra ?? '');
            if (has('routerPromptExtra')) patch.routerPromptExtra = String(body.routerPromptExtra ?? '');
            // v2.1.0 执行层：是否开隔离执行体、上限、租约时长
            if (has('spawn_workers')) patch.spawnWorkers = Boolean(body.spawn_workers);
            if (has('spawnWorkers')) patch.spawnWorkers = Boolean(body.spawnWorkers);
            if (has('max_live_workers')) patch.maxLiveWorkers = Number(body.max_live_workers);
            if (has('maxLiveWorkers')) patch.maxLiveWorkers = Number(body.maxLiveWorkers);
            if (has('lease_minutes')) patch.leaseMinutes = Number(body.lease_minutes);
            if (has('leaseMinutes')) patch.leaseMinutes = Number(body.leaseMinutes);
            if (has('max_live_managers')) patch.maxLiveManagers = Number(body.max_live_managers);
            if (has('maxLiveManagers')) patch.maxLiveManagers = Number(body.maxLiveManagers);
            if (has('oversight_minutes')) patch.oversightMinutes = Number(body.oversight_minutes);
            if (has('oversightMinutes')) patch.oversightMinutes = Number(body.oversightMinutes);
            if (has('max_cards_per_request')) patch.maxCardsPerRequest = Number(body.max_cards_per_request);
            if (has('maxCardsPerRequest')) patch.maxCardsPerRequest = Number(body.maxCardsPerRequest);
            return sendJson(res, 200, { ok: true, ...core.setSettings(patch) });
          }
          return sendJson(res, 200, { ok: true, ...core.settings() });
        } catch (error) {
          return fail(res, error);
        }
      },
    },
    {
      // v3.0 监督层：待自查与巡查处置单。GET 只读；POST 仅限人工显式接管或维护动作，
      // 管理者通过绑定的独立会话调用 manager 工具，不经过本接口替代。
      path: '/dsh-agent-butler/api/oversight',
      handler: async (req, res) => {
        try {
          const wantsWrite = String(req?.method ?? (req?.body ? 'POST' : 'GET')).toUpperCase() === 'POST';
          if (!wantsWrite) {
            return sendJson(res, 200, { ok: true, orders: core.oversightList(), watchdog: core.watchdog() });
          }
          const body = await readBody(req);
          const action = String(body?.action ?? '').toLowerCase();
          if (action === 'sweep') return sendJson(res, 200, { ok: true, ...(await core.runPatrol({ staleMinutes: body?.stale_minutes ?? null })) });
          // 这个动作是人点「重试指派」触发的：默认越过按单退避（force），
          // 自动补派走 index.js 的定时器、不经过这里，所以不会被人的点击绕过。
          if (action === 'retry') return sendJson(res, 200, { ok: true, ...(await core.retryOversight({ force: body?.force !== false })) });
          if (action === 'escalate_due') return sendJson(res, 200, { ok: true, ...(await core.escalateDueOversight()) });
          if (action === 'close') {
            return sendJson(res, 200, { ok: true, ...core.humanClosePatrol({ orderId: body?.order_id ?? body?.orderId, reason: body?.reason ?? '' }) });
          }
          if (action === 'escalate') {
            return sendJson(res, 200, {
              ok: true,
              ...(await core.managerEscalate({
                orderId: body?.order_id ?? body?.orderId,
                reason: `人工转交：${String(body?.reason ?? '').trim() || '请上级接手'}`,
                automatic: true,
                by: 'human',
              })),
            });
          }
          throw new Error('不支持的监督单动作；可用 sweep/retry/escalate_due/close/escalate');
        } catch (error) {
          return fail(res, error);
        }
      },
    },
    {
      // v2.0.0 巡查层：GET 只读扫描；POST 只能改「规则」（stale_minutes / router_prompt_extra），
      // 不能通过这个入口改板子——巡查的权限是「看和调规矩」，不是「替人做决定」。
      path: '/dsh-agent-butler/api/watchdog',
      handler: async (req, res) => {
        try {
          const wantsWrite = String(req?.method ?? (req?.body ? 'POST' : 'GET')).toUpperCase() === 'POST';
          if (wantsWrite) {
            const body = await readBody(req);
            const patch = {};
            const has = (key) => Object.prototype.hasOwnProperty.call(body ?? {}, key);
            if (has('stale_minutes')) patch.staleMinutes = Number(body.stale_minutes);
            if (has('staleMinutes')) patch.staleMinutes = Number(body.staleMinutes);
            if (has('router_prompt_extra')) patch.routerPromptExtra = String(body.router_prompt_extra ?? '');
            if (has('routerPromptExtra')) patch.routerPromptExtra = String(body.routerPromptExtra ?? '');
            const rules = Object.keys(patch).length ? core.setRules(patch) : core.rules();
            return sendJson(res, 200, { ok: true, rules, watchdog: core.watchdog() });
          }
          const url = new URL(String(req?.url ?? ''), 'http://localhost');
          const raw = url.searchParams.get('stale_minutes');
          return sendJson(res, 200, {
            ok: true,
            watchdog: core.watchdog(raw ? { staleMinutes: Number(raw) } : {}),
            rules: core.rules(),
          });
        } catch (error) {
          return fail(res, error);
        }
      },
    },
    {
      // v2.1.0：续租。Worker 会话靠它证明「我还在这张卡上」，否则租约一过就被回收。
      path: '/dsh-agent-butler/api/heartbeat',
      handler: async (req, res) => {
        try {
          const body = String(req?.method ?? 'POST').toUpperCase() === 'POST' ? await readBody(req) : {};
          const query = new URL(String(req?.url ?? '/'), 'http://localhost').searchParams;
          // v2.2.0（P1-3）：面板上点「续租」是人的显式决定，传 human=true；
          // Worker 自己续租则带上 worker_session，用于归属校验。
          return sendJson(res, 200, {
            ok: true,
            ...core.heartbeat({
              taskId: body?.task_id ?? body?.taskId ?? query.get('task_id'),
              workerSession: body?.worker_session ?? body?.workerSession ?? query.get('worker_session') ?? null,
              agentId: body?.agent_id ?? body?.agentId ?? query.get('agent_id') ?? null,
              human: body?.human === undefined ? query.get('human') !== '0' : Boolean(body.human),
            }),
          });
        } catch (error) {
          return fail(res, error);
        }
      },
    },
    {
      // v2.1.0 续跑：把租约过期的卡收回来（dry_run=1 只预览）。这是唯一「巡查真的动手」的入口。
      path: '/dsh-agent-butler/api/reclaim',
      handler: async (req, res) => {
        try {
          const wantsWrite = String(req?.method ?? (req?.body ? 'POST' : 'GET')).toUpperCase() === 'POST';
          const body = wantsWrite ? await readBody(req) : {};
          const query = new URL(String(req?.url ?? '/'), 'http://localhost').searchParams;
          const flag = (b, q, fallback) => {
            if (b !== undefined) return Boolean(b);
            const raw = query.get(q);
            if (raw === null) return fallback;
            return raw === '1' || raw === 'true';
          };
          return sendJson(res, 200, {
            ok: true,
            ...(await core.reclaimStale({
              dryRun: flag(body?.dry_run ?? body?.dryRun, 'dry_run', !wantsWrite),
              redispatch: flag(body?.redispatch, 'redispatch', false),
              by: 'human',
            })),
          });
        } catch (error) {
          return fail(res, error);
        }
      },
    },
    {
      path: '/dsh-agent-butler/api/scan',
      handler: async (req, res) => {
        try {
          const isPost = String(req?.method ?? (req?.body ? 'POST' : 'GET')).toUpperCase() === 'POST';
          const query = new URL(req.url ?? '/', 'http://127.0.0.1').searchParams;
          const body = isPost ? await readBody(req) : {};
          const args = toCoreArgs.scanSessions({
            max_sessions: body.max_sessions ?? query.get('max_sessions') ?? undefined,
            hours: body.hours ?? query.get('hours') ?? undefined,
            workspace: body.workspace ?? query.get('workspace') ?? undefined,
            min_chars: body.min_chars ?? query.get('min_chars') ?? undefined,
            limit: body.limit ?? query.get('limit') ?? undefined,
            persist: isPost ? (body.persist ?? true) : false,
          });
          return sendJson(res, 200, { ok: true, ...core.scanSessions(args) });
        } catch (error) {
          return fail(res, error);
        }
      },
    },
    {
      // v2.2.0（P1-4）：把早就结束的卡搬出 board.json，避免它无界增长。
      path: '/dsh-agent-butler/api/archive',
      method: 'POST',
      handler: async (req, res) => {
        try {
          const body = await readBody(req);
          const queryParams = new URL(String(req?.url ?? '/'), 'http://localhost').searchParams;
          const olderThanDays = Number(body?.older_than_days ?? body?.olderThanDays ?? queryParams.get('older_than_days') ?? 7);
          const dryRun = body?.dry_run === undefined ? queryParams.get('dry_run') === '1' : Boolean(body.dry_run);
          return sendJson(res, 200, { ok: true, ...core.archiveTasks({ projectId: body?.project_id ?? body?.projectId ?? null, olderThanDays, dryRun }) });
        } catch (error) {
          return fail(res, error);
        }
      },
    },
    {
      path: '/dsh-agent-butler/kanban',
      handler: async (_req, res) => {
        try {
          if (!fs.existsSync(htmlPath)) {
            return sendHtml(res, 404, '<!doctype html><meta charset="utf-8"><p>kanban-standalone.html 未随包安装。</p>');
          }
          return sendHtml(res, 200, fs.readFileSync(htmlPath, 'utf8'));
        } catch (error) {
          return fail(res, error);
        }
      },
    },
    {
      // v2.2.1：树状架构的唯一真源，Web 面板与独立看板共用一棵树。只读。
      path: '/dsh-agent-butler/api/architecture',
      handler: async (_req, res) => {
        const result = normalizeTree(ARCHITECTURE);
        if (!result.ok) {
          return sendJson(res, 500, { ok: false, code: 'ARCH_SPEC_INVALID', problems: result.problems });
        }
        return sendJson(res, 200, {
          ok: true,
          schema: TREE_SCHEMA,
          plugin: ARCHITECTURE.plugin,
          tree: result.tree,
          stats: treeStats(result.tree),
        });
      },
    },
  ];

  const failures = [];
  for (const route of routes) {
    // 每个 handler 都先过令牌闸门（没配 DSH_BUTLER_TOKEN 时是恒真）。
    const guarded = async (req, res) => {
      if (!authorized(req)) {
        return sendJson(res, 401, { ok: false, code: 'UNAUTHORIZED', error: '缺少或错误的 butler token（设置 DSH_BUTLER_TOKEN 后需带 x-butler-token 头）' });
      }
      return route.handler(req, res);
    };
    try {
      // v2.3.2（C1）：宿主 `register()` 的返回值是**真正的注销函数**
      // （asar 内实现为 `table.set(path, route); return () => table.delete(path)`）。
      // v2.3.1 把返回值丢掉，只清本地数组，宿主路由表永不释放——热重载后新实例
      // 26 条路由全部 `duplicate exact route`，`/api/*` 长期由旧实例应答。
      let handle;
      if (apiName === 'register') {
        handle = server.register({ kind: 'exact', path: route.path, handler: guarded });
      } else if (apiName === 'registerRoute') {
        handle = server.registerRoute({ kind: 'exact', path: route.path, method: route.method, handler: guarded });
      } else if (apiName === 'addRoute') {
        handle = server.addRoute({ path: route.path, method: route.method, handler: guarded });
      } else {
        handle = server.route(route.path, guarded);
      }
      if (typeof handle === 'function') disposers.push({ path: route.path, method: route.method, dispose: handle });
      else probeTargets.push({ path: route.path, method: route.method });
      registered.push(route.path);
    } catch (error) {
      const message = error?.message || String(error);
      failures.push({ path: route.path, message });
      log(`route register failed (${route.path}): ${message}`);
    }
  }

  log(`registered ${registered.length}/${routes.length} routes via webServer.${apiName}()`);
  // 全部因「重复 exact 路由」失败 = 上一个进程/实例还占着这些路径（插件热重载的常见结果）：
  // 此时旧路由仍在服务，/api/health 之类会由旧实例应答，读到的版本号不可信。说清楚，省下次排查。
  if (registered.length === 0 && failures.length > 0 && failures.every((item) => /duplicate exact route/i.test(item.message))) {
    log('all routes already owned by an earlier plugin instance — restart DSH to unify them; until then /api/* may be served by the old version');
  }

  // 注销：优先用宿主给出的 disposer（逆序），没有返回值的才退回能力探测。
  // 幂等——effect 卸载与实例 supersede 都会调它，重复调用不能摘掉别人的路由。
  let disposed = false;
  const unregisterByProbe = (route) => {
    for (const probe of ['unregister', 'unregisterRoute', 'removeRoute']) {
      if (typeof server[probe] !== 'function') continue;
      try {
        server[probe]({ kind: 'exact', path: route.path, method: route.method });
        return true;
      } catch {
        try {
          server[probe](route.path);
          return true;
        } catch {
          /* try the next capability name */
        }
      }
    }
    return false;
  };
  return () => {
    if (disposed) return;
    disposed = true;
    let released = 0;
    for (const entry of [...disposers].reverse()) {
      try {
        entry.dispose();
        released += 1;
      } catch (error) {
        log(`route dispose failed (${entry.path}): ${error?.message || error}`);
      }
    }
    for (const route of probeTargets) {
      if (unregisterByProbe(route)) released += 1;
    }
    registered.length = 0;
    if (routes.length > 0) {
      if (released === 0) {
        log('route disposal unsupported by this host — relying on the process singleton guard to avoid duplicate registration');
      } else {
        log(`route disposal: released ${released}/${routes.length} routes`);
      }
    }
  };
}

export default { registerButlerRoutes };
