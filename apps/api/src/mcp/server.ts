import { createMcpRetrieval, type McpRetrievalService } from './retrieval.js';
import { MCP_TOOL_DEFINITIONS, executeMcpTool } from './tools.js';

export const MCP_SERVER_INFO = {
  name: 'know-fit-knowledge-mcp',
  version: '1.0.0',
} as const;

export const MCP_SUPPORTED_PROTOCOL_VERSIONS = [
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
] as const;

export const MCP_DEFAULT_PROTOCOL_VERSION = MCP_SUPPORTED_PROTOCOL_VERSIONS[0];

type JsonRpcId = string | number | null;

interface JsonRpcSuccessResponse {
  jsonrpc: '2.0';
  id: JsonRpcId;
  result: unknown;
}

interface JsonRpcErrorResponse {
  jsonrpc: '2.0';
  id: JsonRpcId;
  error: {
    code: number;
    message: string;
    data?: unknown;
  };
}

type JsonRpcResponse = JsonRpcSuccessResponse | JsonRpcErrorResponse;

export interface McpHttpResult {
  statusCode: number;
  body: JsonRpcResponse | JsonRpcResponse[] | null;
}

export interface McpServerOptions {
  retrieval?: McpRetrievalService;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isValidId(value: unknown): value is JsonRpcId {
  return value === null || typeof value === 'string' || typeof value === 'number';
}

function rpcSuccess(id: JsonRpcId, result: unknown): JsonRpcSuccessResponse {
  return { jsonrpc: '2.0', id, result };
}

function rpcError(
  id: JsonRpcId,
  code: number,
  message: string,
  data?: unknown,
): JsonRpcErrorResponse {
  return {
    jsonrpc: '2.0',
    id,
    error: data === undefined ? { code, message } : { code, message, data },
  };
}

function negotiateProtocolVersion(params: Record<string, unknown> | undefined): string {
  const requested = params?.protocolVersion;
  if (
    typeof requested === 'string' &&
    (MCP_SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requested)
  ) {
    return requested;
  }
  return MCP_DEFAULT_PROTOCOL_VERSION;
}

export function createMcpRequestHandler(options: McpServerOptions = {}) {
  const retrieval = options.retrieval ?? createMcpRetrieval();

  async function handleSingleMessage(message: unknown): Promise<JsonRpcResponse | null> {
    if (!isRecord(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
      return rpcError(null, -32600, 'Invalid Request');
    }

    const hasId = Object.prototype.hasOwnProperty.call(message, 'id') && message.id !== undefined;
    if (hasId && !isValidId(message.id)) {
      return rpcError(null, -32600, 'Invalid Request');
    }

    const id: JsonRpcId = hasId ? (message.id as JsonRpcId) : null;
    const method = message.method;
    const params = isRecord(message.params) ? message.params : undefined;

    if (method === 'notifications/initialized') {
      return hasId ? rpcSuccess(id, {}) : null;
    }

    if (!hasId) {
      return null;
    }

    if (method === 'initialize') {
      return rpcSuccess(id, {
        protocolVersion: negotiateProtocolVersion(params),
        capabilities: { tools: {} },
        serverInfo: MCP_SERVER_INFO,
      });
    }

    if (method === 'server/discover') {
      return rpcSuccess(id, {
        protocolVersion: MCP_DEFAULT_PROTOCOL_VERSION,
        transport: 'streamable-http',
        stateless: true,
        serverInfo: MCP_SERVER_INFO,
        capabilities: { tools: {} },
        tools: MCP_TOOL_DEFINITIONS,
      });
    }

    if (method === 'ping') {
      return rpcSuccess(id, {});
    }

    if (method === 'tools/list') {
      return rpcSuccess(id, { tools: MCP_TOOL_DEFINITIONS });
    }

    if (method === 'tools/call') {
      if (!params || typeof params.name !== 'string' || params.name.trim().length === 0) {
        return rpcError(id, -32602, 'Invalid params: tools/call requires a non-empty tool name');
      }
      const result = await executeMcpTool(params.name.trim(), params.arguments, retrieval);
      return rpcSuccess(id, result);
    }

    return rpcError(id, -32601, `Method not found: ${method}`);
  }

  return async function handleMcpPayload(payload: unknown): Promise<McpHttpResult> {
    if (Array.isArray(payload)) {
      if (payload.length === 0) {
        return { statusCode: 400, body: rpcError(null, -32600, 'Invalid Request') };
      }
      const responses: JsonRpcResponse[] = [];
      for (const item of payload) {
        const res = await handleSingleMessage(item);
        if (res !== null) responses.push(res);
      }
      if (responses.length === 0) {
        return { statusCode: 202, body: null };
      }
      return { statusCode: 200, body: responses };
    }

    if (!isRecord(payload) || payload.jsonrpc !== '2.0' || typeof payload.method !== 'string') {
      return { statusCode: 400, body: rpcError(null, -32600, 'Invalid Request') };
    }

    const res = await handleSingleMessage(payload);
    if (res === null) {
      return { statusCode: 202, body: null };
    }
    return { statusCode: 200, body: res };
  };
}
