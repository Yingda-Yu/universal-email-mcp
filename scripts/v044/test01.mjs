/**
 * V0.4.4 TEST-01 — authorized plain-text send to the sole allowlisted test
 * recipient, full closed loop: draft → mint → send → job → SMTP → Sent
 * folder → Message-ID → budget accounting → idempotency negative.
 */
import {
  ACCOUNT_ID, RUN_ID, callTool, createApprovedDraft, sendAndWait, mintApprovalToken,
  expectToolError, record, finish,
} from './lib.mjs';

const TO_ALLOWED = 'yuyingda76@gmail.com';

const SUBJECT = `[Universal Email MCP V0.4.4 TEST] 01 — SMTP Delivery (${RUN_ID})`;
const BODY = [
  'Hello Yingda,',
  '',
  'This is an authorized end-to-end test of the Universal Email MCP system.',
  '',
  'The message was generated, approved and submitted through the deployed',
  'email engine using the NetEase enterprise mailbox.',
  '',
  'No response is required unless requested for the subsequent reply test.',
  '',
  'Spartina Technology',
  `Universal Email MCP V0.4.4 — run ${RUN_ID}`,
].join('\n');

// 1-2. create draft + confirm stored content hash
const { draftId, contentHash } = await createApprovedDraft({
  account_id: ACCOUNT_ID,
  to: [TO_ALLOWED],
  subject: SUBJECT,
  text: BODY,
});
record('T1-1 draft created', 'PASS', `draft_id=${draftId} content_hash=${contentHash.slice(0, 16)}…`);

// 3. mint approval token (human-side, out-of-band on the runner)
const { token, expiresAt } = mintApprovalToken(ACCOUNT_ID, draftId, contentHash);
record('T1-2 approval token minted', 'PASS', `expires=${new Date(expiresAt).toISOString()}`);

// 4-6. submit + poll to terminal state
const { jobId, job } = await sendAndWait(ACCOUNT_ID, draftId, token, `${RUN_ID}-01`);
record('T1-3 SMTP submission', job?.status === 'SENT' ? 'PASS' : 'FAIL',
  `job_id=${jobId} status=${job?.status} attempts=${job?.attempts} provider_message_id=${job?.provider_message_id ?? job?.payload?.provider_message_id ?? 'n/a'} error=${String(job?.last_error ?? 'none').slice(0, 200)}`);

// 7. verify Sent folder (live IMAP)
const sent = await callTool('email_mailbox_list', { account_id: ACCOUNT_ID, folder: '已发送', limit: 10 });
const sentHit = (sent.json.messages ?? []).find((m) => String(m.subject ?? '').includes('01 — SMTP Delivery'));
record('T1-4 Sent folder record', sentHit ? 'PASS' : 'FAIL',
  sentHit ? `subject=${sentHit.subject.slice(0, 50)} date=${sentHit.date} msg_id=${sentHit.message_id}` : 'not found in 已发送');

// 8. read back the sent message for its RFC Message-ID header
let messageHeader = 'n/a';
if (sentHit) {
  const read = await callTool('email_mailbox_read', { account_id: ACCOUNT_ID, message_id: sentHit.message_id, include_headers: true });
  messageHeader = (read.json.message?.message_id_header ?? 'n/a');
  record('T1-5 RFC Message-ID', messageHeader !== 'n/a' ? 'PASS' : 'FAIL', messageHeader.slice(0, 120));
}

// 9. budget accounting: exactly one submission consumed
const accounts = await callTool('email_accounts_list', {});
const budget = (accounts.json.accounts ?? []).find((a) => a.account_id === ACCOUNT_ID)?.send_policy?.send_budget;
record('T1-6 budget used=1/5', budget && Number(budget.used) === 1 ? 'PASS' : 'FAIL', JSON.stringify(budget));

// 10. idempotency negative: resubmitting the sent draft must fail (no new mail)
{
  const { mintApprovalToken: mint } = await import('./lib.mjs');
  const secondToken = mint(ACCOUNT_ID, draftId, contentHash);
  const { matched } = await expectToolError(
    'email_send',
    { account_id: ACCOUNT_ID, draft_id: draftId, approval_token: secondToken.token, idempotency_key: `${RUN_ID}-01-retry` },
    ['DRAFT_ALREADY_SENT'],
  );
  record('T1-7 replay refused (DRAFT_ALREADY_SENT)', matched.length === 1 ? 'PASS' : 'FAIL',
    `error=${matched.join(',') || 'no match'}`);
}

console.log(`\nTEST-01 Message-ID: ${messageHeader}`);
console.log('OWNER ACTION NEEDED: open the Gmail mailbox (yuyingda76@gmail.com), confirm the message arrived, and REPLY to it with body "V044 REPLY CONFIRMED".');
finish();
