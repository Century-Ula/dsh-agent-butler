/**
 * Cross-session requirement mining (v1.3.0).
 *
 * DSH persists every conversation as `<sessions>/<workspace>/session-<id>/session.v4.jsonl.zstd`.
 * The container is a **concatenation of independent Zstandard frames**, each frame holding one
 * or more JSONL records — `zlib.zstdDecompressSync()` alone only decodes the first frame, and a
 * streaming decoder aborts at the second frame descriptor. So this module ships a structural
 * frame scanner (block headers only, no decompression) before decoding each frame separately.
 *
 * Everything here is read-only and dependency-free: no `board.json` writes, no board lock.
 * @module dsh-agent-butler/sessions
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

import { imSourceOf, isHarnessNotice, isLowSignal } from './ingest.js';

const ZSTD_MAGIC = 0xFD2FB528;

/**
 * One structurally complete Zstandard frame inside the concatenated container.
 * @typedef {{ start: number, end: number }} ZstdFrameRange
 */

/**
 * Locate complete frames without decompressing their blocks.
 * Mirrors the container layout DSH's own session-persistence backend writes.
 * @param buffer - bytes of a session artifact.
 * @param maxFrames - optional cap for metadata-only readers.
 * @returns complete frame ranges in file order, plus the start of a torn final frame.
 */
export function scanZstdFrames(buffer, maxFrames = Number.POSITIVE_INFINITY) {
  const frames = [];
  let offset = 0;

  while (offset < buffer.length) {
    const start = offset;
    if (buffer.length - offset < 4) return { frames, tornStart: start };
    if (buffer.readUInt32LE(offset) !== ZSTD_MAGIC) {
      throw new Error(`invalid Zstandard frame magic at byte ${offset}`);
    }
    offset += 4;

    if (offset === buffer.length) return { frames, tornStart: start };
    const descriptor = buffer.readUInt8(offset);
    offset += 1;
    if ((descriptor & 0x18) !== 0) {
      throw new Error(`reserved frame-header bit at byte ${offset - 1}`);
    }

    const contentSizeFlag = descriptor >>> 6;
    const singleSegment = (descriptor & 0x20) !== 0;
    const checksum = (descriptor & 0x04) !== 0;
    const dictionaryFlag = descriptor & 0x03;
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag;
    const contentSizeBytes = contentSizeFlag === 0
      ? (singleSegment ? 1 : 0)
      : 1 << contentSizeFlag;
    const remainingHeaderBytes = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes;
    if (buffer.length - offset < remainingHeaderBytes) return { frames, tornStart: start };
    offset += remainingHeaderBytes;

    for (;;) {
      if (buffer.length - offset < 3) return { frames, tornStart: start };
      const blockHeader = buffer.readUIntLE(offset, 3);
      offset += 3;
      const lastBlock = (blockHeader & 1) !== 0;
      const blockType = (blockHeader >>> 1) & 0x03;
      const blockSize = blockHeader >>> 3;
      if (blockType === 0x03) return { frames, tornStart: start };
      const payloadBytes = blockType === 0x01 ? 1 : blockSize;
      if (buffer.length - offset < payloadBytes) return { frames, tornStart: start };
      offset += payloadBytes;
      if (lastBlock) break;
    }

    if (checksum) {
      if (buffer.length - offset < 4) return { frames, tornStart: start };
      offset += 4;
    }
    frames.push({ start, end: offset });
    if (frames.length === maxFrames) return { frames };
  }

  return { frames };
}

/**
 * Decode every complete frame and parse its JSONL lines.
 * Corrupt or torn frames are skipped rather than thrown, so one damaged batch cannot hide a
 * whole conversation.
 * @param buffer - session artifact bytes.
 * @param frames - ranges from {@link scanZstdFrames}.
 * @returns parsed records in file order.
 */
export function decodeFrames(buffer, frames) {
  const records = [];
  for (const frame of frames) {
    let text;
    try {
      text = zlib.zstdDecompressSync(buffer.subarray(frame.start, frame.end)).toString('utf8');
    } catch {
      continue;
    }
    for (const line of text.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        records.push(JSON.parse(trimmed));
      } catch {
        // 撕裂行：保留其余记录
      }
    }
  }
  return records;
}

/** Default sessions root: `<home>/.dsh/sessions`, overridable for tests and exotic installs. */
export function sessionsRoot(env = process.env) {
  return env.DSH_SESSIONS_DIR
    ? path.resolve(env.DSH_SESSIONS_DIR)
    : path.join(os.homedir(), '.dsh', 'sessions');
}

/**
 * `--C-SSP-E--` → `C:\SSP\E`; unknown shapes return the raw folder name.
 * The workspace folder encodes the drive letter as a plain segment, so the colon has to be
 * rebuilt explicitly (`C-SSP-E` → `C:` + `\SSP\E`) or every comparison against a real path fails.
 */
