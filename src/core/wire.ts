import type {
  AttachmentMeta,
  MailAddress,
  MessageDetail,
  MessageSummary,
} from './types.js';

/**
 * Wire-format helpers shared by the classic tool handlers and the engine's
 * provider-direct methods. Converts camelCase domain objects into the
 * snake_case JSON exposed over MCP/REST.
 */

export function wireAddress(address: MailAddress): { name: string | null; address: string } {
  return { name: address.name ?? null, address: address.address };
}

export function wireAttachment(attachment: AttachmentMeta): Record<string, unknown> {
  return {
    filename: attachment.filename,
    content_type: attachment.contentType,
    size: attachment.size,
    disposition: attachment.disposition,
    content_id: attachment.contentId,
  };
}

export function wireSummary(message: MessageSummary): Record<string, unknown> {
  return {
    message_id: message.messageId,
    folder: message.folder,
    uid: message.uid,
    subject: message.subject,
    from: message.from.map(wireAddress),
    to: message.to.map(wireAddress),
    date: message.date,
    snippet: message.snippet,
    unread: message.unread,
    has_attachments: message.hasAttachments,
    ...(message.parseWarning === undefined ? {} : { parse_warning: message.parseWarning }),
  };
}

export function wireDetail(message: MessageDetail): Record<string, unknown> {
  return {
    ...wireSummary(message),
    cc: message.cc.map(wireAddress),
    reply_to: message.replyTo.map(wireAddress),
    message_id_header: message.messageIdHeader,
    in_reply_to: message.inReplyTo,
    references: message.references,
    text: message.text,
    html: message.html,
    truncated: message.truncated,
    attachments: message.attachments.map(wireAttachment),
    ...(message.headers === undefined ? {} : { headers: message.headers }),
    content_trust: message.contentTrust,
    warnings: message.warnings,
  };
}

/** Remove addresses already present (case-insensitive) or in `excluded`. */
export function dedupeAddresses(
  addresses: readonly MailAddress[],
  excluded: ReadonlySet<string>,
): MailAddress[] {
  const seen = new Set(excluded);
  const result: MailAddress[] = [];
  for (const address of addresses) {
    const key = address.address.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      result.push(address);
    }
  }
  return result;
}
