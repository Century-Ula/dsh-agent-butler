/**
 * 板级设置：一份 JSON，`<base>/settings.json`。
 *
 * 为什么单独一个文件而不是塞进 board.json：设置是「人的偏好」，改它不该跟任务
 * 抢看板锁，也不该因为一次并发写就丢掉。所以这里跟 requests/roster/inbox 一样，
 * 走自己的 tmp+rename 原子写。
 *
 * 开关与旋钮：
 *   autoCancelOnDone —— approve 通过后是否立刻关闭卡片（默认 true）。
 *     理由：完成的卡如果一直留在看板上，泳道会越堆越多，人反而看不见还在跑的那几张。
 *     谁要留档，approve 时传 keepOpen / keep_open:true 即可。
 *   autoIngest —— 需求进箱后是否立刻拆卡并派给角色（默认 true，v1.7.0）。
 *     理由：用户的原话是「就算收集了也没有自动拆解派发」——收集了还要人再点一次，
 *     等于把手工活往后挪了一步。默认自动，出问题可以一键关掉。
 *   autoDispatch —— 建出来的卡是否立刻按类型派人（默认 true，v1.8.0）。
 *     理由：用户的原话是「这个派发改为自动派发，识别什么部门，就派发给什么部门」。
 *     它管的是「卡 → 角色」，autoIngest 管的是「需求 → 卡」，两层可以分别关。
 *   captureIm —— 是否把 QQ / IM 聊天机器人里的话也收进收件箱（默认 false，v1.9.0）。
 *     理由：用户的原话是「QQ机器人的需求不用走收件箱，直接给用户出内容」。聊天机器人
 *     有自己的会话与回复通道，把它的需求搬上任务板只会变成没人认领的卡，还会跟那个
 *     会话正在做的事打架。所以默认「聊天机器人自己答」，需要时才打开。
 *   spawnWorkers —— 派发时是否真的向宿主申请一个隔离执行会话（默认 true，v2.1.0）。
 *     理由：v2.0.0 及以前 workerId 只是卡上的标签，没有会话真的在干——上下文隔离
 *     无从谈起。默认开，但这个开关让人可以在一夜之间关掉它（比如只想用板子记活）。
 *   maxLiveWorkers —— 同时活着的 worker 会话上限（默认 3，对应架构里「只保留最近
 *     3–5 个活跃 Session」）。到顶了就把卡留在 work 等下一次续跑，而不是无限制开。
 *   leaseMinutes —— 租约时长（默认 30 分钟，v2.1.0）。领活的一方必须在到期前用
 *     butler_heartbeat 续租，否则卡会被续跑 sweep 回收重派。
 */

import fs from 'node:fs';
import path from 'node:path';

import { sanitizeSegment } from './store.js';
import { DEFAULT_STALE_MINUTES } from './watchdog.js';
import { DEFAULT_LEASE_MINUTES, normalizeLeaseMinutes } from './lease.js';
import { DEFAULT_MAX_LIVE_WORKERS } from './executor.js';

export const DEFAULT_SETTINGS = Object.freeze({
  autoCancelOnDone: true,
  autoIngest: true,
  autoDispatch: true,
  captureIm: false,
  // v2.0.0：巡查层的判据与 Router 的运行时补充规范（Watchdog 可以直接改这两项）
  staleMinutes: DEFAULT_STALE_MINUTES,
  routerPromptExtra: '',
  // v2.1.0：执行层
  spawnWorkers: true,
  maxLiveWorkers: DEFAULT_MAX_LIVE_WORKERS,
  leaseMinutes: DEFAULT_LEASE_MINUTES,
});

export function settingsFile(store) {
  return path.join(store.base, 'settings.json');
}

export function defaultSettings() {
  return { ...DEFAULT_SETTINGS };
}

