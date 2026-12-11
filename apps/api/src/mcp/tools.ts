import { z } from 'zod';
import {
  McpRetrievalError,
  type GetSourceContextOutput,
  type ListKnowledgeSourcesOutput,
  type McpRetrievalService,
  type SearchKnowledgeOutput,
} from './retrieval.js';

export interface McpToolAnnotations {
  readOnlyHint: true;
  destructiveHint: false;
  idempotentHint: true;
  openWorldHint: false;
}

export interface McpToolDefinition {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: McpToolAnnotations;
}

export interface McpToolCallResult {
  content: { type: 'text'; text: string }[];
  structuredContent: Record<string, unknown>;
  isError: boolean;
}

const READ_ONLY_ANNOTATIONS: McpToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

export const SearchKnowledgeArgsSchema = z.object({
  query: z.string().trim().min(1, 'query must be a non-empty string'),
  exercise_tags: z.array(z.string().trim().min(1)).optional(),
  creator: z.string().trim().min(1).optional(),
  limit: z.number().int().min(1).max(10).default(5),
  response_format: z.enum(['concise', 'detailed']).default('concise'),
});

export const GetSourceContextArgsSchema = z.object({
  source_id: z.string().trim().min(1, 'source_id must be a non-empty string'),
  chunk_id: z.string().trim().min(1).optional(),
  around_ts_sec: z.number().finite().min(0).optional(),
  window_chunks: z.number().int().min(1).max(3).default(2),
});

export const ListKnowledgeSourcesArgsSchema = z.object({
  query: z.string().trim().min(1).optional(),
  creator: z.string().trim().min(1).optional(),
  limit: z.number().int().min(1).max(50).default(20),
  offset: z.number().int().min(0).default(0),
});

export const MCP_TOOL_DEFINITIONS: readonly McpToolDefinition[] = [
  {
    name: 'search_knowledge',
    title: 'Search Knowledge Base',
    description:
      'Searches indexed fitness knowledge chunks using vector similarity and reranking with optional creator and exercise tag filters. Returns ranked chunk passages with source metadata, timestamps, relevance scores, and context prefixes in concise or detailed format. Does not generate LLM answers, modify records, or access external data outside the configured retrieval store.',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          minLength: 1,
          description: 'Search query text for semantic retrieval.',
        },
        exercise_tags: {
          type: 'array',
          items: { type: 'string', minLength: 1 },
          description: 'Optional exercise tags used to filter matching chunks.',
        },
        creator: {
          type: 'string',
          minLength: 1,
          description: 'Optional creator name filter supporting exact or substring match.',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 10,
          default: 5,
          description: 'Maximum number of chunks to return (1-10).',
        },
        response_format: {
          type: 'string',
          enum: ['concise', 'detailed'],
          default: 'concise',
          description: 'Output verbosity level: concise or detailed.',
        },
      },
      required: ['query'],
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: 'get_source_context',
    title: 'Get Source Chunk Context',
    description:
      'Retrieves adjacent transcript chunks around a target chunk ID or timestamp within a single indexed knowledge source ordered by start time. Returns source metadata alongside the surrounding chunk window with timestamps, links, context prefixes, and chunk text. Does not search across other sources, invoke an LLM, or modify stored knowledge.',
    inputSchema: {
      type: 'object',
      properties: {
        source_id: {
          type: 'string',
          minLength: 1,
          description: 'Identifier of the knowledge source.',
        },
        chunk_id: {
          type: 'string',
          minLength: 1,
          description: 'Target chunk identifier within the source.',
        },
        around_ts_sec: {
          type: 'number',
          minimum: 0,
          description: 'Target timestamp in seconds used when chunk_id is omitted.',
        },
        window_chunks: {
          type: 'integer',
          minimum: 1,
          maximum: 3,
          default: 2,
          description: 'Number of adjacent chunks to include before and after the target (1-3).',
        },
      },
      required: ['source_id'],
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: 'list_knowledge_sources',
    title: 'List Knowledge Sources',
    description:
      'Lists indexed and compliant knowledge sources stored in the database with optional query or creator filtering and offset pagination. Returns total counts, pagination flags, and source metadata including creator, title, original URL, and chunk count. Does not return chunk transcripts, execute vector search, or modify database rows.',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          minLength: 1,
          description: 'Optional keyword filter matched against title, creator, or topic domain.',
        },
        creator: {
          type: 'string',
          minLength: 1,
          description: 'Optional creator name filter supporting exact or substring match.',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 50,
          default: 20,
          description: 'Maximum number of sources per page (1-50).',
        },
        offset: {
          type: 'integer',
          minimum: 0,
          default: 0,
          description: 'Pagination offset starting at 0.',
        },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
];

