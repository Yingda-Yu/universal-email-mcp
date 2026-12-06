/**
 * V0.4.4 TEST-02 — reply loop after the Owner replied from the authorized
 * Gmail mailbox. Locates the reply via live IMAP, verifies threading headers,
 * sends the engine's reply through the same approval pipeline.
 */
import {
  ACCOUNT_ID, RUN_ID, callTool, sendAndWait, mintApprovalToken,
  record, maskAddress, finish,
} from './lib.mjs';

// 1. locate the owner's reply (search INBOX for the confirmation marker)
const search = await callTool('email_mailbox_search', {
  account_id: ACCOUNT_ID,
  query: 'V044 REPLY CONFIRMED',
  folder: 'INBOX',
  limit: 10,
});
const hits = (search.json.messages ?? []).filter((m) => String(m.from?.[0]?.address ?? '').includes('gmail.com'));
record('T2-1 owner reply found in INBOX', hits.length > 0 ? 'PASS' : 'FAIL',
  hits.map((m) => `subject=${m.subject} date=${m.date} from=${maskAddress(m.from?.[0]?.address)}`).join(' ; ').slice(0, 250) || 'none');
if (hits.length === 0) {
  record('T2 aborted', 'FAIL', 'no "V044 REPLY CONFIRMED" reply found — ask the Owner to reply to TEST-01 first');
  process.exit(1);
}
const reply = hits[0];

// 2. read full reply + headers: Message-ID / In-Reply-To / References
const read = await callTool('email_mailbox_read', {
  account_id: ACCOUNT_ID,
  message_id: reply.message_id,
  include_headers: true,
});
const detail = read.json.message ?? {};
const ownerMessageId = detail.message_id_header ?? null;
const inReplyTo = detail.in_reply_to ?? null;
const references = detail.references ?? [];
const bodyLen = String(detail.text ?? '').length;
record('T2-2 reply headers', ownerMessageId ? 'PASS' : 'FAIL',
  `message_id=${ownerMessageId} in_reply_to=${String(inReplyTo).slice(0, 60)} references=${references.length} body_len=${bodyLen}`);
record('T2-3 threading linkage', inReplyTo && String(inReplyTo).length > 0 ? 'PASS' : 'WARN',
  inReplyTo ? `reply references our TEST-01 Message-ID` : 'no In-Reply-To (Owner client did not thread); References fallback below');

// 3. prepare the engine reply draft from the LIVE message (In-Reply-To/References set by mailboxReplyDraft)
const prepared = await callTool('email_mailbox_reply', {
  account_id: ACCOUNT_ID,
  message_id: reply.message_id,
  text: [
    'Your reply has been successfully received and processed by Universal Email MCP V0.4.4.',
    '',
    'This confirms the inbound and outbound email workflow.',
    '',
    'Thank you.',
    '',
    'Spartina Technology',
    `Universal Email MCP V0.4.4 — run ${RUN_ID}`,
  ].join('\n'),
});
const draftId = prepared.json.draft?.draft_id ?? prepared.json.draft_id;
record('T2-4 reply draft prepared', draftId ? 'PASS' : 'FAIL', `draft_id=${draftId}`);

// 4. mint + send
const list = await callTool('email_drafts_list', { account_id: ACCOUNT_ID, status: 'draft', limit: 10 });
const stored = (list.json.drafts ?? []).find((d) => d.draft_id === draftId);
const { token } = mintApprovalToken(ACCOUNT_ID, draftId, stored.content_hash);
const { jobId, job } = await sendAndWait(ACCOUNT_ID, draftId, token, `${RUN_ID}-02`);
record('T2-5 engine reply sent', job?.status === 'SENT' ? 'PASS' : 'FAIL',
  `job_id=${jobId} status=${job?.status} provider_message_id=${job?.provider_message_id ?? 'n/a'}`);

// 5. Sent folder record
const sent = await callTool('email_mailbox_list', { account_id: ACCOUNT_ID, folder: '已发送', limit: 5 });
const sentHit = (sent.json.messages ?? []).find((m) => String(m.subject ?? '').startsWith('Re:'));
record('T2-6 Sent folder record', sentHit ? 'PASS' : 'FAIL',
  sentHit ? `subject=${sentHit.subject.slice(0, 50)} date=${sentHit.date}` : 'not found');

finish();
