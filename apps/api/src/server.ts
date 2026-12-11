import Fastify, { type FastifyInstance } from 'fastify';
import { pathToFileURL } from 'node:url';
import { databaseUrl } from './db/client.js';
import { responseGuard } from './guardrails/rc.js';
import { scrubSecrets } from './guardrails/secrets.js';
import { authOnRequest } from './plugins/auth.js';
import { accountRoutes } from './routes/account.js';
import { assessmentRoutes } from './routes/assessments.js';
import { authRoutes } from './routes/auth.js';
import { conversationRoutes } from './routes/conversations.js';
import { healthRoutes } from './routes/health.js';
import { mcpRoutes, type McpRouteOptions } from './routes/mcp.js';
import { metricsRoutes } from './routes/metrics.js';
import { nudgeRoutes } from './routes/nudges.js';
import { profileRoutes } from './routes/profile.js';
import { sessionRoutes } from './routes/sessions.js';
import { turnRoutes } from './routes/turns.js';
import { resolveProvider } from './llm/index.js';
import { applySecurityHeaders } from './security/headers.js';
import { buildRouteLimits } from './security/rate-limit.js';
import { loadAllChunkTexts } from './services/chunks.js';
import { closeDb, getPool } from './services/pool.js';

const PORT = Number(process.env.PORT ?? 3000);
/** R-C 窗口集刷新间隔 —— 新入库的片最多晚 60 秒被纳入 */
const RC_REFRESH_MS = 60_000;

/** 生产默认在 Caddy 后面；本地默认关闭，免得伪造 X-Forwarded-For 绕过 IP 限流。 */
export function trustProxyEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.TRUST_PROXY?.trim().toLowerCase();
  if (raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on') return true;
  if (raw === '0' || raw === 'false' || raw === 'no' || raw === 'off') return false;
  return env.NODE_ENV === 'production';
}

async function refreshGuardWindows(app: FastifyInstance): Promise<void> {
  try {
    responseGuard.setTexts(await loadAllChunkTexts());
  } catch (e) {
    app.log.warn(`R-C 窗口集刷新失败：${(e as Error).message}`);
  }
}

export interface BuildServerOptions {
  mcp?: McpRouteOptions;
}

