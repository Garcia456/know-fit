import type { FastifyInstance } from 'fastify';
import { createMcpRequestHandler, type McpServerOptions } from '../mcp/server.js';
import { createMcpAuthGuard, type McpAuthGuardOptions } from '../security/mcp-auth.js';

export interface McpRouteOptions {
  auth?: McpAuthGuardOptions;
  server?: McpServerOptions;
}

export async function mcpRoutes(
  app: FastifyInstance,
  options: McpRouteOptions = {},
): Promise<void> {
  const authGuard = createMcpAuthGuard(options.auth);
  const handlePayload = createMcpRequestHandler(options.server);

  app.post('/mcp', { preHandler: authGuard }, async (request, reply) => {
    const result = await handlePayload(request.body);
    if (result.statusCode === 202) {
      await reply.code(202).send();
      return;
    }
    await reply
      .code(result.statusCode)
      .type('application/json; charset=utf-8')
      .send(result.body);
  });

  app.get('/mcp', async (_request, reply) => {
    reply.header('allow', 'POST');
    await reply.code(405).send({
      error: 'method_not_allowed',
      message: 'Stateless Streamable HTTP MCP endpoint only accepts POST requests',
    });
  });

  app.delete('/mcp', async (_request, reply) => {
    reply.header('allow', 'POST');
    await reply.code(405).send({
      error: 'method_not_allowed',
      message: 'Stateless Streamable HTTP MCP endpoint does not support sessions',
    });
  });
}
