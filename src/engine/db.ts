import { DatabaseSync } from 'node:sqlite';

import type { Logger } from '../core/logger.js';

/**
 * Persistent storage for the enterprise email engine.
 *
 * Uses node:sqlite (bundled with Node.js >= 22.5) so the engine has zero
 * native dependencies. The database file lives in EMAIL_MCP_DATA_DIR so
 * credentials/config and runtime state stay out of Git.
 *
 * Concurrency: the engine daemon and MCP stdio servers may share this file.
 * WAL journal mode + busy_timeout keeps short writers from failing; all
 * multi-statement mutations use IMMEDIATE transactions.
 *
 * Async contract: run/get/all/transaction return Promises so the same call
 * sites also work against PostgreSQL (PgEngineDatabase) for serverless
 * deployments. With SQLite every promise resolves immediately — behavior
 * is identical to the previous synchronous API.
 */

export const SCHEMA_VERSION = 4;

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS engine_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS accounts (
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
);

CREATE TABLE IF NOT EXISTS grants (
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
);

CREATE TABLE IF NOT EXISTS jobs (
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
);
CREATE INDEX IF NOT EXISTS idx_jobs_status ON jobs(status, next_attempt_at);
CREATE INDEX IF NOT EXISTS idx_jobs_account ON jobs(account_id, created_at);

CREATE TABLE IF NOT EXISTS messages (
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
);
CREATE INDEX IF NOT EXISTS idx_messages_account ON messages(account_id, direction, date);
CREATE INDEX IF NOT EXISTS idx_messages_thread ON messages(thread_id);

CREATE TABLE IF NOT EXISTS pending_items (
  item_id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  message_pk TEXT NOT NULL,
  kind TEXT NOT NULL,
  summary TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  created_at TEXT NOT NULL,
  resolved_at TEXT
);

CREATE TABLE IF NOT EXISTS events (
  event_id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL,
  level TEXT NOT NULL,
  event_type TEXT NOT NULL,
  ref TEXT,
  message TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_ts ON events(ts);

CREATE TABLE IF NOT EXISTS heartbeats (
  role TEXT PRIMARY KEY,
  ts TEXT NOT NULL,
  pid INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS engine_runs (
  run_id INTEGER PRIMARY KEY AUTOINCREMENT,
  started_at TEXT NOT NULL,
  stopped_at TEXT,
  pid INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS threads (
  thread_pk TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  subject TEXT,
  last_message_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS drafts (
  draft_id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  mail_type TEXT NOT NULL,
  payload TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS pending_actions (
  token_hash TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  draft_id TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  approved_by TEXT NOT NULL,
  used_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_pending_actions_account ON pending_actions(account_id, draft_id);

CREATE TABLE IF NOT EXISTS suppressions (
  suppression_id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL,
  account_id TEXT,
  address TEXT NOT NULL,
  reason TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(project_id, address)
);

CREATE TABLE IF NOT EXISTS quota_usage (
  quota_id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id TEXT NOT NULL,
  day TEXT NOT NULL,
  sent INTEGER NOT NULL DEFAULT 0,
  UNIQUE(account_id, day)
);

CREATE TABLE IF NOT EXISTS sync_cursors (
  cursor_id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id TEXT NOT NULL,
  folder TEXT NOT NULL,
  highest_uid INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  UNIQUE(account_id, folder)
);

CREATE TABLE IF NOT EXISTS reports (
  report_id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,
  day TEXT NOT NULL,
  content TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(kind, day)
);

-- V0.4.4 P1-02: durable SMTP submission counter. One row (budget_key='global')
-- holds the count of SMTP submissions inside the current authorization window.
-- Consumption is atomic (transaction + row lock on PostgreSQL) so concurrent
-- serverless instances can never exceed the configured limit, and the count
-- survives instance restarts because it lives in the database.
CREATE TABLE IF NOT EXISTS send_budget (
  budget_key TEXT PRIMARY KEY,
  used INTEGER NOT NULL DEFAULT 0,
  window_key TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL
);

-- V0.4.4 P1-02: audit trail with one row per actual SMTP submission attempt
-- (retries included). Written in the same transaction as the counter
-- increment, immediately before provider.send().
CREATE TABLE IF NOT EXISTS send_submissions (
  submission_id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  attempt INTEGER NOT NULL,
  subject TEXT NOT NULL,
  recipients TEXT NOT NULL,
  submitted_at TEXT NOT NULL
);
`;

export type SqlParam = string | number | bigint | null | Uint8Array;

/** Result of a mutating statement — affected mirrors SQLite `changes` / PG `rowCount`. */
export interface RunResult {
  affected: number;
}

/** Storage-agnostic engine store contract (SQLite or PostgreSQL). */
export interface EmailStore {
  readonly dialect: 'sqlite' | 'postgres';
  /** PostgreSQL stores can take row locks (`FOR UPDATE`) for atomic claims. */
  readonly supportsRowLock: boolean;
  /** Sanitized storage identifier (file path / `dbname@host`) — never contains credentials. */
  readonly identity: string;
  run(sql: string, ...params: SqlParam[]): Promise<RunResult>;
  get(sql: string, ...params: SqlParam[]): Promise<Record<string, unknown> | undefined>;
  all(sql: string, ...params: SqlParam[]): Promise<Array<Record<string, unknown>>>;
  transaction<T>(fn: () => Promise<T> | T): Promise<T>;
  close(): void;
}

export class EngineDatabase implements EmailStore {
  readonly db: DatabaseSync;
  readonly path: string;
  readonly dialect = 'sqlite' as const;
  readonly supportsRowLock = false;
  readonly identity: string;

  constructor(dbPath: string, logger: Logger) {
    this.path = dbPath;
    this.identity = dbPath;
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec(SCHEMA_SQL);
    this.db
      .prepare(
        `INSERT INTO engine_meta (key, value) VALUES ('schema_version', ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      )
      .run(String(SCHEMA_VERSION));
    logger.info('engine_db_ready', { path: dbPath });
  }

  async run(sql: string, ...params: SqlParam[]): Promise<RunResult> {
    const info = this.db.prepare(sql).run(...params);
    return { affected: Number(info.changes) };
  }

  async get(sql: string, ...params: SqlParam[]): Promise<Record<string, unknown> | undefined> {
    const row = this.db.prepare(sql).get(...params);
    return row === undefined ? undefined : (row as Record<string, unknown>);
  }

  async all(sql: string, ...params: SqlParam[]): Promise<Array<Record<string, unknown>>> {
    return this.db.prepare(sql).all(...params) as Array<Record<string, unknown>>;
  }

  /**
   * Run a function inside an IMMEDIATE transaction (single writer).
   * fn may be async; with SQLite all internal calls resolve immediately,
   * so the transaction still commits within the same synchronous window.
   */
  async transaction<T>(fn: () => Promise<T> | T): Promise<T> {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = await fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore rollback failure
      }
      throw error;
    }
  }

  close(): void {
    this.db.close();
  }
}
