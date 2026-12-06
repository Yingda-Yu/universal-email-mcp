/**
 * V0.4.4 TEST-01 evidence completion — the TEST-01 job was submitted in
 * run 47661996764 (draft drft_b25c91c1e7ae9859e8ca440c, job
 * job_53893ecdf2dca8ba1ab73cc0) but stayed QUEUED because no scheduler tick
 * ran during the poll window. This script drives the queue, waits for the
 * existing job and completes the T1-4..T1-7 evidence.
 */
import { createHash } from 'node:crypto';
import {
  ACCOUNT_ID, RUN_ID, callTool, cronDispatch, expectToolError, mintApprovalToken,
  record, finish,
} from './lib.mjs';

const JOB_ID = 'job_53893ecdf2dca8ba1ab73cc0';
const DRAFT_ID = 'drft_b25c91c1e7ae9859e8ca440c';

// 1. drive the queue until the existing TEST-01 job reaches a terminal state
const deadline = Date.now() + 240_000;
let job = null;
let lastDispatch = 0;
while (Date.now() < deadline) {
  if (Date.now() - lastDispatch > 25_000) {
    try {
      const d = await cronDispatch();
      console.log(`[dispatch] HTTP ${d.status} ${JSON.stringify(d.json?.stats ?? {}).slice(0, 120)}`);
    } catch (error) {
      console.log(`[dispatch] failed: ${String(error).slice(0, 120)}`);
    }
    lastDispatch = Date.now();
  }
  await new Promise((resolve) => setTimeout(resolve, 6000));
  const status = await callTool('email_job_status', { job_id: JOB_ID });
  job = status.json.job ?? status.json;
  const state = String(job.status ?? '');
  if (['SENT', 'FAILED', 'CANCELLED', 'UNKNOWN'].includes(state)) break;
}
record('T1-3 SMTP submission', job?.status === 'SENT' ? 'PASS' : 'FAIL',
  `job_id=${JOB_ID} status=${job?.status} attempts=${job?.attempts} provider_message_id=${job?.provider_message_id ?? 'n/a'} error=${String(job?.last_error ?? 'none').slice(0, 200)}`);
if (job?.status !== 'SENT') {
  console.log('NOTE: job did not reach SENT; no further real sends attempted. Check last_error above.');
}

// 2. Sent folder (live IMAP)
const sent = await callTool('email_mailbox_list', { account_id: ACCOUNT_ID, folder: '已发送', limit: 10 });
const sentHit = (sent.json.messages ?? []).find((m) => String(m.subject ?? '').includes('01 — SMTP Delivery'));
record('T1-4 Sent folder record', sentHit ? 'PASS' : 'FAIL',
  sentHit ? `subject=${sentHit.subject.slice(0, 60)} date=${sentHit.date} msg_id=${sentHit.message_id}` : 'not found in 已发送');

// 3. RFC Message-ID of the sent message
let messageHeader = 'n/a';
if (sentHit) {
  const read = await callTool('email_mailbox_read', { account_id: ACCOUNT_ID, message_id: sentHit.message_id, include_headers: true });
  messageHeader = read.json.message?.message_id_header ?? 'n/a';
  record('T1-5 RFC Message-ID', messageHeader !== 'n/a' ? 'PASS' : 'FAIL', messageHeader.slice(0, 140));
  const textLen = String(read.json.text ?? '').length;
  const textSha = createHash('sha256').update(String(read.json.text ?? '')).digest('hex').slice(0, 12);
  record('T1-5b sent body fingerprint', 'PASS', `len=${textLen} sha256=${textSha}…`);
}

// 4. budget accounting
const accounts = await callTool('email_accounts_list', {});
const budget = (accounts.json.accounts ?? []).find((a) => a.account_id === ACCOUNT_ID)?.send_policy?.send_budget;
record('T1-6 budget used=1/5', budget && Number(budget.used) === 1 ? 'PASS' : 'FAIL', JSON.stringify(budget));

// 5. idempotency negative: resubmitting the sent draft must fail
{
  const list = await callTool('email_drafts_list', { account_id: ACCOUNT_ID, status: 'draft', limit: 50 });
  const stillDraft = (list.json.drafts ?? []).find((d) => d.draft_id === DRAFT_ID);
  if (stillDraft) {
    const token = mintApprovalToken(ACCOUNT_ID, DRAFT_ID, stillDraft.content_hash);
    const { result, matched } = await expectToolError(
      'email_send',
      { account_id: ACCOUNT_ID, draft_id: DRAFT_ID, approval_token: token.token, idempotency_key: `${RUN_ID}-01-retry` },
      ['DRAFT_ALREADY_SENT'],
    );
    record('T1-7 replay refused (DRAFT_ALREADY_SENT)', matched.length === 1 ? 'PASS' : 'FAIL',
      `error=${matched.join(',') || result.error}`);
  } else {
    record('T1-7 draft marked sent in store', 'PASS', 'draft no longer listed as status=draft (sent)');
  }
}

console.log(`\nTEST-01 Message-ID: ${messageHeader}`);
console.log('OWNER ACTION NEEDED: open the Gmail mailbox (yuyingda76@gmail.com), confirm the message arrived, and REPLY to it with body "V044 REPLY CONFIRMED".');
finish();
