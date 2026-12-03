import { useEffect, useRef } from 'react';

/**
 * 浮层（抽屉 / 弹窗 / 底部滚轮）接管返回键。
 *
 * 浮层打开时往会话历史里压一条**同 URL** 的标记记录；用户按返回键时先退掉这一层并关闭浮层，
 * 页面本身不动。手动关闭（遮罩 / 关闭钮 / 确认）时把这一层一并退掉，不在栈里留空档。
 * 多层叠加天然按 LIFO：只有栈顶那一层响应返回。
 *
 * 为什么要自己写这一层：
 * - 浏览器不允许拦截返回键，唯一能让「返回」先关浮层的办法是让它退掉一条我们自己压的记录；
 * - 不压层的话，手机上抽屉 / 滚轮打开时按返回会直接离开页面（比不处理更糟）。
 *
 * 实现上的坑（都踩过）：
 * 1. 压层时 `history.state` 必须**同时把 `idx` 加一**，不能只写自己的标记。React Router 靠
 *    `state.idx` 记账，state 被覆盖后会与真实栈位置错位（表现为关掉浮层后 `navigate(-1)` 走错格）。
 * 2. `history.back()` 是异步的，且 React StrictMode 会把 effect 跑两遍
 *    （setup → cleanup → setup）。清理时不能立刻退层，否则第二轮 setup 压进去的记录会被第一轮
 *    的 back() 退掉。这里把退层放到下一拍，并在同一实例重新 setup 时取消。
 * 3. 手动关闭时我们自己发起的 `back()` 也会派发 `popstate`，且可能在新浮层压栈之后才落地
 *    —— 不处理的话，新浮层会把这次往回误当成用户按了返回。发起退层时把该层记进 `popping`，
 *    落点命中它就忽略这一次（见下）。
 * 4. 用户按返回时，`popstate` 的 state 是**退层后**那条记录的层号：
 *    落点是自己 → 退掉的是上面那层，不动；落点是别的层或基座 → 自己的记录被退掉了，
 *    且自己又在栈顶 → 关闭浮层。
 * 5. 返回键触发的 `popstate` 常在浮层 unmount 之后才拆监听，实例上记一笔
 *    「这次退层是返回键干的」，清理阶段据此不再 back()。
 */

/**
 * 已压入、尚未退层的浮层，按打开顺序排列；最后一个是栈顶。
 *
 * 只看 `stack` 而不看 `history.state`：浏览器按返回时先派发 `popstate`，之后路由才更新，
 * 等 React 重渲染时 `history.state` 早已是退层后的值，拿它判断「栈顶是不是我」会判错。
 */
const stack: string[] = [];
/**
 * 已经手动关闭、`back()` 还在路上的层。
 *
 * `history.back()` 是异步的：如果期间新浮层已经压栈，这次往回会落到「刚关掉那层」的记录上，
 * 新浮层会把它误当成用户按了返回。落点在这个集合里就说明是自己造成的，忽略。
 */
const popping = new Set<string>();
// 层号用随机串：模块被重新加载、页面刷新后，历史里可能残留上一次的层号，
// 自增整数会撞号（撞上后会把真实的返回当成自己造成的）。
function newEntryId(): string {
  return globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function isTop(entry: string): boolean {
  return stack[stack.length - 1] === entry;
}

function forget(entry: string): void {
  const at = stack.indexOf(entry);
  if (at >= 0) stack.splice(at, 1);
}

function pushLayer(entry: string): void {
  const state = (window.history.state ?? {}) as Record<string, unknown>;
  const idx = typeof state.idx === 'number' ? state.idx : 0;
  window.history.pushState({ ...state, idx: idx + 1, knowfitLayer: entry }, '');
  stack.push(entry);
}

/** 退层后落到的记录属于哪一层；基座（没有浮层）返回 undefined。 */
function landedLayer(event: PopStateEvent): string | undefined {
  const landed = (event.state as { knowfitLayer?: unknown } | null)?.knowfitLayer;
  return typeof landed === 'string' ? landed : undefined;
}

/**
 * @param open 浮层是否打开
 * @param onDismiss 返回键触发时怎么关它（通常就是组件自己的 onClose）
 */
export function useBackLayer(open: boolean, onDismiss: () => void): void {
  const dismissRef = useRef(onDismiss);
  dismissRef.current = onDismiss;
  /** 已压入的层号；StrictMode 重跑 setup 时复用它，不重复压层 */
  const entryRef = useRef<string | null>(null);
  /** 返回键已经替我们退过层 */
  const poppedRef = useRef(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    if (!open || typeof window === 'undefined') return;

    // 同一实例重新 setup：取消上一轮挂起的退层，沿用已有记录
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    let entry = entryRef.current;
    if (entry === null) {
      entry = newEntryId();
      entryRef.current = entry;
      poppedRef.current = false;
      pushLayer(entry);
    }
    const mine = entry;

    function onPop(event: PopStateEvent) {
      const landed = landedLayer(event);
      // 落在「刚才手动关掉的那层」上：这是那次 back() 自己造成的，不是用户按返回
      if (landed !== undefined && popping.has(landed)) {
        popping.delete(landed);
        return;
      }
      // 落点是自己：退掉的是上面那一层，自己没被退；不关自己
      if (landed === mine) return;
      // 栈顶不是自己：这次返回与浮层无关（例如上层浮层被关），不处理
      if (!isTop(mine)) return;
      forget(mine);
      poppedRef.current = true;
      entryRef.current = null;
      dismissRef.current();
    }
    window.addEventListener('popstate', onPop);

    return () => {
      window.removeEventListener('popstate', onPop);
      // 返回键已经退掉这一层：历史已经对齐
      if (poppedRef.current || entryRef.current !== mine) return;
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        if (entryRef.current !== mine || poppedRef.current) return;
        // 期间又压了别的层：不替别人退记录，自己的这条留在栈里也无害（同 URL）
        if (!isTop(mine)) return;
        forget(mine);
        entryRef.current = null;
        popping.add(mine);
        window.history.back();
      }, 0);
    };
  }, [open]);
}
