import type { EmailStore } from './db.js';
import { nowIso } from './ids.js';
import type { Logger } from '../core/logger.js';
import { getPreset } from '../config/presets.js';
import { createProvider, type ProviderFactoryOptions } from '../providers/index.js';
import type { EmailProvider, ProviderKind, ResolvedAccountConfig } from '../core/types.js';

/**
 * Account Registry — multi-account, multi-project runtime registry.
 *
 * The accounts.json config file (EMAIL_MCP_CONFIG) remains the seed source;
 * this registry is the authoritative runtime state (health, quotas, errors).
 * New accounts can also be added at runtime through the REST API; credential
 * values are never stored here — only a reference to an environment variable
 * (credential_ref) holding the client authorization password.
 */

export interface RegistryAccountInput {
  accountId: string;
  projectId?: string;
  provider: ProviderKind;
  preset?: string | null;
  email: string;
  username?: string | null;
  credentialRef?: string | null;
  imap?: { host: string; port: number; secure: boolean } | null;
  smtp?: { host: string; port: number; secure: boolean } | null;
  mockFixture?: string | null;
  dailyLimit?: number;
}

export interface RegistryAccountView {
  account_id: string;
  project_id: string;
  provider: string;
  preset: string | null;
  email: string;
  account_status: string;
  smtp_status: string;
  imap_status: string;
  daily_limit: number;
  sent_today: number;
  last_success_at: string | null;
  last_error: string | null;
  last_checked_at: string | null;
  created_at: string;
  updated_at: string;
}

interface EndpointJson {
  host: string;
  port: number;
  secure: boolean;
  requireTls: boolean;
}

