import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { patchAccount } from '../api/client';
import type { Account } from '../api/types';
import { clearOnboardingPending } from '../lib/onboarding';
import { lockAppRoot, trapTab } from '../lib/dialogFocus';
import { WheelPicker, type WheelColumn } from './WheelPicker';

const MIN_BIRTH_YEAR = 1930;
const DEFAULT_BIRTHDAY = '2000-01-01';

interface DateParts {
  year: number;
  month: number;
  day: number;
}

interface Props {
  user: Account;
  onUserChange: (user: Account) => void;
  onComplete: () => void;
}

const pad = (n: number) => String(n).padStart(2, '0');

function todayParts(): DateParts {
  const now = new Date();
  return { year: now.getFullYear(), month: now.getMonth() + 1, day: now.getDate() };
}

function todayKey(): string {
  const { year, month, day } = todayParts();
  return `${year}-${pad(month)}-${pad(day)}`;
}

function daysInMonth(year: number, month: number): number {
  return new Date(year, month, 0).getDate();
}

function dateKey({ year, month, day }: DateParts): string {
  return `${year}-${pad(month)}-${pad(day)}`;
}

function parseDate(value: string): DateParts | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) return null;
  return { year, month, day };
}

/** 新用户首次资料填写：全屏 overlay，不新增路由。 */
export function OnboardingFlow({ user, onUserChange, onComplete }: Props) {
  const [birthday, setBirthday] = useState(user.birthday ?? DEFAULT_BIRTHDAY);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const unlockRef = useRef<(() => void) | null>(null);

  const date = parseDate(birthday) ?? parseDate(DEFAULT_BIRTHDAY)!;
  const currentYear = todayParts().year;
  const columns: WheelColumn[] = [
    {
      key: 'year',
      label: '出生年份',
      options: Array.from(
        { length: Math.max(1, currentYear - MIN_BIRTH_YEAR + 1) },
        (_, index) => currentYear - index,
      ).map((year) => ({ value: String(year), label: `${year}年` })),
    },
    {
      key: 'month',
      label: '出生月份',
      options: Array.from({ length: 12 }, (_, index) => index + 1).map((month) => ({
        value: String(month),
        label: `${month}月`,
      })),
    },
    {
      key: 'day',
      label: '出生日期',
      options: Array.from(
        { length: daysInMonth(date.year, date.month) },
        (_, index) => index + 1,
      ).map((day) => ({ value: String(day), label: `${day}日` })),
    },
  ];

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

  function handleBirthdayChange(key: string, raw: string) {
    const next = { ...date };
    if (key === 'year') next.year = Number(raw);
    if (key === 'month') next.month = Number(raw);
    if (key === 'day') next.day = Number(raw);
    next.day = Math.min(next.day, daysInMonth(next.year, next.month));

    const candidate = dateKey(next);
    setBirthday(candidate > todayKey() ? todayKey() : candidate);
    setError(null);
  }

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
          <span className="onboarding-step-count">1 / 4</span>
        </header>

        <div className="onboarding-progress" aria-hidden="true">
          {[1, 2, 3, 4].map((item) => (
            <span key={item} className={item === 1 ? 'is-on' : ''} />
          ))}
        </div>

        <div className="onboarding-viewport">
          <div className="onboarding-step">
            <div className="onboarding-step__focus">
              <div className="onboarding-step__body">
                <h1>你的生日是？</h1>
                <p className="onboarding-guide">请选择你的生日</p>
                <div className="onboarding-wheel-wrap">
                  <WheelPicker
                    inline
                    columns={columns}
                    values={{
                      year: String(date.year),
                      month: String(date.month),
                      day: String(date.day),
                    }}
                    onChange={handleBirthdayChange}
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
