/**
 * Mandate（授权范围）：一张卡能碰哪些文件，写在卡上，而不是靠 Worker 自觉。
 *
 * v2.1.0 之前只有 target_files 锁——锁只防「两个人同时改同一个文件」，
 * 不防「一个人改了自己不该改的文件」。Mandate 把范围固化在卡里：
 * 派发时校验目标文件在范围内，提交工件时校验产出路径也在范围内，越界直接拒绝。
 *
 * 空 scope 的语义是「没声明范围」——此时不做限制，但会在卡上标 `scoped: false`，
 * 巡查/面板能看出来这张卡没有授权边界。
 */

import { ButlerError } from './store.js';

export const DEFAULT_MANDATE_HOURS = 24;

export function normalizeRel(value) {
  return String(value ?? '')
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/\/{2,}/g, '/')
    .trim();
}

export function buildMandate({
  scope = [],
  requestedBy = null,
  sessionId = null,
  hours = DEFAULT_MANDATE_HOURS,
  at = Date.now(),
} = {}) {
  const paths = [...new Set((Array.isArray(scope) ? scope : [scope]).map(normalizeRel).filter(Boolean))];
  return {
    scope: paths,
    scoped: paths.length > 0,
    requestedBy: requestedBy ?? null,
    sessionId: sessionId ?? null,
    issuedAt: new Date(at).toISOString(),
    expiresAt: new Date(at + Math.max(1, Number(hours) || DEFAULT_MANDATE_HOURS) * 3600 * 1000).toISOString(),
  };
}

/** `src` 这个范围是否覆盖 `target`：完全相等，或者 target 落在 `src/` 目录下。 */
export function withinScope(scopePath, target) {
  const s = normalizeRel(scopePath);
  const t = normalizeRel(target);
  if (!s) return true;
  if (s === t) return true;
  const dir = s.endsWith('/') ? s : `${s}/`;
  return t.startsWith(dir);
}

export function checkMandate(mandate, files, now = Date.now()) {
  const list = (Array.isArray(files) ? files : [files]).map(normalizeRel).filter(Boolean);
  if (!mandate || !Array.isArray(mandate.scope) || mandate.scope.length === 0) {
    return { ok: true, scoped: false, expired: false, violations: [] };
  }
  const expiredAt = mandate.expiresAt ? Date.parse(mandate.expiresAt) : Number.NaN;
  const expired = Number.isFinite(expiredAt) && expiredAt <= now;
  const violations = list.filter((target) => !mandate.scope.some((scopePath) => withinScope(scopePath, target)));
  return { ok: violations.length === 0 && !expired, scoped: true, expired, violations };
}

export function assertMandate(mandate, files, what = '文件') {
  const report = checkMandate(mandate, files);
  if (report.ok) return report;
  if (report.expired) {
    throw new ButlerError('MANDATE_EXPIRED', `这张卡的授权范围已过期（${mandate.expiresAt}），请重新派发以刷新授权`, {
      scope: mandate.scope,
    });
  }
  throw new ButlerError(
    'OUTSIDE_MANDATE',
    `目标${what}超出这张卡的授权范围：${report.violations.join(', ')}（允许：${mandate.scope.join(', ')}）`,
    { violations: report.violations, scope: mandate.scope },
  );
}

/** 给「没有声明范围」的卡一个可读的说明，面板与工具回执都用它。 */
export function describeMandate(mandate) {
  if (!mandate) return '未声明授权范围';
  if (!mandate.scoped) return '未声明授权范围（不限制）';
  return `授权范围 ${mandate.scope.length} 项：${mandate.scope.slice(0, 3).join(', ')}${mandate.scope.length > 3 ? ' …' : ''}`;
}
