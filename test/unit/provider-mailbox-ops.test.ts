import { describe, expect, it } from 'vitest';
import { EmailMcpError } from '../../src/core/errors.js';
import { LIMITS } from '../../src/core/limits.js';
import { extractAttachment, extractHeaderBlock } from '../../src/core/mime.js';
import { decodeMessageRef, encodeMessageRef } from '../../src/core/message-ref.js';
import type { ResolvedAccountConfig } from '../../src/core/types.js';
import { FakeImapTransport } from '../helpers/fake-imap.js';
import { buildRawEmail } from '../helpers/raw-email.js';
import { ImapSmtpProvider } from '../../src/providers/imap-smtp/provider.js';
import { MockEmailProvider } from '../../src/providers/mock/mock-provider.js';

async function expectRejects(promise: Promise<unknown>, code: string): Promise<EmailMcpError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(EmailMcpError);
    expect((error as EmailMcpError).code).toBe(code);
    return error as EmailMcpError;
  }
  throw new Error(`Expected EmailMcpError with code ${code}`);
}

// ---------------------------------------------------------------------------
// mime helpers
// ---------------------------------------------------------------------------

describe('extractHeaderBlock', () => {
  it('returns the raw header block before the first blank line', () => {
    const source = Buffer.from('From: a@example.com\r\nSubject: Hi\r\n\r\nbody line\r\n', 'utf8');
    expect(extractHeaderBlock(source)).toBe('From: a@example.com\r\nSubject: Hi');
  });

  it('keeps folded header lines intact', () => {
    const source = Buffer.from(
      'Subject: line one\r\n continued line\r\nFrom: a@example.com\r\n\r\nbody\r\n',
      'utf8',
    );
    const block = extractHeaderBlock(source);
    expect(block).toContain('Subject: line one\r\n continued line');
    expect(block).toContain('From: a@example.com');
    expect(block).not.toContain('body');
  });

  it('supports bare LF separators', () => {
    const source = Buffer.from('From: a@example.com\nSubject: Hi\n\nbody\n', 'utf8');
    expect(extractHeaderBlock(source)).toBe('From: a@example.com\nSubject: Hi');
  });

  it('returns null for empty input or missing header/body separator', () => {
    expect(extractHeaderBlock(Buffer.alloc(0))).toBeNull();
    expect(extractHeaderBlock(Buffer.from('just one line without a blank line', 'utf8'))).toBeNull();
    expect(extractHeaderBlock(Buffer.from('\r\n\r\nbody only', 'utf8'))).toBeNull();
  });

  it('returns null when the header block exceeds the size limit', () => {
    const oversized = `X-Pad: ${'a'.repeat(LIMITS.maxHeaderBlockBytes + 1)}\r\n\r\nbody`;
    expect(extractHeaderBlock(Buffer.from(oversized, 'utf8'))).toBeNull();
  });
});

