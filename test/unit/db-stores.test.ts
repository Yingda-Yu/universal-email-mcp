import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createDbApprovalService, createDbDraftStore, createEngineDatabase } from '../../src/engine/store-factory.js';
import { DbApprovalService } from '../../src/engine/db-approvals.js';
import { DbDraftStore } from '../../src/engine/db-drafts.js';
import type { EmailStore } from '../../src/engine/db.js';
import { computeDraftHash, type CreateDraftInput } from '../../src/core/draft-store.js';
import { silentLogger } from '../../src/core/logger.js';

/**
 * P0-03 — database-backed draft store & approval service (SQLite dialect).
 * The cross-instance cases double as the serverless acceptance semantics:
 * independent instances sharing one database must see each other's writes.
 */

let dataDir: string;

beforeAll(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'email-db-stores-test-'));
});

afterAll(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

async function makeDb(name: string): Promise<EmailStore> {
  return await createEngineDatabase({ url: join(dataDir, name), logger: silentLogger() });
}

function draftInput(): CreateDraftInput {
  return {
    accountId: 'test-account',
    to: [{ name: 'Dest', address: 'dest@example.com' }],
    cc: [],
    bcc: [],
    subject: 'Hello from DB',
    text: 'body text',
    html: null,
    inReplyTo: null,
    references: [],
    replyToMessageId: null,
  };
}

const RECEIPT = {
  providerMessageId: 'msg_123',
  accepted: ['dest@example.com'],
  rejected: [],
  response: '250 OK',
  partial: false,
  sentAt: '2026-12-04T10:00:00.000Z',
};

const CONTENT_HASH = 'a'.repeat(64);

describe('DbDraftStore (SQLite)', () => {
  it('create → get → markSent lifecycle persists status, hash and receipt', async () => {
    const db = await makeDb('drafts-lifecycle.db');
    const store = new DbDraftStore(db);
    const created = await store.create(draftInput());
    expect(created.id).toMatch(/^drft_[a-f0-9]{24}$/);
    expect(created.status).toBe('draft');
    expect(created.contentHash).toBe(computeDraftHash(created));

    const fetched = await store.get('test-account', created.id);
    expect(fetched).toEqual(created);

    const row = await db.get('SELECT payload, content_hash, status FROM drafts WHERE draft_id = ?', created.id);
    expect(String(row?.status)).toBe('draft');
    expect(String(row?.content_hash)).toBe(created.contentHash);
    expect(JSON.parse(String(row?.payload))).toEqual(created);

    const sent = await store.markSent('test-account', created.id, RECEIPT);
    expect(sent.status).toBe('sent');
    expect(sent.sentAt).toBe(RECEIPT.sentAt);
    expect(sent.receipt).toEqual(RECEIPT);
    // contentHash stays bound to the original content after markSent.
    expect(sent.contentHash).toBe(created.contentHash);
    expect(await store.get('test-account', created.id)).toEqual(sent);

    await expect(store.markSent('test-account', created.id, RECEIPT)).rejects.toMatchObject({
      code: 'DRAFT_ALREADY_SENT',
    });
    await expect(store.get('test-account', 'drft_' + '0'.repeat(24))).rejects.toMatchObject({
      code: 'DRAFT_NOT_FOUND',
    });
    await expect(store.get('other-account', created.id)).rejects.toMatchObject({ code: 'DRAFT_NOT_FOUND' });
    db.close();
  });

  it('update() rewrites content, recomputes the hash and persists it', async () => {
    const db = await makeDb('drafts-update.db');
    const store = new DbDraftStore(db);
    const created = await store.create(draftInput());

    const updated = await store.update('test-account', created.id, (draft) => ({
      ...draft,
      subject: 'Edited subject',
      text: 'edited body',
    }));
    expect(updated.subject).toBe('Edited subject');
    expect(updated.contentHash).toBe(computeDraftHash(updated));
    expect(await store.get('test-account', created.id)).toEqual(updated);

    const row = await db.get('SELECT payload, content_hash FROM drafts WHERE draft_id = ?', created.id);
    expect(String(row?.content_hash)).toBe(updated.contentHash);
    db.close();
  });

  it('update() fails with DRAFT_CONTENT_CHANGED on optimistic concurrency conflict', async () => {
    const db = await makeDb('drafts-conflict.db');
    const store = new DbDraftStore(db);
    const created = await store.create(draftInput());

    await expect(
      store.update('test-account', created.id, (draft) => {
        // Simulate a concurrent writer committing between this update()'s
        // read phase and its guarded rewrite (runs synchronously on SQLite).
        const hijacked = { ...draft, subject: 'hijacked' };
        void db.run(
          `UPDATE drafts SET payload = ?, content_hash = ? WHERE draft_id = ?`,
          JSON.stringify({ ...hijacked, contentHash: computeDraftHash(hijacked) }),
          computeDraftHash(hijacked),
          created.id,
        );
        return { ...draft, subject: 'my edit' };
      }),
    ).rejects.toMatchObject({ code: 'DRAFT_CONTENT_CHANGED' });

    // The guarded rewrite must NOT clobber the concurrent writer's change.
    const row = await db.get('SELECT payload FROM drafts WHERE draft_id = ?', created.id);
    expect((JSON.parse(String(row?.payload)) as { subject: string }).subject).toBe('hijacked');
    db.close();
  });

  it('get() rejects when the payload hash and the column disagree', async () => {
    const db = await makeDb('drafts-tamper.db');
    const store = new DbDraftStore(db);
    const created = await store.create(draftInput());
    await db.run(`UPDATE drafts SET content_hash = ? WHERE draft_id = ?`, 'f'.repeat(64), created.id);
    await expect(store.get('test-account', created.id)).rejects.toMatchObject({ code: 'DRAFT_CONTENT_CHANGED' });
    db.close();
  });
});

describe('DbApprovalService (SQLite)', () => {
  it('mint → consume succeeds once; replay is rejected', async () => {
    const db = await makeDb('approvals-lifecycle.db');
    const service = new DbApprovalService(db, {}, silentLogger());
    const minted = await service.mint({
      accountId: 'test-account',
      draftId: 'drft_' + '1'.repeat(24),
      contentHash: CONTENT_HASH,
      approvedBy: ' human ',
      ttlSeconds: 300,
    });
    expect(minted.token.length).toBeGreaterThanOrEqual(20);

    const record = await service.consume({
      token: minted.token,
      accountId: 'test-account',
      draftId: 'drft_' + '1'.repeat(24),
      contentHash: CONTENT_HASH,
    });
    expect(record.accountId).toBe('test-account');
    expect(record.approvedBy).toBe('human');
    expect(record.usedAt).not.toBeNull();

    await expect(
      service.consume({
        token: minted.token,
        accountId: 'test-account',
        draftId: 'drft_' + '1'.repeat(24),
        contentHash: CONTENT_HASH,
      }),
    ).rejects.toMatchObject({ code: 'APPROVAL_ALREADY_USED' });
    await expect(
      service.consumeByHash({
        tokenHash: record.tokenHash,
        accountId: 'test-account',
        draftId: 'drft_' + '1'.repeat(24),
        contentHash: CONTENT_HASH,
      }),
    ).rejects.toMatchObject({ code: 'APPROVAL_ALREADY_USED' });
    db.close();
  });

  it('expired tokens are rejected with APPROVAL_EXPIRED', async () => {
    const db = await makeDb('approvals-expired.db');
    let now = Date.parse('2026-12-04T10:00:00.000Z');
    const service = new DbApprovalService(db, { now: () => new Date(now) }, silentLogger());
    const minted = await service.mint({
      accountId: 'test-account',
      draftId: 'drft_' + '2'.repeat(24),
      contentHash: CONTENT_HASH,
      approvedBy: 'human',
      ttlSeconds: 60,
    });
    now += 61_000;
    await expect(
      service.consume({
        token: minted.token,
        accountId: 'test-account',
        draftId: 'drft_' + '2'.repeat(24),
        contentHash: CONTENT_HASH,
      }),
    ).rejects.toMatchObject({ code: 'APPROVAL_EXPIRED' });
    db.close();
  });

  it('content-hash mismatch and unknown tokens are APPROVAL_INVALID', async () => {
    const db = await makeDb('approvals-invalid.db');
    const service = new DbApprovalService(db, {}, silentLogger());
    const minted = await service.mint({
      accountId: 'test-account',
      draftId: 'drft_' + '3'.repeat(24),
      contentHash: CONTENT_HASH,
      approvedBy: 'human',
    });
    await expect(
      service.consume({
        token: minted.token,
        accountId: 'test-account',
        draftId: 'drft_' + '3'.repeat(24),
        contentHash: 'b'.repeat(64),
      }),
    ).rejects.toMatchObject({ code: 'APPROVAL_INVALID' });
    await expect(
      service.consume({ token: minted.token, accountId: 'test-account', draftId: 'drft_' + '4'.repeat(24), contentHash: CONTENT_HASH }),
    ).rejects.toMatchObject({ code: 'APPROVAL_INVALID' });
    await expect(
      service.consume({ token: minted.token, accountId: 'other-account', draftId: 'drft_' + '3'.repeat(24), contentHash: CONTENT_HASH }),
    ).rejects.toMatchObject({ code: 'APPROVAL_INVALID' });
    await expect(
      service.consume({ token: 'short', accountId: 'test-account', draftId: 'drft_' + '3'.repeat(24), contentHash: CONTENT_HASH }),
    ).rejects.toMatchObject({ code: 'APPROVAL_INVALID' });
    db.close();
  });

  it('mint rejects invalid identifiers, approvedBy and ttl', async () => {
    const db = await makeDb('approvals-validate.db');
    const service = new DbApprovalService(db, {}, silentLogger());
    const draftId = 'drft_' + '5'.repeat(24);
    await expect(service.mint({ accountId: 'BAD ACCOUNT', draftId, contentHash: CONTENT_HASH, approvedBy: 'human' })).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });
    await expect(service.mint({ accountId: 'test-account', draftId: 'nope', contentHash: CONTENT_HASH, approvedBy: 'human' })).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });
    await expect(service.mint({ accountId: 'test-account', draftId, contentHash: 'zz', approvedBy: 'human' })).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });
    await expect(service.mint({ accountId: 'test-account', draftId, contentHash: CONTENT_HASH, approvedBy: '' })).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });
    await expect(service.mint({ accountId: 'test-account', draftId, contentHash: CONTENT_HASH, approvedBy: 'human', ttlSeconds: 0 })).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });
    await expect(service.mint({ accountId: 'test-account', draftId, contentHash: CONTENT_HASH, approvedBy: 'human', ttlSeconds: 100000 })).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });
    db.close();
  });
});

