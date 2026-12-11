import { createHash, randomUUID } from 'node:crypto';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { responseGuard } from '../guardrails/rc.js';
import { createFakeEmbeddingClient } from '../kb/embedding.js';
import { createFakeRerankClient, type RerankClient } from '../kb/rerank.js';
import {
  createMcpAuthGuard,
  createMcpRateLimiter,
  parseMcpApiKeys,
  verifyMcpBearer,
} from '../security/mcp-auth.js';
import { buildServer } from '../server.js';
import { closeDb, getPool } from '../services/pool.js';
import {
  MCP_CONCISE_MAX_TEXT_CHARS,
  buildUrlWithTs,
  createMcpRetrieval,
  type McpKnowledgeRepo,
} from './retrieval.js';

const LONG_CHUNK_TEXT =
  '卧推的时候肩胛骨要保持稳定收紧，不要耸肩也不要把肘部过度外展，下降过程控制节奏触胸后再发力推起，连续稳定完成八到十二次标准动作。'.repeat(
    12,
  );

const SECRET_SAMPLE = 'sk-proj-1234567890abcdefghijklmnop';

function createFixtureRepo(): {
  repo: McpKnowledgeRepo;
  searchCalls: Parameters<McpKnowledgeRepo['searchChunks']>[0][];
  listCalls: Parameters<McpKnowledgeRepo['listSources']>[0][];
} {
  const searchCalls: Parameters<McpKnowledgeRepo['searchChunks']>[0][] = [];
  const listCalls: Parameters<McpKnowledgeRepo['listSources']>[0][] = [];

  const sourceA = '11111111-1111-4111-8111-111111111111';
  const sourceB = '22222222-2222-4222-8222-222222222222';
  const sourceC = '33333333-3333-4333-8333-333333333333';

  const chunkRows = [
    {
      chunk_id: 'aaaa0001-1111-4111-8111-111111111111',
      source_id: sourceA,
      creator: '教练甲',
      title: '卧推肩胛稳定拆解',
      original_url: 'https://www.douyin.com/video/bench-001',
      start_ts: 10,
      end_ts: 25,
      context_prefix: '[教练甲 · 卧推肩胛稳定拆解 · 第1段]',
      text: LONG_CHUNK_TEXT,
      similarity: 0.92,
    },
    {
      chunk_id: 'aaaa0002-1111-4111-8111-111111111111',
      source_id: sourceA,
      creator: '教练甲',
      title: '卧推肩胛稳定拆解',
      original_url: 'https://www.douyin.com/video/bench-001',
      start_ts: 25,
      end_ts: 42,
      context_prefix: '[教练甲 · 卧推肩胛稳定拆解 · 第2段]',
      text: '卧推第二段强调落点在胸骨下沿，手腕保持中立避免折腕。',
      similarity: 0.89,
    },
    {
      chunk_id: 'aaaa0003-1111-4111-8111-111111111111',
      source_id: sourceA,
      creator: '教练甲',
      title: '卧推肩胛稳定拆解',
      original_url: 'https://www.douyin.com/video/bench-001',
      start_ts: 42,
      end_ts: 60,
      context_prefix: '[教练甲 · 卧推肩胛稳定拆解 · 第3段]',
      text: '卧推第三段讲离心控制三秒与脚底蹬地驱动。',
      similarity: 0.87,
    },
    {
      chunk_id: 'bbbb0001-2222-4222-8222-222222222222',
      source_id: sourceB,
      creator: '教练乙',
      title: '上斜卧推与上胸刺激',
      original_url: 'https://www.douyin.com/video/incline-002',
      start_ts: 15,
      end_ts: 35,
      context_prefix: '[教练乙 · 上斜卧推与上胸刺激]',
      text: '上斜卧推凳子角度三十度更贴合上胸纤维走向，肩胛同样收稳。',
      similarity: 0.85,
    },
  ];

  const sourceList = [
    {
      source_id: sourceA,
      creator: '教练甲',
      title: '卧推肩胛稳定拆解',
      original_url: 'https://www.douyin.com/video/bench-001',
      chunk_count: 5,
    },
    {
      source_id: sourceB,
      creator: '教练乙',
      title: '上斜卧推与上胸刺激',
      original_url: 'https://www.douyin.com/video/incline-002',
      chunk_count: 3,
    },
    {
      source_id: sourceC,
      creator: '教练丙',
      title: '高位下拉背阔肌发力',
      original_url: 'https://www.douyin.com/video/lat-003',
      chunk_count: 4,
    },
  ];

  const sourceAChunks = [
    {
      chunk_id: 'aaaa0000-1111-4111-8111-111111111111',
      chunk_index: 0,
      start_ts: 0,
      end_ts: 10,
      context_prefix: '[教练甲 · 开场]',
      text: '今天拆解平板卧推的核心稳定要点。',
    },
    {
      chunk_id: 'aaaa0001-1111-4111-8111-111111111111',
      chunk_index: 1,
      start_ts: 10,
      end_ts: 25,
      context_prefix: '[教练甲 · 第1段]',
      text: '第一段讲肩胛骨后缩下沉。',
    },
    {
      chunk_id: 'aaaa0002-1111-4111-8111-111111111111',
      chunk_index: 2,
      start_ts: 25,
      end_ts: 42,
      context_prefix: '[教练甲 · 第2段]',
      text: '第二段讲杠铃落点与前臂垂直。',
    },
    {
      chunk_id: 'aaaa0003-1111-4111-8111-111111111111',
      chunk_index: 3,
      start_ts: 42,
      end_ts: 60,
      context_prefix: '[教练甲 · 第3段]',
      text: '第三段讲腿部驱动与核心憋气。',
    },
    {
      chunk_id: 'aaaa0004-1111-4111-8111-111111111111',
      chunk_index: 4,
      start_ts: 60,
      end_ts: 78,
      context_prefix: '[教练甲 · 结尾]',
      text: '最后提醒重量递增不要牺牲标准轨迹。',
    },
  ];

  const repo: McpKnowledgeRepo = {
    async searchChunks(input) {
      searchCalls.push(input);
      if (input.creator) {
        return chunkRows.filter((row) => row.creator.includes(input.creator!));
      }
      return chunkRows;
    },
    async loadSourceWithChunks(sourceId) {
      if (sourceId !== sourceA) return null;
      return {
        source_id: sourceA,
        creator: '教练甲',
        title: '卧推肩胛稳定拆解',
        original_url: 'https://www.douyin.com/video/bench-001',
        chunks: sourceAChunks,
      };
    },
    async listSources(input) {
      listCalls.push(input);
      const filtered = sourceList.filter((item) => {
        if (input.creator && !item.creator.includes(input.creator)) return false;
        if (
          input.query &&
          !item.title.includes(input.query) &&
          !item.creator.includes(input.query)
        ) {
          return false;
        }
        return true;
      });
      return {
        total: filtered.length,
        items: filtered.slice(input.offset, input.offset + input.limit),
      };
    },
  };

  return { repo, searchCalls, listCalls };
}

