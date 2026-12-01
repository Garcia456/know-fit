#!/usr/bin/env node
/**
 * 评测指标与成本汇总 —— 从本地 promptfoo 结果库直接出 Markdown / JSON。
 *
 * 只读 `~/.promptfoo/promptfoo.db`（可用 --db 指定），不跑模型、不花钱。
 * 默认取**每个评测组最近一次**结果；`--all` 看全部，`--eval <id>` 指定某次。
 *
 * 报告默认不含题面与模型原文 —— 可随公开仓发布。
 * 费用单位是人民币元（turn-cost / turn-usage 的 provider 自带单价表）；
 * 其它评测组显示 `—` 表示 provider 没回报费用，不是 0。
 *
 * 用法：
 *   pnpm --filter @know-fit/api eval:report                       # 写入 docs/evals/REPORT.md
 *   pnpm --filter @know-fit/api eval:report -- --stdout           # 只打印，不写文件
 *   pnpm --filter @know-fit/api eval:report -- --group turn-cost
 *   pnpm --filter @know-fit/api eval:report -- --all --json --out report.json
 *   pnpm --filter @know-fit/api eval:report -- --detail
 *
 * `docs/` 只在本机（不进公开仓），所以报告默认落在那里、不随仓库提交。
 */
import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '../../..');
const DEFAULT_OUT = join(REPO_ROOT, 'docs/evals/REPORT.md');

const GROUPS_FALLBACK_METRICS = {
  'claim-type': ['claim_type_structure', 'claim_type_gate'],
  'rag-retrieval': [
    'retrieval_hit_at_5',
    'retrieval_source_diversity',
    'retrieval_source_quota',
    'retrieval_split_specific_hit',
  ],
  'turn-cost': ['intent', 'call_count', 'cost_complete'],
  'turn-usage': ['intent_match', 'call_count', 'cost_complete'],
};

const COST_METRICS = new Set(['cost_llm', 'cost_embedding', 'cost_rerank', 'cost_total']);
const INTENT_LABELS = { record: '录入', assess: '评估', plan: '计划' };

function isCostMetric(name) {
  return COST_METRICS.has(name);
}

function usage() {
  console.log(`评测指标与成本汇总（只读本地 promptfoo 结果库）

用法：node evals/report.mjs [选项]

  --db <path>       promptfoo.sqlite 路径（默认 $PROMPTFOO_CONFIG_DIR 或 ~/.promptfoo/promptfoo.db）
  --eval <id>       指定某次评测，可重复或逗号分隔
  --group <name>    只看某个评测组（claim-type / rag-retrieval / turn-cost / turn-usage）
  --last <n>        最近 n 次评测（默认：每个评测组各取最近一次）
  --all             全部 know-fit 评测
  --detail          附每条用例的结果（题面可能不适合公开）
  --json            输出 JSON
  --out <path>      写入文件（默认 docs/evals/REPORT.md；--json 时默认 stdout）
  --stdout          只打印到 stdout，不写文件
  --help            显示本帮助
`);
}

function parseArgs(argv) {
  const opts = { evals: [], db: null, group: null, last: null, all: false, detail: false, json: false, out: null, stdout: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      const value = argv[++i];
      if (value === undefined) throw new Error(`${arg} 缺参数`);
      return value;
    };
    if (arg === '--help' || arg === '-h') {
      usage();
      process.exit(0);
    } else if (arg === '--') {
      // `pnpm run <script> -- --flag` 会把分隔符原样传进来
      continue;
    } else if (arg === '--db') opts.db = next();
    else if (arg === '--eval') opts.evals.push(...next().split(',').filter(Boolean));
    else if (arg === '--group') opts.group = next();
    else if (arg === '--last') opts.last = Number(next());
    else if (arg === '--all') opts.all = true;
    else if (arg === '--detail') opts.detail = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--out') opts.out = next();
    else if (arg === '--stdout') opts.stdout = true;
    else throw new Error(`不认识的参数：${arg}（--help 看用法）`);
  }
  if (opts.last !== null && (!Number.isInteger(opts.last) || opts.last <= 0)) {
    throw new Error('--last 需要正整数');
  }
  return opts;
}

