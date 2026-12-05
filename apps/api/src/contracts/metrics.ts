import { z } from 'zod';

/**
 * 对外契约：算出来的判定与训练量。
 * 判定只带数值与标签 —— 措辞归模板，不在这里出现句子。
 */

export const VolumeHookSchema = z.object({
  metric: z.literal('volume'),
  scope: z.object({ split_label: z.string().nullable() }),
  current: z.number(),
  baseline: z.number().nullable(),
  delta_pct: z.number().nullable(),
  baseline_kind: z.literal('prev_same_split'),
});

/**
 * 评估 v2：一个 headline + 若干确定性信号。
 *
 * 字段只带数值与标签 —— 措辞归模板 / LLM。
 * `tonnage` 可以出现在 signals 里，但不该成为 headline（由 builder 与评测双重约束）。
 */
export const AssessmentSignalSchema = z.object({
  metric: z.enum([
    'hard_sets',
    'weekly_sets',
    'tonnage',
    'e1rm',
    'relative_strength',
    'bodyweight',
    'adherence',
    'pr',
  ]),
  scope: z.object({
    kind: z.enum(['session', 'exercise', 'muscle', 'group', 'week', 'body']),
    id: z.string().nullable(),
    label: z.string().nullable(),
    from: z.string().nullable(),
    to: z.string().nullable(),
  }),
  current: z.number().nullable(),
  baseline: z.number().nullable(),
  baseline_kind: z.enum([
    'prev_same_exercise',
    'prev_same_split',
    'prev_week',
    'rolling_4w',
    'reference_band',
    'none',
  ]),
  delta: z.number().nullable(),
  delta_pct: z.number().nullable(),
  /** 参考区间：未来相对力量等指标用；周有效组已改为和本人 4 周均值比，不再下发 */
  reference: z.object({ low: z.number(), high: z.number() }).nullable(),
  status: z.enum(['above', 'within', 'below', 'insufficient']),
  confidence: z.enum(['high', 'medium', 'low']),
  /** 估算 e1RM 时按档案 RPE 偏好补了几次；null = 力竭组或没设偏好 */
  assumed_rir: z.number().int().min(0).max(3).nullable().optional(),
});

export const AssessmentVerdictSchema = z
  .object({
    version: z.literal(2),
    metric: z.literal('multi'),
    headline_signal: z.number().int().nonnegative(),
    signals: z.array(AssessmentSignalSchema).min(1).max(6),
    coverage: z.object({
      working_sets: z.number().int(),
      warmup_sets: z.number().int(),
      inferred_sets: z.number().int(),
      unclassified_sets: z.number().int(),
      recognized_ratio: z.number().nullable(),
      missing: z.array(z.string()),
    }),
    /**
     * headline 的兼容镜像 —— 旧 RAG / 旧卡片仍能读 current / delta_pct；
     * 新代码应优先读 signals[headline_signal]。
     */
    scope: z.object({ split_label: z.string().nullable() }),
    current: z.number(),
    baseline: z.number().nullable(),
    delta_pct: z.number().nullable(),
    baseline_kind: AssessmentSignalSchema.shape.baseline_kind,
  })
  .superRefine((verdict, ctx) => {
    if (verdict.headline_signal >= verdict.signals.length) {
      ctx.addIssue({
        code: 'custom',
        message: 'headline_signal 必须指向 signals 里的下标',
        path: ['headline_signal'],
      });
    }
  });

export const VerdictSchema = z.union([VolumeHookSchema, AssessmentVerdictSchema]);

export function isAssessmentVerdict(verdict: Verdict): verdict is AssessmentVerdict {
  return (verdict as AssessmentVerdict).version === 2;
}

export const SessionVolumeSchema = z.object({
  session_id: z.string(),
  total_volume_kg: z.number(),
  working_sets: z.number().int(),
  warmup_sets: z.number().int(),
  skipped_sets: z.number().int(),
  inferred_sets: z.number().int(),
  by_muscle: z.record(z.string(), z.number()),
  unrecognized_exercises: z.number().int(),
});

/** 自然周容量（周一起算）—— 数据页近 N 周柱状图 */
export const WeeklyVolumePointSchema = z.object({
  week_start: z.string(), // 周一 'YYYY-MM-DD'
  total_volume_kg: z.number(),
  working_sets: z.number().int(),
  hard_sets: z.number().int(),
});

export const WeeklyVolumeSchema = z.object({
  weeks: z.array(WeeklyVolumePointSchema),
  this_week_kg: z.number(),
  last_week_kg: z.number(),
  /** 上周为 0 时算不出环比 */
  delta_pct: z.number().nullable(),
});

export const WeightPointSchema = z.object({
  date: z.string(),
  weight_kg: z.number(),
});