afterEach(() => {
  responseGuard.setTexts([]);
  vi.restoreAllMocks();
});

afterAll(async () => {
  await closeDb();
});

describe('MCP Bearer auth and rate limiting', () => {
  it('parses comma-separated MCP_API_KEYS and KNOWLEDGE_INVITE_CODE', () => {
    expect(
      parseMcpApiKeys({
        MCP_API_KEYS: ' key-1 , key-2, ,key-1 ',
        KNOWLEDGE_INVITE_CODE: ' invite-code ',
      }),
    ).toEqual(['key-1', 'key-2', 'invite-code']);
    expect(parseMcpApiKeys({})).toEqual([]);
  });

  it('validates Bearer tokens against MCP_API_KEYS and KNOWLEDGE_INVITE_CODE', () => {
    expect(verifyMcpBearer('Bearer any', {})).toMatchObject({ ok: false, code: 'not_configured' });
    expect(verifyMcpBearer(undefined, { MCP_API_KEYS: 'k1,k2' })).toMatchObject({
      ok: false,
      code: 'missing',
    });
    expect(verifyMcpBearer('Basic abc', { MCP_API_KEYS: 'k1,k2' })).toMatchObject({
      ok: false,
      code: 'missing',
    });
    expect(verifyMcpBearer('Bearer wrong', { MCP_API_KEYS: 'k1,k2' })).toMatchObject({
      ok: false,
      code: 'invalid',
    });
    expect(verifyMcpBearer('Bearer k2', { MCP_API_KEYS: 'k1,k2' })).toMatchObject({ ok: true });
    expect(
      verifyMcpBearer('bearer invite-123', { KNOWLEDGE_INVITE_CODE: 'invite-123' }),
    ).toMatchObject({ ok: true });
  });

  it('enforces per-key rate limit and returns 429 with Retry-After', async () => {
    let nowMs = 10_000;
    const env: NodeJS.ProcessEnv = {
      MCP_API_KEYS: 'alpha-key,beta-key',
      MCP_RATE_LIMIT_PER_MIN: '2',
    };
    const { repo } = createFixtureRepo();
    const retrieval = createMcpRetrieval({
      repo,
      embedder: createFakeEmbeddingClient(),
      reranker: createFakeRerankClient(),
    });
    const app = await buildServer({
      mcp: {
        auth: {
          env: () => env,
          limiter: createMcpRateLimiter(env, () => nowMs),
        },
        server: { retrieval },
      },
    });

    const payload = { jsonrpc: '2.0', id: 1, method: 'ping' };

    const unauthorized = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { authorization: 'Bearer bad-key' },
      payload,
    });
    expect(unauthorized.statusCode).toBe(401);

    const r1 = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { authorization: 'Bearer alpha-key' },
      payload,
    });
    expect(r1.statusCode).toBe(200);

    const r2 = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { authorization: 'Bearer alpha-key' },
      payload,
    });
    expect(r2.statusCode).toBe(200);

    const r3 = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { authorization: 'Bearer alpha-key' },
      payload,
    });
    expect(r3.statusCode).toBe(429);
    expect(Number(r3.headers['retry-after'])).toBeGreaterThanOrEqual(1);

    const otherKey = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { authorization: 'Bearer beta-key' },
      payload,
    });
    expect(otherKey.statusCode).toBe(200);

    nowMs += 60_000;
    const afterWindow = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { authorization: 'Bearer alpha-key' },
      payload,
    });
    expect(afterWindow.statusCode).toBe(200);

    await app.close();
  });
});

