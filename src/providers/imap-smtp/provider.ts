import { EmailMcpError } from '../../core/errors.js';
import { decodeUidCursor, encodeUidCursor } from '../../core/cursor.js';
import { LIMITS } from '../../core/limits.js';
import {
  assertMessageSize,
  extractAttachment,
  extractHeaderBlock,
  makeSnippet,
  parseRawMessage,
  type AttachmentSelector,
} from '../../core/mime.js';
import { decodeMessageRef, encodeMessageRef } from '../../core/message-ref.js';
import { buildThread, type ThreadCandidate } from '../../core/thread.js';
import type {
  AttachmentContent,
  EmailProvider,
  FlagResult,
  FolderInfo,
  GetMessageOptions,
  GetThreadOptions,
  ListMessagesOptions,
  MessageDetail,
  MessageFlagAction,
  MessageSummary,
  MoveResult,
  OutgoingMessage,
  Page,
  ProviderCapabilities,
  ResolvedAccountConfig,
  SearchMessagesOptions,
  SendReceipt,
  ThreadResult,
} from '../../core/types.js';
import { validateFolderPath, validateIsoDate, validateSearchQuery } from '../../core/validate.js';
import type { ImapRawMessage, ImapTransport } from './imap-transport.js';
import type { SmtpSender } from './smtp-sender.js';

function summarizeWarnings(warnings: readonly string[]): string | undefined {
  const relevant = warnings.filter((warning) => warning !== 'html_sanitized');
  return relevant.length === 0 ? undefined : relevant.join('; ');
}

/** Newest-first UID window scanned when the server-side SEARCH returns nothing. */
const SEARCH_FALLBACK_WINDOW = 200;

export interface ImapSmtpProviderOptions {
  config: ResolvedAccountConfig;
  imap: ImapTransport;
  smtpSender: SmtpSender | null;
  maxMessageBytes?: number;
  threadCandidateLimit?: number;
}

/**
 * Provider-agnostic IMAP read + SMTP send implementation. All mailbox access is
 * serialized because IMAP has a single selected-mailbox state per connection.
 */
export class ImapSmtpProvider implements EmailProvider {
  readonly kind = 'imap-smtp' as const;
  private readonly config: ResolvedAccountConfig;
  private readonly imap: ImapTransport;
  private readonly smtpSender: SmtpSender | null;
  private readonly maxMessageBytes: number;
  private readonly threadCandidateLimit: number;
  private queue: Promise<void> = Promise.resolve();

  constructor(options: ImapSmtpProviderOptions) {
    this.config = options.config;
    this.imap = options.imap;
    this.smtpSender = options.smtpSender;
    this.maxMessageBytes = options.maxMessageBytes ?? LIMITS.maxMessageBytes;
    this.threadCandidateLimit = options.threadCandidateLimit ?? LIMITS.maxThreadCandidates;
  }

