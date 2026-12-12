#!/usr/bin/env node
/**
 * know-fit 数据库可达性断言
 *
 * 断言以下几件事：
 *   1. `vector` 扩展已安装（查 pg_extension 的 extversion 有值）
 *   2. 能建 `vector(1024)` 列 + HNSW（cosine）索引 —— 建完即回滚
 *   3. 录入链路的 6 张记录表都建出来了（迁移跑没跑）
 *   4. v1 单用户的固定锚点行还在（没有它，任何落库都会撞外键）
 *   5. 知识库两张表建出来了（采集落 knowledge_source，切片落 knowledge_chunk）
 *   6. 评估两张表与引用偏移列建出来了（assessment / citation）
 *   7. knowledge_chunk 上真有 HNSW（cosine）索引 —— 检索侧就靠它
 *   8. 档案 / 体重历史 / 恢复提示的表与列（0007）
 *   9. 邮箱验证 / 免费额度 / 自带 Key 的列与表，且 Key 没有明文（0017–0019）
 *  10. 注册验证码表（0020）—— 没有它注册接口发不出码，账号也建不出来
 *  11. 休息日 / 待补记录 / 补记提示的列与部分唯一索引（0021）
 *  12. 用量埋点四张表与关键列（0023）—— 缺了它们，后台看板没有数据源
 *
 * 为什么第 2 条不能省：第 1 条只证明「扩展装上了」，
 * 而项目真正依赖的是 HNSW 索引能不能建 ——
 * 装不上，后面的检索侧就整个停摆。
 *
 * 用法： pnpm db:check        （根 package.json 已带 --env-file-if-exists=.env）
 * 退出码：0 = 通过；1 = 失败
 */
import pg from 'pg';

// 默认值与 docker-compose.yml / apps/api/drizzle.config.ts / apps/api/src/db/client.ts 一致 ——
// 「克隆即跑」不该先要求配 .env。
const url = process.env.DATABASE_URL ?? 'postgres://knowfit:knowfit@localhost:5432/knowfit';

const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 5000 });
let failed = false;
const ok = (m) => console.log(`  \x1b[32m✓\x1b[0m ${m}`);
const bad = (m) => {
  console.error(`  \x1b[31m✗\x1b[0m ${m}`);
  failed = true;
};

console.log('\n=== know-fit 数据库检查 ===\n');

try {
  await client.connect();
} catch (e) {
  console.error(`  \x1b[31m✗\x1b[0m 连不上数据库（${url.replace(/:[^:@]*@/, ':***@')}）`);
  console.error(`     ${e.message}`);
  console.error('     本地数据库要先起：pnpm db:up');
  process.exit(1);
}

