import { and, asc, count, desc, eq, ilike, notInArray, or, sql } from 'drizzle-orm';
import { knowledgeChunk, knowledgeSource } from '../db/schema.js';
import { TranscriptSegmentSchema } from '../kb/types.js';
import { getDb } from './pool.js';
import type { TranscriptSegment } from '../kb/types.js';

/**
 * 知识片的读写。
 * 🔴 `text` 只进库、绝不出接口 —— 服务层返回它只给本机索引管线用。
 */

export interface IndexableSource {
  id: string;
  platformVideoKey: string;
  creator: string;
  title: string;
  topicDomain: string | null;
  segments: TranscriptSegment[];
}

export interface ChunkInsert {
  chunkIndex: number;
  segmentKey: string;
  text: string;
  contextPrefix: string;
  startTs: number;
  endTs: number;
  topicTags: string[];
  exerciseTags: string[];
  claimType: string;
  isCitable: boolean;
  asrConfidence: number | null;
  contentHash: string;
  embeddingModel: string;
  embedding: number[];
}

/**
 * 待索引的源 —— 只取 `is_indexable = true` 且转写不空的行。
 * 下架的行**不切片**：下架通道靠这个生效。
 */
export async function loadIndexableSources(): Promise<IndexableSource[]> {
  const rows = await getDb()
    .select({
      id: knowledgeSource.id,
      key: knowledgeSource.platformVideoKey,
      creator: knowledgeSource.creator,
      title: knowledgeSource.title,
      topicDomain: knowledgeSource.topicDomain,
      segments: knowledgeSource.transcriptSegments,
    })
    .from(knowledgeSource)
    .where(and(eq(knowledgeSource.isIndexable, true), sql`${knowledgeSource.transcriptSegments} IS NOT NULL`))
    .orderBy(knowledgeSource.platformVideoKey);

  return rows.flatMap((row) => {
    const raw = Array.isArray(row.segments) ? row.segments : [];
    const parsed = raw.map((s: unknown) => TranscriptSegmentSchema.safeParse(s));
    const bad = parsed.find((p) => !p.success);
    if (bad) {
      throw new Error(`知识源 ${row.key} 的转写段结构不对：${bad.error.issues[0]?.message ?? '未知'}`);
    }
    const segments = parsed.flatMap((p) => (p.success ? [p.data] : []));
    if (segments.length === 0) return [];
    return [
      {
        id: row.id,
        platformVideoKey: row.key,
        creator: row.creator,
        title: row.title,
        topicDomain: row.topicDomain,
        segments,
      },
    ];
  });
}

/**
 * 用一批片替换某条源的片。
 *
 * 幂等：按 `(source_id, content_hash)` 判重，且**删掉不在本批里的旧片** ——
 * 重跑同一条源不新增片；切片规则变了也不会留下孤片。
 */
export async function replaceSourceChunks(
  sourceId: string,
  rows: ChunkInsert[],
): Promise<{ before: number; after: number; deleted: number }> {
  const db = getDb();
  return db.transaction(async (tx) => {
    const existing = await tx
      .select({ id: knowledgeChunk.id })
      .from(knowledgeChunk)
      .where(eq(knowledgeChunk.sourceId, sourceId));
    const hashes = rows.map((r) => r.contentHash);

    let deleted: number;
    if (hashes.length > 0) {
      const removed = await tx
        .delete(knowledgeChunk)
        .where(and(eq(knowledgeChunk.sourceId, sourceId), notInArray(knowledgeChunk.contentHash, hashes)))
        .returning({ id: knowledgeChunk.id });
      deleted = removed.length;
    } else {
      const removed = await tx
        .delete(knowledgeChunk)
        .where(eq(knowledgeChunk.sourceId, sourceId))
        .returning({ id: knowledgeChunk.id });
      deleted = removed.length;
    }

    if (rows.length > 0) {
      await tx
        .insert(knowledgeChunk)
        .values(rows.map((r) => ({ sourceId, ...r })))
        .onConflictDoUpdate({
          target: [knowledgeChunk.sourceId, knowledgeChunk.contentHash],
          set: {
            chunkIndex: sql`excluded.chunk_index`,
            segmentKey: sql`excluded.segment_key`,
            text: sql`excluded.text`,
            contextPrefix: sql`excluded.context_prefix`,
            startTs: sql`excluded.start_ts`,
            endTs: sql`excluded.end_ts`,
            topicTags: sql`excluded.topic_tags`,
            exerciseTags: sql`excluded.exercise_tags`,
            claimType: sql`excluded.claim_type`,
            isCitable: sql`excluded.is_citable`,
            asrConfidence: sql`excluded.asr_confidence`,
            embeddingModel: sql`excluded.embedding_model`,
            embedding: sql`excluded.embedding`,
          },
        });
    }

    const after = await tx
      .select({ id: knowledgeChunk.id })
      .from(knowledgeChunk)
      .where(eq(knowledgeChunk.sourceId, sourceId));
    return { before: existing.length, after: after.length, deleted };
  });
}