  private runExclusive<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task);
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  capabilities(): ProviderCapabilities {
    return {
      implemented: true,
      read: true,
      search: 'server',
      thread: 'best-effort',
      send: this.smtpSender !== null,
      remoteDrafts: false,
      attachments: true,
      flags: true,
    };
  }

  async listFolders(): Promise<FolderInfo[]> {
    return this.runExclusive(async () => this.imap.listMailboxes());
  }

  private async summaryFromRaw(
    folder: string,
    uidValidity: string,
    raw: ImapRawMessage,
  ): Promise<MessageSummary> {
    const base = {
      messageId: encodeMessageRef('imap1', folder, uidValidity, raw.uid),
      folder,
      uid: raw.uid,
      uidValidity,
      unread: !raw.flags.includes('\\Seen'),
    };
    if (raw.source.length > this.maxMessageBytes) {
      return {
        ...base,
        subject: '(message too large to preview)',
        from: [],
        to: [],
        date: null,
        snippet: '',
        hasAttachments: false,
        parseWarning: 'message_too_large',
      };
    }
    const parsed = await parseRawMessage(raw.source, { maxBodyChars: 500 });
    const warning = summarizeWarnings(parsed.warnings);
    return {
      ...base,
      subject: parsed.subject,
      from: parsed.from,
      to: parsed.to,
      date: parsed.date === null ? null : parsed.date.toISOString(),
      snippet: makeSnippet(parsed.text, parsed.html),
      hasAttachments: parsed.attachments.length > 0,
      ...(warning === undefined ? {} : { parseWarning: warning }),
    };
  }

  private async summariesForUids(folder: string, uidValidity: string, uids: readonly number[]): Promise<MessageSummary[]> {
    const raws = await this.imap.fetchMessages(uids);
    const byUid = new Map<number, ImapRawMessage>();
    for (const raw of raws) {
      byUid.set(raw.uid, raw);
    }
    const summaries: MessageSummary[] = [];
    for (const uid of uids) {
      const raw = byUid.get(uid);
      if (raw === undefined) {
        continue;
      }
      summaries.push(await this.summaryFromRaw(folder, uidValidity, raw));
    }
    return summaries;
  }

  async listMessages(options: ListMessagesOptions): Promise<Page<MessageSummary>> {
    const folder = validateFolderPath(options.folder);
    return this.runExclusive(async () => {
      const state = await this.imap.openMailbox(folder);
      const beforeUid = options.cursor === undefined ? undefined : decodeUidCursor(options.cursor);
      const uids =
        options.unreadOnly === true
          ? await this.imap.searchUids({ unseen: true, beforeUid, limit: options.limit })
          : await this.imap.listUids({ beforeUid, limit: options.limit });
      const items = await this.summariesForUids(folder, state.uidValidity, uids);
      const lastUid = uids.at(-1);
      return {
        items,
        nextCursor: uids.length === options.limit && lastUid !== undefined ? encodeUidCursor(lastUid) : null,
      };
    });
  }

  async searchMessages(options: SearchMessagesOptions): Promise<Page<MessageSummary>> {
    const folder = validateFolderPath(options.folder);
    const query = validateSearchQuery(options.query);
    const since = options.since === undefined ? undefined : validateIsoDate(options.since, 'since');
    const before = options.before === undefined ? undefined : validateIsoDate(options.before, 'before');
    return this.runExclusive(async () => {
      const state = await this.imap.openMailbox(folder);
      const beforeUid = options.cursor === undefined ? undefined : decodeUidCursor(options.cursor);
      const uids = await this.imap.searchUids({
        query,
        since,
        before,
        beforeUid,
        limit: options.limit,
      });
      if (uids.length > 0) {
        const items = await this.summariesForUids(folder, state.uidValidity, uids);
        const lastUid = uids.at(-1);
        return {
          items,
          nextCursor: uids.length === options.limit && lastUid !== undefined ? encodeUidCursor(lastUid) : null,
        };
      }
      // Server-side SEARCH unavailable: NetEase enterprise IMAP answers every
      // SEARCH key with an empty result even when matches exist. Fall back to
      // client-side matching over a bounded newest-first UID window. Body text
      // is not matched in this mode (envelope fields only).
      const windowUids = await this.imap.listUids({ limit: SEARCH_FALLBACK_WINDOW, ...(beforeUid === undefined ? {} : { beforeUid }) });
      const raws = await this.imap.fetchMessages(windowUids);
      const needle = query.toLowerCase();
      const items: MessageSummary[] = [];
      for (const raw of raws) {
        if (items.length >= options.limit) {
          break;
        }
        if (raw.source.length > this.maxMessageBytes) {
          continue;
        }
        const summary = await this.summaryFromRaw(folder, state.uidValidity, raw);
        if (since !== undefined && (summary.date === null || new Date(summary.date) < since)) {
          continue;
        }
        if (before !== undefined && (summary.date === null || new Date(summary.date) >= before)) {
          continue;
        }
        if (needle.length > 0) {
          const haystack = [
            summary.subject,
            ...summary.from.map((address) => `${address.name ?? ''} ${address.address}`),
            ...summary.to.map((address) => `${address.name ?? ''} ${address.address}`),
          ]
            .join('\n')
            .toLowerCase();
          if (!haystack.includes(needle)) {
            continue;
          }
        }
        items.push(summary);
      }
      const lastUid = items.at(-1)?.uid;
      return {
        items,
        nextCursor: items.length === options.limit && lastUid !== undefined ? encodeUidCursor(lastUid) : null,
      };
    });
  }

  private async getMessageUnlocked(messageId: string, options: GetMessageOptions): Promise<MessageDetail> {
    const ref = decodeMessageRef(messageId, 'imap1');
    const state = await this.imap.openMailbox(ref.folder);
    if (state.uidValidity !== ref.uidValidity) {
      throw new EmailMcpError('MESSAGE_STALE', 'The mailbox UIDVALIDITY changed; re-list messages before reading', {
        details: { reason: 'uidvalidity_changed' },
      });
    }
    const raws = await this.imap.fetchMessages([ref.uid]);
    const raw = raws.find((message) => message.uid === ref.uid);
    if (raw === undefined) {
      throw new EmailMcpError('MESSAGE_NOT_FOUND', 'Message is no longer available in the mailbox');
    }
    assertMessageSize(raw.source.length, this.maxMessageBytes);
    const parsed = await parseRawMessage(raw.source, { maxBodyChars: options.maxBodyChars });
    const warnings = [...parsed.warnings];
    let html = parsed.html;
    if (!options.includeHtml && html !== null) {
      html = null;
      warnings.push('html_not_requested');
    }
    const warning = summarizeWarnings(warnings);
    return {
      messageId: encodeMessageRef('imap1', ref.folder, state.uidValidity, ref.uid),
      folder: ref.folder,
      uid: ref.uid,
      uidValidity: state.uidValidity,
      subject: parsed.subject,
      from: parsed.from,
      to: parsed.to,
      cc: parsed.cc,
      replyTo: parsed.replyTo,
      date: parsed.date === null ? null : parsed.date.toISOString(),
      snippet: makeSnippet(parsed.text, parsed.html),
      unread: !raw.flags.includes('\\Seen'),
      hasAttachments: parsed.attachments.length > 0,
      messageIdHeader: parsed.messageIdHeader,
      inReplyTo: parsed.inReplyTo,
      references: parsed.references,
      text: parsed.text,
      html,
      truncated: parsed.truncated,
      attachments: parsed.attachments,
      ...(options.includeHeaders === true ? { headers: extractHeaderBlock(raw.source) } : {}),
      contentTrust: 'untrusted-external',
      warnings,
      ...(warning === undefined ? {} : { parseWarning: warning }),
    };
  }

  async getMessage(messageId: string, options: GetMessageOptions): Promise<MessageDetail> {
    return this.runExclusive(async () => this.getMessageUnlocked(messageId, options));
  }

  private async requireMessage(folder: string, uidValidity: string, uid: number): Promise<ImapRawMessage> {
    const state = await this.imap.openMailbox(folder);
    if (state.uidValidity !== uidValidity) {
      throw new EmailMcpError('MESSAGE_STALE', 'The mailbox UIDVALIDITY changed; re-list messages before continuing', {
        details: { reason: 'uidvalidity_changed' },
      });
    }
    const raws = await this.imap.fetchMessages([uid]);
    const raw = raws.find((message) => message.uid === uid);
    if (raw === undefined) {
      throw new EmailMcpError('MESSAGE_NOT_FOUND', 'Message is no longer available in the mailbox');
    }
    return raw;
  }

  private static flagForAction(action: MessageFlagAction): { flag: string; add: boolean } {
    switch (action) {
      case 'mark_read':
        return { flag: '\\Seen', add: true };
      case 'mark_unread':
        return { flag: '\\Seen', add: false };
      case 'star':
        return { flag: '\\Flagged', add: true };
      case 'unstar':
        return { flag: '\\Flagged', add: false };
      default:
        throw new EmailMcpError('INVALID_ARGUMENT', 'Unknown flag action');
    }
  }

  async setMessageFlag(messageId: string, action: MessageFlagAction): Promise<FlagResult> {
    return this.runExclusive(async () => {
      const ref = decodeMessageRef(messageId, 'imap1');
      const { flag, add } = ImapSmtpProvider.flagForAction(action);
      await this.requireMessage(ref.folder, ref.uidValidity, ref.uid);
      await this.imap.setMessagesFlags([ref.uid], flag, add);
      const raws = await this.imap.fetchMessages([ref.uid]);
      const raw = raws.find((message) => message.uid === ref.uid);
      if (raw === undefined) {
        throw new EmailMcpError('MESSAGE_NOT_FOUND', 'Message is no longer available in the mailbox');
      }
      return {
        messageId: encodeMessageRef('imap1', ref.folder, ref.uidValidity, ref.uid),
        folder: ref.folder,
        uid: ref.uid,
        flags: raw.flags,
        unread: !raw.flags.includes('\\Seen'),
      };
    });
  }

  /**
   * Resolves 'archive'/'trash' to a concrete folder path via special-use flags
   * with well-known name fallbacks; any other value is used verbatim.
   */
  private async resolveDestinationFolder(destination: string): Promise<string> {
    if (destination !== 'archive' && destination !== 'trash') {
      return validateFolderPath(destination);
    }
    const targetUse = destination === 'archive' ? '\\Archive' : '\\Trash';
    const fallbackNames =
      destination === 'archive' ? ['Archive', 'INBOX.Archive'] : ['Trash', 'Deleted Messages', 'INBOX.Trash'];
    const mailboxes = await this.imap.listMailboxes();
    const byUse = mailboxes.find(
      (mailbox) =>
        mailbox.selectable && mailbox.specialUse !== null && mailbox.specialUse.toLowerCase() === targetUse.toLowerCase(),
    );
    if (byUse !== undefined) {
      return byUse.path;
    }
    for (const name of fallbackNames) {
      const candidate = mailboxes.find((mailbox) => mailbox.path === name && mailbox.selectable);
      if (candidate !== undefined) {
        return candidate.path;
      }
    }
    throw new EmailMcpError('FOLDER_NOT_FOUND', `no ${destination} folder on this account`);
  }

  private static extractMessageIdHeader(source: Buffer): string | null {
    const block = extractHeaderBlock(source);
    if (block === null) {
      return null;
    }
    const unfolded = block.replace(/\r?\n[ \t]+/g, ' ');
    const match = /^message-id\s*:\s*(<[^<>\s]+>)\s*$/im.exec(unfolded);
    return match?.[1] ?? null;
  }

  async moveMessage(messageId: string, destination: 'archive' | 'trash' | string): Promise<MoveResult> {
    return this.runExclusive(async () => {
      const ref = decodeMessageRef(messageId, 'imap1');
      const raw = await this.requireMessage(ref.folder, ref.uidValidity, ref.uid);
      const originalMessageIdHeader = ImapSmtpProvider.extractMessageIdHeader(raw.source);
      const destinationFolder = await this.resolveDestinationFolder(destination);
      await this.imap.moveMessages([ref.uid], destinationFolder);

      // Verify the source mailbox no longer holds the message.
      await this.imap.openMailbox(ref.folder);
      const remaining = await this.imap.fetchMessages([ref.uid]);
      const stillInSource = remaining.some((message) => message.uid === ref.uid);
      const verified = !stillInSource;

      // Best-effort: locate the message's new UID in the destination mailbox via
      // its original Message-ID header. NetEase SEARCH is unavailable (always
      // empty), so scan the newest UID window instead.
      let destinationUid: number | null = null;
      let destinationUidValidity: string | null = null;
      try {
        const state = await this.imap.openMailbox(destinationFolder);
        destinationUidValidity = state.uidValidity;
        if (originalMessageIdHeader !== null) {
          const windowUids = await this.imap.listUids({ limit: 25 });
          const raws = await this.imap.fetchMessages(windowUids);
          for (const candidate of raws) {
            if (ImapSmtpProvider.extractMessageIdHeader(candidate.source) === originalMessageIdHeader) {
              destinationUid = candidate.uid;
              break;
            }
          }
        }
      } catch {
        destinationUid = null;
      }
      const newMessageId =
        destinationUid !== null && destinationUidValidity !== null && destinationUid > 0
          ? encodeMessageRef('imap1', destinationFolder, destinationUidValidity, destinationUid)
          : messageId;
      return {
        messageId: newMessageId,
        sourceFolder: ref.folder,
        destinationFolder,
        destinationUid,
        verified,
      };
    });
  }

  async getAttachment(messageId: string, selector: AttachmentSelector): Promise<AttachmentContent> {
    return this.runExclusive(async () => {
      const ref = decodeMessageRef(messageId, 'imap1');
      const raw = await this.requireMessage(ref.folder, ref.uidValidity, ref.uid);
      assertMessageSize(raw.source.length, this.maxMessageBytes);
      const { meta, content } = await extractAttachment(raw.source, selector);
      return {
        filename: meta.filename,
        contentType: meta.contentType,
        size: content.length,
        contentId: meta.contentId,
        contentBase64: content.toString('base64'),
      };
    });
  }

  async getThread(messageId: string, options: GetThreadOptions): Promise<ThreadResult> {
    return this.runExclusive(async () => {
      const seed = await this.getMessageUnlocked(messageId, {
        includeHtml: false,
        maxBodyChars: 500,
      });
      const state = await this.imap.openMailbox(seed.folder);
      const uids = await this.imap.listUids({ limit: this.threadCandidateLimit });
      const raws = await this.imap.fetchMessages(uids);
      const seedCandidate: ThreadCandidate = {
        summary: seed,
        messageIdHeader: seed.messageIdHeader,
        inReplyTo: seed.inReplyTo,
        references: seed.references,
      };
      const candidates: ThreadCandidate[] = [];
      for (const raw of raws) {
        if (raw.uid === seed.uid) {
          continue;
        }
        if (raw.source.length > this.maxMessageBytes) {
          continue;
        }
        const parsed = await parseRawMessage(raw.source, { maxBodyChars: 200 });
        const summary: MessageSummary = {
          messageId: encodeMessageRef('imap1', seed.folder, state.uidValidity, raw.uid),
          folder: seed.folder,
          uid: raw.uid,
          uidValidity: state.uidValidity,
          subject: parsed.subject,
          from: parsed.from,
          to: parsed.to,
          date: parsed.date === null ? null : parsed.date.toISOString(),
          snippet: makeSnippet(parsed.text, parsed.html),
          unread: !raw.flags.includes('\\Seen'),
          hasAttachments: parsed.attachments.length > 0,
        };
        candidates.push({
          summary,
          messageIdHeader: parsed.messageIdHeader,
          inReplyTo: parsed.inReplyTo,
          references: parsed.references,
        });
      }
      const result = buildThread(seedCandidate, candidates, options.limit);
      return {
        ...result,
        warnings: [...result.warnings, 'thread_is_best_effort'],
      };
    });
  }

  async send(message: OutgoingMessage): Promise<SendReceipt> {
    if (this.smtpSender === null) {
      throw new EmailMcpError('CAPABILITY_UNSUPPORTED', 'SMTP is not configured for this account');
    }
    return this.runExclusive(async () => this.smtpSender!.send(message));
  }

  async close(): Promise<void> {
    await this.queue.catch(() => undefined);
    await Promise.allSettled([this.imap.close(), this.smtpSender?.close()]);
  }
}
