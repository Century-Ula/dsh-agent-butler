import fs from 'node:fs';
import path from 'node:path';

/**
 * Best-effort Router wake-up.
 *
 * A UI reject happens outside any agent turn, so nothing would otherwise tell
 * the Router that a card came back. We therefore persist the Router session id
 * (learned from `ctx.agents.currentInitiator()` during butler tool calls) and,
 * on a UI reject, try to deliver one short message to that session.
 *
 * This is explicitly *best effort*: the target may be cold, outside the tree,
 * or the delivery may time out. Every failure mode is reported as a value (and
 * journalled by the caller) instead of thrown, because the guaranteed path is
 * the dynamic system-prompt inbox line — not this message.
 */

const WAKE_TIMEOUT_MS = 5000;

export function routerStatePath(store) {
  return path.join(store.base, 'router.json');
}

export function readRouter(store) {
  const file = routerStatePath(store);
  if (!fs.existsSync(file)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed && parsed.id ? parsed : null;
  } catch {
    return null;
  }
}

/** Remember which session is driving the board (called from tool handlers). */
export function rememberRouter(store, ctx, { source = 'tool' } = {}) {
  const id = ctx?.agents?.currentInitiator?.()?.id;
  if (!id) return null;
  const previous = readRouter(store);
  if (previous?.id === id) return previous;
  const record = { id, at: new Date().toISOString(), source };
  try {
    fs.mkdirSync(store.base, { recursive: true });
    fs.writeFileSync(routerStatePath(store), `${JSON.stringify(record, null, 2)}\n`, 'utf8');
  } catch {
    return record;
  }
  return record;
}

function withTimeout(ms) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  if (typeof timer.unref === 'function') timer.unref();
  return { signal: controller.signal, done: () => clearTimeout(timer) };
}

/** Deliver one short rejection notice to the Router session, or explain why not. */
export async function tryWakeRouter(ctx, core, entry = {}) {
  const subagents = ctx?.subagents;
  const agents = ctx?.agents;
  if (!subagents || typeof subagents.sendMessage !== 'function') {
    return { ok: false, code: 'NO_SUBAGENTS', reason: '当前上下文没有 subagents 服务' };
  }
  const saved = core?.store ? readRouter(core.store) : null;
  if (!saved?.id) {
    return { ok: false, code: 'NO_ROUTER_SESSION', reason: '尚未记录 Router 会话（先调用任意 butler_* 工具即可记录）' };
  }
  const target = agents?.get?.(saved.id);
  if (!target) {
    return { ok: false, code: 'ROUTER_NOT_ATTACHED', reason: '记录的 Router 会话当前不在线' };
  }
  let sender = target;
  try {
    sender = subagents.rootOf?.(target) ?? target;
  } catch {
    sender = target;
  }
  const taskId = entry.taskId ?? '(未知)';
  const attempt = entry.attempt ?? 1;
  const text = [
    `【dsh-Agent-Butler 打回通知】任务 ${taskId} 被前台驳回（第 ${attempt} 次返工）。`,
    `意见：${entry.feedback || '(未填写)'}`,
    '请用 butler_list_tasks 查看队列，处理完后用 butler_ack_feedback 关闭这条提醒。',
  ].join('\n');
  const { signal, done } = withTimeout(WAKE_TIMEOUT_MS);
  try {
    await subagents.sendMessage(sender, target.id, [{ type: 'text', text }], { signal });
    return { ok: true, code: 'WOKEN', routerId: target.id };
  } catch (error) {
    return { ok: false, code: 'SEND_FAILED', reason: String(error?.message ?? error) };
  } finally {
    done();
  }
}

export default { tryWakeRouter, rememberRouter, readRouter, routerStatePath };
