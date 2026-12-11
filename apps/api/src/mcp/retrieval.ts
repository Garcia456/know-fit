import { selectWithSourceQuota } from '../assessment/select.js';
import { ragConfig } from '../assessment/types.js';
import {
  FAKE_EMBEDDING_MODEL,
  createEmbeddingClient,
  type EmbeddingClient,
} from '../kb/embedding.js';
import { createRerankClient, type RerankClient } from '../kb/rerank.js';
import {
  listIndexableSources,
  loadSourceWithChunks,
  searchKnowledgeChunks,
  type McpKnowledgeSourceSummary,
  type McpSearchChunkRow,
  type McpSourceWithChunks,
} from '../services/chunks.js';

export const MCP_DEFAULT_MAX_PER_SOURCE = 2;
export const MCP_CONCISE_MAX_TEXT_CHARS = 600;
export const MCP_CONCISE_MAX_PREFIX_CHARS = 160;
export const MCP_DETAILED_MAX_TEXT_CHARS = 4000;

export class McpRetrievalError extends Error {
  readonly code: string;
  readonly hint: string;

  constructor(code: string, message: string, hint: string) {
    super(message);
    this.name = 'McpRetrievalError';
    this.code = code;
    this.hint = hint;
  }
}

export interface McpKnowledgeRepo {
  searchChunks(input: {
    vector: number[];
    embeddingModel: string;
    topK: number;
    minSimilarity?: number;
    creator?: string;
    exerciseTags?: string[];
  }): Promise<McpSearchChunkRow[]>;
  loadSourceWithChunks(sourceId: string): Promise<McpSourceWithChunks | null>;
  listSources(input: {
    query?: string;
    creator?: string;
    limit: number;
    offset: number;
  }): Promise<{ total: number; items: McpKnowledgeSourceSummary[] }>;
}

export function createDefaultMcpKnowledgeRepo(): McpKnowledgeRepo {
  return {
    searchChunks: searchKnowledgeChunks,
    loadSourceWithChunks,
    listSources: listIndexableSources,
  };
}

export interface SearchKnowledgeInput {
  query: string;
  exercise_tags?: string[];
  creator?: string;
  limit: number;
  response_format: 'concise' | 'detailed';
}

export interface SearchKnowledgeItem {
  chunk_id: string;
  source_id: string;
  creator: string;
  title: string;
  url_with_ts: string;
  start_ts: number;
  end_ts: number;
  score: number;
  context_prefix: string;
  text: string;
}

export interface SearchKnowledgeOutput {
  total_candidates: number;
  count: number;
  items: SearchKnowledgeItem[];
}

export interface GetSourceContextInput {
  source_id: string;
  chunk_id?: string;
  around_ts_sec?: number;
  window_chunks: number;
}

export interface SourceContextChunk {
  chunk_id: string;
  start_ts: number;
  end_ts: number;
  url_with_ts: string;
  context_prefix: string;
  text: string;
}

export interface GetSourceContextOutput {
  source_id: string;
  creator: string;
  title: string;
  original_url: string;
  chunks: SourceContextChunk[];
}

export interface ListKnowledgeSourcesInput {
  query?: string;
  creator?: string;
  limit: number;
  offset: number;
}

export interface ListKnowledgeSourcesOutput {
  total: number;
  count: number;
  offset: number;
  has_more: boolean;
  next_offset: number | null;
  items: McpKnowledgeSourceSummary[];
}

export interface McpRetrievalDeps {
  repo?: McpKnowledgeRepo;
  embedder?: EmbeddingClient;
  reranker?: RerankClient;
  topK?: number;
  minSimilarity?: number;
  maxPerSource?: number;
  rerankFetchN?: number;
}

export interface McpRetrievalService {
  searchKnowledge(input: SearchKnowledgeInput): Promise<SearchKnowledgeOutput>;
  getSourceContext(input: GetSourceContextInput): Promise<GetSourceContextOutput>;
  listKnowledgeSources(input: ListKnowledgeSourcesInput): Promise<ListKnowledgeSourcesOutput>;
}