describe('extractAttachment', () => {
  const withAttachments = buildRawEmail({
    subject: 'Two attachments',
    text: 'see attached',
    attachments: [
      { filename: 'first.txt', contentType: 'text/plain', content: 'first-bytes' },
      { filename: 'second.bin', contentType: 'application/octet-stream', content: 'second-bytes' },
    ],
  });

  it('selects an attachment by 0-based index', async () => {
    const first = await extractAttachment(withAttachments, { index: 0 });
    expect(first.meta.filename).toBe('first.txt');
    expect(first.content.toString('utf8')).toBe('first-bytes');

    const second = await extractAttachment(withAttachments, { index: 1 });
    expect(second.meta.filename).toBe('second.bin');
    expect(second.content.toString('utf8')).toBe('second-bytes');
  });

  it('selects an inline attachment by Content-ID with or without angle brackets', async () => {
    const raw = [
      'From: sender@example.com',
      'To: recipient@example.com',
      'Subject: cid test',
      'MIME-Version: 1.0',
      'Content-Type: multipart/mixed; boundary="b1"',
      '',
      '--b1',
      'Content-Type: text/plain',
      '',
      'hello',
      '--b1',
      'Content-Type: image/png',
      'Content-Transfer-Encoding: base64',
      'Content-Disposition: inline',
      'Content-ID: <img1@example.com>',
      '',
      Buffer.from('png-bytes-here', 'utf8').toString('base64'),
      '--b1--',
      '',
    ].join('\r\n');

    const angled = await extractAttachment(Buffer.from(raw, 'utf8'), { contentId: '<img1@example.com>' });
    expect(angled.meta.contentId).toBe('img1@example.com');
    expect(angled.content.toString('utf8')).toBe('png-bytes-here');

    const bare = await extractAttachment(Buffer.from(raw, 'utf8'), { contentId: 'IMG1@example.com' });
    expect(bare.meta.filename).toBeNull();
    expect(bare.content.toString('utf8')).toBe('png-bytes-here');
  });

  it('throws ATTACHMENT_NOT_FOUND for unknown selectors and messages without attachments', async () => {
    await expectRejects(extractAttachment(withAttachments, { index: 5 }), 'ATTACHMENT_NOT_FOUND');
    await expectRejects(extractAttachment(withAttachments, { contentId: '<missing@example.com>' }), 'ATTACHMENT_NOT_FOUND');
    await expectRejects(
      extractAttachment(buildRawEmail({ text: 'no attachments here' }), { index: 0 }),
      'ATTACHMENT_NOT_FOUND',
    );
  });

  it('throws SIZE_LIMIT_EXCEEDED when the decoded attachment exceeds the limit', async () => {
    const huge = Buffer.alloc(LIMITS.maxAttachmentBytes + 1, 97).toString('latin1');
    const raw = buildRawEmail({
      text: 'huge attachment',
      attachments: [{ filename: 'huge.bin', contentType: 'application/octet-stream', content: huge }],
    });
    await expectRejects(extractAttachment(raw, { index: 0 }), 'SIZE_LIMIT_EXCEEDED');
  });

  it('throws INVALID_ARGUMENT for empty or invalid selectors', async () => {
    await expectRejects(extractAttachment(withAttachments, {}), 'INVALID_ARGUMENT');
    await expectRejects(extractAttachment(withAttachments, { index: -1 }), 'INVALID_ARGUMENT');
    await expectRejects(extractAttachment(withAttachments, { index: 1.5 }), 'INVALID_ARGUMENT');
  });
});

// ---------------------------------------------------------------------------
// ImapSmtpProvider mailbox operations against a fake transport
// ---------------------------------------------------------------------------

function imapAccount(): ResolvedAccountConfig {
  return {
    id: 'corp-a',
    label: 'Corporate A',
    email: 'alice@corp.example',
    provider: 'imap-smtp',
    preset: null,
    username: 'alice@corp.example',
    password: 'secret',
    imap: { host: 'imap.example.com', port: 993, secure: true, requireTls: true },
    smtp: null,
    enabled: true,
    sendEnabled: true,
    mockFixture: null,
    verificationStatus: 'documented',
  };
}

function opsTransport(): FakeImapTransport {
  return new FakeImapTransport([
    {
      path: 'INBOX',
      uidValidity: '777',
      messages: [
        {
          uid: 10,
          source: buildRawEmail({
            subject: 'Flag and move me',
            messageId: '<moveme@vendor.example>',
            text: 'Body for mailbox ops.',
            attachments: [{ filename: 'data.txt', contentType: 'text/plain', content: 'attachment-bytes' }],
          }),
          flags: [],
        },
        {
          uid: 11,
          source: buildRawEmail({
            subject: 'Already read',
            messageId: '<read@vendor.example>',
            text: 'Read body.',
          }),
          flags: ['\\Seen'],
        },
      ],
    },
    { path: 'Archive', uidValidity: '888', specialUse: '\\Archive', messages: [] },
    { path: 'Trash', uidValidity: '889', messages: [] },
  ]);
}

