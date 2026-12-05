import { describe, expect, it } from 'vitest';
import {
  MAX_E1RM_REPS,
  bestE1rm,
  brzycki,
  effectiveLoad,
  epley,
  estimate1RM,
  usableForE1rm,
} from './e1rm.js';
import type { VolumeSet } from './volume.js';

const set = (overrides: Partial<VolumeSet> = {}): VolumeSet => ({
  weight_kg: 70,
  reps: 8,
  set_type: 'working',
  is_inferred: false,
  ...overrides,
});

describe('e1RM：Epley + Brzycki 均值', () => {
  it('Epley / Brzycki 在 1–10 次内差异很小，10 次重合', () => {
    expect(epley(100, 1)).toBe(100);
    expect(epley(70, 8)).toBeCloseTo(88.67, 2);
    expect(epley(60, 10)).toBeCloseTo(80, 2);

    expect(brzycki(100, 1)).toBe(100);
    expect(brzycki(70, 8)).toBeCloseTo(86.9, 2);
    expect(brzycki(60, 10)).toBeCloseTo(80, 2);
  });

  it('取两个公式的均值，并保留区间；1 次直接取重量', () => {
    expect(estimate1RM(100, 1)).toEqual({ value: 100, low: 100, high: 100 });
    const eight = estimate1RM(70, 8)!;
    expect(eight.value).toBeCloseTo(87.78, 2);
    expect(eight.low).toBeCloseTo(86.9, 2);
    expect(eight.high).toBeCloseTo(88.67, 2);
    expect(estimate1RM(60, 10)?.value).toBe(80);
  });

  it('超过 10 次、非正重量、非整数次数不计算', () => {
    expect(MAX_E1RM_REPS).toBe(10);
    expect(estimate1RM(70, 11)).toBeNull();
    expect(estimate1RM(0, 5)).toBeNull();
    expect(estimate1RM(-10, 5)).toBeNull();
    expect(estimate1RM(70, 5.5)).toBeNull();
  });
});

describe('e1RM：哪些组能算', () => {
  it('只取正式、非推测、1–10 次的组', () => {
    expect(usableForE1rm(set())).toBe(true);
    expect(usableForE1rm(set({ set_type: 'warmup' }))).toBe(false);
    expect(usableForE1rm(set({ is_inferred: true }))).toBe(false);
    expect(usableForE1rm(set({ reps: null }))).toBe(false);
    expect(usableForE1rm(set({ reps: 0 }))).toBe(false);
    expect(usableForE1rm(set({ reps: 11 }))).toBe(false);
  });

  it('外部负重和自身体重都算总负荷', () => {
    expect(effectiveLoad(set({ weight_kg: 80, bodyweight_kg: null }), 0)).toBe(80);
    // 引体：75kg 体重 + 10kg 负重
    expect(effectiveLoad(set({ weight_kg: 10, bodyweight_kg: 75 }), 1)).toBe(85);
    // 俯卧撑：只算 64% 体重
    expect(effectiveLoad(set({ weight_kg: null, bodyweight_kg: 75 }), 0.64)).toBe(48);
  });

  it('自重动作没有外部负重也能算；非自重动作仍需外部负重', () => {
    expect(usableForE1rm(set({ weight_kg: null, bodyweight_kg: 75 }), { bodyweightFactor: 1 })).toBe(true);
    expect(usableForE1rm(set({ weight_kg: null, bodyweight_kg: 75 }), { bodyweightFactor: 0 })).toBe(false);
  });
});

describe('e1RM：每次训练取最佳单组', () => {
  it('多组取最大 e1RM；没有可用组返回 null', () => {
    const sets = [
      set({ weight_kg: 70, reps: 8 }),
      set({ weight_kg: 72.5, reps: 8 }),
      set({ weight_kg: 100, reps: 1 }),
      set({ weight_kg: 200, reps: 20 }),
      set({ weight_kg: 999, reps: 5, set_type: 'warmup' }),
    ];
    const best = bestE1rm(sets)!;
    expect(best.value).toBe(100);
    expect(best.reps).toBe(1);
    expect(best.toFailure).toBe(false);
    expect(bestE1rm([set({ weight_kg: null })])).toBeNull();
  });

  it('引体向上按体重 + 负重计算总负荷', () => {
    const best = bestE1rm(
      [
        set({
          weight_kg: 10,
          bodyweight_kg: 75,
          reps: 5,
          tags: ['failure'],
        }),
      ],
      { bodyweightFactor: 1 },
    )!;
    expect(best.totalLoad).toBe(85);
    expect(best.externalLoad).toBe(10);
    expect(best.bodyweightLoad).toBe(75);
    expect(best.value).toBeCloseTo(97.4, 1);
    expect(best.toFailure).toBe(true);
  });

  it('俯卧撑按 64% 体重计算', () => {
    const best = bestE1rm(
      [set({ weight_kg: null, bodyweight_kg: 75, reps: 10 })],
      { bodyweightFactor: 0.64 },
    )!;
    expect(best.totalLoad).toBe(48);
    expect(best.value).toBe(64);
  });
});

describe('e1RM：RPE 偏好补齐离力竭次数', () => {
  it('RPE 8 → 有效次数 +2；力竭组不补', () => {
    const relaxed = bestE1rm([set({ weight_kg: 80, reps: 5 })], { assumedRpe: 8 })!;
    expect(relaxed.reps).toBe(5);
    expect(relaxed.assumedRir).toBe(2);
    expect(relaxed.effectiveReps).toBe(7);
    expect(relaxed.value).toBeGreaterThan(91.67);
    expect(relaxed.value).toBeCloseTo(97.33, 1);

    const failure = bestE1rm([set({ weight_kg: 80, reps: 5, tags: ['failure'] })], {
      assumedRpe: 8,
    })!;
    expect(failure.assumedRir).toBeNull();
    expect(failure.effectiveReps).toBe(5);
    expect(failure.value).toBeCloseTo(91.67, 1);
  });

  it('没设偏好时按原次数；补出来的有效次数超过 10 次不采用', () => {
    const noPref = bestE1rm([set({ weight_kg: 60, reps: 5 })])!;
    expect(noPref.assumedRir).toBeNull();
    expect(noPref.effectiveReps).toBe(5);

    expect(bestE1rm([set({ weight_kg: 60, reps: 10 })], { assumedRpe: 8 })).toBeNull();
  });

  it('超出 7–10 的偏好不补', () => {
    expect(bestE1rm([set({ weight_kg: 60, reps: 5 })], { assumedRpe: 6 })!.assumedRir).toBeNull();
    expect(bestE1rm([set({ weight_kg: 60, reps: 5 })], { assumedRpe: 11 })!.assumedRir).toBeNull();
  });
});
