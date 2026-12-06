import type { Logger } from '../core/logger.js';
import { ApprovalService } from '../core/approval.js';
import { DraftStore } from '../core/draft-store.js';
import type { EmailStore } from './db.js';
import { DbApprovalService, type DbApprovalServiceOptions } from './db-approvals.js';
import { DbDraftStore } from './db-drafts.js';
import { PgEngineDatabase } from './pg.js';

/**
 * Engine storage factory. A `postgres://` / `postgresql://` URL selects the
 * Neon PostgreSQL store (serverless-ready); anything else is treated as a
 * local SQLite file path — preserving the historical EMAIL_MCP_ENGINE_DB /
 * EMAIL_MCP_DATA_DIR/engine.db behavior unchanged.
 */
export function isPostgresUrl(url: string): boolean {
  return url.startsWith('postgres://') || url.startsWith('postgresql://');
}

export async function createEngineDatabase(opts: { url: string; logger: Logger }): Promise<EmailStore> {
  if (isPostgresUrl(opts.url)) {
    const store = new PgEngineDatabase(opts.url, opts.logger);
    await store.initialize();
    return store;
  }
  // node:sqlite is only loadable on Node >= 22.13 (unflagged; older runtime
  // generations crash at module load). Serverless deployments always use
  // PostgreSQL, so the SQLite store is imported lazily to keep it entirely
  // out of the serverless import graph.
  const { EngineDatabase } = await import('./db.js');
  return new EngineDatabase(opts.url, opts.logger);
}

/**
 * Database-backed DraftStore for serverless runtimes (P0-03). Returned typed
 * as the file-based DraftStore class because engine/core.ts and worker.ts
 * consume that class type; the DB implementation is structurally compatible
 * (same public create/get/markSent/update contract — only the private
 * storage internals differ, which no call site touches).
 */
export function createDbDraftStore(db: EmailStore): DraftStore {
  return new DbDraftStore(db) as unknown as DraftStore;
}

/**
 * Database-backed ApprovalService for serverless runtimes (P0-03), typed as
 * the file-based ApprovalService class for the same reason. Options mirror
 * the file store minus dataDir.
 */
export function createDbApprovalService(
  db: EmailStore,
  logger?: Logger,
  options?: DbApprovalServiceOptions,
): ApprovalService {
  return new DbApprovalService(db, options ?? {}, logger) as unknown as ApprovalService;
}
