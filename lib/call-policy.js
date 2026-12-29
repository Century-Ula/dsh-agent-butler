/**
 * 子agent 调用策略（纯函数，不碰磁盘/时钟）。
 * 只决定「何时需要一次独立执行体」：收口同一交付物的碎片，不删任何验收规则。
 */
import { parseAcceptance } from './gates.js';

export const DEFAULT_SUBAGENT_POLICY = Object.freeze({
  coalesceFragments: true,
  patrolBatchSize: 4,
  reviewBatching: false,
  reviewBatchSize: 2,
  hardFailureBackoff: true,
  hardFailureBackoffMinutes: 1,
  // DSH 宿主实测报错 `subagent limit reached (active child limit: 6)`：worker 与 manager 共用这一个上限。
  // v2.9.0：默认值从 8 改成 6（本机宿主 cordis.patch.yml 的 maxActiveSubagents 就是 6）。
  // 旧默认 8 让插件以为还有空位，把注定被拒的申请打到宿主上，换回一串 SPAWN_FAILED。
  // 实际值还会由 `capacityLimitOf()` 从报错文本学习并写回设置（见 lib/core.js）。
  // 0 = 不启用该上限。
  hostChildLimit: 6,
});

const int = (value, fallback, min, max) => {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(min, Math.min(max, Math.round(n))) : fallback;
};

export function normalizeSubagentPolicy(input = {}) {
  const raw = input && typeof input === 'object' ? input : {};
  return {
    coalesceFragments: raw.coalesceFragments !== false && raw.coalesce_fragments !== false,
    patrolBatchSize: int(raw.patrolBatchSize ?? raw.patrol_batch_size, 4, 1, 4),
    reviewBatching: raw.reviewBatching === true || raw.review_batching === true,
    reviewBatchSize: int(raw.reviewBatchSize ?? raw.review_batch_size, 2, 1, 4),
    hardFailureBackoff: raw.hardFailureBackoff !== false && raw.hard_failure_backoff !== false,
    hardFailureBackoffMinutes: int(raw.hardFailureBackoffMinutes ?? raw.hard_failure_backoff_minutes, 1, 1, 60),
    hostChildLimit: int(raw.hostChildLimit ?? raw.host_child_limit, DEFAULT_SUBAGENT_POLICY.hostChildLimit, 0, 32),
  };
}

/**
 * 宿主子会话名额是 worker 与 manager 共享的硬上限。只看自己那一类并发数，
 * 会在宿主已经满员时把申请打到宿主上换回一个浪费的 SPAWN_FAILED。
 * 这里把「另一类已活着的数量」从共享上限里扣除，得到本类实际可用的名额。
 */
export function effectiveSpawnCap({ configuredCap, hostChildLimit, otherLive = 0 } = {}) {
  const configured = Math.max(0, Number(configuredCap) || 0);
  const limit = Math.max(0, Number(hostChildLimit) || 0);
  if (limit <= 0) return configured;
  const others = Math.max(0, Number(otherLive) || 0);
  return Math.max(0, Math.min(configured, limit - others));
}

export function subagentPolicyOf(settings = {}) {
  return normalizeSubagentPolicy(settings?.subagentPolicy ?? settings?.subagent_policy ?? {});
}

