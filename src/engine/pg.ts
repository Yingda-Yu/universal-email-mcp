import { Buffer } from 'node:buffer';

import { Client, neon, type NeonQueryFunction, type QueryRows } from '@neondatabase/serverless';

import type { Logger } from '../core/logger.js';
import type { EmailStore, RunResult, SqlParam } from './db.js';

/**
 * PostgreSQL (Neon) engine store for serverless deployments.
 *
 * - Single statements run over the Neon HTTP driver (`neon(url).query`):
 *   stateless, no connection management, ideal for short-lived serverless
 *   invocations over HTTPS 443.
 * - Transactions use a real `Client` (WebSocket) with manual
 *   BEGIN/COMMIT/ROLLBACK because the HTTP driver only supports
 *   non-interactive transactions. While a transaction is open, run/get/all
 *   are routed to that same connection so transaction atomicity holds.
 *
 * SQL is authored with SQLite-style `?` placeholders and translated to
 * `$1..$n` per statement (no existing statement contains a literal `?`).
 */

/** Translate the first n `?` placeholders to `$1..$n` (in order). */
export function toPgSql(sql: string): string {
  let index = 0;
  return sql.replace(/\?/g, () => `$${++index}`);
}

/** Convert driver parameters: Uint8Array -> Buffer, everything else as-is. */
export function toPgParams(params: SqlParam[]): unknown[] {
  return params.map((param) => (param instanceof Uint8Array ? Buffer.from(param) : param));
}

/**
 * PostgreSQL DDL — mirrors the SQLite schema (SCHEMA_VERSION 3) exactly:
 * the 9 original engine tables keep their names, the P0-04 target tables
 * plus the P0-03 pending_actions (approval ledger) table are added.
 * Idempotent (IF NOT EXISTS everywhere).
 */
