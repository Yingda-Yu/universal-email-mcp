import type { EmailStore } from './db.js';
import type { EventService } from './events.js';
import type { AccountRegistry, RegistryAccountView } from './registry.js';
import type { GrantService } from './grants.js';
import { classifyReply, type ClassificationResult } from './classifier.js';
import { generateId, nowIso } from './ids.js';
import type { Logger } from '../core/logger.js';
import type { MessageDetail } from '../core/types.js';

/**
 * Continuous inbox sync — incremental IMAP pull per enabled account.
 *
 * Uses cursor pagination (opaque provider refs) and a dedupe hash per
 * (account, folder, uid) so repeated passes never duplicate rows. New
 * inbound messages are classified, threaded, bounced/out-of-office detected,
 * and actionable replies become pending items (and optionally low-risk
 * auto-reply jobs inside an explicit grant scope).
 */

export interface SyncOptions {
  maxMessagesPerPass: number;
  maxBodyChars: number;
}

export interface SyncPassResult {
  accountId: string;
  fetched: number;
  stored: number;
  bounces: number;
  customerReplies: number;
  autoRepliesQueued: number;
  draftsCreated: number;
  errors: string[];
}

interface InboundRow {
  messagePk: string;
  accountId: string;
  subject: string;
  fromAddr: string;
  text: string | null;
  messageIdHeader: string | null;
  inReplyTo: string | null;
  classification: ClassificationResult;
}

export class InboxSyncService {
  private readonly db: EmailStore;
  private readonly registry: AccountRegistry;
  private readonly grants: GrantService;
  private readonly events: EventService;
  private readonly logger: Logger;
  private readonly options: SyncOptions;
  private readonly catalogUrl: string | null;
  private readonly running = new Set<string>();

  constructor(deps: {
    db: EmailStore;
    registry: AccountRegistry;
    grants: GrantService;
    events: EventService;
    logger: Logger;
    options: SyncOptions;
    catalogUrl: string | null;
  }) {
    this.db = deps.db;
    this.registry = deps.registry;
    this.grants = deps.grants;
    this.events = deps.events;
    this.logger = deps.logger;
    this.options = deps.options;
    this.catalogUrl = deps.catalogUrl;
  }

  async heartbeat(): Promise<void> {
    await this.db.run(
      `INSERT INTO heartbeats (role, ts, pid) VALUES ('sync', ?, ?)
       ON CONFLICT(role) DO UPDATE SET ts = excluded.ts, pid = excluded.pid`,
      nowIso(),
      process.pid,
    );
  }

  /** Sync one account. Safe to call concurrently per account (guarded). */
  async syncAccount(account: RegistryAccountView): Promise<SyncPassResult> {
    const result: SyncPassResult = {
      accountId: account.account_id,
      fetched: 0,
      stored: 0,
      bounces: 0,
      customerReplies: 0,
      autoRepliesQueued: 0,
      draftsCreated: 0,
      errors: [],
    };
    if (account.account_status !== 'active' || this.running.has(account.account_id)) {
      return result;
    }
    this.running.add(account.account_id);
    try {
      const provider = await this.registry.providerFor(account.account_id);
      let cursor: string | undefined;
      for (let page = 0; page < 5; page += 1) {
        const listing = await provider.listMessages({
          folder: 'INBOX',
          limit: Math.min(this.options.maxMessagesPerPass, 50),
          ...(cursor === undefined ? {} : { cursor }),
          unreadOnly: false,
        });
        result.fetched += listing.items.length;
        for (const summary of listing.items) {
          const dedupeHash = `${account.account_id}:INBOX:${summary.uidValidity ?? ''}:${summary.uid}`;
          const exists = await this.db.get('SELECT message_pk FROM messages WHERE dedupe_hash = ?', dedupeHash);
          if (exists !== undefined) {
            continue;
          }
          try {
            const detail = await provider.getMessage(summary.messageId, {
              includeHtml: false,
              maxBodyChars: this.options.maxBodyChars,
            });
            const inbound = await this.storeInbound(account, detail, dedupeHash);
            if (inbound === null) {
              continue;
            }
            result.stored += 1;
            if (inbound.classification.category === 'bounce') {
              result.bounces += 1;
            }
            if (inbound.classification.category !== 'bounce' && inbound.classification.category !== 'auto_reply') {
              result.customerReplies += 1;
              await this.createPendingItem(account, inbound);
            }
            const auto = await this.maybeAutoReply(account, inbound);
            if (auto === 'auto_queued') {
              result.autoRepliesQueued += 1;
            } else if (auto === 'draft') {
              result.draftsCreated += 1;
            }
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            result.errors.push(message.slice(0, 200));
          }
        }
        if (listing.nextCursor === null || listing.items.length === 0) {
          break;
        }
        cursor = listing.nextCursor;
      }
      await this.registry.setStatus(account.account_id, { imapStatus: result.errors.length > 0 ? 'degraded' : 'ok' });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      result.errors.push(message.slice(0, 300));
      await this.registry.setStatus(account.account_id, { imapStatus: 'unreachable', lastError: message.slice(0, 300) });
      await this.events.emit('error', 'inbox_sync_failed', account.account_id, message.slice(0, 300));
    } finally {
      this.running.delete(account.account_id);
    }
    return result;
  }

