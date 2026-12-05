import { describe, expect, it } from 'vitest';
import { buildAssessmentVerdict, type VerdictInput } from './verdict.js';
import type { HardSetSummary } from './hardSets.js';

const hard = (overrides: Partial<HardSetSummary> = {}): HardSetSummary => ({
  total: 15,
  by_muscle: { chest: 8, triceps: 2 },
  by_group: { chest: 8, arms: 2 },
  by_muscle_sources: {},
  unclassified: { hard_sets: 0, by_region: {}, unrecognized_hard_sets: 0, exercises: [] },
  inferred_hard_sets: 1,
  warmup_sets: 4,
  ...overrides,
});

const base = (overrides: Partial<VerdictInput> = {}): VerdictInput => ({
  session: { session_id: 's1', session_date: '2026-12-02', split_label: '推日' },
  hard: hard(),
  exercises: [
    {
      exercise_id: 'bench',
      label: '卧推',
      hard_sets: 4,
      current_e1rm: 91.83,
      current_reps: 8,
      current_assumed_rir: null,
      current_to_failure: false,
      bodyweight_factor: 0,
      history: [{ date: '2026-11-25', e1rm: 88.67, bodyweight: 80, reps: 8, assumedRir: null, toFailure: false }],
    },
    {
      exercise_id: 'squat',
      label: '深蹲',
      hard_sets: 5,
      current_e1rm: 80,
      current_reps: 10,
      current_assumed_rir: null,
      current_to_failure: false,
      bodyweight_factor: 0,
      history: [{ date: '2026-11-25', e1rm: 116.67, bodyweight: 80, reps: 5, assumedRir: null, toFailure: true }],
    },
  ],
  groups: [
    {
      id: 'chest',
      label: '胸',
      current: 8,
      prior_4w_avg: 6,
      from: '2026-12-01',
      to: '2026-12-02',
      confidence: 'medium',
    },
  ],
  tonnage: { current: 8000, baseline: 6000 },
  prev_split_hard_sets: 12,
  bodyweight: 80,
  default_rpe: null,
  ...overrides,
});

describe('评估 v2 判定组装', () => {
  it('headline 优先取幅度最大的有基线 e1RM，永远不是吨位', () => {
    const verdict = buildAssessmentVerdict(base());
    const headline = verdict.signals[verdict.headline_signal]!;
    expect(verdict.version).toBe(2);
    expect(verdict.metric).toBe('multi');
    expect(headline.metric).toBe('e1rm');
    expect(headline.scope.label).toBe('深蹲');
    expect(headline.delta_pct).toBeCloseTo(-31.43, 1);
    expect(headline.status).toBe('below');
  });

  it('信号同时包含周有效组、本次有效组与吨位；吨位只做辅助', () => {
    const verdict = buildAssessmentVerdict(base());
    const metrics = verdict.signals.map((s) => s.metric);
    expect(metrics).toContain('e1rm');
    expect(metrics).toContain('weekly_sets');
    expect(metrics).toContain('hard_sets');
    expect(metrics).toContain('tonnage');

    const weekly = verdict.signals.find((s) => s.metric === 'weekly_sets')!;
    // 8 组低于旧的静态区间 10–20，但高于本人 4 周均值 6：只和本人比，不判「偏低」
    expect(weekly.reference).toBeNull();
    expect(weekly.baseline).toBe(6);
    expect(weekly.delta_pct).toBeCloseTo(33.33, 1);
    expect(weekly.status).toBe('above');
    expect(weekly.baseline_kind).toBe('rolling_4w');

    const hardSets = verdict.signals.find((s) => s.metric === 'hard_sets')!;
    expect(hardSets.current).toBe(15);
    expect(hardSets.baseline).toBe(12);
    expect(hardSets.delta_pct).toBe(25);
    expect(hardSets.status).toBe('above');
  });

  it('没有基线时 e1RM 是 insufficient，delta 保持 null，不编涨幅', () => {
    const verdict = buildAssessmentVerdict(
      base({
        exercises: [
          {
            exercise_id: 'curl',
            label: '弯举',
            hard_sets: 3,
            current_e1rm: 24,
            current_reps: 8,
            current_assumed_rir: null,
            current_to_failure: false,
            bodyweight_factor: 0,
            history: [],
          },
        ],
      }),
    );
    const e1rm = verdict.signals.find((s) => s.metric === 'e1rm')!;
    expect(e1rm.baseline).toBeNull();
    expect(e1rm.delta).toBeNull();
    expect(e1rm.delta_pct).toBeNull();
    expect(e1rm.status).toBe('insufficient');
    expect(e1rm.confidence).toBe('low');
    expect(verdict.coverage.missing).toContain('baseline');
  });

  it('没有 split 不再挡评估，但 coverage 如实标注', () => {
    const verdict = buildAssessmentVerdict(
      base({
        session: { session_id: 's1', session_date: '2026-12-02', split_label: null },
        prev_split_hard_sets: null,
      }),
    );
    expect(verdict.signals.length).toBeGreaterThan(0);
    expect(verdict.coverage.missing).toContain('split_label');
    expect(verdict.scope.split_label).toBeNull();
  });

  it('周组数没有 4 周历史时只给本周值，不硬比', () => {
    const verdict = buildAssessmentVerdict(
      base({
        groups: [
          {
            id: 'chest',
            label: '胸',
            current: 12,
            prior_4w_avg: null,
            from: '2026-12-01',
            to: '2026-12-02',
            confidence: 'low',
          },
        ],
      }),
    );
    const weekly = verdict.signals.find((s) => s.metric === 'weekly_sets')!;
    expect(weekly.baseline).toBeNull();
    expect(weekly.reference).toBeNull();
    expect(weekly.baseline_kind).toBe('none');
    expect(weekly.status).toBe('insufficient');
  });

  it('有体重时给相对力量信号；没有体重时如实标注', () => {
    const verdict = buildAssessmentVerdict(base());
    const relative = verdict.signals.find((s) => s.metric === 'relative_strength')!;
    expect(relative.current).toBe(1);
    expect(relative.baseline).toBeCloseTo(1.46, 2);
    expect(relative.delta_pct).toBeCloseTo(-31.51, 1);

    const noWeight = buildAssessmentVerdict(base({ bodyweight: null }));
    expect(noWeight.signals.some((s) => s.metric === 'relative_strength')).toBe(false);
    expect(noWeight.coverage.missing).toContain('bodyweight');
  });

  it('次数越多、未标力竭，e1RM 置信度越低', () => {
    const verdict = buildAssessmentVerdict(base());
    const e1rm = verdict.signals.find((s) => s.metric === 'e1rm' && s.scope.label === '深蹲')!;
    expect(e1rm.confidence).toBe('low'); // 10 次 + 未标力竭
  });

  it('兼容镜像跟随 headline，旧 RAG 仍能读 current / delta_pct', () => {
    const verdict = buildAssessmentVerdict(base());
    const headline = verdict.signals[verdict.headline_signal]!;
    expect(verdict.current).toBe(headline.current);
    expect(verdict.baseline).toBe(headline.baseline);
    expect(verdict.delta_pct).toBe(headline.delta_pct);
    expect(verdict.baseline_kind).toBe(headline.baseline_kind);
  });
});