export function buildUrlWithTs(originalUrl: string, startTs: number): string {
  if (!Number.isFinite(startTs) || startTs <= 0) return originalUrl;
  try {
    const parsed = new URL(originalUrl);
    parsed.hash = `t=${Math.floor(startTs)}`;
    return parsed.toString();
  } catch {
    return originalUrl;
  }
}

function truncate(value: string, maxChars: number): string {
  const trimmed = value.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, Math.max(0, maxChars - 1))}…`;
}

function roundScore(value: number): number {
  return Number.isFinite(value) ? Number(value.toFixed(4)) : 0;
}

async function rankCandidates(
  reranker: RerankClient,
  query: string,
  candidates: readonly McpSearchChunkRow[],
  topN: number,
): Promise<(McpSearchChunkRow & { score: number })[]> {
  try {
    const hits = await reranker.rerank({
      query,
      documents: candidates.map((c) => `${c.context_prefix}\n${c.text}`),
      topN,
    });
    const ranked = hits.flatMap((h) => {
      const found = candidates[h.index];
      return found ? [{ ...found, score: h.score }] : [];
    });
    if (ranked.length > 0) return ranked;
  } catch {
    return candidates.map((c) => ({ ...c, score: c.similarity }));
  }
  return candidates.map((c) => ({ ...c, score: c.similarity }));
}

function findAnchorIndexByTimestamp(
  chunks: readonly { start_ts: number; end_ts: number }[],
  ts: number,
): number {
  for (let i = 0; i < chunks.length; i++) {
    const c = chunks[i]!;
    if (c.start_ts <= ts && ts <= c.end_ts) return i;
  }

  let bestIdx = 0;
  let bestDist = Number.POSITIVE_INFINITY;
  for (let i = 0; i < chunks.length; i++) {
    const c = chunks[i]!;
    const dist = ts < c.start_ts ? c.start_ts - ts : ts - c.end_ts;
    if (dist < bestDist) {
      bestDist = dist;
      bestIdx = i;
    }
  }
  return bestIdx;
}

export function createMcpRetrieval(deps: McpRetrievalDeps = {}): McpRetrievalService {
  const repo = deps.repo ?? createDefaultMcpKnowledgeRepo();
  const getEmbedder = () => deps.embedder ?? createEmbeddingClient();
  const getReranker = () => deps.reranker ?? createRerankClient();

  return {
    async searchKnowledge(input) {
      const cfg = ragConfig();
      const embedder = getEmbedder();
      const reranker = getReranker();
      const topK = Math.max(deps.topK ?? cfg.topK, input.limit);
      const minSimilarity =
        deps.minSimilarity !== undefined
          ? deps.minSimilarity
          : embedder.model === FAKE_EMBEDDING_MODEL
            ? -1
            : cfg.minSimilarity;
      const maxPerSource = deps.maxPerSource ?? MCP_DEFAULT_MAX_PER_SOURCE;
      const rerankFetchN = Math.max(deps.rerankFetchN ?? cfg.rerankFetchN, input.limit * 4);

      let vector: number[] | undefined;
      try {
        [vector] = await embedder.embed([input.query]);
      } catch (e) {
        throw new McpRetrievalError(
          'embedding_failed',
          `Failed to embed search query: ${(e as Error).message}`,
          'Check embedding provider configuration or retry with a shorter query.',
        );
      }
      if (!vector) {
        throw new McpRetrievalError(
          'embedding_empty',
          'Embedding provider returned an empty vector.',
          'Retry the search or check embedding provider configuration.',
        );
      }

      let candidates: McpSearchChunkRow[];
      try {
        candidates = await repo.searchChunks({
          vector,
          embeddingModel: embedder.model,
          topK,
          minSimilarity,
          creator: input.creator,
          exerciseTags: input.exercise_tags,
        });
      } catch (e) {
        throw new McpRetrievalError(
          'search_failed',
          `Knowledge search query failed: ${(e as Error).message}`,
          'Verify database availability or broaden the creator/exercise_tags filters.',
        );
      }

      if (candidates.length === 0) {
        return { total_candidates: 0, count: 0, items: [] };
      }

      const ranked = await rankCandidates(reranker, input.query, candidates, rerankFetchN);

      const selected = selectWithSourceQuota(ranked, {
        topN: input.limit,
        maxPerSource,
      });

      const isConcise = input.response_format === 'concise';
      const items: SearchKnowledgeItem[] = selected.picked.map((row) => ({
        chunk_id: row.chunk_id,
        source_id: row.source_id,
        creator: row.creator,
        title: row.title,
        url_with_ts: buildUrlWithTs(row.original_url, row.start_ts),
        start_ts: row.start_ts,
        end_ts: row.end_ts,
        score: roundScore(row.score),
        context_prefix: isConcise
          ? truncate(row.context_prefix, MCP_CONCISE_MAX_PREFIX_CHARS)
          : row.context_prefix.trim(),
        text: isConcise
          ? truncate(row.text, MCP_CONCISE_MAX_TEXT_CHARS)
          : truncate(row.text, MCP_DETAILED_MAX_TEXT_CHARS),
      }));

      return {
        total_candidates: candidates.length,
        count: items.length,
        items,
      };
    },

    async getSourceContext(input) {
      if (input.chunk_id === undefined && input.around_ts_sec === undefined) {
        throw new McpRetrievalError(
          'missing_anchor',
          'Either chunk_id or around_ts_sec must be provided.',
          'Call search_knowledge to obtain a chunk_id or start_ts, or pass around_ts_sec: 0 to read from the start.',
        );
      }

      let source: McpSourceWithChunks | null;
      try {
        source = await repo.loadSourceWithChunks(input.source_id);
      } catch (e) {
        throw new McpRetrievalError(
          'context_failed',
          `Failed to load knowledge source: ${(e as Error).message}`,
          'Verify database availability or call list_knowledge_sources to confirm available sources.',
        );
      }

      if (!source || source.chunks.length === 0) {
        throw new McpRetrievalError(
          'source_not_found',
          `Knowledge source "${input.source_id}" was not found or has no indexed chunks.`,
          'Call list_knowledge_sources or search_knowledge first to obtain a valid source_id.',
        );
      }

      let anchorIdx: number;
      if (input.chunk_id !== undefined) {
        anchorIdx = source.chunks.findIndex((c) => c.chunk_id === input.chunk_id);
        if (anchorIdx === -1) {
          throw new McpRetrievalError(
            'chunk_not_found',
            `Chunk "${input.chunk_id}" was not found in source "${input.source_id}".`,
            'Call search_knowledge or list_knowledge_sources to confirm the chunk_id, or pass around_ts_sec instead.',
          );
        }
      } else {
        anchorIdx = findAnchorIndexByTimestamp(source.chunks, input.around_ts_sec!);
      }

      const startIdx = Math.max(0, anchorIdx - input.window_chunks);
      const endIdx = Math.min(source.chunks.length, anchorIdx + input.window_chunks + 1);
      const windowed = source.chunks.slice(startIdx, endIdx);

      return {
        source_id: source.source_id,
        creator: source.creator,
        title: source.title,
        original_url: source.original_url,
        chunks: windowed.map((c) => ({
          chunk_id: c.chunk_id,
          start_ts: c.start_ts,
          end_ts: c.end_ts,
          url_with_ts: buildUrlWithTs(source.original_url, c.start_ts),
          context_prefix: c.context_prefix,
          text: c.text,
        })),
      };
    },

    async listKnowledgeSources(input) {
      let result: { total: number; items: McpKnowledgeSourceSummary[] };
      try {
        result = await repo.listSources({
          query: input.query,
          creator: input.creator,
          limit: input.limit,
          offset: input.offset,
        });
      } catch (e) {
        throw new McpRetrievalError(
          'list_sources_failed',
          `Failed to list knowledge sources: ${(e as Error).message}`,
          'Verify database availability or retry with simpler query parameters.',
        );
      }

      const count = result.items.length;
      const hasMore = input.offset + count < result.total;
      return {
        total: result.total,
        count,
        offset: input.offset,
        has_more: hasMore,
        next_offset: hasMore ? input.offset + count : null,
        items: result.items,
      };
    },
  };
}
