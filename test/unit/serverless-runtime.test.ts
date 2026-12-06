import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  createSessionToken,
  extractSessionCookie,
  renderLoginPage,
  sessionClearCookie,
  sessionSetCookie,
  verifyConsolePassword,
  verifySessionToken,
} from '../../src/http/session.js';
import {
  createServerlessRuntime,
  resetServerlessRuntimeCache,
  ServerlessConfigError,
  type ServerlessRuntime,
} from '../../src/runtime/serverless.js';
import type { MockAccountSeed } from '../../src/providers/mock/mock-provider.js';
import { silentLogger } from '../../src/core/logger.js';

const SECRET = 'test-session-secret-0123456789abcdef';

describe('console session tokens (P0-07)', () => {
  it('round-trips a valid token', () => {
    const token = createSessionToken(SECRET);
    const claims = verifySessionToken(SECRET, token);
    expect(claims).not.toBeNull();
    expect(claims?.sub).toBe('owner');
    expect(claims?.exp).toBeGreaterThan(Date.now());
  });

  it('rejects tampered payloads and wrong secrets', () => {
    const token = createSessionToken(SECRET);
    const [payload, mac] = token.split('.');
    expect(verifySessionToken('other-secret', token)).toBeNull();
    const tampered = `${payload?.slice(0, -4)}AAAA.${mac}`;
    expect(verifySessionToken(SECRET, tampered)).toBeNull();
    expect(verifySessionToken(SECRET, 'not-a-token')).toBeNull();
    expect(verifySessionToken(SECRET, '')).toBeNull();
  });

  it('rejects expired tokens', () => {
    const token = createSessionToken(SECRET, 'owner', Date.now() - 13 * 3600 * 1000);
    expect(verifySessionToken(SECRET, token)).toBeNull();
  });

  it('compares console passwords without leaking timing', () => {
    expect(verifyConsolePassword('hunter2', 'hunter2')).toBe(true);
    expect(verifyConsolePassword('hunter2', 'hunter3')).toBe(false);
  });

  it('cookie helpers round-trip', () => {
    const token = createSessionToken(SECRET);
    const setCookie = sessionSetCookie(token);
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('Secure');
    expect(setCookie).toContain('SameSite=Lax');
    expect(extractSessionCookie(`foo=bar; ${setCookie.split(';')[0]}`)).toBe(token);
    expect(sessionClearCookie()).toContain('Max-Age=0');
    expect(extractSessionCookie(null)).toBeNull();
    expect(renderLoginPage('密码不正确')).toContain('密码不正确');
  });
});

