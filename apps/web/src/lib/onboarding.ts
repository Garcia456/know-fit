const PENDING_PREFIX = 'knowfit:onboarding-pending:';

function storage(): Storage | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function markOnboardingPending(userId: string): void {
  try {
    storage()?.setItem(`${PENDING_PREFIX}${userId}`, '1');
  } catch {
    // 隐私模式下 localStorage 可能不可写；注册主流程不能被它挡住
  }
}

export function hasOnboardingPending(userId: string): boolean {
  try {
    return storage()?.getItem(`${PENDING_PREFIX}${userId}`) === '1';
  } catch {
    return false;
  }
}

export function clearOnboardingPending(userId: string): void {
  try {
    storage()?.removeItem(`${PENDING_PREFIX}${userId}`);
  } catch {
    // 清理失败不会泄露资料；下次进入仍会重新显示 onboarding
  }
}
