import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { parseAcceptance, evaluateRules, formatGateReport } from '../lib/gates.js';
import { tmpDir } from './_tmp.mjs';

function tmpRoot() {
  return tmpDir('ab-gate-');
}

test('硬闸门：解析 DSL 规则与不参与机判的提示行', () => {
  const { rules, notes } = parseAcceptance([
    '# 这是一条注释，忽略',
    'require: useState',
    'contains: useEffect',
    'forbid: TODO',
    'regex: /export default/',
    'json: {"required":["name","age"]}',
    'min_bytes: 200',
    'max_bytes: 4096',
    'file: public/index.html',
    '整体风格要克制，不要动效', // 无前缀 → 提示
    '',
  ].join('\n'));

  assert.equal(rules.length, 8);
  assert.equal(rules[0].kind, 'require');
  assert.equal(rules[1].kind, 'require', 'contains 是 require 的别名');
  assert.deepEqual(rules.map((rule) => rule.kind), [
    'require', 'require', 'forbid', 'regex', 'json', 'min_bytes', 'max_bytes', 'file',
  ]);
  assert.deepEqual(notes, ['整体风格要克制，不要动效']);
  assert.equal(rules[0].value, 'useState');
});

test('硬闸门：空标准不产生规则', () => {
  for (const input of ['', null, undefined, '   \n  ']) {
    const parsed = parseAcceptance(input);
    assert.equal(parsed.rules.length, 0);
    assert.equal(parsed.notes.length, 0);
  }
});

test('硬闸门：require / forbid / regex 命中与未命中', () => {
  const root = tmpRoot();
  const rules = parseAcceptance([
    'require: 暗黑模式',
    'require: useState',
    'forbid: TODO',
    'regex: /function\\s+App/',
  ].join('\n')).rules;

  const passCtx = { text: 'function App() { const [x, setX] = useState(1); return "暗黑模式"; }', root };
  const pass = evaluateRules(rules, passCtx);
  assert.equal(pass.evaluated, 4);
  assert.equal(pass.passed, true);
  assert.ok(pass.results.every((result) => result.ok && result.detail));

  const fail = evaluateRules(rules, { text: '// TODO 补暗黑模式', root });
  assert.equal(fail.passed, false);
  const failedKinds = fail.results.filter((result) => !result.ok).map((result) => result.kind);
  // forbid 命中（出现 TODO）、useState 缺失、regex 未匹配；"暗黑模式" 已出现所以那条 require 通过
  assert.deepEqual(failedKinds.sort(), ['forbid', 'regex', 'require']);
});

test('硬闸门：json 规则校验必需键', () => {
  const root = tmpRoot();
  const rules = parseAcceptance('json: {"required":["name","age"]}').rules;

  assert.equal(evaluateRules(rules, { text: '{"name":"张三","age":18}', root }).passed, true);

  const missing = evaluateRules(rules, { text: '{"name":"张三"}', root });
  assert.equal(missing.passed, false);
  assert.match(missing.results[0].detail, /age/);

  const notJson = evaluateRules(rules, { text: '不是 JSON', root });
  assert.equal(notJson.passed, false);
  assert.match(notJson.results[0].detail, /不是合法 JSON/);

  const badRule = evaluateRules(parseAcceptance('json: {oops}').rules, { text: '{}', root });
  assert.equal(badRule.passed, false);
  assert.match(badRule.results[0].detail, /规则自身不是合法 JSON/);
});

test('硬闸门：min_bytes / max_bytes 按 UTF-8 字节', () => {
  const root = tmpRoot();
  const rules = parseAcceptance('min_bytes: 10\nmax_bytes: 20').rules;
  const text = '中文中文'; // 4 个汉字 = 12 字节
  const report = evaluateRules(rules, { text, root });
  assert.equal(report.passed, true);
  assert.match(report.results[0].detail, /12 字节/);

  assert.equal(evaluateRules(rules, { text: '短', root }).passed, false);
  assert.equal(evaluateRules(rules, { text: 'x'.repeat(21), root }).passed, false);
});

test('硬闸门：file 规则相对工作区根解析', () => {
  const root = tmpRoot();
  fs.mkdirSync(path.join(root, 'public'), { recursive: true });
  fs.writeFileSync(path.join(root, 'public', 'index.html'), '<html></html>');
  const rules = parseAcceptance('file: public/index.html').rules;
  assert.equal(evaluateRules(rules, { text: 'x', root }).passed, true);

  const missing = evaluateRules(parseAcceptance('file: public/app.js').rules, { text: 'x', root });
  assert.equal(missing.passed, false);
  assert.match(missing.results[0].detail, /缺少文件/);

  const absolute = evaluateRules(parseAcceptance(`file: ${path.join(root, 'public', 'index.html')}`).rules, { text: 'x', root });
  assert.equal(absolute.passed, true);
});

test('硬闸门：正则既是定界写法也接受裸写法，非法正则降级为失败', () => {
  const root = tmpRoot();
  assert.equal(evaluateRules(parseAcceptance('regex: /^abc$/i').rules, { text: 'ABC', root }).passed, true);
  assert.equal(evaluateRules(parseAcceptance('regex: abc').rules, { text: 'xxabcxx', root }).passed, true);
  const broken = evaluateRules(parseAcceptance('regex: /([/').rules, { text: 'abc', root });
  assert.equal(broken.passed, false);
  assert.match(broken.results[0].detail, /规则执行异常/);
});

test('硬闸门：零规则时判定为通过但提示需人工语义审查', () => {
  const root = tmpRoot();
  const report = evaluateRules([], { text: '任意产出', root });
  assert.equal(report.evaluated, 0);
  assert.equal(report.passed, true);

  const rendered = formatGateReport(report);
  assert.match(rendered, /没有机器可判定的规则，需人工语义审查/);
});

test('硬闸门：formatGateReport 通过 / 未通过 / 空报告', () => {
  const root = tmpRoot();
  const pass = evaluateRules(parseAcceptance('require: a').rules, { text: 'a', root });
  assert.equal(formatGateReport(pass), '硬闸门通过 1/1');

  const fail = evaluateRules(parseAcceptance('require: a\nrequire: b').rules, { text: 'a', root });
  const rendered = formatGateReport(fail);
  assert.match(rendered, /硬闸门未通过 1\/2/);
  assert.match(rendered, /- \[require\]/);

  assert.equal(formatGateReport(null), '（无闸门报告）');
});
