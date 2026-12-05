import type { AssessmentSignal, AssessmentVerdict } from '../contracts/metrics.js';
import type { HardSetSummary } from './hardSets.js';

/**
 * 评估 v2 的纯函数组装 —— 不碰数据库，输入是已经算好的数。
 *
 * 约束：
 *   - headline 永远不是 tonnage；
 *   - e1RM 没有基线时 status=insufficient，delta 保持 null；
 *   - 周有效组只和用户自己的过去 4 周平均比，不用静态参考区间下判定。
 */

export interface E1rmPoint {
  date: string;
  e1rm: number;
  /** 当天可用于相对力量的体重；没有就 null */
  bodyweight: number | null;
  /** 实际次数（不含按 RPE 偏好补的次数） */
  reps: number;
  /** 估算时按偏好补了几次；null = 没补 */
  assumedRir: number | null;
  toFailure: boolean;
}

export interface ExerciseVerdictInput {
  exercise_id: string;
  label: string;
  hard_sets: number;
  current_e1rm: number | null;
  current_reps: number | null;
  /** 估算当前 e1RM 时按偏好补的次数；null = 没补 */
  current_assumed_rir: number | null;
  current_to_failure: boolean;
  /** 0 = 只算外部负重；>0 = 自重动作 */
  bodyweight_factor: number;
  /** 严格早于本次训练，按日期升序；空数组 = 没有可比历史 */
  history: E1rmPoint[];
}

export interface GroupVerdictInput {
  id: string;
  label: string;
  current: number;
  /** 前 4 个完整自然周的周均值；没有历史为 null */
  prior_4w_avg: number | null;
  from: string;
  to: string;
  confidence: 'high' | 'medium' | 'low';
}

