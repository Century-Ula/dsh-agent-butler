/**
 * 板级设置：一份 JSON，`<base>/settings.json`。
 *
 * 为什么单独一个文件而不是塞进 board.json：设置是「人的偏好」，改它不该跟任务
 * 抢看板锁，也不该因为一次并发写就丢掉。所以这里跟 requests/roster/inbox 一样，
 * 走自己的 tmp+rename 原子写。
 *
 * 开关与旋钮：
 *   autoCancelOnDone —— 验收通过后是否把已完成卡「收起」为看板矮条（默认 true）。
 *     只影响展示，不改卡状态、不删记录；关闭时完整展示已完成泳道。
 *   maxCardsPerRequest —— 单封需求最多自动拆成多少张卡（默认 20，范围 1–20）。
 *   autoIngest —— 需求进箱后是否立刻拆卡并派给角色（默认 true，v1.7.0）。
 *     理由：用户的原话是「就算收集了也没有自动拆解派发」——收集了还要人再点一次，
 *     等于把手工活往后挪了一步。默认自动，出问题可以一键关掉。
 *   autoDispatch —— 建出来的卡是否立刻按类型派人（默认 true，v1.8.0）。
 *     理由：用户的原话是「这个派发改为自动派发，识别什么部门，就派发给什么部门」。
 *     它管的是「卡 → 角色」，autoIngest 管的是「需求 → 卡」，两层可以分别关。
 *   autoDeletePendingRequests —— 自动清理是否允许删除宽限期已满的待处理信件（默认 true）。
 *     只控制删除这一步；关掉后其它自动拆解/派发照常，宽限已满的信件也保留。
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
import { normalizeSubagentPolicy } from './call-policy.js';

export const DEFAULT_SETTINGS = Object.freeze({
  autoCancelOnDone: true,
  autoIngest: true,
  autoDispatch: true,
  autoDeletePendingRequests: true,
  // v2.9.0：默认**不**自动删除「派发失败」的待处理卡。
  // 线上实测这些失败码（SPAWN_FAILED / ASSIGN_FAILED / WORKER_CAP）几乎全是宿主环境
  // 问题（子会话名额满、父会话离线），卡本身是好的。旧默认开着 = 环境一抖，
  // 用户的需求就被 cancelTask 静默删掉，看板上「活凭空消失」。
  // 需要清板时显式打开：butler_settings{auto_delete_failed_queue_tasks:true}。
  autoDeleteFailedQueueTasks: false,
  captureIm: false,
  // v2.0.0：巡查层的判据与 Router 的运行时补充规范（Watchdog 可以直接改这两项）
  staleMinutes: DEFAULT_STALE_MINUTES,
  routerPromptExtra: '',
  // v2.1.0：执行层
  spawnWorkers: true,
  maxLiveWorkers: DEFAULT_MAX_LIVE_WORKERS,
  leaseMinutes: DEFAULT_LEASE_MINUTES,
  maxLiveManagers: 2,
  oversightMinutes: 20,
  maxCardsPerRequest: 20,
  // 子agent 调用策略：只决定何时需要一个独立执行体，不删验收、不换模型
  subagentPolicy: normalizeSubagentPolicy({}),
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
    const settings = { ...defaultSettings(), ...parsed };
    // v2.9.0 迁移：hostChildLimit 旧默认写死 8，而宿主真实上限是 6
    // （cordis.patch.yml 的 maxActiveSubagents）。存量 settings.json 里存着 8，
    // 不迁移就永远按 8 预检、把注定被拒的申请打到宿主上。只改「恰好等于旧默认 8」的值；
    // 学到真值（#learnHostCapacity）之后写进去的数不会再被这条覆盖。
    if (Number(settings.subagentPolicy?.hostChildLimit) === 8 && parsed.subagentPolicy?.hostChildLimitV290 !== true) {
      settings.subagentPolicy = normalizeSubagentPolicy({ ...settings.subagentPolicy, hostChildLimit: 6 });
    }
    return settings;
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
  if (has('autoDeletePendingRequests')) next.autoDeletePendingRequests = Boolean(patch.autoDeletePendingRequests);
  if (has('autoDeleteFailedQueueTasks')) next.autoDeleteFailedQueueTasks = Boolean(patch.autoDeleteFailedQueueTasks);
  if (has('captureIm')) next.captureIm = Boolean(patch.captureIm);
  if (has('spawnWorkers')) next.spawnWorkers = Boolean(patch.spawnWorkers);
  if (has('maxLiveWorkers')) {
    const value = Number(patch.maxLiveWorkers);
    next.maxLiveWorkers = Number.isFinite(value) ? Math.max(0, Math.min(10, Math.round(value))) : DEFAULT_MAX_LIVE_WORKERS;
  }
  if (has('leaseMinutes')) next.leaseMinutes = normalizeLeaseMinutes(patch.leaseMinutes);
  if (has('maxLiveManagers')) {
    const value = Number(patch.maxLiveManagers);
    next.maxLiveManagers = Number.isFinite(value) ? Math.max(1, Math.min(6, Math.round(value))) : 2;
  }
  if (has('oversightMinutes')) {
    const value = Number(patch.oversightMinutes);
    next.oversightMinutes = Number.isFinite(value) ? Math.max(1, Math.min(1440, Math.round(value))) : 20;
  }
  if (has('maxCardsPerRequest')) {
    const value = Number(patch.maxCardsPerRequest);
    next.maxCardsPerRequest = Number.isFinite(value) ? Math.max(1, Math.min(20, Math.round(value))) : 20;
  }
  if (has('staleMinutes')) {
    const value = Number(patch.staleMinutes);
    // 5 分钟太短会把正常思考当卡死，24 小时太长等于不巡查
    next.staleMinutes = Number.isFinite(value) ? Math.max(5, Math.min(1440, Math.round(value))) : DEFAULT_STALE_MINUTES;
  }
  if (has('routerPromptExtra')) next.routerPromptExtra = String(patch.routerPromptExtra ?? '').slice(0, 4000);
  if (has('subagentPolicy')) {
    // 用户/调用方显式写进来的值就是「明确意图」，打标记后不再被 v2.9.0 的旧默认迁移覆盖。
    next.subagentPolicy = { ...normalizeSubagentPolicy(patch.subagentPolicy), hostChildLimitV290: true };
  }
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
    autoDeletePendingRequests: Boolean(settings.autoDeletePendingRequests),
    autoDeleteFailedQueueTasks: Boolean(settings.autoDeleteFailedQueueTasks),
    captureIm: Boolean(settings.captureIm),
    spawnWorkers: Boolean(settings.spawnWorkers),
    maxLiveWorkers: Number.isFinite(Number(settings.maxLiveWorkers)) ? Number(settings.maxLiveWorkers) : DEFAULT_MAX_LIVE_WORKERS,
    leaseMinutes: normalizeLeaseMinutes(settings.leaseMinutes),
    maxLiveManagers: Number.isFinite(Number(settings.maxLiveManagers)) ? Number(settings.maxLiveManagers) : 2,
    oversightMinutes: Number.isFinite(Number(settings.oversightMinutes)) ? Number(settings.oversightMinutes) : 20,
    maxCardsPerRequest: Number.isFinite(Number(settings.maxCardsPerRequest)) ? Math.max(1, Math.min(20, Math.round(Number(settings.maxCardsPerRequest)))) : 20,
    staleMinutes: Number.isFinite(Number(settings.staleMinutes)) ? Number(settings.staleMinutes) : DEFAULT_STALE_MINUTES,
    routerPromptExtra: extra,
    routerPromptExtraChars: extra.length,
    subagentPolicy: normalizeSubagentPolicy(settings.subagentPolicy),
    note: 'autoCancelOnDone：通过后是否把已完成卡收起为矮条（仅展示，不改状态不删档；关闭展示完整已完成泳道）；autoIngest：需求进箱后立刻拆卡；autoDispatch：建出来的卡按类型立刻派给对应部门；autoDeletePendingRequests：自动删除宽限期已满的待处理信件（默认开，关闭只停删除）；captureIm：QQ/IM 聊天机器人的话是否也进收件箱（默认不进，机器人自己答）；spawnWorkers：派发时是否真的开一个隔离执行会话（默认开）；maxLiveWorkers：同时活着的执行会话上限；leaseMinutes：租约时长，到期不续租就回收重派；maxCardsPerRequest：单封需求自动拆卡上限（1–20）；staleMinutes：多久没动静算卡住（巡查层判据）；routerPromptExtra：追加到 Router 规范末尾的临时规则（巡查层可在线改）',
  };
}

export default { settingsFile, defaultSettings, readSettings, writeSettings, updateSettings, summary };
