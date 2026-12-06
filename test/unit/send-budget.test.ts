import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createEngineDatabase } from '../../src/engine/store-factory.js';
import { SendBudget } from '../../src/engine/send-budget.js';
import type { EmailStore } from '../../src/engine/db.js';
import { silentLogger } from '../../src/core/logger.js';

/**
 * V0.4.4 P1-02 — durable SMTP submission budget + authorization expiry.
 * The budget must survive instance restarts, count retries, reset on a new
 * window key and refuse every send path once the authorization has expired.
 */

let dataDir: string;

beforeAll(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'email-send-budget-test-'));
});

afterAll(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

async function makeDb(name: string): Promise<EmailStore> {
  return await createEngineDatabase({ url: join(dataDir, name), logger: silentLogger() });
}

const RECORD = {
  jobId: 'job_test',
  accountId: 'acc',
  attempt: 1,
  subject: 'Test',
  recipients: ['dest@example.com'],
};

describe('SendBudget.fromEnv', () => {
  it('is unlimited and never-expiring by default', () => {
    const budget = SendBudget.fromEnv({});
    expect(budget.limit).toBeNull();
    expect(budget.expiresAt).toBeNull();
    expect(budget.isWithinAuthorizationWindow()).toBe(true);
  });

  it('parses limit and expiry from env', () => {
    const budget = SendBudget.fromEnv({
      EMAIL_SEND_SUBMISSION_LIMIT: '5',
      EMAIL_SEND_WINDOW_KEY: 'v044-test',
      EMAIL_SEND_AUTHORIZATION_EXPIRES_AT: '2030-01-01T00:00:00.000Z',
    });
    expect(budget.limit).toBe(5);
    expect(budget.windowKey).toBe('v044-test');
    expect(budget.isWithinAuthorizationWindow(Date.parse('2029-12-31T23:59:59Z'))).toBe(true);
    expect(budget.isWithinAuthorizationWindow(Date.parse('2030-01-01T00:00:01Z'))).toBe(false);
  });

  it('rejects malformed config', () => {
    expect(() => SendBudget.fromEnv({ EMAIL_SEND_SUBMISSION_LIMIT: 'many' })).toThrow();
    expect(() => SendBudget.fromEnv({ EMAIL_SEND_AUTHORIZATION_EXPIRES_AT: 'yesterday' })).toThrow();
  });
});

describe('SendBudget consumption (SQLite)', () => {
  it('counts submissions and refuses once the limit is reached', async () => {
    const db = await makeDb('budget-basic.db');
    const budget = new SendBudget({ limit: 3, windowKey: 'w1', expiresAt: null });
    for (let i = 1; i <= 3; i += 1) {
      await budget.consumeSubmission(db, { ...RECORD, jobId: `job_${i}` });
    }
    await expect(budget.consumeSubmission(db, RECORD)).rejects.toThrow(/SEND_BUDGET_EXHAUSTED|exhausted/i);
    const usage = await budget.usage(db);
    expect(usage.used).toBe(3);
    expect(usage.remaining).toBe(0);
    const audit = await db.all('SELECT * FROM send_submissions');
    expect(audit).toHaveLength(3); // the refused 4th submission left no audit row
    await db.close();
  });

  it('resets the counter when the window key changes (new deployment window)', async () => {
    const db = await makeDb('budget-window.db');
    const first = new SendBudget({ limit: 2, windowKey: 'w1', expiresAt: null });
    await first.consumeSubmission(db, RECORD);
    await first.consumeSubmission(db, RECORD);
    await expect(first.consumeSubmission(db, RECORD)).rejects.toThrow();
    // Same database, fresh window: the counter starts from zero again.
    const second = new SendBudget({ limit: 2, windowKey: 'w2', expiresAt: null });
    const usage = await second.usage(db);
    expect(usage.used).toBe(0);
    expect(usage.remaining).toBe(2);
    await second.consumeSubmission(db, RECORD);
    expect((await second.usage(db)).used).toBe(1);
    await db.close();
  });

  it('persists across independent instances sharing one database file', async () => {
    const db = await makeDb('budget-shared.db');
    const instanceA = new SendBudget({ limit: 2, windowKey: 'w1', expiresAt: null });
    const instanceB = new SendBudget({ limit: 2, windowKey: 'w1', expiresAt: null });
    await instanceA.consumeSubmission(db, RECORD);
    await instanceB.consumeSubmission(db, RECORD);
    await expect(instanceA.consumeSubmission(db, RECORD)).rejects.toThrow();
    await db.close();
  });

  it('records the audit trail with job, attempt and recipients', async () => {
    const db = await makeDb('budget-audit.db');
    const budget = new SendBudget({ limit: null, windowKey: '', expiresAt: null });
    await budget.consumeSubmission(db, { ...RECORD, attempt: 2, recipients: ['a@example.com', 'b@example.com'] });
    const rows = await db.all('SELECT * FROM send_submissions');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.job_id).toBe('job_test');
    expect(rows[0]!.attempt).toBe(2);
    expect(JSON.parse(String(rows[0]!.recipients))).toEqual(['a@example.com', 'b@example.com']);
    await db.close();
  });

  it('assertWithinAuthorizationWindow throws once expired', () => {
    const budget = new SendBudget({ limit: null, windowKey: '', expiresAt: Date.now() - 1000 });
    expect(() => budget.assertWithinAuthorizationWindow()).toThrow(/expired/i);
  });
});
