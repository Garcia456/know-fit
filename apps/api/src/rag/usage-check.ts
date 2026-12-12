import { createHash } from 'node:crypto';
import pg from 'pg';
import { createFakeEmbeddingClient, FAKE_EMBEDDING_MODEL } from '../kb/embedding.js';
import { SINGLE_USER_ID } from '../graph/state.js';

/**
 * 用量埋点端到端检查 —— 真发一轮知识问答，再用裸 SQL 验四张表。
 *
 * 断言：
 *   1. 一轮知识问答后，llm_call ≥ 3 行、turn_metric 正好 1 行、
 *      retrieval_run 正好 1 行、retrieval_candidate ≥ 1 行；
 *   2. selected_count 与候选里 selected=true 的行数一致；
 *   3. 至少一个 cited=true 的 chunk 出现在 turn_metric.cited_chunk_ids；
 *   4. fake provider 下 input_tokens 是 null，不是 0；
 *   5. 四张表的文本列不含 fixture 正文片段。
 *
 * 用法： pnpm --filter @know-fit/api usage:check
 * 前置： dev server 起着；库跑过 0023 迁移；EMBEDDING_PROVIDER=fake（默认）。
 * 退出码：0 = 通过；1 = 失败
 */

const BASE = process.env.E2E_BASE_URL ?? 'http://localhost:5173';
const DATABASE_URL = process.env.DATABASE_URL ?? 'postgres://knowfit:knowfit@localhost:5432/knowfit';
const USER = SINGLE_USER_ID;
const KEY = 'usage-check-fixture';
const QUERY = '练胸有什么推荐动作';
const BODY = '练胸的时候肩胛要收紧，卧推和飞鸟都先把动作做标准。';
/** 与 kb-check 同一个片段：埋点表里绝不该出现它 */
const BODY_FRAGMENT = '肩胛要收紧';

let failed = false;
const ok = (m: string) => console.log(`  \x1b[32m✓\x1b[0m ${m}`);
const bad = (m: string) => {
  console.error(`  \x1b[31m✗\x1b[0m ${m}`);
  failed = true;
};
const expect = (cond: boolean, good: string, wrong: string) => (cond ? ok(good) : bad(wrong));

console.log('\n=== know-fit 用量埋点端到端 ===\n');

const client = new pg.Client({ connectionString: DATABASE_URL, connectionTimeoutMillis: 5000 });
try {
  await client.connect();
} catch (e) {
  bad(`连不上数据库：${(e as Error).message}`);
  console.error('     起库：pnpm db:up && pnpm db:migrate');
  process.exit(1);
}

let traceId: string | null = null;
let conversationId: string | null = null;

async function cleanup(): Promise<void> {
  if (traceId) {
    await client.query('DELETE FROM turn_metric WHERE trace_id = $1', [traceId]);
    await client.query('DELETE FROM llm_call WHERE trace_id = $1', [traceId]);
    await client.query('DELETE FROM retrieval_run WHERE trace_id = $1', [traceId]);
  }
  if (conversationId) {
    await client.query('DELETE FROM conversation WHERE id = $1', [conversationId]);
  }
  await client.query('DELETE FROM knowledge_source WHERE platform_video_key = $1', [KEY]);
}

