import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { dayStatus, pendingRecord, recoveryNudge, user, workoutSession } from '../db/schema.js';
import { applyBackfillAction, backfillFor } from './backfill.js';
import { markRest } from './day-state.js';
import { rememberMention } from './pending-record.js';
import { getDb } from './pool.js';

/** 本文件独占用户：补记测试不碰 demo 账号的种子训练，避免把「第一条记录」条件测歪。 */
const USER_ID = '00000000-0000-4000-8000-0000000000b1';
const USER_EMAIL = 'e2e-backfill@knowfit.local';
const CURRENT = '2032-07-10';

async function insertWorkout(date: string): Promise<void> {
  await getDb().insert(workoutSession).values({
    userId: USER_ID,
    date,
    splitLabel: 'e2e-backfill',
    status: 'complete',
    missingFields: [],
  });
}

async function clean(): Promise<void> {
  const db = getDb();
  await db.delete(recoveryNudge).where(eq(recoveryNudge.userId, USER_ID));
  await db.delete(pendingRecord).where(eq(pendingRecord.userId, USER_ID));
  await db.delete(dayStatus).where(eq(dayStatus.userId, USER_ID));
  await db.delete(workoutSession).where(eq(workoutSession.userId, USER_ID));
}

beforeAll(async () => {
  await getDb()
    .insert(user)
    .values({
      id: USER_ID,
      email: USER_EMAIL,
      passwordHash: 'e2e-backfill',
      nickname: '补记测试',
    })
    .onConflictDoNothing();
  await clean();
});

beforeEach(async () => {
  await clean();
  // 除「第一次记录」用例之外，默认已经有一条更早的训练史。
  await insertWorkout('2032-07-08');
});

afterAll(async () => {
  await clean();
  await getDb().delete(user).where(eq(user.id, USER_ID));
});

describe('backfillFor', () => {
  it('昨天空白 → 建 gap 槽并给提示；同一天不重复', async () => {
    const prompt = await backfillFor({
      user_id: USER_ID,
      session_date: CURRENT,
      today: CURRENT,
    });
    expect(prompt).toMatchObject({
      target_date: '2032-07-09',
      source: 'gap',
      message_code: 'gap',
      split_label: null,
    });

    const again = await backfillFor({
      user_id: USER_ID,
      session_date: CURRENT,
      today: CURRENT,
    });
    expect(again).toBeNull();
  });

  it('第一次记录训练 → 不追问昨天', async () => {
    await getDb().delete(workoutSession).where(eq(workoutSession.userId, USER_ID));

    const prompt = await backfillFor({
      user_id: USER_ID,
      session_date: CURRENT,
      today: CURRENT,
    });
    expect(prompt).toBeNull();
  });

  it('第一次记录但用户主动提过昨天练胸 → 仍提示补', async () => {
    await getDb().delete(workoutSession).where(eq(workoutSession.userId, USER_ID));
    await rememberMention({ user_id: USER_ID, target_date: '2032-07-09', split_label: '胸' });

    const prompt = await backfillFor({
      user_id: USER_ID,
      session_date: CURRENT,
      today: CURRENT,
    });
    expect(prompt).toMatchObject({
      target_date: '2032-07-09',
      source: 'mentioned',
      split_label: '胸',
    });
  });

  it('用户提过昨天练胸 → 提示带部位', async () => {
    await rememberMention({ user_id: USER_ID, target_date: '2032-07-09', split_label: '胸' });
    const prompt = await backfillFor({
      user_id: USER_ID,
      session_date: CURRENT,
      today: CURRENT,
    });
    expect(prompt).toMatchObject({
      target_date: '2032-07-09',
      source: 'mentioned',
      split_label: '胸',
    });
  });

  it('昨天已标休息 → 不提示', async () => {
    await markRest({ user_id: USER_ID, dates: ['2032-07-09'] });
    const prompt = await backfillFor({
      user_id: USER_ID,
      session_date: CURRENT,
      today: CURRENT,
    });
    expect(prompt).toBeNull();
  });

  it('记录的不是今天 → 不提示', async () => {
    const prompt = await backfillFor({
      user_id: USER_ID,
      session_date: '2032-07-08',
      today: CURRENT,
    });
    expect(prompt).toBeNull();
  });
});

describe('applyBackfillAction', () => {
  it('补记只返回 prefill，pending 保持 open', async () => {
    const prompt = await backfillFor({
      user_id: USER_ID,
      session_date: CURRENT,
      today: CURRENT,
    });
    if (!prompt) throw new Error('缺少提示');

    const result = await applyBackfillAction({
      user_id: USER_ID,
      nudge_id: prompt.nudge_id,
      action: '补记',
    });
    expect(result).toMatchObject({
      ok: true,
      prefill: { target_date: '2032-07-09', split_label: null },
    });

    const marks = await getDb()
      .select({ status: dayStatus.status })
      .from(dayStatus)
      .where(eq(dayStatus.userId, USER_ID));
    expect(marks[0]?.status).toBe('unlogged');
  });

  it('休息 → pending rest + day_status rest', async () => {
    const prompt = await backfillFor({
      user_id: USER_ID,
      session_date: CURRENT,
      today: CURRENT,
    });
    if (!prompt) throw new Error('缺少提示');

    const result = await applyBackfillAction({
      user_id: USER_ID,
      nudge_id: prompt.nudge_id,
      action: '休息',
    });
    expect(result).toEqual({ ok: true });

    const marks = await getDb()
      .select({ status: dayStatus.status })
      .from(dayStatus)
      .where(eq(dayStatus.userId, USER_ID));
    expect(marks[0]?.status).toBe('rest');
  });

  it('忽略 → pending dismissed；之后 gap 不再建槽', async () => {
    const prompt = await backfillFor({
      user_id: USER_ID,
      session_date: CURRENT,
      today: CURRENT,
    });
    if (!prompt) throw new Error('缺少提示');

    const result = await applyBackfillAction({
      user_id: USER_ID,
      nudge_id: prompt.nudge_id,
      action: '忽略',
    });
    expect(result).toEqual({ ok: true });

    const again = await backfillFor({
      user_id: USER_ID,
      session_date: CURRENT,
      today: CURRENT,
    });
    expect(again).toBeNull();
  });

  it('不存在的提示 → null', async () => {
    const result = await applyBackfillAction({
      user_id: USER_ID,
      nudge_id: '00000000-0000-4000-8000-000000009999',
      action: '补记',
    });
    expect(result).toBeNull();
  });
});
