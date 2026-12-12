import { and, desc, eq, gt, inArray, sql } from 'drizzle-orm';
import {
  AssessmentCardSchema,
  type AdviceClaim,
  type AssessmentCard,
  type Citation,
} from '../contracts/assessment.js';
import type { Verdict } from '../contracts/metrics.js';
import {
  AssessmentState,
  GENERATION_FAILURE_NOTICE,
  NO_SOURCE_NOTICE,
  RETRIEVAL_FAILURE_NOTICE,
  buildAssessmentGraph,
} from '../graph/assessment.js';
import type { AssessmentRepo, PersistAssessmentInput, RetrieveResult } from '../assessment/repo.js';
import { ragConfig, type AssessmentCandidate } from '../assessment/types.js';
import { createEmbeddingClient, type EmbeddingClient } from '../kb/embedding.js';
import { visiblePlatformsFor } from './knowledge-access.js';
import { createRerankClient, type RerankClient } from '../kb/rerank.js';
import { assessment, citation, knowledgeChunk, knowledgeSource, userProfile, workoutSession } from '../db/schema.js';
import { createLlmClient } from '../llm/index.js';
import { rethrowIfLlmConfig } from '../llm/errors.js';
import { bindSignal, type LlmClient } from '../llm/client.js';
import type { UsageRecorder } from '../llm/usage.js';
import { topBodyParts } from '../assessment/bodyParts.js';
import { selectWithSourceQuota } from '../assessment/select.js';
import { buildGateWindows } from '../assessment/windows.js';
import { assessmentVerdictFor, muscleRegions, sessionVolume } from './metrics.js';
import { getDb } from './pool.js';
import type { RetrievalLogger, RetrievalSurface } from './retrieval-store.js';

/**
 * 评估链路的服务层 —— 图只认 `AssessmentRepo`，落库 / 检索都在这里。
 * 🔴 服务层是唯一可以直接 import `db/schema` 的地方。
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** 钩子重复点击的幂等窗口（技术默认） */
export const HOOK_IDEMPOTENCY_MS = 10 * 60 * 1000;

export interface AssessmentRepoOptions {
  embedder: EmbeddingClient;
  reranker: RerankClient;
  /** 检索漏斗埋点；不传就不落库（eval / 测试走这条） */
  retrieval?: RetrievalLogger;
  /** 检索来源：评估链路固定 assessment，知识问答由调用方传 chat / plan */
  surface?: RetrievalSurface;
}

async function loadGoal(userId: string): Promise<string | null> {
  const rows = await getDb()
    .select({ goal: userProfile.goal })
    .from(userProfile)
    .where(eq(userProfile.userId, userId))
    .limit(1);
  return rows[0]?.goal ?? null;
}

