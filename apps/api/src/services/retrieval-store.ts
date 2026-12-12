import { createHash } from 'node:crypto';
import { and, eq, inArray } from 'drizzle-orm';
import { retrievalCandidate, retrievalRun } from '../db/schema.js';
import { getDb } from './pool.js';

/**
 * 检索漏斗的落库层。
 *
 * 🔴 只写 ID、分数、排名与标记：query 只留 sha256，**不存原话**。
 * 写入是 best-effort —— 埋点失败只记一条 warn，绝不影响检索本身。
 */

export type RetrievalSurface = 'chat' | 'plan' | 'assessment';

export interface RetrievalCandidateInput {
  chunk_id: string;
  source_id: string;
  similarity: number;
  rerank_score: number;
  vector_rank: number;
  rerank_rank: number | null;
  /** 是否进了最终 topN（源配额筛选之后） */
  selected: boolean;
}

export interface RetrievalRunInput {
  user_id: string;
  surface: RetrievalSurface;
  query: string;
  embedding_model: string;
  rerank_model: string;
  rerank_degraded: boolean;
  knowledge_disabled: boolean;
  /** 全部召回候选（不止 topN）；`selected` 标出最终入选的那部分 */
  candidates: RetrievalCandidateInput[];
}

export interface RetrievalLogger {
  /** 写一次检索；返回 run id，失败返回 null */
  run(input: RetrievalRunInput): Promise<string | null>;
}

/** 查询归一化后的哈希 —— 用于聚合「同一个问题问了几次」，不用于还原原文 */
export function hashQuery(query: string): string {
  return createHash('sha256').update(query.trim(), 'utf8').digest('hex');
}

export function summarizeCandidates(
  candidates: Pick<RetrievalCandidateInput, 'selected'>[],
): { recalled: number; selected: number } {
  return {
    recalled: candidates.length,
    selected: candidates.filter((c) => c.selected).length,
  };
}

export function createRetrievalLogger(input: {
  traceId: string;
  /** run 落库成功后回调 —— trace 用它记住哪些 run 需要回填 cited */
  onRun?: (runId: string) => void;
}): RetrievalLogger {
  return {
    async run(runInput) {
      const { recalled, selected } = summarizeCandidates(runInput.candidates);
      try {
        const db = getDb();
        const [row] = await db
          .insert(retrievalRun)
          .values({
            traceId: input.traceId,
            userId: runInput.user_id,
            surface: runInput.surface,
            queryHash: hashQuery(runInput.query),
            embeddingModel: runInput.embedding_model,
            rerankModel: runInput.rerank_model,
            rerankDegraded: runInput.rerank_degraded,
            recalledCount: recalled,
            selectedCount: selected,
            knowledgeDisabled: runInput.knowledge_disabled,
          })
          .returning({ id: retrievalRun.id });

        if (!row) return null;

        if (runInput.candidates.length > 0) {
          await db.insert(retrievalCandidate).values(
            runInput.candidates.map((c) => ({
              runId: row.id,
              chunkId: c.chunk_id,
              sourceId: c.source_id,
              similarity: c.similarity,
              rerankScore: c.rerank_score,
              vectorRank: c.vector_rank,
              rerankRank: c.rerank_rank,
              selected: c.selected,
            })),
          );
        }

        input.onRun?.(row.id);
        return row.id;
      } catch (e) {
        console.warn(`[telemetry] 检索埋点写入失败：${(e as Error).message}`);
        return null;
      }
    },
  };
}

/** 回填「最终被引用」——按 trace 下的所有 run + 被引用的 chunk 批量标 */
export async function markCitedChunks(runIds: string[], chunkIds: string[]): Promise<void> {
  if (runIds.length === 0 || chunkIds.length === 0) return;
  try {
    await getDb()
      .update(retrievalCandidate)
      .set({ cited: true })
      .where(and(inArray(retrievalCandidate.runId, runIds), inArray(retrievalCandidate.chunkId, chunkIds)));
  } catch (e) {
    console.warn(`[telemetry] cited 回填失败：${(e as Error).message}`);
  }
}

/** 只读辅助：查某个 trace 的 run id（测试与排障用） */
export async function retrievalRunIdsForTrace(traceId: string): Promise<string[]> {
  const rows = await getDb()
    .select({ id: retrievalRun.id })
    .from(retrievalRun)
    .where(eq(retrievalRun.traceId, traceId));
  return rows.map((r) => r.id);
}
