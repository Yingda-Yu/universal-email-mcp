import { randomBytes } from 'node:crypto';

import {
  ACCOUNT_ID_PATTERN,
  DRAFT_ID_PATTERN,
} from '../config/schema.js';
import { EmailMcpError } from '../core/errors.js';
import { computeDraftHash, type CreateDraftInput, type Draft, type DraftContent } from '../core/draft-store.js';
import { LIMITS } from '../core/limits.js';
import type { MailAddress, SendReceipt } from '../core/types.js';
import type { EmailStore } from './db.js';

/**
 * Database-backed draft store (P0-03). Implements the same contract as the
 * file-based DraftStore (src/core/draft-store.ts) but persists every draft
 * as the canonical Draft JSON in the `drafts` table, so serverless runtimes
 * (Vercel Functions) share one durable copy instead of ephemeral /tmp files.
 *
 * Hash semantics: the store trusts the persisted content_hash — it never
 * re-computes the hash from the payload on read (the draft content may gain
 * fields such as attachments whose canonicalization is owned by the core
 * draft module). On create/update it delegates hash computation to
 * computeDraftHash() from that same module, keeping both stores compatible.
 *
 * Cross-instance safety: all reads validate that payload.id/accountId match
 * the query, payload.status matches the status column, and payload.contentHash
 * matches the content_hash column. update() rewrites with
 * `WHERE content_hash = <read value>` for optimistic concurrency.
 */

interface DraftRow {
  payload: string;
  content_hash: string;
  status: string;
}

function assertAccountId(accountId: string): void {
  if (!ACCOUNT_ID_PATTERN.test(accountId)) {
    throw new EmailMcpError('INVALID_ARGUMENT', 'account_id has an invalid format');
  }
}

function assertDraftId(draftId: string): void {
  if (!DRAFT_ID_PATTERN.test(draftId)) {
    throw new EmailMcpError('INVALID_ARGUMENT', 'draft_id has an invalid format');
  }
}

function isAddressArray(value: unknown): value is MailAddress[] {
  return (
    Array.isArray(value) &&
    value.every(
      (entry) =>
        typeof entry === 'object' &&
        entry !== null &&
        typeof (entry as MailAddress).address === 'string' &&
        ((entry as MailAddress).name === undefined || typeof (entry as MailAddress).name === 'string'),
    )
  );
}

/**
 * Structural validation of a persisted Draft payload. Mirrors the checks of
 * the file-based parseDraft() but WITHOUT recomputing the content hash:
 * the payload's contentHash is trusted as long as it matches the DB column
 * (checked by the caller). Unknown extra fields (e.g. future attachments)
 * are tolerated.
 */
function validateDraftPayload(value: unknown, accountId: string, draftId: string): Draft {
  if (typeof value !== 'object' || value === null) {
    throw new EmailMcpError('DRAFT_CONTENT_CHANGED', 'Draft payload is corrupted');
  }
  const draft = value as Partial<Draft>;
  if (
    draft.version !== 1 ||
    draft.id !== draftId ||
    draft.accountId !== accountId ||
    (draft.status !== 'draft' && draft.status !== 'sent') ||
    typeof draft.subject !== 'string' ||
    (draft.text !== null && typeof draft.text !== 'string') ||
    (draft.html !== null && typeof draft.html !== 'string') ||
    (draft.inReplyTo !== null && typeof draft.inReplyTo !== 'string') ||
    (draft.replyToMessageId !== null && typeof draft.replyToMessageId !== 'string') ||
    !isAddressArray(draft.to) ||
    !isAddressArray(draft.cc) ||
    !isAddressArray(draft.bcc) ||
    !Array.isArray(draft.references) ||
    !draft.references.every((entry) => typeof entry === 'string') ||
    typeof draft.createdAt !== 'string' ||
    (draft.sentAt !== null && typeof draft.sentAt !== 'string') ||
    typeof draft.contentHash !== 'string'
  ) {
    throw new EmailMcpError('DRAFT_CONTENT_CHANGED', 'Draft payload is corrupted or has an unsupported format');
  }
  return draft as Draft;
}

function parseDraftRow(row: DraftRow, accountId: string, draftId: string): Draft {
  if (Buffer.byteLength(row.payload, 'utf8') > LIMITS.maxDraftFileBytes) {
    throw new EmailMcpError('DRAFT_CONTENT_CHANGED', 'Draft payload exceeds the size limit');
  }
  let value: unknown;
  try {
    value = JSON.parse(row.payload);
  } catch {
    throw new EmailMcpError('DRAFT_CONTENT_CHANGED', 'Draft payload is corrupted');
  }
  const draft = validateDraftPayload(value, accountId, draftId);
  // Integrity: the canonical copy inside the payload must agree with the
  // indexed column (and with the status column). The hash itself is trusted,
  // never re-computed here.
  if (draft.contentHash !== row.content_hash) {
    throw new EmailMcpError('DRAFT_CONTENT_CHANGED', 'Draft content hash does not match the stored record');
  }
  if (draft.status !== row.status) {
    throw new EmailMcpError('DRAFT_CONTENT_CHANGED', 'Draft status does not match the stored record');
  }
  return draft;
}

/**
 * Draft storage in the engine database. Structurally compatible with the
 * file-based DraftStore (same create/get/markSent contract plus update()).
 */
export class DbDraftStore {
  private readonly db: EmailStore;

  constructor(db: EmailStore) {
    this.db = db;
  }

