#!/usr/bin/env node
/**
 * 修复需求收件箱的两类脏数据（一次性维护工具，可反复跑）：
 *
 * 1. **撞号**：旧版 `appendRequest` 用 `rows.length + 1` 生成 id，收件箱填满
 *    MAX_KEEP 之后长度恒为 200，于是每条新需求都是同一个 id（实测整箱 12 条
 *    r-201）。`lib/requests.js` 已修成单调 max+1；本工具负责把**已经写坏的文件**
 *    里的重复 id 改成唯一序号。
 * 2. **派活回执被误当需求**：worker 会话里 `Agent lead sent a message: …` 的回执
 *    会经宿主事件进收件箱。它们不是用户需求，标成 ignored 才不会一直挂在
 *    「待拆解」计数上。
 *
 * 默认 dry-run：只打印将要做什么。加 `--apply` 才写盘，写前自动备份。
 *
 * 用法：
 *   node tools/repair-request-ids.mjs --file <requests.jsonl>        # 预演
 *   node tools/repair-request-ids.mjs --file <requests.jsonl> --apply
 *   node tools/repair-request-ids.mjs --file <…> --apply --no-junk   # 只修 id
 */
import fs from 'node:fs';
import path from 'node:path';

const DEFAULT_REASON = '派活回执 / 宿主噪音被误当需求，非用户需求';

function parseArgs(argv) {
  const out = { file: null, apply: false, junk: true };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--apply') out.apply = true;
    else if (arg === '--no-junk') out.junk = false;
    else if (arg === '--file') out.file = argv[++i] ?? null;
  }
  if (!out.file) throw new Error('缺少 --file <requests.jsonl>');
  return out;
}

export function looksLikeNoise(text) {
  const body = String(text ?? '').trim();
  if (!body) return false;
  if (body.startsWith('Agent ')) return true;
  if (/^You are repeating the exact same tool call/i.test(body)) return true;
  if (/^Repeated tool call detected/i.test(body)) return true;
  if (/^The working directory changed from/i.test(body)) return true;
  return false;
}

/** 下一个可用序号：文件内最大序号 +1，跳过已占用。 */
function nextFreeId(taken) {
  let max = 0;
  for (const id of taken) {
    const n = Number(String(id ?? '').replace(/^r-/, ''));
    if (Number.isFinite(n) && n > max) max = n;
  }
  let seq = max + 1;
  while (taken.has(`r-${String(seq).padStart(3, '0')}`)) seq += 1;
  return `r-${String(seq).padStart(3, '0')}`;
}

export function repair(rows, { junk = true, at = new Date().toISOString() } = {}) {
  const seen = new Set();
  const repairedIds = [];
  const ignored = [];
  const next = [];

  for (const row of rows) {
    const entry = { ...row };
    const id = String(entry.id ?? '');
    if (!id || seen.has(id)) {
      const fresh = nextFreeId(seen);
      repairedIds.push({ from: id || '(缺失)', to: fresh });
      entry.id = fresh;
      entry.repairedAt = at;
    }
    seen.add(entry.id);

    if (junk && entry.status === 'open' && looksLikeNoise(entry.text)) {
      entry.status = 'ignored';
      entry.ignoredAt = at;
      entry.reason = entry.reason || DEFAULT_REASON;
      entry.updatedAt = at;
      ignored.push({ id: entry.id, preview: String(entry.text ?? '').slice(0, 60) });
    }
    next.push(entry);
  }

  return { rows: next, repairedIds, ignored };
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const file = path.resolve(args.file);
  if (!fs.existsSync(file)) throw new Error(`文件不存在：${file}`);

  const raw = fs.readFileSync(file, 'utf8');
  const rows = [];
  let torn = 0;
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try {
      rows.push(JSON.parse(line));
    } catch {
      torn += 1;
    }
  }

  const { rows: fixed, repairedIds, ignored } = repair(rows, { junk: args.junk });
  const open = fixed.filter((row) => row.status === 'open');

  console.log(`file            ${file}`);
  console.log(`rows            ${rows.length}${torn ? ` (+${torn} torn line(s) skipped)` : ''}`);
  console.log(`duplicate ids   ${repairedIds.length}`);
  for (const item of repairedIds) console.log(`  ${item.from} -> ${item.to}`);
  console.log(`noise -> ignored ${ignored.length}`);
  for (const item of ignored) console.log(`  ${item.id}  ${item.preview}`);
  console.log(`open after      ${open.length}`);
  for (const row of open) console.log(`  ${row.id}  ${String(row.text ?? '').slice(0, 70)}`);

  if (!args.apply) {
    console.log('\n(dry-run) 加 --apply 才会写盘');
    return;
  }
  if (!repairedIds.length && !ignored.length) {
    console.log('\n没有需要修的地方，未写盘');
    return;
  }

  const backup = `${file}.bak-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  fs.copyFileSync(file, backup);
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, fixed.map((row) => JSON.stringify(row)).join('\n') + (fixed.length ? '\n' : ''), 'utf8');
  fs.renameSync(tmp, file);
  console.log(`\nwritten         ${file}\nbackup          ${backup}`);
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
if (invokedDirectly) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}

export default { repair, looksLikeNoise };
