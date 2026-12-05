import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ThinkingDots } from './ThinkingDots';

let nextFrame: FrameRequestCallback | null = null;

beforeEach(() => {
  nextFrame = null;
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    nextFrame = callback;
    return 1;
  });
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
});

afterEach(() => {
  cleanup();
  nextFrame = null;
  vi.unstubAllGlobals();
});

function renderAt(startTime: number, checkTime: number) {
  const { container, unmount } = render(<ThinkingDots />);
  const svg = container.querySelector('svg');
  act(() => nextFrame?.(startTime));
  act(() => nextFrame?.(checkTime));
  return { svg, unmount };
}

describe('ThinkingDots', () => {
  it('前 3 秒只走头部动作，3 秒后切回完整点阵动画', () => {
    const early = renderAt(100, 1_100);
    expect(early.svg?.getAttribute('data-motion-phase')).toBe('head');
    early.unmount();

    const late = renderAt(100, 3_150);
    expect(late.svg?.getAttribute('data-motion-phase')).toBe('dots');
  });

  it('减少动态效果时停在静态帧', () => {
    const matchMedia = vi.fn().mockReturnValue({
      matches: true,
      media: '(prefers-reduced-motion: reduce)',
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });
    vi.stubGlobal('matchMedia', matchMedia);

    const { container } = render(<ThinkingDots />);
    expect(container.querySelector('svg')?.getAttribute('data-motion-phase')).toBe('still');
  });
});