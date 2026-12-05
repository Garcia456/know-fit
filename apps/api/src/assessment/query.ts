import { z } from 'zod';
import { isAssessmentVerdict, type AssessmentVerdict, type Verdict } from '../contracts/metrics.js';
import type { LlmClient } from '../llm/client.js';
import { QUERY_SYSTEM } from './prompts.js';

/**
 * 从判定生成检索 query —— 模板优先，LLM 只在模板未命中时兜底。
 *
 * 🔴 query 里不放原始数字：数字会让 embedding 偏向字面，而不是语义。
 *    方向与量级已经体现在模板词里（下降 / 上涨 / 停滞）。
 */

export type QuerySource = 'template' | 'llm' | 'fallback';

export const FALLBACK_QUERY = '训练 容量 调整';

const QueryResultSchema = z.object({ query: z.string() });

function scopeWords(verdict: Verdict, bodyParts: readonly string[]): string {
  const split = verdict.scope.split_label;
  return [split, ...bodyParts].filter((part): part is string => Boolean(part?.trim())).join(' ');
}

/**
 * v2：按 headline 的指标与状态选词，吨位不再决定检索方向。
 * headline 是 e1RM 就不该去检索「容量下降」。
 */
function templateQueryV2(
  verdict: AssessmentVerdict,
  goal: string | null,
  bodyParts: readonly string[],
): string | null {
  const signal = verdict.signals[verdict.headline_signal];
  if (!signal) return null;

  const prefix = goal?.trim() ? goal.trim() : '训练';
  const scope = scopeWords(verdict, bodyParts);
  const suffix = scope ? ` ${scope}` : '';

  switch (signal.metric) {
    case 'e1rm':
      if (signal.status === 'below') return `${prefix}${suffix} 力量下降 怎么调整`;
      if (signal.status === 'above') return `${prefix}${suffix} 力量上涨 要不要加量`;
      return `${prefix}${suffix} 力量停滞 怎么突破`;
    case 'weekly_sets':
      if (signal.status === 'below') return `${prefix}${suffix} 训练量比过去四周少 怎么调整`;
      if (signal.status === 'above') return `${prefix}${suffix} 训练量比过去四周多 要不要调整`;
      return `${prefix}${suffix} 训练量稳定 怎么安排`;
    case 'hard_sets':
      if (signal.status === 'below') return `${prefix}${suffix} 训练组数下降 怎么调整`;
      if (signal.status === 'above') return `${prefix}${suffix} 训练组数偏多 恢复`;
      return `${prefix}${suffix} 训练组数 怎么安排`;
    case 'bodyweight':
      return signal.status === 'above'
        ? `${prefix} 体重上涨 增肌 怎么调整`
        : `${prefix} 体重下降 减脂 怎么调整`;
    case 'relative_strength':
      return `${prefix}${suffix} 相对力量 怎么提升`;
    case 'pr':
      return `${prefix}${suffix} 个人纪录 之后怎么练`;
    default:
      return `${prefix}${suffix} 训练 怎么调整`;
  }
}

export function templateQuery(
  verdict: Verdict,
  goal: string | null,
  bodyParts: readonly string[] = [],
): string | null {
  if (isAssessmentVerdict(verdict)) return templateQueryV2(verdict, goal, bodyParts);

  const split = verdict.scope.split_label;
  const delta = verdict.delta_pct;
  if (!split || delta === null) return null;

  const prefix = goal?.trim() ? goal.trim() : '训练';
  const parts = bodyParts.length > 0 ? ` ${bodyParts.join(' ')}` : '';
  if (delta <= -10) return `${prefix} ${split}${parts} 训练容量下降 怎么调整`;
  if (delta >= 10) return `${prefix} ${split}${parts} 训练容量上涨 要不要加量`;
  return `${prefix} ${split}${parts} 训练容量停滞 怎么突破`;
}

function usableFallbackQuery(query: string): boolean {
  const trimmed = query.trim();
  return trimmed.length > 0 && trimmed.length <= 200 && !/\d/.test(trimmed);
}

export async function buildQuery(
  verdict: Verdict,
  goal: string | null,
  llm: LlmClient,
  bodyParts: readonly string[] = [],
): Promise<{ query: string; source: QuerySource }> {
  const templated = templateQuery(verdict, goal, bodyParts);
  if (templated) return { query: templated, source: 'template' };

  try {
    const out = await llm.structured({
      system: QUERY_SYSTEM,
      input: JSON.stringify({ verdict }),
      schema: QueryResultSchema,
      name: 'build_query',
    });
    if (usableFallbackQuery(out.query)) return { query: out.query.trim(), source: 'llm' };
  } catch {
    // 兜底失败不是错误：模板没命中时还有一个确定性的最后兜底
  }
  return { query: FALLBACK_QUERY, source: 'fallback' };
}
