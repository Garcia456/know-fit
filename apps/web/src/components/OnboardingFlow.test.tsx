import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Account, Profile } from '../api/types';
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

const emptyProfile: Profile = {
  height_cm: null,
  weight_kg: null,
  weight_date: null,
  goal: null,
  training_frequency: null,
  training_years: null,
  training_months: null,
  updated_at: '2026-11-29T00:00:00.000Z',
};

function res(status: number, body: unknown) {
  return Promise.resolve({ ok: status < 400, status, json: async () => body });
}

function stubApi() {
  const fetchMock = vi.fn((url: string, init?: RequestInit) => {
    if (url === '/api/profile' && (!init?.method || init.method === 'GET')) {
      return res(200, emptyProfile);
    }
    if (url === '/api/account' && init?.method === 'PATCH') {
      return res(200, { user: { ...baseUser, ...JSON.parse(String(init.body)) } });
    }
    if (url === '/api/profile' && init?.method === 'PUT') {
      return res(200, { ...emptyProfile, ...JSON.parse(String(init.body)) });
    }
    return res(200, {});
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function renderFlow(onComplete = vi.fn()) {
  const onUserChange = vi.fn();
  render(
    <OnboardingFlow user={baseUser} onUserChange={onUserChange} onComplete={onComplete} />,
  );
  return { onComplete, onUserChange };
}

function chooseBirthday() {
  fireEvent.click(screen.getByRole('option', { name: '2000年' }));
  fireEvent.click(screen.getByRole('option', { name: '1月' }));
  fireEvent.click(screen.getByRole('option', { name: '1日' }));
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe('新用户 onboarding', () => {
  it('生日直接在引导页选择，保存后进入训练年限页', async () => {
    const fetchMock = stubApi();
    const { onUserChange } = renderFlow();

    expect(screen.getByRole('listbox', { name: '出生年份' })).toBeDefined();
    expect(screen.queryByRole('dialog')).toBeNull();
    chooseBirthday();
    fireEvent.click(screen.getByRole('button', { name: '继续' }));

    expect(await screen.findByText('训练多久了？')).toBeDefined();
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/account',
      expect.objectContaining({
        method: 'PATCH',
        body: JSON.stringify({
          nickname: '新人',
          birthday: '2000-01-01',
          gender: null,
          bio: null,
        }),
      }),
    );
    expect(onUserChange).toHaveBeenCalled();
  });

  it('训练年限写入现有 profile 字段', async () => {
    const fetchMock = stubApi();
    renderFlow();

    chooseBirthday();
    fireEvent.click(screen.getByRole('button', { name: '继续' }));
    await screen.findByText('训练多久了？');

    fireEvent.click(screen.getByRole('option', { name: '2 年' }));
    fireEvent.click(screen.getByRole('option', { name: '6 个月' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '继续' }));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/profile',
        expect.objectContaining({
          method: 'PUT',
          body: JSON.stringify({
            height_cm: null,
            weight_kg: null,
            goal: null,
            training_frequency: null,
            training_years: 2,
            training_months: 6,
          }),
        }),
      ),
    );
  });

  it('跳过可选项后完成，会清掉待 onboarding 标记', async () => {
    markOnboardingPending(baseUser.id);
    stubApi();
    const { onComplete } = renderFlow();

    chooseBirthday();
    fireEvent.click(screen.getByRole('button', { name: '继续' }));
    await screen.findByText('训练多久了？');
    fireEvent.click(screen.getByRole('button', { name: '跳过' }));

    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(hasOnboardingPending(baseUser.id)).toBe(false);
  });
});
