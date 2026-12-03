import { useCallback } from 'react';
import { useNavigate } from 'react-router';

/**
 * React Router 把当前条目在会话历史里的序号写在 `history.state.idx`：
 * 首条（直接打开 / 深链进入）是 0，push 出来的条目依次 +1，replace 不改序号。
 *
 * 不拿 `location.key` 判断：replace 也会生成新的 key，页面自己往 URL 写查询参数时
 * 首条记录的 key 就不再是 `default`，会被误判成「栈里有上一条」。
 */
function historyIndex(): number {
  if (typeof window === 'undefined') return 0;
  const state = window.history.state as { idx?: unknown } | null;
  const idx = state?.idx;
  return typeof idx === 'number' && Number.isFinite(idx) ? idx : 0;
}

/**
 * 层级向上：栈里有上一条就真退一格，没有（深链直接进入）时 replace 到上级。
 *
 * 二级页的「返回」必须这样走：统一 push 到上级会在 `/a → /a/b → /a` 之间打转，
 * 而直接 `navigate(-1)` 在深链场景会把用户弹出站点。ADR-073 D2。
 *
 * @param fallback 上级页面；传函数时每次点击现算，二级页据此带上当前区间等参数
 */
export function useGoUp(fallback: string | (() => string)): () => void {
  const navigate = useNavigate();
  return useCallback(() => {
    if (historyIndex() > 0) navigate(-1);
    else navigate(typeof fallback === 'function' ? fallback() : fallback, { replace: true });
  }, [navigate, fallback]);
}