const PATH_RE = /(?:^|[\s"'`(（[\[,，、:：])((?:[A-Za-z0-9_.-]+\/)*(?:[A-Za-z0-9_.-]+)\.(?:mjs|cjs|jsx|tsx|js|ts|py|md|json|html|css|scss|yml|yaml|toml|sh|sql|vue|svelte|txt))/g;

function pathsIn(text) {
  const out = [];
  for (const match of String(text ?? '').matchAll(PATH_RE)) out.push(match[1].replace(/\\/g, '/').toLowerCase());
  return [...new Set(out)];
}

const ACTION_OR_NOISE = /(实现|修复|新增|创建|编写|产出|交付|重构|设计|生成|更新|调整|完善|梳理|验收|验证|校验|检查|核对|复核|自检|审查|确认|测试|请|帮我|确保|完成|提交|给出|进行|必须|所有|全部|相关|正确|准确|完整|以及|并且|同时|然后|结果|清单|标准|报告|要求|任务|内容|功能|项|的|和|与|及|并|先|再|要|需|对|将|把|在|为|是|有|一个|一份|号)/g;

export function deliveryAnchor(card = {}) {
  return String(card.title ?? '')
    .toLowerCase()
    .replace(/^\s*(?:\d{1,2}[.、)）]|[-*•])\s*/, '')
    .replace(/[^\p{L}\p{N}]+/gu, '')
    .replace(ACTION_OR_NOISE, '');
}

function bigrams(text) {
  const chars = [...text];
  if (chars.length < 2) return new Set(chars);
  return new Set(chars.slice(1).map((ch, i) => chars[i] + ch));
}

export function anchorSimilarity(a, b) {
  const left = deliveryAnchor(a);
  const right = deliveryAnchor(b);
  if (!left || !right) return 0;
  if (left === right) return 1;
  if (left.length >= 3 && right.length >= 3 && (left.includes(right) || right.includes(left))) {
    return Math.min(left.length, right.length) / Math.max(left.length, right.length);
  }
  const x = bigrams(left);
  const y = bigrams(right);
  if (!x.size || !y.size) return 0;
  let common = 0;
  for (const gram of x) if (y.has(gram)) common += 1;
  return (2 * common) / (x.size + y.size);
}

const VERIFY_START = /^(?:验收|核验|验证|校验|检查|核对|复核|自检|审查|确认|测试)(?:项|点|清单|标准|结果|报告|环节|步骤)?(?:[:：\s]|$)/;
const INDEPENDENT_ACTION = /(实现|修复|新增|创建|编写|产出|交付|重构|设计|生成|开发|搭建|部署)/;

export function isVerificationFragment(card = {}) {
  const title = String(card.title ?? '').trim();
  return VERIFY_START.test(title) && !INDEPENDENT_ACTION.test(title);
}

function ruleLines(card) {
  return String(card.acceptance_criteria ?? card.acceptance ?? '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
}

function mergeCards(primary, fragment) {
  const lines = [...ruleLines(primary)];
  for (const line of ruleLines(fragment)) if (!lines.includes(line)) lines.push(line);
  const files = [...new Set([...(primary.targetFiles ?? []), ...(fragment.targetFiles ?? [])])];
  const mergedTitles = [...new Set([...(primary.mergedTitles ?? [primary.title]), fragment.title])];
  return {
    ...primary,
    desc: [primary.desc, fragment.desc].filter(Boolean).join('\n'),
    acceptance_criteria: lines.join('\n'),
    ...(files.length ? { targetFiles: files } : {}),
    mergedTitles,
    mergedCount: mergedTitles.length,
  };
}

/**
 * 把同一 request/角色的碎片收口到真交付卡。
 * 合并条件全部满足才生效：均有机判规则、同角色、无文件冲突、同一交付物锚点（或纯验收片段跟随一个主交付）。
 * 独立交付没有相似锚点，保持独立并行。
 */
export function coalesceDeliveryCards(specs = [], { enabled = true, requestId = null } = {}) {
  const list = Array.isArray(specs) ? specs : [];
  if (!enabled || list.length < 2) return { cards: list.map((spec) => ({ ...spec })), merged: 0, originalCount: list.length };
  const cards = [];
  const journal = [];
  let merged = 0;
  for (const raw of list) {
    const spec = { ...raw };
    const role = spec.suggestedRole ?? spec.suggested_role ?? null;
    const rules = parseAcceptance(spec.acceptance_criteria ?? spec.acceptance ?? '').rules;
    const target = pathsIn([spec.title, spec.desc].filter(Boolean).join(' '));
    const files = [...new Set([...(spec.targetFiles ?? []), ...target])];
    let chosen = -1;
    if (role && rules.length > 0) {
      for (let i = 0; i < cards.length; i += 1) {
        const left = cards[i];
        if ((left.suggestedRole ?? left.suggested_role ?? null) !== role) continue;
        if (parseAcceptance(left.acceptance_criteria ?? left.acceptance ?? '').rules.length === 0) continue;
        const leftFiles = [...new Set([...(left.targetFiles ?? []), ...pathsIn([left.title, left.desc].filter(Boolean).join(' '))])];
        const similarity = anchorSimilarity(left, spec);
        const pureCheck = isVerificationFragment(spec);
        // 文件范围冲突只在两边都声明了不同文件时拒绝；纯验收清单没有自己的文件范围，继承主交付。
        if (files.length && leftFiles.length) {
          const same = files.length === leftFiles.length && files.every((file) => leftFiles.includes(file));
          if (!same) continue;
        }
        if (similarity < 0.5 && !pureCheck) continue;
        if (pureCheck && similarity < 0.5) {
          // 泛泛的「验收通过」只在其是唯一主交付的尾随清单时跟随；多交付时不猜归属。
          const primaries = cards.filter((card) => !isVerificationFragment(card));
          if (primaries.length !== 1 || left !== primaries[0]) continue;
        }
        chosen = i;
        break;
      }
    }
    if (chosen >= 0) {
      const before = cards[chosen];
      cards[chosen] = mergeCards(before, spec);
      merged += 1;
      journal.push({ from: spec.title, into: before.title, requestId, role });
    } else {
      cards.push({ ...spec, ...(files.length ? { targetFiles: files } : {}), mergedTitles: [spec.title] });
    }
  }
  return { cards, merged, originalCount: list.length, journal };
}

const QUOTA_RE = /ACCOUNT_QUOTA|RESOURCE_EXHAUSTED|quota|insufficient.?balance|余额|额度|配额/i;
const LIMIT_RE = /WORKER_CAP|ASSIGN_FAILED|active child|child limit|concurren|too many.*(?:agent|child|session)|并发.*(?:上限|限制)|子会话上限/i;

/** 从宿主报错里读出真实的子会话上限：`subagent limit reached (active child limit: 6)`。 */
export function capacityLimitOf(outcome = {}) {
  const reason = String(outcome?.reason ?? outcome?.message ?? '');
  const match = /active child limit:\s*(\d+)/i.exec(reason) ?? /child limit:\s*(\d+)/i.exec(reason);
  if (!match) return null;
  const value = Number(match[1]);
  return Number.isFinite(value) && value > 0 && value <= 32 ? value : null;
}

/**
 * v2.9.0：这次申请是不是**宿主容量拒绝**（子会话名额满）。
 *
 * 与「角色坏了」的区别：容量是 worker / manager / 别的插件共享的一个总数，
 * 冻住某一个角色既不能让位、还会把这一角色本来能派的卡一起饿死。所以它不进
 * 角色级冷却（`hardFailureOf` 对这类返回 null），而是像 WORKER_CAP 一样回队列
 * 短暂等待，并且不累加 spawnFailCount（否则连续两次就 spawn_blocked）。
 */
export function isCapacityRejection(outcome = {}) {
  const code = String(outcome?.code ?? '').toUpperCase();
  if (code !== 'SPAWN_FAILED' && code !== 'SPAWN_THREW') return false;
  return LIMIT_RE.test(String(outcome?.reason ?? outcome?.message ?? ''));
}

/** 硬失败归类：只有可恢复的容量/父会话/额度错误才进入短冷却；普通代码错误照旧。 */
export function hardFailureOf(outcome = {}) {
  const code = String(outcome?.code ?? '').toUpperCase();
  const reason = String(outcome?.reason ?? outcome?.message ?? '');
  if (code === 'ACCOUNT_QUOTA' || QUOTA_RE.test(reason)) return 'quota';
  // 本地预检（没有真的向宿主要过会话）不是宿主硬失败：不进入角色级冷却。
  if (code === 'WORKER_CAP') return outcome?.invoked === true ? 'capacity' : null;
  if (code === 'ASSIGN_FAILED') {
    // 找不到可用父会话是「当前没有在线根会话」的环境状态，不是 tech-engineer 角色坏了；
    // 给整个角色上冷却会把其他本来能派的卡一起误伤。其余 ASSIGN_FAILED 仍按硬失败处理。
    if (/找不到可用父会话|无可用父会话|可用父会话[^。]*离线|均离线/.test(reason)) return null;
    return 'assign';
  }
  // v2.9.0：宿主「子会话名额满」是共享容量问题，不是角色问题 —— 返回 null，
  // 由 #applySpawnOutcome 走「回队列 + 短退避 + 学习真实上限」的路径。
  if (isCapacityRejection(outcome)) return null;
  return null;
}

export function attemptWasHostCall(outcome = {}) {
  if (outcome?.delivered) return true;
  return ['SPAWN_FAILED', 'SPAWN_THREW', 'ASSIGN_FAILED', 'ACCOUNT_QUOTA'].includes(String(outcome?.code ?? '').toUpperCase());
}

export default { DEFAULT_SUBAGENT_POLICY, normalizeSubagentPolicy, subagentPolicyOf, effectiveSpawnCap, capacityLimitOf, isCapacityRejection, deliveryAnchor, anchorSimilarity, isVerificationFragment, coalesceDeliveryCards, hardFailureOf, attemptWasHostCall };