describe('MCP Streamable HTTP protocol and tools', () => {
  async function createTestApp(reranker: RerankClient = createFakeRerankClient()) {
    const fixture = createFixtureRepo();
    const retrieval = createMcpRetrieval({
      repo: fixture.repo,
      embedder: createFakeEmbeddingClient(),
      reranker,
    });
    const env: NodeJS.ProcessEnv = {
      MCP_API_KEYS: 'mcp-secret-1,mcp-secret-2',
      KNOWLEDGE_INVITE_CODE: 'shared-invite',
      RATE_LIMIT_DISABLED: '1',
    };
    const app = await buildServer({
      mcp: {
        auth: {
          env: () => env,
          limiter: null,
        },
        server: { retrieval },
      },
    });
    return { app, fixture };
  }

  it('handles GET/DELETE 405, initialize, notifications/initialized, server/discover, ping, tools/list', async () => {
    const { app } = await createTestApp();

    const getRes = await app.inject({ method: 'GET', url: '/mcp' });
    expect(getRes.statusCode).toBe(405);
    expect(getRes.headers.allow).toBe('POST');

    const delRes = await app.inject({ method: 'DELETE', url: '/mcp' });
    expect(delRes.statusCode).toBe(405);

    const initRes = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { authorization: 'Bearer mcp-secret-1' },
      payload: {
        jsonrpc: '2.0',
        id: 'init-1',
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'codex', version: '1.0.0' },
        },
      },
    });
    expect(initRes.statusCode).toBe(200);
    expect(initRes.json()).toEqual({
      jsonrpc: '2.0',
      id: 'init-1',
      result: {
        protocolVersion: '2025-03-26',
        capabilities: { tools: {} },
        serverInfo: {
          name: 'know-fit-knowledge-mcp',
          version: '1.0.0',
        },
      },
    });

    const notifRes = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { authorization: 'Bearer shared-invite' },
      payload: {
        jsonrpc: '2.0',
        method: 'notifications/initialized',
      },
    });
    expect(notifRes.statusCode).toBe(202);

    const discoverRes = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { authorization: 'Bearer mcp-secret-2' },
      payload: {
        jsonrpc: '2.0',
        id: 2,
        method: 'server/discover',
      },
    });
    expect(discoverRes.statusCode).toBe(200);
    expect(discoverRes.json().result).toMatchObject({
      transport: 'streamable-http',
      stateless: true,
      capabilities: { tools: {} },
      serverInfo: { name: 'know-fit-knowledge-mcp' },
    });
    expect(discoverRes.json().result.tools).toHaveLength(3);

    const pingRes = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { authorization: 'Bearer mcp-secret-1' },
      payload: { jsonrpc: '2.0', id: 3, method: 'ping' },
    });
    expect(pingRes.statusCode).toBe(200);
    expect(pingRes.json()).toEqual({ jsonrpc: '2.0', id: 3, result: {} });

    const listRes = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { authorization: 'Bearer mcp-secret-1' },
      payload: { jsonrpc: '2.0', id: 4, method: 'tools/list' },
    });
    expect(listRes.statusCode).toBe(200);
    const tools = listRes.json().result.tools as {
      name: string;
      title: string;
      description: string;
      annotations: Record<string, boolean>;
    }[];
    expect(tools.map((t) => t.name)).toEqual([
      'search_knowledge',
      'get_source_context',
      'list_knowledge_sources',
    ]);
    for (const tool of tools) {
      expect(tool.title.length).toBeGreaterThan(0);
      expect(tool.description.length).toBeGreaterThan(20);
      expect(tool.annotations).toEqual({
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      });
    }

    const unknownMethod = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { authorization: 'Bearer mcp-secret-1' },
      payload: { jsonrpc: '2.0', id: 5, method: 'resources/list' },
    });
    expect(unknownMethod.statusCode).toBe(200);
    expect(unknownMethod.json().error.code).toBe(-32601);

    const invalidReq = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { authorization: 'Bearer mcp-secret-1' },
      payload: { hello: 'world' },
    });
    expect(invalidReq.statusCode).toBe(400);
    expect(invalidReq.json().error.code).toBe(-32600);

    await app.close();
  });

  it('executes search_knowledge with source quota, concise truncation, and rerank fallback', async () => {
    const failingReranker: RerankClient = {
      model: 'failing-rerank',
      async rerank() {
        throw new Error('rerank upstream timeout');
      },
    };
    const { app, fixture } = await createTestApp(failingReranker);

    const conciseRes = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { authorization: 'Bearer mcp-secret-1' },
      payload: {
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/call',
        params: {
          name: 'search_knowledge',
          arguments: {
            query: '卧推肩胛稳定',
            exercise_tags: ['bench_press'],
            limit: 3,
            response_format: 'concise',
          },
        },
      },
    });
    expect(conciseRes.statusCode).toBe(200);
    const conciseBody = conciseRes.json().result;
    expect(conciseBody.isError).toBe(false);
    expect(conciseBody.structuredContent.total_candidates).toBe(4);
    expect(conciseBody.structuredContent.count).toBe(3);
    const items = conciseBody.structuredContent.items as {
      source_id: string;
      url_with_ts: string;
      text: string;
      score: number;
    }[];
    const sourceACount = items.filter(
      (i) => i.source_id === '11111111-1111-4111-8111-111111111111',
    ).length;
    expect(sourceACount).toBe(2);
    expect(items[0]!.text.length).toBeLessThanOrEqual(MCP_CONCISE_MAX_TEXT_CHARS);
    expect(items[0]!.url_with_ts).toBe('https://www.douyin.com/video/bench-001#t=10');
    expect(items[0]!.score).toBe(0.92);
    expect(JSON.stringify(conciseBody).length).toBeLessThan(50_000);
    expect(fixture.searchCalls[0]?.exerciseTags).toEqual(['bench_press']);

    const detailedRes = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { authorization: 'Bearer mcp-secret-1' },
      payload: {
        jsonrpc: '2.0',
        id: 11,
        method: 'tools/call',
        params: {
          name: 'search_knowledge',
          arguments: {
            query: '卧推肩胛稳定',
            limit: 1,
            response_format: 'detailed',
          },
        },
      },
    });
    expect(detailedRes.statusCode).toBe(200);
    const detailedItem = detailedRes.json().result.structuredContent.items[0];
    expect(detailedItem.text.length).toBeGreaterThan(MCP_CONCISE_MAX_TEXT_CHARS);

    const invalidArgsRes = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { authorization: 'Bearer mcp-secret-1' },
      payload: {
        jsonrpc: '2.0',
        id: 12,
        method: 'tools/call',
        params: {
          name: 'search_knowledge',
          arguments: { query: '   ', limit: 99 },
        },
      },
    });
    expect(invalidArgsRes.statusCode).toBe(200);
    expect(invalidArgsRes.json().result.isError).toBe(true);
    expect(invalidArgsRes.json().result.structuredContent.error).toBe('invalid_arguments');

    await app.close();
  });

  it('executes get_source_context by chunk_id and around_ts_sec and handles missing targets', async () => {
    const { app } = await createTestApp();
    const sourceA = '11111111-1111-4111-8111-111111111111';

    const byChunk = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { authorization: 'Bearer mcp-secret-1' },
      payload: {
        jsonrpc: '2.0',
        id: 20,
        method: 'tools/call',
        params: {
          name: 'get_source_context',
          arguments: {
            source_id: sourceA,
            chunk_id: 'aaaa0002-1111-4111-8111-111111111111',
            window_chunks: 1,
          },
        },
      },
    });
    expect(byChunk.statusCode).toBe(200);
    const byChunkResult = byChunk.json().result;
    expect(byChunkResult.isError).toBe(false);
    expect(byChunkResult.structuredContent.chunks.map((c: { start_ts: number }) => c.start_ts)).toEqual([
      10,
      25,
      42,
    ]);

    const byTs = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { authorization: 'Bearer mcp-secret-1' },
      payload: {
        jsonrpc: '2.0',
        id: 21,
        method: 'tools/call',
        params: {
          name: 'get_source_context',
          arguments: {
            source_id: sourceA,
            around_ts_sec: 45,
            window_chunks: 1,
          },
        },
      },
    });
    expect(byTs.statusCode).toBe(200);
    expect(
      byTs.json().result.structuredContent.chunks.map((c: { start_ts: number }) => c.start_ts),
    ).toEqual([25, 42, 60]);

    const missingSource = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { authorization: 'Bearer mcp-secret-1' },
      payload: {
        jsonrpc: '2.0',
        id: 22,
        method: 'tools/call',
        params: {
          name: 'get_source_context',
          arguments: {
            source_id: '99999999-9999-4999-8999-999999999999',
            around_ts_sec: 10,
          },
        },
      },
    });
    expect(missingSource.statusCode).toBe(200);
    expect(missingSource.json().result.isError).toBe(true);
    expect(missingSource.json().result.content[0].text).toContain('list_knowledge_sources');
    expect(missingSource.json().result.content[0].text).toContain('search_knowledge');

    const missingChunk = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { authorization: 'Bearer mcp-secret-1' },
      payload: {
        jsonrpc: '2.0',
        id: 23,
        method: 'tools/call',
        params: {
          name: 'get_source_context',
          arguments: {
            source_id: sourceA,
            chunk_id: 'not-exist',
          },
        },
      },
    });
    expect(missingChunk.statusCode).toBe(200);
    expect(missingChunk.json().result.isError).toBe(true);
    expect(missingChunk.json().result.content[0].text).toContain('search_knowledge');

    const missingAnchor = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { authorization: 'Bearer mcp-secret-1' },
      payload: {
        jsonrpc: '2.0',
        id: 24,
        method: 'tools/call',
        params: {
          name: 'get_source_context',
          arguments: { source_id: sourceA },
        },
      },
    });
    expect(missingAnchor.statusCode).toBe(200);
    expect(missingAnchor.json().result.isError).toBe(true);

    await app.close();
  });

  it('executes list_knowledge_sources with pagination and filters', async () => {
    const { app } = await createTestApp();

    const page1 = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { authorization: 'Bearer mcp-secret-1' },
      payload: {
        jsonrpc: '2.0',
        id: 30,
        method: 'tools/call',
        params: {
          name: 'list_knowledge_sources',
          arguments: { limit: 2, offset: 0 },
        },
      },
    });
    expect(page1.statusCode).toBe(200);
    expect(page1.json().result.isError).toBe(false);
    expect(page1.json().result.structuredContent).toMatchObject({
      total: 3,
      count: 2,
      offset: 0,
      has_more: true,
      next_offset: 2,
    });

    const page2 = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { authorization: 'Bearer mcp-secret-1' },
      payload: {
        jsonrpc: '2.0',
        id: 31,
        method: 'tools/call',
        params: {
          name: 'list_knowledge_sources',
          arguments: { limit: 2, offset: 2 },
        },
      },
    });
    expect(page2.statusCode).toBe(200);
    expect(page2.json().result.structuredContent).toMatchObject({
      total: 3,
      count: 1,
      offset: 2,
      has_more: false,
      next_offset: null,
    });

    const unknownTool = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { authorization: 'Bearer mcp-secret-1' },
      payload: {
        jsonrpc: '2.0',
        id: 32,
        method: 'tools/call',
        params: { name: 'delete_everything', arguments: {} },
      },
    });
    expect(unknownTool.statusCode).toBe(200);
    expect(unknownTool.json().result.isError).toBe(true);

    await app.close();
  });

  it('bypasses R-C full-text guard only on /mcp while blocking non-MCP routes and still scrubbing secrets', async () => {
    const { app } = await createTestApp();

    app.get('/ready-rc-probe', async () => ({ leaked: LONG_CHUNK_TEXT }));

    responseGuard.setTexts([LONG_CHUNK_TEXT]);

    const mcpRes = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { authorization: 'Bearer mcp-secret-1' },
      payload: {
        jsonrpc: '2.0',
        id: 40,
        method: 'tools/call',
        params: {
          name: 'search_knowledge',
          arguments: { query: '卧推', limit: 1, response_format: 'detailed' },
        },
      },
    });
    expect(mcpRes.statusCode).toBe(200);
    expect(mcpRes.json().result.structuredContent.items[0].text).toContain('卧推的时候肩胛骨要保持稳定收紧');

    const webAuthCheck = await app.inject({
      method: 'GET',
      url: '/profile',
    });
    expect(webAuthCheck.statusCode).toBe(401);

    const probeWithoutAuth = await app.inject({
      method: 'GET',
      url: '/ready-rc-probe',
    });
    expect(probeWithoutAuth.statusCode).toBe(401);

    await app.close();

    const leakRepo: McpKnowledgeRepo = {
      async searchChunks() {
        return [
          {
            chunk_id: 'cccc0001-1111-4111-8111-111111111111',
            source_id: '11111111-1111-4111-8111-111111111111',
            creator: '教练甲',
            title: '密钥脱敏验证',
            original_url: 'https://www.douyin.com/video/sec-001',
            start_ts: 0,
            end_ts: 10,
            context_prefix: '[脱敏验证]',
            text: `正文里不应漏出 ${SECRET_SAMPLE}`,
            similarity: 0.9,
          },
        ];
      },
      async loadSourceWithChunks() {
        return null;
      },
      async listSources() {
        return { total: 0, items: [] };
      },
    };
    const env: NodeJS.ProcessEnv = { MCP_API_KEYS: 'mcp-secret-1', RATE_LIMIT_DISABLED: '1' };
    const app2 = await buildServer({
      mcp: {
        auth: { env: () => env, limiter: null },
        server: {
          retrieval: createMcpRetrieval({
            repo: leakRepo,
            embedder: createFakeEmbeddingClient(),
            reranker: createFakeRerankClient(),
          }),
        },
      },
    });

    app2.get('/health-leak-test', async () => ({ leaked: LONG_CHUNK_TEXT }));
    const nonMcpHealth = await app2.inject({
      method: 'GET',
      url: '/health',
    });
    expect(nonMcpHealth.statusCode).toBe(200);

    const scrubRes = await app2.inject({
      method: 'POST',
      url: '/mcp',
      headers: { authorization: 'Bearer mcp-secret-1' },
      payload: {
        jsonrpc: '2.0',
        id: 41,
        method: 'tools/call',
        params: { name: 'search_knowledge', arguments: { query: '脱敏', limit: 1 } },
      },
    });
    expect(scrubRes.statusCode).toBe(200);
    expect(scrubRes.body).not.toContain(SECRET_SAMPLE);

    await app2.close();
  });

  it('blocks non-MCP public route when response contains indexed chunk text', async () => {
    const env: NodeJS.ProcessEnv = { MCP_API_KEYS: 'mcp-secret-1', RATE_LIMIT_DISABLED: '1' };
    const app = await buildServer({
      mcp: {
        auth: { env: () => env, limiter: null },
      },
    });

    app.get('/auth/login', async () => ({ status: 'ok', leaked: LONG_CHUNK_TEXT }));

    responseGuard.setTexts([LONG_CHUNK_TEXT]);

    const res = await app.inject({ method: 'GET', url: '/auth/login' });
    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({ error: 'response_guard' });

    await app.close();
  });

  it('builds timestamped URLs cleanly', () => {
    expect(buildUrlWithTs('https://www.douyin.com/video/123', 42.9)).toBe(
      'https://www.douyin.com/video/123#t=42',
    );
    expect(buildUrlWithTs('https://www.douyin.com/video/123', 0)).toBe(
      'https://www.douyin.com/video/123',
    );
  });

  it('handles createMcpAuthGuard default env fallback', async () => {
    const guard = createMcpAuthGuard({ env: () => ({}), limiter: null });
    const headers: Record<string, string> = {};
    let statusCode = 200;
    let body: unknown = null;
    const reply = {
      header(k: string, v: string) {
        headers[k] = v;
        return reply;
      },
      code(c: number) {
        statusCode = c;
        return reply;
      },
      async send(b: unknown) {
        body = b;
        return reply;
      },
    };
    await guard({ headers: {} } as any, reply as any);
    expect(statusCode).toBe(401);
    expect(headers['www-authenticate']).toBe('Bearer');
    expect(body).toMatchObject({ error: 'unauthorized' });
  });
});

