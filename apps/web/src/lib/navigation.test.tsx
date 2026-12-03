import { cleanup, render, screen, fireEvent } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router';
import { afterEach, describe, expect, it } from 'vitest';
import { useGoUp } from './navigation';

/**
 * 二级页「返回」的判定：内存路由不往 `window.history` 写 idx，
 * 所以这里直接构造 `window.history.state`，模拟浏览器里真实栈的位置。
 */

function Probe({ fallback }: { fallback: string }) {
  const location = useLocation();
  const goUp = useGoUp(fallback);
  return (
    <>
      <button type="button" onClick={goUp}>
        返回
      </button>
      <span data-testid="path">{`${location.pathname}${location.search}`}</span>
    </>
  );
}

function renderAt(entry: string) {
  render(
    <MemoryRouter initialEntries={[entry]}>
      <Probe fallback="/profile" />
    </MemoryRouter>,
  );
}

afterEach(() => {
  cleanup();
  window.history.replaceState(null, '');
});

describe('useGoUp', () => {
  it('栈里只有首条（深链进入）：replace 到上级，不新增条目', () => {
    window.history.replaceState({ idx: 0 }, '');
    renderAt('/settings');
    fireEvent.click(screen.getByRole('button', { name: '返回' }));
    expect(screen.getByTestId('path').textContent).toBe('/profile');
    // replace 不改栈序号：仍然是首条，再按返回就离开站点
    expect(window.history.state.idx).toBe(0);
  });

  it('栈里有上一条：真退一格，而不是再 push 一个上级', () => {
    window.history.replaceState({ idx: 1 }, '');
    render(
      <MemoryRouter initialEntries={['/elsewhere', '/settings']} initialIndex={1}>
        <Probe fallback="/profile" />
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByRole('button', { name: '返回' }));
    // 落到内存路由里的上一条，而不是 fallback：证明走的是 navigate(-1)
    expect(screen.getByTestId('path').textContent).not.toBe('/profile');
  });
});
