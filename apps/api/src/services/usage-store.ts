import { randomUUID } from 'node:crypto';
import type { AssessmentResponse } from '../contracts/assessment.js';
import type { TurnResponse } from '../contracts/turn.js';
import { llmCall, turnMetric } from '../db/schema.js';
import { costOfEntry, PRICE_VERSION } from '../llm/prices.js';
import { createUsageRecorder, summarizeUsage, type UsageEntry, type UsageRecorder } from '../llm/usage.js';
import { getDb } from './pool.js';
import { createRetrievalLogger, markCitedChunks, type RetrievalLogger } from './retrieval-store.js';

/**
 * 一轮对话 / 一次评估的埋点生命周期。
 *
 * 🔴 只搬 provider 已经回过的数字：token 缺失记 null，费用认不出模型记 null。
 * 写入是 best-effort —— 任何一张表写失败都只 warn，不影响已经生成的回答。
 */

export type KeySource = 'platform' | 'user';
export type TraceSurface = 'turn' | 'assessment';

export interface TraceKnowledge {
  has_source: boolean;
  knowledge_disabled: boolean;
  no_source_reason: string | null;
}

export interface UsageTrace {
  /** 关联 `llm_call.trace_id` / `retrieval_run.trace_id` / `turn_metric.trace_id` */
  readonly id: string;
  readonly recorder: UsageRecorder;
  readonly retrieval: RetrievalLogger;
  /** 知识链路的结论；plan 与失败降级也会标「无源」 */
  markKnowledge(input: TraceKnowledge): void;
  /** 最终被引用的 chunk —— 用于回填 `retrieval_candidate.cited` */
  markCited(chunkIds: string[]): void;
  /** 一轮结束时调用；response 为 null 表示本轮失败 */
  finish(response: TurnResponse | AssessmentResponse | null): Promise<void>;
}

export interface ResponseFacts {
  conversation_id: string | null;
  turn_id: string | null;
  assessment_id: string | null;
  intent: string | null;
  card_kind: string | null;
  has_source: boolean | null;
  knowledge_disabled: boolean | null;
}

export interface UsageTotals {
  calls: number;
  input_tokens: number | null;
  output_tokens: number | null;
  incomplete: boolean;
}

export interface LlmCallRow {
  traceId: string;
  userId: string;
  stage: UsageEntry['stage'];
  label: string;
  model: string;
  inputTokens: number | null;
  outputTokens: number | null;
  costCny: string | null;
  priceVersion: string | null;
  keySource: KeySource;
}

export interface TurnMetricRow {
  traceId: string;
  userId: string;
  conversationId: string | null;
  turnId: string | null;
  assessmentId: string | null;
  intent: string | null;
  cardKind: string | null;
  surface: TraceSurface;
  hasSource: boolean | null;
  knowledgeDisabled: boolean | null;
  noSourceReason: string | null;
  citedChunkIds: string[];
  outcome: 'ok' | 'error';
  latencyMs: number;
  inputTokens: number | null;
  outputTokens: number | null;
  usageIncomplete: boolean;
  costCny: string | null;
  llmCalls: number;
}

function isTurnResponse(response: TurnResponse | AssessmentResponse): response is TurnResponse {
  return 'turn_id' in response;
}

/** 从两种响应里抽出可持久化的事实 —— 纯函数，便于单测 */
export function describeResponse(response: TurnResponse | AssessmentResponse | null): ResponseFacts {
  const empty: ResponseFacts = {
    conversation_id: null,
    turn_id: null,
    assessment_id: null,
    intent: null,
    card_kind: null,
    has_source: null,
    knowledge_disabled: null,
  };
  if (!response) return empty;

  if (!isTurnResponse(response)) {
    return {
      ...empty,
      card_kind: response.card?.kind ?? null,
      assessment_id: response.card?.assessment_id ?? null,
      has_source: response.card?.has_source ?? null,
    };
  }

  const card = response.card;
  const cardSource =
    card && (card.kind === 'knowledge' || card.kind === 'plan')
      ? { has_source: card.has_source, knowledge_disabled: card.kind === 'knowledge' ? card.knowledge_disabled : null }
      : { has_source: null, knowledge_disabled: null };

  return {
    conversation_id: response.conversation_id,
    turn_id: response.turn_id,
    assessment_id: response.assessment?.assessment_id ?? null,
    intent: response.intent,
    card_kind: card?.kind ?? null,
    has_source: cardSource.has_source ?? response.assessment?.has_source ?? null,
    knowledge_disabled: cardSource.knowledge_disabled,
  };
}

export function summarizeEntries(entries: UsageEntry[]): UsageTotals {
  const summary = summarizeUsage(entries);
  return {
    calls: summary.calls.llm + summary.calls.embedding + summary.calls.rerank,
    input_tokens: summary.input_tokens,
    output_tokens: summary.output_tokens,
    incomplete: summary.incomplete,
  };
}

