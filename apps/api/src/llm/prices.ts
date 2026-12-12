/**
 * 单价表 —— 费用只在这里算，provider 与埋点只负责搬 token 数。
 *
 * 🔴 单价会变（促销、reseller 加价、模型换代）。这张表是**本地快照**，
 *    来源与日期写在下面；对不上账单时先改这里，不要去改 provider。
 *
 * 单位：元 / 百万 token。元不是美元 —— promptfoo 的表格按 `$` 显示，
 * 这里算出来的数**单位是人民币**，看数的时候别被符号带跑。
 *
 * 来源：platform.qianwenai.com 模型价格页（2026-11 抓取，与 .env 的 OPENAI_BASE_URL 同属千问平台）。
 */

/** 快照日期 —— 写进 `llm_call.price_version`，对账时先看它 */
export const PRICE_VERSION = '2026-11';

export interface Price {
  /** 输入单价（元/百万 token） */
  input: number;
  /** 输出单价（元/百万 token）；不按输出计费的模型填 null */
  output: number | null;
}

export const PRICES: Record<string, Price> = {
  'qwen3.8-flash': { input: 0.8, output: 2.7 },
  'text-embedding-v4': { input: 0.5, output: null },
  'qwen3-rerank': { input: 0.5, output: null },
};

/**
 * 算一次调用的费用（元）。单价表里没有的模型返回 null —— 不猜。
 * provider 没回 token 数的那一侧按 0 算，同时由调用方标 `incomplete`。
 */
export function costOf(model: string, inputTokens: number | null, outputTokens: number | null): number | null {
  const price = PRICES[model];
  if (!price) return null;
  const input = ((inputTokens ?? 0) / 1_000_000) * price.input;
  const output = price.output === null ? 0 : ((outputTokens ?? 0) / 1_000_000) * price.output;
  return input + output;
}

/**
 * 埋点专用的费用：两侧 token 都缺时返回 null（不知道，不是免费）。
 * 只缺一侧时仍给出下限，由 `usage_incomplete` 标注。
 */
export function costOfEntry(
  model: string,
  inputTokens: number | null,
  outputTokens: number | null,
): number | null {
  if (inputTokens === null && outputTokens === null) return null;
  return costOf(model, inputTokens, outputTokens);
}
