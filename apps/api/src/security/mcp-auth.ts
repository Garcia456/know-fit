import { createHash, timingSafeEqual } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { createRateLimiter, type RateLimiter } from './rate-limit.js';

export const MCP_RATE_LIMIT_DEFAULT = 60;

export type McpAuthResult =
  | { ok: true; keyId: string }
  | { ok: false; code: 'not_configured' | 'missing' | 'invalid'; message: string };

function digest(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

function positiveInt(raw: string | undefined, fallback: number): number {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

export function parseMcpApiKeys(env: NodeJS.ProcessEnv = process.env): string[] {
  const keys = new Set<string>();
  const rawKeys = env.MCP_API_KEYS;
  if (rawKeys) {
    for (const part of rawKeys.split(',')) {
      const trimmed = part.trim();
      if (trimmed) keys.add(trimmed);
    }
  }
  const invite = env.KNOWLEDGE_INVITE_CODE?.trim();
  if (invite) keys.add(invite);
  return [...keys];
}

export function extractBearerToken(header: string | string[] | undefined): string | null {
  const raw = Array.isArray(header) ? header[0] : header;
  if (!raw) return null;
  const match = /^Bearer\s+(.+)$/i.exec(raw.trim());
  if (!match?.[1]) return null;
  const token = match[1].trim();
  return token.length > 0 ? token : null;
}

export function verifyMcpBearer(
  authHeader: string | string[] | undefined,
  env: NodeJS.ProcessEnv = process.env,
): McpAuthResult {
  const keys = parseMcpApiKeys(env);
  if (keys.length === 0) {
    return { ok: false, code: 'not_configured', message: 'MCP authentication is not configured' };
  }

  const token = extractBearerToken(authHeader);
  if (!token) {
    return { ok: false, code: 'missing', message: 'Missing or invalid Authorization Bearer token' };
  }

  const givenDigest = digest(token);
  let matched = false;
  for (const key of keys) {
    if (timingSafeEqual(digest(key), givenDigest)) {
      matched = true;
    }
  }

  if (!matched) {
    return { ok: false, code: 'invalid', message: 'Invalid MCP API key' };
  }

  return { ok: true, keyId: givenDigest.toString('hex').slice(0, 16) };
}

export function createMcpRateLimiter(
  env: NodeJS.ProcessEnv = process.env,
  now: () => number = Date.now,
): RateLimiter | null {
  if (env.RATE_LIMIT_DISABLED === '1') return null;
  return createRateLimiter({
    limit: positiveInt(env.MCP_RATE_LIMIT_PER_MIN, MCP_RATE_LIMIT_DEFAULT),
    windowMs: 60_000,
    now,
  });
}

export interface McpAuthGuardOptions {
  env?: () => NodeJS.ProcessEnv;
  now?: () => number;
  limiter?: RateLimiter | null;
}

export function createMcpAuthGuard(options: McpAuthGuardOptions = {}) {
  const readEnv = options.env ?? (() => process.env);
  const limiter =
    options.limiter !== undefined
      ? options.limiter
      : createMcpRateLimiter(readEnv(), options.now ?? Date.now);

  return async function mcpAuthGuard(request: FastifyRequest, reply: FastifyReply): Promise<void> {
    const verdict = verifyMcpBearer(request.headers.authorization, readEnv());
    if (!verdict.ok) {
      reply.header('www-authenticate', 'Bearer');
      await reply.code(401).send({ error: 'unauthorized', message: verdict.message });
      return;
    }

    if (!limiter) return;
    const taken = limiter.take(verdict.keyId);
    if (!taken.allowed) {
      reply.header('retry-after', String(taken.retryAfterSec));
      await reply.code(429).send({ error: 'rate_limited', message: 'MCP rate limit exceeded' });
    }
  };
}