/** 已知部分的费用合计；一条都认不出就是 null（不知道，不是免费） */
export function sumCost(entries: UsageEntry[]): number | null {
  let total = 0;
  let known = false;
  for (const entry of entries) {
    const cost = costOfEntry(entry.model, entry.input_tokens, entry.output_tokens);
    if (cost === null) continue;
    total += cost;
    known = true;
  }
  return known ? total : null;
}

export function toLlmCallRows(input: {
  traceId: string;
  userId: string;
  keySource: KeySource;
  entries: UsageEntry[];
}): LlmCallRow[] {
  return input.entries.map((entry) => {
    const cost = costOfEntry(entry.model, entry.input_tokens, entry.output_tokens);
    return {
      traceId: input.traceId,
      userId: input.userId,
      stage: entry.stage,
      label: entry.label,
      model: entry.model,
      inputTokens: entry.input_tokens,
      outputTokens: entry.output_tokens,
      costCny: cost === null ? null : cost.toFixed(6),
      priceVersion: cost === null ? null : PRICE_VERSION,
      keySource: input.keySource,
    };
  });
}

export function toTurnMetric(input: {
  traceId: string;
  userId: string;
  surface: TraceSurface;
  facts: ResponseFacts;
  knowledge: TraceKnowledge | null;
  citedChunkIds: string[];
  latencyMs: number;
  totals: UsageTotals;
  costCny: number | null;
  outcome: 'ok' | 'error';
}): TurnMetricRow {
  return {
    traceId: input.traceId,
    userId: input.userId,
    // 失败轮可能刚删掉新建的空会话 / 没落评估：挂 id 会撞外键，整行指标丢掉
    conversationId: input.outcome === 'error' ? null : input.facts.conversation_id,
    turnId: input.facts.turn_id,
    assessmentId: input.outcome === 'error' ? null : input.facts.assessment_id,
    intent: input.facts.intent,
    cardKind: input.facts.card_kind,
    surface: input.surface,
    hasSource: input.facts.has_source ?? input.knowledge?.has_source ?? null,
    knowledgeDisabled: input.facts.knowledge_disabled ?? input.knowledge?.knowledge_disabled ?? null,
    noSourceReason: input.knowledge?.no_source_reason ?? null,
    citedChunkIds: [...new Set(input.citedChunkIds)],
    outcome: input.outcome,
    latencyMs: input.latencyMs,
    inputTokens: input.totals.input_tokens,
    outputTokens: input.totals.output_tokens,
    usageIncomplete: input.totals.incomplete,
    costCny: input.costCny === null ? null : input.costCny.toFixed(6),
    llmCalls: input.totals.calls,
  };
}

export function startTrace(input: {
  user_id: string;
  key_source: KeySource;
  surface: TraceSurface;
  /** 路由在解析模型客户端时已经建好记录器 —— 复用同一份，别记两遍 */
  recorder?: UsageRecorder;
}): UsageTrace {
  const id = randomUUID();
  const recorder = input.recorder ?? createUsageRecorder();
  const runIds: string[] = [];
  const cited = new Set<string>();
  let knowledge: TraceKnowledge | null = null;
  const startedAt = Date.now();

  const retrieval = createRetrievalLogger({
    traceId: id,
    onRun: (runId) => {
      runIds.push(runId);
    },
  });

  return {
    id,
    recorder,
    retrieval,
    markKnowledge(next) {
      knowledge = { ...next };
    },
    markCited(chunkIds) {
      for (const chunkId of chunkIds) cited.add(chunkId);
    },
    async finish(response) {
      const latencyMs = Date.now() - startedAt;
      const entries = recorder.snapshot();
      const facts = describeResponse(response);
      const totals = summarizeEntries(entries);
      const cost = sumCost(entries);

      await safe('llm_call 写入', async () => {
        const rows = toLlmCallRows({ traceId: id, userId: input.user_id, keySource: input.key_source, entries });
        if (rows.length > 0) await getDb().insert(llmCall).values(rows);
      });

      await safe('cited 回填', () => markCitedChunks(runIds, [...cited]));

      await safe('turn_metric 写入', async () => {
        await getDb()
          .insert(turnMetric)
          .values(
            toTurnMetric({
              traceId: id,
              userId: input.user_id,
              surface: input.surface,
              facts,
              knowledge,
              citedChunkIds: [...cited],
              latencyMs,
              totals,
              costCny: cost,
              outcome: response ? 'ok' : 'error',
            }),
          );
      });
    },
  };
}

async function safe(label: string, run: () => Promise<void>): Promise<void> {
  try {
    await run();
  } catch (e) {
    console.warn(`[telemetry] ${label}失败：${(e as Error).message}`);
  }
}