describe('serverless runtime cron tasks (P0-03)', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'email-serverless-test-'));
  let runtime: ServerlessRuntime;

  const seed: MockAccountSeed = {
    folders: ['INBOX', 'Sent'],
    messages: [],
  };

  beforeAll(async () => {
    runtime = await createServerlessRuntime(
      {
        EMAIL_ENGINE_DB_URL: join(dataDir, 'engine.db'),
        EMAIL_ENABLE_SEND: 'true',
        EMAIL_ENGINE_TMP_DIR: dataDir,
      },
      silentLogger(),
    );
    runtime.core.registry.setProviderOptions({ env: {}, mockSeeds: { inbox: seed } });
    await runtime.core.registry.upsert({
      accountId: 'sales',
      provider: 'mock',
      email: 'sales@example.tech',
      mockFixture: 'inbox',
      dailyLimit: 10,
    });
    await runtime.core.grants.create({
      projectId: 'default',
      accountId: 'sales',
      name: 'partner followups',
      mailTypes: ['followup'],
      recipientExact: [],
      recipientDomains: ['@partner.example'],
      dailyCap: 10,
      autoSend: true,
      validFrom: new Date(Date.now() - 1000).toISOString(),
      validUntil: new Date(Date.now() + 86_400_000).toISOString(),
    });
  });

  afterAll(async () => {
    await runtime.close();
    resetServerlessRuntimeCache();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('requires EMAIL_ENGINE_DB_URL', async () => {
    resetServerlessRuntimeCache(); // bypass the warm cache built in beforeAll
    await expect(createServerlessRuntime({}, silentLogger())).rejects.toBeInstanceOf(ServerlessConfigError);
    resetServerlessRuntimeCache();
  });

  it('falls back to EMAIL_PREVIEW_DB_URL for preview deployments (V0.4.1 P0-01)', async () => {
    resetServerlessRuntimeCache();
    const previewDb = join(dataDir, 'preview.db');
    const previewRuntime = await createServerlessRuntime(
      { EMAIL_PREVIEW_DB_URL: previewDb },
      silentLogger(),
    );
    // The runtime must come up using the preview variable alone (Vercel
    // preview deployments only receive preview-target env vars) and must be
    // pointed at the preview database, never the production one.
    expect(previewRuntime.db.identity).toBe(previewDb);
    expect(previewRuntime.db.identity).not.toContain('engine.db');
    await previewRuntime.close();
    resetServerlessRuntimeCache();
  });

  it('prefers EMAIL_ENGINE_DB_URL over EMAIL_PREVIEW_DB_URL (production precedence)', async () => {
    resetServerlessRuntimeCache();
    const runtime2 = await createServerlessRuntime(
      {
        EMAIL_ENGINE_DB_URL: join(dataDir, 'engine.db'),
        EMAIL_PREVIEW_DB_URL: join(dataDir, 'preview-should-not-be-used.db'),
      },
      silentLogger(),
    );
    expect(runtime2.db.identity).toBe(join(dataDir, 'engine.db'));
    await runtime2.close();
    resetServerlessRuntimeCache();
  });

  it('dispatch sends a granted job exactly once', async () => {
    const job = await runtime.core.jobCreate({
      account_id: 'sales',
      mail_type: 'followup',
      subject: 'Follow up',
      to: ['buyer@partner.example'],
      text: 'Hello again',
      idempotency_key: 'dispatch-test-1',
    });
    expect(job.status).toBe('QUEUED');
    const result = await runtime.cronTask('dispatch');
    expect(result.ok).toBe(true);
    expect(result.stats.processed).toBe(1);
    const sent = await runtime.core.jobStatus(job.job_id);
    expect(sent.status).toBe('SENT');
    expect(String(sent.provider_message_id)).toMatch(/^<mock-/);
    // second dispatch pass has nothing to do
    const idle = await runtime.cronTask('dispatch');
    expect(idle.stats.processed).toBe(0);
  });

  it('reconcile reports UNKNOWN/SSENDING counts without auto-resending', async () => {
    const result = await runtime.cronTask('reconcile');
    expect(result.ok).toBe(true);
    expect(result.stats.inFlight).toBe(0);
  });

  it('report writes throttled progress and forced daily rows', async () => {
    const first = await runtime.cronTask('report', true);
    expect(first.stats.progressWritten).toBe(true);
    expect(first.stats.dailyWritten).toBe(true);
    const throttled = await runtime.cronTask('report');
    expect(throttled.stats.progressWritten).toBe(false); // <30min since last
    const dailyRow = await runtime.db.get(`SELECT content FROM reports WHERE kind = 'daily'`);
    expect(dailyRow?.content).toContain('每日邮件汇总');
  });

  it('classify fills missing classifications', async () => {
    await runtime.db.run(
      `INSERT INTO messages (message_pk, account_id, project_id, direction, folder,
         subject, from_addr, body_text, dedupe_hash, created_at)
       VALUES (?, 'sales', 'default', 'inbound', 'INBOX', ?, ?, ?, ?, ?)`,
      'msg-test-classify',
      'Please send me a quotation',
      'buyer@example.com',
      'Hola, necesito precio FOB por favor.',
      'dedupe-classify-1',
      new Date().toISOString(),
    );
    const result = await runtime.cronTask('classify');
    expect(result.stats.classified).toBe(1);
    const row = await runtime.db.get('SELECT classification FROM messages WHERE message_pk = ?', 'msg-test-classify');
    expect(row?.classification).toBe('quote_request');
  });

  it('rejects unknown task names', async () => {
    const result = await runtime.cronTask('nope');
    expect(result.ok).toBe(false);
    expect(String(result.stats.error)).toContain('NOT_FOUND');
  });
});