  async create(input: CreateDraftInput): Promise<Draft> {
    assertAccountId(input.accountId);
    if (input.to.length === 0) {
      throw new EmailMcpError('INVALID_ARGUMENT', 'At least one recipient is required');
    }
    const { accountId, ...contentFields } = input;
    const content: DraftContent = { accountId, ...contentFields };
    const draft: Draft = {
      version: 1,
      id: `drft_${randomBytes(12).toString('hex')}`,
      status: 'draft',
      createdAt: new Date().toISOString(),
      sentAt: null,
      contentHash: computeDraftHash(content),
      receipt: null,
      ...content,
    };
    await this.db.run(
      `INSERT INTO drafts (draft_id, account_id, project_id, mail_type, payload, content_hash, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      draft.id,
      draft.accountId,
      'default',
      'manual',
      JSON.stringify(draft),
      draft.contentHash,
      draft.status,
      draft.createdAt,
      draft.createdAt,
    );
    return draft;
  }

  async get(accountId: string, draftId: string): Promise<Draft> {
    assertAccountId(accountId);
    assertDraftId(draftId);
    const row = await this.db.get(
      `SELECT payload, content_hash, status FROM drafts WHERE draft_id = ? AND account_id = ?`,
      draftId,
      accountId,
    );
    if (row === undefined) {
      throw new EmailMcpError('DRAFT_NOT_FOUND', `Draft "${draftId}" was not found for account "${accountId}"`);
    }
    return parseDraftRow(row as unknown as DraftRow, accountId, draftId);
  }

  async markSent(accountId: string, draftId: string, receipt: SendReceipt): Promise<Draft> {
    assertAccountId(accountId);
    assertDraftId(draftId);
    return await this.db.transaction(async () => {
      const row = await this.db.get(
        `SELECT payload, content_hash, status FROM drafts WHERE draft_id = ? AND account_id = ?`,
        draftId,
        accountId,
      );
      if (row === undefined) {
        throw new EmailMcpError('DRAFT_NOT_FOUND', `Draft "${draftId}" was not found for account "${accountId}"`);
      }
      const draft = parseDraftRow(row as unknown as DraftRow, accountId, draftId);
      if (draft.status === 'sent') {
        throw new EmailMcpError('DRAFT_ALREADY_SENT', 'Draft has already been sent');
      }
      const updated: Draft = {
        ...draft,
        status: 'sent',
        sentAt: receipt.sentAt,
        receipt,
      };
      const result = await this.db.run(
        `UPDATE drafts SET payload = ?, status = 'sent', updated_at = ?
         WHERE draft_id = ? AND account_id = ? AND content_hash = ? AND status = 'draft'`,
        JSON.stringify(updated),
        new Date().toISOString(),
        draftId,
        accountId,
        draft.contentHash,
      );
      if (result.affected !== 1) {
        throw new EmailMcpError('DRAFT_CONTENT_CHANGED', 'Draft was modified concurrently');
      }
      return updated;
    });
  }

  /** Newest drafts first (created_at DESC). */
  async list(
    accountId: string,
    options?: { status?: 'draft' | 'sent'; limit?: number },
  ): Promise<Draft[]> {
    assertAccountId(accountId);
    const limit = Math.min(Math.max(options?.limit ?? 50, 1), 200);
    const rows =
      options?.status !== undefined
        ? await this.db.all(
            `SELECT draft_id, payload, content_hash, status FROM drafts
             WHERE account_id = ? AND status = ? ORDER BY created_at DESC LIMIT ?`,
            accountId,
            options.status,
            limit,
          )
        : await this.db.all(
            `SELECT draft_id, payload, content_hash, status FROM drafts
             WHERE account_id = ? ORDER BY created_at DESC LIMIT ?`,
            accountId,
            limit,
          );
    return rows.map((row) => parseDraftRow(row as unknown as DraftRow & { draft_id: string }, accountId, String(row.draft_id)));
  }

  /**
   * Read-validate-mutate-rewrite with optimistic concurrency: the rewrite is
   * a single UPDATE guarded by `WHERE content_hash = <value seen at read>`,
   * so a concurrent writer wins and this call fails with DRAFT_CONTENT_CHANGED.
   */
  async update(accountId: string, draftId: string, mutate: (draft: Draft) => Draft): Promise<Draft> {
    assertAccountId(accountId);
    assertDraftId(draftId);
    const row = await this.db.get(
      `SELECT payload, content_hash, status FROM drafts WHERE draft_id = ? AND account_id = ?`,
      draftId,
      accountId,
    );
    if (row === undefined) {
      throw new EmailMcpError('DRAFT_NOT_FOUND', `Draft "${draftId}" was not found for account "${accountId}"`);
    }
    const draft = parseDraftRow(row as unknown as DraftRow, accountId, draftId);
    const mutated = mutate(draft);
    if (
      mutated.id !== draftId ||
      mutated.accountId !== accountId ||
      (mutated.status !== 'draft' && mutated.status !== 'sent')
    ) {
      throw new EmailMcpError('DRAFT_CONTENT_CHANGED', 'Draft mutation produced an invalid draft');
    }
    const contentHash = computeDraftHash(mutated);
    const updatedDraft: Draft = { ...mutated, contentHash };
    const result = await this.db.run(
      `UPDATE drafts SET payload = ?, content_hash = ?, status = ?, updated_at = ?
       WHERE draft_id = ? AND account_id = ? AND content_hash = ?`,
      JSON.stringify(updatedDraft),
      contentHash,
      updatedDraft.status,
      new Date().toISOString(),
      draftId,
      accountId,
      draft.contentHash,
    );
    if (result.affected !== 1) {
      throw new EmailMcpError('DRAFT_CONTENT_CHANGED', 'Draft was modified concurrently');
    }
    return updatedDraft;
  }
}
