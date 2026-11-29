/**
 * 评测侧的用量汇总 —— 把 `src/llm/usage.ts` 的记录 + 本地单价表拼成同一份形状。
 *
 * 🔴 费用单位是**元**（人民币），不是美元。promptfoo 的表格按 `$` 显示，
 *    这里算出来的数别拿去和美元账单对账。单价表见 `evals/turn-cost/prices.ts`。
 *
 * provider 与断言共用这一份口径：turn-cost（知识链路）与 turn-usage（录入 / 评估 / 计划）
 * 都从这里取数，避免两处各算一遍。
 */
import { summarizeUsage, type UsageRecorder } from '../../src/llm/usage.js';
import { totalCost } from '../turn-cost/prices.js';

export type CostSummary = ReturnType<typeof totalCost>;

export interface EvalUsageSummary {
  /** 已知部分的合计；provider 没回数时为 null */
  input_tokens: number | null;
  output_tokens: number | null;
  /** 各 stage 调了几次 + 总条数 */
  calls: { llm: number; embedding: number; rerank: number; total: number };
  /** 分阶段费用（元） */
  cost: CostSummary;
  /** 单价表里认不出的模型 —— 非空说明费用只是下限 */
  unknownModels: string[];
}

export function summarizeEvalUsage(usage: UsageRecorder): EvalUsageSummary {
  const entries = usage.snapshot();
  const byStage = summarizeUsage(entries);
  const cost = totalCost(entries);
  return {
    input_tokens: byStage.input_tokens,
    output_tokens: byStage.output_tokens,
    calls: { ...byStage.calls, total: entries.length },
    cost,
    unknownModels: [
      ...new Set([...cost.llm.unknown_models, ...cost.embedding.unknown_models, ...cost.rerank.unknown_models]),
    ],
  };
}

/** promptfoo 汇总用的字段 —— 三个 provider 都从这里出，口径一致 */
export interface UsageProviderFields {
  /** 元；全部缺数时为 undefined */
  cost: number | undefined;
  tokenUsage: {
    prompt: number | undefined;
    completion: number | undefined;
    total: number;
    numRequests: number;
  };
  metadata: {
    latency_ms: number;
    calls: EvalUsageSummary['calls'];
    cost_llm: CostSummary['llm'];
    cost_embedding: CostSummary['embedding'];
    cost_rerank: CostSummary['rerank'];
    cost_total: number | null;
    cost_incomplete: boolean;
    unknown_models: string[];
  };
}

export function usageProviderFields(summary: EvalUsageSummary, latencyMs: number): UsageProviderFields {
  return {
    cost: summary.cost.total ?? undefined,
    tokenUsage: {
      prompt: summary.input_tokens ?? undefined,
      completion: summary.output_tokens ?? undefined,
      total: (summary.input_tokens ?? 0) + (summary.output_tokens ?? 0),
      numRequests: summary.calls.total,
    },
    metadata: {
      latency_ms: latencyMs,
      calls: summary.calls,
      cost_llm: summary.cost.llm,
      cost_embedding: summary.cost.embedding,
      cost_rerank: summary.cost.rerank,
      cost_total: summary.cost.total,
      cost_incomplete: summary.cost.incomplete,
      unknown_models: summary.unknownModels,
    },
  };
}
