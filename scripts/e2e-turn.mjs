#!/usr/bin/env node
import pg from 'pg';
import { loginDemo } from './lib/login.mjs';

const BASE = process.env.E2E_BASE_URL ?? 'http://localhost:5173';
const url = process.env.DATABASE_URL ?? 'postgres://knowfit:knowfit@localhost:5432/knowfit';
const MESSAGE = '卧推 70kg×8 四组，飞鸟 15kg×12 三组，深蹲 100kg×5 五组';
const WARMUP_MSG = '推日：卧推先热身两组 40kg×10，然后 100kg×5 五组';
const NEXT_MSG = '推日：卧推 80kg×5 五组';
const MARK_SPLIT = '推-e2e';

let failed = false;
const ok = (m) => console.log(`  \x1b[32m✓\x1b[0m ${m}`);
const bad = (m) => {
  console.error(`  \x1b[31m✗\x1b[0m ${m}`);
  failed = true;
};

console.log('\n=== know-fit 端到端往返 ===\n');

let cookie;
try {
  cookie = await loginDemo(BASE);
  ok('demo 账号登录成功');
} catch (e) {
  bad(e.message);
  bad('dev server 起了吗？迁移 0009 跑了吗？（demo 账号由它建）');
  process.exit(1);
}

async function post(message) {
  try {
    const res = await fetch(`${BASE}/api/turns`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ message }),
    });
    if (!res.ok) {
      bad(`POST ${BASE}/api/turns → HTTP ${res.status}`);
      console.error(`     ${(await res.text()).slice(0, 500)}`);
      return null;
    }
    ok(`POST /api/turns → 200（${message.slice(0, 12)}…）`);
    return await res.json();
  } catch (e) {
    bad(`请求发不出去：${e.message}`);
    bad('  dev server 起了吗？（pnpm dev）');
    return null;
  }
}

const created = [];

console.log('\n— A. 录入往返 —');

const body = await post(MESSAGE);
const sessionId = body?.card?.kind === 'workout' ? body.card.session_id : null;
if (sessionId) created.push(sessionId);

if (body) {
  if (typeof body.turn_id === 'string' && /^[0-9a-f-]{36}$/.test(body.turn_id)) {
    ok(`turn_id = ${body.turn_id}`);
  } else {
    bad(`turn_id 不是 uuid：${JSON.stringify(body.turn_id)}`);
  }

  if (body.intent !== 'record') bad(`intent 应为 record，实为 ${body.intent}`);
  else ok('intent = record');

  const card = body.card;
  if (card?.kind !== 'workout') {
    bad(`卡片应为 workout，实为 ${JSON.stringify(card?.kind)}`);
  } else {
    const sets = card.exercises.flatMap((e) => e.sets);
    if (card.exercises.length === 3 && sets.length === 12) {
      ok(`卡片：3 个动作 / 12 组，status = ${card.status}`);
    } else {
      bad(`卡片动作数 ${card.exercises.length}、组数 ${sets.length} —— 应为 3 / 12`);
    }
    const fly = card.exercises.find((e) => e.raw_name === '飞鸟');
    if (fly && fly.exercise_id === null) ok('「飞鸟」exercise_id 为 null（不强行归并）');
    else bad(`「飞鸟」的 exercise_id 应为 null，实为 ${JSON.stringify(fly?.exercise_id)}`);
  }
}

console.log('\n— B. 容量与数据钩子 —');

const first = await post(WARMUP_MSG);
const firstId = first?.card?.kind === 'workout' ? first.card.session_id : null;
if (firstId) created.push(firstId);

if (first?.card?.kind === 'workout') {
  const h = first.card.hook;
  if (!h) {
    bad('卡片没带数据钩子 —— 记录完成后必须带');
  } else if (h.version !== 2) {
    bad(`钩子应为 v2 多信号判定，实为 version=${h.version}`);
  } else {
    const tonnage = (h.signals ?? []).find((s) => s.metric === 'tonnage');
    const hard = (h.signals ?? []).find((s) => s.metric === 'hard_sets');
    if (tonnage?.current === 2500 && tonnage?.baseline === null && tonnage?.delta_pct === null) {
      ok('钩子的吨位信号是 2500kg（两组 40kg×10 热身已滤掉），无历史不带基线');
    } else {
      bad(`吨位信号应为 2500 / null / null，实为 ${JSON.stringify(tonnage)}`);
    }
    if (hard?.current === 5) ok('钩子的有效组信号是 5 组');
    else bad(`有效组信号应为 5，实为 ${hard?.current}`);
    if (h.coverage?.warmup_sets === 2) ok('钩子标注了 2 组热身');
    else bad(`热身组应为 2，实为 ${h.coverage?.warmup_sets}`);
    if (h.signals[h.headline_signal]?.metric !== 'tonnage') ok('headline 不是吨位');
    else bad('headline 不应是吨位');
  }
} else if (first) {
  bad(`WARMUP_MSG 的卡片应为 workout，实为 ${JSON.stringify(first.card?.kind)}`);
}

