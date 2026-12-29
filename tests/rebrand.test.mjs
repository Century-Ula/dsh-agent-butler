import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { ROUTER_PROMPT } from '../lib/config.js';
import { LEGACY_SELF_NOTICE_PREFIX, SELF_NOTICE_PREFIX, isSelfNotice } from '../lib/ingest.js';

/**
 * 品牌守卫。
 *
 * 更名只发生一次，往后再有人把旧名写回来，这里会直接失败并指出文件与行号。
 * 旧前缀 `【Agent Butler` 是例外：`lib/ingest.js` 需要它去过滤历史会话归档里
 * 已经落盘的通知，否则 `butler_scan_sessions` 会把旧通知重新当成用户需求。
 * 这个例外用 allowlist 精确到「文件 → 允许出现的行数」，不接受模糊豁免。
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const packageRoot = path.resolve(here, '..');

/** 硬禁止：命中任意一个都视为品牌回退。 */
const FORBIDDEN = [
  { reason: '中文旧名', re: /超级智能体管家/g },
  { reason: '英文旧名', re: /Super-agent Butler/g },
  { reason: '旧服务键 agentButler', re: /(?:[^A-Za-z]|^)agentButler/g },
  { reason: '连写 AgentButler', re: /(?:[^A-Za-z]|^)AgentButler/g },
];

/**
 * 旧组合写法 `Agent Butler`。前面的 `(?:[^A-Za-z]|^)` 是必要的：
 * 新服务键 `dshAgentButler` 里也含 `AgentButler` 片段，但前面是字母 `h`，不应命中。
 */
const LEGACY_BRAND = /(?:[^A-Za-z]|^)Agent Butler/g;

/** 文件相对路径（`/` 分隔）→ 允许出现的旧写法行数。改这里必须是有意识的决定。 */
const LEGACY_ALLOWLIST = new Map([
  ['lib/ingest.js', 2], // LEGACY_SELF_NOTICE_PREFIX 常量 + NOTICE_PATTERNS 里的旧正则
  ['CHANGELOG.md', 1], // 兼容说明
  ['docs/README.full.md', 1], // 第 401 行记录 `LEGACY_SELF_NOTICE_PREFIX`（`【Agent Butler`）的历史来由
]);

const SCAN_EXTENSIONS = new Set(['.js', '.mjs', '.md', '.json', '.yml', '.yaml', '.svg', '.html', '.txt']);
const SKIP_DIRS = new Set(['node_modules', '.git', 'lib.bak-1.0.0', 'lib.bak-1.1.0', 'server.bak-1.1.0']);

/** 本文件自身带着正负样本字符串，不参与全仓扫描。 */
const SELF_REL = 'tests/rebrand.test.mjs';

function scanText(text) {
  const body = String(text ?? '');
  const reasons = [];
  for (const { reason, re } of FORBIDDEN) {
    for (let i = 0; i < (body.match(re) ?? []).length; i += 1) reasons.push(reason);
  }
  const legacy = (body.match(LEGACY_BRAND) ?? []).length;
  return { reasons, legacy };
}

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walk(path.join(dir, entry.name), out);
    } else if (entry.isFile() && SCAN_EXTENSIONS.has(path.extname(entry.name))) {
      out.push(path.join(dir, entry.name));
    }
  }
  return out;
}

function relOf(abs) {
  return path.relative(packageRoot, abs).split(path.sep).join('/');
}

function readJson(rel) {
  return JSON.parse(fs.readFileSync(path.join(packageRoot, rel), 'utf8'));
}

test('rebrand：路由提示、通知前缀与展示文案统一为 dsh-Agent-Butler', () => {
  assert.equal(ROUTER_PROMPT.split('\n')[0], '## dsh-Agent-Butler (任务板)');
  assert.equal(SELF_NOTICE_PREFIX, '【dsh-Agent-Butler');
  assert.equal(LEGACY_SELF_NOTICE_PREFIX, '【Agent Butler');

  assert.equal(readJson('locale/zh.json').meta.title, 'dsh-Agent-Butler');
  assert.equal(readJson('locale/en.json').meta.title, 'dsh-Agent-Butler');

  const icon = fs.readFileSync(path.join(packageRoot, 'icon.svg'), 'utf8');
  assert.match(icon, /aria-label="dsh-Agent-Butler"/);

  const client = fs.readFileSync(path.join(packageRoot, 'lib/client.js'), 'utf8');
  const labels = client.match(/label: 'dsh-Agent-Butler'/g) ?? [];
  assert.equal(labels.length, 2, '侧边栏与主座位两个 slot label 都应为新品牌名');
});

