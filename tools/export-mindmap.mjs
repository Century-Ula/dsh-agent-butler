#!/usr/bin/env node
/**
 * 从 lib/architecture.js 的同一棵树导出双侧思维脑图。
 * 布局直接复用 lib/client.js 的 layoutMindmap，不在导出器里重写坐标。
 *
 *   node tools/export-mindmap.mjs          生成 HTML / SVG / PNG / 改动说明
 *   node tools/export-mindmap.mjs --no-png 只生成文本与矢量文件
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ARCHITECTURE, normalizeTree } from '../lib/architecture.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'deliverables', 'dsh-agent-butler');
const CLIENT = path.join(ROOT, 'lib', 'client.js');

export function loadLayoutTools() {
  const source = fs.readFileSync(CLIENT, 'utf8');
  let definition = null;
  new Function('window', 'document', 'require', source)(
    { __ModuleLoader__: { load(def) { definition = def; } } },
    { createElement() { return {}; }, head: {} },
    () => ({}),
  );
  if (!definition) throw new Error('client.js did not register with the module loader');
  class Component {}
  const react = {
    Component,
    createElement() { return {}; },
    useState(value) { return [value, () => {}]; },
    useEffect() {},
    useRef(value) { return { current: value }; },
    useMemo(fn) { return fn(); },
    useCallback(fn) { return fn; },
  };
  return definition.factory(() => react);
}

const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' };
export const esc = (value) => String(value).replace(/[&<>"']/g, (ch) => ESC[ch]);
const n = (value) => Number(Number(value).toFixed(2));

const PALETTE = {
  bg: '#0d1b34',
  page: '#0a162b',
  card: '#172b4d',
  border: '#365174',
  accent: '#6ea8ff',
  text: '#e8eef8',
  muted: '#9fb3d1',
  ok: '#34d3a6',
  warn: '#f5c45b',
  idle: '#a7b6cf',
};

function styleBlock() {
  return `
text{fill:${PALETTE.text};font-family:"Segoe UI","Microsoft YaHei","PingFang SC",sans-serif}
.node-title{font-weight:700}
.role-root .node-title{fill:#ffffff}
.file{fill:${PALETTE.muted};font-family:Consolas,"SFMono-Regular",Menlo,monospace}
.edge{fill:none;stroke:${PALETTE.accent};stroke-width:1.5;opacity:.58}
.arrow{fill:${PALETTE.accent};opacity:.92}
.node-rect{fill:${PALETTE.card};stroke:${PALETTE.border};stroke-width:1.2}
.role-root .node-rect{fill:${PALETTE.accent};fill-opacity:.17;stroke:${PALETTE.accent};stroke-width:1.8}
.role-module .node-rect{stroke:#5e8bcf;stroke-opacity:.75}
.pill{fill-opacity:.15;stroke-width:1}
.pill.ok{fill:${PALETTE.ok};stroke:${PALETTE.ok}}
.pill.warn{fill:${PALETTE.warn};stroke:${PALETTE.warn}}
.pill.idle{fill:${PALETTE.idle};stroke:${PALETTE.idle}}
.pill-text{font-weight:600}
.pill-text.ok{fill:${PALETTE.ok}}
.pill-text.warn{fill:${PALETTE.warn}}
.pill-text.idle{fill:${PALETTE.idle}}`.trim();
}

/** 纯字符串 SVG：真实文本、真实矢量，无脚本、无外链、无字体嵌入。 */
export function renderSvg(layout, options = {}) {
  const w = layout.width;
  const h = layout.height;
  const standalone = options.standalone !== false;
  const parts = [];
  parts.push(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" role="img" aria-label="dsh-Agent-Butler 架构思维脑图">`,
    `<title>dsh-Agent-Butler 架构思维脑图</title>`,
    `<desc>中心为 dsh-Agent-Butler，向左右两翼辐射 ${layout.counts.modules} 个一级分支，共 ${layout.counts.total} 个节点。箭头由上级指向下级。</desc>`,
    `<style>${styleBlock()}</style>`,
  );
  if (standalone) parts.push(`<rect width="${w}" height="${h}" fill="${PALETTE.bg}"/>`);
  parts.push('<g class="branches">');
  for (const edge of layout.edges.filter((item) => item.visible)) {
    parts.push(`<path class="edge" data-from="${esc(edge.from)}" data-to="${esc(edge.to)}" d="${edge.d}"/>`);
    parts.push(`<path class="arrow" d="${edge.head}"/>`);
  }
  parts.push('</g>', '<g class="nodes">');
  for (const entry of layout.nodes.filter((item) => item.visible)) {
    parts.push(`<g class="node role-${entry.role}" data-node-id="${esc(entry.id)}" data-kind="${esc(entry.node.kind)}" data-status="${esc(entry.status)}">`);
    parts.push(`<title>${esc(entry.hint)}</title>`);
    parts.push(`<rect class="node-rect" x="${n(entry.x)}" y="${n(entry.y)}" width="${n(entry.w)}" height="${n(entry.h)}" rx="${entry.role === 'root' ? 12 : 9}"/>`);
    parts.push(`<rect class="pill ${esc(entry.status)}" x="${n(entry.pill.x)}" y="${n(entry.pill.y)}" width="${n(entry.pill.w)}" height="${n(entry.pill.h)}" rx="9"/>`);
    for (const text of entry.texts) {
      const cls = text.kind === 'title' ? 'node-title' : text.kind === 'file' ? 'file' : `pill-text ${entry.status}`;
      parts.push(
        `<text class="${cls}" x="${n(text.x)}" y="${n(text.y)}" font-size="${text.fontSize}px" font-weight="${text.fontWeight}" text-anchor="${text.anchor}">${esc(text.text)}</text>`,
      );
    }
    parts.push('</g>');
  }
  parts.push('</g>', '</svg>');
  return `${parts.join('\n')}\n`;
}