export function readSettings(store) {
  const file = settingsFile(store);
  try {
    const raw = fs.readFileSync(file, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return defaultSettings();
    return { ...defaultSettings(), ...parsed };
  } catch {
    // 文件不存在、坏 JSON、权限问题 —— 一律回落默认值，不让读设置这件事把插件搞挂
    return defaultSettings();
  }
}

export function writeSettings(store, settings) {
  const file = settingsFile(store);
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `${sanitizeSegment(path.basename(file))}.${process.pid}.tmp`);
  fs.writeFileSync(tmp, `${JSON.stringify(settings, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, file);
  return settings;
}

/**
 * 只覆盖「传进来的键」，没传的保持原值 —— 跟 roster.upsertRole 同一套约定，
 * 免得一次只改一个开关却把别的设置冲成 undefined。
 */
export function updateSettings(store, patch = {}) {
  const current = readSettings(store);
  const next = { ...current };
  const has = (key) => Object.prototype.hasOwnProperty.call(patch, key);
  if (has('autoCancelOnDone')) next.autoCancelOnDone = Boolean(patch.autoCancelOnDone);
  if (has('autoIngest')) next.autoIngest = Boolean(patch.autoIngest);
  if (has('autoDispatch')) next.autoDispatch = Boolean(patch.autoDispatch);
  if (has('captureIm')) next.captureIm = Boolean(patch.captureIm);
  if (has('spawnWorkers')) next.spawnWorkers = Boolean(patch.spawnWorkers);
  if (has('maxLiveWorkers')) {
    const value = Number(patch.maxLiveWorkers);
    next.maxLiveWorkers = Number.isFinite(value) ? Math.max(0, Math.min(10, Math.round(value))) : DEFAULT_MAX_LIVE_WORKERS;
  }
  if (has('leaseMinutes')) next.leaseMinutes = normalizeLeaseMinutes(patch.leaseMinutes);
  if (has('staleMinutes')) {
    const value = Number(patch.staleMinutes);
    // 5 分钟太短会把正常思考当卡死，24 小时太长等于不巡查
    next.staleMinutes = Number.isFinite(value) ? Math.max(5, Math.min(1440, Math.round(value))) : DEFAULT_STALE_MINUTES;
  }
  if (has('routerPromptExtra')) next.routerPromptExtra = String(patch.routerPromptExtra ?? '').slice(0, 4000);
  writeSettings(store, next);
  return next;
}

export function summary(store) {
  const settings = readSettings(store);
  const extra = typeof settings.routerPromptExtra === 'string' ? settings.routerPromptExtra : '';
  return {
    ...settings,
    autoCancelOnDone: Boolean(settings.autoCancelOnDone),
    autoIngest: Boolean(settings.autoIngest),
    autoDispatch: Boolean(settings.autoDispatch),
    captureIm: Boolean(settings.captureIm),
    spawnWorkers: Boolean(settings.spawnWorkers),
    maxLiveWorkers: Number.isFinite(Number(settings.maxLiveWorkers)) ? Number(settings.maxLiveWorkers) : DEFAULT_MAX_LIVE_WORKERS,
    leaseMinutes: normalizeLeaseMinutes(settings.leaseMinutes),
    staleMinutes: Number.isFinite(Number(settings.staleMinutes)) ? Number(settings.staleMinutes) : DEFAULT_STALE_MINUTES,
    routerPromptExtra: extra,
    routerPromptExtraChars: extra.length,
    note: 'autoCancelOnDone：通过后自动收桌（想留档 approve 时传 keep_open）；autoIngest：需求进箱后立刻拆卡；autoDispatch：建出来的卡按类型立刻派给对应部门；captureIm：QQ/IM 聊天机器人的话是否也进收件箱（默认不进，机器人自己答）；spawnWorkers：派发时是否真的开一个隔离执行会话（默认开）；maxLiveWorkers：同时活着的执行会话上限；leaseMinutes：租约时长，到期不续租就回收重派；staleMinutes：多久没动静算卡住（巡查层判据）；routerPromptExtra：追加到 Router 规范末尾的临时规则（巡查层可在线改）',
  };
}

export default { settingsFile, defaultSettings, readSettings, writeSettings, updateSettings, summary };