export const PG_DDL_STATEMENTS: string[] = [
  `CREATE TABLE IF NOT EXISTS engine_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS accounts (
    account_id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL DEFAULT 'default',
    provider TEXT NOT NULL,
    preset TEXT,
    email TEXT NOT NULL,
    username TEXT,
    credential_ref TEXT,
    imap_endpoint TEXT,
    smtp_endpoint TEXT,
    mock_fixture TEXT,
    account_status TEXT NOT NULL DEFAULT 'active',
    smtp_status TEXT NOT NULL DEFAULT 'unknown',
    imap_status TEXT NOT NULL DEFAULT 'unknown',
    daily_limit INTEGER NOT NULL DEFAULT 10,
    sent_today INTEGER NOT NULL DEFAULT 0,
    sent_today_date TEXT,
    last_success_at TEXT,
    last_error TEXT,
    last_checked_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS grants (
    grant_id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    account_id TEXT NOT NULL,
    name TEXT NOT NULL,
    mail_types TEXT NOT NULL,
    recipient_exact TEXT NOT NULL DEFAULT '[]',
    recipient_domains TEXT NOT NULL DEFAULT '[]',
    daily_cap INTEGER NOT NULL DEFAULT 10,
    auto_send INTEGER NOT NULL DEFAULT 0,
    valid_from TEXT NOT NULL,
    valid_until TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    revoked_at TEXT,
    revoked_reason TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS jobs (
    job_id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    account_id TEXT NOT NULL,
    job_type TEXT NOT NULL,
    status TEXT NOT NULL,
    payload TEXT NOT NULL,
    idempotency_key TEXT UNIQUE,
    approval_token_hash TEXT,
    grant_id TEXT,
    draft_id TEXT,
    attempts INTEGER NOT NULL DEFAULT 0,
    max_attempts INTEGER NOT NULL DEFAULT 5,
    next_attempt_at TEXT,
    last_error TEXT,
    error_code TEXT,
    provider_message_id TEXT,
    created_by TEXT NOT NULL DEFAULT 'api',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    sent_at TEXT,
    heartbeat_at TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_jobs_status ON jobs(status, next_attempt_at)`,
  `CREATE INDEX IF NOT EXISTS idx_jobs_account ON jobs(account_id, created_at)`,
  `CREATE TABLE IF NOT EXISTS messages (
    message_pk TEXT PRIMARY KEY,
    account_id TEXT NOT NULL,
    project_id TEXT NOT NULL DEFAULT 'default',
    direction TEXT NOT NULL,
    folder TEXT,
    uid INTEGER,
    message_id_header TEXT,
    in_reply_to TEXT,
    references_txt TEXT,
    subject TEXT,
    from_addr TEXT,
    to_addrs TEXT,
    cc_addrs TEXT,
    date TEXT,
    snippet TEXT,
    body_text TEXT,
    has_attachments INTEGER NOT NULL DEFAULT 0,
    attachment_meta TEXT,
    thread_id TEXT,
    classification TEXT,
    classification_confidence REAL,
    intent TEXT,
    needs_action INTEGER NOT NULL DEFAULT 0,
    is_bounce INTEGER NOT NULL DEFAULT 0,
    dedupe_hash TEXT NOT NULL UNIQUE,
    provider_message_id TEXT,
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_messages_account ON messages(account_id, direction, date)`,
  `CREATE INDEX IF NOT EXISTS idx_messages_thread ON messages(thread_id)`,
  `CREATE TABLE IF NOT EXISTS pending_items (
    item_id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    message_pk TEXT NOT NULL,
    kind TEXT NOT NULL,
    summary TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'open',
    created_at TEXT NOT NULL,
    resolved_at TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS events (
    event_id BIGSERIAL PRIMARY KEY,
    ts TEXT NOT NULL,
    level TEXT NOT NULL,
    event_type TEXT NOT NULL,
    ref TEXT,
    message TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_events_ts ON events(ts)`,
  `CREATE TABLE IF NOT EXISTS heartbeats (
    role TEXT PRIMARY KEY,
    ts TEXT NOT NULL,
    pid INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS engine_runs (
    run_id BIGSERIAL PRIMARY KEY,
    started_at TEXT NOT NULL,
    stopped_at TEXT,
    pid INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS threads (
    thread_pk TEXT PRIMARY KEY,
    account_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    subject TEXT,
    last_message_at TEXT,
    created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS drafts (
    draft_id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    mail_type TEXT NOT NULL,
    payload TEXT NOT NULL,
    content_hash TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'draft',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS pending_actions (
    token_hash TEXT PRIMARY KEY,
    account_id TEXT NOT NULL,
    draft_id TEXT NOT NULL,
    content_hash TEXT NOT NULL,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    approved_by TEXT NOT NULL,
    used_at TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_pending_actions_account ON pending_actions(account_id, draft_id)`,
  `CREATE TABLE IF NOT EXISTS suppressions (
    suppression_id BIGSERIAL PRIMARY KEY,
    project_id TEXT NOT NULL,
    account_id TEXT,
    address TEXT NOT NULL,
    reason TEXT NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE(project_id, address)
  )`,
  `CREATE TABLE IF NOT EXISTS quota_usage (
    quota_id BIGSERIAL PRIMARY KEY,
    account_id TEXT NOT NULL,
    day TEXT NOT NULL,
    sent INTEGER NOT NULL DEFAULT 0,
    UNIQUE(account_id, day)
  )`,
  `CREATE TABLE IF NOT EXISTS sync_cursors (
    cursor_id BIGSERIAL PRIMARY KEY,
    account_id TEXT NOT NULL,
    folder TEXT NOT NULL,
    highest_uid BIGINT NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL,
    UNIQUE(account_id, folder)
  )`,
  `CREATE TABLE IF NOT EXISTS worker_runs (
    run_id BIGSERIAL PRIMARY KEY,
    worker TEXT NOT NULL,
    started_at TEXT NOT NULL,
    finished_at TEXT,
    status TEXT NOT NULL,
    detail TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS reports (
    report_id BIGSERIAL PRIMARY KEY,
    kind TEXT NOT NULL,
    day TEXT NOT NULL,
    content TEXT NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE(kind, day)
  )`,
  // V0.4.4 P1-02: durable SMTP submission budget + audit trail (mirror of the
  // SQLite schema in db.ts; production runs PostgreSQL).
  `CREATE TABLE IF NOT EXISTS send_budget (
    budget_key TEXT PRIMARY KEY,
    used INTEGER NOT NULL DEFAULT 0,
    window_key TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS send_submissions (
    submission_id BIGSERIAL PRIMARY KEY,
    job_id TEXT NOT NULL,
    account_id TEXT NOT NULL,
    attempt INTEGER NOT NULL,
    subject TEXT NOT NULL,
    recipients TEXT NOT NULL,
    submitted_at TEXT NOT NULL
  )`,
  `INSERT INTO engine_meta (key, value) VALUES ('schema_version', '4')
   ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
];

/** Normalized driver result: rows plus the mutation row count. */
interface PgExecResult {
  rows: QueryRows<false>;
  rowCount: number;
}

export class PgEngineDatabase implements EmailStore {
  readonly dialect = 'postgres' as const;
  readonly supportsRowLock = true;
  /** `dbname@host` derived from the connection URL — credentials are stripped. */
  readonly identity: string;

  private readonly url: string;
  private readonly logger: Logger;
  /** fullResults=true so UPDATE/DELETE expose rowCount (affected rows). */
  private readonly sql: NeonQueryFunction<false, true>;
  /** Client held open while a transaction is running; null otherwise. */
  private txClient: Client | null = null;
  /** > 0 while inside transaction(fn) — routes run/get/all to txClient. */
  private txDepth = 0;
  /** Serializes transactions so one connection never interleaves two. */
  private txChain: Promise<void> = Promise.resolve();

  constructor(url: string, logger: Logger) {
    this.url = url;
    this.logger = logger;
    this.identity = PgEngineDatabase.sanitizeIdentity(url);
    this.sql = neon(url, { fullResults: true });
  }

  /** `dbname@host` from the connection URL; password/username never included. */
  static sanitizeIdentity(url: string): string {
    try {
      const parsed = new URL(url);
      const dbname = parsed.pathname.replace(/^\/+/, '') || 'unknown';
      return `${dbname}@${parsed.hostname}`;
    } catch {
      return 'postgres(redacted)';
    }
  }

  /** Apply the idempotent PG schema (called by the store factory). */
  async initialize(): Promise<void> {
    for (const statement of PG_DDL_STATEMENTS) {
      await this.sql.query(statement);
    }
    this.logger.info('engine_db_ready', { dialect: 'postgres' });
  }

  async run(sql: string, ...params: SqlParam[]): Promise<RunResult> {
    const result = await this.execute(sql, params);
    return { affected: result.rowCount };
  }

  async get(sql: string, ...params: SqlParam[]): Promise<Record<string, unknown> | undefined> {
    const result = await this.execute(sql, params);
    return result.rows.length === 0 ? undefined : (result.rows[0] as Record<string, unknown>);
  }

  async all(sql: string, ...params: SqlParam[]): Promise<Array<Record<string, unknown>>> {
    const result = await this.execute(sql, params);
    return result.rows as Array<Record<string, unknown>>;
  }

  transaction<T>(fn: () => Promise<T> | T): Promise<T> {
    const next = this.txChain.then(() => this.runTransaction(fn));
    this.txChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  close(): void {
    const client = this.txClient;
    this.txClient = null;
    if (client !== null) {
      void client.end().catch(() => {
        // best-effort disconnect during shutdown
      });
    }
  }

  private async execute(sql: string, params: SqlParam[]): Promise<PgExecResult> {
    const text = toPgSql(sql);
    const values = toPgParams(params);
    if (this.txDepth > 0 && this.txClient !== null) {
      const result = await this.txClient.query(text, values);
      return { rows: result.rows as QueryRows<false>, rowCount: result.rowCount ?? 0 };
    }
    const result = await this.sql.query(text, values);
    return { rows: result.rows, rowCount: result.rowCount ?? 0 };
  }

  private async ensureTxClient(): Promise<Client> {
    if (this.txClient === null) {
      const client = new Client({ connectionString: this.url });
      await client.connect();
      this.txClient = client;
    }
    return this.txClient;
  }

  /** Reset a possibly-poisoned connection after a failed transaction. */
  private discardTxClient(): void {
    const client = this.txClient;
    this.txClient = null;
    if (client !== null) {
      void client.end().catch(() => {
        // ignore disconnect errors on a discarded connection
      });
    }
  }

  private async runTransaction<T>(fn: () => Promise<T> | T): Promise<T> {
    const client = await this.ensureTxClient();
    this.txDepth += 1;
    try {
      await client.query('BEGIN');
    } catch (error) {
      this.txDepth -= 1;
      this.discardTxClient();
      throw error;
    }
    try {
      const result = await fn();
      await client.query('COMMIT');
      return result;
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // ignore rollback failure
      }
      this.discardTxClient();
      throw error;
    } finally {
      this.txDepth -= 1;
    }
  }
}
