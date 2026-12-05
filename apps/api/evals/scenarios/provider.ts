/**
 * promptfoo provider —— 产品级场景评测（单轮 / 多轮），直接打 `POST /turns`。
 *
 * 与 turn-cost / turn-usage 的区别：那两组是**链路成本副本**，不落库；
 * 这里走真实 HTTP 链路，断言的是「用户看到的卡片 + 库里真的写成了什么」。
 *
 * 每个用例的 `turns` 按顺序回放，第二轮起带上一轮返回的 `conversation_id`。
 * 跑完会删掉本次新建的训练记录与会话，避免污染 demo 账号。
 *
 * 🔴 要真模型、真库、真服务（API :3000）；不进 CI / check-dev.sh。
 */
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { ApiProvider, CallApiContextParams, ProviderOptions, ProviderResponse } from 'promptfoo';

const API_BASE = (process.env.EVAL_API_URL ?? 'http://localhost:3000').replace(/\/+$/, '');

// 串行执行：同一个评测账号，并发会互相污染「今天几条训练」与免费额度计数
let tail: Promise<unknown> = Promise.resolve();
let cookiePromise: Promise<string> | null = null;

interface Card {
  kind?: unknown;
  reply?: unknown;
  answer?: unknown;
  advice?: unknown;
  title?: unknown;
  notes?: unknown;
  session_id?: unknown;
  date?: unknown;
  days?: unknown;
}

interface TurnResponse {
  conversation_id?: unknown;
  intent?: unknown;
  card?: Card | null;
  assessment?: unknown;
  assessment_lookup?: unknown;
  notices?: unknown;
}

interface SessionDetail {
  session_id: string;
  date: string;
  split_label: string | null;
  status: string;
  exercises: {
    raw_name: string;
    sets: { weight_kg: number | null; reps: number | null; set_type: string }[];
  }[];
  volume: { total_volume_kg: number; working_sets: number };
}

interface DemoFile {
  accounts?: Record<string, { password?: string }>;
}

function str(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : value == null ? fallback : String(value);
}

function parseTurns(value: unknown): string[] {
  const parsed = typeof value === 'string' ? JSON.parse(value) : value;
  if (!Array.isArray(parsed) || parsed.length === 0 || parsed.some((t) => typeof t !== 'string')) {
    throw new Error('vars.turns 必须是 JSON 字符串数组，例如 ["hi","练胸有什么推荐动作"]');
  }
  return parsed;
}

function resolveCredentials(): { email: string; password: string } {
  const email = process.env.EVAL_EMAIL ?? 'demo@knowfit.local';
  const password = process.env.EVAL_PASSWORD;
  if (password) return { email, password };

  const file = fileURLToPath(new URL('../../../../.demo-accounts.json', import.meta.url));
  if (existsSync(file)) {
    const data = JSON.parse(readFileSync(file, 'utf8')) as DemoFile;
    const found = data.accounts?.[email]?.password;
    if (found) return { email, password: found };
  }
  throw new Error(
    '缺少评测账号密码：设置 EVAL_EMAIL / EVAL_PASSWORD，或先跑 pnpm demo:seed 生成 .demo-accounts.json',
  );
}

