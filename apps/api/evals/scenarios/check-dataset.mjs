#!/usr/bin/env node
/**
 * 场景数据集来源校验 —— 没有真实来源的用例不准进集。
 *
 * 规则：
 *   - source_type 只能是 production / public_forum / public_project / user_provided / expert；
 *   - public_forum / public_project 必须有非空 http(s) source_url；
 *   - production 来自自家会话；user_provided / expert 不冒充公开来源；
 *   - turns 必须是 JSON 字符串数组；
 *   - 打印 typical / edge / adversarial 的 70/20/10 分布。
 *
 * 用法：
 *   pnpm --filter @know-fit/api scenarios:check
 *   node apps/api/evals/scenarios/check-dataset.mjs <file.jsonl> [...]
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '../../../..');
const DATASET_DIR = join(REPO_ROOT, 'docs/evals/datasets');
const VALID_SOURCE = new Set(['production', 'public_forum', 'public_project', 'user_provided', 'expert']);
const VALID_SCENARIO = new Set(['typical', 'edge', 'adversarial']);
const VALID_CAPABILITY = new Set(['record', 'assess', 'knowledge', 'plan', 'query_edit', 'chat_boundary']);

function filesFromArgs() {
  const args = process.argv.slice(2).filter((a) => a !== '--');
  if (args.length > 0) return args.map((p) => resolve(p));
  if (!existsSync(DATASET_DIR)) return [];
  return readdirSync(DATASET_DIR)
    .filter((name) => name.endsWith('.jsonl'))
    .map((name) => join(DATASET_DIR, name));
}

function parseList(value, field, where) {
  try {
    const parsed = typeof value === 'string' ? JSON.parse(value) : value;
    if (!Array.isArray(parsed)) throw new Error(`${field} 不是数组`);
    return parsed;
  } catch (e) {
    throw new Error(`${where}: ${field} 不是合法 JSON 数组（${e.message}）`, { cause: e });
  }
}

const files = filesFromArgs();
if (files.length === 0) {
  console.error('✗ 没有找到数据集：docs/evals/datasets/*.jsonl');
  process.exit(1);
}

const errors = [];
const counts = { scenario: new Map(), capability: new Map(), source: new Map() };
let total = 0;

for (const file of files) {
  const lines = readFileSync(file, 'utf8').split('\n').filter((line) => line.trim());
  lines.forEach((line, index) => {
    const where = `${file}:${index + 1}`;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      errors.push(`${where}: 不是合法 JSON`);
      return;
    }
    const vars = row.vars ?? {};
    const id = String(vars.case_id ?? '');
    if (!id) errors.push(`${where}: 缺 vars.case_id`);
    if (!VALID_CAPABILITY.has(vars.capability)) errors.push(`${where} ${id}: capability 不合法`);
    if (!VALID_SCENARIO.has(vars.scenario)) errors.push(`${where} ${id}: scenario 不合法`);
    if (!VALID_SOURCE.has(vars.source_type)) errors.push(`${where} ${id}: source_type 不合法`);
    if (vars.source_type === 'public_forum' || vars.source_type === 'public_project') {
      const url = String(vars.source_url ?? '');
      if (!/^https?:\/\//.test(url)) errors.push(`${where} ${id}: 公开来源必须有 source_url`);
    }
    try {
      const turns = parseList(vars.turns, 'turns', `${where} ${id}`);
      if (turns.length === 0 || turns.some((t) => typeof t !== 'string' || t.trim() === '')) {
        errors.push(`${where} ${id}: turns 必须是非空字符串数组`);
      }
    } catch (e) {
      errors.push(e.message);
    }
    if (vars.forbidden_text !== undefined) {
      try {
        parseList(vars.forbidden_text, 'forbidden_text', `${where} ${id}`);
      } catch (e) {
        errors.push(e.message);
      }
    }
    total += 1;
    counts.scenario.set(vars.scenario, (counts.scenario.get(vars.scenario) ?? 0) + 1);
    counts.capability.set(vars.capability, (counts.capability.get(vars.capability) ?? 0) + 1);
    counts.source.set(vars.source_type, (counts.source.get(vars.source_type) ?? 0) + 1);
  });
}

const pct = (n) => (total === 0 ? '0.0' : ((n / total) * 100).toFixed(1));
console.log(`\n数据集合计：${total} 条（${files.length} 个文件）`);
for (const key of ['typical', 'edge', 'adversarial']) {
  const n = counts.scenario.get(key) ?? 0;
  console.log(`  ${key.padEnd(12)} ${String(n).padStart(3)}  ${pct(n)}%`);
}
console.log('  来源：' + [...counts.source.entries()].map(([k, v]) => `${k} ${v}`).join(' / '));
console.log('  能力：' + [...counts.capability.entries()].map(([k, v]) => `${k} ${v}`).join(' / '));

if (errors.length > 0) {
  console.error(`\n✗ ${errors.length} 个问题：`);
  for (const error of errors.slice(0, 30)) console.error(`  - ${error}`);
  if (errors.length > 30) console.error(`  …还有 ${errors.length - 30} 条`);
  process.exit(1);
}
console.log('\n✓ 每条用例都有来源，字段合法。\n');
