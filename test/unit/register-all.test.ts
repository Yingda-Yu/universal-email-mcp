import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

import { createEngineDatabase } from '../../src/engine/store-factory.js';
import { AccountRegistry } from '../../src/engine/registry.js';
import { mintApprovalToken } from '../../src/engine/approval-token.js';
import { GrantService } from '../../src/engine/grants.js';
import { JobQueue } from '../../src/engine/jobs.js';
import { EventService } from '../../src/engine/events.js';
import { EngineCore } from '../../src/engine/core.js';
import type { EmailStore } from '../../src/engine/db.js';
import { ApprovalService } from '../../src/core/approval.js';
import { DraftStore } from '../../src/core/draft-store.js';
import { SendPolicy } from '../../src/core/policy.js';
import { silentLogger } from '../../src/core/logger.js';
import type { MockAccountSeed } from '../../src/providers/mock/mock-provider.js';
import { registerAllTools } from '../../src/tools/register-all.js';

/**
 * P0-01/P0-02 — unified Remote MCP tool registration + provider-direct
 * mailbox operations. All provider-direct tools go through the account's
 * LIVE provider (mock here) and are verified against provider state.
 */

let dataDir: string;

beforeAll(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'email-register-all-test-'));
});

afterAll(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

const SEED: MockAccountSeed = {
  folders: ['INBOX', 'Archive', 'Trash'],
  messages: [
    {
      uid: 1,
      folder: 'INBOX',
      subject: 'Quote request for seaweed extract',
      from: 'buyer@example.com',
      to: ['agent@example.com'],
      date: '2026-12-01T08:00:00Z',
      text: 'Please send your best price for 1 ton.',
      messageId: 'quote-1@example.com',
      unread: true,
      attachments: [
        { filename: 'spec.pdf', contentType: 'application/pdf', size: 4, disposition: 'attachment', contentId: null, content: 'SPEC' },
      ],
    },
    {
      uid: 2,
      folder: 'INBOX',
      subject: 'Re: previous catalog',
      from: 'other@example.com',
      to: ['agent@example.com'],
      cc: ['cc@example.com'],
      date: '2026-12-02T09:00:00Z',
      text: 'Thanks, got the catalog.',
      messageId: 'reply-2@example.com',
      unread: false,
    },
  ],
};

interface Fixture {
  core: EngineCore;
  db: EmailStore;
  registry: AccountRegistry;
}

async function makeCore(name: string, draftsDir?: string): Promise<Fixture> {
  const db = await createEngineDatabase({ url: join(dataDir, `${name}.db`), logger: silentLogger() });
  const logger = silentLogger();
  const storeDir = draftsDir ?? join(dataDir, name);
  const registry = new AccountRegistry(db, logger);
  registry.setProviderOptions({ mockSeeds: { 'register-all-fixture': SEED } });
  const grants = new GrantService(db);
  const jobs = new JobQueue(db, grants);
  const events = new EventService(db);
  const core = new EngineCore({
    db,
    registry,
    grants,
    jobs,
    events,
    sync: null,
    reports: null,
    drafts: new DraftStore({ dataDir: storeDir }),
    approvals: new ApprovalService({ dataDir: storeDir, logger }),
    policy: SendPolicy.fromEnv({}),
    logger,
  });
  await core.accountUpsert({
    account_id: 't1',
    provider: 'mock',
    email: 'agent@example.com',
    mock_fixture: 'register-all-fixture',
    status: 'active',
  });
  return { core, db, registry };
}

const ENGINE_TOOL_NAMES = [
  'email_accounts_list', 'email_account_health', 'email_search', 'email_read',
  'email_thread_get', 'email_draft_create', 'email_reply', 'email_send',
  'email_job_create', 'email_job_status', 'email_job_cancel', 'email_inbox_sync',
  'email_reply_classify', 'email_daily_report', 'email_system_health',
];

const MAILBOX_TOOL_NAMES = [
  'email_folders_list', 'email_mailbox_list', 'email_mailbox_search',
  'email_mailbox_read', 'email_mailbox_thread', 'email_flag_set',
  'email_message_move', 'email_attachment_get', 'email_mailbox_reply',
  'email_mailbox_forward', 'email_draft_update', 'email_drafts_list',
];

describe('registerAllTools over MCP protocol', () => {
  it('tools/list exposes the unified set with no duplicate names and required account_id', async () => {
    const { core } = await makeCore('mcp-list.db');
    const server = new McpServer({ name: 'test', version: '0.0.0' });
    registerAllTools(server, core, silentLogger());
    const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: 'test-client', version: '0.0.0' });
    await client.connect(clientTransport);

    const tools = await client.listTools();
    const names = tools.tools.map((tool) => tool.name);
    expect(new Set(names).size).toBe(names.length);
    for (const expected of [...ENGINE_TOOL_NAMES, ...MAILBOX_TOOL_NAMES]) {
      expect(names).toContain(expected);
    }
    // Every provider-direct mailbox tool requires account_id explicitly.
    for (const name of MAILBOX_TOOL_NAMES) {
      const tool = tools.tools.find((entry) => entry.name === name);
      expect(tool?.inputSchema).toBeDefined();
      const properties = (tool?.inputSchema as { properties?: Record<string, unknown> }).properties ?? {};
      expect(properties.account_id, `${name} must expose account_id`).toBeDefined();
    }
    await client.close();
    await server.close();
  });

  it('tools/call email_folders_list reaches the live provider', async () => {
    const { core, db } = await makeCore('mcp-call.db');
    const server = new McpServer({ name: 'test', version: '0.0.0' });
    registerAllTools(server, core, silentLogger());
    const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: 'test-client', version: '0.0.0' });
    await client.connect(clientTransport);

    const result = await client.callTool({ name: 'email_folders_list', arguments: { account_id: 't1' } });
    expect(result.isError).toBeFalsy();
    const payload = JSON.parse((result.content as Array<{ type: string; text: string }>)[0]!.text) as {
      folders: Array<{ path: string }>;
    };
    expect(payload.folders.map((folder) => folder.path)).toEqual(expect.arrayContaining(['INBOX', 'Archive']));

    const list = await client.callTool({ name: 'email_mailbox_list', arguments: { account_id: 't1', folder: 'INBOX', unread_only: true } });
    const listPayload = JSON.parse((list.content as Array<{ type: string; text: string }>)[0]!.text) as {
      messages: Array<{ message_id: string; unread: boolean }>;
    };
    expect(listPayload.messages).toHaveLength(1);
    expect(listPayload.messages[0]!.unread).toBe(true);
    expect(listPayload.messages[0]!.message_id).toMatch(/^mock1\./);
    await client.close();
    await server.close();
    db.close();
  });
});

