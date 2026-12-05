import type { AssessmentCard, AssessmentSignal, AssessmentVerdict, Citation } from '../api/types';
import { numberClaims } from '../lib/citations';
import { formatCitationTs, formatNumber } from '../lib/format';
import { isAssessmentVerdict, verdictSentence } from '../lib/verdict';
import { ChartIcon, ChevronRightIcon, InfoIcon, LinkIcon } from './Icons';

function statusText(signal: AssessmentSignal): string {
  if (signal.status === 'insufficient') return '暂无基线';
  if (signal.metric === 'e1rm') {
    return signal.status === 'below' ? '下降' : signal.status === 'above' ? '上涨' : '持平';
  }
  if (signal.metric === 'relative_strength') {
    return signal.status === 'below' ? '下降' : signal.status === 'above' ? '上升' : '持平';
  }
  if (signal.metric === 'weekly_sets') {
    return signal.status === 'below'
      ? '低于 4 周均值'
      : signal.status === 'above'
        ? '高于 4 周均值'
        : '接近 4 周均值';
  }
  return signal.status === 'below' ? '偏少' : signal.status === 'above' ? '偏多' : '持平';
}

function signalValue(signal: AssessmentSignal): string {
  const current = formatNumber(signal.current ?? 0);
  if (signal.metric === 'e1rm' || signal.metric === 'tonnage' || signal.metric === 'bodyweight') {
    return `${current} kg`;
  }
  if (signal.metric === 'relative_strength') return `${(signal.current ?? 0).toFixed(2)}×`;
  if (signal.metric === 'adherence') return `${current} 次`;
  if (signal.metric === 'pr') return `${current} kg`;
  if (signal.metric === 'weekly_sets') return `${current} 加权组`;
  return `${current} 组`;
}

function AssessmentSignals({ verdict }: { verdict: AssessmentVerdict }) {
  const { coverage } = verdict;
  const coverageNotes = [
    `基于 ${coverage.working_sets} 个正式组`,
    coverage.inferred_sets > 0 ? `${coverage.inferred_sets} 组为系统推测` : null,
    coverage.unclassified_sets > 0 ? `${coverage.unclassified_sets} 组未识别` : null,
    coverage.missing.includes('split_label') ? '本次没有标 split' : null,
  ].filter((note): note is string => note !== null);

  return (
    <>
      <ul className="signal-list" aria-label="评估信号">
        {verdict.signals.map((signal, i) => (
          <li
            key={`${signal.metric}-${signal.scope.id ?? i}`}
            className={`signal-row${i === verdict.headline_signal ? ' is-headline' : ''}`}
          >
            <span className="signal-label">{signal.scope.label ?? signal.metric}</span>
            <span className="signal-value">{signalValue(signal)}</span>
            <span className={`signal-status signal-status--${signal.status}`}>
              {statusText(signal)}
            </span>
          </li>
        ))}
      </ul>
      <p className="signal-coverage">{coverageNotes.join(' · ')}</p>
    </>
  );
}

/** 评估卡：有源 / 无源靠标签 + 结构区分，不只靠颜色。 */
export function AssessmentCardView({ card }: { card: AssessmentCard }) {
  const claims = numberClaims(card.advice_claims, card.citations);
  const v2 = isAssessmentVerdict(card.verdict) ? card.verdict : null;

  return (
    <article className="card" aria-label="评估结果">
      <div className="card-hd">
        <ChartIcon />
        <h3>评估</h3>
        <span className={card.has_source ? 'tag' : 'tag tag--dashed'}>
          {card.has_source ? '有来源' : '无来源'}
        </span>
      </div>

      <div className="verdict">
        <p>{verdictSentence(card.verdict)}</p>
        <span>判定由确定性代码算出，不经模型改写</span>
      </div>

      {v2 ? <AssessmentSignals verdict={v2} /> : null}

      {claims.length > 0 ? (
        <ol className="advice">
          {claims.map((item, i) => {
            const citation =
              item.basis === 'source' && item.number
                ? card.citations[item.number - 1]
                : undefined;
            return (
              <li key={`${i}-${item.claim}`}>
                <span className="num">{i + 1}</span>
                <div className="adv-body">
                  <p className="adv">{item.claim}</p>
                  {citation ? (
                    <SourceBlock citation={citation} />
                  ) : item.basis === 'source' && card.has_source ? (
                    <div className="nosrc">
                      <InfoIcon />
                      <p>这条建议的出处没对上引用列表 —— 按通用知识看</p>
                    </div>
                  ) : (
                    <div className="nosrc">
                      <InfoIcon />
                      <p>这条没有找到对应的博主内容 —— 由 AI 通用知识生成</p>
                    </div>
                  )}
                </div>
              </li>
            );
          })}
        </ol>
      ) : (
        <p className="adv">{card.advice}</p>
      )}

      <p className="foot-note">
        {card.no_source_notice ??
          '判定来自你的数据；建议基于检索到的博主内容，可点回原片自己判断。'}
      </p>
    </article>
  );
}

export function SourceBlock({ citation }: { citation: Citation }) {
  // 不足 1 秒的起点没有定位意义，整块时间标签不渲染
  const ts = formatCitationTs(citation.start_ts);
  return (
    <div className="src">
      <div className="src-top">
        <LinkIcon />
        <span className="who">{citation.creator}</span>
        <span className="dot">·</span>
        <span className="vt">{citation.title}</span>
      </div>
      <div className="src-bot">
        {ts ? <span className="ts">{ts}</span> : null}
        <a
          className="go"
          href={citation.url}
          target="_blank"
          rel="noreferrer"
          aria-label={ts ? `看原片 ${ts}` : '看原片'}
        >
          看原片
          <ChevronRightIcon size={13} />
        </a>
      </div>
    </div>
  );
}