if (firstId) {
  try {
    const res = await fetch(`${BASE}/api/sessions/${firstId}/volume`, { headers: { cookie } });
    const v = res.ok ? await res.json() : null;
    if (v?.total_volume_kg === 2500 && v?.working_sets === 5 && v?.warmup_sets === 2) {
      ok(`GET /api/sessions/:id/volume → 2500kg（正式 5 组 / 热身 2 组）`);
    } else {
      bad(`容量读路由返回 ${JSON.stringify(v)} —— 应为 2500 / 5 / 2`);
    }
    if (v?.by_muscle?.chest === 2500) ok('肌群分摊：胸 2500（主动肌 1.0）');
    else bad(`胸的训练量应为 2500，实为 ${v?.by_muscle?.chest}`);
  } catch (e) {
    bad(`容量读路由请求失败：${e.message}`);
  }
}

const second = await post(NEXT_MSG);
const secondId = second?.card?.kind === 'workout' ? second.card.session_id : null;
if (secondId) created.push(secondId);

if (second?.card?.kind === 'workout') {
  const h = second.card.hook;
  if (h?.version === 2) {
    const tonnage = (h.signals ?? []).find((s) => s.metric === 'tonnage');
    const hard = (h.signals ?? []).find((s) => s.metric === 'hard_sets');
    if (tonnage?.current === 2000 && tonnage?.baseline === 2500 && tonnage?.delta_pct === -20) {
      ok(`吨位信号：2000 对上一次 2500 → ${tonnage.delta_pct}%（${tonnage.baseline_kind}）`);
    } else {
      bad(`吨位信号应为 2000 / 2500 / −20，实为 ${JSON.stringify(tonnage)}`);
    }
    if (hard?.current === 5 && hard?.baseline === 5) ok('有效组信号：5 对 5');
    else bad(`有效组信号应为 5 / 5，实为 ${hard?.current} / ${hard?.baseline}`);
    if (h.scope?.split_label === MARK_SPLIT) ok(`基线口径落在同一个 split（${MARK_SPLIT}）`);
    else bad(`钩子的 split 应为 ${MARK_SPLIT}，实为 ${JSON.stringify(h?.scope?.split_label)}`);
  } else {
    bad(`第二个钩子应为 v2，实为 version=${h?.version}`);
  }
} else if (second) {
  bad(`NEXT_MSG 的卡片应为 workout，实为 ${JSON.stringify(second.card?.kind)}`);
}

const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 5000 });
try {
  await client.connect();
} catch (e) {
  bad(`连不上数据库：${e.message}`);
  console.error('     起库：pnpm db:up');
  process.exit(1);
}

try {
  if (sessionId) {
    const s = await client.query(
      "SELECT to_char(date, 'YYYY-MM-DD') AS date, status FROM workout_session WHERE id = $1",
      [sessionId],
    );
    if (s.rowCount === 1) {
      ok(`库里查到了 workout_session（${s.rows[0].date}，${s.rows[0].status}）`);
      const n = await client.query(
        'SELECT count(*)::int AS n FROM set_entry e JOIN exercise_entry x ON x.id = e.exercise_entry_id WHERE x.session_id = $1',
        [sessionId],
      );
      if (n.rows[0].n === 12) ok(`库里 12 条 set_entry`);
      else bad(`库里 set_entry 有 ${n.rows[0].n} 条 —— 应为 12`);
    } else {
      bad(`库里没有 session_id = ${sessionId} 的 workout_session`);
    }

    const t = await client.query(
      'SELECT count(*)::int AS n FROM conversation_turn WHERE linked_record_id = $1',
      [sessionId],
    );
    if (t.rows[0].n >= 1) ok('对话轮次挂在这条记录上（linked_record_id）');
    else bad('conversation_turn 没有指向这条记录');
  }

  if (firstId) {
    const n = await client.query(
      'SELECT count(*)::int AS n FROM set_entry e JOIN exercise_entry x ON x.id = e.exercise_entry_id WHERE x.session_id = $1',
      [firstId],
    );
    if (n.rows[0].n === 7) ok('库里 7 条 set_entry（2 热身 + 5 正式，热身是查询时才滤）');
    else bad(`容量那条应有 7 条 set_entry，实为 ${n.rows[0].n}`);
  }

  for (const id of created) {
    await client.query('DELETE FROM conversation_turn WHERE linked_record_id = $1', [id]);
    await client.query('DELETE FROM workout_session WHERE id = $1', [id]);
  }
} finally {
  await client.end();
}

if (failed) {
  console.error('\n端到端往返未通过。\n');
  process.exit(1);
}
console.log('\n端到端往返通过。\n');