describe('cross-instance semantics (shared SQLite database)', () => {
  it('a draft created by instance A is visible and mutable by instance B', async () => {
    const db = await makeDb('cross-drafts.db');
    // Instance A comes from the factory (typed as the file-based DraftStore
    // contract); instance B is the DB implementation directly, so the test
    // also covers update(), which the file store gains alongside attachments.
    const storeA = createDbDraftStore(db);
    const storeB = new DbDraftStore(db);

    const created = await storeA.create(draftInput());
    const seenByB = await storeB.get('test-account', created.id);
    expect(seenByB.subject).toBe(draftInput().subject);

    const updatedByB = await storeB.update('test-account', created.id, (draft) => ({ ...draft, subject: 'updated by B' }));
    expect(updatedByB.subject).toBe('updated by B');
    expect((await storeA.get('test-account', created.id)).subject).toBe('updated by B');

    await storeA.markSent('test-account', created.id, RECEIPT);
    expect((await storeB.get('test-account', created.id)).status).toBe('sent');
    await expect(storeB.markSent('test-account', created.id, RECEIPT)).rejects.toMatchObject({
      code: 'DRAFT_ALREADY_SENT',
    });
    db.close();
  });

  it('a token minted by instance A is consumable exactly once via instance B', async () => {
    const db = await makeDb('cross-approvals.db');
    const serviceA = createDbApprovalService(db, silentLogger());
    const serviceB = createDbApprovalService(db, silentLogger());
    const draftId = 'drft_' + '6'.repeat(24);

    const minted = await serviceA.mint({ accountId: 'test-account', draftId, contentHash: CONTENT_HASH, approvedBy: 'human' });
    const record = await serviceB.consume({
      token: minted.token,
      accountId: 'test-account',
      draftId,
      contentHash: CONTENT_HASH,
    });
    expect(record.usedAt).not.toBeNull();
    await expect(
      serviceB.consume({ token: minted.token, accountId: 'test-account', draftId, contentHash: CONTENT_HASH }),
    ).rejects.toMatchObject({ code: 'APPROVAL_ALREADY_USED' });
    db.close();
  });
});

describe('schema readiness', () => {
  it('creates pending_actions and records schema_version 4', async () => {
    const db = await makeDb('schema-v4.db');
    const row = await db.get(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'pending_actions'`);
    expect(row).toBeDefined();
    const budgetRow = await db.get(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'send_budget'`);
    expect(budgetRow).toBeDefined();
    const version = await db.get(`SELECT value FROM engine_meta WHERE key = 'schema_version'`);
    expect(String(version?.value)).toBe('4');
    db.close();
  });
});