try {
  // 1. vector 扩展
  const ext = await client.query(
    "SELECT extversion FROM pg_extension WHERE extname = 'vector'",
  );
  if (ext.rowCount === 0) {
    bad("vector 扩展未安装 —— 镜像 tag 选错了吗？（应为 pgvector/pgvector:*）");
  } else {
    ok(`vector 扩展已安装（版本 ${ext.rows[0].extversion}）`);
  }

  // 2. 能建 vector(1024) 列 + HNSW cosine 索引（建完即回滚）
  if (!failed) {
    try {
      await client.query('BEGIN');
      await client.query(
        'CREATE TEMP TABLE _knowfit_smoke (id int, embedding vector(1024)) ON COMMIT DROP',
      );
      await client.query(
        'CREATE INDEX _knowfit_smoke_hnsw ON _knowfit_smoke USING hnsw (embedding vector_cosine_ops)',
      );
      await client.query('ROLLBACK');
      ok('能建 vector(1024) 列 + HNSW（cosine）索引（已回滚）');
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      bad(`建 HNSW 索引失败：${e.message}`);
      bad('  若报 shared memory 相关错误 → 调大 docker-compose.yml 的 shm_size');
    }
  }

  // 3. 录入链路的 6 张表 —— 迁移没跑时这条最先炸，比路由报错好读
  const TABLES = [
    'user',
    'user_profile',
    'workout_session',
    'exercise_entry',
    'set_entry',
    'conversation_turn',
  ];
  const found = await client.query(
    "SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename = ANY($1)",
    [TABLES],
  );
  const have = new Set(found.rows.map((r) => r.tablename));
  const missing = TABLES.filter((t) => !have.has(t));
  if (missing.length > 0) {
    bad(`缺表：${missing.join('、')} —— 迁移没跑：pnpm db:migrate`);
  } else {
    ok(`录入链路的 6 张记录表都在`);
  }

  // 4. 单用户锚点 —— v1 没有注册流程，缺了它所有落库都会撞外键
  const anchor = await client.query(
    "SELECT id FROM \"user\" WHERE id = '00000000-0000-4000-8000-000000000001'",
  );
  if (anchor.rowCount === 0) {
    bad('单用户锚点行不在 —— 0002 迁移末尾那两行手写 INSERT 丢了吗？');
  } else {
    ok('单用户锚点行在');
  }

  // 5. 知识库两张表 —— 采集 / 切片各自落库的目标；缺了它们管线会在落库那一刻才炸
  const kb = await client.query(
    "SELECT table_name, count(*)::int AS n FROM information_schema.columns WHERE table_schema = 'public' AND table_name IN ('knowledge_source', 'knowledge_chunk') GROUP BY table_name",
  );
  const columns = new Map(kb.rows.map((r) => [r.table_name, r.n]));
  const missingKb = ['knowledge_source', 'knowledge_chunk'].filter((t) => !columns.has(t));
  if (missingKb.length > 0) {
    bad(`知识库表不在：${missingKb.join('、')} —— 0003 / 0004 迁移没跑：pnpm db:migrate`);
  } else {
    ok(`知识库两张表都在（knowledge_source ${columns.get('knowledge_source')} 列 / knowledge_chunk ${columns.get('knowledge_chunk')} 列）`);
  }

  // 6. 评估两张表 + 偏移列 —— 缺了它们，带来源的回应无处落库
  const assess = await client.query(
    `SELECT table_name, column_name
       FROM information_schema.columns
      WHERE table_schema = 'public'
        AND table_name IN ('assessment', 'citation')
        AND column_name IN ('verdict_json', 'has_source', 'pipeline_meta', 'quote_start', 'quote_end', 'usability_status')`,
  );
  const assessCols = new Set(assess.rows.map((r) => `${r.table_name}.${r.column_name}`));
  const needAssess = [
    'assessment.verdict_json',
    'assessment.has_source',
    'assessment.pipeline_meta',
    'citation.quote_start',
    'citation.quote_end',
    'citation.usability_status',
  ];
  const missingAssess = needAssess.filter((c) => !assessCols.has(c));
  if (missingAssess.length > 0) {
    bad(`评估表缺列：${missingAssess.join('、')} —— 0006 迁移没跑：pnpm db:migrate`);
  } else {
    ok('assessment / citation 两张表与 quote_start/end 列都在');
  }

  // 7. HNSW 索引 —— 第 2 条只证明「本机建得起来」，这条证明「迁移真把索引建在表上了」
  const hnsw = await client.query(
    `SELECT indexdef FROM pg_indexes
      WHERE schemaname = 'public' AND tablename = 'knowledge_chunk'
        AND indexname = 'knowledge_chunk_embedding_hnsw'`,
  );
  if (
    hnsw.rowCount === 1 &&
    /hnsw/i.test(hnsw.rows[0].indexdef) &&
    /vector_cosine_ops/i.test(hnsw.rows[0].indexdef)
  ) {
    ok('knowledge_chunk 上有 HNSW（cosine）索引');
  } else {
    bad('knowledge_chunk 上缺 HNSW（cosine）索引 —— 0004 迁移没跑：pnpm db:migrate');
  }

  // 8. 档案身高 / 体重历史 / F7 提示留痕
  const dev006 = await client.query(
    `SELECT table_name, column_name
       FROM information_schema.columns
      WHERE table_schema = 'public'
        AND (
          (table_name = 'user_profile' AND column_name IN ('height_cm', 'training_started_on'))
          OR table_name IN ('body_metric', 'recovery_nudge')
        )`,
  );
  const dev006Have = new Set(dev006.rows.map((r) => `${r.table_name}.${r.column_name}`));
  const needDev006 = [
    'user_profile.height_cm',
    'user_profile.training_started_on',
    'body_metric.weight_kg',
    'body_metric.date',
    'recovery_nudge.session_id',
    'recovery_nudge.action',
  ];
  const missingDev006 = needDev006.filter((c) => !dev006Have.has(c));
  if (missingDev006.length > 0) {
    bad(`档案 / 体重 / 提示的表或列缺：${missingDev006.join('、')} —— 0007 迁移没跑：pnpm db:migrate`);
  } else {
    ok('user_profile.height_cm / training_started_on、body_metric、recovery_nudge 都在');
  }

  // 9. 邮箱验证 / 免费额度 / 自带 Key —— 0017 / 0018 / 0019 的落点
  const accountCols = await client.query(
    `SELECT column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'user'
        AND column_name IN ('email_verified_at', 'invite_unlocked_at', 'free_turns_used')`,
  );
  const haveAccountCols = new Set(accountCols.rows.map((r) => r.column_name));
  const needAccountCols = ['email_verified_at', 'invite_unlocked_at', 'free_turns_used'];
  const missingAccountCols = needAccountCols.filter((c) => !haveAccountCols.has(c));
  if (missingAccountCols.length > 0) {
    bad(`user 缺列：${missingAccountCols.join('、')} —— 0017 / 0018 迁移没跑：pnpm db:migrate`);
  } else {
    ok('user.email_verified_at / invite_unlocked_at / free_turns_used 都在');
  }

  const authTables = await client.query(
    "SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename = ANY($1)",
    [['email_verification', 'user_llm_config']],
  );
  const haveAuthTables = new Set(authTables.rows.map((r) => r.tablename));
  const missingAuthTables = ['email_verification', 'user_llm_config'].filter(
    (t) => !haveAuthTables.has(t),
  );
  if (missingAuthTables.length > 0) {
    bad(`缺表：${missingAuthTables.join('、')} —— 0017 / 0019 迁移没跑：pnpm db:migrate`);
  } else {
    ok('email_verification / user_llm_config 两张表都在');
    // 自带 Key 只允许密文：出现 sk- 前缀就是明文泄漏
    const plaintext = await client.query(
      "SELECT count(*)::int AS n FROM user_llm_config WHERE key_ciphertext LIKE 'sk-%'",
    );
    if (plaintext.rows[0].n === 0) ok('user_llm_config 里没有明文 Key（无 sk- 前缀密文）');
    else bad(`user_llm_config 里有 ${plaintext.rows[0].n} 行疑似明文 Key —— 立刻停服排查`);
  }

  // 10. 注册验证码 —— 注册必须先验证邮箱，验证码落在这张表
  const regColumns = await client.query(
    `SELECT column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'registration_verification'`,
  );
  const haveRegColumns = new Set(regColumns.rows.map((r) => r.column_name));
  const needRegColumns = ['email', 'code_hash', 'attempts', 'expires_at', 'consumed_at'];
  const missingRegColumns = needRegColumns.filter((c) => !haveRegColumns.has(c));
  if (missingRegColumns.length > 0) {
    bad(
      `registration_verification 缺表或列：${missingRegColumns.join('、')} —— 0020 迁移没跑：pnpm db:migrate`,
    );
  } else {
    ok('registration_verification 表与注册验证码列都在');
  }

  // 11. 休息日 / 待补记录 / 补记提示 —— 0021
  const dev028Cols = await client.query(
    `SELECT table_name, column_name FROM information_schema.columns
      WHERE table_schema = 'public'
        AND table_name IN ('day_status', 'pending_record', 'recovery_nudge')`,
  );
  const dev028Have = new Set(dev028Cols.rows.map((r) => `${r.table_name}.${r.column_name}`));
  const needDev028 = [
    'day_status.user_id',
    'day_status.date',
    'day_status.status',
    'day_status.reason',
    'pending_record.target_date',
    'pending_record.source',
    'pending_record.status',
    'pending_record.session_id',
    'recovery_nudge.target_date',
  ];
  const missingDev028 = needDev028.filter((c) => !dev028Have.has(c));
  if (missingDev028.length > 0) {
    bad(`休息日 / 待补记录缺表或列：${missingDev028.join('、')} —— 0021 迁移没跑：pnpm db:migrate`);
  } else {
    ok('day_status / pending_record / recovery_nudge.target_date 都在');
  }

  const dev028Idx = await client.query(
    `SELECT indexname FROM pg_indexes
      WHERE schemaname = 'public' AND tablename = 'recovery_nudge'
        AND indexname IN (
          'recovery_nudge_user_type_session_unique',
          'recovery_nudge_user_type_target_unique'
        )`,
  );
  if (dev028Idx.rowCount === 2) {
    ok('recovery_nudge 的两个部分唯一索引都在（补全/断流按 session，补记按 target_date）');
  } else {
    bad('recovery_nudge 缺部分唯一索引 —— 0021 迁移没跑：pnpm db:migrate');
  }

  // 12. 用量埋点 —— 0023：四张表与关键列
  const telemetryTables = ['llm_call', 'retrieval_run', 'retrieval_candidate', 'turn_metric'];
  const telemetry = await client.query(
    `SELECT table_name, column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = ANY($1)`,
    [telemetryTables],
  );
  const telemetryCols = new Set(telemetry.rows.map((r) => `${r.table_name}.${r.column_name}`));
  const needTelemetry = [
    'llm_call.trace_id',
    'llm_call.stage',
    'llm_call.input_tokens',
    'llm_call.cost_cny',
    'llm_call.key_source',
    'retrieval_run.trace_id',
    'retrieval_run.query_hash',
    'retrieval_run.surface',
    'retrieval_candidate.run_id',
    'retrieval_candidate.chunk_id',
    'retrieval_candidate.selected',
    'retrieval_candidate.cited',
    'turn_metric.trace_id',
    'turn_metric.cited_chunk_ids',
    'turn_metric.outcome',
    'turn_metric.cost_cny',
  ];
  const missingTelemetry = needTelemetry.filter((c) => !telemetryCols.has(c));
  if (missingTelemetry.length > 0) {
    bad(`用量埋点缺表或列：${missingTelemetry.join('、')} —— 0023 迁移没跑：pnpm db:migrate`);
  } else {
    ok('llm_call / retrieval_run / retrieval_candidate / turn_metric 四张表与关键列都在');
  }
} finally {
  await client.end();
}

if (failed) {
  console.error('\n数据库检查未通过。\n');
  process.exit(1);
}
console.log('\n数据库检查通过。\n');