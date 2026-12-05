import {
  AnimatePresence,
  LazyMotion,
  domAnimation,
  m,
  useReducedMotion,
} from 'motion/react';
import { ArrowLeft, Upload } from 'lucide-react';
import { useEffect, useRef, useState, type ChangeEvent } from 'react';
import { createPortal } from 'react-dom';
import { getProfile, patchAccount, putProfile } from '../api/client';
import type { Account, Profile, TrainingFrequency } from '../api/types';
import { clearOnboardingPending } from '../lib/onboarding';
import { loadAvatarImage, type AvatarImage } from '../lib/avatar';
import { lockAppRoot, trapTab } from '../lib/dialogFocus';
import { duration, easeOut } from '../lib/motion';
import { AvatarCropDialog } from './AvatarCropDialog';
import { WheelPicker, type WheelColumn } from './WheelPicker';

// 三分化 = 三天一循环，练三休一；这里只复用现有 profile 枚举。
const FREQUENCIES: TrainingFrequency[] = ['二分化', '三分化', '四分化', '五分化', '不规律'];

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

function initialOf(name: string): string {
  return Array.from(name.trim())[0] ?? '我';
}

/** 新用户首次资料填写：全屏 overlay，不新增路由，不改动资料字段结构。 */
export function OnboardingFlow({ user, onUserChange, onComplete }: Props) {
  const reduced = useReducedMotion();
  const [step, setStep] = useState(1);
  const [direction, setDirection] = useState(1);
  const [birthday, setBirthday] = useState(user.birthday ?? DEFAULT_BIRTHDAY);
  const [trainingYears, setTrainingYears] = useState<number | null>(null);
  const [trainingMonths, setTrainingMonths] = useState<number | null>(null);
  const [frequency, setFrequency] = useState<TrainingFrequency | null>(null);
  const [profile, setProfile] = useState<Profile | null>(null);
  const [avatar, setAvatar] = useState<string | null>(user.avatar);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [avatarError, setAvatarError] = useState<string | null>(null);
  const [avatarBusy, setAvatarBusy] = useState(false);
  const [cropSource, setCropSource] = useState<AvatarImage | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const stepRef = useRef<HTMLDivElement>(null);
  const unlockRef = useRef<(() => void) | null>(null);

  const date = parseDate(birthday) ?? parseDate(DEFAULT_BIRTHDAY)!;
  const currentYear = todayParts().year;
  const birthYears = Array.from(
    { length: Math.max(1, currentYear - MIN_BIRTH_YEAR + 1) },
    (_, index) => currentYear - index,
  );
  const birthMonths = Array.from({ length: 12 }, (_, index) => index + 1);
  const birthDays = Array.from(
    { length: daysInMonth(date.year, date.month) },
    (_, index) => index + 1,
  );
  const trainingYearsOptions = Array.from(
    { length: TRAINING_YEAR_MAX + 1 },
    (_, index) => index,
  );
  const trainingMonthsOptions = Array.from({ length: 12 }, (_, index) => index);

  const birthdayColumns: WheelColumn[] = [
    {
      key: 'year',
      label: '出生年份',
      options: birthYears.map((year) => ({ value: String(year), label: `${year}年` })),
    },
    {
      key: 'month',
      label: '出生月份',
      options: birthMonths.map((month) => ({ value: String(month), label: `${month}月` })),
    },
    {
      key: 'day',
      label: '出生日期',
      options: birthDays.map((day) => ({ value: String(day), label: `${day}日` })),
    },
  ];

  const trainingColumns: WheelColumn[] = [
    {
      key: 'years',
      label: '训练年数',
      options: trainingYearsOptions.map((years) => ({
        value: String(years),
        label: `${years} 年`,
      })),
    },
    {
      key: 'months',
      label: '训练月数',
      options: trainingMonthsOptions.map((months) => ({
        value: String(months),
        label: `${months} 个月`,
      })),
    },
  ];

  const frequencyColumns: WheelColumn[] = [
    {
      key: 'frequency',
      label: '训练频率',
      options: FREQUENCIES.map((value) => ({ value, label: value })),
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
        setFrequency(next.training_frequency);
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

  function profileInput(overrides: {
    frequency?: TrainingFrequency | null;
    years?: number | null;
    months?: number | null;
  } = {}) {
    return {
      height_cm: profile?.height_cm ?? null,
      weight_kg: profile?.weight_kg ?? null,
      goal: profile?.goal ?? null,
      training_frequency:
        overrides.frequency === undefined
          ? (profile?.training_frequency ?? null)
          : overrides.frequency,
      // 引导流程不设置 RPE 偏好；沿用档案原值
      default_rpe: profile?.default_rpe ?? null,
      training_years: overrides.years === undefined ? trainingYears : overrides.years,
      training_months: overrides.months === undefined ? trainingMonths : overrides.months,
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

  function handleFrequencyChange(_key: string, raw: string) {
    const next = FREQUENCIES.find((item) => item === raw);
    if (next) {
      setFrequency(next);
      setError(null);
    }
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
      goNext();
    } catch (e) {
      setError(e instanceof Error ? e.message : '保存失败，请重试');
    } finally {
      setSaving(false);
    }
  }

  async function handleFrequencyNext() {
    setSaving(true);
    setError(null);
    try {
      if (frequency !== null) {
        const next = await putProfile(profileInput({ frequency }));
        setProfile(next);
      }
      goNext();
    } catch (e) {
      setError(e instanceof Error ? e.message : '保存失败，请重试');
    } finally {
      setSaving(false);
    }
  }

  async function handleAvatarNext() {
    setSaving(true);
    setError(null);
    try {
      if (avatar !== user.avatar) {
        const result = await patchAccount({
          nickname: user.nickname,
          birthday: user.birthday,
          gender: user.gender,
          bio: user.bio,
          avatar,
        });
        onUserChange(result.user);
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
    if (step === 4) {
      finish();
      return;
    }
    goNext();
  }

  async function handleAvatarFile(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    setAvatarError(null);
    setAvatarBusy(true);
    try {
      setCropSource(await loadAvatarImage(file));
    } catch (e) {
      setAvatarError(e instanceof Error ? e.message : '图片处理失败，换一张试试');
    } finally {
      setAvatarBusy(false);
    }
  }

  function closeCrop() {
    if (cropSource) URL.revokeObjectURL(cropSource.url);
    setCropSource(null);
  }

  function applyCrop(dataUrl: string) {
    setAvatar(dataUrl);
    setError(null);
    closeCrop();
  }

  function continueAction() {
    if (step === 1) return handleBirthdayNext();
    if (step === 2) return handleTrainingNext();
    if (step === 3) return handleFrequencyNext();
    return handleAvatarNext();
  }

  const canContinue = !saving;
  const primaryLabel = saving ? '保存中…' : step === 4 ? '完成' : '继续';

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
                        <h1 id="onboarding-title">你的生日是？</h1>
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
                        <h1 id="onboarding-title">训练多久了？</h1>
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

                    {step === 3 ? (
                      <>
                        <h1 id="onboarding-title">训练频率</h1>
                        <p className="onboarding-guide">选择你目前的分化方式</p>
                        <div className="onboarding-wheel-wrap onboarding-wheel-wrap--single">
                          <WheelPicker
                            inline
                            columns={frequencyColumns}
                            values={{ frequency: frequency ?? '' }}
                            defaultValues={{ frequency: '三分化' }}
                            onChange={handleFrequencyChange}
                          />
                        </div>
                      </>
                    ) : null}

                    {step === 4 ? (
                      <>
                        <h1 id="onboarding-title">选一个头像</h1>
                        <p className="onboarding-guide">可稍后设置</p>
                        <div className="onboarding-avatar-wrap">
                          <div className="onboarding-avatar">
                            {avatar ? (
                              <img src={avatar} alt="当前头像" />
                            ) : (
                              <span>{initialOf(user.nickname)}</span>
                            )}
                          </div>
                        </div>
                        <input
                          ref={fileRef}
                          type="file"
                          accept="image/png,image/jpeg,image/webp"
                          aria-label="选择头像图片"
                          className="onboarding-file"
                          onChange={handleAvatarFile}
                        />
                        <button
                          type="button"
                          className="onboarding-upload"
                          disabled={avatarBusy}
                          onClick={() => fileRef.current?.click()}
                        >
                          <Upload size={18} strokeWidth={1.8} />
                          {avatarBusy ? '处理中…' : '上传照片'}
                        </button>
                        <button
                          type="button"
                          className="onboarding-default-avatar"
                          onClick={() => setAvatar(null)}
                        >
                          使用默认头像
                        </button>
                        {avatarError ? (
                          <p className="onboarding-error" role="alert">
                            {avatarError}
                          </p>
                        ) : null}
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
                      disabled={!canContinue}
                      onClick={continueAction}
                    >
                      {primaryLabel}
                    </button>
                  </div>
                </div>
              </m.div>
            </AnimatePresence>
          </div>
        </div>
      </div>

      {cropSource ? (
        <AvatarCropDialog source={cropSource} onCancel={closeCrop} onConfirm={applyCrop} />
      ) : null}
    </LazyMotion>
  );

  if (typeof document === 'undefined') return null;
  return createPortal(panel, document.body);
}
