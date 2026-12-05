import { loadSeed } from '../seed/load.js';

/** seed 里 equipment 含「自重」的动作 id —— 没写重量 ≠ 缺重量 */
let cached: Set<string> | null = null;

export function bodyweightExerciseIds(): Set<string> {
  cached ??= new Set(
    loadSeed()
      .exercises.filter((e) => e.equipment.includes('自重'))
      .map((e) => e.id),
  );
  return cached;
}

export function isBodyweightExercise(exerciseId: string | null): boolean {
  return exerciseId !== null && bodyweightExerciseIds().has(exerciseId);
}

/**
 * 自重动作的实际负荷系数。
 *
 * 引体 / 反手引体 / 双杠臂屈伸：整个体重都挂在杠上，1.0；
 * 俯卧撑：脚撑地，约 64% 体重经双手（Ebben et al., 2011，力台测量）。
 * 其余自重动作（弓步、臀桥、提踵等）受力分配因动作差异太大，暂按 0 处理，
 * 只算显式负重 —— 不猜。
 */
const BODYWEIGHT_LOAD_FACTORS: Record<string, number> = {
  push_up: 0.64,
  dip: 1,
  pull_up: 1,
  chin_up: 1,
};

export function bodyweightLoadFactor(exerciseId: string | null): number {
  return exerciseId === null ? 0 : (BODYWEIGHT_LOAD_FACTORS[exerciseId] ?? 0);
}