describe('ImapSmtpProvider mailbox operations', () => {
  function makeProvider(imap: FakeImapTransport = opsTransport()): {
    provider: ImapSmtpProvider;
    imap: FakeImapTransport;
  } {
    return {
      provider: new ImapSmtpProvider({ config: imapAccount(), imap, smtpSender: null }),
      imap,
    };
  }

  it('reports attachment and flag capabilities', () => {
    const { provider } = makeProvider();
    const capabilities = provider.capabilities();
    expect(capabilities.attachments).toBe(true);
    expect(capabilities.flags).toBe(true);
  });

  it('marks read, unread, star, and unstar with verified flag state', async () => {
    const { provider } = makeProvider();
    const ref = encodeMessageRef('imap1', 'INBOX', '777', 10);

    const read = await provider.setMessageFlag(ref, 'mark_read');
    expect(read.folder).toBe('INBOX');
    expect(read.uid).toBe(10);
    expect(read.flags).toContain('\\Seen');
    expect(read.unread).toBe(false);

    const unread = await provider.setMessageFlag(ref, 'mark_unread');
    expect(unread.flags).not.toContain('\\Seen');
    expect(unread.unread).toBe(true);

    const star = await provider.setMessageFlag(ref, 'star');
    expect(star.flags).toContain('\\Flagged');
    expect(star.unread).toBe(true);

    const unstar = await provider.setMessageFlag(ref, 'unstar');
    expect(unstar.flags).not.toContain('\\Flagged');

    const summary = await provider.getMessage(ref, { includeHtml: false, maxBodyChars: 100 });
    expect(summary.unread).toBe(true);
  });

  it('moves a message to the special-use archive folder and re-encodes the reference', async () => {
    const { provider, imap } = makeProvider();
    const ref = encodeMessageRef('imap1', 'INBOX', '777', 10);

    const result = await provider.moveMessage(ref, 'archive');
    expect(result.sourceFolder).toBe('INBOX');
    expect(result.destinationFolder).toBe('Archive');
    expect(result.verified).toBe(true);
    expect(result.destinationUid).not.toBeNull();
    expect(imap.moveCalls).toHaveLength(1);

    const decoded = decodeMessageRef(result.messageId, 'imap1');
    expect(decoded.folder).toBe('Archive');
    expect(decoded.uid).toBe(result.destinationUid);

    await imap.openMailbox('INBOX');
    const remaining = await imap.fetchMessages([10]);
    expect(remaining).toHaveLength(0);

    await expectRejects(
      provider.getMessage(ref, { includeHtml: false, maxBodyChars: 100 }),
      'MESSAGE_NOT_FOUND',
    );
  });

  it('moves a message to a trash folder matched by well-known name', async () => {
    const { provider } = makeProvider();
    const ref = encodeMessageRef('imap1', 'INBOX', '777', 11);

    const result = await provider.moveMessage(ref, 'trash');
    expect(result.destinationFolder).toBe('Trash');
    expect(result.verified).toBe(true);

    await expectRejects(
      provider.getMessage(ref, { includeHtml: false, maxBodyChars: 100 }),
      'MESSAGE_NOT_FOUND',
    );
  });

  it('falls back to the original reference when the destination UID cannot be found', async () => {
    const imap = new FakeImapTransport([
      {
        path: 'INBOX',
        uidValidity: '777',
        messages: [
          {
            uid: 10,
            source: buildRawEmail({ subject: 'No message id', messageId: null, text: 'Body.' }),
          },
        ],
      },
      { path: 'Archive', uidValidity: '888', specialUse: '\\Archive', messages: [] },
    ]);
    const { provider } = makeProvider(imap);
    const ref = encodeMessageRef('imap1', 'INBOX', '777', 10);

    const result = await provider.moveMessage(ref, 'archive');
    expect(result.verified).toBe(true);
    expect(result.destinationUid).toBeNull();
    expect(result.messageId).toBe(ref);
  });

  it('throws FOLDER_NOT_FOUND when no archive or trash folder exists', async () => {
    const imap = new FakeImapTransport([
      {
        path: 'INBOX',
        uidValidity: '777',
        messages: [{ uid: 10, source: buildRawEmail({ messageId: '<solo@vendor.example>' }) }],
      },
    ]);
    const { provider } = makeProvider(imap);
    const ref = encodeMessageRef('imap1', 'INBOX', '777', 10);

    await expectRejects(provider.moveMessage(ref, 'archive'), 'FOLDER_NOT_FOUND');
    await expectRejects(provider.moveMessage(ref, 'trash'), 'FOLDER_NOT_FOUND');
  });

  it('retrieves attachment content by index', async () => {
    const { provider } = makeProvider();
    const ref = encodeMessageRef('imap1', 'INBOX', '777', 10);

    const attachment = await provider.getAttachment(ref, { index: 0 });
    expect(attachment.filename).toBe('data.txt');
    expect(attachment.contentType).toBe('text/plain');
    expect(attachment.contentId).toBeNull();
    expect(Buffer.from(attachment.contentBase64, 'base64').toString('utf8')).toBe('attachment-bytes');

    await expectRejects(provider.getAttachment(ref, { index: 3 }), 'ATTACHMENT_NOT_FOUND');
  });

  it('includes the raw header block only when requested', async () => {
    const { provider } = makeProvider();
    const ref = encodeMessageRef('imap1', 'INBOX', '777', 10);

    const withHeaders = await provider.getMessage(ref, {
      includeHtml: false,
      maxBodyChars: 1000,
      includeHeaders: true,
    });
    expect(withHeaders.headers).toContain('Subject:');
    expect(withHeaders.headers).toContain('Message-ID: <moveme@vendor.example>');
    expect(withHeaders.headers).not.toContain('Body for mailbox ops.');

    const withoutHeaders = await provider.getMessage(ref, { includeHtml: false, maxBodyChars: 1000 });
    expect(withoutHeaders.headers).toBeUndefined();
  });

  it('rejects stale UIDVALIDITY for flag, move, and attachment operations', async () => {
    const imap = opsTransport();
    const { provider } = makeProvider(imap);
    imap.setUidValidity('INBOX', '999');
    const ref = encodeMessageRef('imap1', 'INBOX', '777', 10);

    await expectRejects(provider.setMessageFlag(ref, 'mark_read'), 'MESSAGE_STALE');
    await expectRejects(provider.moveMessage(ref, 'archive'), 'MESSAGE_STALE');
    await expectRejects(provider.getAttachment(ref, { index: 0 }), 'MESSAGE_STALE');
  });
});

