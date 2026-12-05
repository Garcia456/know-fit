import { render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuthProvider, useAuth } from './AuthContext';

function Probe() {
  const { status, user } = useAuth();
  return <p>{`${status}:${user?.id ?? 'none'}`}</p>;
}

function jsonResponse(status: number, body: unknown) {
  return Promise.resolve({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    headers: { getSetCookie: () => [] },
  } as unknown as Response);
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('AuthProvider 启动探活', () => {
  it('API 还没起来时重试，不把网络错误误判成未登录', async () => {
    let calls = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(() => {
        calls += 1;
        if (calls === 1) return Promise.reject(new TypeError('Failed to fetch'));
        return jsonResponse(200, { user: { id: 'u1' } });
      }),
    );

    render(
      <AuthProvider>
        <Probe />
      </AuthProvider>,
    );

    await waitFor(() => expect(screen.getByText('authenticated:u1')).toBeDefined(), {
      timeout: 2500,
    });
    expect(calls).toBe(2);
  });

  it('401 立即记为未登录，不重试', async () => {
    const fetchMock = vi.fn(() => jsonResponse(401, { error: '请先登录' }));
    vi.stubGlobal('fetch', fetchMock);

    render(
      <AuthProvider>
        <Probe />
      </AuthProvider>,
    );

    await waitFor(() => expect(screen.getByText('anonymous:none')).toBeDefined());
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