export interface VerdictInput {
  session: { session_id: string; session_date: string; split_label: string | null };
  hard: HardSetSummary;
  exercises: ExerciseVerdictInput[];
  groups: GroupVerdictInput[];
  tonnage: { current: number; baseline: number | null };
  prev_split_hard_sets: number | null;
  /** 本次训练日或之前最近一次体重；没有就 null */
  bodyweight: number | null;
  /** 档案里的 RPE 偏好；null = 不确定 */
  default_rpe: number | null;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

function pct(current: number, baseline: number | null): number | null {
  if (baseline === null || baseline <= 0) return null;
  return round2(((current - baseline) / baseline) * 100);
}

interface Delta {
  baseline: number | null;
  delta: number | null;
  delta_pct: number | null;
}

function deltaOf(current: number, baseline: number | null): Delta {
  return {
    baseline,
    delta: baseline === null ? null : round2(current - baseline),
    delta_pct: pct(current, baseline),
  };
}

/** 单次环比状态：±threshold% 以内算 within */
function deltaStatus(
  deltaPct: number | null,
  threshold: number,
): AssessmentSignal['status'] {
  if (deltaPct === null) return 'insufficient';
  if (deltaPct > threshold) return 'above';
  if (deltaPct < -threshold) return 'below';
  return 'within';
}

function e1rmConfidence(
  input: ExerciseVerdictInput,
  baseline: number | null,
): AssessmentSignal['confidence'] {
  if (baseline === null) return 'low';
  // 研究上 1–5 次最可靠；6–10 次降一档
  let confidence: AssessmentSignal['confidence'] = (input.current_reps ?? 10) <= 5 ? 'high' : 'medium';
  // 按 RPE 偏好补过次数：只是估算假设，最高只到 medium
  if (input.current_assumed_rir !== null && confidence === 'high') confidence = 'medium';
  // 未标力竭再降一档
  if (!input.current_to_failure) confidence = confidence === 'high' ? 'medium' : 'low';
  return confidence;
}

function e1rmSignal(input: ExerciseVerdictInput, sessionDate: string): AssessmentSignal | null {
  if (input.current_e1rm === null) return null;
  const previous = input.history.at(-1) ?? null;
  const { baseline, delta, delta_pct } = deltaOf(input.current_e1rm, previous?.e1rm ?? null);
  const status =
    baseline === null || delta_pct === null
      ? 'insufficient'
      : delta_pct > 1
        ? 'above'
        : delta_pct < -1
          ? 'below'
          : 'within';
  return {
    metric: 'e1rm',
    scope: {
      kind: 'exercise',
      id: input.exercise_id,
      label: input.label,
      from: input.history[0]?.date ?? null,
      to: sessionDate,
    },
    current: input.current_e1rm,
    baseline,
    baseline_kind: baseline === null ? 'none' : 'prev_same_exercise',
    delta,
    delta_pct,
    reference: null,
    status,
    confidence: e1rmConfidence(input, baseline),
    assumed_rir: input.current_assumed_rir,
  };
}

/**
 * 相对力量 = e1RM / 本次体重。
 *
 * 个人趋势用简单比值；跨人比较才需要 BW^0.67 全ometric 缩放，
 * 本产品不展示跨人排名，所以这里不引入 0.67。
 */function relativeStrengthSignal(
  input: ExerciseVerdictInput,
  sessionDate: string,
  bodyweight: number | null,
): AssessmentSignal | null {
  if (input.current_e1rm === null || bodyweight === null || bodyweight <= 0) return null;

  const current = round2(input.current_e1rm / bodyweight);
  const previous = input.history.at(-1) ?? null;
  const previousRelative =
    previous?.bodyweight !== null && previous?.bodyweight !== undefined && previous.bodyweight > 0
      ? round2(previous.e1rm / previous.bodyweight)
      : null;
  const { baseline, delta, delta_pct } = deltaOf(current, previousRelative);
  const status =
    baseline === null || delta_pct === null
      ? 'insufficient'
      : delta_pct > 1
        ? 'above'
        : delta_pct < -1
          ? 'below'
          : 'within';

  return {
    metric: 'relative_strength',
    scope: {
      kind: 'exercise',
      id: input.exercise_id,
      label: input.label,
      from: input.history[0]?.date ?? null,
      to: sessionDate,
    },
    current,
    baseline,
    baseline_kind: baseline === null ? 'none' : 'prev_same_exercise',
    delta,
    delta_pct,
    reference: null,
    status,
    confidence: e1rmConfidence(input, baseline),
  };
}

export function buildAssessmentVerdict(input: VerdictInput): AssessmentVerdict {
  const { session, hard, tonnage } = input;

  // 1) 动作级 e1RM：最多两条，按本次组数从多到少
  const e1rmSignals = input.exercises
    .slice()
    .sort((a, b) => b.hard_sets - a.hard_sets)
    .map((exercise) => e1rmSignal(exercise, session.session_date))
    .filter((signal): signal is AssessmentSignal => signal !== null)
    .slice(0, 2);

  // 1b) 相对力量：只给第一条有 e1RM 的动作，避免信号过载
  const relativeSignals = input.exercises
    .slice()
    .sort((a, b) => b.hard_sets - a.hard_sets)
    .map((exercise) => relativeStrengthSignal(exercise, session.session_date, input.bodyweight))
    .filter((signal): signal is AssessmentSignal => signal !== null)
    .slice(0, 1);

  // 2) 周肌群组数：只覆盖本次练到的组，最多两条
  const weeklySignals: AssessmentSignal[] = input.groups.slice(0, 2).map((group) => {
    const { baseline, delta, delta_pct } = deltaOf(group.current, group.prior_4w_avg);
    return {
      metric: 'weekly_sets',
      scope: {
        kind: 'group',
        id: group.id,
        label: group.label,
        from: group.from,
        to: group.to,
      },
      current: group.current,
      baseline,
      baseline_kind: baseline === null ? 'none' : 'rolling_4w',
      delta,
      delta_pct,
      reference: null,
      status: deltaStatus(delta_pct, 10),
      confidence: group.confidence,
    };
  });

  // 3) 本次有效组：始终保留，作为兜底 headline
  const hardDelta = deltaOf(hard.total, input.prev_split_hard_sets);
  const hardSetsSignal: AssessmentSignal = {
    metric: 'hard_sets',
    scope: {
      kind: 'session',
      id: session.session_id,
      label: session.split_label ?? '本次训练',
      from: null,
      to: session.session_date,
    },
    current: hard.total,
    baseline: hardDelta.baseline,
    baseline_kind: hardDelta.baseline === null ? 'none' : 'prev_same_split',
    delta: hardDelta.delta,
    delta_pct: hardDelta.delta_pct,
    reference: null,
    status: deltaStatus(hardDelta.delta_pct, 10),
    confidence: hardDelta.baseline === null ? 'medium' : 'high',
  };

  // 4) 吨位：只做辅助，可以进 signals，但不参与 headline
  const tonnageDelta = deltaOf(tonnage.current, tonnage.baseline);
  const tonnageSignal: AssessmentSignal = {
    metric: 'tonnage',
    scope: {
      kind: 'session',
      id: session.session_id,
      label: session.split_label ?? '本次训练',
      from: null,
      to: session.session_date,
    },
    current: tonnage.current,
    baseline: tonnageDelta.baseline,
    baseline_kind: tonnageDelta.baseline === null ? 'none' : 'prev_same_split',
    delta: tonnageDelta.delta,
    delta_pct: tonnageDelta.delta_pct,
    reference: null,
    status: deltaStatus(tonnageDelta.delta_pct, 10),
    confidence: 'medium',
  };

  // 有相对力量时先占一个信号位，吨位让位；没有相对力量再补吨位
  const baseSignals = [...e1rmSignals, ...relativeSignals, ...weeklySignals, hardSetsSignal];
  const signals = (baseSignals.length < 6 ? [...baseSignals, tonnageSignal] : baseSignals).slice(0, 6);

  // headline：优先有基线的 e1RM（幅度最大），其次偏离区间的周组数，最后本次有效组。
  // 吨位永远不参与。
  const e1rmCandidates = signals
    .map((signal, index) => ({ signal, index }))
    .filter(
      ({ signal }) =>
        signal.metric === 'e1rm' &&
        signal.baseline !== null &&
        signal.delta_pct !== null &&
        Math.abs(signal.delta_pct) >= 1,
    )
    .sort((a, b) => Math.abs(b.signal.delta_pct!) - Math.abs(a.signal.delta_pct!));
  const weeklyCandidate = signals.findIndex(
    (signal) =>
      signal.metric === 'weekly_sets' && (signal.status === 'above' || signal.status === 'below'),
  );
  const hardSetsIndex = signals.findIndex((signal) => signal.metric === 'hard_sets');

  const headlineSignal =
    e1rmCandidates[0]?.index ?? (weeklyCandidate >= 0 ? weeklyCandidate : hardSetsIndex >= 0 ? hardSetsIndex : 0);
  const headline = signals[headlineSignal]!;

  const unclassified = hard.unclassified.hard_sets;
  const missing: string[] = [];
  if (session.split_label === null) missing.push('split_label');
  if (!signals.some((signal) => signal.metric === 'e1rm' && signal.baseline !== null)) {
    missing.push('baseline');
  }
  if (input.bodyweight === null && e1rmSignals.length > 0) missing.push('bodyweight');
  if (input.default_rpe === null && e1rmSignals.length > 0) missing.push('rpe_preference');
  if (hard.total === 0) missing.push('sets');

  return {
    version: 2,
    metric: 'multi',
    headline_signal: headlineSignal,
    signals,
    coverage: {
      working_sets: hard.total,
      warmup_sets: hard.warmup_sets,
      inferred_sets: hard.inferred_hard_sets,
      unclassified_sets: unclassified,
      recognized_ratio:
        hard.total > 0 ? round2((hard.total - unclassified) / hard.total) : null,
      missing,
    },
    scope: { split_label: session.split_label },
    current: headline.current ?? 0,
    baseline: headline.baseline,
    delta_pct: headline.delta_pct,
    baseline_kind: headline.baseline_kind,
  };
}
