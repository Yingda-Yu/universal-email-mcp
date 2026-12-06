import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';

import {
  createServerlessRuntime,
  ServerlessConfigError,
  type ServerlessRuntime,
} from '../src/runtime/serverless.js';
import { handleApiRoute, mapHttpError } from '../src/http/router.js';
import { renderConsolePage, handleConsoleAction } from '../src/http/console.js';
import { openApiDocument } from '../src/http/openapi.js';
import {
  createSessionToken,
  extractSessionCookie,
  renderLoginPage,
  sessionClearCookie,
  sessionSetCookie,
  verifyConsolePassword,
  verifySessionToken,
} from '../src/http/session.js';
import { registerAllTools } from '../src/tools/register-all.js';
import { SERVER_INSTRUCTIONS } from '../src/server.js';
import { SERVER_NAME, VERSION } from '../src/version.js';
import { nowIso } from '../src/engine/ids.js';

/**
 * Vercel serverless entry — P0-03/P0-07/P0-09.
 *
 * One function serves every route of the engine:
 *   /                     → admin console (session auth)
 *   /console/*            → admin console pages + login/logout
 *   /api/v1/*             → REST API (Bearer EMAIL_ENGINE_API_TOKEN)
 *   /api/v1/cron/*        → cron task endpoints (Bearer CRON_SECRET)
 *   /api/v1/health        → unauthenticated liveness probe
 *   /openapi.json         → public API metadata
 *   /mcp                  → stateless Streamable HTTP MCP (Bearer token)
 *
 * Auth model differences from the local daemon (src/http/server.ts):
 *  - there is no loopback on Vercel, so every request is "remote";
 *  - the ?token= URL login is intentionally NOT accepted (P0-07);
 *  - the console uses HMAC-signed session cookies instead.
 */

export const runtime = 'nodejs';
export const maxDuration = 60;

function bearerToken(request: Request): string {
  const auth = request.headers.get('authorization') ?? '';
  return auth.startsWith('Bearer ') ? auth.slice('Bearer '.length) : '';
}

function jsonResponse(payload: unknown, status: number, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(payload, null, 2), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...(headers ?? {}) },
  });
}

function htmlResponse(html: string, status = 200, headers?: Record<string, string>): Response {
  return new Response(html, {
    status,
    headers: { 'content-type': 'text/html; charset=utf-8', ...(headers ?? {}) },
  });
}

async function handleMcp(request: Request, runtimeInstance: ServerlessRuntime): Promise<Response> {
  const server = new McpServer(
    { name: SERVER_NAME, version: VERSION },
    { instructions: SERVER_INSTRUCTIONS },
  );
  registerAllTools(server, runtimeInstance.core, runtimeInstance.core.logger);
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined, // stateless
    enableJsonResponse: true,
  });
  await server.connect(transport);
  return await transport.handleRequest(request);
}

function consoleConfig(request: Request): { secret: string; password: string } | null {
  const secret = process.env.CONSOLE_SESSION_SECRET ?? '';
  const password = process.env.CONSOLE_PASSWORD ?? '';
  if (secret.length === 0 || password.length === 0) {
    return null;
  }
  void request;
  return { secret, password };
}

async function handleConsole(request: Request, runtimeInstance: ServerlessRuntime, path: string): Promise<Response> {
  const config = consoleConfig(request);
  if (config === null) {
    return jsonResponse(
      { error: { code: 'CONSOLE_NOT_CONFIGURED', message: 'CONSOLE_SESSION_SECRET and CONSOLE_PASSWORD must be configured for the production console' } },
      503,
    );
  }
  const method = request.method.toUpperCase();

  if (method === 'POST' && path === '/console/login') {
    const form = new URLSearchParams(await request.text());
    const password = form.get('password') ?? '';
    if (!verifyConsolePassword(password, config.password)) {
      return htmlResponse(renderLoginPage('密码不正确'), 401);
    }
    const token = createSessionToken(config.secret);
    return new Response(null, {
      status: 302,
      headers: { location: '/console/overview', 'set-cookie': sessionSetCookie(token) },
    });
  }
  if (method === 'POST' && path === '/console/logout') {
    return new Response(null, {
      status: 302,
      headers: { location: '/console/login', 'set-cookie': sessionClearCookie() },
    });
  }

  const token = extractSessionCookie(request.headers.get('cookie'));
  const claims = token === null ? null : verifySessionToken(config.secret, token);
  if (claims === null) {
    if (method === 'GET') {
      return htmlResponse(renderLoginPage(null), 200);
    }
    return jsonResponse({ error: { code: 'UNAUTHORIZED', message: 'console session required' } }, 401);
  }

  // Authenticated console actions (account create/verify/status) — P0-07
  if (method === 'POST') {
    const form = new URLSearchParams(await request.text());
    const action = await handleConsoleAction(runtimeInstance.core, path, form);
    if (action === null) {
      return jsonResponse({ error: { code: 'INVALID_ARGUMENT', message: `unknown console action ${path}` } }, 400);
    }
    return new Response(null, { status: 302, headers: { location: action.redirect } });
  }
  const page = path === '/' ? '/console/overview' : path;
  const query = new URL(request.url).searchParams;
  return htmlResponse(await renderConsolePage(page, runtimeInstance.core, query));
}