export function createAssessmentRepo({
  embedder,
  reranker,
  retrieval,
  surface = 'assessment',
}: AssessmentRepoOptions): AssessmentRepo {
  const meta = {
    embedding_model: embedder.model,
    rerank_model: reranker.model,
    rerank_degraded: false,
  };

  /**
   * 写检索漏斗：recalled 是向量召回全集，ranked 是重排顺序，selected 是配额后的 topN。
   * logger 内部吞掉写入失败，这里只负责把三份顺序对齐。
   */
  async function logRetrieval(input: {
    user_id: string;
    query: string;
    recalled: AssessmentCandidate[];
    ranked: AssessmentCandidate[];
    selected: Set<string>;
    knowledgeDisabled?: boolean;
    degraded?: boolean;
  }): Promise<void> {
    if (!retrieval) return;
    const rankedByChunk = new Map(
      input.ranked.map((candidate, i) => [candidate.chunk_id, { score: candidate.rerank_score, rank: i }]),
    );
    await retrieval.run({
      user_id: input.user_id,
      surface,
      query: input.query,
      embedding_model: embedder.model,
      rerank_model: reranker.model,
      rerank_degraded: input.degraded ?? meta.rerank_degraded,
      knowledge_disabled: input.knowledgeDisabled ?? false,
      candidates: input.recalled.map((candidate, i) => {
        const ranked = rankedByChunk.get(candidate.chunk_id);
        return {
          chunk_id: candidate.chunk_id,
          source_id: candidate.source_id,
          similarity: candidate.similarity,
          rerank_score: ranked?.score ?? candidate.rerank_score,
          vector_rank: i,
          rerank_rank: ranked?.rank ?? null,
          selected: input.selected.has(candidate.chunk_id),
        };
      }),
    });
  }

  return {
    async resolveSession({ user_id, related_record_id }) {
      const db = getDb();

      if (related_record_id) {
        if (!UUID_RE.test(related_record_id)) return { status: 'not_found' };
        const rows = await db
          .select({ id: workoutSession.id, date: workoutSession.date, splitLabel: workoutSession.splitLabel })
          .from(workoutSession)
          .where(and(eq(workoutSession.id, related_record_id), eq(workoutSession.userId, user_id)))
          .limit(1);
        const row = rows[0];
        if (!row) return { status: 'not_found' };
        return {
          status: 'ok',
          session: { session_id: row.id, session_date: row.date, split_label: row.splitLabel },
        };
      }

      const rows = await db
        .select({ id: workoutSession.id, date: workoutSession.date, splitLabel: workoutSession.splitLabel })
        .from(workoutSession)
        .where(eq(workoutSession.userId, user_id))
        .orderBy(desc(workoutSession.date), desc(workoutSession.createdAt))
        .limit(1);
      const row = rows[0];
      if (!row) return { status: 'none' };
      return {
        status: 'ok',
        session: { session_id: row.id, session_date: row.date, split_label: row.splitLabel },
      };
    },

    async computeTarget({ user_id, session }) {
      const volume = await sessionVolume({ user_id, session_id: session.session_id });
      if (!volume) return { status: 'insufficient', missing: ['sets'] };

      const verdict = await assessmentVerdictFor({
        user_id,
        session_id: session.session_id,
        session_date: session.session_date,
        split_label: session.split_label,
        volume,
      });
      // 没有正式组 / 会话不存在 —— 只有这种情况才挡评估；缺 split / 缺基线不再挡
      if (!verdict) return { status: 'insufficient', missing: ['sets'] };

      return {
        status: 'ok',
        target: {
          ...session,
          goal: await loadGoal(user_id),
          body_parts: topBodyParts(volume.by_muscle, muscleRegions()),
          verdict,
        },
      };
    },

    async retrieve({ user_id, query, max_per_source }): Promise<RetrieveResult> {
      let platforms: string[];
      try {
        platforms = await visiblePlatformsFor(user_id);
      } catch (e) {
        return { status: 'error', message: (e as Error).message, meta };
      }
      // 没有授权平台 = 知识库对该用户关闭：不 embedding、不查库
      if (platforms.length === 0) {
        await logRetrieval({
          user_id,
          query,
          recalled: [],
          ranked: [],
          selected: new Set(),
          knowledgeDisabled: true,
        });
        return {
          status: 'ok',
          candidates: [],
          meta: { ...meta, distinct_sources: 0, knowledge_disabled: true },
        };
      }

      let vector: number[] | undefined;
      try {
        [vector] = await embedder.embed([query]);
      } catch (e) {
        return { status: 'error', message: (e as Error).message, meta };
      }
      if (!vector) return { status: 'error', message: 'embedding 返回空向量', meta };

      const cfg = ragConfig();
      // pgvector 接受字符串字面量再转 vector —— 不用拼 SQL
      const vec = sql`${JSON.stringify(vector)}::vector`;
      const distance = sql`${knowledgeChunk.embedding} <=> ${vec}`;

      let rows: {
        chunk_id: string;
        source_id: string;
        creator: string;
        title: string;
        url: string;
        start_ts: number;
        end_ts: number;
        transcript_segments: unknown;
        chunk_text: string;
        context_prefix: string;
        similarity: number;
      }[];
      try {
        rows = await getDb()
          .select({
            chunk_id: knowledgeChunk.id,
            source_id: knowledgeSource.id,
            creator: knowledgeSource.creator,
            title: knowledgeSource.title,
            url: knowledgeSource.originalUrl,
            start_ts: knowledgeChunk.startTs,
            end_ts: knowledgeChunk.endTs,
            // 只用来切闸② 的窗口；不进候选对象
            transcript_segments: knowledgeSource.transcriptSegments,
            chunk_text: knowledgeChunk.text,
            context_prefix: knowledgeChunk.contextPrefix,
            similarity: sql<number>`1 - (${distance})`.as('similarity'),
          })
          .from(knowledgeChunk)
          .innerJoin(knowledgeSource, eq(knowledgeChunk.sourceId, knowledgeSource.id))
          .where(
            and(
              eq(knowledgeChunk.isCitable, true),
              eq(knowledgeSource.isIndexable, true),
              eq(knowledgeSource.complianceStatus, 'ok'),
              // 防串味：查询向量与库里向量必须同模型版本
              eq(knowledgeChunk.embeddingModel, embedder.model),
              inArray(knowledgeSource.platform, platforms),
              sql`1 - (${distance}) >= ${cfg.minSimilarity}`,
            ),
          )
          .orderBy(distance)
          .limit(cfg.topK);
      } catch (e) {
        return { status: 'error', message: (e as Error).message, meta };
      }

      const candidates = rows.map((r) => {
        const { transcript_segments, ...rest } = r;
        return {
          ...rest,
          similarity: Number(r.similarity),
          rerank_score: 0,
          windows: buildGateWindows({
            chunk_text: r.chunk_text,
            start_ts: r.start_ts,
            end_ts: r.end_ts,
            segments: transcript_segments as
              | { start_ts: number; end_ts: number; text: string }[]
              | null,
          }),
        };
      });
      if (candidates.length === 0) {
        await logRetrieval({ user_id, query, recalled: [], ranked: [], selected: new Set() });
        return { status: 'ok', candidates: [], meta };
      }

      try {
        const fetchN = Math.max(cfg.rerankFetchN, cfg.topN);
        const hits = await reranker.rerank({
          query,
          documents: candidates.map((c) => `${c.context_prefix}\n${c.chunk_text}`),
          topN: fetchN,
        });
        const ranked = hits.flatMap((h) => {
          const found = candidates[h.index];
          return found ? [{ ...found, rerank_score: h.score }] : [];
        });
        if (ranked.length === 0) {
          const fallback = candidates.slice(0, cfg.topN);
          await logRetrieval({
            user_id,
            query,
            recalled: candidates,
            ranked: fallback,
            selected: new Set(fallback.map((c) => c.chunk_id)),
            degraded: true,
          });
          return {
            status: 'ok',
            candidates: fallback,
            meta: { ...meta, rerank_degraded: true, rerank_error: 'rerank returned no hits' },
          };
        }
        const cap = max_per_source ?? cfg.maxPerSource;
        const selected = selectWithSourceQuota(ranked, { topN: cfg.topN, maxPerSource: cap });
        await logRetrieval({
          user_id,
          query,
          recalled: candidates,
          ranked,
          selected: new Set(selected.picked.map((c) => c.chunk_id)),
        });
        return {
          status: 'ok',
          candidates: selected.picked,
          meta: {
            ...meta,
            max_per_source: cap,
            rerank_fetch_n: fetchN,
            distinct_sources: selected.distinctSources,
            backfilled: selected.backfilled,
          },
        };
      } catch (e) {
        // 重排挂了不降级为无源：向量顺序继续走闸②，只是召回质量降级
        const reason = (e as Error).message.slice(0, 200);
        console.warn(`[rag] 重排降级：${reason}`);
        const fallback = candidates.slice(0, cfg.topN);
        await logRetrieval({
          user_id,
          query,
          recalled: candidates,
          ranked: fallback,
          selected: new Set(fallback.map((c) => c.chunk_id)),
          degraded: true,
        });
        return {
          status: 'ok',
          candidates: fallback,
          meta: { ...meta, rerank_degraded: true, rerank_error: reason },
        };
      }
    },

    async persist(input: PersistAssessmentInput) {
      return getDb().transaction(async (tx) => {
        const [row] = await tx
          .insert(assessment)
          .values({
            userId: input.user_id,
            trigger: input.trigger,
            relatedRecordId: input.related_record_id,
            verdictJson: input.verdict,
            adviceText: input.advice_text,
            adviceClaims: input.advice_claims,
            hasSource: input.has_source,
            modelVersion: input.model_version,
            judgeModelVersion: input.judge_model_version,
            pipelineMeta: input.pipeline_meta,
          })
          .returning({ id: assessment.id });

        if (!row) throw new Error('assessment 插入没有返回 id');

        if (input.citations.length > 0) {
          await tx.insert(citation).values(
            input.citations.map((c, i) => ({
              id: c.citation_id,
              assessmentId: row.id,
              chunkId: c.chunk_id,
              urlWithTs: c.url_with_ts,
              displayOrder: i,
              usabilityStatus: '可用',
              quoteStart: c.quote_start,
              quoteEnd: c.quote_end,
            })),
          );
        }

        return { assessment_id: row.id, citation_ids: input.citations.map((c) => c.citation_id) };
      });
    },
  };
}