function toolError(
  error: string,
  message: string,
  hint: string,
  extra: Record<string, unknown> = {},
): McpToolCallResult {
  return {
    content: [{ type: 'text', text: `${message} Next step: ${hint}` }],
    structuredContent: { error, message, hint, ...extra },
    isError: true,
  };
}

function formatSearchText(
  result: SearchKnowledgeOutput,
  format: 'concise' | 'detailed',
): string {
  if (result.count === 0) {
    return 'No matching knowledge chunks found.';
  }
  const lines = [`Found ${result.count} of ${result.total_candidates} candidates:`];
  for (const [idx, item] of result.items.entries()) {
    const header = `[${idx + 1}] ${item.title} — ${item.creator} (${item.start_ts}s-${item.end_ts}s, score=${item.score})`;
    if (format === 'concise') {
      lines.push(`${header}\n${item.url_with_ts}\n${item.text}`);
    } else {
      lines.push(
        `${header}\nsource_id=${item.source_id} chunk_id=${item.chunk_id}\n${item.url_with_ts}\n${item.context_prefix}\n${item.text}`,
      );
    }
  }
  return lines.join('\n\n');
}

function formatSourceContextText(result: GetSourceContextOutput): string {
  const lines = [
    `${result.title} — ${result.creator} (${result.source_id})`,
    result.original_url,
  ];
  for (const chunk of result.chunks) {
    lines.push(
      `[${chunk.start_ts}s-${chunk.end_ts}s] (${chunk.chunk_id}) ${chunk.url_with_ts}\n${chunk.context_prefix}\n${chunk.text}`,
    );
  }
  return lines.join('\n\n');
}

function formatSourcesText(result: ListKnowledgeSourcesOutput): string {
  if (result.count === 0) {
    return `No knowledge sources found (total=${result.total}, offset=${result.offset}).`;
  }
  const lines = [
    `Showing ${result.count} of ${result.total} sources (offset=${result.offset}, has_more=${result.has_more}):`,
  ];
  for (const item of result.items) {
    lines.push(
      `- ${item.title} — ${item.creator} (${item.chunk_count} chunks) [${item.source_id}] ${item.original_url}`,
    );
  }
  return lines.join('\n');
}

function validationError(toolName: string, err: z.ZodError): McpToolCallResult {
  const details = err.issues
    .map((issue) => `${issue.path.join('.') || 'arguments'}: ${issue.message}`)
    .join('; ');
  return toolError(
    'invalid_arguments',
    `Invalid arguments for ${toolName}: ${details}`,
    `Check the ${toolName} input schema via tools/list and retry with valid arguments.`,
    { issues: err.issues.map((i) => ({ path: i.path, message: i.message })) },
  );
}

export async function executeMcpTool(
  name: string,
  rawArgs: unknown,
  retrieval: McpRetrievalService,
): Promise<McpToolCallResult> {
  const args = rawArgs === undefined || rawArgs === null ? {} : rawArgs;

  try {
    if (name === 'search_knowledge') {
      const parsed = SearchKnowledgeArgsSchema.safeParse(args);
      if (!parsed.success) return validationError(name, parsed.error);
      const result = await retrieval.searchKnowledge(parsed.data);
      return {
        content: [{ type: 'text', text: formatSearchText(result, parsed.data.response_format) }],
        structuredContent: result as unknown as Record<string, unknown>,
        isError: false,
      };
    }

    if (name === 'get_source_context') {
      const parsed = GetSourceContextArgsSchema.safeParse(args);
      if (!parsed.success) return validationError(name, parsed.error);
      const result = await retrieval.getSourceContext(parsed.data);
      return {
        content: [{ type: 'text', text: formatSourceContextText(result) }],
        structuredContent: result as unknown as Record<string, unknown>,
        isError: false,
      };
    }

    if (name === 'list_knowledge_sources') {
      const parsed = ListKnowledgeSourcesArgsSchema.safeParse(args);
      if (!parsed.success) return validationError(name, parsed.error);
      const result = await retrieval.listKnowledgeSources(parsed.data);
      return {
        content: [{ type: 'text', text: formatSourcesText(result) }],
        structuredContent: result as unknown as Record<string, unknown>,
        isError: false,
      };
    }

    return toolError(
      'unknown_tool',
      `Unknown tool "${name}".`,
      'Call tools/list to inspect available tools: search_knowledge, get_source_context, list_knowledge_sources.',
    );
  } catch (e) {
    if (e instanceof McpRetrievalError) {
      return toolError(e.code, e.message, e.hint);
    }
    const message = e instanceof Error ? e.message : 'Unexpected tool execution error';
    return toolError(
      'tool_execution_error',
      message,
      'Retry the request or verify input arguments and knowledge base availability.',
    );
  }
}