function parseJson(text) {
  if (typeof text !== 'string' || text.trim() === '') return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function basePathOf(config) {
  return String(config?.basePath ?? '').replace(/\\/g, '/');
}

function groupOf(config) {
  const parts = basePathOf(config).split('/').filter(Boolean);
  return parts[parts.length - 1] || 'unknown';
}

function isKnowFit(config) {
  const base = basePathOf(config).toLowerCase();
  return base.includes('/apps/api/evals') || base.includes('know-fit');
}

function formatPath(path) {
  const home = homedir();
  return path.startsWith(home) ? `~${path.slice(home.length)}` : path;
}

function formatTime(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  const date = new Date(value > 1e12 ? value : value * 1000);
  if (Number.isNaN(date.getTime())) return '—';
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function money(value) {
  return typeof value === 'number' && Number.isFinite(value) ? `¥${value.toFixed(6)}` : '—';
}

function tokens(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value.toLocaleString('en-US') : '—';
}

function pct(passed, total) {
  if (!Number.isFinite(total) || total === 0) return '—';
  return `${((passed / total) * 100).toFixed(2)}%`;
}

function avg(values) {
  return values.length === 0 ? null : values.reduce((a, b) => a + b, 0) / values.length;
}

function percentile(values, p) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function ms(value) {
  return typeof value === 'number' && Number.isFinite(value) ? `${Math.round(value)}ms` : '—';
}

function providerLabel(row) {
  const provider = parseJson(row.provider) ?? {};
  const label = typeof provider.label === 'string' ? provider.label.trim() : '';
  return label || provider.id || 'provider';
}

function fallbackMetric(group, index) {
  return GROUPS_FALLBACK_METRICS[group]?.[index] ?? null;
}

function openDatabase(opts) {
  const configDir = process.env.PROMPTFOO_CONFIG_DIR || join(homedir(), '.promptfoo');
  const path = resolve(opts.db ?? join(configDir, 'promptfoo.db'));
  if (!existsSync(path)) {
    throw new Error(`找不到 promptfoo 结果库：${path}\n先跑一次 npx promptfoo eval，或用 --db 指定。`);
  }
  return { db: new DatabaseSync(path, { readOnly: true }), path };
}

function selectEvals(db, opts) {
  const all = db
    .prepare('select id, created_at, description, config from evals order by created_at desc')
    .all()
    .map((row) => ({ ...row, config: parseJson(row.config) ?? {}, group: groupOf(parseJson(row.config) ?? {}) }));

  if (opts.evals.length > 0) {
    const wanted = new Set(opts.evals);
    const picked = all.filter((row) => wanted.has(row.id));
    const missing = [...wanted].filter((id) => !picked.some((row) => row.id === id));
    if (missing.length > 0) throw new Error(`找不到评测：${missing.join(', ')}`);
    return picked;
  }

  let candidates = all.filter((row) => isKnowFit(row.config));
  if (opts.group) {
    const wanted = opts.group.toLowerCase();
    candidates = candidates.filter((row) => row.group.toLowerCase().includes(wanted));
    if (candidates.length === 0) throw new Error(`没有评测组包含「${opts.group}」`);
  }

  if (opts.all) return candidates;
  if (opts.last !== null) return candidates.slice(0, opts.last);

  const seen = new Set();
  const latestPerGroup = [];
  for (const row of candidates) {
    if (seen.has(row.group)) continue;
    seen.add(row.group);
    latestPerGroup.push(row);
  }
  return latestPerGroup;
}

function loadResults(db, evalId) {
  return db
    .prepare(
      `select test_idx, prompt_idx, test_case, provider, latency_ms, cost, response, error,
              success, score, grading_result, metadata
         from eval_results
        where eval_id = ?
        order by prompt_idx, test_idx`,
    )
    .all(evalId);
}

function emptyMetric(name) {
  return { name, total: 0, passed: 0, scoreSum: 0, scoreCount: 0, kind: 'assertion' };
}

function addMetric(metrics, name, pass, score, kind = 'assertion') {
  let metric = metrics.get(name);
  if (!metric) {
    metric = emptyMetric(name);
    metric.kind = kind;
    metrics.set(name, metric);
  }
  metric.total += 1;
  if (pass) metric.passed += 1;
  if (typeof score === 'number' && Number.isFinite(score)) {
    metric.scoreSum += score;
    metric.scoreCount += 1;
  }
}

function summarizeRows(rows) {
  const tokenInputs = [];
  const tokenOutputs = [];
  const tokenTotals = [];
  const requests = [];
  const costs = [];
  const latencies = [];
  let errors = 0;

  for (const row of rows) {
    const response = parseJson(row.response) ?? {};
    const usage = response.tokenUsage ?? {};
    if (typeof usage.prompt === 'number') tokenInputs.push(usage.prompt);
    if (typeof usage.completion === 'number') tokenOutputs.push(usage.completion);
    if (typeof usage.total === 'number') tokenTotals.push(usage.total);
    if (typeof usage.numRequests === 'number') requests.push(usage.numRequests);
    const cost = typeof row.cost === 'number' ? row.cost : typeof response.cost === 'number' ? response.cost : null;
    if (cost !== null) costs.push(cost);
    const latency = typeof row.latency_ms === 'number' ? row.latency_ms : response.latencyMs;
    if (typeof latency === 'number') latencies.push(latency);
    if (row.error) errors += 1;
  }

  return {
    tests: rows.length,
    passed: rows.filter((row) => row.success).length,
    errors,
    inputTokens: tokenInputs.length ? tokenInputs.reduce((a, b) => a + b, 0) : null,
    outputTokens: tokenOutputs.length ? tokenOutputs.reduce((a, b) => a + b, 0) : null,
    totalTokens: tokenTotals.length ? tokenTotals.reduce((a, b) => a + b, 0) : null,
    requests: requests.length ? requests.reduce((a, b) => a + b, 0) : null,
    cost: costs.length ? costs.reduce((a, b) => a + b, 0) : null,
    latencyAvg: avg(latencies),
    latencyP50: percentile(latencies, 50),
    latencyP95: percentile(latencies, 95),
  };
}

function aggregate(row, resultRows) {
  const byProvider = new Map();
  const byIntent = new Map();
  const byScenario = new Map();
  const byCapability = new Map();
  const metrics = new Map();

  for (const result of resultRows) {
    const label = providerLabel(result);
    if (!byProvider.has(label)) byProvider.set(label, []);
    byProvider.get(label).push(result);

    const metadata = parseJson(result.metadata) ?? {};
    const intent = typeof metadata?.intent === 'string' ? metadata.intent : null;
    if (intent) {
      if (!byIntent.has(intent)) byIntent.set(intent, []);
      byIntent.get(intent).push(result);
    }
    for (const [key, map] of [
      ['scenario', byScenario],
      ['capability', byCapability],
    ]) {
      const value = typeof metadata?.[key] === 'string' ? metadata[key] : null;
      if (value) {
        if (!map.has(value)) map.set(value, []);
        map.get(value).push(result);
      }
    }

    const grading = parseJson(result.grading_result) ?? {};
    const components = Array.isArray(grading.componentResults) ? grading.componentResults : [];
    components.forEach((component, index) => {
      const name =
        (typeof component.assertion?.metric === 'string' && component.assertion.metric) ||
        fallbackMetric(row.group, index) ||
        `assert_${index + 1}`;
      addMetric(metrics, name, component.pass === true, component.score);
    });
  }

  return {
    id: row.id,
    group: row.group,
    description: row.description ?? '',
    created_at: formatTime(row.created_at),
    overall: summarizeRows(resultRows),
    providers: [...byProvider.entries()].map(([label, rows]) => ({ label, ...summarizeRows(rows) })),
    intents: [...byIntent.entries()].map(([intent, rows]) => ({ intent, ...summarizeRows(rows) })),
    scenarios: [...byScenario.entries()].map(([scenario, rows]) => ({ scenario, ...summarizeRows(rows) })),
    capabilities: [...byCapability.entries()].map(([capability, rows]) => ({ capability, ...summarizeRows(rows) })),
    metrics: [...metrics.values()].sort((a, b) => a.name.localeCompare(b.name)),
    detail: resultRows.map((result) => {
      const testCase = parseJson(result.test_case) ?? {};
      const grading = parseJson(result.grading_result) ?? {};
      const failures = (grading.componentResults ?? []).filter((c) => c.pass !== true);
      return {
        description: testCase.description ?? '',
        provider: providerLabel(result),
        pass: result.success === 1 || result.success === true,
        error: result.error ?? null,
        reason: failures.map((c) => c.reason).filter(Boolean).join('；') || null,
        inputTokens: parseJson(result.response)?.tokenUsage?.prompt ?? null,
        outputTokens: parseJson(result.response)?.tokenUsage?.completion ?? null,
        cost: typeof result.cost === 'number' ? result.cost : null,
        latency: typeof result.latency_ms === 'number' ? result.latency_ms : null,
      };
    }),
  };
}

function renderMarkdown(report, opts) {
  const lines = [];
  lines.push('# 评测指标与成本快照', '');
  lines.push(`> 数据源：\`${report.source}\``);
  lines.push(`> 生成时间：${report.generated_at}`);
  lines.push('> 费用单位：人民币元（turn-cost / turn-usage 的单价表）；`—` = provider 未回报，不是 0。');
  lines.push('> 默认不含题面与模型原文。', '');

  lines.push('## 概览', '');
  lines.push('| 评测组 | 最近一次 | 用例×provider | 通过率 | 输入 token | 输出 token | 总费用（元） | 平均时延 |');
  lines.push('|---|---|---:|---:|---:|---:|---:|---:|');
  for (const item of report.evals) {
    const o = item.overall;
    lines.push(
      `| ${item.group} | ${item.created_at} | ${o.tests} | ${pct(o.passed, o.tests)} | ${tokens(o.inputTokens)} | ${tokens(o.outputTokens)} | ${money(o.cost)} | ${ms(o.latencyAvg)} |`,
    );
  }
  lines.push('');

  for (const item of report.evals) {
    lines.push(`## ${item.group} · ${item.created_at}`, '');
    if (item.description) lines.push(`评测说明：${item.description}`, '');
    lines.push(`结果 ID：\`${item.id}\``, '');

    lines.push('| provider | 用例 | 通过 | 通过率 | 请求 | 输入 token | 输出 token | 总费用（元） | 平均费用 | 时延 avg / p50 / p95 |');
    lines.push('|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|');
    for (const p of item.providers) {
      const perTest = p.cost === null || p.tests === 0 ? null : p.cost / p.tests;
      lines.push(
        `| ${p.label} | ${p.tests} | ${p.passed} | ${pct(p.passed, p.tests)} | ${tokens(p.requests)} | ${tokens(p.inputTokens)} | ${tokens(p.outputTokens)} | ${money(p.cost)} | ${money(perTest)} | ${ms(p.latencyAvg)} / ${ms(p.latencyP50)} / ${ms(p.latencyP95)} |`,
      );
    }
    lines.push('');

    if (item.intents.length > 0) {
      lines.push('**按链路**', '');
      lines.push('| 链路 | 用例 | 通过 | 通过率 | 请求 | 输入 token | 输出 token | 总费用（元） | 平均费用 | 时延 avg |');
      lines.push('|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|');
      for (const it of item.intents) {
        const perTest = it.cost === null || it.tests === 0 ? null : it.cost / it.tests;
        lines.push(
          `| ${INTENT_LABELS[it.intent] ?? it.intent} | ${it.tests} | ${it.passed} | ${pct(it.passed, it.tests)} | ${tokens(it.requests)} | ${tokens(it.inputTokens)} | ${tokens(it.outputTokens)} | ${money(it.cost)} | ${money(perTest)} | ${ms(it.latencyAvg)} |`,
        );
      }
      lines.push('');
    }

    if (item.scenarios.length > 0) {
      lines.push('**按场景**', '');
      lines.push('| 场景 | 用例 | 通过 | 通过率 | 请求 | 输入 token | 输出 token | 总费用（元） | 平均费用 | 时延 avg |');
      lines.push('|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|');
      for (const group of item.scenarios) {
        const perTest = group.cost === null || group.tests === 0 ? null : group.cost / group.tests;
        lines.push(
          `| ${group.scenario} | ${group.tests} | ${group.passed} | ${pct(group.passed, group.tests)} | ${tokens(group.requests)} | ${tokens(group.inputTokens)} | ${tokens(group.outputTokens)} | ${money(group.cost)} | ${money(perTest)} | ${ms(group.latencyAvg)} |`,
        );
      }
      lines.push('');
    }

    if (item.capabilities.length > 0) {
      lines.push('**按能力**', '');
      lines.push('| 能力 | 用例 | 通过 | 通过率 | 请求 | 输入 token | 输出 token | 总费用（元） | 平均费用 | 时延 avg |');
      lines.push('|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|');
      for (const group of item.capabilities) {
        const perTest = group.cost === null || group.tests === 0 ? null : group.cost / group.tests;
        lines.push(
          `| ${group.capability} | ${group.tests} | ${group.passed} | ${pct(group.passed, group.tests)} | ${tokens(group.requests)} | ${tokens(group.inputTokens)} | ${tokens(group.outputTokens)} | ${money(group.cost)} | ${money(perTest)} | ${ms(group.latencyAvg)} |`,
        );
      }
      lines.push('');
    }

    if (item.metrics.length > 0) {
      lines.push('**指标**', '');
      lines.push('| 指标 | 通过 / 总数 | 通过率 | 合计 | 均值 |');
      lines.push('|---|---:|---:|---:|---:|');
      for (const metric of item.metrics) {
        const mean = metric.scoreCount === 0 ? null : metric.scoreSum / metric.scoreCount;
        const isCost = isCostMetric(metric.name);
        lines.push(
          `| ${metric.name} | ${metric.passed} / ${metric.total} | ${pct(metric.passed, metric.total)} | ${isCost ? money(metric.scoreSum) : metric.scoreSum.toFixed(2)} | ${isCost ? money(mean) : mean === null ? '—' : mean.toFixed(2)} |`,
        );
      }
      lines.push('');
    }

    if (opts.detail && item.detail.length > 0) {
      lines.push('**逐条**', '');
      lines.push('| provider | 用例 | 结果 | 输入 token | 输出 token | 费用（元） | 时延 | 失败原因 |');
      lines.push('|---|---|---|---:|---:|---:|---:|---|');
      for (const d of item.detail) {
        lines.push(
          `| ${d.provider} | ${d.description || '—'} | ${d.pass ? 'PASS' : 'FAIL'} | ${tokens(d.inputTokens)} | ${tokens(d.outputTokens)} | ${money(d.cost)} | ${ms(d.latency)} | ${d.error || d.reason || '—'} |`,
        );
      }
      lines.push('');
    }
  }

  lines.push('## 口径', '');
  lines.push('- **通过率**：该 provider 下所有断言全过的用例占比；断言失败与 provider 报错都算未通过。');
  lines.push('- **token**：provider 回报的输入 / 输出 token 合计；`—` 表示该评测的 provider 没回报。');
  lines.push('- **费用**：只对带单价表的评测（turn-cost / turn-usage）有数；其它评测不猜价。');
  lines.push('- **时延**：端到端单条耗时，p95 取最近秩。');
  lines.push('- **适用范围**：条件断言在不适用的用例上会以 pass 占位（如非推日的专属命中），也计入该 metric 的通过率。');
  lines.push('');
  return lines.join('\n');
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const { db, path } = openDatabase(opts);
  let evals;
  try {
    evals = selectEvals(db, opts);
    if (evals.length === 0) throw new Error('没有匹配的评测结果');
    const report = {
      generated_at: formatTime(Date.now()),
      source: formatPath(path),
      evals: evals.map((row) => aggregate(row, loadResults(db, row.id))),
    };

    let output;
    if (opts.json) {
      output = `${JSON.stringify(report, null, 2)}\n`;
    } else {
      output = renderMarkdown(report, opts);
    }

    const explicitOut = opts.out ? resolve(opts.out) : null;
    const outPath = opts.stdout ? null : (explicitOut ?? (opts.json ? null : DEFAULT_OUT));

    if (outPath) {
      mkdirSync(dirname(outPath), { recursive: true });
      writeFileSync(outPath, output);
      const shown = outPath.startsWith(REPO_ROOT)
        ? outPath.slice(REPO_ROOT.length + 1).replace(/\\/g, '/')
        : outPath;
      console.log(`✓ 已写入 ${shown}`);
    }
    if (opts.stdout || outPath === null) process.stdout.write(output);
  } finally {
    db.close();
  }
}

try {
  main();
} catch (e) {
  console.error(`✗ ${e.message}`);
  process.exitCode = 1;
}