async function login(): Promise<string> {
  const email = process.env.E2E_EMAIL ?? 'demo@knowfit.local';
  const password = process.env.E2E_PASSWORD ?? 'knowfit-demo';
  const res = await fetch(`${BASE}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  if (!res.ok) throw new Error(`demo 登录失败：HTTP ${res.status}（0023 迁移跑了吗？）`);
  const cookie = (res.headers.getSetCookie?.() ?? [])
    .map((line) => line.split(';')[0])
    .filter(Boolean)
    .join('; ');
  if (!cookie) throw new Error('demo 登录没拿到会话 cookie');
  return cookie;
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

try {
  await cleanup(); // 上一次中途失败留下的 fixture
  const cookie = await login();

  // ── 1. 造一条可检索的知识片：向量用与服务端相同的替身模型 ──
  const embedder = createFakeEmbeddingClient();
  const [vector] = await embedder.embed([QUERY]);
  if (!vector) throw new Error('替身 embedding 没返回向量');

  const source = await client.query<{ id: string }>(
    `INSERT INTO knowledge_source
       (creator, platform, video_id, title, original_url, platform_video_key,
        subtitle_source, fetched_at, robots_checked_at, robots_allowed, is_indexable, compliance_status)
     VALUES ('用量检查博主', 'douyin', $1, '练胸动作', $2, $1, 'asr', now(), now(), null, true, 'ok')
     RETURNING id`,
    [KEY, `https://www.douyin.com/video/${KEY}`],
  );
  const sourceId = source.rows[0]!.id;
  await client.query(
    `INSERT INTO knowledge_chunk
       (source_id, chunk_index, segment_key, text, context_prefix, start_ts, end_ts,
        topic_tags, exercise_tags, claim_type, is_citable, asr_confidence,
        content_hash, embedding_model, embedding)
     VALUES ($1, 0, 'p1-0', $2, '[usage-check · 陈述]', 0, 9, '{}', '{}', '陈述', true, 0.95, $3, $4, $5::vector)`,
    [sourceId, BODY, sha256(BODY), FAKE_EMBEDDING_MODEL, `[${vector.join(',')}]`],
  );
  ok(`fixture 就绪：1 条源 / 1 个片，query = 「${QUERY}」`);

  // ── 2. 真发一轮知识问答 ──
  const res = await fetch(`${BASE}/api/turns`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify({ message: QUERY }),
  });
  const body = (await res.json()) as {
    conversation_id?: string;
    intent?: string;
    card?: { kind?: string; has_source?: boolean; citations?: unknown[] };
  };
  conversationId = body.conversation_id ?? null;
  expect(res.status === 200, 'POST /api/turns → 200', `POST /api/turns → HTTP ${res.status}`);
  expect(
    body.intent === 'knowledge' && body.card?.kind === 'knowledge',
    '意图与卡片都是 knowledge',
    `意图 / 卡片不对：intent=${String(body.intent)} card=${String(body.card?.kind)}`,
  );
  expect(
    body.card?.has_source === true && (body.card?.citations?.length ?? 0) > 0,
    `有源且带引用（${body.card?.citations?.length ?? 0} 条）`,
    '知识卡无源或无引用 —— fixture 没被检索到？',
  );

  // ── 3. 找回这一轮的 trace ──
  const metric = await client.query<{
    trace_id: string;
    cited_chunk_ids: string[] | null;
    outcome: string;
    shown_surface: string;
  }>(
    `SELECT trace_id, cited_chunk_ids, outcome, surface AS shown_surface
       FROM turn_metric
      WHERE user_id = $1 AND intent = 'knowledge'
      ORDER BY created_at DESC LIMIT 1`,
    [USER],
  );
  traceId = metric.rows[0]?.trace_id ?? null;
  if (!traceId) throw new Error('turn_metric 没有落行');
  ok(`turn_metric 已落行（trace ${traceId.slice(0, 8)}…）`);

  // ── 4. 四张表的断言 ──
  const calls = await client.query<{ n: string; nulls: string }>(
    `SELECT count(*) AS n,
            count(*) FILTER (WHERE input_tokens IS NULL) AS nulls
       FROM llm_call WHERE trace_id = $1`,
    [traceId],
  );
  const callCount = Number(calls.rows[0]!.n);
  expect(callCount >= 3, `llm_call ≥ 3 行（实为 ${callCount}）`, `llm_call 只有 ${callCount} 行`);
  expect(
    Number(calls.rows[0]!.nulls) === callCount,
    'fake provider 下 input_tokens 全为 null（不是 0）',
    'fake 下 input_tokens 出现了非 null —— 0 会伪装成免费',
  );

  const runs = await client.query<{
    id: string;
    recalled_count: number;
    selected_count: number;
    surface: string;
  }>(
    `SELECT id, recalled_count, selected_count, surface
       FROM retrieval_run WHERE trace_id = $1`,
    [traceId],
  );
  expect(runs.rowCount === 1, 'retrieval_run 正好 1 行', `retrieval_run 有 ${runs.rowCount} 行`);
  const run = runs.rows[0]!;
  expect(run.surface === 'chat', "surface = 'chat'", `surface 不对：${run.surface}`);
  expect(run.recalled_count >= 1, `recalled_count ≥ 1（实为 ${run.recalled_count}）`, '召回数为 0');

  const candidates = await client.query<{
    selected: boolean;
    cited: boolean;
    chunk_id: string | null;
  }>(
    `SELECT selected, cited, chunk_id FROM retrieval_candidate WHERE run_id = $1`,
    [run.id],
  );
  expect(candidates.rowCount! >= 1, `retrieval_candidate ≥ 1 行（实为 ${candidates.rowCount}）`, '没有候选');
  const selectedCount = candidates.rows.filter((r) => r.selected).length;
  expect(
    selectedCount === run.selected_count,
    `selected_count 与 selected=true 行数一致（${selectedCount}）`,
    `selected_count=${run.selected_count}，实际 selected=${selectedCount}`,
  );

  const citedIds = new Set(candidates.rows.filter((r) => r.cited).map((r) => r.chunk_id));
  expect(citedIds.size >= 1, `至少 1 个候选被标 cited（${citedIds.size}）`, '没有 cited 候选');
  const metricCited = new Set(metric.rows[0]!.cited_chunk_ids ?? []);
  const citedInMetric = [...citedIds].every((id) => id !== null && metricCited.has(id));
  expect(citedInMetric, 'turn_metric.cited_chunk_ids 与 cited 候选一致', 'turn_metric 的引用集合对不上');

  // ── 5. 文本列里没有切片正文 ──
  const leaked = await client.query<{ n: string }>(
    `SELECT count(*) AS n FROM (
       SELECT label AS v FROM llm_call WHERE trace_id = $1
       UNION ALL SELECT model FROM llm_call WHERE trace_id = $1
       UNION ALL SELECT price_version FROM llm_call WHERE trace_id = $1
       UNION ALL SELECT stage FROM llm_call WHERE trace_id = $1
       UNION ALL SELECT key_source FROM llm_call WHERE trace_id = $1
       UNION ALL SELECT surface FROM retrieval_run WHERE trace_id = $1
       UNION ALL SELECT query_hash FROM retrieval_run WHERE trace_id = $1
       UNION ALL SELECT embedding_model FROM retrieval_run WHERE trace_id = $1
       UNION ALL SELECT rerank_model FROM retrieval_run WHERE trace_id = $1
       UNION ALL SELECT intent FROM turn_metric WHERE trace_id = $1
       UNION ALL SELECT card_kind FROM turn_metric WHERE trace_id = $1
       UNION ALL SELECT surface FROM turn_metric WHERE trace_id = $1
       UNION ALL SELECT no_source_reason FROM turn_metric WHERE trace_id = $1
       UNION ALL SELECT outcome FROM turn_metric WHERE trace_id = $1
     ) t
     WHERE v LIKE '%' || $2 || '%'`,
    [traceId, BODY_FRAGMENT],
  );
  expect(Number(leaked.rows[0]!.n) === 0, '四张表的文本列不含切片正文', '埋点表里出现了切片正文');
} catch (e) {
  bad((e as Error).message);
} finally {
  await cleanup().catch((e: Error) => bad(`清理失败：${e.message}`));
  await client.end();
}

if (failed) {
  console.error('\n用量埋点检查未通过。\n');
  process.exit(1);
}
console.log('\n用量埋点检查通过。\n');
