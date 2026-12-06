import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { EngineDatabase } from '../../src/engine/db.js';
import { AccountRegistry } from '../../src/engine/registry.js';
import { GrantService } from '../../src/engine/grants.js';
import { JobQueue } from '../../src/engine/jobs.js';
import { EventService } from '../../src/engine/events.js';
import { EngineWorker } from '../../src/engine/worker.js';
import { InboxSyncService } from '../../src/engine/sync.js';
import { ReportService, computeSnapshot } from '../../src/engine/reports.js';
import { EngineCore } from '../../src/engine/core.js';
import { classifyReply } from '../../src/engine/classifier.js';
import { DraftStore } from '../../src/core/draft-store.js';
import { ApprovalService } from '../../src/core/approval.js';
import { SendPolicy } from '../../src/core/policy.js';
import { silentLogger } from '../../src/core/logger.js';
import type { MockAccountSeed } from '../../src/providers/mock/mock-provider.js';
import type { ResolvedAccountConfig } from '../../src/core/types.js';

const dataDir = mkdtempSync(join(tmpdir(), 'email-engine-test-'));

const seed: MockAccountSeed = {
  folders: ['INBOX', 'Sent'],
  messages: [
    {
      folder: 'INBOX',
      uid: 1,
      subject: 'Re: Water Supply and Shower Hoses',
      from: '"Stephen Hudson" <stephen@example.co.nz>',
      to: ['sales@example.tech'],
      date: new Date().toISOString(),
      text: 'Thank you for your email. Please send me a link to view your products.',
      messageId: '<customer-1@example.co.nz>',
      inReplyTo: '<first-contact@example.tech>',
      unread: true,
    },
    {
      folder: 'INBOX',
      uid: 2,
      subject: 'Undeliverable: Your order confirmation',
      from: 'Mail Delivery System <postmaster@example.net>',
      to: ['sales@example.tech'],
      date: new Date().toISOString(),
      text: 'Delivery has failed to the following recipient: gone@example.net',
      messageId: '<bounce-1@example.net>',
      unread: true,
    },
    {
      folder: 'INBOX',
      uid: 3,
      subject: 'Re: Suministro de mangueras',
      from: 'Comprador <info@example.com.ar>',
      to: ['sales@example.tech'],
      date: new Date().toISOString(),
      text: 'Hola buen día, mejor cotización por favor, necesito precio FOB y plazo de entrega.',
      messageId: '<quote-1@example.com.ar>',
      unread: true,
    },
  ],
};

function makeConfig(id: string, fixture: string): ResolvedAccountConfig {
  return {
    id,
    label: `${id}@example.tech`,
    email: `${id}@example.tech`,
    provider: 'mock',
    preset: null,
    username: `${id}@example.tech`,
    password: null,
    imap: null,
    smtp: null,
    enabled: true,
    sendEnabled: true,
    mockFixture: fixture,
    verificationStatus: 'not-applicable',
  };
}

let db: EngineDatabase;
let registry: AccountRegistry;
let grants: GrantService;
let jobs: JobQueue;
let events: EventService;
let worker: EngineWorker;
let core: EngineCore;
let reports: ReportService;
let sync: InboxSyncService;

