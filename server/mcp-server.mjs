#!/usr/bin/env node
/**
 * dsh-agent-butler — standalone MCP server.
 *
 * Same ButlerCore, same nine tools, same board on disk. Use it when you want
 * the board shared with a client that speaks MCP instead of the native DSH
 * plugin (Claude Desktop, another DSH profile, a department agent, ...).
 *
 *   node server/mcp-server.mjs --transport stdio
 *   node server/mcp-server.mjs --transport http --port 3978
 *
 * Root resolution: --root, else BUTLER_ROOT, else the process cwd. The board
 * therefore lands in the same `<root>/.dsh-butler/` the plugin uses.
 */
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ButlerCore } from '../lib/core.js';
import { createButlerTools } from '../lib/tools.js';
import { PACKAGE_VERSION } from '../lib/config.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PACKAGE_ROOT = path.dirname(HERE);

const argv = process.argv.slice(2);
const flag = (name, fallback = undefined) => {
  const index = argv.indexOf(`--${name}`);
  if (index >= 0 && argv[index + 1] && !argv[index + 1].startsWith('--')) return argv[index + 1];
  const inline = argv.find((item) => item.startsWith(`--${name}=`));
  return inline ? inline.slice(name.length + 3) : fallback;
};

if (argv.includes('--help') || argv.includes('-h')) {
  process.stdout.write(`dsh-agent-butler MCP server ${PACKAGE_VERSION}

  --transport stdio|http   transport to serve (default stdio)
  --port <n>               HTTP port (default 3978)
  --host <addr>            HTTP bind address (default 127.0.0.1)
  --root <dir>             workspace root that owns .dsh-butler/ (default cwd)
  --project <id>           default project bucket (default main)
  --lock-ttl <ms>          resource lock TTL (default 600000)

Tools: butler_add_task, butler_dispatch_task, butler_submit_artifact,
butler_review_task, butler_lock_resource, butler_unlock_resource,
butler_collect_results, butler_list_tasks, butler_read_artifact.
`);
  process.exit(0);
}

const transport = flag('transport', 'stdio');
const port = Number(flag('port', '3978'));
const host = flag('host', '127.0.0.1');
const rootDir = path.resolve(flag('root', process.env.BUTLER_ROOT || process.cwd()));
const defaultProject = flag('project', process.env.BUTLER_PROJECT || 'main');
const lockTtlMs = Number(flag('lock-ttl', '600000'));

const core = new ButlerCore({ rootDir, defaultProject, lockTtlMs });
const definitions = createButlerTools(core);
const byName = new Map(definitions.map((definition) => [definition.name, definition]));

const SERVER_INFO = { name: 'dsh-agent-butler', version: PACKAGE_VERSION };
const PROTOCOL_VERSION = '2024-11-05';

const log = (...args) => process.stderr.write(`[butler-mcp] ${args.join(' ')}\n`);

const toolList = () =>
  definitions.map((definition) => ({
    name: definition.name,
    description: definition.description,
    inputSchema: definition.parameters ?? { type: 'object', properties: {} },
  }));

const renderResult = (definition, args, result) => {
  try {
    const blocks = definition.output?.render?.(args, result);
    if (Array.isArray(blocks) && blocks.length) return blocks;
  } catch {
    /* fall back to raw JSON below */
  }
  return [{ type: 'text', text: JSON.stringify(result, null, 2) }];
};

async function callTool(name, args) {
  const definition = byName.get(name);
  if (!definition) {
    return { content: [{ type: 'text', text: `未知工具: ${name}。可用: ${[...byName.keys()].join(', ')}` }], isError: true };
  }
  try {
    const result = await definition.execute(args ?? {});
    return { content: renderResult(definition, args ?? {}, result) };
  } catch (error) {
    const code = error?.code ? `${error.code}: ` : '';
    return {
      content: [{ type: 'text', text: `${code}${String(error?.message ?? error)}` }],
      isError: true,
    };
  }
}