interface AssessmentRow {
  id: string;
  trigger: string;
  verdictJson: unknown;
  adviceText: string;
  adviceClaims: unknown;
  hasSource: boolean;
  pipelineMeta: unknown;
}

/** 从库里还原一张评估卡 —— 引用句按偏移从 chunk 原文取回，不存副本 */
async function cardFromRow(row: AssessmentRow): Promise<AssessmentCard> {
  const rows = await getDb()
    .select({
      id: citation.id,
      urlWithTs: citation.urlWithTs,
      quoteStart: citation.quoteStart,
      quoteEnd: citation.quoteEnd,
      creator: knowledgeSource.creator,
      title: knowledgeSource.title,
      startTs: knowledgeChunk.startTs,
      chunkText: knowledgeChunk.text,
    })
    .from(citation)
    .leftJoin(knowledgeChunk, eq(citation.chunkId, knowledgeChunk.id))
    .leftJoin(knowledgeSource, eq(knowledgeChunk.sourceId, knowledgeSource.id))
    .where(eq(citation.assessmentId, row.id))
    .orderBy(citation.displayOrder);

  const citations: Citation[] = rows.flatMap((r) => {
    if (r.chunkText === null || r.creator === null || r.title === null || r.startTs === null) return [];
    if (r.quoteStart === null || r.quoteEnd === null) return [];
    const shortQuote = r.chunkText.slice(r.quoteStart, r.quoteEnd);
    if (!shortQuote) return [];
    return [
      {
        citation_id: r.id,
        creator: r.creator,
        title: r.title,
        url: r.urlWithTs,
        start_ts: r.startTs,
        short_quote: shortQuote,
      },
    ];
  });

  const reason = (row.pipelineMeta as { no_source_reason?: string | null } | null)?.no_source_reason;
  return AssessmentCardSchema.parse({
    kind: 'assessment',
    assessment_id: row.id,
    trigger: row.trigger,
    verdict: row.verdictJson as Verdict,
    advice: row.adviceText,
    advice_claims: row.adviceClaims as AdviceClaim[],
    has_source: row.hasSource,
    citations,
    no_source_notice: row.hasSource
      ? null
      : reason === 'retrieval_error'
        ? RETRIEVAL_FAILURE_NOTICE
        : NO_SOURCE_NOTICE,
  });
}