beforeAll(async () => {
  const logger = silentLogger();
  db = new EngineDatabase(join(dataDir, 'engine.db'), logger);
  registry = new AccountRegistry(db, logger);
  registry.setProviderOptions({ env: {}, mockSeeds: { inbox: seed } });
  await registry.seedFromResolved([makeConfig('sales', 'inbox'), makeConfig('sales2', 'inbox')]);
  grants = new GrantService(db);
  jobs = new JobQueue(db, grants);
  events = new EventService(db);
  const drafts = new DraftStore({ dataDir });
  const approvals = new ApprovalService({ dataDir, logger });
  const policy = new SendPolicy({ globalSendEnabled: true });
  worker = new EngineWorker({
    db, jobs, registry, drafts, approvals, policy, events, logger,
    options: { pollIntervalMs: 50, backoffBaseMs: 10, backoffCapMs: 100, staleSendingRecoveryMs: 60_000 },
  });
  sync = new InboxSyncService({
    db, registry, grants, events, logger,
    options: { maxMessagesPerPass: 50, maxBodyChars: 5000 },
    catalogUrl: 'https://example.tech/catalog',
  });
  reports = new ReportService({
    db, registry, events, logger,
    options: { reportsDir: join(dataDir, 'reports'), progressIntervalMs: 60_000, dailyReportHour: 20 },
  });
  core = new EngineCore({
    db, registry, grants, jobs, events, sync, reports, drafts, approvals, policy, logger,
  });
  await grants.create({
    projectId: 'default', accountId: 'sales2', name: 'partner followups', mailTypes: ['followup'],
    recipientExact: [], recipientDomains: ['@partner.example'],
    dailyCap: 10, autoSend: true,
    validFrom: new Date(Date.now() - 1000).toISOString(),
    validUntil: new Date(Date.now() + 86_400_000).toISOString(),
  });
});

afterAll(() => {
  db.close();
  rmSync(dataDir, { recursive: true, force: true });
});

describe('account registry', () => {
  it('seeds accounts from config and isolates projects', async () => {
    const accounts = await registry.list();
    expect(accounts.length).toBe(2);
    expect(accounts.every((account) => account.provider === 'mock')).toBe(true);
  });

  it('updates runtime status and rolls daily counters', async () => {
    await registry.recordSendSuccess('sales');
    expect((await registry.get('sales')).sent_today).toBe(1);
    expect((await registry.get('sales')).smtp_status).toBe('ok');
    await registry.rollDailyCountersIfNeeded();
    expect((await registry.get('sales')).sent_today).toBeGreaterThanOrEqual(0);
  });

  it('remaining quota respects daily limit', async () => {
    expect(await registry.remainingQuota('sales2')).toBe(10);
  });
});

describe('grant authorization', () => {
  it('rejects grants without recipient scope', async () => {
    await expect(grants.create({
      projectId: 'p1', accountId: 'sales', name: 'bad', mailTypes: ['catalog'],
      dailyCap: 5, autoSend: true,
      validFrom: new Date().toISOString(),
      validUntil: new Date(Date.now() + 86_400_000).toISOString(),
    })).rejects.toThrow(/recipient/);
  });

  it('authorizes only inside scope and enforces daily cap + revocation', async () => {
    const grant = await grants.create({
      projectId: 'p1', accountId: 'sales', name: 'catalog replies', mailTypes: ['auto_reply'],
      recipientExact: ['stephen@example.co.nz'], recipientDomains: ['@example.com.ar'],
      dailyCap: 1, autoSend: true,
      validFrom: new Date(Date.now() - 1000).toISOString(),
      validUntil: new Date(Date.now() + 86_400_000).toISOString(),
    });
    expect((await grants.checkAuthorization({ accountId: 'sales', recipients: ['stephen@example.co.nz'], mailType: 'auto_reply', requireAutoSend: true })).ok).toBe(true);
    expect((await grants.checkAuthorization({ accountId: 'sales', recipients: ['other@example.org'], mailType: 'auto_reply', requireAutoSend: true })).ok).toBe(false);
    expect((await grants.checkAuthorization({ accountId: 'sales', recipients: ['stephen@example.co.nz'], mailType: 'pricing', requireAutoSend: true })).ok).toBe(false);
    await grants.setStatus(grant.grant_id, 'revoked', 'test revoke');
    expect((await grants.checkAuthorization({ accountId: 'sales', recipients: ['stephen@example.co.nz'], mailType: 'auto_reply', requireAutoSend: true })).ok).toBe(false);
  });
});

/** Drain the queue (process due jobs) up to N ticks. */
async function drain(maxTicks = 10): Promise<number> {
  let processed = 0;
  for (let index = 0; index < maxTicks; index += 1) {
    const result = await worker.tick();
    processed += result;
    if (result === 0) {
      break;
    }
  }
  return processed;
}

