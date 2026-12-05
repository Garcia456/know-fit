import type { AssessmentSignal, AssessmentVerdict, Verdict } from '../api/types';
import { formatDeltaPct, formatKg, formatNumber, formatSignedKg } from './format';

export function isAssessmentVerdict(verdict: Verdict): verdict is AssessmentVerdict {
  return 'version' in verdict && verdict.version === 2;
}

function pctText(deltaPct: number): string {
  return formatDeltaPct(Math.abs(deltaPct)).replace('+', '');
}

function signalSentence(signal: AssessmentSignal): string {
  const label = signal.scope.label?.trim() || '这次';

  if (signal.metric === 'e1rm') {
    const current = `${label}估算 e1RM ${formatKg(signal.current ?? 0)}`;
    if (signal.baseline === null || signal.delta_pct === null) {
      return `${current}，还没有可比的上一回`;
    }
    if (signal.delta_pct === 0) return `${current}，与上次持平`;
    return `${current}，比上次${signal.delta_pct > 0 ? '高' : '低'} ${pctText(signal.delta_pct)}`;
  }

  if (signal.metric === 'weekly_sets') {
    const current = `这周${label}累计 ${formatNumber(signal.current ?? 0)} 加权组`;
    if (signal.baseline === null || signal.delta_pct === null) {
      return `${current}，过去 4 周还没有可比数据`;
    }
    if (signal.delta_pct === 0) return `${current}，与过去 4 周平均持平`;
    return `${current}，比过去 4 周平均${signal.delta_pct > 0 ? '多' : '少'} ${pctText(signal.delta_pct)}`;
  }

  if (signal.metric === 'hard_sets') {
    const current = `${label} ${formatNumber(signal.current ?? 0)} 个有效组`;
    if (signal.baseline === null || signal.delta_pct === null) {
      return `${current}，还没有同 split 的上一回`;
    }
    if (signal.delta_pct === 0) return `${current}，与上次持平`;
    return `${current}，比上次${signal.delta_pct > 0 ? '多' : '少'} ${pctText(signal.delta_pct)}`;
  }

  if (signal.metric === 'relative_strength') {
    const current = `${label}相对力量 ${(signal.current ?? 0).toFixed(2)}×体重`;
    if (signal.baseline === null || signal.delta_pct === null) {
      return `${current}，还没有可比的上一回`;
    }
    if (signal.delta_pct === 0) return `${current}，与上次持平`;
    return `${current}，比上次${signal.delta_pct > 0 ? '高' : '低'} ${pctText(signal.delta_pct)}`;
  }

  if (signal.metric === 'tonnage') {
    const current = `${label}总容量 ${formatKg(signal.current ?? 0)}`;
    if (signal.delta_pct === null) return current;
    return `${current}，比上次${signal.delta_pct > 0 ? '高' : '低'} ${pctText(signal.delta_pct)}`;
  }

  return `${label} ${formatNumber(signal.current ?? 0)}`;
}

/** 判定句由展示层拼 —— 后端只给数，不让模型改写措辞 */
export function verdictSentence(verdict: Verdict): string {
  if (isAssessmentVerdict(verdict)) {
    const headline = verdict.signals[verdict.headline_signal];
    return headline ? signalSentence(headline) : `本次 ${verdict.coverage.working_sets} 个有效组`;
  }

  const scope = verdict.scope.split_label ?? '这次';
  const current = `${scope}容量 ${formatKg(verdict.current)}`;
  if (verdict.baseline === null || verdict.delta_pct === null) {
    return `${current}，第一次记录这个部位，暂无对比`;
  }
  if (verdict.delta_pct === 0) return `${current}，与上次持平`;
  return `${current}，比上次${verdict.delta_pct > 0 ? '高' : '低'} ${pctText(verdict.delta_pct)}`;
}

/** 体重差值的短句 */
export function weightDeltaSentence(deltaKg: number): string {
  return `较首点 ${formatSignedKg(deltaKg)}`;
}
