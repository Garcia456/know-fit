import type { BackfillPrompt } from '../api/types';
import { formatRelativeDay } from '../lib/format';
import { ChevronRightIcon, PencilIcon } from './Icons';

interface Props {
  prompt: BackfillPrompt;
  busy?: boolean;
  onAction: (action: '补记' | '休息' | '忽略') => void;
}

/** 记录完今天后，卡片下的「补昨天」提示。 */
export function BackfillPromptView({ prompt, busy = false, onAction }: Props) {
  const day = formatRelativeDay(prompt.target_date);
  const mentioned = prompt.source === 'mentioned' && prompt.split_label;
  const primaryLabel = mentioned ? '现在补上' : '忘记了，现在补上';

  return (
    <section className="backfill" aria-label="补记提示">
      <p className="backfill__text">
        {mentioned
          ? `你${day}提到练了${prompt.split_label}，但还没有记录。现在补上吗？`
          : `${day}没有训练记录。是休息还是忘记记录了？`}
      </p>
      <div className="backfill__actions">
        <button
          type="button"
          className="backfill__action backfill__action--primary"
          disabled={busy}
          onClick={() => onAction('补记')}
        >
          <PencilIcon size={16} />
          <span className="backfill__action-label">{primaryLabel}</span>
          <ChevronRightIcon size={15} />
        </button>
        <button
          type="button"
          className="backfill__action backfill__action--secondary"
          disabled={busy}
          onClick={() => onAction('休息')}
        >
          <span>休息</span>
        </button>
      </div>
    </section>
  );
}