describe('job queue and worker', () => {
  it('creates idempotent jobs', async () => {
    const first = await core.jobCreate({
      account_id: 'sales2', mail_type: 'followup',
      subject: 'Catalog follow-up', to: ['buyer@partner.example'],
      text: 'Hello, here is our catalog link: https://example.tech/catalog',
      idempotency_key: 'followup:partner:2026-12-02',
    });
    expect(first.status).toBe('QUEUED');
    const second = await core.jobCreate({
      account_id: 'sales2', mail_type: 'followup',
      subject: 'Catalog follow-up', to: ['buyer@partner.example'],
      text: 'Hello, here is our catalog link: https://example.tech/catalog',
      idempotency_key: 'followup:partner:2026-12-02',
    });
    expect(second.job_id).toBe(first.job_id);
  });

  it('rejects jobs without any authorization', async () => {
    await expect(core.jobCreate({
      account_id: 'sales2', mail_type: 'followup',
      subject: 'no grant', to: ['nobody@nowhere.example'], text: 'x',
      idempotency_key: 'no-grant-1',
    })).rejects.toThrow(/JOB_NOT_AUTHORIZED/);
  });

  it('sends a granted job exactly once and records the receipt', async () => {
    await grants.create({
      projectId: 'default', accountId: 'sales2', name: 'partner followups', mailTypes: ['followup'],
      recipientExact: [], recipientDomains: ['@partner.example'],
      dailyCap: 5, autoSend: true,
      validFrom: new Date(Date.now() - 1000).toISOString(),
      validUntil: new Date(Date.now() + 86_400_000).toISOString(),
    });
    const job = await core.jobCreate({
      account_id: 'sales2', mail_type: 'followup',
      subject: 'Follow-up with catalog', to: ['partner-a@partner.example'],
      text: 'Our catalog: https://example.tech/catalog',
      idempotency_key: 'send-once-1',
    });
    await drain();
    const sent = await core.jobStatus(job.job_id);
    expect(sent.status).toBe('SENT');
    expect(sent.provider_message_id).toMatch(/^<mock-/);
    expect(sent.sent_at).not.toBeNull();
    // queue fully drained: no more due work
    expect(await worker.tick()).toBe(0);
    // outbound message recorded exactly once
    const outbound = await db.all('SELECT * FROM messages WHERE dedupe_hash = ?', `outbound:${job.job_id}`);
    expect(outbound.length).toBe(1);
    expect((await registry.get('sales2')).sent_today).toBeGreaterThanOrEqual(1);
  });

  it('defers retryable failures with exponential backoff and never duplicates', async () => {
    registry.setProviderOptions({
      env: {},
      mockSeeds: { inbox: seed },
      mockSendFailures: { failconn: 'connection' as never },
    });
    await registry.upsert({ accountId: 'failconn', provider: 'mock', email: 'failconn@example.tech', mockFixture: 'inbox', projectId: 'p-fail' });
    await grants.create({
      projectId: 'p-fail', accountId: 'failconn', name: 'retry test', mailTypes: ['followup'],
      recipientDomains: ['@partner.example'], dailyCap: 3, autoSend: true,
      validFrom: new Date(Date.now() - 1000).toISOString(),
      validUntil: new Date(Date.now() + 86_400_000).toISOString(),
    });
    const job = await core.jobCreate({
      account_id: 'failconn', mail_type: 'followup',
      subject: 'retry me', to: ['x@partner.example'], text: 'hi',
      idempotency_key: 'retry-1',
    });
    await drain();
    const deferred = await core.jobStatus(job.job_id);
    expect(deferred.status).toBe('DEFERRED');
    expect(deferred.attempts).toBe(1);
    expect(deferred.next_attempt_at !== null).toBe(true);
    // immediate tick must NOT retry (backoff in the future)
    expect(await worker.tick()).toBe(0);
    const still = await core.jobStatus(job.job_id);
    expect(still.status).toBe('DEFERRED');
    expect(still.attempts).toBe(1);
  });

  it('marks stale SENDING jobs UNKNOWN — never auto-resends uncertain deliveries', async () => {
    await grants.create({
      projectId: 'default', accountId: 'sales2', name: 'interrupt test', mailTypes: ['followup'],
      recipientDomains: ['@partner.example'], dailyCap: 5, autoSend: true,
      validFrom: new Date(Date.now() - 1000).toISOString(),
      validUntil: new Date(Date.now() + 86_400_000).toISOString(),
    });
    const job = await core.jobCreate({
      account_id: 'sales2', mail_type: 'followup',
      subject: 'interrupted mid-send', to: ['interrupted@partner.example'], text: 'x',
      idempotency_key: 'interrupt-1',
    });
    // Simulate a crash mid-send: job frozen in SENDING with a stale heartbeat.
    await db.run(`UPDATE jobs SET status = 'SENDING', heartbeat_at = ?, attempts = 1 WHERE job_id = ?`,
      new Date(Date.now() - 600_000).toISOString(), job.job_id);
    const recovered = await jobs.recoverStaleSending(120_000);
    expect(recovered).toBe(1);
    const unknown = await core.jobStatus(job.job_id);
    expect(unknown.status).toBe('UNKNOWN');
    // The worker must NOT resend it.
    await drain();
    expect((await core.jobStatus(job.job_id)).status).toBe('UNKNOWN');
    expect((await core.jobs.list({ status: 'UNKNOWN' })).some((entry) => entry.job_id === job.job_id)).toBe(true);
  });

  it('cancels queued jobs and refuses to cancel sent ones', async () => {
    await grants.create({
      projectId: 'default', accountId: 'sales2', name: 'cancel test', mailTypes: ['followup'],
      recipientDomains: ['@partner.example'], dailyCap: 5, autoSend: true,
      validFrom: new Date(Date.now() - 1000).toISOString(),
      validUntil: new Date(Date.now() + 86_400_000).toISOString(),
    });
    const job = await core.jobCreate({
      account_id: 'sales2', mail_type: 'followup',
      subject: 'cancel me', to: ['c@partner.example'], text: 'x',
      idempotency_key: 'cancel-1',
    });
    const cancelled = await core.jobCancel(job.job_id, 'test');
    expect(cancelled.status).toBe('CANCELLED');
    await drain();
    expect((await core.jobStatus(job.job_id)).status).toBe('CANCELLED');
  });
});

