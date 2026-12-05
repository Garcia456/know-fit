import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Account, Profile } from '../api/types';
import {
  clearOnboardingPending,
  hasOnboardingPending,
  markOnboardingPending,
} from '../lib/onboarding';
import { OnboardingFlow } from './OnboardingFlow';

const user: Account = {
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
  default_rpe: null,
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
      return res(200, { user: { ...user, ...JSON.parse(String(init.body)) } });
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
    <OnboardingFlow user={user} onUserChange={onUserChange} onComplete={onComplete} />,
  );
  return { onComplete, onUserChange };
}

async function chooseBirthday() {
  await screen.findByRole('listbox', { name: '出生年份' });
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

    expect(screen.getByAltText('KnowFit')).toBeDefined();
    expect(screen.getByRole('listbox', { name: '出生年份' })).toBeDefined();
    expect(screen.queryByRole('dialog')).toBeNull();

    await chooseBirthday();
    expect(screen.queryByRole('dialog')).toBeNull();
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

  it('训练年限与三分化分别写入现有 profile 字段', async () => {
    const fetchMock = stubApi();
    renderFlow();

    await chooseBirthday();
    fireEvent.click(screen.getByRole('button', { name: '继续' }));
    await screen.findByText('训练多久了？');

    fireEvent.click(screen.getByRole('option', { name: '2 年' }));
    fireEvent.click(screen.getByRole('option', { name: '6 个月' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '继续' }));

    await screen.findByText('训练频率');
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/profile',
      expect.objectContaining({
        method: 'PUT',
        body: JSON.stringify({
          height_cm: null,
          weight_kg: null,
          goal: null,
          training_frequency: null,
          default_rpe: null,
          training_years: 2,
          training_months: 6,
        }),
      }),
    );

    fireEvent.click(screen.getByRole('option', { name: '三分化' }));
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
            training_frequency: '三分化',
            default_rpe: null,
            training_years: 2,
            training_months: 6,
          }),
        }),
      ),
    );
  });

  it('跳过可选项后完成，会清掉待 onboarding 标记', async () => {
    markOnboardingPending(user.id);
    stubApi();
    const { onComplete } = renderFlow();

    await chooseBirthday();
    fireEvent.click(screen.getByRole('button', { name: '继续' }));
    await screen.findByText('训练多久了？');
    fireEvent.click(screen.getByRole('button', { name: '跳过' }));
    await screen.findByText('训练频率');
    fireEvent.click(screen.getByRole('button', { name: '跳过' }));
    await screen.findByText('选一个头像');
    fireEvent.click(screen.getByRole('button', { name: '跳过' }));

    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(hasOnboardingPending(user.id)).toBe(false);
  });

  it('待 onboarding 标记按用户隔离', () => {
    markOnboardingPending('u-a');
    expect(hasOnboardingPending('u-a')).toBe(true);
    expect(hasOnboardingPending('u-b')).toBe(false);
    clearOnboardingPending('u-a');
    expect(hasOnboardingPending('u-a')).toBe(false);
  });
});