describe('MCP Postgres retrieval integration', () => {
  it('queries indexable sources and chunks via pgvector and excludes retired sources', async () => {
    const pool = getPool();
    try {
      await pool.query('SELECT 1');
    } catch {
      return;
    }

    const prefix = `mcp-test-${randomUUID().slice(0, 8)}`;
    const creator = `MCP集成博主-${prefix}`;
    const embedder = createFakeEmbeddingClient();
    const okKey = `${prefix}-ok`;
    const retiredKey = `${prefix}-retired`;
    const createdSourceIds: string[] = [];

    try {
      const okSource = await pool.query<{ id: string }>(
        `INSERT INTO knowledge_source
          (creator, platform, video_id, title, original_url, platform_video_key,
           subtitle_source, fetched_at, robots_checked_at, robots_allowed, is_indexable, compliance_status)
         VALUES ($1, 'douyin', $2, $3, $4, $5, 'asr', now(), now(), null, true, 'ok')
         RETURNING id`,
        [
          creator,
          okKey,
          `深蹲离心控制要点-${prefix}`,
          `https://www.douyin.com/video/${okKey}`,
          okKey,
        ],
      );
      const okSourceId = okSource.rows[0]!.id;
      createdSourceIds.push(okSourceId);

      const retiredSource = await pool.query<{ id: string }>(
        `INSERT INTO knowledge_source
          (creator, platform, video_id, title, original_url, platform_video_key,
           subtitle_source, fetched_at, robots_checked_at, robots_allowed, is_indexable, compliance_status)
         VALUES ($1, 'douyin', $2, $3, $4, $5, 'asr', now(), now(), null, false, 'retired')
         RETURNING id`,
        [
          creator,
          retiredKey,
          `已下架视频-${prefix}`,
          `https://www.douyin.com/video/${retiredKey}`,
          retiredKey,
        ],
      );
      createdSourceIds.push(retiredSource.rows[0]!.id);

      const texts = [
        '深蹲启动时先吸气绷紧核心，髋膝协同屈曲下蹲。',
        '深蹲离心控制两到三秒，膝盖顺着脚尖方向稳定发力。',
        '深蹲底部保持躯干稳定，起身时脚掌全掌踩实地面推起。',
      ];
      const vectors = await embedder.embed(texts);
      const chunkIds: string[] = [];

      for (let i = 0; i < texts.length; i++) {
        const text = texts[i]!;
        const hash = createHash('sha256').update(text).digest('hex');
        const inserted = await pool.query<{ id: string }>(
          `INSERT INTO knowledge_chunk
            (source_id, chunk_index, segment_key, text, context_prefix, start_ts, end_ts,
             topic_tags, exercise_tags, claim_type, is_citable, asr_confidence,
             content_hash, embedding_model, embedding)
           VALUES ($1, $2, $3, $4, $5, $6, $7, '{}', $8::text[], '陈述', true, 0.95, $9, $10, $11::vector)
           RETURNING id`,
          [
            okSourceId,
            i,
            `p1-${i * 15}`,
            text,
            `[${creator} · 第${i + 1}段]`,
            i * 15,
            i * 15 + 14,
            ['squat'],
            hash,
            embedder.model,
            `[${vectors[i]!.join(',')}]`,
          ],
        );
        chunkIds.push(inserted.rows[0]!.id);
      }

      const env: NodeJS.ProcessEnv = {
        MCP_API_KEYS: 'db-test-key',
        RATE_LIMIT_DISABLED: '1',
      };
      const app = await buildServer({
        mcp: {
          auth: { env: () => env, limiter: null },
          server: {
            retrieval: createMcpRetrieval({
              embedder,
              reranker: createFakeRerankClient(),
            }),
          },
        },
      });

      const listRes = await app.inject({
        method: 'POST',
        url: '/mcp',
        headers: { authorization: 'Bearer db-test-key' },
        payload: {
          jsonrpc: '2.0',
          id: 101,
          method: 'tools/call',
          params: {
            name: 'list_knowledge_sources',
            arguments: { creator, limit: 10, offset: 0 },
          },
        },
      });
      expect(listRes.statusCode).toBe(200);
      expect(listRes.json().result.isError).toBe(false);
      expect(listRes.json().result.structuredContent).toMatchObject({
        total: 1,
        count: 1,
        has_more: false,
        next_offset: null,
      });
      expect(listRes.json().result.structuredContent.items[0]).toMatchObject({
        source_id: okSourceId,
        chunk_count: 3,
      });

      const searchRes = await app.inject({
        method: 'POST',
        url: '/mcp',
        headers: { authorization: 'Bearer db-test-key' },
        payload: {
          jsonrpc: '2.0',
          id: 102,
          method: 'tools/call',
          params: {
            name: 'search_knowledge',
            arguments: {
              query: '深蹲离心控制',
              creator,
              exercise_tags: ['squat'],
              limit: 2,
            },
          },
        },
      });
      expect(searchRes.statusCode).toBe(200);
      expect(searchRes.json().result.isError).toBe(false);
      expect(searchRes.json().result.structuredContent.count).toBe(2);
      expect(searchRes.json().result.structuredContent.items[0].source_id).toBe(okSourceId);

      const ctxRes = await app.inject({
        method: 'POST',
        url: '/mcp',
        headers: { authorization: 'Bearer db-test-key' },
        payload: {
          jsonrpc: '2.0',
          id: 103,
          method: 'tools/call',
          params: {
            name: 'get_source_context',
            arguments: {
              source_id: okSourceId,
              chunk_id: chunkIds[1],
              window_chunks: 1,
            },
          },
        },
      });
      expect(ctxRes.statusCode).toBe(200);
      expect(ctxRes.json().result.isError).toBe(false);
      expect(
        ctxRes.json().result.structuredContent.chunks.map((c: { chunk_id: string }) => c.chunk_id),
      ).toEqual(chunkIds);

      await app.close();
    } finally {
      if (createdSourceIds.length > 0) {
        await pool.query('DELETE FROM knowledge_source WHERE id = ANY($1::uuid[])', [
          createdSourceIds,
        ]);
      }
    }
  });
});
