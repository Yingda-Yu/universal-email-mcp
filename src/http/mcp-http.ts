import type { IncomingMessage, ServerResponse } from 'node:http';

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';

import type { EngineCore } from '../engine/core.js';
import type { Logger } from '../core/logger.js';
import { registerAllTools } from '../tools/register-all.js';
import { SERVER_INSTRUCTIONS } from '../server.js';
import { SERVER_NAME, VERSION } from '../version.js';

/**
 * Stateless Streamable HTTP MCP endpoint (`POST /mcp`).
 *
 * Lets remote agents (TRAE-CN, Codex, OpenCode) talk to the engine over
 * HTTP with the same engine tool set as stdio. Authentication is handled
 * by the outer HTTP server (Bearer token for non-loopback clients).
 */
export function createStreamableMcpEndpoint(
  core: EngineCore,
  logger: Logger,
): (request: IncomingMessage, response: ServerResponse) => Promise<void> {
  return async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const server = new McpServer(
      { name: SERVER_NAME, version: VERSION },
      { instructions: SERVER_INSTRUCTIONS },
    );
    registerAllTools(server, core, logger);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined, // stateless
      enableJsonResponse: true,
    });
    await server.connect(transport);
    void server;
    const bodyText = await new Promise<string>((resolve, reject) => {
      let size = 0;
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > 1_000_000) {
          reject(new Error('BODY_TOO_LARGE'));
          return;
        }
        chunks.push(chunk);
      });
      request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      request.on('error', reject);
    });
    let parsed: unknown;
    try {
      parsed = JSON.parse(bodyText);
    } catch {
      response.writeHead(400, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32700, message: 'Parse error' }, id: null }));
      return;
    }
    await transport.handleRequest(request, response, parsed);
  };
}