export const WeightHistorySchema = z.object({
  points: z.array(WeightPointSchema), // 升序，只取有记录的日子，不插值
  latest: WeightPointSchema.nullable(),
  /** 窗口内首尾差值；少于两个点时为 null */
  delta_kg: z.number().nullable(),
});

/** 统计页：任意日期范围的聚合 */
export const StatsDaySchema = z.object({
  date: z.string(),
  total_volume_kg: z.number(),
  working_sets: z.number().int(),
  hard_sets: z.number().int(),
});

/** 单个动作在某个肌群上的有效组贡献 */
export const ExerciseHardSetSchema = z.object({
  exercise_id: z.string().nullable(),
  name: z.string(),
  hard_sets: z.number().int(),
  weighted_sets: z.number(),
});

export const UnclassifiedExerciseSchema = z.object({
  name: z.string(),
  hard_sets: z.number().int(),
  region_fallback: z.string().nullable(),
});

/** 细分肌群的有效组数 + 贡献动作 */
export const MuscleHardSetSchema = z.object({
  id: z.string(),
  name_zh: z.string(),
  hard_sets: z.number(),
  sources: z.array(ExerciseHardSetSchema),
});

/** 展示组：参考区间在这里下发，前端不再复制一份肌群配置 */
export const MuscleGroupHardSetSchema = z.object({
  id: z.string(),
  name_zh: z.string(),
  weekly_low: z.number(),
  weekly_high: z.number(),
  hard_sets: z.number(),
  muscles: z.array(MuscleHardSetSchema),
});

export const UnclassifiedHardSetsSchema = z.object({
  hard_sets: z.number().int(),
  by_region: z.record(z.string(), z.number().int()),
  region_labels: z.record(z.string(), z.string()),
  unrecognized_hard_sets: z.number().int(),
  exercises: z.array(UnclassifiedExerciseSchema),
});

export const PreviousStatsSchema = z.object({
  from: z.string(),
  to: z.string(),
  hard_sets: z.number().int(),
  delta: z.number().int(),
  delta_pct: z.number().nullable(),
});

export const StatsRangeSchema = z.object({
  from: z.string(),
  to: z.string(),
  /** 只含有训练的天，升序；不补零 */
  days: z.array(StatsDaySchema),
  total_volume_kg: z.number(),
  working_sets: z.number().int(),
  /** 正式组原始条数，每组只算一次 —— 主卡片数字 */
  hard_sets: z.number().int(),
  /** 主 1.0 / 次 0.5 / 第三档 0.25 加权后的 20 区组数 */
  by_muscle_sets: z.record(z.string(), z.number()),
  /** 9 个展示组的加权组数 */
  by_group_sets: z.record(z.string(), z.number()),
  /** 展示组明细（名称、参考区间、细分肌群、贡献动作） */
  muscle_groups: z.array(MuscleGroupHardSetSchema),
  unclassified: UnclassifiedHardSetsSchema,
  previous: PreviousStatsSchema,
  inferred_hard_sets: z.number().int(),
  warmup_sets: z.number().int(),
  training_days: z.number().int(),
  by_muscle: z.record(z.string(), z.number()),
  weight_points: z.array(WeightPointSchema),
  weight_latest: WeightPointSchema.nullable(),
  weight_delta_kg: z.number().nullable(),
});

export type VolumeHook = z.infer<typeof VolumeHookSchema>;
export type AssessmentSignal = z.infer<typeof AssessmentSignalSchema>;
export type AssessmentVerdict = z.infer<typeof AssessmentVerdictSchema>;
export type Verdict = z.infer<typeof VerdictSchema>;
export type SessionVolume = z.infer<typeof SessionVolumeSchema>;
export type WeeklyVolumePoint = z.infer<typeof WeeklyVolumePointSchema>;
export type WeeklyVolume = z.infer<typeof WeeklyVolumeSchema>;
export type WeightPoint = z.infer<typeof WeightPointSchema>;
export type WeightHistory = z.infer<typeof WeightHistorySchema>;
export type StatsDay = z.infer<typeof StatsDaySchema>;
export type StatsRange = z.infer<typeof StatsRangeSchema>;
export type ExerciseHardSet = z.infer<typeof ExerciseHardSetSchema>;
export type UnclassifiedExercise = z.infer<typeof UnclassifiedExerciseSchema>;
export type MuscleHardSet = z.infer<typeof MuscleHardSetSchema>;
export type MuscleGroupHardSet = z.infer<typeof MuscleGroupHardSetSchema>;
export type UnclassifiedHardSets = z.infer<typeof UnclassifiedHardSetsSchema>;
export type PreviousStats = z.infer<typeof PreviousStatsSchema>;