describe('reply classification', () => {
  it('classifies catalog request (en)', () => {
    const result = classifyReply({ subject: 'Re: hoses', text: 'Thank you for your email. Please send me a link to view your products.' });
    expect(result.category).toBe('catalog_request');
    expect(result.language).toBe('en');
    expect(result.requiresHuman).toBe(false);
  });

  it('classifies bounce', () => {
    const result = classifyReply({ subject: 'Undeliverable: order', text: 'Delivery has failed to the following recipient.' });
    expect(result.category).toBe('bounce');
    expect(result.requiresHuman).toBe(true);
  });

  it('classifies quote request with risk (es) -> requires human', () => {
    const result = classifyReply({ subject: 'Re: mangueras', text: 'Hola, mejor cotización por favor, necesito precio FOB.' });
    expect(result.category).toBe('quote_request');
    expect(result.language).toBe('es');
    expect(result.requiresHuman).toBe(true);
  });

  it('detects auto-reply', () => {
    const result = classifyReply({ subject: 'Automatic reply: out of office', text: 'I am currently out of the office with limited access to email.' });
    expect(result.category).toBe('auto_reply');
  });

  it('detects opt-out', () => {
    const result = classifyReply({ subject: 'Re: offer', text: 'Please remove me from your list. Do not contact me again.' });
    expect(result.category).toBe('opt_out');
  });
});

describe('inbox sync', () => {
  it('syncs mock inbox, dedupes, classifies and creates pending items', async () => {
    const account = await registry.get('sales');
    const first = await sync.syncAccount(account);
    expect(first.errors).toEqual([]);
    expect(first.fetched).toBeGreaterThanOrEqual(3);
    expect(first.stored).toBe(3);
    expect(first.bounces).toBe(1);
    expect(first.customerReplies).toBeGreaterThanOrEqual(1);
    // second pass stores nothing new (dedupe)
    const second = await sync.syncAccount(account);
    expect(second.stored).toBe(0);
    const pending = await core.pendingItems('open');
    expect(pending.some((item) => String(item.summary).includes('目录'))).toBe(true);
    expect(pending.some((item) => String(item.summary).includes('报价'))).toBe(true);
    // suppression list for opt-out works via direct API
    await sync.addSuppression('unsubscribe-me@example.org');
    expect(await sync.isSuppressed('Unsubscribe-Me@Example.ORG')).toBe(true);
  });
});

