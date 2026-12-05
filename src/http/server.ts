import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';

import type { EngineCore } from '../engine/core.js';
import { nowIso } from '../engine/ids.js';
import type { Logger } from '../core/logger.js';
import { renderConsolePage } from './console.js';
import { openApiDocument } from './openapi.js';
import { createStreamableMcpEndpoint } from './mcp-http.js';
import { handleApiRoute, mapHttpError } from './router.js';

/**
 * REST API + admin console + remote MCP endpoint for the email engine.
 *
 * Auth model:
 *  - Bind address defaults to 127.0.0.1. Binding to a non-loopback address
 *    REQUIRES EMAIL_ENGINE_API_TOKEN; otherwise the server refuses to start.
 *  - With a token configured: all non-loopback requests need
 *    `Authorization: Bearer <token>`; loopback GETs stay readable (ops dashboards),
 *    loopback mutations also need the token.
 *  - Without a token: loopback-only; every mutation requires the token too.
 *
 * The API routing itself lives in src/http/router.ts so the Vercel serverless
 * entry serves exactly the same REST surface.
 */

export interface HttpServerHandle {
  server: Server;
  port: number;
  host: string;
}

export interface HttpServerOptions {
  core: EngineCore;
  host: string;
  port: number;
  apiToken: string | null;
  logger: Logger;
}

function isLoopback(address: string | undefined): boolean {
  if (address === undefined) {
    return false;
  }
  return address === '127.0.0.1' || address === '::1' || address === 'localhost' || address === '::ffff:127.0.0.1';
}

function readBody(request: IncomingMessage, maxBytes = 2_000_000): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error('BODY_TOO_LARGE'));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    request.on('error', reject);
  });
}

function sendJson(response: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload, null, 2);
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  response.end(body);
}

function sendHtml(response: ServerResponse, status: number, html: string): void {
  response.writeHead(status, { 'content-type': 'text/html; charset=utf-8' });
  response.end(html);
}

export function createHttpServer(options: HttpServerOptions): HttpServerHandle {
  const { core, logger } = options;
  const host = options.host;
  const apiToken = options.apiToken;
  const isLoopbackBind = host === '127.0.0.1' || host === 'localhost' || host === '::1';
  if (!isLoopbackBind && apiToken === null) {
    throw new Error('EMAIL_ENGINE_API_TOKEN is required when binding to a non-loopback address');
  }

  const mcpEndpoint = createStreamableMcpEndpoint(core, logger);

  // Trust X-Forwarded-For only when the direct peer is a loopback reverse
  // proxy (e.g. Caddy). Direct non-loopback peers cannot spoof it.
  const clientAddressOf = (request: IncomingMessage): string => {
    const peer = request.socket.remoteAddress ?? '';
    if (!isLoopback(peer)) return peer;
    const xff = request.headers['x-forwarded-for'];
    if (typeof xff === 'string' && xff.trim().length > 0) {
      return xff.split(',')[0]?.trim() ?? peer;
    }
    return peer;
  };

  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', `http://${request.headers.host ?? 'localhost'}`);
    const path = url.pathname;
    const method = (request.method ?? 'GET').toUpperCase();
    const remoteLoopback = isLoopback(clientAddressOf(request));
    // Accept the API token via Authorization header or ?token= query param
    // (browsers cannot attach Authorization headers to plain GET navigation).
    const providedToken = (): string => {
      const auth = request.headers.authorization ?? '';
      if (auth.startsWith('Bearer ')) return auth.slice('Bearer '.length);
      return url.searchParams.get('token') ?? '';
    };

    try {
      // MCP streamable endpoint (remote agents; token required when set)
      if (path === '/mcp') {
        if (!remoteLoopback && apiToken !== null && providedToken() !== apiToken) {
          sendJson(response, 401, { error: { code: 'UNAUTHORIZED', message: 'missing or invalid bearer token' } });
          return;
        }
        await mcpEndpoint(request, response);
        return;
      }

      // OpenAPI document (read-only metadata)
      if (path === '/openapi.json' && method === 'GET') {
        sendJson(response, 200, openApiDocument);
        return;
      }

      // Admin console (server-rendered, real data)
      if (method === 'GET' && (path === '/' || path.startsWith('/console'))) {
        if (!remoteLoopback && apiToken !== null && providedToken() !== apiToken) {
          sendJson(response, 401, { error: { code: 'UNAUTHORIZED', message: 'console requires a token (?token= or Authorization: Bearer) from non-loopback clients' } });
          return;
        }
        sendHtml(response, 200, await renderConsolePage(path, core));
        return;
      }

      // Health probe without auth (loopback only) for process supervisors
      if (path === '/api/v1/health' && method === 'GET') {
        sendJson(response, 200, { status: 'ok', ts: nowIso(), pid: process.pid });
        return;
      }

      // Auth for everything else
      const needsToken = method !== 'GET' || !remoteLoopback;
      if (needsToken && apiToken !== null && providedToken() !== apiToken) {
        sendJson(response, 401, { error: { code: 'UNAUTHORIZED', message: 'missing or invalid bearer token' } });
        return;
      }

      const bodyText = method === 'POST' || method === 'PATCH' ? await readBody(request) : '';
      const body: Record<string, unknown> = bodyText.length > 0 ? (JSON.parse(bodyText) as Record<string, unknown>) : {};

      const result = await handleApiRoute(core, path, method, url.searchParams, body);
      sendJson(response, result.status, result.json);
    } catch (error) {
      const mapped = mapHttpError(error);
      if (mapped.status === 500) {
        const message = error instanceof Error ? error.message : String(error);
        logger.error('http_error', { path, method, error: message.slice(0, 300) });
      }
      sendJson(response, mapped.status, mapped.payload);
    }
  });

  server.listen(options.port, host, () => {
    logger.info('http_server_listening', { host, port: options.port });
  });

  return { server, port: options.port, host };
}
