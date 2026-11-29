import {
  AnimatePresence,
  LazyMotion,
  domAnimation,
  m,
  useReducedMotion,
} from 'motion/react';
import { ArrowLeft } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { getProfile, patchAccount, putProfile } from '../api/client';
import type { Account, Profile } from '../api/types';
import { clearOnboardingPending } from '../lib/onboarding';
import { lockAppRoot, trapTab } from '../lib/dialogFocus';
import { duration, easeOut } from '../lib/motion';
import { WheelPicker, type WheelColumn } from './WheelPicker';


const MIN_BIRTH_YEAR = 1930;
const DEFAULT_BIRTHDAY = '2000-01-01';
const TRAINING_YEAR_MAX = 50;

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

/** 新用户首次资料填写：全屏 overlay，不新增路由，不改动资料字段结构。 */
export function OnboardingFlow({ user, onUserChange, onComplete }: Props) {
  const reduced = useReducedMotion();
  const [step, setStep] = useState(1);
  const [direction, setDirection] = useState(1);
  const [birthday, setBirthday] = useState(user.birthday ?? DEFAULT_BIRTHDAY);
  const [trainingYears, setTrainingYears] = useState<number | null>(null);
  const [trainingMonths, setTrainingMonths] = useState<number | null>(null);
  const [profile, setProfile] = useState<Profile | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const stepRef = useRef<HTMLDivElement>(null);
  const unlockRef = useRef<(() => void) | null>(null);

  const date = parseDate(birthday) ?? parseDate(DEFAULT_BIRTHDAY)!;
  const currentYear = todayParts().year;
  const birthdayColumns: WheelColumn[] = [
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
  const trainingColumns: WheelColumn[] = [
    {
      key: 'years',
      label: '训练年数',
      options: Array.from({ length: TRAINING_YEAR_MAX + 1 }, (_, index) => index).map(
        (years) => ({ value: String(years), label: `${years} 年` }),
      ),
    },
    {
      key: 'months',
      label: '训练月数',
      options: Array.from({ length: 12 }, (_, index) => index).map((months) => ({
        value: String(months),
        label: `${months} 个月`,
      })),
    },
  ];

  useEffect(() => {
    let alive = true;
    getProfile()
      .then((next) => {
        if (!alive) return;
        setProfile(next);
        setTrainingYears(next.training_years);
        setTrainingMonths(next.training_months);
      })
      .catch(() => {
        // 新用户 profile 还没建出来时是正常情况；字段仍可填写
      });
    return () => {
      alive = false;
    };
  }, []);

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

  useEffect(() => {
    const frame = requestAnimationFrame(() => stepRef.current?.focus({ preventScroll: true }));
    return () => cancelAnimationFrame(frame);
  }, [step]);

  function goNext() {
    setDirection(1);
    setStep((current) => Math.min(4, current + 1));
    setError(null);
  }

  function goBack() {
    setDirection(-1);
    setStep((current) => Math.max(1, current - 1));
    setError(null);
  }

  function finish() {
    clearOnboardingPending(user.id);
    onComplete();
  }

  function profileInput() {
    return {
      height_cm: profile?.height_cm ?? null,
      weight_kg: profile?.weight_kg ?? null,
      goal: profile?.goal ?? null,
      training_frequency: profile?.training_frequency ?? null,
      training_years: trainingYears,
      training_months: trainingMonths,
    };
  }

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

  function handleTrainingChange(key: string, raw: string) {
    const value = Number(raw);
    if (key === 'years') {
      setTrainingYears(value);
      setTrainingMonths((current) => current ?? 0);
    } else {
      setTrainingMonths(value);
      setTrainingYears((current) => current ?? 0);
    }
    setError(null);
  }

  async function handleBirthdayNext() {
    if (!birthday) {
      setError('请选择生日');
      return;
    }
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
      goNext();
    } catch (e) {
      setError(e instanceof Error ? e.message : '保存失败，请重试');
    } finally {
      setSaving(false);
    }
  }

  async function handleTrainingNext() {
    setSaving(true);
    setError(null);
    try {
      if (trainingYears !== null && trainingMonths !== null) {
        const next = await putProfile(profileInput());
        setProfile(next);
        setTrainingYears(next.training_years);
        setTrainingMonths(next.training_months);
      }
      finish();
    } catch (e) {
      setError(e instanceof Error ? e.message : '保存失败，请重试');
    } finally {
      setSaving(false);
    }
  }

  function handleSkip() {
    setError(null);
    finish();
  }

  function continueAction() {
    if (saving) return;
    if (step === 1) return void handleBirthdayNext();
    return void handleTrainingNext();
  }

  const panel = (
    <LazyMotion features={domAnimation} strict>
      <div className="onboarding-layer">
        <div className="onboarding-shell" ref={panelRef} tabIndex={-1}>
          <header className="onboarding-header">
            <div className="onboarding-brand" aria-label="KnowFit">
              <img src="/icon-512.png" alt="KnowFit" />
              <span>KnowFit</span>
            </div>
            <div className="onboarding-header__meta">
              {step > 1 ? (
                <button
                  type="button"
                  className="onboarding-back"
                  aria-label="返回"
                  onClick={goBack}
                >
                  <ArrowLeft size={18} strokeWidth={1.8} />
                </button>
              ) : null}
              <span className="onboarding-step-count">{step} / 4</span>
              {step > 1 ? (
                <button type="button" className="onboarding-skip" onClick={handleSkip}>
                  跳过
                </button>
              ) : null}
            </div>
          </header>

          <div className="onboarding-progress" aria-hidden="true">
            {[1, 2, 3, 4].map((item) => (
              <span key={item} className={item <= step ? 'is-on' : ''} />
            ))}
          </div>

          <div className="onboarding-viewport">
            <AnimatePresence mode="wait" initial={false} custom={direction}>
              <m.div
                key={step}
                className="onboarding-step"
                custom={direction}
                initial={reduced ? false : { opacity: 0, x: direction > 0 ? 28 : -28 }}
                animate={{ opacity: 1, x: 0 }}
                exit={reduced ? { opacity: 0 } : { opacity: 0, x: direction > 0 ? -28 : 28 }}
                transition={{ duration: reduced ? 0 : duration.slow, ease: easeOut }}
              >
                <div ref={stepRef} tabIndex={-1} className="onboarding-step__focus">
                  <div className="onboarding-step__body">
                    {step === 1 ? (
                      <>
                        <h1>你的生日是？</h1>
                        <p className="onboarding-guide">请选择你的生日</p>
                        <div className="onboarding-wheel-wrap">
                          <WheelPicker
                            inline
                            columns={birthdayColumns}
                            values={{
                              year: String(date.year),
                              month: String(date.month),
                              day: String(date.day),
                            }}
                            onChange={handleBirthdayChange}
                          />
                        </div>
                      </>
                    ) : null}

                    {step === 2 ? (
                      <>
                        <h1>训练多久了？</h1>
                        <p className="onboarding-guide">填写累计训练时长</p>
                        <div className="onboarding-wheel-wrap">
                          <WheelPicker
                            inline
                            columns={trainingColumns}
                            values={{
                              years: trainingYears === null ? '' : String(trainingYears),
                              months: trainingMonths === null ? '' : String(trainingMonths),
                            }}
                            defaultValues={{ years: '0', months: '0' }}
                            onChange={handleTrainingChange}
                          />
                        </div>
                      </>
                    ) : null}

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
                      onClick={continueAction}
                    >
                      {saving ? '保存中…' : '继续'}
                    </button>
                  </div>
                </div>
              </m.div>
            </AnimatePresence>
          </div>
        </div>
      </div>
    </LazyMotion>
  );

  if (typeof document === 'undefined') return null;
  return createPortal(panel, document.body);
}
