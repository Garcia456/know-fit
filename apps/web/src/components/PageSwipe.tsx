import { useEffect, useRef, type ReactNode } from 'react';
import { useLocation, useNavigate } from 'react-router';
import {
  isSubpage,
  pageIndexOf,
  decideSwipe,
  swipeVelocity,
  PAGE_ORDER,
  SWIPE_INTENT_PX,
  type SwipeSample,
} from '../lib/swipe';

interface Gesture {
  startX: number;
  startY: number;
  axis: 'x' | 'y' | null;
  ignored: boolean;
  lastX: number;
  samples: SwipeSample[];
}

const IGNORE = '[data-swipe-ignore], input, textarea, select, [contenteditable="true"]';

/**
 * 四页左右滑；起点在日历、横向图表、输入框时不抢手势。
 *
 * 横向手势只做识别，不跟手位移页面 —— 页面跟手拖动再回弹，
 * 在任何幅度下都会被看成「界面自己挪了一下」。松手判定通过才换页，
 * 新页由 CSS 的 page-in 交代；没通过就什么都不动。
 */
export function PageSwipe({ children }: { children: ReactNode }) {
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const index = pageIndexOf(pathname);
  const subpage = isSubpage(pathname);
  const hostRef = useRef<HTMLDivElement>(null);
  const gesture = useRef<Gesture | null>(null);

  useEffect(() => {
    const host = hostRef.current;
    // 二级页不做左右翻页
    if (!host || index < 0 || subpage) return;

    function onStart(e: TouchEvent) {
      const touch = e.touches[0];
      if (!touch) return;
      const now = performance.now();
      gesture.current = {
        startX: touch.clientX,
        startY: touch.clientY,
        axis: null,
        ignored: Boolean((e.target as Element | null)?.closest?.(IGNORE)),
        lastX: touch.clientX,
        samples: [{ x: touch.clientX, t: now }],
      };
    }

    function onMove(e: TouchEvent) {
      const g = gesture.current;
      const touch = e.touches[0];
      if (!g || !touch) return;

      const dx = touch.clientX - g.startX;
      const dy = touch.clientY - g.startY;

      // 方向没定之前先不动。等横向明确越过意图距离再锁 x ——
      // 10px 的斜向移动就把轴锁成横向，会吞掉后面的纵向滚动。
      if (g.axis === null) {
        if (Math.abs(dx) < 12 && Math.abs(dy) < 12) return;
        if (Math.abs(dx) >= SWIPE_INTENT_PX && Math.abs(dx) > Math.abs(dy) * 1.3) {
          g.axis = 'x';
        } else if (Math.abs(dy) >= 12 && Math.abs(dy) >= Math.abs(dx)) {
          g.axis = 'y';
        } else {
          return;
        }
      }
      if (g.axis !== 'x' || g.ignored) return;

      // 横滑已经确定由翻页接管：挡掉浏览器可能的内容横向滚动
      if (e.cancelable) e.preventDefault();

      const now = performance.now();
      g.samples.push({ x: touch.clientX, t: now });
      // 只留最近 120ms 的采样，松手速度不受更早的拖动影响
      g.samples = g.samples.filter((sample) => now - sample.t <= 120);
      g.lastX = touch.clientX;
    }

    function onEnd() {
      const g = gesture.current;
      gesture.current = null;
      if (!g) return;
      if (g.ignored || g.axis !== 'x') return;

      // 用原始位移判定，不用视觉位移
      const step = decideSwipe({
        dx: g.lastX - g.startX,
        dy: 0,
        vx: swipeVelocity(g.samples, performance.now()),
      });
      const target = step === 0 ? undefined : PAGE_ORDER[index + step];
      // 左右滑与点 tab 是同一种「顶层互换」：replace 不堆历史（ADR-073 D1）
      if (target) navigate(target, { replace: true });
    }

    host.addEventListener('touchstart', onStart, { passive: true });
    host.addEventListener('touchmove', onMove, { passive: false });
    host.addEventListener('touchend', onEnd);
    host.addEventListener('touchcancel', onEnd);
    return () => {
      host.removeEventListener('touchstart', onStart);
      host.removeEventListener('touchmove', onMove);
      host.removeEventListener('touchend', onEnd);
      host.removeEventListener('touchcancel', onEnd);
    };
  }, [index, subpage, navigate]);

  return (
    <div ref={hostRef} className="page-swipe">
      {children}
    </div>
  );
}
