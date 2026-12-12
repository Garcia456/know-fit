/**
 * 单价表 —— 费用只在这里算，provider 只负责搬 token 数。
 *
 * 🔴 单价是**本地快照**，来源与日期见 `src/llm/prices.ts`；
 *    对不上账单时先改那里，不要改 provider，也不要在 eval 侧另存一份。
 *
 * 单位：元 / 百万 token。元不是美元 —— promptfoo 的表格按 `$` 显示，
 * 这里算出来的数**单位是人民币**，看数的时候别被符号带跑。
 */

export { PRICES, PRICE_VERSION, costOf, costOfEntry, type Price } from '../../src/llm/prices.js';

import { costOf } from '../../src/llm/prices.js';

// ── 下面是 eval 侧用的薄封装：provider 与断言共用同一套口径 ──

export interface StageUsage {
  /** 已知部分的合计（元）；全部缺数时 null */
  cost: number | null;
  /** 有任一条缺 token 数 → 这个费用只是下限，不是全量 */
  incomplete: boolean;
  /** 单价表里认不出的模型 */
  unknown_models: string[];
}

/** 按 stage 汇总费用。entry 的形状与 `src/llm/usage.ts` 的 UsageEntry 一致 */
export function summarizeCost(
  entries: { stage: string; model: string; input_tokens: number | null; output_tokens: number | null }[],
  stage: 'llm' | 'embedding' | 'rerank',
): StageUsage {
  let cost = 0;
  let known = false;
  let incomplete = false;
  const unknown = new Set<string>();
  for (const e of entries) {
    if (e.stage !== stage) continue;
    if (e.input_tokens === null) incomplete = true;
    const c = costOf(e.model, e.input_tokens, e.output_tokens);
    if (c === null) {
      unknown.add(e.model);
      continue;
    }
    cost += c;
    known = true;
  }
  return { cost: known ? cost : null, incomplete, unknown_models: [...unknown] };
}

/** 分阶段总计：llm / embedding / rerank + 总计 */
export function totalCost(entries: Parameters<typeof summarizeCost>[0]): {
  llm: StageUsage;
  embedding: StageUsage;
  rerank: StageUsage;
  total: number | null;
  incomplete: boolean;
} {
  const llm = summarizeCost(entries, 'llm');
  const embedding = summarizeCost(entries, 'embedding');
  const rerank = summarizeCost(entries, 'rerank');
  const parts = [llm.cost, embedding.cost, rerank.cost].filter((c): c is number => c !== null);
  return {
    llm,
    embedding,
    rerank,
    total: parts.length > 0 ? parts.reduce((a, b) => a + b, 0) : null,
    incomplete: llm.incomplete || embedding.incomplete || rerank.incomplete,
  };
}
