#!/usr/bin/env node
/**
 * 存量任务卡归属快照回填（离线维护脚本，默认 dry-run）。
 *
 * 行为见 lib/ownership-backfill.js：按 roleId→suggestedRole→workerId→lastWorkerId
 * 调 resolveOwnership，只补 roleId/roleName/organizationId/organizationName 四个字段，
 * 已有非空值、status/history/lease/workerId/locks/artifact/gate 一律不改；解析不到的
 * 卡列清单不硬填。
 *
 * 用法：
 *   node tools/backfill-ownership.mjs                         # 只读预演（默认 profile 根）
 *   node tools/backfill-ownership.mjs --root <dir>            # 指定看板数据根目录（其下 .dsh-butler）
 *   node tools/backfill-ownership.mjs --apply                 # 锁内备份、原子写盘并记 journal（需人工批准）
 *   node tools/backfill-ownership.mjs --json                  # 机器可读输出
 *
 * 对运行中的现场看板执行 --apply 前，必须先取得人工/责任人的明确授权。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BoardStore } from '../lib/store.js';
import { backfillOwnership } from '../lib/ownership-backfill.js';

export function parseArgs(argv) {
  const args = {
    root: null,
    apply: false,
    json: false,
    tag: 'ownership-backfill',
    keep: 50,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--apply') args.apply = true;
    else if (arg === '--json') args.json = true;
    else if (arg === '--root') args.root = argv[++i] ?? null;
    else if (arg === '--tag') args.tag = argv[++i] ?? args.tag;
    else if (arg === '--keep') args.keep = Number(argv[++i]) || 50;
    else throw new Error(`未知参数：${arg}`);
  }
  if (!args.root) args.root = process.env.BUTLER_ROOT || path.join(os.homedir(), '.dsh', 'profiles', 'desktop');
  args.root = path.resolve(args.root);
  return args;
}

function printHuman(result, root) {
  const { before, after, plan } = result;
  const lines = [];
  lines.push(`看板数据目录   ${path.join(root, '.dsh-butler')}`);
  lines.push(`模式           ${result.dryRun ? 'dry-run（只读预演，不写盘）' : 'apply（持锁 + 备份 + 原子写盘 + journal）'}`);
  lines.push(`任务卡         total=${before.total} complete=${before.complete} missing=${before.missing} partial=${before.partial}`);
  lines.push('按泳道（回填前）：');
  for (const [status, row] of Object.entries(before.byStatus)) {
    lines.push(`  ${status.padEnd(10)} total=${row.total} complete=${row.complete} missing=${row.missing}`);
  }
  lines.push(`计划回填       ${plan.updates.length} 张卡；字段计数 ${JSON.stringify(result.fieldsFilled)}`);
  lines.push(`解析不到       ${plan.unresolved.length} 张（不猜、不硬填）`);
  for (const item of plan.unresolved.slice(0, 20)) {
    lines.push(`  ${item.id} [${item.status ?? '—'}] 缺 ${item.missing.join(',')}；尝试过 ${item.triedRefs.join(' → ') || '（无可用引用）'}`);
  }
  if (plan.unresolved.length > 20) lines.push(`  … 其余 ${plan.unresolved.length - 20} 张见 --json`);
  if (result.conflicts?.length) lines.push(`已有快照与本次解析不一致（保留原值）：${result.conflicts.length} 张`);
  if (!result.dryRun) {
    lines.push(`已写入         ${result.applied ? '是' : '否（没有可补项，严格幂等，未写盘）'}`);
    lines.push(`备份文件       ${result.backup ?? '—'}`);
    lines.push(`journal        ${result.journaled ? '已记录一条 ownership_backfilled 汇总' : `未记录${result.journalError ? `（${result.journalError}）` : ''}`}`);
    lines.push(`回填后         total=${after.total} complete=${after.complete} missing=${after.missing} partial=${after.partial}`);
    lines.push('按泳道（回填后）：');
    for (const [status, row] of Object.entries(after.byStatus)) {
      lines.push(`  ${status.padEnd(10)} total=${row.total} complete=${row.complete} missing=${row.missing}`);
    }
  }
  if (result.dryRun) lines.push('\n(dry-run) 未写盘、未取锁、未备份、未记 journal；取得人工批准后加 --apply 才执行。');
  process.stdout.write(`${lines.join('\n')}\n`);
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const store = new BoardStore(args.root);
  if (!fs.existsSync(store.boardFile)) throw new Error(`找不到看板文件：${store.boardFile}`);
  const result = backfillOwnership(store, { apply: args.apply, tag: args.tag, keep: args.keep });
  if (args.json) {
    process.stdout.write(`${JSON.stringify({ root: args.root, ...result }, null, 2)}\n`);
  } else {
    printHuman(result, args.root);
  }
}

// fileURLToPath 会正确解码路径中的空格（%20）；直接读 URL.pathname 在含空格的目录下永远不等于 argv[1]。
const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (invokedDirectly) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
