/**
 * Lease（租约）：让「谁正在干这张卡」变成有期限的声明，而不是一个永久标签。
 *
 * v2.1.0 之前，卡片进入 work 后只记一个 workerId，谁也不再确认那边还活着；
 * 结果是卡能躺几个小时才被巡查发现（t-021 躺了 306 分钟）。租约把这件事
 * 变成可判定的：到期没续，就说明领活的那一方已经不在，卡该回收重派。
 *
 * 纯函数 + 一次 `now` 传参，方便测试里把时间捏死。
 */

export const DEFAULT_LEASE_MINUTES = 30;
export const MIN_LEASE_MINUTES = 5;
export const MAX_LEASE_MINUTES = 1440;

export function normalizeLeaseMinutes(value, fallback = DEFAULT_LEASE_MINUTES) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(MIN_LEASE_MINUTES, Math.min(MAX_LEASE_MINUTES, Math.round(n)));
}

export function startLease({ owner = null, minutes = DEFAULT_LEASE_MINUTES, at = Date.now() } = {}) {
  const span = normalizeLeaseMinutes(minutes) * 60 * 1000;
  return {
    owner: owner ?? null,
    heartbeatAt: new Date(at).toISOString(),
    expiresAt: new Date(at + span).toISOString(),
  };
}

export function heartbeatLease(lease, { minutes = DEFAULT_LEASE_MINUTES, at = Date.now() } = {}) {
  const span = normalizeLeaseMinutes(minutes) * 60 * 1000;
  return { ...(lease ?? {}), heartbeatAt: new Date(at).toISOString(), expiresAt: new Date(at + span).toISOString() };
}

/** 没有 expiresAt 视为已过期：宁可回收一张没人认领的卡，也不要它永远占着泳道。 */
export function leaseExpired(lease, now = Date.now()) {
  if (!lease || !lease.expiresAt) return true;
  const t = Date.parse(lease.expiresAt);
  return !Number.isFinite(t) || t <= now;
}

export function leaseRemainingMs(lease, now = Date.now()) {
  if (!lease?.expiresAt) return 0;
  const t = Date.parse(lease.expiresAt);
  if (!Number.isFinite(t)) return 0;
  return Math.max(0, t - now);
}

/** 挑出「在 work/review 且租约已过期」的卡，供续跑 sweep 使用。 */
export function expiredLeases(tasks, now = Date.now()) {
  return (Array.isArray(tasks) ? tasks : [])
    .filter((task) => task && (task.status === 'work' || task.status === 'review'))
    .filter((task) => leaseExpired(task.lease, now))
    .map((task) => ({
      taskId: task.id,
      status: task.status,
      workerId: task.workerId ?? null,
      workerSession: task.workerSession ?? null,
      expiresAt: task.lease?.expiresAt ?? null,
      expiredForMs: task.lease?.expiresAt ? Math.max(0, now - Date.parse(task.lease.expiresAt)) : null,
    }));
}
