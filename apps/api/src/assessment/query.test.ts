import { describe, expect, it } from 'vitest';
import { FALLBACK_QUERY, buildQuery, templateQuery } from './query.js';
import { buildVolumeHook } from '../metrics/hook.js';
import type { AssessmentSignal, AssessmentVerdict } from '../contracts/metrics.js';
import type { LlmClient } from '../llm/client.js';

const hook = (current: number, baseline: number | null, split: string | null = '推日') =>
  buildVolumeHook({ current, baseline, split_label: split });

const thrown: LlmClient = {
  model: 'test',
  async structured() {
    throw new Error('不该走到 LLM');
  },
  async generate() {
    return '';
  },
};

describe('query 模板', () => {
  it('下降 / 上涨 / 停滞 各一条，方向与量级进模板词', () => {
    expect(templateQuery(hook(2000, 2500), '增肌')).toBe('增肌 推日 训练容量下降 怎么调整');
    expect(templateQuery(hook(2500, 2000), '增肌')).toBe('增肌 推日 训练容量上涨 要不要加量');
    expect(templateQuery(hook(2010, 2000), '增肌')).toBe('增肌 推日 训练容量停滞 怎么突破');
  });

  it('主要部位接在 split 后面；没有部位就留空', () => {
    expect(templateQuery(hook(2000, 2500), '增肌', ['胸', '肩', '三头'])).toBe(
      '增肌 推日 胸 肩 三头 训练容量下降 怎么调整',
    );
    expect(templateQuery(hook(2000, 2500), '增肌', [])).toBe('增肌 推日 训练容量下降 怎么调整');
  });

  it('刚好 ±10% 也算方向变化', () => {
    expect(templateQuery(hook(900, 1000), '增肌')).toContain('下降');
    expect(templateQuery(hook(1100, 1000), '增肌')).toContain('上涨');
  });

  it('没有 split 或没有基线 → 模板不命中', () => {
    expect(templateQuery(hook(2000, 2500, null), '增肌')).toBeNull();
    expect(templateQuery(hook(2000, null), '增肌')).toBeNull();
  });

  it('档案没填目标就用「训练」，不猜', () => {
    expect(templateQuery(hook(2000, 2500), null)).toBe('训练 推日 训练容量下降 怎么调整');
    expect(templateQuery(hook(2000, 2500), '  ')).toBe('训练 推日 训练容量下降 怎么调整');
  });

  it('query 里没有阿拉伯数字', () => {
    for (const t of [
      templateQuery(hook(1800, 2500), '增肌'),
      templateQuery(hook(2600, 2500), '增肌'),
      templateQuery(hook(2010, 2000), '增肌'),
    ]) {
      expect(t).not.toMatch(/\d/);
    }
  });
});

describe('buildQuery 模板优先、LLM 兜底', () => {
  it('模板命中时根本不调 LLM', async () => {
    const out = await buildQuery(hook(2000, 2500), '增肌', thrown);
    expect(out).toEqual({ query: '增肌 推日 训练容量下降 怎么调整', source: 'template' });
  });

  it('模板未命中 → LLM', async () => {
    const llm: LlmClient = {
      model: 'test',
      async structured<T extends Record<string, unknown>>(): Promise<T> {
        return { query: '增肌 全身 容量 怎么排' } as unknown as T;
      },
      async generate() {
        return '';
      },
    };
    const out = await buildQuery(hook(2000, null), '增肌', llm);
    expect(out).toEqual({ query: '增肌 全身 容量 怎么排', source: 'llm' });
  });

  it('LLM 返回带数字 / 空串 → 确定性兜底', async () => {
    for (const query of ['加到 100kg', '   ']) {
      const llm: LlmClient = {
        model: 'test',
        async structured<T extends Record<string, unknown>>(): Promise<T> {
          return { query } as unknown as T;
        },
        async generate() {
          return '';
        },
      };
      expect(await buildQuery(hook(2000, null), '增肌', llm)).toEqual({
        query: FALLBACK_QUERY,
        source: 'fallback',
      });
    }
  });

  it('LLM 抛错 → 确定性兜底，不把评估带崩', async () => {
    const llm: LlmClient = {
      model: 'test',
      async structured() {
        throw new Error('boom');
      },
      async generate() {
        return '';
      },
    };
    expect(await buildQuery(hook(2000, null), '增肌', llm)).toEqual({
      query: FALLBACK_QUERY,
      source: 'fallback',
    });
  });
});

describe('query 模板 v2：按 headline 指标选词', () => {
  const v2 = (signal: Partial<AssessmentSignal>): AssessmentVerdict => {
    const s: AssessmentSignal = {
      metric: 'e1rm',
      scope: { kind: 'exercise', id: 'bench', label: '卧推', from: null, to: '2026-12-02' },
      current: 91.83,
      baseline: 88.67,
      baseline_kind: 'prev_same_exercise',
      delta: 3.16,
      delta_pct: 3.56,
      reference: null,
      status: 'above',
      confidence: 'high',
      ...signal,
    };
    return {
      version: 2,
      metric: 'multi',
      headline_signal: 0,
      signals: [s],
      coverage: {
        working_sets: 15,
        warmup_sets: 4,
        inferred_sets: 0,
        unclassified_sets: 0,
        recognized_ratio: 1,
        missing: [],
      },
      scope: { split_label: '推日' },
      current: s.current ?? 0,
      baseline: s.baseline,
      delta_pct: s.delta_pct,
      baseline_kind: s.baseline_kind,
    };
  };

  it('e1RM 下降 → 力量方向，不是容量方向', () => {
    const out = templateQuery(v2({ status: 'below', delta_pct: -8 }), '增肌');
    expect(out).toBe('增肌 推日 力量下降 怎么调整');
    expect(out).not.toContain('容量');
  });

  it('周有效组低于 / 高于本人四周均值 → 训练量方向', () => {
    expect(
      templateQuery(
        v2({
          metric: 'weekly_sets',
          scope: { kind: 'group', id: 'chest', label: '胸', from: '2026-12-01', to: '2026-12-02' },
          status: 'below',
          reference: { low: 10, high: 20 },
        }),
        '增肌',
      ),
    ).toBe('增肌 推日 训练量比过去四周少 怎么调整');
    expect(
      templateQuery(
        v2({
          metric: 'weekly_sets',
          scope: { kind: 'group', id: 'chest', label: '胸', from: '2026-12-01', to: '2026-12-02' },
          status: 'above',
          reference: { low: 10, high: 20 },
        }),
        '增肌',
      ),
    ).toBe('增肌 推日 训练量比过去四周多 要不要调整');
  });

  it('有效组偏多 → 恢复方向', () => {
    expect(
      templateQuery(
        v2({
          metric: 'hard_sets',
          scope: { kind: 'session', id: 's1', label: '推日', from: null, to: '2026-12-02' },
          status: 'above',
        }),
        '增肌',
      ),
    ).toBe('增肌 推日 训练组数偏多 恢复');
  });

  it('v2 query 也不带数字', () => {
    for (const status of ['above', 'below', 'within', 'insufficient'] as const) {
      const out = templateQuery(v2({ status }), '增肌', ['胸']);
      expect(out).not.toMatch(/\d/);
    }
  });
});
