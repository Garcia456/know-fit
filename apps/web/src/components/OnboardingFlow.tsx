import { CalendarDays } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { patchAccount } from '../api/client';
import type { Account } from '../api/types';
import { clearOnboardingPending } from '../lib/onboarding';
import { lockAppRoot, trapTab } from '../lib/dialogFocus';
import { DateField } from './DateField';

interface Props {
  user: Account;
  onUserChange: (user: Account) => void;
  onComplete: () => void;
}

function todayKey(): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/** 新用户首次资料填写：全屏 overlay，不新增路由。 */
export function OnboardingFlow({ user, onUserChange, onComplete }: Props) {
  const [birthday, setBirthday] = useState(user.birthday ?? '');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const unlockRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    unlockRef.current = lockAppRoot();
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    document.body.classList.add('onboarding-open');
    const onKey = (event: KeyboardEvent) => trapTab(event, panelRef.current);
    document.addEventListener('keydown', onKey);
    panelRef.current?.focus({ preventScroll: true });
    return () => {
      document.removeEventListener('keydown', onKey);
      document.body.style.overflow = previousOverflow;
      document.body.classList.remove('onboarding-open');
      unlockRef.current?.();
      unlockRef.current = null;
    };
  }, []);

  async function finish() {
    setSaving(true);
    setError(null);
    try {
      const result = await patchAccount({
        nickname: user.nickname,
        birthday,
        gender: user.gender,
        bio: user.bio,
      });
      onUserChange(result.user);
      clearOnboardingPending(user.id);
      onComplete();
    } catch (e) {
      setError(e instanceof Error ? e.message : '保存失败，请重试');
    } finally {
      setSaving(false);
    }
  }

  function handleNext() {
    if (!birthday) {
      setError('请选择生日');
      return;
    }
    void finish();
  }

  const panel = (
    <div className="onboarding-layer">
      <div className="onboarding-shell" ref={panelRef} tabIndex={-1}>
        <header className="onboarding-header">
          <div className="onboarding-brand" aria-label="KnowFit">
            <img src="/icon-512.png" alt="KnowFit" />
            <span>KnowFit</span>
          </div>
          <span className="onboarding-step-count">资料设置</span>
        </header>

        <div className="onboarding-viewport">
          <div className="onboarding-step">
            <div className="onboarding-step__focus">
              <div className="onboarding-step__body">
                <h1>你的生日是？</h1>
                <p className="onboarding-guide">请选择你的生日</p>
                <div className="onboarding-field-card">
                  <DateField
                    label="生日"
                    minYear={1930}
                    defaultValue="2000-01-01"
                    value={birthday}
                    max={todayKey()}
                    onChange={(value) => {
                      setBirthday(value);
                      setError(null);
                    }}
                  />
                  <CalendarDays
                    className="onboarding-field-card__icon"
                    size={20}
                    strokeWidth={1.8}
                    aria-hidden="true"
                  />
                </div>
                {error ? (
                  <p className="onboarding-error" role="alert">
                    {error}
                  </p>
                ) : null}
              </div>
              <div className="onboarding-step__footer">
                <button
                  type="button"
                  className="btn btn--block onboarding-primary"
                  disabled={saving}
                  onClick={handleNext}
                >
                  {saving ? '保存中…' : '继续'}
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );

  if (typeof document === 'undefined') return null;
  return createPortal(panel, document.body);
}