async function handle(message) {
  const { id, method, params } = message ?? {};
  const isNotification = id === undefined || id === null;

  const reply = (result) => (isNotification ? null : { jsonrpc: '2.0', id, result });
  const fail = (code, message_) => (isNotification ? null : { jsonrpc: '2.0', id, error: { code, message: message_ } });

  switch (method) {
    case 'initialize':
      return reply({
        protocolVersion: params?.protocolVersion ?? PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions:
          'dsh-Agent-Butler task board. Create a card with butler_add_task (acceptance_criteria is a machine-checked rule DSL), dispatch it, and review the returned gateReport instead of reading whole artifacts.',
      });
    case 'notifications/initialized':
    case 'notifications/cancelled':
      return null;
    case 'ping':
      return reply({});
    case 'tools/list':
      return reply({ tools: toolList() });
    case 'tools/call': {
      const name = params?.name;
      const args = params?.arguments ?? {};
      if (!name) return fail(-32602, 'tools/call 缺少 name');
      return reply(await callTool(name, args));
    }
    case 'resources/list':
      return reply({ resources: [] });
    case 'prompts/list':
      return reply({ prompts: [] });
    default:
      return fail(-32601, `未实现的方法: ${method}`);
  }
}

// ------------------------------------------------------------------ stdio

function serveStdio() {
  let buffer = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buffer += chunk;
    let index = buffer.indexOf('\n');
    while (index >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      index = buffer.indexOf('\n');
      if (!line) continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch (error) {
        process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: `JSON 解析失败: ${error.message}` } })}\n`);
        continue;
      }
      Promise.resolve(handle(message))
        .then((response) => {
          if (response) process.stdout.write(`${JSON.stringify(response)}\n`);
        })
        .catch((error) => {
          log('handler error', error?.message ?? error);
          if (message?.id !== undefined && message?.id !== null) {
            process.stdout.write(
              `${JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32603, message: String(error?.message ?? error) } })}\n`,
            );
          }
        });
    }
  });
  process.stdin.on('end', () => process.exit(0));
  log(`stdio ready root=${rootDir} tools=${definitions.length}`);
}

// ------------------------------------------------------------------- http

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function serveHttp() {
  const server = http.createServer(async (req, res) => {
    const send = (statusCode, payload, type = 'application/json; charset=utf-8') => {
      res.statusCode = statusCode;
      res.setHeader('content-type', type);
      res.setHeader('access-control-allow-origin', '*');
      res.setHeader('access-control-allow-headers', 'content-type, accept, mcp-protocol-version');
      res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS');
      res.end(typeof payload === 'string' ? payload : JSON.stringify(payload));
    };

    if (req.method === 'OPTIONS') return send(204, '');

    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? `${host}:${port}`}`);

    if (req.method === 'GET' && url.pathname === '/health') {
      return send(200, { ok: true, ...core.health(), tools: definitions.length, serverInfo: SERVER_INFO });
    }

    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/mcp')) {
      return send(
        200,
        `dsh-agent-butler MCP server ${PACKAGE_VERSION}\nPOST /mcp with JSON-RPC 2.0. Tools: ${[...byName.keys()].join(', ')}\n`,
        'text/plain; charset=utf-8',
      );
    }

    if (req.method === 'POST' && (url.pathname === '/mcp' || url.pathname === '/')) {
      let payload;
      try {
        payload = JSON.parse(await readBody(req));
      } catch (error) {
        return send(400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: `JSON 解析失败: ${error.message}` } });
      }
      try {
        if (Array.isArray(payload)) {
          const responses = (await Promise.all(payload.map((item) => handle(item)))).filter(Boolean);
          return send(200, responses);
        }
        const response = await handle(payload);
        if (!response) return send(202, {});
        return send(200, response);
      } catch (error) {
        return send(500, { jsonrpc: '2.0', id: payload?.id ?? null, error: { code: -32603, message: String(error?.message ?? error) } });
      }
    }

    return send(404, { ok: false, error: `未知路径 ${req.method} ${url.pathname}` });
  });

  server.listen(port, host, () => {
    log(`http listening on http://${host}:${port}/mcp root=${rootDir} tools=${definitions.length}`);
  });
  const shutdown = () => server.close(() => process.exit(0));
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

log(`v${PACKAGE_VERSION} package=${PACKAGE_ROOT} root=${rootDir} project=${defaultProject}`);

if (transport === 'http') serveHttp();
else serveStdio();
