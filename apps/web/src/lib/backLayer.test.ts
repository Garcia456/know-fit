import { renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useBackLayer } from './backLayer';

/**
 * 浮层返回层跑在真实的 `window.history` 上（jsdom 支持 pushState / back / popstate）。
 * 断言的是「历史栈里多没多一条」和「返回键是否把浮层关掉」，不是视觉。
 *
 * jsdom 的 `history.length` 只增不减，不能用「一直 back 到长度复原」来清场 ——
 * 那是一个同步死循环，会把 worker 撑爆（实测 OOM）。这里只复位 `history.state`，
 * 并让每个用例在结束时等到「手动关闭的退层」落地，避免延迟的 popstate 串到下一个用例。
 */

function layerOnTop(): boolean {
  const state = window.history.state as { knowfitLayer?: unknown } | null;
  return typeof state?.knowfitLayer === 'string';
}

/** 等退层定时器与 popstate 都跑完 */
async function settle() {
  await new Promise((resolve) => setTimeout(resolve, 20));
}

beforeEach(() => {
  window.history.replaceState({ idx: 0 }, '');
});

afterEach(async () => {
  await settle();
  window.history.replaceState({ idx: 0 }, '');
});

describe('useBackLayer', () => {
  it('打开时压一层，返回键退掉它并关闭浮层', async () => {
    const onDismiss = vi.fn();
    const { rerender } = renderHook(
      ({ open }: { open: boolean }) => useBackLayer(open, onDismiss),
      { initialProps: { open: false } },
    );

    rerender({ open: true });
    expect(layerOnTop()).toBe(true);
    // idx 必须跟着涨，否则 React Router 的 push / replace 记账会错位
    expect((window.history.state as { idx: number }).idx).toBe(1);

    window.history.back();
    // jsdom 的 popstate 是异步派发的，单等一拍会偶发抢跑
    await waitFor(() => expect(onDismiss).toHaveBeenCalledTimes(1));
  });

  it('手动关闭时把压入的那一层退掉，栈回到原样', async () => {
    const { rerender } = renderHook(
      ({ open }: { open: boolean }) => useBackLayer(open, () => undefined),
      { initialProps: { open: true } },
    );
    expect(layerOnTop()).toBe(true);

    // 真正关掉浮层：effect 依赖 open，清理只会在这里跑
    rerender({ open: false });
    // 退层「下一拍」才发生，popstate 也是异步的
    await waitFor(() => expect(layerOnTop()).toBe(false));
    expect((window.history.state as { idx: number }).idx).toBe(0);
  });

  it('上一层手动关闭的 back 晚到，不会把随后打开的新层顶掉', async () => {
    const stale = renderHook(
      ({ open }: { open: boolean }) => useBackLayer(open, () => undefined),
      { initialProps: { open: true } },
    );
    stale.rerender({ open: false });

    // 旧层的退层排在下一拍；在同一拍里打开新层，模拟快速衔接
    const dismissed = vi.fn();
    const next = renderHook(() => useBackLayer(true, dismissed));

    await settle();
    expect(dismissed).not.toHaveBeenCalled();
    expect(layerOnTop()).toBe(true);

    next.unmount();
    stale.unmount();
    await settle();
  });

  it('多层叠加时只有栈顶那层响应返回', async () => {
    const outer = vi.fn();
    const inner = vi.fn();
    const outerHook = renderHook(() => useBackLayer(true, outer));
    const innerHook = renderHook(() => useBackLayer(true, inner));

    window.history.back();
    await waitFor(() => expect(inner).toHaveBeenCalledTimes(1));
    expect(outer).not.toHaveBeenCalled();

    window.history.back();
    await waitFor(() => expect(outer).toHaveBeenCalledTimes(1));

    outerHook.unmount();
    innerHook.unmount();
  });
});
