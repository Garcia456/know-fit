import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { toDateKey } from '../lib/calendar';
import { BackfillPromptView } from './BackfillPrompt';

function yesterdayKey(): string {
  const d = new Date();
  d.setDate(d.getDate() - 1);
  return toDateKey(d);
}

afterEach(cleanup);

describe('BackfillPromptView', () => {
  it('gap：问休息还是忘记记录，只给两个动作', () => {
    const onAction = vi.fn();
    render(
      <BackfillPromptView
        prompt={{
          nudge_id: 'n1',
          pending_id: 'p1',
          target_date: yesterdayKey(),
          split_label: null,
          source: 'gap',
          message_code: 'gap',
        }}
        onAction={onAction}
      />,
    );

    expect(
      screen.getByText('昨天没有训练记录。是休息还是忘记记录了？'),
    ).toBeDefined();
    expect(screen.queryByRole('button', { name: '先不用' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '忘记了，现在补上' }));
    expect(onAction).toHaveBeenCalledWith('补记');
    fireEvent.click(screen.getByRole('button', { name: '休息' }));
    expect(onAction).toHaveBeenCalledWith('休息');
  });

  it('mentioned：带部位与日期，主按钮仍可直接补上', () => {
    const onAction = vi.fn();
    render(
      <BackfillPromptView
        prompt={{
          nudge_id: 'n2',
          pending_id: 'p2',
          target_date: yesterdayKey(),
          split_label: '胸',
          source: 'mentioned',
          message_code: 'mentioned',
        }}
        onAction={onAction}
      />,
    );

    expect(screen.getByText('你昨天提到练了胸，但还没有记录。现在补上吗？')).toBeDefined();
    fireEvent.click(screen.getByRole('button', { name: '现在补上' }));
    expect(onAction).toHaveBeenCalledWith('补记');
    fireEvent.click(screen.getByRole('button', { name: '休息' }));
    expect(onAction).toHaveBeenCalledWith('休息');
  });
});