/** 同一记录 + hook 在 10 分钟内只评估一次 —— 不重复花钱 */
export async function findRecentHookAssessment(input: {
  user_id: string;
  related_record_id: string;
}): Promise<AssessmentCard | null> {
  const rows = await getDb()
    .select()
    .from(assessment)
    .where(
      and(
        eq(assessment.userId, input.user_id),
        eq(assessment.relatedRecordId, input.related_record_id),
        eq(assessment.trigger, 'hook'),
        gt(assessment.createdAt, new Date(Date.now() - HOOK_IDEMPOTENCY_MS)),
      ),
    )
    .orderBy(desc(assessment.createdAt))
    .limit(1);

  const row = rows[0];
  return row ? cardFromRow(row) : null;
}

/** 知识问答复用同一条检索链路（embedding → pgvector → rerank） */
export async function retrieveKnowledge(input: {
  user_id: string;
  query: string;
  max_per_source?: number;
  /** 检索埋点；不传就不落库 */
  retrieval?: RetrievalLogger;
  surface?: RetrievalSurface;
}): Promise<RetrieveResult> {
  return createAssessmentRepo({
    embedder: createEmbeddingClient(),
    reranker: createRerankClient(),
    retrieval: input.retrieval,
    surface: input.surface,
  }).retrieve(input);
}