export default async function handler(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method.toUpperCase();

  // Deployment diagnostic (no secrets): proves module load + env wiring
  // BEFORE any runtime/database work. Deployment smoke uses /api/v1/health.
  if (path === '/api/v1/boot' && method === 'GET') {
    return jsonResponse(
      {
        module: 'loaded',
        node: process.version,
        env: {
          has_production_db: Boolean(process.env.EMAIL_ENGINE_DB_URL),
          has_preview_db: Boolean(process.env.EMAIL_PREVIEW_DB_URL),
          has_api_token: Boolean(process.env.EMAIL_ENGINE_API_TOKEN),
          has_cron_secret: Boolean(process.env.CRON_SECRET),
        },
        ts: nowIso(),
      },
      200,
    );
  }

  let runtimeInstance: ServerlessRuntime;
  try {
    runtimeInstance = await createServerlessRuntime();
  } catch (error) {
    if (error instanceof ServerlessConfigError) {
      return jsonResponse({ error: { code: 'CONFIG_MISSING', message: error.message } }, 503);
    }
    const message = error instanceof Error ? error.message : String(error);
    return jsonResponse({ error: { code: 'BOOTSTRAP_FAILED', message: message.slice(0, 300) } }, 500);
  }

  try {
    // Liveness probe (no secrets in response)
    if (path === '/api/v1/health' && method === 'GET') {
      return jsonResponse({ status: 'ok', ts: nowIso() }, 200);
    }
    // OpenAPI metadata (public, read-only)
    if (path === '/openapi.json' && method === 'GET') {
      return jsonResponse(openApiDocument, 200);
    }

    // Cron task endpoints — GitHub Actions scheduler is the only caller
    if (path.startsWith('/api/v1/cron/')) {
      const cronSecret = process.env.CRON_SECRET ?? '';
      if (cronSecret.length === 0) {
        return jsonResponse({ error: { code: 'CONFIG_MISSING', message: 'CRON_SECRET is not configured' } }, 503);
      }
      if (bearerToken(request) !== cronSecret) {
        return jsonResponse({ error: { code: 'UNAUTHORIZED', message: 'missing or invalid cron bearer token' } }, 401);
      }
      const task = path.slice('/api/v1/cron/'.length).replace(/\/+$/, '');
      const force = url.searchParams.get('force') === '1';
      const result = await runtimeInstance.cronTask(task, force);
      return jsonResponse(result, result.ok ? 200 : 500);
    }

    // Remote MCP endpoint
    if (path === '/mcp') {
      const apiToken = process.env.EMAIL_ENGINE_API_TOKEN ?? '';
      if (apiToken.length === 0) {
        return jsonResponse({ error: { code: 'CONFIG_MISSING', message: 'EMAIL_ENGINE_API_TOKEN is not configured' } }, 503);
      }
      if (bearerToken(request) !== apiToken) {
        return jsonResponse({ error: { code: 'UNAUTHORIZED', message: 'missing or invalid bearer token' } }, 401);
      }
      return await handleMcp(request, runtimeInstance);
    }

    // Admin console
    if (path === '/' || path.startsWith('/console')) {
      return await handleConsole(request, runtimeInstance, path);
    }

    // REST API
    if (path.startsWith('/api/v1/')) {
      const apiToken = process.env.EMAIL_ENGINE_API_TOKEN ?? '';
      if (apiToken.length === 0) {
        return jsonResponse({ error: { code: 'CONFIG_MISSING', message: 'EMAIL_ENGINE_API_TOKEN is not configured' } }, 503);
      }
      if (bearerToken(request) !== apiToken) {
        return jsonResponse({ error: { code: 'UNAUTHORIZED', message: 'missing or invalid bearer token' } }, 401);
      }
      const bodyText = method === 'POST' || method === 'PATCH' ? await request.text() : '';
      const body: Record<string, unknown> = bodyText.length > 0 ? (JSON.parse(bodyText) as Record<string, unknown>) : {};
      // P0-04 guard: mock/demo accounts must never enter a cloud production database.
      if (path === '/api/v1/accounts' && method === 'POST' && String(body.provider) === 'mock' && process.env.EMAIL_ALLOW_MOCK_ACCOUNTS !== 'true') {
        return jsonResponse({ error: { code: 'FORBIDDEN', message: 'mock accounts are not allowed in the cloud runtime (set EMAIL_ALLOW_MOCK_ACCOUNTS=true only for scratch/staging databases)' } }, 403);
      }
      const result = await handleApiRoute(runtimeInstance.core, path, method, url.searchParams, body);
      return jsonResponse(result.json, result.status);
    }

    return jsonResponse({ error: { code: 'NOT_FOUND', message: `no route for ${path}` } }, 404);
  } catch (error) {
    const mapped = mapHttpError(error);
    if (mapped.status === 500) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(JSON.stringify({ level: 'error', event: 'request_error', path, method, error: message.slice(0, 400) }));
    }
    return jsonResponse(mapped.payload, mapped.status);
  }
}
