import { EmailMcpError } from '../core/errors.js';
import type { EmailStore } from './db.js';
import { nowIso } from './ids.js';

/**
 * V0.4.4 P1-02 — durable SMTP submission budget + authorization expiry.
 *
 * The test window is configured purely through environment variables, so it
 * is enforced identically on every serverless instance and cannot be reset
 * by an instance restart:
 *
 *   EMAIL_SEND_SUBMISSION_LIMIT         hard cap of SMTP submissions per window
 *                                       (unset/0 => unlimited, production default)
 *   EMAIL_SEND_WINDOW_KEY               identifies the current window; when the
 *                                       stored key differs the counter resets
 *                                       (e.g. a new deployment = new window)
 *   EMAIL_SEND_AUTHORIZATION_EXPIRES_AT ISO timestamp; after it, EVERY send
 *                                       path (submit + worker) is refused with
 *                                       SEND_AUTHORIZATION_EXPIRED until the
 *                                       deployment is refreshed.
 *
 * Every actual SMTP submission consumes exactly one unit of the budget in an
 * atomic transaction (row lock on PostgreSQL, single-writer on SQLite) and
 * leaves an audit row in send_submissions, retries included. The counter
 * therefore cannot be bypassed by concurrency or by retry loops.
 */

export interface SendBudgetConfig {
  limit: number | null;
  windowKey: string;
  expiresAt: number | null;
}

export interface SendBudgetUsage {
  limit: number | null;
  used: number;
  remaining: number | null;
  window_key: string;
  expires_at: string | null;
}

export interface SubmissionRecord {
  jobId: string;
  accountId: string;
  attempt: number;
  subject: string;
  recipients: string[];
}

const BUDGET_KEY = 'global';

function parseTimestamp(value: string | undefined, field: string): number | null {
  if (value === undefined || value.trim().length === 0) {
    return null;
  }
  const parsed = Date.parse(value.trim());
  if (Number.isNaN(parsed)) {
    throw new EmailMcpError('CONFIG_INVALID', `${field} must be an ISO 8601 timestamp`);
  }
  return parsed;
}

function parseLimit(value: string | undefined): number | null {
  if (value === undefined || value.trim().length === 0) {
    return null;
  }
  if (!/^\d+$/.test(value.trim())) {
    throw new EmailMcpError('CONFIG_INVALID', 'EMAIL_SEND_SUBMISSION_LIMIT must be a non-negative integer');
  }
  const parsed = Number.parseInt(value, 10);
  return parsed > 0 ? parsed : null;
}

export class SendBudget {
  readonly limit: number | null;
  readonly windowKey: string;
  readonly expiresAt: number | null;

  constructor(config: SendBudgetConfig) {
    this.limit = config.limit;
    this.windowKey = config.windowKey;
    this.expiresAt = config.expiresAt;
  }

  static fromEnv(env: NodeJS.ProcessEnv): SendBudget {
    return new SendBudget({
      limit: parseLimit(env.EMAIL_SEND_SUBMISSION_LIMIT),
      windowKey: (env.EMAIL_SEND_WINDOW_KEY ?? '').trim(),
      expiresAt: parseTimestamp(env.EMAIL_SEND_AUTHORIZATION_EXPIRES_AT, 'EMAIL_SEND_AUTHORIZATION_EXPIRES_AT'),
    });
  }

  /** True when no expiry is configured or the expiry has not passed yet. */
  isWithinAuthorizationWindow(now: number = Date.now()): boolean {
    return this.expiresAt === null || now < this.expiresAt;
  }

  /**
   * Hard gate for every send path. Throws (non-retryable) once the test
   * authorization window has lapsed — used by jobSubmitDraft AND the worker
   * so an expired window can never submit or dispatch a message.
   */
  assertWithinAuthorizationWindow(now: number = Date.now()): void {
    if (!this.isWithinAuthorizationWindow(now)) {
      throw new EmailMcpError(
        'SEND_AUTHORIZATION_EXPIRED',
        'The temporary send authorization window has expired. Redeploy with a fresh authorization to send.',
      );
    }
  }

  /** Read-only snapshot for status surfaces (never mutates state). */
  async usage(db: EmailStore): Promise<SendBudgetUsage> {
    if (this.limit === null) {
      return {
        limit: null,
        used: 0,
        remaining: null,
        window_key: this.windowKey,
        expires_at: this.expiresAt === null ? null : new Date(this.expiresAt).toISOString(),
      };
    }
    const row = await db.get('SELECT used, window_key FROM send_budget WHERE budget_key = ?', BUDGET_KEY);
    const used = row === undefined || String(row.window_key) !== this.windowKey ? 0 : Number(row.used);
    return {
      limit: this.limit,
      used,
      remaining: Math.max(this.limit - used, 0),
      window_key: this.windowKey,
      expires_at: this.expiresAt === null ? null : new Date(this.expiresAt).toISOString(),
    };
  }

  /**
   * Atomically consume one submission slot and write the audit row. Throws
   * SEND_BUDGET_EXHAUSTED (non-retryable) when the limit is reached — the
   * caller must NOT submit to SMTP afterwards.
   */
  async consumeSubmission(db: EmailStore, record: SubmissionRecord): Promise<void> {
    if (this.limit === null) {
      // No limit configured: still record the audit row for traceability.
      await this.insertAuditRow(db, record);
      return;
    }
    const limit = this.limit; // keep non-null narrowing inside the closure
    await db.transaction(async () => {
      // PostgreSQL: FOR UPDATE locks the counter row inside the transaction so
      // concurrent serverless instances serialize on it. SQLite: single-writer.
      const rowLock = db.supportsRowLock ? ' FOR UPDATE' : '';
      let row = await db.get(`SELECT used, window_key FROM send_budget WHERE budget_key = ?${rowLock}`, BUDGET_KEY);
      if (row === undefined) {
        await db.run(
          `INSERT INTO send_budget (budget_key, used, window_key, updated_at) VALUES (?, 0, ?, ?)`,
          BUDGET_KEY,
          this.windowKey,
          nowIso(),
        );
        row = await db.get(`SELECT used, window_key FROM send_budget WHERE budget_key = ?${rowLock}`, BUDGET_KEY);
      }
      let used = Number(row!.used);
      if (String(row!.window_key) !== this.windowKey) {
        used = 0; // new authorization window: counter resets
      }
      if (used >= limit) {
        throw new EmailMcpError(
          'SEND_BUDGET_EXHAUSTED',
          `SMTP submission budget exhausted for this window (limit=${limit}, used=${used})`,
        );
      }
      used += 1;
      await db.run(
        `UPDATE send_budget SET used = ?, window_key = ?, updated_at = ? WHERE budget_key = ?`,
        used,
        this.windowKey,
        nowIso(),
        BUDGET_KEY,
      );
      await this.insertAuditRow(db, record);
    });
  }

  private async insertAuditRow(db: EmailStore, record: SubmissionRecord): Promise<void> {
    await db.run(
      `INSERT INTO send_submissions (job_id, account_id, attempt, subject, recipients, submitted_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      record.jobId,
      record.accountId,
      record.attempt,
      record.subject.slice(0, 400),
      JSON.stringify(record.recipients),
      nowIso(),
    );
  }
}
