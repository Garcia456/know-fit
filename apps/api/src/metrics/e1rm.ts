import type { VolumeSet } from './volume.js';

/**
 * e1RM（估算 1RM）—— 只用于同一动作的趋势，不跨动作比较。
 *
 * 口径（2026-12-03 修订）：
 *   - 只取正式组、非推测；
 *   - 有效次数 1–10；超过 10 次不计算（误差过大）；
 *   - 1 次直接取总负荷；2–10 次取 Epley 与 Brzycki 的均值，并保留两者区间；
 *   - 自重动作先算「体重 × 动作系数 + 额外负重」：
 *       引体 / 反手引体 / 双杠臂屈伸 = 1.0 × 体重；
 *       俯卧撑 = 0.64 × 体重（Ebben et al., 2011）；
 *   - 每个动作每次训练取最佳单组；
 *   - 未标 `failure` 的组按「未力竭」降一档置信度，不假装知道 RIR。
 */

export const MAX_E1RM_REPS = 10;

const round2 = (n: number) => Math.round(n * 100) / 100;

export interface E1rmOptions {
  /** 自重动作的体重系数；0 / 不传 = 只算外部负重 */
  bodyweightFactor?: number;
  maxReps?: number;
  /** 用户档案里的 RPE 偏好（7–10）；只用于没标力竭、也没有单组 RPE 的组 */
  assumedRpe?: number | null;
}

export interface E1rmResult {
  /** Epley 与 Brzycki 的均值 */
  value: number;
  /** 两个公式中较低的一个 */
  low: number;
  /** 两个公式中较高的一个 */
  high: number;
  reps: number;
  /** 参与估算的有效次数 = 实际次数 + 距力竭次数 */
  effectiveReps: number;
  /** 按 RPE 偏好补的次数；null = 没补（力竭组 / 没设偏好） */
  assumedRir: number | null;
  /** 本次有效总负荷 = 外部负重 + 体重 × 系数 */
  totalLoad: number;
  externalLoad: number;
  bodyweightLoad: number;
  /** 该组是否标记为力竭；没标不代表一定没力竭，只表示不知道 */
  toFailure: boolean;
}

export function epley(weightKg: number, reps: number): number {
  if (reps <= 1) return weightKg;
  return weightKg * (1 + reps / 30);
}

export function brzycki(weightKg: number, reps: number): number {
  if (reps <= 1) return weightKg;
  return (weightKg * 36) / (37 - reps);
}

/**
 * 单组 1RM 估算：1 次取重量；2–10 次取 Epley / Brzycki 均值。
 * 两个公式都假设该组做到力竭。
 */
export function estimate1RM(
  weightKg: number,
  reps: number,
  maxReps = MAX_E1RM_REPS,
): { value: number; low: number; high: number } | null {
  if (!Number.isFinite(weightKg) || weightKg <= 0) return null;
  if (!Number.isInteger(reps) || reps < 1 || reps > maxReps) return null;
  if (reps === 1) {
    return { value: round2(weightKg), low: round2(weightKg), high: round2(weightKg) };
  }
  const e = epley(weightKg, reps);
  const b = brzycki(weightKg, reps);
  return {
    value: round2((e + b) / 2),
    low: round2(Math.min(e, b)),
    high: round2(Math.max(e, b)),
  };
}

/** 一组的总负荷：外部负重 + 体重 × 系数 */
export function effectiveLoad(set: VolumeSet, bodyweightFactor = 0): number {
  const external = set.weight_kg ?? 0;
  const bodyweight = set.bodyweight_kg ?? 0;
  return external + bodyweight * bodyweightFactor;
}

/** 一组是否可用于 e1RM */
export function usableForE1rm(set: VolumeSet, options: E1rmOptions = {}): boolean {
  const maxReps = options.maxReps ?? MAX_E1RM_REPS;
  const factor = options.bodyweightFactor ?? 0;
  return (
    set.set_type === 'working' &&
    !set.is_inferred &&
    set.reps !== null &&
    Number.isInteger(set.reps) &&
    set.reps >= 1 &&
    set.reps <= maxReps &&
    effectiveLoad(set, factor) > 0
  );
}

/**
 * 这组按「距力竭几次」补。
 * 标了 failure 的组 = 力竭；没标时用档案 RPE 偏好（RPE 8 → 补 2 次）；
 * 没偏好就不补，按原次数估算（并降置信度，由调用方处理）。
 */
export function assumedRirFor(set: VolumeSet, assumedRpe: number | null | undefined): number | null {
  if (set.tags?.includes('failure')) return null;
  if (assumedRpe === null || assumedRpe === undefined) return null;
  if (!Number.isFinite(assumedRpe) || assumedRpe < 7 || assumedRpe > 10) return null;
  return 10 - assumedRpe;
}

/** 一次训练里该动作的最佳 e1RM；没有可用组返回 null */
export function bestE1rm(sets: VolumeSet[], options: E1rmOptions = {}): E1rmResult | null {
  const factor = options.bodyweightFactor ?? 0;
  let best: E1rmResult | null = null;

  for (const set of sets) {
    if (!usableForE1rm(set, options)) continue;
    const totalLoad = effectiveLoad(set, factor);
    const assumedRir = assumedRirFor(set, options.assumedRpe);
    const effectiveReps = set.reps! + (assumedRir ?? 0);
    // 补出来的有效次数超过上限时，公式失真，不采用
    if (effectiveReps > (options.maxReps ?? MAX_E1RM_REPS)) continue;
    const estimate = estimate1RM(totalLoad, effectiveReps, options.maxReps);
    if (!estimate) continue;
    const externalLoad = set.weight_kg ?? 0;
    const candidate: E1rmResult = {
      value: estimate.value,
      low: estimate.low,
      high: estimate.high,
      reps: set.reps!,
      effectiveReps,
      assumedRir,
      totalLoad: round2(totalLoad),
      externalLoad: round2(externalLoad),
      bodyweightLoad: round2(totalLoad - externalLoad),
      toFailure: set.tags?.includes('failure') ?? false,
    };
    if (best === null || candidate.value > best.value) best = candidate;
  }

  return best;
}