// ---------------------------------------------------------------------------
// MockEmailProvider mailbox operations
// ---------------------------------------------------------------------------

function mockAccount(): ResolvedAccountConfig {
  return {
    id: 'mock-a',
    label: 'Mock A',
    email: 'mock@example.com',
    provider: 'mock',
    preset: null,
    username: 'mock@example.com',
    password: null,
    imap: null,
    smtp: null,
    enabled: true,
    sendEnabled: true,
    mockFixture: null,
    verificationStatus: 'not-applicable',
  };
}

describe('MockEmailProvider mailbox operations', () => {
  function makeProvider(): MockEmailProvider {
    return new MockEmailProvider({
      config: mockAccount(),
      seed: {
        folders: ['INBOX', 'archive'],
        messages: [
          {
            uid: 1,
            folder: 'INBOX',
            subject: 'Mock flag me',
            from: 'Alice Sender <alice@example.com>',
            to: ['bob@example.com'],
            date: '2026-11-04T10:00:00.000Z',
            text: 'hello mock',
            messageId: '<mock-1@example.com>',
            unread: true,
            attachments: [
              {
                filename: 'report.pdf',
                contentType: 'application/pdf',
                size: 9,
                disposition: 'attachment',
                contentId: null,
                content: 'PDF-BYTES',
              },
            ],
          },
          {
            uid: 2,
            folder: 'INBOX',
            subject: 'Mock no attachments',
            from: 'carol@example.com',
            to: ['bob@example.com'],
            date: '2026-11-04T09:00:00.000Z',
            text: 'plain mock body',
          },
        ],
      },
    });
  }

  it('reports attachment and flag capabilities', () => {
    const provider = makeProvider();
    const capabilities = provider.capabilities();
    expect(capabilities.attachments).toBe(true);
    expect(capabilities.flags).toBe(true);
  });

  it('marks read, unread, star, and unstar in memory', async () => {
    const provider = makeProvider();
    const ref = encodeMessageRef('mock1', 'INBOX', '1', 1);

    const read = await provider.setMessageFlag(ref, 'mark_read');
    expect(read.flags).toEqual(['\\Seen']);
    expect(read.unread).toBe(false);

    const unread = await provider.setMessageFlag(ref, 'mark_unread');
    expect(unread.flags).toEqual([]);
    expect(unread.unread).toBe(true);

    const star = await provider.setMessageFlag(ref, 'star');
    expect(star.flags).toEqual(['\\Flagged']);
    expect(star.unread).toBe(true);

    const unstar = await provider.setMessageFlag(ref, 'unstar');
    expect(unstar.flags).toEqual([]);

    const detail = await provider.getMessage(ref, { includeHtml: false, maxBodyChars: 100 });
    expect(detail.unread).toBe(true);
  });

  it('moves a message to the archive folder and removes it from the source', async () => {
    const provider = makeProvider();
    const ref = encodeMessageRef('mock1', 'INBOX', '1', 1);

    const result = await provider.moveMessage(ref, 'archive');
    expect(result.sourceFolder).toBe('INBOX');
    expect(result.destinationFolder).toBe('archive');
    expect(result.verified).toBe(true);
    expect(result.destinationUid).toBe(1);

    const decoded = decodeMessageRef(result.messageId, 'mock1');
    expect(decoded.folder).toBe('archive');
    expect(decoded.uid).toBe(1);

    const inbox = await provider.listMessages({ folder: 'INBOX', limit: 10 });
    expect(inbox.items.map((message) => message.uid)).toEqual([2]);

    const moved = await provider.getMessage(result.messageId, { includeHtml: false, maxBodyChars: 100 });
    expect(moved.subject).toBe('Mock flag me');
  });

  it('throws FOLDER_NOT_FOUND when moving to a missing folder', async () => {
    const provider = makeProvider();
    const ref = encodeMessageRef('mock1', 'INBOX', '1', 2);
    await expectRejects(provider.moveMessage(ref, 'MissingFolder'), 'FOLDER_NOT_FOUND');
  });

  it('returns fixture attachment content by index or contentId', async () => {
    const provider = new MockEmailProvider({
      config: mockAccount(),
      seed: {
        folders: ['INBOX'],
        messages: [
          {
            uid: 5,
            folder: 'INBOX',
            subject: 'Inline image',
            from: 'dora@example.com',
            to: ['bob@example.com'],
            date: '2026-11-04T08:00:00.000Z',
            text: 'with image',
            attachments: [
              {
                filename: 'logo.png',
                contentType: 'image/png',
                size: 10,
                disposition: 'inline',
                contentId: 'img1@example.com',
                content: 'PNG-BYTES-',
              },
            ],
          },
        ],
      },
    });
    const ref = encodeMessageRef('mock1', 'INBOX', '1', 5);

    const byIndex = await provider.getAttachment(ref, { index: 0 });
    expect(byIndex.filename).toBe('logo.png');
    expect(Buffer.from(byIndex.contentBase64, 'base64').toString('utf8')).toBe('PNG-BYTES-');

    const byContentId = await provider.getAttachment(ref, { contentId: '<img1@example.com>' });
    expect(byContentId.contentId).toBe('img1@example.com');
    expect(byContentId.size).toBe(10);

    await expectRejects(provider.getAttachment(ref, { index: 2 }), 'ATTACHMENT_NOT_FOUND');
  });

  it('throws ATTACHMENT_NOT_FOUND when the message has no attachments', async () => {
    const provider = makeProvider();
    const ref = encodeMessageRef('mock1', 'INBOX', '1', 2);
    await expectRejects(provider.getAttachment(ref, { index: 0 }), 'ATTACHMENT_NOT_FOUND');
  });

  it('throws INVALID_ARGUMENT when the attachment selector is empty', async () => {
    const provider = makeProvider();
    const ref = encodeMessageRef('mock1', 'INBOX', '1', 2);
    await expectRejects(provider.getAttachment(ref, {}), 'INVALID_ARGUMENT');
  });
});