  /** Returns null when the row already existed (race safety). */
  private async storeInbound(account: RegistryAccountView, detail: MessageDetail, dedupeHash: string): Promise<InboundRow | null> {
    const now = nowIso();
    const fromAddr = detail.from[0]?.address ?? '';
    const text = detail.text;
    const classification = classifyReply({
      subject: detail.subject,
      text: text ?? '',
      fromPostmaster: /^postmaster@|mailer-daemon@/i.test(fromAddr),
    });
    const pk = generateId('msg');
    const threadId = await this.resolveThreadId(account.account_id, detail);
    try {
      await this.db.run(
        `INSERT INTO messages (message_pk, account_id, project_id, direction, folder, uid,
           message_id_header, in_reply_to, references_txt, subject, from_addr, to_addrs,
           date, snippet, body_text, has_attachments, attachment_meta, thread_id,
           classification, classification_confidence, is_bounce, dedupe_hash, created_at)
         VALUES (?, ?, ?, 'inbound', 'INBOX', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        pk,
        account.account_id,
        account.project_id,
        detail.uid,
        detail.messageIdHeader,
        detail.inReplyTo,
        JSON.stringify(detail.references),
        detail.subject,
        fromAddr,
        JSON.stringify(detail.to.map((address) => address.address)),
        detail.date,
        detail.snippet,
        text,
        detail.attachments.length > 0 ? 1 : 0,
        detail.attachments.length > 0 ? JSON.stringify(detail.attachments.map((attachment) => ({ filename: attachment.filename, contentType: attachment.contentType, size: attachment.size }))) : null,
        threadId,
        classification.category,
        classification.confidence,
        classification.category === 'bounce' ? 1 : 0,
        dedupeHash,
        now,
      );
    } catch {
      return null; // UNIQUE constraint lost the race
    }
    return {
      messagePk: pk,
      accountId: account.account_id,
      subject: detail.subject,
      fromAddr,
      text,
      messageIdHeader: detail.messageIdHeader,
      inReplyTo: detail.inReplyTo,
      classification,
    };
  }

  private async resolveThreadId(accountId: string, detail: MessageDetail): Promise<string> {
    const candidates = [
      detail.inReplyTo,
      ...(detail.references ?? []),
    ].filter((value): value is string => typeof value === 'string' && value.length > 0);
    for (const candidate of candidates) {
      const normalized = candidate.toLowerCase();
      const existing = await this.db.get(
        'SELECT thread_id FROM messages WHERE account_id = ? AND (message_id_header = ? OR provider_message_id = ?) LIMIT 1',
        accountId,
        normalized,
        normalized,
      );
      if (existing !== undefined) {
        return String(existing.thread_id);
      }
    }
    return (detail.messageIdHeader ?? generateId('thread')).toLowerCase();
  }

  private async createPendingItem(account: RegistryAccountView, inbound: InboundRow): Promise<void> {
    const actionable: Record<string, string> = {
      product_inquiry: '客户询价：需销售跟进',
      quote_request: '客户索要报价：需人工确认价格后回复',
      catalog_request: '客户索取目录：发送产品目录链接',
      sample_request: '客户索要样品：需销售确认样品政策',
      tech_consult: '技术参数咨询：需工程/销售确认参数后回复',
      partnership: '合作意向：需销售跟进',
      not_interested: '客户暂无需求：记录并停止跟进',
      opt_out: '客户要求停止联系：加入抑制名单，不得再发送',
      other: '客户回复待人工判断',
    };
    const summary = actionable[inbound.classification.category];
    if (summary === undefined) {
      return;
    }
    await this.db.run(
      `INSERT INTO pending_items (item_id, account_id, project_id, message_pk, kind, summary, status, created_at)
       VALUES (?, ?, ?, ?, 'customer_reply', ?, 'open', ?)
       ON CONFLICT DO NOTHING`,
      generateId('pnd'),
      account.account_id,
      account.project_id,
      inbound.messagePk,
      summary,
      nowIso(),
    );
    if (inbound.classification.category === 'opt_out') {
      await this.addSuppression(inbound.fromAddr);
    }
  }

  async addSuppression(address: string): Promise<void> {
    await this.db.run(
      `INSERT INTO engine_meta (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO NOTHING`,
      `suppression:${address.toLowerCase()}`,
      nowIso(),
    );
  }

  async isSuppressed(address: string): Promise<boolean> {
    return await this.db.get('SELECT key FROM engine_meta WHERE key = ?', `suppression:${address.toLowerCase()}`) !== undefined;
  }

  /**
   * Low-risk auto-reply: only standard acknowledgements and catalog links,
   * only inside an explicit auto_send grant, never for suppressed recipients,
   * never with prices/delivery promises. High-risk topics become drafts.
   */
  private async maybeAutoReply(account: RegistryAccountView, inbound: InboundRow): Promise<'auto_queued' | 'draft' | 'none'> {
    if (inbound.classification.category === 'bounce' || inbound.classification.category === 'auto_reply') {
      return 'none';
    }
    if (inbound.classification.requiresHuman || await this.isSuppressed(inbound.fromAddr)) {
      return 'none'; // risk topics stay human-only (pending item already created)
    }
    const lowRisk = ['catalog_request', 'product_inquiry', 'partnership', 'other'];
    if (!lowRisk.includes(inbound.classification.category)) {
      return 'none';
    }
    const check = await this.grants.checkAuthorization({
      accountId: account.account_id,
      recipients: [inbound.fromAddr],
      mailType: 'auto_reply',
      requireAutoSend: true,
    });
    if (!check.ok) {
      return 'none';
    }
    const { subject, text } = this.buildAutoReplyText(inbound);
    if (subject === null || text === null) {
      return 'none';
    }
    const jobId = generateId('job');
    const now = nowIso();
    await this.db.run(
      `INSERT INTO jobs (job_id, project_id, account_id, job_type, status, payload,
         idempotency_key, grant_id, created_by, created_at, updated_at)
       VALUES (?, ?, ?, 'reply', 'QUEUED', ?, ?, ?, 'engine-autoreply', ?, ?)`,
      jobId,
      account.project_id,
      account.account_id,
      JSON.stringify({
        mail_type: 'auto_reply',
        subject,
        to: [inbound.fromAddr],
        text,
        in_reply_to: inbound.messageIdHeader,
        references: inbound.messageIdHeader === null ? [] : [inbound.messageIdHeader],
        draft_id: null,
      }),
      `autoreply:${inbound.messagePk}`,
      check.grantId,
      now,
      now,
    );
    this.logger.info('auto_reply_queued', { account_id: account.account_id, job_id: jobId, category: inbound.classification.category });
    return 'auto_queued';
  }

  /** Template-based, honest, no invented business facts. */
  buildAutoReplyText(inbound: InboundRow): { subject: string; text: string } | { subject: null; text: null } {
    const lang = inbound.classification.language;
    const catalog = this.catalogUrl;
    if (inbound.classification.category === 'catalog_request' && catalog !== null) {
      if (lang === 'es') {
        return {
          subject: `Re: ${inbound.subject}`,
          text: `Hola,\n\nGracias por su mensaje. Aquí puede ver nuestro catálogo de productos: ${catalog}\n\nPara precios, cantidades o muestras, nuestro equipo comercial le responderá personalmente en breve.\n\nSaludos cordiales,\nEquipo de Ventas`,
        };
      }
      if (lang === 'zh') {
        return {
          subject: `Re: ${inbound.subject}`,
          text: `您好，\n\n感谢来函。您可以通过以下链接查看我们的产品目录：${catalog}\n\n关于价格、数量或样品事宜，我们的销售同事会尽快与您联系。\n\n顺祝商祺`,
        };
      }
      return {
        subject: `Re: ${inbound.subject}`,
        text: `Hello,\n\nThank you for your message. You can view our product catalog here: ${catalog}\n\nFor pricing, quantities or samples, our sales team will get back to you personally shortly.\n\nBest regards,\nSales Team`,
      };
    }
    // Generic acknowledgement only.
    if (lang === 'es') {
      return {
        subject: `Re: ${inbound.subject}`,
        text: 'Hola,\n\nGracias por su mensaje. Lo hemos recibido y nuestro equipo le responderá pronto.\n\nSaludos cordiales,\nEquipo de Ventas',
      };
    }
    if (lang === 'zh') {
      return {
        subject: `Re: ${inbound.subject}`,
        text: '您好，\n\n感谢您的来信，我们已收到，相关同事会尽快回复您。\n\n顺祝商祺',
      };
    }
    return {
      subject: `Re: ${inbound.subject}`,
      text: 'Hello,\n\nThank you for your message — we have received it and our team will get back to you shortly.\n\nBest regards,\nSales Team',
    };
  }
}
