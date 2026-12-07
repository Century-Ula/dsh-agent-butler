#!/usr/bin/env node
/**
 * dsh.plugin-tree/1 架构 spec 生成器 + 漂移检查（零第三方依赖，Node 18+）。
 *
 *   node tools/arch-spec.mjs <插件目录>          打印可粘贴的 spec 骨架
 *   node tools/arch-spec.mjs --check [<插件目录>] 校验当前树：契约、文件、版本
 *   node tools/arch-spec.mjs --json  [<插件目录>] 输出 JSON（生成骨架或检查报告）
 *
 * 契约说明见 docs/TREE_VIEW.md。
 */
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

const SCHEMA = 'dsh.plugin-tree/1';
const TITLE_MAX = 40;

// `node tools/arch-spec.mjs --json | head` 是常规用法，被下游截断时不要抛 EPIPE。
process.stdout.on('error', (cause) => {
  if (cause && cause.code === 'EPIPE') process.exit(0);
});
const USAGE = `用法：
  node tools/arch-spec.mjs [<插件目录>] [--check] [--json]

  <插件目录>   默认当前目录；读 package.json，扫 lib/ server/ docs/ tests/
  --check      校验 lib/architecture.js：normalizeTree + 每个 file 是否存在 + 版本一致
  --json       输出 JSON（生成骨架或检查报告），便于其它工具消费
  --help       显示本帮助

退出码：0 = 无漂移 / 生成成功；1 = 有漂移（--check）；2 = 用法或读取失败`;

function parseArgs(argv) {
  const options = { dir: '.', check: false, json: false, help: false };
  for (const arg of argv) {
    if (arg === '--check') options.check = true;
    else if (arg === '--json') options.json = true;
    else if (arg === '--help' || arg === '-h') options.help = true;
    else if (arg.startsWith('-')) throw new Error(`未知参数：${arg}`);
    else options.dir = arg;
  }
  return options;
}

const toPosix = (value) => String(value).split(path.sep).join('/');
const trimTo = (value, max = TITLE_MAX) => {
  const text = String(value ?? '').trim();
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
};

function readPackage(root) {
  const file = path.join(root, 'package.json');
  if (!fs.existsSync(file)) throw new Error(`找不到 package.json：${file}`);
  const pkg = JSON.parse(fs.readFileSync(file, 'utf8'));
  return {
    name: typeof pkg.name === 'string' && pkg.name ? pkg.name : path.basename(root),
    version: typeof pkg.version === 'string' && pkg.version ? pkg.version : '0.0.0',
    main: typeof pkg.main === 'string' && pkg.main ? pkg.main : 'lib/index.js',
    description: typeof pkg.description === 'string' ? pkg.description : '',
  };
}

function listFiles(root, relDir, accept) {
  const dir = path.join(root, relDir);
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && accept(entry.name))
    .map((entry) => toPosix(path.join(relDir, entry.name)))
    .sort();
}

function pluginId(pkg) {
  const bare = pkg.name.includes('/') ? pkg.name.slice(pkg.name.lastIndexOf('/') + 1) : pkg.name;
  return bare.replace(/[^a-z0-9._-]/gi, '-').toLowerCase() || 'plugin';
}

/**
 * 生成可粘贴的 spec 骨架：lib/ 每个文件一个 module；server/ docs/ tests/
 * 各成一个 module，文件作为 feature 子节点。只做「事实摆放」，不做语义判断。
 */
function buildSkeleton(root, pkg) {
  const node = (fields) => ({ items: [], children: [], deps: [], ...fields });
  const modules = [];

  for (const file of listFiles(root, 'lib', (name) => name.endsWith('.js'))) {
    const base = path.basename(file, '.js');
    modules.push(
      node({
        id: `module:${base}`,
        title: trimTo(base),
        kind: 'module',
        status: 'ok',
        file,
      }),
    );
  }

  const groups = [
    ['server', '服务端', (name) => !name.startsWith('.')],
    ['docs', '文档', (name) => name.endsWith('.md')],
    ['tests', '测试', (name) => name.endsWith('.test.mjs') || name.endsWith('.test.js')],
  ];
  for (const [dirName, title, accept] of groups) {
    const files = listFiles(root, dirName, accept);
    if (!files.length) continue;
    modules.push(
      node({
        id: `module:${dirName}`,
        title,
        kind: 'module',
        status: 'ok',
        file: files[0],
        children: files.map((file) =>
          node({
            id: `feature:${toPosix(path.join(dirName, path.basename(file)))}`,
            title: trimTo(path.basename(file)),
            kind: 'feature',
            status: 'ok',
            file,
          }),
        ),
      }),
    );
  }

  return {
    schema: SCHEMA,
    plugin: {
      id: pluginId(pkg),
      name: pkg.name,
      version: pkg.version,
      summary: trimTo(pkg.description || `插件目录 ${pkg.name}`, 80),
      file: pkg.main,
    },
    root: node({
      id: 'root',
      title: trimTo(pkg.name),
      kind: 'plugin',
      status: 'ok',
      note: '自动生成的 spec 骨架：补齐模块语义与 deps 后再提交',
      file: pkg.main,
      children: modules,
    }),
  };
}

