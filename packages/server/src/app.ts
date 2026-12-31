import type { Context } from 'hono';
import { Hono } from 'hono';
import { createServerContext, type ServerContext } from './context.js';
import { ApiError, mapError, type Sanitizer } from './errors.js';
import {
  SECURITY_HEADERS,
  isAllowedHostHeader,
  isAllowedOrigin,
  isAuthenticated,
} from './http.js';
import { registerApprovalRoutes } from './routes/approvals.js';
import { registerMemoryRoutes } from './routes/memory.js';
import { registerReviewsAndUsageRoutes } from './routes/reviews-usage.js';
import { registerRunRoutes } from './routes/runs.js';
import { registerSessionRoutes } from './routes/sessions.js';
import { registerSystemRoutes } from './routes/system.js';
import { registerWorkflowRoutes } from './routes/workflows.js';
import { serveWebAsset } from './static.js';
import type { ServerOptions } from './types.js';

export interface ServerAppHandle {
  app: Hono;
  ctx: ServerContext;
  token: string;
  close(): Promise<void>;
}

type ErrorStatus = 400 | 401 | 403 | 404 | 409 | 413 | 422 | 500 | 503;

function errorStatus(status: number): ErrorStatus {
  return status as ErrorStatus;
}

/**
 * Builds the Hono application: loopback Host/Origin checks, token->cookie
 * auth, strict security headers/CSP, REST/SSE routes and SPA static hosting.
 */
export async function createServerApp(options: ServerOptions): Promise<ServerAppHandle> {
  const ctx = await createServerContext(options);
  const app = new Hono();

  app.use('*', async (c: Context, next) => {
    // Set security headers before any early return so error/static/SSE
    // responses all carry the same strict header set.
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
      c.header(name, value);
    }
    let urlHost: string | undefined;
    try {
      urlHost = new URL(c.req.url).host;
    } catch {
      urlHost = undefined;
    }
    const host = c.req.header('host') ?? urlHost;
    if (!isAllowedHostHeader(host)) {
      const mapped = mapError(
        new ApiError(403, 'forbidden', '仅允许通过本机回环地址访问服务'),
        ctx.sanitize,
      );
      return c.json(mapped.envelope, 403);
    }
    await next();
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
      c.header(name, value);
    }
    return;
  });

  app.use('/api/*', async (c: Context, next) => {
    const requestUrl = c.req.url;
    const origin = c.req.header('origin');
    if (!isAllowedOrigin(origin, requestUrl)) {
      const mapped = mapError(
        new ApiError(403, 'forbidden', '请求来源不被允许（仅允许本机来源）'),
        ctx.sanitize,
      );
      return c.json(mapped.envelope, 403);
    }
    const requestPath = c.req.path;
    if (requestPath === '/api/health' || requestPath === '/api/auth/session') {
      await next();
      return;
    }
    if (!isAuthenticated(c, ctx.token)) {
      const authorization = c.req.header('authorization');
      const cookie = c.req.header('cookie');
      const hasCredentials = authorization !== undefined || cookie !== undefined;
      const mapped = mapError(
        new ApiError(
          401,
          'unauthorized',
          hasCredentials
            ? '认证凭据无效，请重新使用一次性 token 登录'
            : '未认证：请先通过 token 换取会话 cookie',
        ),
        ctx.sanitize,
      );
      return c.json(mapped.envelope, 401);
    }
    await next();
    return;
  });

  app.onError((error: unknown, c: Context) => {
    const mapped = mapError(error, ctx.sanitize as Sanitizer);
    if (mapped.status >= 500) {
      ctx.logger.error(`请求处理失败 ${c.req.method} ${c.req.path}`, error);
    }
    return c.json(mapped.envelope, errorStatus(mapped.status));
  });

  registerSystemRoutes(app, ctx);
  registerRunRoutes(app, ctx);
  registerSessionRoutes(app, ctx);
  registerWorkflowRoutes(app, ctx);
  registerApprovalRoutes(app, ctx);
  registerMemoryRoutes(app, ctx);
  registerReviewsAndUsageRoutes(app, ctx);

  app.notFound(async (c: Context) => {
    if (c.req.path.startsWith('/api/')) {
      const mapped = mapError(
        new ApiError(404, 'not_found', `接口不存在：${c.req.path}`),
        ctx.sanitize,
      );
      return c.json(mapped.envelope, 404);
    }
    const method = c.req.method;
    if (method === 'GET' || method === 'HEAD') {
      let asset: Response | undefined;
      try {
        asset = await serveWebAsset(ctx.webDistDir, c.req.path);
      } catch {
        asset = undefined;
      }
      if (asset !== undefined) return asset;
      let hasDist = false;
      try {
        hasDist = (await serveWebAsset(ctx.webDistDir, '/')) !== undefined;
      } catch {
        hasDist = false;
      }
      if (!hasDist) {
        return new Response(
          'Web 前端构建产物不存在：请先运行 pnpm --filter @crw2/web build 后重启服务。',
          { status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' } },
        );
      }
    }
    return new Response('Not Found', {
      status: 404,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    });
  });

  return {
    app,
    ctx,
    token: ctx.token,
    async close() {
      await ctx.close();
    },
  };
}
