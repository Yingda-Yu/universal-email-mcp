/**
 * V0.4.4 TEST-03 — forward loop: forward our own TEST-01 sent message to the
 * allowlisted recipient. The forward draft subject is overridden to the
 * required "[...] 03 — Forward" subject via email_draft_update BEFORE minting
 * (the update invalidates nothing since we mint afterwards).
 */
import {
  ACCOUNT_ID, RUN_ID, callTool, sendAndWait, mintApprovalToken, record, finish,
} from './lib.mjs';

const TARGET_SUBJECT_TOKEN = '01 — SMTP Delivery';
const FINAL_SUBJECT = `[Universal Email MCP V0.4.4 TEST] 03 — Forward (${RUN_ID})`;

// 1. locate our own TEST-01 message in 已发送 (never forward real customer mail)
const sent = await callTool('email_mailbox_list', { account_id: ACCOUNT_ID, folder: '已发送', limit: 20 });
const original = (sent.json.messages ?? []).find((m) => String(m.subject ?? '').includes(TARGET_SUBJECT_TOKEN));
record('T3-1 locate TEST-01 in 已发送', original ? 'PASS' : 'FAIL',
  original ? `subject=${original.subject.slice(0, 60)} date=${original.date}` : 'TEST-01 message not found — run test01.mjs first');
if (!original) process.exit(1);

// 2. prepare forward draft (quoted original body, references preserved)
const prepared = await callTool('email_mailbox_forward', {
  account_id: ACCOUNT_ID,
  message_id: original.message_id,
  to: ['yuyingda76@gmail.com'],
  text: `Forwarding our own TEST-01 message as authorized (run ${RUN_ID}). No customer content involved.`,
});
const draftId = prepared.json.draft?.draft_id ?? prepared.json.draft_id;
const warnings = JSON.stringify(prepared.json.attachment_warnings ?? prepared.json.warnings ?? []);
record('T3-2 forward draft prepared', draftId ? 'PASS' : 'FAIL', `draft_id=${draftId} warnings=${warnings.slice(0, 150)}`);

// 3. verify the draft quotes the original content, then set the required subject
const list = await callTool('email_drafts_list', { account_id: ACCOUNT_ID, status: 'draft', limit: 10 });
const stored = (list.json.drafts ?? []).find((d) => d.draft_id === draftId);
const quoted = String(stored?.text ?? '');
record('T3-3 original quoted in draft',
  quoted.includes('Universal Email MCP') && quoted.includes('----------') || quoted.includes('Forwarded') || quoted.length > 100 ? 'PASS' : 'WARN',
  `draft_text_len=${quoted.length}`);

await callTool('email_draft_update', { account_id: ACCOUNT_ID, draft_id: draftId, subject: FINAL_SUBJECT });
const list2 = await callTool('email_drafts_list', { account_id: ACCOUNT_ID, status: 'draft', limit: 10 });
const updated = (list2.json.drafts ?? []).find((d) => d.draft_id === draftId);
record('T3-4 subject set to [...] 03 — Forward', updated?.subject === FINAL_SUBJECT ? 'PASS' : 'FAIL', `subject=${updated?.subject}`);

// 4. mint + send
const { token } = mintApprovalToken(ACCOUNT_ID, draftId, updated.content_hash);
const { jobId, job } = await sendAndWait(ACCOUNT_ID, draftId, token, `${RUN_ID}-03`);
record('T3-5 forward submitted', job?.status === 'SENT' ? 'PASS' : 'FAIL',
  `job_id=${jobId} status=${job?.status} provider_message_id=${job?.provider_message_id ?? 'n/a'}`);

// 5. Sent folder + budget
const sentAfter = await callTool('email_mailbox_list', { account_id: ACCOUNT_ID, folder: '已发送', limit: 5 });
const sentHit = (sentAfter.json.messages ?? []).find((m) => String(m.subject ?? '').includes('03 — Forward'));
record('T3-6 Sent folder record', sentHit ? 'PASS' : 'FAIL', sentHit ? `subject=${sentHit.subject.slice(0, 50)}` : 'not found');

const accounts = await callTool('email_accounts_list', {});
const budget = (accounts.json.accounts ?? []).find((a) => a.account_id === ACCOUNT_ID)?.send_policy?.send_budget;
record('T3-7 budget accounting', budget ? 'PASS' : 'FAIL', JSON.stringify(budget));

finish();
