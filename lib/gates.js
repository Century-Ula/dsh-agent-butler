import fs from 'node:fs';
import path from 'node:path';

/**
 * Hard-gate rule engine.
 *
 * The Router's self-review is supposed to be cheap: string checks, regexes,
 * JSON shape and file existence, never a long semantic read. Acceptance
 * criteria are therefore written in a tiny line DSL:
 *
 *   require: useState            产出必须包含该子串
 *   forbid: TODO                 产出不得包含该子串
 *   regex: /export default/      产出必须匹配该正则
 *   json: {"required":["name"]}  产出按 JSON 解析且包含这些键
 *   min_bytes: 200               产出至少这么多字节
 *   file: public/index.html      该文件必须存在于工作区
 *   # 任意注释                   忽略
 *   其他任何行                    仅作提示，不参与机判
 */

const KNOWN = new Set(['require', 'contains', 'forbid', 'regex', 'json', 'min_bytes', 'max_bytes', 'file']);

const PREFIX = /^\s*([A-Za-z_]+)\s*[:：]\s*(.*)$/;

export function parseAcceptance(criteria) {
  const rules = [];
  const notes = [];
  for (const raw of String(criteria ?? '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const match = PREFIX.exec(line);
    const kind = match ? match[1].toLowerCase() : null;
    if (!match || !KNOWN.has(kind)) {
      notes.push(line);
      continue;
    }
    const value = match[2].trim();
    rules.push({ kind: kind === 'contains' ? 'require' : kind, value, raw: line });
  }
  return { rules, notes };
}

function parseRegex(value) {
  const delimited = /^\/(.*)\/([dgimsuy]*)$/.exec(value);
  if (delimited) return new RegExp(delimited[1], delimited[2]);
  return new RegExp(value);
}

function asArray(value) {
  if (Array.isArray(value)) return value;
  if (value === undefined || value === null) return [];
  return [value];
}

/**
 * @param {Array} rules        from parseAcceptance()
 * @param {object} ctx         { text, size, targetFiles, root }
 * @returns {{passed:boolean, evaluated:number, results:Array, notes:string[]}}
 */
export function evaluateRules(rules, ctx) {
  const results = [];
  const text = typeof ctx.text === 'string' ? ctx.text : '';
  const size = typeof ctx.size === 'number' ? ctx.size : Buffer.byteLength(text, 'utf8');

  for (const rule of rules) {
    const base = { kind: rule.kind, rule: rule.raw };
    try {
      switch (rule.kind) {
        case 'require': {
          const ok = text.includes(rule.value);
          results.push({ ...base, ok, detail: ok ? '命中' : `产出中未找到 "${rule.value}"` });
          break;
        }
        case 'forbid': {
          const ok = !text.includes(rule.value);
          results.push({ ...base, ok, detail: ok ? '未出现' : `产出中出现了禁用内容 "${rule.value}"` });
          break;
        }
        case 'regex': {
          const re = parseRegex(rule.value);
          const ok = re.test(text);
          results.push({ ...base, ok, detail: ok ? '匹配' : `未匹配 ${rule.value}` });
          break;
        }
        case 'json': {
          let spec;
          try {
            spec = JSON.parse(rule.value);
          } catch {
            results.push({ ...base, ok: false, detail: `json 规则自身不是合法 JSON: ${rule.value}` });
            break;
          }
          let parsed;
          try {
            parsed = JSON.parse(text);
          } catch (error) {
            results.push({ ...base, ok: false, detail: `产出不是合法 JSON: ${error.message}` });
            break;
          }
          const required = asArray(spec.required ?? spec.requiredKeys ?? spec.keys);
          const missing = required.filter((key) => !(key in parsed));
          const ok = missing.length === 0;
          results.push({ ...base, ok, detail: ok ? `键齐全 (${required.join(', ')})` : `缺少键: ${missing.join(', ')}` });
          break;
        }
        case 'min_bytes': {
          const min = Number(rule.value);
          const ok = Number.isFinite(min) && size >= min;
          results.push({ ...base, ok, detail: `实际 ${size} 字节，要求 ≥ ${rule.value}` });
          break;
        }
        case 'max_bytes': {
          const max = Number(rule.value);
          const ok = Number.isFinite(max) && size <= max;
          results.push({ ...base, ok, detail: `实际 ${size} 字节，要求 ≤ ${rule.value}` });
          break;
        }
        case 'file': {
          const abs = path.isAbsolute(rule.value) ? rule.value : path.resolve(ctx.root ?? process.cwd(), rule.value);
          const ok = fs.existsSync(abs);
          results.push({ ...base, ok, detail: ok ? `存在 ${rule.value}` : `缺少文件 ${rule.value}` });
          break;
        }
        default:
          results.push({ ...base, ok: false, detail: `未实现的规则类型 ${rule.kind}` });
      }
    } catch (error) {
      results.push({ ...base, ok: false, detail: `规则执行异常: ${error.message}` });
    }
  }

  const passed = results.every((r) => r.ok);
  return {
    passed,
    evaluated: results.length,
    results,
    notes: ctx.notes ?? [],
  };
}

/** Render a gate report as the compact text a Router actually reads. */
export function formatGateReport(report) {
  if (!report) return '（无闸门报告）';
  const head = report.evaluated === 0
    ? '没有机器可判定的规则，需人工语义审查'
    : report.passed
      ? `硬闸门通过 ${report.evaluated}/${report.evaluated}`
      : `硬闸门未通过 ${report.results.filter((r) => !r.ok).length}/${report.evaluated}`;
  const failed = report.results.filter((r) => !r.ok).map((r) => `- [${r.kind}] ${r.detail}`);
  return failed.length ? `${head}\n${failed.join('\n')}` : head;
}