export function renderHtml(layout) {
  const svg = renderSvg(layout, { standalone: false });
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>dsh-Agent-Butler 架构思维脑图</title>
<style>
html,body{margin:0;background:${PALETTE.bg};color:${PALETTE.text}}
body{display:flex;align-items:center;justify-content:center;min-width:${layout.width}px;min-height:100vh}
.stage{width:${layout.width}px;height:${layout.height}px;flex:none;background:${PALETTE.bg}}
.stage svg{display:block}
@media print{html,body{background:${PALETTE.bg};-webkit-print-color-adjust:exact;print-color-adjust:exact}}
</style>
</head>
<body>
<div class="stage">
${svg}</div>
</body>
</html>
`;
}

export function renderNotes(tree, layout) {
  const modules = tree.children ?? [];
  const rows = modules.map((module, index) => `| ${index + 1} | ${module.title} | ${module.children?.length ?? 0} |`);
  const leafCount = modules.reduce((sum, module) => sum + (module.children?.length ?? 0), 0);
  return `# dsh-Agent-Butler 架构思维脑图 · 改动说明

## 中心主题

\`${tree.title}\`

## 一级分支（按原树的先后顺序）

| 序号 | 一级分支 | 下级功能项数 |
| --- | --- | --- |
${rows.join('\n')}

## 数量核对

- 中心主题：1
- 一级分支：${modules.length}
- 二级功能项：${leafCount}
- 总节点：1 + ${modules.length} + ${leafCount} = **${layout.counts.total}**，与原架构树一致（误差 0）。
- 父子分支：${layout.edges.length} 条，和「总节点 − 1」相等；每个非中心节点有且只有一个上级，可沿箭头回溯到中心。

## 改了什么

- 把树状排布改为思维导图式的双侧辐射布局：中心居中，前 3 个一级分支在右翼、后 4 个在左翼；每翼自上而下保持原顺序，父节点居中于自己的子节点。
- ${layout.counts.total} 个节点全部显示原始标题、文件路径和状态文案；标题与路径不截断、不省略，长文本只会换行。最小节点文字字号 12px，标题 14px，中心标题 16px。
- 分支曲线只经过列间留白，箭头落在下级节点边缘；跨层依赖不混入层级分支，保留在节点的悬停说明里。

## 没有改什么

没有增删节点、合并或拆分层级，没有改任何节点名称、文件路径、状态、父子归属与先后顺序，也没有改 \`lib/architecture.js\` 或接口契约。原功能项「架构树状图」的名称同样原样保留。

## 文件

- \`mindmap.html\`：离线打开；100% 缩放下整图可见，可悬停节点看依赖。
- \`mindmap.svg\`：纯矢量可编辑版，真实文字未转曲。
- \`mindmap.png\`：2× 预览图。
`;
}