test('rebrand：跨边界技术契约不随品牌更名', () => {
  const pkg = readJson('package.json');
  assert.equal(pkg.name, '@local/dsh-agent-butler', 'npm 包名不允许大写，且 profile 以 link 依赖它');
  assert.match(pkg.description, /^dsh-Agent-Butler/);

  const patch = fs.readFileSync(path.join(packageRoot, 'cordis.patch.yml'), 'utf8');
  assert.match(patch, /id: dsh-agent-butler/);

  const client = fs.readFileSync(path.join(packageRoot, 'lib/client.js'), 'utf8');
  assert.match(client, /SLOT_ID\s*=\s*'dsh-agent-butler'/);
  assert.match(client, /NS\s*=\s*'dsh-agent-butler'/);
});

test('rebrand：新旧自噬前缀都能被 isSelfNotice 识别', () => {
  assert.equal(isSelfNotice(`${SELF_NOTICE_PREFIX} 派活`), true);
  assert.equal(isSelfNotice(`${LEGACY_SELF_NOTICE_PREFIX} 打回通知`), true);
  assert.equal(isSelfNotice('dsh-Agent-Butler 的看板打不开'), false);
  assert.equal(isSelfNotice('直接把收件箱里的需求拆成卡片'), false);
});

test('rebrand：扫描器正负样本自检（守卫本身不能失效）', () => {
  const mustHit = [
    '超级智能体管家 Agent Butler',
    "ctx.set('agentButler', core)",
    'an AgentButler board',
  ];
  for (const sample of mustHit) {
    assert.ok(scanText(sample).reasons.length > 0, `应命中旧写法：${sample}`);
  }
  assert.equal(scanText('超级智能体管家 Agent Butler').legacy, 1);

  const mustMiss = [
    '## dsh-Agent-Butler (任务板)',
    "ctx.set('dshAgentButler', core)",
    'label: dsh-Agent-Butler',
    'dsh-Agent-Butler 的看板打不开',
  ];
  for (const sample of mustMiss) {
    const { reasons, legacy } = scanText(sample);
    assert.deepEqual(reasons, [], `不应命中：${sample}`);
    assert.equal(legacy, 0, `不应命中：${sample}`);
  }

  const legacyOnly = scanText('【Agent Butler 派活】');
  assert.deepEqual(legacyOnly.reasons, []);
  assert.equal(legacyOnly.legacy, 1);
});

test('rebrand：仓库内没有 allowlist 之外的旧品牌残留', () => {
  const violations = [];
  for (const abs of walk(packageRoot)) {
    const rel = relOf(abs);
    if (rel === SELF_REL) continue;

    const allowed = LEGACY_ALLOWLIST.get(rel) ?? 0;
    const lines = fs.readFileSync(abs, 'utf8').split(/\r?\n/);
    let legacyHits = 0;

    lines.forEach((line, index) => {
      const at = `${rel}:${index + 1}`;
      const { reasons, legacy } = scanText(line);
      for (const reason of reasons) violations.push(`${at} 命中${reason}：${line.trim()}`);
      if (legacy === 0) return;
      legacyHits += legacy;
      if (allowed === 0) violations.push(`${at} 出现旧写法 Agent Butler（未登记 allowlist）：${line.trim()}`);
    });

    if (allowed > 0 && legacyHits !== allowed) {
      violations.push(`${rel} 的旧写法应为 ${allowed} 行，实际 ${legacyHits} 行；改动请同步 LEGACY_ALLOWLIST`);
    }
  }

  assert.deepEqual(violations, [], `发现旧品牌残留：\n${violations.join('\n')}`);
});