/** R-C 用：全部片正文 —— 只在进程内做窗口哈希，绝不外传 */
export async function loadAllChunkTexts(): Promise<string[]> {
  const rows = await getDb().select({ text: knowledgeChunk.text }).from(knowledgeChunk);
  return rows.map((r) => r.text);
}

export async function countChunks(sourceId?: string): Promise<number> {
  const rows = sourceId
    ? await getDb().select({ id: knowledgeChunk.id }).from(knowledgeChunk).where(eq(knowledgeChunk.sourceId, sourceId))
    : await getDb().select({ id: knowledgeChunk.id }).from(knowledgeChunk);
  return rows.length;
}

/** 下架源时清除它的片 —— 行留着留痕，片必须走 */
export async function deleteChunksForSource(sourceId: string): Promise<number> {
  const rows = await getDb()
    .delete(knowledgeChunk)
    .where(eq(knowledgeChunk.sourceId, sourceId))
    .returning({ id: knowledgeChunk.id });
  return rows.length;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

export interface McpSearchChunkRow {
  chunk_id: string;
  source_id: string;
  creator: string;
  title: string;
  original_url: string;
  start_ts: number;
  end_ts: number;
  context_prefix: string;
  text: string;
  similarity: number;
}

export async function searchKnowledgeChunks(input: {
  vector: number[];
  embeddingModel: string;
  topK: number;
  minSimilarity?: number;
  creator?: string;
  exerciseTags?: string[];
}): Promise<McpSearchChunkRow[]> {
  const vec = sql`${JSON.stringify(input.vector)}::vector`;
  const distance = sql`${knowledgeChunk.embedding} <=> ${vec}`;
  const conditions = [
    eq(knowledgeSource.isIndexable, true),
    eq(knowledgeSource.complianceStatus, 'ok'),
    eq(knowledgeChunk.embeddingModel, input.embeddingModel),
  ];

  if (input.minSimilarity !== undefined && input.minSimilarity > -1) {
    conditions.push(sql`1 - (${distance}) >= ${input.minSimilarity}`);
  }
  if (input.creator) {
    conditions.push(ilike(knowledgeSource.creator, `%${escapeLike(input.creator)}%`));
  }
  if (input.exerciseTags && input.exerciseTags.length > 0) {
    const tagList = sql.join(
      input.exerciseTags.map((tag) => sql`${tag}`),
      sql`, `,
    );
    conditions.push(sql`${knowledgeChunk.exerciseTags} && ARRAY[${tagList}]::text[]`);
  }

  const rows = await getDb()
    .select({
      chunk_id: knowledgeChunk.id,
      source_id: knowledgeSource.id,
      creator: knowledgeSource.creator,
      title: knowledgeSource.title,
      original_url: knowledgeSource.originalUrl,
      start_ts: knowledgeChunk.startTs,
      end_ts: knowledgeChunk.endTs,
      context_prefix: knowledgeChunk.contextPrefix,
      text: knowledgeChunk.text,
      similarity: sql<number>`1 - (${distance})`.as('similarity'),
    })
    .from(knowledgeChunk)
    .innerJoin(knowledgeSource, eq(knowledgeChunk.sourceId, knowledgeSource.id))
    .where(and(...conditions))
    .orderBy(distance)
    .limit(input.topK);

  return rows.map((row) => ({
    ...row,
    similarity: Number(row.similarity),
  }));
}

export interface McpSourceChunkRow {
  chunk_id: string;
  chunk_index: number;
  start_ts: number;
  end_ts: number;
  context_prefix: string;
  text: string;
}

export interface McpSourceWithChunks {
  source_id: string;
  creator: string;
  title: string;
  original_url: string;
  chunks: McpSourceChunkRow[];
}

export async function loadSourceWithChunks(sourceId: string): Promise<McpSourceWithChunks | null> {
  if (!UUID_RE.test(sourceId)) return null;

  const db = getDb();
  const sources = await db
    .select({
      source_id: knowledgeSource.id,
      creator: knowledgeSource.creator,
      title: knowledgeSource.title,
      original_url: knowledgeSource.originalUrl,
    })
    .from(knowledgeSource)
    .where(
      and(
        eq(knowledgeSource.id, sourceId),
        eq(knowledgeSource.isIndexable, true),
        eq(knowledgeSource.complianceStatus, 'ok'),
      ),
    )
    .limit(1);

  const source = sources[0];
  if (!source) return null;

  const chunks = await db
    .select({
      chunk_id: knowledgeChunk.id,
      chunk_index: knowledgeChunk.chunkIndex,
      start_ts: knowledgeChunk.startTs,
      end_ts: knowledgeChunk.endTs,
      context_prefix: knowledgeChunk.contextPrefix,
      text: knowledgeChunk.text,
    })
    .from(knowledgeChunk)
    .where(eq(knowledgeChunk.sourceId, sourceId))
    .orderBy(asc(knowledgeChunk.startTs), asc(knowledgeChunk.chunkIndex));

  return {
    ...source,
    chunks,
  };
}

export interface McpKnowledgeSourceSummary {
  source_id: string;
  creator: string;
  title: string;
  original_url: string;
  chunk_count: number;
}

export async function listIndexableSources(input: {
  query?: string;
  creator?: string;
  limit: number;
  offset: number;
}): Promise<{ total: number; items: McpKnowledgeSourceSummary[] }> {
  const db = getDb();
  const conditions = [
    eq(knowledgeSource.isIndexable, true),
    eq(knowledgeSource.complianceStatus, 'ok'),
  ];

  if (input.creator) {
    conditions.push(ilike(knowledgeSource.creator, `%${escapeLike(input.creator)}%`));
  }
  if (input.query) {
    const pattern = `%${escapeLike(input.query)}%`;
    const matched = or(
      ilike(knowledgeSource.title, pattern),
      ilike(knowledgeSource.creator, pattern),
      ilike(knowledgeSource.topicDomain, pattern),
    );
    if (matched) conditions.push(matched);
  }

  const whereClause = and(...conditions);

  const [countRow] = await db
    .select({ total: count() })
    .from(knowledgeSource)
    .where(whereClause);

  const rows = await db
    .select({
      source_id: knowledgeSource.id,
      creator: knowledgeSource.creator,
      title: knowledgeSource.title,
      original_url: knowledgeSource.originalUrl,
      chunk_count: count(knowledgeChunk.id),
    })
    .from(knowledgeSource)
    .leftJoin(knowledgeChunk, eq(knowledgeChunk.sourceId, knowledgeSource.id))
    .where(whereClause)
    .groupBy(knowledgeSource.id)
    .orderBy(desc(knowledgeSource.createdAt), asc(knowledgeSource.id))
    .limit(input.limit)
    .offset(input.offset);

  return {
    total: Number(countRow?.total ?? 0),
    items: rows.map((row) => ({
      ...row,
      chunk_count: Number(row.chunk_count),
    })),
  };
}