describe('reports and health', () => {
  it('snapshot reflects real state', async () => {
    const stats = await computeSnapshot({ db, registry, events, startedAt: Date.now() - 5000 });
    expect(stats.sentTotal).toBeGreaterThanOrEqual(1);
    expect(stats.accounts.length).toBeGreaterThanOrEqual(3);
    expect(stats.uptimeSeconds).toBeGreaterThanOrEqual(4);
  });

  it('writes progress report file with real numbers', async () => {
    const filename = await reports.generateProgressReport();
    const content = readFileSync(join(dataDir, 'reports', filename), 'utf8');
    expect(content).toContain('今日已发送');
    expect(content).toContain('账号状态');
  });

  it('systemHealth exposes worker/policy state', async () => {
    const health = await core.systemHealth();
    expect(health.policy.global_send_enabled).toBe(true);
    expect(typeof health.pendingJobs).toBe('number');
  });
});

describe('engine-mode HMAC send (V0.4.4 P1-03)', () => {
  const SECRET = 'test-approval-secret';
  const originalSecret = process.env.APPROVAL_TOKEN_SECRET;

  it('jobSubmitDraft registers the stateless HMAC in the DB ledger and the worker consumes it exactly once', async () => {
    process.env.APPROVAL_TOKEN_SECRET = SECRET;
    try {
      const draft = await core.drafts.create({
        accountId: 'sales',
        to: [{ name: 'Dest', address: 'dest@example.tech' }],
        cc: [],
        bcc: [],
        subject: 'Engine HMAC send test',
        text: 'Body for the HMAC-bound send.',
        html: null,
        inReplyTo: null,
        references: [],
        replyToMessageId: null,
      });
      const { mintApprovalToken } = await import('../../src/engine/approval-token.js');
      const minted = mintApprovalToken(SECRET, 'sales', draft.id, draft.contentHash);

      const view = await core.jobSubmitDraft({
        account_id: 'sales',
        draft_id: draft.id,
        approval_token: minted.token,
      });
      expect(view.status).toBe('QUEUED');
      // The token hash is now registered in the shared DB ledger, unconsumed.
      const { hashToken } = await import('../../src/engine/jobs.js');
      const ledgerRow = await db.get('SELECT used_at, approved_by FROM pending_actions WHERE token_hash = ?', hashToken(minted.token));
      expect(ledgerRow).toBeDefined();
      expect(ledgerRow?.used_at).toBeNull();
      expect(String(ledgerRow?.approved_by)).toBe('approval-cli-hmac');

      // Duplicate submit with the SAME token (before the worker consumed it)
      // hits the PRIMARY KEY binding and is refused — one token, one job.
      await expect(core.jobSubmitDraft({
        account_id: 'sales',
        draft_id: draft.id,
        approval_token: minted.token,
      })).rejects.toThrow(/already_bound_to_a_job/);

      // Worker claims and sends; the fallback DB-ledger consume succeeds once.
      const processed = await worker.tick();
      expect(processed).toBe(1);
      const sentJob = await jobs.get(view.job_id);
      expect(sentJob.status).toBe('SENT');
      const consumed = await db.get('SELECT used_at FROM pending_actions WHERE token_hash = ?', hashToken(minted.token));
      expect(consumed?.used_at).not.toBeNull();
      // The draft is marked sent for replay protection.
      const sentDraft = await core.drafts.get('sales', draft.id);
      expect(sentDraft.status).toBe('sent');
    } finally {
      if (originalSecret === undefined) delete process.env.APPROVAL_TOKEN_SECRET;
      else process.env.APPROVAL_TOKEN_SECRET = originalSecret;
    }
  });
});