function walkNodes(tree, visit, trail = []) {
  if (!tree || typeof tree !== 'object') return;
  const here = [...trail, String(tree.id ?? '?')];
  visit(tree, here);
  for (const child of Array.isArray(tree.children) ? tree.children : []) walkNodes(child, visit, here);
}

/** 校验：契约规范化 + 每个 file 存在 + plugin.version 与 package.json 一致。 */
async function checkSpec(root, pkg, jsonMode) {
  const problems = [];
  const archFile = path.join(root, 'lib', 'architecture.js');
  if (!fs.existsSync(archFile)) {
    problems.push({ code: 'ARCH_FILE_MISSING', path: toPosix(archFile), message: '缺少 lib/architecture.js' });
    return report(problems, jsonMode);
  }

  let mod;
  try {
    mod = await import(pathToFileURL(archFile).href);
  } catch (cause) {
    problems.push({
      code: 'ARCH_IMPORT_FAILED',
      path: 'lib/architecture.js',
      message: String(cause && cause.message ? cause.message : cause),
    });
    return report(problems, jsonMode);
  }

  const spec = mod.ARCHITECTURE;
  const normalize = mod.normalizeTree;
  if (typeof normalize !== 'function') {
    problems.push({ code: 'NORMALIZER_MISSING', path: 'lib/architecture.js', message: '没有导出 normalizeTree' });
    return report(problems, jsonMode);
  }

  const result = normalize(spec);
  for (const problem of result.problems) {
    problems.push({ code: problem.code, path: problem.path, message: problem.message });
  }

  if (spec && spec.plugin && spec.plugin.version !== pkg.version) {
    problems.push({
      code: 'VERSION_DRIFT',
      path: '$.plugin.version',
      message: `spec 是 ${spec.plugin.version}，package.json 是 ${pkg.version}`,
    });
  }

  const tree = result.tree || (spec && spec.root);
  const seen = new Map();
  walkNodes(tree, (entry, trail) => {
    const at = `$.${trail.join('.children.')}`;
    if (entry && typeof entry.file === 'string' && entry.file.trim()) {
      const rel = toPosix(entry.file);
      if (!seen.has(rel)) seen.set(rel, []);
      seen.get(rel).push(at);
    }
  });

  for (const [rel, at] of seen) {
    const abs = path.join(root, ...rel.split('/'));
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
      problems.push({ code: 'FILE_MISSING', path: at, message: `file 不存在：${rel}` });
    }
  }

  if (spec && spec.plugin && typeof spec.plugin.file === 'string' && spec.plugin.file.trim()) {
    const rel = toPosix(spec.plugin.file);
    if (!fs.existsSync(path.join(root, ...rel.split('/')))) {
      problems.push({ code: 'FILE_MISSING', path: '$.plugin.file', message: `入口不存在：${rel}` });
    }
  }

  return report(problems, jsonMode, seen.size, tree);
}

function report(problems, jsonMode, filesChecked = 0, tree = null) {
  const payload = {
    ok: problems.length === 0,
    schema: SCHEMA,
    checkedFiles: filesChecked,
    problems,
  };
  if (jsonMode) {
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  } else if (payload.ok) {
    process.stdout.write(`✓ 架构契约无漂移（${SCHEMA} · ${filesChecked} 个 file 路径存在）\n`);
  } else {
    process.stdout.write(`✗ 架构契约有 ${problems.length} 条漂移：\n`);
    for (const problem of problems) {
      process.stdout.write(`  - ${problem.code} · ${problem.path} · ${problem.message}\n`);
    }
  }
  return problems.length === 0 ? 0 : 1;
}

function printSkeleton(spec) {
  process.stdout.write('// 把下面的对象贴进 lib/architecture.js 的 ARCHITECTURE（或同构模块）\n');
  process.stdout.write(`${JSON.stringify(spec, null, 2)}\n`);
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (cause) {
    process.stderr.write(`${cause.message}\n\n${USAGE}\n`);
    return 2;
  }
  if (options.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }

  const root = path.resolve(options.dir);
  let pkg;
  try {
    pkg = readPackage(root);
  } catch (cause) {
    process.stderr.write(`${cause.message}\n`);
    return 2;
  }

  if (options.check) return checkSpec(root, pkg, options.json);

  const skeleton = buildSkeleton(root, pkg);
  if (options.json) process.stdout.write(`${JSON.stringify(skeleton, null, 2)}\n`);
  else printSkeleton(skeleton);
  return 0;
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((cause) => {
    process.stderr.write(`arch-spec 失败：${cause && cause.stack ? cause.stack : cause}\n`);
    process.exitCode = 2;
  });
