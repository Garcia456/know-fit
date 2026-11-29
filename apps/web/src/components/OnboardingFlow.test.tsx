import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Account } from '../api/types';
import { hasOnboardingPending, markOnboardingPending } from '../lib/onboarding';
import { OnboardingFlow } from './OnboardingFlow';

const baseUser: Account = {
  id: 'u-new',
  email: 'new@example.com',
  nickname: '新人',
  birthday: null,
  gender: null,
  bio: null,
  avatar: null,
  age: null,
  created_at: '2026-11-29T00:00:00.000Z',
  invite_unlocked: false,
  email_verified: true,
  free_turns_used: 0,
  free_turns_limit: 20,
};

function res(status: number, body: unknown) {
  return Promise.resolve({ ok: status < 400, status, json: async () => body });
}

function renderFlow(user: Account, onComplete = vi.fn()) {
  const onUserChange = vi.fn();
  render(
    <OnboardingFlow user={user} onUserChange={onUserChange} onComplete={onComplete} />,
  );
  return { onComplete, onUserChange };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe('新用户 onboarding 基础流程', () => {
  it('生日直接在引导页选择，不再打开二级弹窗', async () => {
    const user = { ...baseUser, birthday: null };
    const fetchMock = vi.fn(() =>
      res(200, { user: { ...user, birthday: '1999-03-07' } }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const { onComplete } = renderFlow(user);

    expect(screen.getByRole('listbox', { name: '出生年份' })).toBeDefined();
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.click(screen.getByRole('option', { name: '1999年' }));
    fireEvent.click(screen.getByRole('option', { name: '3月' }));
    fireEvent.click(screen.getByRole('option', { name: '7日' }));
    fireEvent.click(screen.getByRole('button', { name: '继续' }));

    await waitFor(() => expect(onComplete).toHaveBeenCalledTimes(1));
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/account',
      expect.objectContaining({
        body: JSON.stringify({
          nickname: '新人',
          birthday: '1999-03-07',
          gender: null,
          bio: null,
        }),
      }),
    );
  });

  it('保存生日后清除待填写标记', async () => {
    const user = { ...baseUser, birthday: '2000-01-01' };
    markOnboardingPending(user.id);
    const fetchMock = vi.fn(() =>
      res(200, { user: { ...user, birthday: '2000-01-01' } }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const { onComplete, onUserChange } = renderFlow(user);

    fireEvent.click(screen.getByRole('button', { name: '继续' }));

    await waitFor(() => expect(onComplete).toHaveBeenCalledTimes(1));
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/account',
      expect.objectContaining({ method: 'PATCH' }),
    );
    expect(onUserChange).toHaveBeenCalled();
    expect(hasOnboardingPending(user.id)).toBe(false);
  });
});
