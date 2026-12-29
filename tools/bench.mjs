/**
 * v2.3.2 优化实测脚本（对应文档《性能瓶颈分析与优化方案》第二章基线）。
 *
 * 用法：
 *   node tools/bench.mjs            # 只测当前状态（不动数据）
 *   node tools/bench.mjs --archive  # 先量「优化前」，跑一次归档，再量「优化后」
 *
 * 不写任何业务数据，除非显式传 --archive（那时 archiveTasks 自己会先备份 board.json）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

import { ButlerCore } from '../lib/core.js';
import { countOpen, listRequests, readRequests, summary as requestsSummary } from '../lib/requests.js';
import { stats as sidechannelStats } from '../lib/sidechannel.js';

const root = process.env.BENCH_ROOT ?? path.join(os.homedir(), '.dsh', 'profiles', 'desktop');
const wantArchive = process.argv.includes('--archive');
const repeatArg = process.argv.indexOf('--repeat');
// 单次测量的抖动主要来自磁盘与 GC；报数一律用「重复 N 次取中位数」，避免挑最好看的一次。
const repeat = repeatArg >= 0 ? Math.max(1, Number(process.argv[repeatArg + 1]) || 1) : 1;
const core = new ButlerCore({ rootDir: root });

const time = (label, rounds, fn) => {
  fn(); // 预热（缓存/首读）
  const samples = [];
  for (let index = 0; index < rounds; index += 1) {
    const startedAt = performance.now();
    fn();
    samples.push(performance.now() - startedAt);
  }
  samples.sort((a, b) => a - b);
  const avg = samples.reduce((sum, value) => sum + value, 0) / samples.length;
  return { label, rounds, avgMs: Number(avg.toFixed(3)), p95Ms: Number(samples[Math.floor(samples.length * 0.95)]?.toFixed(3) ?? 0) };
};

/** 同一批指标跑 N 轮，逐条取中位数（测量方法写进报告，避免「挑一次」）。 */
const aggregate = (runs) => {
  const labels = runs[0].map((row) => row.label);
  return labels.map((label) => {
    const rows = runs.map((run) => run.find((row) => row.label === label));
    const medians = rows.map((row) => row.avgMs).sort((a, b) => a - b);
    const p95s = rows.map((row) => row.p95Ms).sort((a, b) => a - b);
    const pick = (values) => values[Math.floor((values.length - 1) / 2)];
    return { label, rounds: rows[0].rounds, avgMs: pick(medians), p95Ms: pick(p95s), runs: runs.length };
  });
};

/** 复刻 routes.js 的轻量指纹：6 个权威文件的 stat + 轮转数 + 目录签名。 */
const fingerprintCost = () => {
  const base = core.baseDir;
  const names = ['board.json', 'roster.json', 'router.json', 'settings.json', 'requests.jsonl', 'journal.jsonl'];
  for (const name of names) {
    try {
      fs.statSync(path.join(base, name));
    } catch {
      /* 缺文件就是 - */
    }
  }
  try {
    fs.readdirSync(path.join(base, 'sidechannel'));
  } catch {
    /* 没有旁路目录 */
  }
};

const sizeOf = (file) => {
  try {
    return fs.statSync(file).size;
  } catch {
    return 0;
  }
};

function measure(tag) {
  const first = measureOnce();
  const runs = [first.rows];
  for (let index = 1; index < repeat; index += 1) runs.push(measureOnce().rows);
  return { ...first, tag, rows: aggregate(runs) };
}

function measureOnce() {
  const bytes = sizeOf(path.join(core.baseDir, 'board.json'));
  const requestsBytes = sizeOf(path.join(core.baseDir, 'requests.jsonl'));
  const journalBytes = sizeOf(path.join(core.baseDir, 'journal.jsonl'));
  const board = core.store.readBoard();
  const project = Object.values(board.projects)[0]?.id;
  const rows = [
    time('readBoard()', 30, () => core.store.readBoard()),
    time('boardSnapshot()', 20, () => core.boardSnapshot({ projectId: project })),
    time('requests({status:open})', 30, () => listRequests(core.store, { status: 'open' })),
    time('requestsSummary()', 30, () => requestsSummary(core.store)),
    time('countOpen()', 30, () => countOpen(core.store)),
    time('readJournal(120)', 20, () => core.store.readJournal({ limit: 120 })),
    time('roster()', 30, () => core.roster()),
    time('executorStatus()', 20, () => core.executorStatus()),
    time('sidechannelStats()', 30, () => sidechannelStats(core.store)),
    time('poll 指纹(6 stat + readdir)', 50, fingerprintCost),
  ];
  // 一轮 5 个子块的服务端成本（不含 HTTP）
  rows.push(
    time('一轮轮询（board+logs+requests+roster+executor）', 15, () => {
      core.boardSnapshot({ projectId: project });
      core.readJournal({ limit: 120 });
      core.requests({ status: 'open' });
      core.roster();
      core.executorStatus();
    }),
  );
  return {
    bytes: { board: bytes, requests: requestsBytes, journal: journalBytes },
    tasks: Object.values(board.projects).reduce((sum, item) => sum + Object.keys(item.tasks ?? {}).length, 0),
    requestRows: readRequests(core.store).length,
    rows,
  };
}

const before = measure('before');
let archived = null;
let after = null;
if (wantArchive) {
  const out = core.archiveTasks({ olderThanDays: 7 });
  archived = { count: out.count ?? out.archived ?? null, backupFile: out.backupFile ?? null, raw: Object.keys(out) };
  after = measure('after');
}

const report = { root, at: new Date().toISOString(), before, archived, after };
const outFile = path.join(import.meta.dirname, '..', 'reports', 'bench.json');
try {
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, JSON.stringify(report, null, 2), 'utf8');
} catch {
  /* 报告写不出来不影响测量 */
}
process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
