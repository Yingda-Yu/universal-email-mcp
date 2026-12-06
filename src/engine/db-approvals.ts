import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

import { ACCOUNT_ID_PATTERN, DRAFT_ID_PATTERN } from '../config/schema.js';
import { EmailMcpError } from '../core/errors.js';
import { LIMITS } from '../core/limits.js';
import type { Logger } from '../core/logger.js';
import { silentLogger } from '../core/logger.js';
import type { ApprovalRecord, ConsumeApprovalInput, MintApprovalInput, MintedApproval } from '../core/approval.js';
import type { EmailStore } from './db.js';

/**
 * Database-backed approval service (P0-03). Same contract as the file-based
 * ApprovalService (src/core/approval.ts): single-use, out-of-band approval
 * tokens minted by a human-operated CLI, bound to one account, one draft and
 * one content hash. Records live in the `pending_actions` table so serverless
 * runtimes share one durable ledger instead of ephemeral /tmp files.
 *
 * Anti-replay: consumeByHash marks a record used inside a transaction and the
 * UPDATE is guarded by `AND used_at IS NULL`, so concurrent consumers can
 * never both succeed (affected !== 1 → APPROVAL_ALREADY_USED).
 *
 * Only the SHA-256 hash of each token is stored; raw tokens are never
 * persisted or logged.
 */

const TOKEN_HASH_PATTERN = /^[a-f0-9]{64}$/;

export interface DbApprovalServiceOptions {
  defaultTtlSeconds?: number;
  maxTtlSeconds?: number;
  now?: () => Date;
}

interface PendingActionRow {
  token_hash: string;
  account_id: string;
  draft_id: string;
  content_hash: string;
  created_at: string;
  expires_at: string;
  approved_by: string;
  used_at: string | null;
}

function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

function constantTimeEqualHex(left: string, right: string): boolean {
  if (left.length !== right.length) {
    return false;
  }
  try {
    return timingSafeEqual(Buffer.from(left, 'hex'), Buffer.from(right, 'hex'));
  } catch {
    return false;
  }
}

function rowToRecord(row: PendingActionRow): ApprovalRecord {
  return {
    tokenHash: row.token_hash,
    accountId: row.account_id,
    draftId: row.draft_id,
    contentHash: row.content_hash,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    approvedBy: row.approved_by,
    usedAt: row.used_at,
  };
}

/**
 * V0.4.4: standalone atomic consume against the shared engine-database
 * ledger. Used directly by the engine worker as a fallback when the
 * configured ApprovalService is a different backend (daemon: file ledger)
 * and the token was registered in the DB ledger by jobSubmitDraft (engine
 * mode stateless HMAC). Same semantics as consumeByHash above.
 */
export async function consumeApprovalByHashFromDb(
  db: EmailStore,
  input: { tokenHash: string; accountId: string; draftId: string; contentHash: string },
): Promise<ApprovalRecord> {
  if (!TOKEN_HASH_PATTERN.test(input.tokenHash)) {
    throw new EmailMcpError('APPROVAL_INVALID', 'Approval token is not valid');
  }
  if (!ACCOUNT_ID_PATTERN.test(input.accountId) || !DRAFT_ID_PATTERN.test(input.draftId)) {
    throw new EmailMcpError('INVALID_ARGUMENT', 'Invalid account or draft identifier');
  }
  return await db.transaction(async () => {
    const row = (await db.get(
      `SELECT token_hash, account_id, draft_id, content_hash, created_at, expires_at, approved_by, used_at
       FROM pending_actions WHERE token_hash = ?`,
      input.tokenHash,
    )) as PendingActionRow | undefined;
    if (row === undefined) {
      throw new EmailMcpError('APPROVAL_INVALID', 'Approval token is not valid');
    }
    if (row.used_at !== null) {
      throw new EmailMcpError('APPROVAL_ALREADY_USED', 'Approval token has already been used');
    }
    if (Date.parse(row.expires_at) <= Date.now()) {
      throw new EmailMcpError('APPROVAL_EXPIRED', 'Approval token has expired');
    }
    if (
      row.account_id !== input.accountId ||
      row.draft_id !== input.draftId ||
      !constantTimeEqualHex(row.content_hash, input.contentHash)
    ) {
      throw new EmailMcpError('APPROVAL_INVALID', 'Approval token is not valid for this draft');
    }
    const usedAt = new Date().toISOString();
    const result = await db.run(
      `UPDATE pending_actions SET used_at = ? WHERE token_hash = ? AND used_at IS NULL`,
      usedAt,
      input.tokenHash,
    );
    if (result.affected !== 1) {
      throw new EmailMcpError('APPROVAL_ALREADY_USED', 'Approval token has already been used');
    }
    const record = rowToRecord(row);
    record.usedAt = usedAt;
    return record;
  });
}

/**
 * Approval ledger in the engine database. Structurally compatible with the
 * file-based ApprovalService (same mint/consume/consumeByHash contract).
 */
export class DbApprovalService {
  private readonly db: EmailStore;
  private readonly defaultTtlSeconds: number;
  private readonly maxTtlSeconds: number;
  private readonly now: () => Date;
  private readonly logger: Logger;

  constructor(db: EmailStore, options: DbApprovalServiceOptions = {}, logger?: Logger) {
    this.db = db;
    this.defaultTtlSeconds = options.defaultTtlSeconds ?? LIMITS.defaultApprovalTtlSeconds;
    this.maxTtlSeconds = options.maxTtlSeconds ?? LIMITS.maxApprovalTtlSeconds;
    this.now = options.now ?? (() => new Date());
    this.logger = logger ?? silentLogger();
  }