export function workspaceDirFromFolder(folder) {
  const match = /^--(.*)--$/.exec(folder);
  if (!match) return folder;
  const inner = match[1].replace(/-/g, path.sep);
  const drive = /^([A-Za-z])(?:\\|$)/.exec(inner);
  if (drive) return `${drive[1].toUpperCase()}:${inner.slice(1)}`;
  return inner.length === 1 ? `${inner.toUpperCase()}:${path.sep}` : inner;
}

/** Text of one `user/message` record; images are counted, never inlined. */
export function messageText(record) {
  const blocks = record?.data?.content;
  if (!Array.isArray(blocks)) return '';
  return blocks
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
    .trim();
}

/** Images attached to one `user/message` record. */
export function messageImages(record) {
  const blocks = record?.data?.content;
  if (!Array.isArray(blocks)) return 0;
  return blocks.filter((block) => block?.type === 'image').length;
}

const NOISE_TEXTS = new Set([
  '继续', '继续实施', '开始', '开始实施', '恢复', '你好', 'hi', 'hello', 'ok', '好的', '可以',
  '是的', '对', '行', '嗯', '下一步', '接着做', '停下', '停', '不用', '不要', '取消',
]);

/**
 * Process chatter that arrives as a user message but is not a deliverable request:
 * "已经重启了DSH" / "还有一个任务没有处理" / "可以，最好是…". Mining these turns the
 * inbox into a transcript echo, so they are rejected instead of carded.
 */
const NOISE_PATTERNS = [
  /^(?:已经|我已|都)(?:.{0,8})?(?:重启|重载|刷新|完成|好了|装好)/,
  /^(?:现在|目前)?(?:可以|能)(?:开始|继续|实施|执行)了?$/,
  /^还有一个(?:任务|需求|问题)/,
  /^(?:嗯|哦|啊|好|行|对)/,
  /^(?:谢谢|感谢|辛苦了)/,
  // 「继续处理剩余待处理任务」这类话单独看没有任何可执行信息，
  // 抓到收件箱只会制造一条拆不动的卡；它真正的含义在上一条需求里。
  /^(?:继续|接着)(?:处理|完成|实施|执行)[\u4e00-\u9fa5]{0,8}(?:任务|需求|工作|内容)[。.!！]?$/,
];

/**
 * Assistant-voice / document-paste signatures.
 *
 * The miner reads *user* messages, but users routinely paste an assistant's reply
 * back into the box ("为了更直观地展示…我为您制作了以下三种图表"), or paste a whole
 * document with headings and code fences. Those are deliverables, not requirements,
 * and turning them into cards produced r-009 (2949 chars of markdown) and
 * r-010 ("Document End. HARNESS 请将本文档解析为 Workflow").
 */
const ASSISTANT_VOICE_PATTERNS = [
  /我(?:为您|给你|帮你)(?:制作|整理|准备|生成|编写|写)/,
  /(?:以下|下面)(?:是|为|三种|几个|这些)(?:.{0,6})?(?:图表|方案|步骤|清单|内容|代码)/,
  /^\s*Document End/i,
  /^\s*请将(?:本|这)(?:文档|内容)解析为/i,
  /(?:^|\n)\s*(?:以下|下面)是(?:完整|详细|最终)/,
  /(?:已|我)(?:经)?(?:为你|给您|帮你)?(?:完成|改好|写好|做好)了?[。\n]/,
];