export interface AssessRecordInput {
  user_id: string;
  related_record_id: string | null;
  trigger: 'explicit' | 'hook';
}

export interface AssessDeps {
  /** 本次请求用的模型客户端；不传就按服务端配置新建一个 */
  llm?: LlmClient;
  /** 用量打点；不传就不打点（用它与 embedding / rerank 客户端共享同一份记录） */
  usage?: UsageRecorder;
  /** 检索漏斗埋点；不传就不落库 */
  retrieval?: RetrievalLogger;
}

export interface AssessActionResult {
  card: AssessmentCard | null;
  notices: string[];
  lookup_status: 'ok' | 'none' | 'not_found' | 'insufficient';
  missing: string[];
}

/** 全链路上限：到点掐断在途调用，按生成失败返回 */
export const ASSESSMENT_DEADLINE_MS = Number(process.env.ASSESS_DEADLINE_MS) || 30_000;

/** 到点被 `withDeadline` 掐断 —— 路由据此回 504，而不是当一个内部错误 */
export class DeadlineExceededError extends Error {
  constructor(ms: number) {
    super(`超过 ${ms}ms 未完成，已中止`);
    this.name = 'DeadlineExceededError';
  }
}

/**
 * 跑一轮评估并限时。signal 经 `bindSignal` 进到每次模型调用，
 * 到点是真掐断，不是只把 Promise 丢掉（否则模型还在后台跑、可能照样落库）。
 */
export async function withDeadline<T>(ms: number, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    return await run(controller.signal);
  } catch (e) {
    if (controller.signal.aborted) throw new DeadlineExceededError(ms);
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

export async function assessRecord(
  input: AssessRecordInput,
  deps: AssessDeps = {},
): Promise<AssessActionResult> {
  if (input.trigger === 'hook' && input.related_record_id) {
    const cached = await findRecentHookAssessment({
      user_id: input.user_id,
      related_record_id: input.related_record_id,
    });
    if (cached) return { card: cached, notices: [], lookup_status: 'ok', missing: [] };
  }

  try {
    const final = await withDeadline(ASSESSMENT_DEADLINE_MS, (signal) =>
      buildAssessmentGraph({
        // 图按请求建：signal 不同，不能缓存
        llm: bindSignal(deps.llm ?? createLlmClient(), signal),
        repo: createAssessmentRepo({
          embedder: createEmbeddingClient(undefined, { usage: deps.usage }),
          reranker: createRerankClient(undefined, { usage: deps.usage }),
          retrieval: deps.retrieval,
          surface: 'assessment',
        }),
        now: () => new Date(),
      }).invoke({
        user_id: input.user_id,
        related_record_id: input.related_record_id,
        trigger: input.trigger,
      }),
    );
    const state = AssessmentState.parse(final);
    return {
      card: state.card,
      notices: state.notices,
      lookup_status: state.lookup_status,
      missing: state.missing,
    };
  } catch (e) {
    rethrowIfLlmConfig(e);
    return { card: null, notices: [GENERATION_FAILURE_NOTICE], lookup_status: 'ok', missing: [] };
  }
}
