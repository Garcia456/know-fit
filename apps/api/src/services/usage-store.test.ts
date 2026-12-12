import { describe, expect, it } from 'vitest';
import type { TurnResponse } from '../contracts/turn.js';
import type { UsageEntry } from '../llm/usage.js';
import {
  describeResponse,
  sumCost,
  summarizeEntries,
  toLlmCallRows,
  toTurnMetric,
  type ResponseFacts,
  type TraceKnowledge,
  type UsageTotals,
} from './usage-store.js';

const emptyTotals: UsageTotals = { calls: 0, input_tokens: null, output_tokens: null, incomplete: false };
const emptyFacts: ResponseFacts = {
  conversation_id: null,
  turn_id: null,
  assessment_id: null,
  intent: null,
  card_kind: null,
  has_source: null,
  knowledge_disabled: null,
};

function entry(overrides: Partial<UsageEntry> = {}): UsageEntry {
  return {
    stage: 'llm',
    label: 'generate',
    model: 'qwen3.8-flash',
    input_tokens: 100,
    output_tokens: 50,
    ...overrides,
  };
}

function knowledgeTurn(overrides: Record<string, unknown> = {}): TurnResponse {
  return {
    turn_id: 'turn-1',
    conversation_id: 'conv-1',
    intent: 'knowledge',
    card: {
      kind: 'knowledge',
      answer: '',
      claims: [],
      citations: [],
      has_source: true,
      no_source_notice: null,
      knowledge_disabled: false,
    },
    assessment: null,
    assessment_lookup: null,
    backfill: null,
    notices: [],
    ...overrides,
  } as unknown as TurnResponse;
}

describe('describeResponse', () => {
  it('null 响应只留下空事实', () => {
    expect(describeResponse(null)).toEqual(emptyFacts);
  });

  it('知识卡带出 has_source 与 knowledge_disabled', () => {
    expect(describeResponse(knowledgeTurn())).toEqual({
      conversation_id: 'conv-1',
      turn_id: 'turn-1',
      assessment_id: null,
      intent: 'knowledge',
      card_kind: 'knowledge',
      has_source: true,
      knowledge_disabled: false,
    });
  });

  it('无知识卡时从评估卡取 has_source', () => {
    const response = {
      turn_id: 'turn-2',
      conversation_id: 'conv-1',
      intent: 'assess',
      card: null,
      notices: [],
      assessment_lookup: null,
      backfill: null,
      lookup_status: 'ok',
      missing: [],
      assessment: { assessment_id: 'assess-1', has_source: false },
    } as unknown as TurnResponse;
    const facts = describeResponse(response);
    expect(facts.assessment_id).toBe('assess-1');
    expect(facts.has_source).toBe(false);
    expect(facts.card_kind).toBeNull();
  });

});

describe('summarizeEntries', () => {
  it('空表：0 次、token 未知、不算 incomplete', () => {
    expect(summarizeEntries([])).toEqual(emptyTotals);
  });

  it('已知 token 求和', () => {
    const totals = summarizeEntries([
      entry(),
      entry({ stage: 'embedding', label: 'embed', model: 'text-embedding-v4', input_tokens: 10, output_tokens: null }),
      entry({ stage: 'rerank', label: 'rerank', model: 'qwen3-rerank', input_tokens: 5, output_tokens: null }),
    ]);
    expect(totals.calls).toBe(3);
    expect(totals.input_tokens).toBe(115);
    expect(totals.output_tokens).toBe(50);
    expect(totals.incomplete).toBe(true); // embedding / rerank 的输出是 null
  });

  it('缺数只跳过求和，并标 incomplete', () => {
    const totals = summarizeEntries([entry({ input_tokens: null }), entry({ input_tokens: 10, output_tokens: 2 })]);
    expect(totals.input_tokens).toBe(10);
    expect(totals.output_tokens).toBe(52);
    expect(totals.incomplete).toBe(true);
  });
});

describe('sumCost', () => {
  it('按单价求和', () => {
    const cost = sumCost([entry({ input_tokens: 1_000_000, output_tokens: 0 })]);
    expect(cost).toBeCloseTo(0.8, 10);
  });

  it('一条都认不出 → null', () => {
    expect(sumCost([entry({ model: 'unknown-model' })])).toBeNull();
  });
});

describe('toLlmCallRows', () => {
  it('写入价格快照；两侧 token 都缺 → 费用 null', () => {
    const rows = toLlmCallRows({
      traceId: 'trace-1',
      userId: 'user-1',
      keySource: 'platform',
      entries: [
        entry({ input_tokens: 1_000_000, output_tokens: 0 }),
        entry({ input_tokens: null, output_tokens: null }),
      ],
    });
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      traceId: 'trace-1',
      keySource: 'platform',
      costCny: '0.800000',
      priceVersion: expect.any(String),
    });
    expect(rows[1]!.costCny).toBeNull();
    expect(rows[1]!.priceVersion).toBeNull();
  });
});

describe('toTurnMetric', () => {
  const knowledge: TraceKnowledge = {
    has_source: true,
    knowledge_disabled: false,
    no_source_reason: null,
  };

  it('响应事实优先于埋点标记，引用去重', () => {
    const row = toTurnMetric({
      traceId: 'trace-1',
      userId: 'user-1',
      surface: 'turn',
      facts: { ...emptyFacts, has_source: false, knowledge_disabled: null, intent: 'knowledge' },
      knowledge,
      citedChunkIds: ['a', 'a', 'b'],
      latencyMs: 123,
      totals: { calls: 2, input_tokens: 10, output_tokens: 4, incomplete: false },
      costCny: 0.000123,
      outcome: 'ok',
    });
    expect(row.hasSource).toBe(false);
    expect(row.knowledgeDisabled).toBe(false);
    expect(row.citedChunkIds).toEqual(['a', 'b']);
    expect(row.costCny).toBe('0.000123');
    expect(row.outcome).toBe('ok');
  });

  it('失败轮不挂会话 / 评估 id，避免外键把整行指标打掉', () => {
    const row = toTurnMetric({
      traceId: 'trace-2',
      userId: 'user-1',
      surface: 'assessment',
      facts: {
        ...emptyFacts,
        conversation_id: 'conv-deleted',
        assessment_id: 'assess-deleted',
        turn_id: 'turn-2',
      },
      knowledge: null,
      citedChunkIds: [],
      latencyMs: 10,
      totals: emptyTotals,
      costCny: null,
      outcome: 'error',
    });
    expect(row.outcome).toBe('error');
    expect(row.costCny).toBeNull();
    expect(row.hasSource).toBeNull();
    expect(row.conversationId).toBeNull();
    expect(row.assessmentId).toBeNull();
    expect(row.turnId).toBe('turn-2');
  });
});