async function login(): Promise<string> {
  const { email, password } = resolveCredentials();
  const res = await fetch(`${API_BASE}/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  if (!res.ok) {
    throw new Error(`登录失败 HTTP ${res.status}：${(await res.text()).slice(0, 200)}`);
  }
  const cookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
  const cookie = cookies
    .map((line) => line.split(';')[0])
    .filter(Boolean)
    .join('; ');
  if (!cookie) throw new Error('登录响应没有会话 cookie');
  return cookie;
}

function cookie(): Promise<string> {
  cookiePromise ??= login();
  return cookiePromise;
}

async function request(path: string, init: RequestInit = {}): Promise<Response> {
  return fetch(`${API_BASE}${path}`, {
    ...init,
    headers: {
      ...(init.body ? { 'content-type': 'application/json' } : {}),
      cookie: await cookie(),
      ...(init.headers ?? {}),
    },
  });
}

async function api<T>(path: string, init: RequestInit = {}, attempt = 0): Promise<T> {
  const res = await request(path, init);
  if (res.status === 429) {
    if (attempt >= 4) throw new Error(`${path} → HTTP 429（重试 4 次仍被限流）`);
    const retryAfter = Number(res.headers.get('retry-after'));
    const waitMs = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 2000 * 2 ** attempt;
    await new Promise((resolve) => setTimeout(resolve, waitMs));
    return api(path, init, attempt + 1);
  }
  const text = await res.text();
  if (!res.ok) throw new Error(`${path} → HTTP ${res.status}：${text.slice(0, 300)}`);
  return (text ? JSON.parse(text) : {}) as T;
}

function localDate(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

async function sessionsOn(date: string): Promise<unknown[]> {
  const res = await api<{ sessions?: unknown[] }>(`/sessions?from=${date}&to=${date}`);
  return Array.isArray(res.sessions) ? res.sessions : [];
}

function cardText(card: Card | null | undefined): string {
  if (!card) return '';
  for (const key of ['reply', 'answer', 'advice'] as const) {
    const value = card[key];
    if (typeof value === 'string') return value;
  }
  if (Array.isArray(card.notes)) {
    return card.notes.filter((n): n is string => typeof n === 'string').join('\n');
  }
  return typeof card.title === 'string' ? card.title : '';
}

/** 评估卡是独立字段，不在 card union 里；把 advice 并入整段回复文本 */
function assessmentText(value: unknown): string {
  if (!value || typeof value !== 'object') return '';
  const advice = (value as { advice?: unknown }).advice;
  return typeof advice === 'string' ? advice : '';
}

async function cleanup(sessionIds: string[], conversationId: string | null): Promise<{ ok: boolean; error: string | null }> {
  const errors: string[] = [];
  for (const id of sessionIds) {
    try {
      const res = await request(`/sessions/${id}`, { method: 'DELETE' });
      if (!res.ok && res.status !== 404) errors.push(`删除 session ${id}：HTTP ${res.status}`);
    } catch (e) {
      errors.push(`删除 session ${id}：${(e as Error).message}`);
    }
  }
  if (conversationId) {
    try {
      const res = await request(`/conversations/${conversationId}`, { method: 'DELETE' });
      if (!res.ok && res.status !== 404) errors.push(`删除会话 ${conversationId}：HTTP ${res.status}`);
    } catch (e) {
      errors.push(`删除会话 ${conversationId}：${(e as Error).message}`);
    }
  }
  return { ok: errors.length === 0, error: errors.length > 0 ? errors.join('；') : null };
}

export default class ScenarioProvider implements ApiProvider {
  private readonly providerId: string;

  constructor(options: ProviderOptions) {
    this.providerId = options.id ?? 'know-fit-scenarios';
  }

  id(): string {
    return this.providerId;
  }

  callApi(_prompt: string, context?: CallApiContextParams): Promise<ProviderResponse> {
    const vars = (context?.vars ?? {}) as Record<string, unknown>;
    const run = () => this.measure(vars);
    const result = tail.then(run, run);
    tail = result.catch(() => {});
    return result;
  }

  private async measure(vars: Record<string, unknown>): Promise<ProviderResponse> {
    const startedAt = Date.now();
    const createdIds = new Set<string>();
    let conversationId: string | null = null;

    try {
      const turns = parseTurns(vars.turns);
      const before = await sessionsOn(localDate());
      const replies: TurnResponse[] = [];

      for (const message of turns) {
        const response = await api<TurnResponse>('/turns', {
          method: 'POST',
          body: JSON.stringify({ message, conversation_id: conversationId }),
        });
        if (typeof response.conversation_id === 'string') conversationId = response.conversation_id;
        if (response.card?.kind === 'workout') {
          const id = str(response.card.session_id);
          if (id) createdIds.add(id);
        }
        replies.push(response);
      }

      const sessionIds = [...createdIds];
      const lastSessionId = sessionIds[sessionIds.length - 1] ?? null;
      const session = lastSessionId ? await api<SessionDetail>(`/sessions/${lastSessionId}`) : null;
      const after = await sessionsOn(localDate());

      const finalReply = replies[replies.length - 1] ?? null;
      const finalCard = finalReply?.card ?? null;
      const assessment = (finalReply?.assessment ?? null) as {
        verdict?: { version?: unknown; signals?: unknown[] };
      } | null;
      const text = replies
        .map((reply) => [cardText(reply.card), assessmentText(reply.assessment)].filter(Boolean).join('\n'))
        .join('\n');
      const cleanupResult = await cleanup(sessionIds, conversationId);

      const payload = {
        case_id: str(vars.case_id),
        capability: str(vars.capability),
        scenario: str(vars.scenario),
        source_type: str(vars.source_type),
        conversation_id: conversationId,
        final_intent: str(finalReply?.intent),
        final_card_kind: str(finalCard?.kind),
        final_card: finalCard,
        /** 评估是独立字段，不在 card union 里 */
        assessment,
        assessment_lookup: finalReply?.assessment_lookup ?? null,
        turns: replies.map((reply, index) => ({
          index,
          intent: str(reply.intent),
          card_kind: str(reply.card?.kind),
          session_id: reply.card?.kind === 'workout' ? str(reply.card.session_id) : null,
          assessment: reply.assessment ?? null,
          assessment_lookup: reply.assessment_lookup ?? null,
          text: [cardText(reply.card), assessmentText(reply.assessment)].filter(Boolean).join('\n'),
        })),
        session_ids: sessionIds,
        same_session: sessionIds.length === 0 ? null : sessionIds.length === 1,
        sessions_created: sessionIds.length,
        sessions_today_before: before.length,
        sessions_today_after: after.length,
        session: session
          ? {
              session_id: session.session_id,
              date: session.date,
              split_label: session.split_label,
              status: session.status,
              exercise_count: session.exercises.length,
              total_volume_kg: session.volume.total_volume_kg,
              exercises: session.exercises.map((exercise) => ({
                raw_name: exercise.raw_name,
                sets: exercise.sets.map((set) => ({
                  weight_kg: set.weight_kg,
                  reps: set.reps,
                  set_type: set.set_type,
                })),
              })),
            }
          : null,
        text,
        cleanup_ok: cleanupResult.ok,
        cleanup_error: cleanupResult.error,
        latency_ms: Date.now() - startedAt,
      };

      return {
        output: JSON.stringify(payload),
        latencyMs: payload.latency_ms,
        metadata: {
          case_id: payload.case_id,
          capability: payload.capability,
          scenario: payload.scenario,
          source_type: payload.source_type,
          latency_ms: payload.latency_ms,
          final_intent: payload.final_intent,
          final_card_kind: payload.final_card_kind,
          sessions_created: payload.sessions_created,
          same_session: payload.same_session,
          exercise_count: payload.session?.exercise_count ?? null,
          total_volume_kg: payload.session?.total_volume_kg ?? null,
          assessment_version: assessment?.verdict?.version ?? null,
          assessment_signals: assessment?.verdict?.signals?.length ?? null,
          sessions_today_delta: payload.sessions_today_after - payload.sessions_today_before,
          cleanup_ok: payload.cleanup_ok,
        },
      };
    } catch (e) {
      // 失败也尝试清掉已经产生的记录，避免下一次跑被上一轮污染
      await cleanup([...createdIds], conversationId).catch(() => undefined);
      return { error: (e as Error).message };
    }
  }
}
