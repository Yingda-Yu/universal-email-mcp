import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { EngineDatabase } from '../../src/engine/db.js';
import { AccountRegistry } from '../../src/engine/registry.js';
import { GrantService } from '../../src/engine/grants.js';
import { JobQueue } from '../../src/engine/jobs.js';
import { EventService } from '../../src/engine/events.js';
import { InboxSyncService } from '../../src/engine/sync.js';
import { EngineCore } from '../../src/engine/core.js';
import { createHttpServer } from '../../src/http/server.js';
import { DraftStore } from '../../src/core/draft-store.js';
import { ApprovalService } from '../../src/core/approval.js';
import { SendPolicy } from '../../src/core/policy.js';
import { silentLogger } from '../../src/core/logger.js';

const dataDir = mkdtempSync(join(tmpdir(), 'email-engine-http-'));
const PORT = 18787;
const TOKEN = 'test-token-0123456789abcdef';

let db: EngineDatabase;
let core: EngineCore;
let handle: { server: import('node:http').Server; port: number; host: string };

beforeAll(async () => {
  const logger = silentLogger();
  db = new EngineDatabase(join(dataDir, 'engine.db'), logger);
  const registry = new AccountRegistry(db, logger);
  await registry.seedFromResolved([{
    id: 'api-acct', label: 'api', email: 'api@example.tech', provider: 'mock',
    preset: null, username: 'api@example.tech', password: null, imap: null, smtp: null,
    enabled: true, sendEnabled: true, mockFixture: null, verificationStatus: 'not-applicable',
  }]);
  const grants = new GrantService(db);
  const jobs = new JobQueue(db, grants);
  const events = new EventService(db);
  const sync = new InboxSyncService({
    db, registry, grants, events, logger,
    options: { maxMessagesPerPass: 10, maxBodyChars: 2000 }, catalogUrl: null,
  });
  core = new EngineCore({
    db, registry, grants, jobs, events, sync, reports: null,
    drafts: new DraftStore({ dataDir }),
    approvals: new ApprovalService({ dataDir, logger }),
    policy: new SendPolicy({ globalSendEnabled: true }),
    logger,
  });
  handle = createHttpServer({ core, host: '127.0.0.1', port: PORT, apiToken: TOKEN, logger });
  await new Promise((resolve) => handle.server.on('listening', resolve));
});

afterAll(async () => {
  await new Promise<void>((resolve) => handle.server.close(() => resolve()));
  db.close();
  rmSync(dataDir, { recursive: true, force: true });
});

function api(path: string, init: RequestInit = {}): Promise<{ status: number; body: unknown }> {
  return fetch(`http://127.0.0.1:${PORT}${path}`, {
    ...init,
    headers: { ...(init.headers ?? {}), authorization: `Bearer ${TOKEN}` },
  }).then(async (response) => ({ status: response.status, body: await response.json() }));
}

describe('REST API', () => {
  it('exposes health without auth', async () => {
    const response = await fetch(`http://127.0.0.1:${PORT}/api/v1/health`);
    expect(response.status).toBe(200);
  });

  it('rejects unauthenticated mutations from loopback without token', async () => {
    const response = await fetch(`http://127.0.0.1:${PORT}/api/v1/accounts`, { method: 'POST' });
    expect(response.status).toBe(401);
  });

  it('rejects bad tokens', async () => {
    const response = await fetch(`http://127.0.0.1:${PORT}/api/v1/accounts`, {
      method: 'POST', headers: { authorization: 'Bearer wrong' },
    });
    expect(response.status).toBe(401);
  });

  it('lists, creates and probes accounts', async () => {
    const listed = await api('/api/v1/accounts');
    expect(listed.status).toBe(200);
    expect(Array.isArray((listed.body as { accounts: unknown[] }).accounts)).toBe(true);
    expect((listed.body as { accounts: unknown[] }).accounts.length).toBe(1);

    const created = await api('/api/v1/accounts', {
      method: 'POST',
      body: JSON.stringify({
        account_id: 'mock-two', provider: 'mock', email: 'two@example.tech',
        project_id: 'proj-b', daily_limit: 5,
      }),
    });
    expect(created.status).toBe(201);

    const health = await api('/api/v1/accounts/mock-two/health');
    expect(health.status).toBe(200);
    expect((health.body as { provider: string }).provider).toBe('mock');
  });

  it('creates a job with valid grant and reports queue state', async () => {
    await api('/api/v1/grants', {
      method: 'POST',
      body: JSON.stringify({
        project_id: 'proj-b', account_id: 'mock-two', name: 'scoped sends',
        mail_types: ['confirmation'], recipient_domains: ['@client.example'],
        daily_cap: 3, auto_send: true,
      }),
    });
    const job = await api('/api/v1/jobs', {
      method: 'POST',
      body: JSON.stringify({
        account_id: 'mock-two', mail_type: 'confirmation',
        subject: 'Order confirmation', to: ['buyer@client.example'],
        text: 'Thank you for your order.', idempotency_key: 'http-job-1',
      }),
    });
    expect(job.status).toBe(202);
    const jobId = (job.body as { job_id: string }).job_id;
    const status = await api(`/api/v1/jobs/${jobId}`);
    expect((status.body as { status: string }).status).toBe('QUEUED');

    const unauthorized = await api('/api/v1/jobs', {
      method: 'POST',
      body: JSON.stringify({
        account_id: 'mock-two', mail_type: 'confirmation',
        subject: 'outside scope', to: ['stranger@elsewhere.example'], text: 'x',
        idempotency_key: 'http-job-2',
      }),
    });
    expect(unauthorized.status).toBe(403);

    const cancel = await api(`/api/v1/jobs/${jobId}/cancel`, {
      method: 'POST', body: JSON.stringify({ reason: 'test' }),
    });
    expect(cancel.status).toBe(200);
    expect((cancel.body as { status: string }).status).toBe('CANCELLED');
  });

  it('serves openapi.json and the admin console with real data', async () => {
    const openapi = await api('/openapi.json');
    expect(openapi.status).toBe(200);
    expect((openapi.body as { info: { version: string } }).info.version).toBe('0.2.0');

    const page = await fetch(`http://127.0.0.1:${PORT}/console/overview`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain('mock-two');
    expect(html).toContain('System Health');
  });

  it('exposes the MCP streamable endpoint with engine tools', async () => {
    const response = await fetch(`http://127.0.0.1:${PORT}/mcp`, {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    expect(response.status).toBe(200);
    const payload = (await response.json()) as { result?: { tools?: Array<{ name: string }> } };
    const names = (payload.result?.tools ?? []).map((tool) => tool.name);
    expect(names).toContain('email_accounts_list');
    expect(names).toContain('email_job_create');
    expect(names).toContain('email_system_health');
  });
});