  async mint(input: MintApprovalInput): Promise<MintedApproval> {
    if (!ACCOUNT_ID_PATTERN.test(input.accountId)) {
      throw new EmailMcpError('INVALID_ARGUMENT', 'account_id has an invalid format');
    }
    if (!DRAFT_ID_PATTERN.test(input.draftId)) {
      throw new EmailMcpError('INVALID_ARGUMENT', 'draft_id has an invalid format');
    }
    if (!TOKEN_HASH_PATTERN.test(input.contentHash)) {
      throw new EmailMcpError('INVALID_ARGUMENT', 'content hash is invalid');
    }
    const approvedBy = input.approvedBy.trim();
    // eslint-disable-next-line no-control-regex
    if (approvedBy.length === 0 || approvedBy.length > 100 || /[\u0000-\u001F\u007F]/.test(approvedBy)) {
      throw new EmailMcpError('INVALID_ARGUMENT', 'approvedBy must be a short, printable identifier');
    }
    const ttlSeconds = input.ttlSeconds ?? this.defaultTtlSeconds;
    if (!Number.isInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > this.maxTtlSeconds) {
      throw new EmailMcpError('INVALID_ARGUMENT', `ttlSeconds must be between 1 and ${this.maxTtlSeconds}`);
    }

    const token = randomBytes(32).toString('base64url');
    const now = this.now();
    const expiresAt = new Date(now.getTime() + ttlSeconds * 1000).toISOString();
    const tokenHash = hashToken(token);

    // Housekeeping: drop records that are either used more than 24h ago or
    // expired (and never used) more than 24h ago — same retention semantics
    // as the file ledger's writeLedger().
    const cutoff = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString();
    await this.db.run(
      `DELETE FROM pending_actions
       WHERE (used_at IS NOT NULL AND used_at < ?)
          OR (used_at IS NULL AND expires_at < ?)`,
      cutoff,
      cutoff,
    );
    await this.db.run(
      `INSERT INTO pending_actions (token_hash, account_id, draft_id, content_hash, created_at, expires_at, approved_by, used_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`,
      tokenHash,
      input.accountId,
      input.draftId,
      input.contentHash,
      now.toISOString(),
      expiresAt,
      approvedBy,
    );

    this.logger.info('approval_minted', {
      account_id: input.accountId,
      draft_id: input.draftId,
      approved_by: approvedBy,
      expires_at: expiresAt,
    });

    return { token, expiresAt };
  }

  async consume(input: ConsumeApprovalInput): Promise<ApprovalRecord> {
    if (typeof input.token !== 'string' || input.token.length < 20 || input.token.length > 200) {
      throw new EmailMcpError('APPROVAL_INVALID', 'Approval token is not valid');
    }
    const presentedHash = hashToken(input.token);
    return await this.consumeByHash({
      tokenHash: presentedHash,
      accountId: input.accountId,
      draftId: input.draftId,
      contentHash: input.contentHash,
    });
  }

  /**
   * Consume an approval record by its SHA-256 hash. Used by the engine
   * worker, which stores only token hashes (never raw tokens).
   */
  async consumeByHash(input: {
    tokenHash: string;
    accountId: string;
    draftId: string;
    contentHash: string;
  }): Promise<ApprovalRecord> {
    if (!TOKEN_HASH_PATTERN.test(input.tokenHash)) {
      throw new EmailMcpError('APPROVAL_INVALID', 'Approval token is not valid');
    }
    if (!ACCOUNT_ID_PATTERN.test(input.accountId) || !DRAFT_ID_PATTERN.test(input.draftId)) {
      throw new EmailMcpError('INVALID_ARGUMENT', 'Invalid account or draft identifier');
    }
    return await this.db.transaction(async () => {
      const row = (await this.db.get(
        `SELECT token_hash, account_id, draft_id, content_hash, created_at, expires_at, approved_by, used_at
         FROM pending_actions WHERE token_hash = ?`,
        input.tokenHash,
      )) as PendingActionRow | undefined;
      if (row === undefined) {
        throw new EmailMcpError('APPROVAL_INVALID', 'Approval token is not valid');
      }
      if (row.used_at !== null) {
        throw new EmailMcpError('APPROVAL_ALREADY_USED', 'Approval token has already been used');
      }
      if (Date.parse(row.expires_at) <= this.now().getTime()) {
        throw new EmailMcpError('APPROVAL_EXPIRED', 'Approval token has expired');
      }
      if (
        row.account_id !== input.accountId ||
        row.draft_id !== input.draftId ||
        !constantTimeEqualHex(row.content_hash, input.contentHash)
      ) {
        throw new EmailMcpError('APPROVAL_INVALID', 'Approval token is not valid for this draft');
      }
      const usedAt = this.now().toISOString();
      // Atomic single-use claim: only one concurrent consumer can flip
      // used_at from NULL; the loser sees affected !== 1.
      const result = await this.db.run(
        `UPDATE pending_actions SET used_at = ? WHERE token_hash = ? AND used_at IS NULL`,
        usedAt,
        input.tokenHash,
      );
      if (result.affected !== 1) {
        throw new EmailMcpError('APPROVAL_ALREADY_USED', 'Approval token has already been used');
      }
      const record = rowToRecord(row);
      record.usedAt = usedAt;
      this.logger.info('approval_consumed', {
        account_id: input.accountId,
        draft_id: input.draftId,
      });
      return record;
    });
  }
}