export async function buildServer(options: BuildServerOptions = {}) {
  const app = Fastify({
    logger: { level: process.env.LOG_LEVEL ?? 'info' },
    trustProxy: trustProxyEnabled(),
  });

  // 🔴 认证钩子必须在注册路由之前挂到**根作用域**（包在 register 里不会作用于兄弟路由）
  app.decorateRequest('userId', '');
  app.addHook('onRequest', authOnRequest);

  // 限流挂在认证之后：/turns 与 /assessments 要按 userId 计数
  const routeLimits = process.env.RATE_LIMIT_DISABLED === '1' ? [] : buildRouteLimits();
  app.addHook('onRequest', async (request, reply) => {
    if (reply.sent) return;
    const path = request.url.split('?')[0] ?? '/';
    const rule = routeLimits.find((r) => r.method === request.method && r.path === path);
    if (!rule) return;

    const key = rule.dimension === 'ip' ? request.ip : request.userId;
    // 未登录的请求已由认证钩子回 401，不占用户配额
    if (!key) return;

    const verdict = rule.limiter.take(key);
    if (verdict.allowed) return;
    reply.header('retry-after', String(verdict.retryAfterSec));
    await reply.code(429).send({ error: rule.message });
  });

  app.addHook('onSend', async (request, reply, payload) => {
    applySecurityHeaders(reply);

    // 密钥兜底：JSON 响应里不该出现明文 Key；命中也只记次数
    const contentType = reply.getHeader('content-type');
    if (typeof contentType !== 'string' || !contentType.includes('application/json')) return payload;
    if (typeof payload !== 'string') return payload;
    const scrubbed = scrubSecrets(payload);
    if (scrubbed.redacted > 0) {
      app.log.error({ route: request.url, redacted: scrubbed.redacted }, '响应里出现明文 Key，已脱敏');
    }
    return scrubbed.payload;
  });

  // 🔴 R-C：钩子必须在注册路由之前挂 —— onSend 只作用于之后注册的路由
  await refreshGuardWindows(app);
  const timer = setInterval(() => void refreshGuardWindows(app), RC_REFRESH_MS);
  timer.unref();
  app.addHook('onClose', async () => clearInterval(timer));

  app.addHook('onSend', async (request, reply, payload) => {
    const path = request.url.split('?')[0] ?? '/';
    if (path === '/mcp') return payload;

    const contentType = reply.getHeader('content-type');
    if (typeof contentType !== 'string' || !contentType.includes('application/json')) return payload;
    if (typeof payload !== 'string') return payload;

    let parsed: unknown;
    try {
      parsed = JSON.parse(payload);
    } catch {
      return payload;
    }

    const verdict = responseGuard.inspect(parsed);
    if (!verdict.blocked) return payload;

    // 只记路由与哈希前缀，不记原文
    app.log.error({ route: request.url, rc_prefix: verdict.prefix }, 'R-C 拦截：响应疑似含知识片全文');
    reply.code(500).type('application/json');
    return JSON.stringify({ error: 'response_guard' });
  });

  await app.register(healthRoutes);
  await app.register(authRoutes);
  await app.register(accountRoutes);
  await app.register(turnRoutes);
  await app.register(conversationRoutes);
  await app.register(metricsRoutes);
  await app.register(assessmentRoutes);
  await app.register(sessionRoutes);
  await app.register(profileRoutes);
  await app.register(nudgeRoutes);
  await app.register(mcpRoutes, options.mcp ?? {});
  return app;
}

async function main(): Promise<void> {
  const app = await buildServer();

  // 替身模式下聊天回复是固定 fixture —— 启动时就说清楚，免得被当成模型输出
  if (resolveProvider() === 'fake') {
    app.log.warn(
      'LLM_PROVIDER=fake —— 聊天回复来自替身 fixture，不是真实模型；本地真实对话请把 .env 改成 openai 后重启',
    );
  }

  // 生产还用 fake 邮件 = 验证链接只落在本机文件里，用户永远收不到
  if (process.env.NODE_ENV === 'production' && process.env.MAIL_PROVIDER !== 'smtp') {
    app.log.warn(
      'MAIL_PROVIDER 不是 smtp —— 验证邮件只会写进 MAIL_OUTBOX_DIR，生产用户收不到；请配置 SMTP_HOST / MAIL_FROM',
    );
  }

  // 数据库可达性检查 —— 连不上要给人看得懂的报错，不是一串栈。
  // ⚠️ 连不上不退出：/health 不依赖库，而库的问题由 pnpm db:check 单独报。
  const pool = getPool();
  try {
    await pool.query('SELECT 1');
    app.log.info('数据库已连接');
  } catch (e) {
    app.log.warn(`⚠️  数据库连不上：${(e as Error).message}`);
    app.log.warn(`    连接串：${databaseUrl().replace(/:[^:@]*@/, ':***@')}`);
    app.log.warn('    /health 仍可用，但任何读库的路由都会失败。起库：pnpm db:up');
  }

  await app.listen({ port: PORT, host: '0.0.0.0' });

  const shutdown = async () => {
    await app.close();
    await closeDb();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

// 仅在被直接执行时启动（被测试 import 时不启动）。
// ⚠️ 必须用 pathToFileURL 而不是裸拼 `file://${argv[1]}` ——
//    后者在 Windows 上会得到 file://D:/... （两个斜杠）而 import.meta.url 是三个斜杠，
//    结果是「server 永远不启动」，且不报任何错。
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e: unknown) => {
    console.error(e);
    process.exit(1);
  });
}