const VALID_PROVIDERS = new Set<ProviderKind>(['imap-smtp', 'mock', 'gmail', 'graph']);
const ACCOUNT_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export class AccountRegistry {
  private readonly db: EmailStore;
  private readonly logger: Logger;
  private readonly providers = new Map<string, EmailProvider>();
  private providerOptions: ProviderFactoryOptions = {};

  constructor(db: EmailStore, logger: Logger) {
    this.db = db;
    this.logger = logger;
  }

  setProviderOptions(options: ProviderFactoryOptions): void {
    this.providerOptions = options;
  }

  /** Seed registry rows from the accounts.json config (keep runtime state). */
  async seedFromResolved(configs: ResolvedAccountConfig[]): Promise<void> {
    for (const config of configs) {
      const existing = await this.db.get(
        'SELECT account_id FROM accounts WHERE account_id = ?',
        config.id,
      );
      if (existing !== undefined) {
        continue;
      }
      await this.upsert({
        accountId: config.id,
        provider: config.provider,
        preset: config.preset,
        email: config.email,
        username: config.username,
        imap: config.imap === null ? null : { host: config.imap.host, port: config.imap.port, secure: config.imap.secure },
        smtp: config.smtp === null ? null : { host: config.smtp.host, port: config.smtp.port, secure: config.smtp.secure },
        mockFixture: config.mockFixture,
      });
    }
  }

  private endpointToJson(endpoint: { host: string; port: number; secure: boolean } | null | undefined): string | null {
    if (endpoint === null || endpoint === undefined) {
      return null;
    }
    const json: EndpointJson = {
      host: endpoint.host,
      port: endpoint.port,
      secure: endpoint.secure,
      requireTls: !endpoint.secure,
    };
    return JSON.stringify(json);
  }

  private jsonToEndpoint(raw: string | null): EndpointJson | null {
    if (raw === null) {
      return null;
    }
    try {
      return JSON.parse(raw) as EndpointJson;
    } catch {
      return null;
    }
  }

  async upsert(input: RegistryAccountInput): Promise<RegistryAccountView> {
    if (!ACCOUNT_ID_RE.test(input.accountId)) {
      throw new Error(`Invalid account id "${input.accountId}"`);
    }
    if (!VALID_PROVIDERS.has(input.provider)) {
      throw new Error(`Unsupported provider "${input.provider}"`);
    }
    if (input.email.trim().length === 0) {
      throw new Error('email is required');
    }
    const now = nowIso();
    const existing = await this.db.get(
      'SELECT account_id, sent_today, sent_today_date FROM accounts WHERE account_id = ?',
      input.accountId,
    );
    if (existing !== undefined) {
      await this.db.run(
        `UPDATE accounts SET project_id = ?, provider = ?, preset = ?, email = ?, username = ?,
           credential_ref = ?, imap_endpoint = ?, smtp_endpoint = ?, mock_fixture = ?,
           daily_limit = ?, updated_at = ?
         WHERE account_id = ?`,
        input.projectId ?? 'default',
        input.provider,
        input.preset ?? null,
        input.email,
        input.username ?? null,
        input.credentialRef ?? null,
        this.endpointToJson(input.imap),
        this.endpointToJson(input.smtp),
        input.mockFixture ?? null,
        input.dailyLimit ?? 10,
        now,
        input.accountId,
      );
    } else {
      await this.db.run(
        `INSERT INTO accounts (account_id, project_id, provider, preset, email, username,
           credential_ref, imap_endpoint, smtp_endpoint, mock_fixture, account_status,
           smtp_status, imap_status, daily_limit, sent_today, sent_today_date,
           created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', 'unknown', 'unknown', ?, 0, ?, ?, ?)`,
        input.accountId,
        input.projectId ?? 'default',
        input.provider,
        input.preset ?? null,
        input.email,
        input.username ?? null,
        input.credentialRef ?? null,
        this.endpointToJson(input.imap),
        this.endpointToJson(input.smtp),
        input.mockFixture ?? null,
        input.dailyLimit ?? 10,
        now.slice(0, 10),
        now,
        now,
      );
    }
    this.providers.delete(input.accountId);
    return await this.get(input.accountId);
  }

  async get(accountId: string): Promise<RegistryAccountView> {
    const row = await this.db.get('SELECT * FROM accounts WHERE account_id = ?', accountId);
    if (row === undefined) {
      throw new Error(`ACCOUNT_NOT_FOUND:${accountId}`);
    }
    return this.toView(row);
  }

  async list(projectId?: string): Promise<RegistryAccountView[]> {
    const rows =
      projectId === undefined
        ? await this.db.all('SELECT * FROM accounts ORDER BY account_id')
        : await this.db.all('SELECT * FROM accounts WHERE project_id = ? ORDER BY account_id', projectId);
    return rows.map((row) => this.toView(row));
  }

  async listByProject(projectId: string): Promise<RegistryAccountView[]> {
    return await this.list(projectId);
  }

  private toView(row: Record<string, unknown>): RegistryAccountView {
    return {
      account_id: String(row.account_id),
      project_id: String(row.project_id),
      provider: String(row.provider),
      preset: row.preset === null ? null : String(row.preset),
      email: String(row.email),
      account_status: String(row.account_status),
      smtp_status: String(row.smtp_status),
      imap_status: String(row.imap_status),
      daily_limit: Number(row.daily_limit),
      sent_today: Number(row.sent_today),
      last_success_at: row.last_success_at === null ? null : String(row.last_success_at),
      last_error: row.last_error === null ? null : String(row.last_error),
      last_checked_at: row.last_checked_at === null ? null : String(row.last_checked_at),
      created_at: String(row.created_at),
      updated_at: String(row.updated_at),
    };
  }

  async setStatus(accountId: string, patch: { status?: string; smtpStatus?: string; imapStatus?: string; lastError?: string | null }): Promise<void> {
    const now = nowIso();
    if (patch.status !== undefined) {
      await this.db.run('UPDATE accounts SET account_status = ?, updated_at = ? WHERE account_id = ?', patch.status, now, accountId);
    }
    if (patch.smtpStatus !== undefined) {
      await this.db.run('UPDATE accounts SET smtp_status = ?, updated_at = ? WHERE account_id = ?', patch.smtpStatus, now, accountId);
    }
    if (patch.imapStatus !== undefined) {
      await this.db.run('UPDATE accounts SET imap_status = ?, updated_at = ? WHERE account_id = ?', patch.imapStatus, now, accountId);
    }
    if (patch.lastError !== undefined) {
      await this.db.run('UPDATE accounts SET last_error = ?, updated_at = ? WHERE account_id = ?', patch.lastError, now, accountId);
    }
  }

  async recordSendSuccess(accountId: string): Promise<void> {
    const now = nowIso();
    await this.db.run(
      `UPDATE accounts SET sent_today = sent_today + 1, sent_today_date = ?,
         last_success_at = ?, smtp_status = 'ok', last_error = NULL, updated_at = ?
       WHERE account_id = ?`,
      now.slice(0, 10),
      now,
      now,
      accountId,
    );
  }

  async recordSendFailure(accountId: string, errorCode: string, message: string): Promise<void> {
    const now = nowIso();
    const smtpStatus = errorCode === 'AUTH_FAILED' ? 'auth_failed' : errorCode === 'CONNECTION_FAILED' || errorCode === 'TIMEOUT' ? 'unreachable' : 'error';
    await this.db.run(
      `UPDATE accounts SET smtp_status = ?, last_error = ?, updated_at = ? WHERE account_id = ?`,
      smtpStatus,
      `${errorCode}: ${message.slice(0, 300)}`,
      now,
      accountId,
    );
  }

  /** Roll the sent_today counter when the calendar day changes. */
  async rollDailyCountersIfNeeded(): Promise<void> {
    const today = nowIso().slice(0, 10);
    await this.db.run(
      `UPDATE accounts SET sent_today = 0, sent_today_date = ? WHERE sent_today_date IS NULL OR sent_today_date < ?`,
      today,
      today,
    );
  }

  async remainingQuota(accountId: string): Promise<number> {
    const row = await this.db.get('SELECT daily_limit, sent_today FROM accounts WHERE account_id = ?', accountId);
    if (row === undefined) {
      return 0;
    }
    return Math.max(0, Number(row.daily_limit) - Number(row.sent_today));
  }

  /** Build (and cache) a live provider for a registry account. */
  async providerFor(accountId: string): Promise<EmailProvider> {
    const cached = this.providers.get(accountId);
    if (cached !== undefined) {
      return cached;
    }
    const config = await this.resolvedConfigFor(accountId);
    const provider = createProvider(config, this.providerOptions);
    this.providers.set(accountId, provider);
    return provider;
  }

  /** Resolved config for a registry account (password stays in memory only). */
  async resolvedConfigFor(accountId: string): Promise<ResolvedAccountConfig> {
    const row = await this.db.get('SELECT * FROM accounts WHERE account_id = ?', accountId);
    if (row === undefined) {
      throw new Error(`ACCOUNT_NOT_FOUND:${accountId}`);
    }
    const password = this.resolvePassword(String(row.credential_ref ?? ''));
    // Endpoint fallback: DB value first, then the account's preset endpoints.
    // Keeps REST upserts (which may omit imap/smtp) functional for preset accounts.
    const presetDef = row.preset === null ? undefined : getPreset(String(row.preset));
    const imap = this.jsonToEndpoint(row.imap_endpoint === null ? null : String(row.imap_endpoint))
      ?? presetDef?.imap
      ?? null;
    const smtp = this.jsonToEndpoint(row.smtp_endpoint === null ? null : String(row.smtp_endpoint))
      ?? presetDef?.smtp
      ?? null;
    const config: ResolvedAccountConfig = {
      id: String(row.account_id),
      label: String(row.email),
      email: String(row.email),
      provider: String(row.provider) as ProviderKind,
      preset: row.preset === null ? null : String(row.preset),
      username: row.username === null ? String(row.email) : String(row.username),
      password,
      imap:
        imap === null
          ? null
          : { host: imap.host, port: imap.port, secure: imap.secure, requireTls: imap.requireTls },
      smtp:
        smtp === null
          ? null
          : { host: smtp.host, port: smtp.port, secure: smtp.secure, requireTls: smtp.requireTls },
      enabled: String(row.account_status) === 'active',
      sendEnabled: true,
      mockFixture: row.mock_fixture === null ? null : String(row.mock_fixture),
      verificationStatus: 'configured',
    };
    return config;
  }

  /** credential_ref names an env var; the value never touches disk or logs. */
  private resolvePassword(credentialRef: string): string | null {
    if (credentialRef.length === 0) {
      return null;
    }
    const value = process.env[credentialRef];
    if (value === undefined || value.length === 0) {
      this.logger.warn('credential_env_missing', { credential_ref: credentialRef });
      return null;
    }
    return value;
  }

  async closeAll(): Promise<void> {
    for (const provider of this.providers.values()) {
      await provider.close();
    }
    this.providers.clear();
  }
}