describe('provider-direct mailbox operations (core level)', () => {
  it('folders, list, search, read with headers and html gating', async () => {
    const { core, db } = await makeCore('read.db');

    const folders = await core.mailboxFolders('t1');
    expect(folders.account_id).toBe('t1');
    expect((folders.capabilities as { flags: boolean }).flags).toBe(true);

    const listed = await core.mailboxList('t1', { folder: 'INBOX' });
    expect(listed.returned).toBe(2);
    const messages = listed.messages as Array<{ message_id: string; subject: string }>;
    const messageId = messages.find((message) => message.subject.includes('Quote request'))!.message_id;

    const searched = await core.mailboxSearch('t1', { query: 'seaweed' });
    expect(searched.returned).toBe(1);

    const read = await core.mailboxRead('t1', { message_id: messageId });
    const readMessage = read.message as Record<string, unknown>;
    expect(readMessage.text).toContain('best price');
    expect(readMessage.html).toBeNull();
    expect(readMessage.headers).toBeUndefined();

    const readHeaders = await core.mailboxRead('t1', { message_id: messageId, include_headers: true });
    expect((readHeaders.message as Record<string, unknown>).headers).toContain('Message-ID');

    await expect(core.mailboxRead('other', { message_id: messageId })).rejects.toThrow();
    db.close();
  });

  it('flag set, move to archive, attachment fetch verified against provider state', async () => {
    const { core, db } = await makeCore('ops.db');

    const list = await core.mailboxList('t1', { folder: 'INBOX', unread_only: true });
    const messageId = String((list.messages as Array<Record<string, unknown>>)[0]!.message_id);

    const flagged = await core.mailboxFlag('t1', { message_id: messageId, action: 'mark_read' });
    expect((flagged.result as { unread: boolean }).unread).toBe(false);
    const afterFlag = await core.mailboxList('t1', { folder: 'INBOX', unread_only: true });
    expect(afterFlag.returned).toBe(0);

    const starred = await core.mailboxFlag('t1', { message_id: messageId, action: 'star' });
    expect((starred.result as { flags: string[] }).flags).toContain('\\Flagged');

    const moved = await core.mailboxMove('t1', { message_id: messageId, destination: 'archive' });
    const moveResult = moved.result as { message_id?: string; destination_folder: string; verified: boolean };
    expect(moveResult.destination_folder).toBe('Archive');
    expect(moveResult.verified).toBe(true);
    const archiveList = await core.mailboxList('t1', { folder: 'Archive' });
    expect(archiveList.returned).toBe(1);

    // Attachment on the moved message: use the re-encoded reference from the move result.
    const movedRef = String(moveResult.message_id ?? messageId);
    const attachment = await core.mailboxAttachment('t1', { message_id: movedRef, index: 0 });
    const attachmentPayload = attachment.attachment as { filename: string; content_base64: string };
    expect(attachmentPayload.filename).toBe('spec.pdf');
    expect(Buffer.from(attachmentPayload.content_base64, 'base64').toString('utf8')).toBe('SPEC');

    await expect(core.mailboxAttachment('t1', { message_id: movedRef, index: 5 })).rejects.toMatchObject({
      code: 'ATTACHMENT_NOT_FOUND',
    });
    db.close();
  });

  it('reply draft: Re: headers, reply_all cc, references', async () => {
    const { core, db } = await makeCore('reply.db');
    const list = await core.mailboxList('t1', { folder: 'INBOX' });
    const messages = list.messages as Array<{ message_id: string; subject: string }>;
    const target = messages.find((message) => message.subject.includes('previous catalog'))!;

    const reply = await core.mailboxReplyDraft('t1', { message_id: target.message_id, text: 'Thanks!', reply_all: true });
    expect(reply.sent).toBe(false);
    const draft = reply.draft as { draft_id: string; subject: string; to: Array<{ address: string }>; cc: Array<{ address: string }> };
    expect(draft.subject).toMatch(/^Re:/i);
    expect(draft.to[0]!.address).toBe('other@example.com');
    expect(draft.cc.map((entry) => entry.address)).toContain('cc@example.com');
    expect(draft.cc.map((entry) => entry.address)).not.toContain('agent@example.com');
    const replyMeta = reply.reply as { in_reply_to: string | null };
    expect(replyMeta.in_reply_to).toBe('<reply-2@example.com>');

    await expect(core.mailboxReplyDraft('t1', { message_id: target.message_id })).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });
    db.close();
  });

  it('forward draft with include_attachments carries attachment content', async () => {
    const { core, db } = await makeCore('forward.db');
    const list = await core.mailboxList('t1', { folder: 'INBOX' });
    const messages = list.messages as Array<{ message_id: string; subject: string }>;
    const quote = messages.find((message) => message.subject.includes('Quote request'))!;
    const messageId = quote.message_id;

    const forward = await core.mailboxForwardDraft('t1', {
      message_id: messageId,
      to: ['colleague@example.com'],
      text: 'FYI',
      include_attachments: true,
    });
    expect(forward.sent).toBe(false);
    const draft = forward.draft as { subject: string; to: Array<{ address: string }>; attachments: Array<{ filename: string; size: number }> };
    expect(draft.subject).toMatch(/^Fwd:/i);
    expect(draft.to[0]!.address).toBe('colleague@example.com');
    expect(draft.attachments).toHaveLength(1);
    expect(draft.attachments[0]!.filename).toBe('spec.pdf');
    db.close();
  });

  it('draft update recomputes hash; drafts_list lists by status; cross-instance visibility', async () => {
    const storeDir = join(dataDir, 'cross-store');
    const a = await makeCore('cross-a.db', storeDir);
    const list = await a.core.mailboxList('t1', { folder: 'INBOX' });
    const messageId = String((list.messages as Array<{ message_id: string }>)[0]!.message_id);
    const reply = await a.core.mailboxReplyDraft('t1', { message_id: messageId, text: 'draft body' });
    const draftId = (reply.draft as { draft_id: string }).draft_id;
    const originalHash = (reply.draft as { content_hash: string }).content_hash;

    // Instance B (separate core/db, SAME draft store dir) edits the draft.
    const b = await makeCore('cross-b.db', storeDir);
    const updated = await b.core.draftUpdate('t1', { draft_id: draftId, subject: 'Re: edited subject' });
    const updatedDraft = updated.draft as { subject: string; content_hash: string };
    expect(updatedDraft.subject).toBe('Re: edited subject');
    expect(updatedDraft.content_hash).not.toBe(originalHash);

    const listed = await b.core.draftsList('t1', { status: 'draft' });
    expect(listed.returned).toBe(1);

    a.db.close();
    b.db.close();
  });

  it('unknown account and unknown message fail cleanly', async () => {
    const { core, db } = await makeCore('errors.db');
    await expect(core.mailboxFolders('nope')).rejects.toThrow(/ACCOUNT_NOT_FOUND/);
    await expect(core.mailboxRead('t1', { message_id: 'imap1.aGVsbG8.1.99' })).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });
    db.close();
  });

  it('job rows persist draft_id so the worker can load drafts (regression)', async () => {
    const { core, db } = await makeCore('jobs-draft-id.db');
    const list = await core.mailboxList('t1', { folder: 'INBOX' });
    const reply = await core.mailboxReplyDraft('t1', {
      message_id: String((list.messages as Array<{ message_id: string }>)[0]!.message_id),
      text: 'body for draft-id regression',
    });
    const draftId = (reply.draft as { draft_id: string }).draft_id;
    const contentHash = (reply.draft as { content_hash: string }).content_hash;
    // Send gates: with the global switch off, submission must be rejected.
    await expect(
      core.jobSubmitDraft({ account_id: 't1', draft_id: draftId, approval_token: 'umat_1_2' }),
    ).rejects.toMatchObject({ code: 'SEND_DISABLED' });
    // With sending enabled, only a valid stateless HMAC minted over the exact
    // draft content hash passes; bogus tokens cannot queue a send job.
    const enabledCore = core as unknown as { policy: { globalSendEnabled: boolean } };
    enabledCore.policy.globalSendEnabled = true;
    process.env.APPROVAL_TOKEN_SECRET = 'regression-secret';
    try {
      await expect(
        core.jobSubmitDraft({ account_id: 't1', draft_id: draftId, approval_token: 'x'.repeat(24) }),
      ).rejects.toThrow(/APPROVAL_TOKEN_REJECTED/);
      const minted = mintApprovalToken('regression-secret', 't1', draftId, contentHash);
      await core.jobSubmitDraft({ account_id: 't1', draft_id: draftId, approval_token: minted.token });
      const claimed = await core.jobs.claimNext(new Date());
      expect(claimed).not.toBeNull();
      expect(claimed!.draftId).toBe(draftId);
    } finally {
      delete process.env.APPROVAL_TOKEN_SECRET;
      enabledCore.policy.globalSendEnabled = false;
    }
    db.close();
  });
});
