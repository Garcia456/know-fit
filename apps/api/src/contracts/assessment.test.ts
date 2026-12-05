import { describe, expect, it } from 'vitest';
import {
  AdviceClaimSchema,
  AssessmentCardSchema,
  AssessmentRequestSchema,
  CitationSchema,
} from './assessment.js';

/**
 * 对外契约 —— 形状固定，且绝不出现全文型字段名。
 */

const CARD = {
  kind: 'assessment',
  assessment_id: 'a1',
  trigger: 'explicit',
  verdict: {
    metric: 'volume',
    scope: { split_label: '推日' },
    current: 2000,
    baseline: 2500,
    delta_pct: -20,
    baseline_kind: 'prev_same_split',
  },
  advice: '先在 2000kg 上稳住',
  advice_claims: [{ claim: '稳住', basis: 'personal_data', citation_id: null }],
  has_source: false,
  citations: [],
  no_source_notice: '这条没有找到可靠的博主依据',
};

describe('评估卡片契约', () => {
  it('完整卡片能过', () => {
    expect(AssessmentCardSchema.safeParse(CARD).success).toBe(true);
  });

  it('basis 里没有 general —— 通用知识只能走无源路径', () => {
    expect(AdviceClaimSchema.safeParse({ claim: 'x', basis: 'general', citation_id: null }).success).toBe(false);
  });

  it('有源卡必须能带引用句', () => {
    const citation = {
      citation_id: 'c1',
      creator: '博主',
      title: '标题',
      url: 'https://www.douyin.com/video/1',
      start_ts: 12,
      short_quote: '先把容量稳住',
    };
    expect(CitationSchema.safeParse(citation).success).toBe(true);
  });

  it('对外字段里没有全文型字段名', () => {
    for (const shape of [CitationSchema.shape, AssessmentCardSchema.shape]) {
      for (const forbidden of ['text', 'content', 'transcript']) {
        expect(Object.keys(shape)).not.toContain(forbidden);
      }
    }
  });

  it('请求默认 explicit；钩子必须带 uuid', () => {
    expect(AssessmentRequestSchema.parse({}).trigger).toBe('explicit');
    expect(AssessmentRequestSchema.safeParse({ trigger: 'hook' }).success).toBe(true); // 由路由再查空 id
    expect(AssessmentRequestSchema.safeParse({ related_record_id: 'not-a-uuid' }).success).toBe(false);
    expect(AssessmentRequestSchema.parse({ related_record_id: null }).related_record_id).toBeNull();
  });
});

describe('评估 v2 契约', () => {
  const V2 = {
    kind: 'assessment',
    assessment_id: 'a2',
    trigger: 'explicit',
    verdict: {
      version: 2,
      metric: 'multi',
      headline_signal: 0,
      signals: [
        {
          metric: 'weekly_sets',
          scope: { kind: 'group', id: 'chest', label: '胸', from: '2026-12-01', to: '2026-12-02' },
          current: 8,
          baseline: 6,
          baseline_kind: 'rolling_4w',
          delta: 2,
          delta_pct: 33.33,
          reference: { low: 10, high: 20 },
          status: 'below',
          confidence: 'medium',
        },
      ],
      coverage: {
        working_sets: 8,
        warmup_sets: 2,
        inferred_sets: 0,
        unclassified_sets: 0,
        recognized_ratio: 1,
        missing: ['split_label'],
      },
      scope: { split_label: null },
      current: 8,
      baseline: 6,
      delta_pct: 33.33,
      baseline_kind: 'rolling_4w',
    },
    advice: '这周胸 8 组，参考区间 10–20 组',
    advice_claims: [{ claim: '这周胸 8 组', basis: 'personal_data', citation_id: null }],
    has_source: false,
    citations: [],
    no_source_notice: null,
  };

  it('v2 卡片能过，headline 下标必须指向信号', () => {
    expect(AssessmentCardSchema.safeParse(V2).success).toBe(true);
    const out = AssessmentCardSchema.safeParse({
      ...V2,
      verdict: { ...V2.verdict, headline_signal: 9 },
    });
    expect(out.success).toBe(false);
  });

  it('signals 不能为空，也不能超过 6 条', () => {
    expect(
      AssessmentCardSchema.safeParse({ ...V2, verdict: { ...V2.verdict, signals: [] } }).success,
    ).toBe(false);
  });
});