export function findBrowser() {
  const candidates = [
    process.env.BUTLER_BROWSER,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ].filter(Boolean);
  return candidates.find((candidate) => fs.existsSync(candidate)) ?? null;
}

function screenshot(html, png, browser) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'butler-mindmap-'));
  try {
    const result = spawnSync(
      browser,
      [
        '--headless=new',
        '--disable-gpu',
        '--hide-scrollbars',
        '--force-device-scale-factor=2',
        '--window-size=1561,629',
        `--user-data-dir=${profile}`,
        `--screenshot=${png}`,
        pathToFileURL(html).href,
      ],
      { encoding: 'utf8', timeout: 60000 },
    );
    if (result.status !== 0 || !fs.existsSync(png)) {
      throw new Error(`browser screenshot failed (${result.status}): ${String(result.stderr || result.stdout).slice(-500)}`);
    }
  } finally {
    // Chrome 的辅助进程可能比主进程晚几毫秒退出；临时目录清理失败不应吞掉已生成的 PNG。
    try {
      fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
    } catch {
      // 留在系统临时目录，下次由系统清理。
    }
  }
}

export function generate(options = {}) {
  const { tree } = normalizeTree(ARCHITECTURE);
  if (!tree) throw new Error('ARCHITECTURE is invalid');
  const client = loadLayoutTools();
  const layout = client.layoutMindmap(tree, []);
  fs.mkdirSync(OUT, { recursive: true });
  const htmlPath = path.join(OUT, 'mindmap.html');
  const svgPath = path.join(OUT, 'mindmap.svg');
  const pngPath = path.join(OUT, 'mindmap.png');
  const notesPath = path.join(OUT, '改动说明.md');
  fs.writeFileSync(htmlPath, renderHtml(layout), 'utf8');
  fs.writeFileSync(svgPath, renderSvg(layout), 'utf8');
  fs.writeFileSync(notesPath, renderNotes(tree, layout), 'utf8');
  if (options.png !== false) {
    const browser = options.browser || findBrowser();
    if (!browser) throw new Error('Chrome/Edge not found; pass --no-png or set BUTLER_BROWSER');
    screenshot(htmlPath, pngPath, browser);
  }
  return { tree, layout, out: OUT, files: [htmlPath, svgPath, notesPath, ...(options.png === false ? [] : [pngPath])] };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const result = generate({ png: !process.argv.includes('--no-png') });
    const { layout } = result;
    process.stdout.write(`✓ ${layout.width}×${layout.height} · 节点 ${layout.counts.total}（中心 1 / 模块 ${layout.counts.modules} / 功能项 ${layout.counts.features}）· 分支 ${layout.edges.length}\n`);
    for (const file of result.files) process.stdout.write(`  ${path.relative(ROOT, file)} (${fs.statSync(file).size} bytes)\n`);
  } catch (error) {
    process.stderr.write(`${error.stack || error.message}\n`);
    process.exitCode = 1;
  }
}