/** 文档粘贴的特征：代码围栏或大量 Markdown 结构行。 */
function looksLikeDocument(value) {
  if (/```/.test(value)) return true;
  const lines = value.split('\n');
  const structural = lines.filter((line) => /^\s*(?:#{1,6}\s|\|.*\||[-*+]\s|\d+[.)]\s)/.test(line)).length;
  return structural >= 4 && structural / Math.max(1, lines.length) > 0.4;
}

/**
 * Machine-injected context and one-word acknowledgements are not requirements.
 * Pure function so the panel, the Router tool and the ingest pipeline agree.
 */
export function isRequirementText(text, { minChars = 10 } = {}) {
  const value = String(text ?? '').trim();
  if (!value) return false;
  if (value.length < minChars) return false;
  if (NOISE_TEXTS.has(value)) return false;
  if (NOISE_PATTERNS.some((pattern) => pattern.test(value))) return false;
  if (value.startsWith('/')) return false;
  if (value.startsWith('{') || value.startsWith('[')) return false;
  if (isHarnessNotice(value)) return false;
  if (isLowSignal(value)) return false;
  if (ASSISTANT_VOICE_PATTERNS.some((pattern) => pattern.test(value))) return false;
  if (looksLikeDocument(value)) return false;
  return true;
}

/** 聊天机器人专用工作区（dsh-im 把 QQ/IM 会话放在 `~/.dsh/im`，会话目录名 `--…-.dsh-im--`）。 */
export const IM_WORKSPACE_PATTERN = /(?:^|\/)\.dsh[-_/]?im(?:[\/]|$)/;

export function isImWorkspace(value) {
  if (typeof value !== 'string' || !value) return false;
  const normalized = value.replace(/\\/g, '/').toLowerCase();
  // 1) 会话的 cwd：C:\Users\admin\.dsh\im
  if (normalized.includes('/.dsh/im')) return true;
  // 2) 会话目录名：--C-Users-admin-.dsh-im--
  if (/--.*\.dsh[-_]im--$/.test(normalized)) return true;
  // 3) 其他形态：…/.dsh-im 或 …/.dsh_im
  return IM_WORKSPACE_PATTERN.test(normalized);
}

/**
 * Requirement candidates from one conversation.
 * @param records - parsed session records.
 * @param options - `{minChars, maxChars, limit, includeIm}`.
 * @returns `[{seq, at, text, chars, images}]` newest last.
 */
export function extractRequirements(
  records,
  { minChars = 10, maxChars = 4000, limit = 40, firstPerTurn = true, includeLatest = false, includeIm = false } = {},
) {
  const out = [];
  const seen = new Set();
  let sawTurnMarker = false;
  let turnHasRequirement = false;
  // 「一条会话正在被推进」的判据：最后一句仍在进行中的用户话。开场那句之外，
  // 中间那些「继续 / 改成这样」是执行细节，不该各建一张卡；但如果这条会话此刻
  // 还在跑，最后那句就是当前真正在做的活，漏掉它收件箱就只看得到已经结束的工作。
  let lastQualified = null;
  for (const record of records) {
    if (record?.type === 'turn/start') {
      sawTurnMarker = true;
      turnHasRequirement = false;
      continue;
    }
    if (record?.type !== 'user/message') continue;
    // 聊天机器人投进来的话（source 带 qq-… 之类的 rpcId）不是本机用户在排队，
    // 它由那条 QQ 会话自己回答；挖进收件箱等于替机器人抢活。
    if (!includeIm && imSourceOf(record?.data)) continue;
    const text = messageText(record);
    if (!isRequirementText(text, { minChars })) continue;
    lastQualified = { record, text };
    // 一轮对话里只有开场那句是需求；后续追问是执行细节，不该再生成一张卡。
    if (firstPerTurn && sawTurnMarker && turnHasRequirement) continue;
    turnHasRequirement = true;
    const clipped = text.length > maxChars ? `${text.slice(0, maxChars)}…` : text;
    const key = clipped.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      seq: record.seq ?? null,
      at: record.time ?? null,
      text: clipped,
      chars: clipped.length,
      images: messageImages(record),
    });
  }
  if (includeLatest && lastQualified) {
    const clipped = lastQualified.text.length > maxChars
      ? `${lastQualified.text.slice(0, maxChars)}…`
      : lastQualified.text;
    const key = clipped.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push({
        seq: lastQualified.record.seq ?? null,
        at: lastQualified.record.time ?? null,
        text: clipped,
        chars: clipped.length,
        images: messageImages(lastQualified.record),
        inProgress: true,
      });
    }
  }
  return out.length > limit ? out.slice(-limit) : out;
}

/** Conversation identity lifted from the artifacts themselves. */
export function sessionSummary(records, { id = null, file = null } = {}) {
  const meta = records.find((record) => record?.type === 'session') ?? {};
  const data = meta.data ?? meta;
  const titles = records.filter((record) => record?.type === 'session/title');
  const userTitled = [...titles].reverse().find((record) => record?.data?.source?.kind === 'user');
  const title = userTitled?.data?.title ?? titles.at(-1)?.data?.title ?? null;
  const lastMessage = [...records].reverse().find((record) => typeof record?.time === 'number');
  return {
    id: data.id ?? id,
    file,
    cwd: data.cwd ?? null,
    agentPreset: data.agentPreset ?? null,
    createdAt: data.createdAt ?? null,
    title,
    titleSource: userTitled ? 'user' : (titles.length ? 'llm' : null),
    lastAt: lastMessage?.time ?? null,
    userMessages: records.filter((record) => record?.type === 'user/message').length,
  };
}

/** Read and parse one session artifact; oversized or corrupt files yield `null`. */
export function readSession(file, { maxBytes = 48 * 1024 * 1024 } = {}) {
  const stat = fs.statSync(file);
  if (stat.size > maxBytes) return null;
  const raw = fs.readFileSync(file);
  const { frames, tornStart } = scanZstdFrames(raw);
  const records = decodeFrames(raw, frames);
  return { records, frames: frames.length, tornStart: tornStart ?? null, bytes: stat.size, mtime: stat.mtimeMs };
}

/**
 * Session artifacts on disk, newest first.
 * @param options - `{root, workspace, maxSessions, sinceMs, maxBytes}`.
 */
export function listSessionFiles({
  root = sessionsRoot(),
  workspace = null,
  maxSessions = 10,
  sinceMs = null,
  maxBytes = 48 * 1024 * 1024,
} = {}) {
  const out = [];
  let workspaces;
  try {
    workspaces = fs.readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory());
  } catch {
    return out;
  }
  for (const entry of workspaces) {
    const workspaceDir = workspaceDirFromFolder(entry.name);
    if (workspace) {
      const wanted = path.resolve(workspace).toLowerCase();
      if (path.resolve(workspaceDir).toLowerCase() !== wanted) continue;
    }
    const folder = path.join(root, entry.name);
    let sessions;
    try {
      sessions = fs.readdirSync(folder, { withFileTypes: true }).filter((item) => item.isDirectory());
    } catch {
      continue;
    }
    for (const session of sessions) {
      const file = path.join(folder, session.name, 'session.v4.jsonl.zstd');
      let stat;
      try {
        stat = fs.statSync(file);
      } catch {
        continue;
      }
      if (stat.size === 0 || stat.size > maxBytes) continue;
      if (sinceMs !== null && stat.mtimeMs < sinceMs) continue;
      out.push({
        id: session.name.replace(/^session-/, ''),
        folder: entry.name,
        workspaceDir,
        file,
        bytes: stat.size,
        mtime: stat.mtimeMs,
      });
    }
  }
  out.sort((a, b) => b.mtime - a.mtime);
  return out.slice(0, maxSessions);
}

/**
 * Mine requirement candidates across conversations.
 * @param options - `{root, workspace, maxSessions, sinceHours, minChars, perSession, maxBytes}`.
 * @returns `{scanned, sessions, candidates, stats}`; candidates carry session provenance.
 */
export function scanSessions({
  root = sessionsRoot(),
  workspace = null,
  maxSessions = 10,
  sinceHours = null,
  minChars = 10,
  perSession = 40,
  maxBytes = 48 * 1024 * 1024,
  activeHours = 12,
  includeIm = false,
} = {}) {
  const sinceMs = sinceHours === null ? null : Date.now() - sinceHours * 3600 * 1000;
  const activeMs = Math.max(0, Number(activeHours) || 0) * 3600 * 1000;
  const now = Date.now();
  const files = listSessionFiles({ root, workspace, maxSessions, sinceMs, maxBytes });
  const sessions = [];
  const candidates = [];
  const seen = new Set();
  let failed = 0;

  for (const entry of files) {
    // 聊天机器人的会话整条跳过，连读都不读：它的话由它自己回，搬进收件箱只会
    // 变成无人认领的卡（实测 QQ 会话就落在 `--…-.dsh-im--` 下）。
    if (!includeIm && (isImWorkspace(entry.folder) || isImWorkspace(entry.file))) continue;
    let parsed;
    try {
      parsed = readSession(entry.file, { maxBytes });
    } catch {
      failed += 1;
      continue;
    }
    if (!parsed) {
      failed += 1;
      continue;
    }
    const summary = sessionSummary(parsed.records, { id: entry.id, file: entry.file });
    // 最近 activeHours 小时内还有动静的会话算「正在推进」，这类会话要连最后一句一起收，
    // 否则收件箱里永远只有已经结束的活，正在做的那件反而看不见。
    const active = Boolean(summary.lastAt) && activeMs > 0 && now - summary.lastAt <= activeMs;
    const requirements = extractRequirements(parsed.records, {
      minChars,
      limit: perSession,
      includeLatest: active,
      includeIm,
    });
    sessions.push({ ...summary, workspace: entry.folder, active, requirements: requirements.length });
    for (const requirement of requirements) {
      const key = requirement.text.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      candidates.push({
        ...requirement,
        sessionId: summary.id,
        sessionTitle: summary.title,
        cwd: summary.cwd,
        workspace: entry.folder,
        activeSession: active,
        inProgress: Boolean(requirement.inProgress) || active,
      });
    }
  }

  candidates.sort((a, b) => (b.at ?? 0) - (a.at ?? 0));
  return {
    scanned: files.length,
    failed,
    sessions,
    candidates,
    stats: {
      sessions: sessions.length,
      candidates: candidates.length,
      userMessages: sessions.reduce((total, session) => total + session.userMessages, 0),
      root,
    },
  };
}
