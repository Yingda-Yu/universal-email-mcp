import type { EmailStore } from './db.js';
import { generateId, nowIso } from './ids.js';

/**
 * Revocable long-term task authorizations ("grants").
 *
 * A grant authorizes continuous business email activity for one account
 * within an explicit scope: allowed mail types, allowed recipient addresses
 * or domains, a daily cap, and a validity window. Grants can be paused or
 * revoked at any time. Grants NEVER bypass the global EMAIL_ENABLE_SEND
 * switch or per-account send enablement — they are an additional, scoped
 * authorization layer on top of the v0.1 safety gates.
 */

export type GrantStatus = 'active' | 'paused' | 'revoked';

export interface GrantInput {
  projectId: string;
  accountId: string;
  name: string;
  /** Mail types this grant covers, e.g. ["confirmation","catalog","followup"]. */
  mailTypes: string[];
  /** Exact recipient addresses allowed (lowercased at match time). */
  recipientExact?: string[];
  /** Recipient domains allowed, e.g. ["approved-partner.example"]. */
  recipientDomains?: string[];
  dailyCap: number;
  /** When true the worker may auto-send jobs covered by this grant. */
  autoSend: boolean;
  validFrom: string;
  validUntil: string;
}

export interface GrantView {
  grant_id: string;
  project_id: string;
  account_id: string;
  name: string;
  mail_types: string[];
  recipient_exact: string[];
  recipient_domains: string[];
  daily_cap: number;
  sent_today_for_grant: number;
  auto_send: boolean;
  valid_from: string;
  valid_until: string;
  status: GrantStatus;
  created_at: string;
  updated_at: string;
  revoked_at: string | null;
  revoked_reason: string | null;
}

export type GrantCheckResult =
  | { ok: true; grantId: string }
  | { ok: false; reason: string };

export class GrantService {
  private readonly db: EmailStore;

  constructor(db: EmailStore) {
    this.db = db;
  }

  async create(input: GrantInput): Promise<GrantView> {
    const now = nowIso();
    if (input.mailTypes.length === 0) {
      throw new Error('grant must list at least one mail type');
    }
    if ((input.recipientExact?.length ?? 0) === 0 && (input.recipientDomains?.length ?? 0) === 0) {
      throw new Error('grant must define recipient_exact and/or recipient_domains — unrestricted recipient scopes are not allowed');
    }
    if (input.dailyCap < 1) {
      throw new Error('daily_cap must be >= 1');
    }
    if (input.validFrom >= input.validUntil) {
      throw new Error('valid_from must be earlier than valid_until');
    }
    const grantId = generateId('grnt');
    await this.db.run(
      `INSERT INTO grants (grant_id, project_id, account_id, name, mail_types,
         recipient_exact, recipient_domains, daily_cap, auto_send,
         valid_from, valid_until, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`,
      grantId,
      input.projectId,
      input.accountId,
      input.name,
      JSON.stringify(input.mailTypes),
      JSON.stringify((input.recipientExact ?? []).map((value) => value.toLowerCase())),
      JSON.stringify((input.recipientDomains ?? []).map((value) => value.toLowerCase().replace(/^@+/, ''))),
      input.dailyCap,
      input.autoSend ? 1 : 0,
      input.validFrom,
      input.validUntil,
      now,
      now,
    );
    return await this.get(grantId);
  }

  async get(grantId: string): Promise<GrantView> {
    const row = await this.db.get('SELECT * FROM grants WHERE grant_id = ?', grantId);
    if (row === undefined) {
      throw new Error(`GRANT_NOT_FOUND:${grantId}`);
    }
    return await this.toView(row);
  }

  async list(projectId?: string, accountId?: string): Promise<GrantView[]> {
    const conditions: string[] = [];
    const params: import('./db.js').SqlParam[] = [];
    if (projectId !== undefined) {
      conditions.push('project_id = ?');
      params.push(projectId);
    }
    if (accountId !== undefined) {
      conditions.push('account_id = ?');
      params.push(accountId);
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const rows = await this.db.all(`SELECT * FROM grants ${where} ORDER BY created_at DESC`, ...params);
    const views: GrantView[] = [];
    for (const row of rows) {
      views.push(await this.toView(row));
    }
    return views;
  }

  async setStatus(grantId: string, status: 'active' | 'paused' | 'revoked', reason?: string): Promise<GrantView> {
    const now = nowIso();
    await this.db.run(
      `UPDATE grants SET status = ?, revoked_at = ?, revoked_reason = ?, updated_at = ? WHERE grant_id = ?`,
      status,
      status === 'active' ? null : now,
      status === 'active' ? null : (reason ?? null),
      now,
      grantId,
    );
    return await this.get(grantId);
  }

  private async toView(row: Record<string, unknown>): Promise<GrantView> {
    return {
      grant_id: String(row.grant_id),
      project_id: String(row.project_id),
      account_id: String(row.account_id),
      name: String(row.name),
      mail_types: JSON.parse(String(row.mail_types)) as string[],
      recipient_exact: JSON.parse(String(row.recipient_exact)) as string[],
      recipient_domains: JSON.parse(String(row.recipient_domains)) as string[],
      daily_cap: Number(row.daily_cap),
      sent_today_for_grant: await this.sentToday(String(row.grant_id)),
      auto_send: Number(row.auto_send) === 1,
      valid_from: String(row.valid_from),
      valid_until: String(row.valid_until),
      status: String(row.status) as GrantStatus,
      created_at: String(row.created_at),
      updated_at: String(row.updated_at),
      revoked_at: row.revoked_at === null ? null : String(row.revoked_at),
      revoked_reason: row.revoked_reason === null ? null : String(row.revoked_reason),
    };
  }

  private async sentToday(grantId: string): Promise<number> {
    const today = nowIso().slice(0, 10);
    const row = await this.db.get(
      `SELECT COUNT(*) AS n FROM jobs
       WHERE grant_id = ? AND status = 'SENT' AND sent_at LIKE ? || '%'`,
      grantId,
      today,
    );
    return row === undefined ? 0 : Number(row.n);
  }

  /**
   * Check whether an active grant authorizes sending one mail of the given
   * type to the given recipients on the given account, right now.
   */
  async checkAuthorization(params: {
    accountId: string;
    recipients: string[];
    mailType: string;
    requireAutoSend?: boolean;
  }): Promise<GrantCheckResult> {
    const now = nowIso();
    const candidates = await this.db.all(
      `SELECT * FROM grants
       WHERE account_id = ? AND status = 'active' AND valid_from <= ? AND valid_until > ?`,
      params.accountId,
      now,
      now,
    );
    for (const row of candidates) {
      const grant = await this.toView(row);
      if (params.requireAutoSend === true && !grant.auto_send) {
        continue;
      }
      if (!grant.mail_types.includes(params.mailType)) {
        continue;
      }
      const allCovered = params.recipients.every((recipient) => {
        const address = recipient.toLowerCase();
        const domain = address.includes('@') ? address.slice(address.lastIndexOf('@') + 1) : '';
        return (
          grant.recipient_exact.includes(address) ||
          (domain.length > 0 && grant.recipient_domains.includes(domain))
        );
      });
      if (!allCovered) {
        continue;
      }
      if (grant.sent_today_for_grant + 1 > grant.daily_cap) {
        return { ok: false, reason: `GRANT_DAILY_CAP_REACHED:${grant.grant_id}` };
      }
      return { ok: true, grantId: grant.grant_id };
    }
    return { ok: false, reason: 'NO_ACTIVE_GRANT' };
  }
}
