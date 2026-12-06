/**
 * V0.4.4 TEST-04 — attachment integrity: build the designated test file,
 * send it as a real MIME attachment, then download it back from the live
 * Sent folder via email_attachment_get and compare SHA256.
 */
import { createHash } from 'node:crypto';
import {
  ACCOUNT_ID, RUN_ID, callTool, sendAndWait, mintApprovalToken, record, finish,
} from './lib.mjs';

const FILENAME = 'universal-email-mcp-v044-test.txt';
const CONTENT = [
  'Universal Email MCP V0.4.4',
  'Authorized attachment integrity test.',
  'Spartina Technology.',
  `run=${RUN_ID}`,
  `generated_at=${new Date().toISOString()}`,
].join('\n') + '\n';
const base64 = Buffer.from(CONTENT, 'utf8').toString('base64');
const shaBefore = createHash('sha256').update(CONTENT, 'utf8').digest('hex');
record('T4-1 test attachment built', 'PASS', `filename=${FILENAME} raw_bytes=${Buffer.byteLength(CONTENT)} sha256=${shaBefore.slice(0, 16)}…`);

const SUBJECT = `[Universal Email MCP V0.4.4 TEST] 04 — Attachment Integrity (${RUN_ID})`;

// 1. create draft WITH attachment
const created = await callTool('email_draft_create', {
  account_id: ACCOUNT_ID,
  to: ['yuyingda76@gmail.com'],
  subject: SUBJECT,
  text: `Authorized attachment integrity test (run ${RUN_ID}). The attached ${FILENAME} must survive the round trip byte-exact.`,
  attachments: [{ filename: FILENAME, content_type: 'text/plain', content_base64: base64 }],
});
const draftId = created.json.draft.draft_id;
record('T4-2 draft with attachment created', 'PASS', `draft_id=${draftId} content_hash=${created.json.draft.content_hash.slice(0, 16)}…`);

// 2. mint + send
const { token } = mintApprovalToken(ACCOUNT_ID, draftId, created.json.draft.content_hash);
const { jobId, job } = await sendAndWait(ACCOUNT_ID, draftId, token, `${RUN_ID}-04`);
record('T4-3 attachment mail submitted', job?.status === 'SENT' ? 'PASS' : 'FAIL',
  `job_id=${jobId} status=${job?.status} provider_message_id=${job?.provider_message_id ?? 'n/a'}`);

// 3. locate in 已发送 and read attachment metadata
const sent = await callTool('email_mailbox_list', { account_id: ACCOUNT_ID, folder: '已发送', limit: 5 });
const sentMsg = (sent.json.messages ?? []).find((m) => String(m.subject ?? '').includes('04 — Attachment Integrity'));
record('T4-4 Sent folder record', sentMsg ? 'PASS' : 'FAIL', sentMsg ? `msg_id=${sentMsg.message_id} has_attachments=${sentMsg.has_attachments}` : 'not found');
if (!sentMsg) process.exit(1);

const read = await callTool('email_mailbox_read', { account_id: ACCOUNT_ID, message_id: sentMsg.message_id });
const atts = (read.json.message ?? {}).attachments ?? [];
const att = atts.find((a) => String(a.filename ?? '').includes('v044-test')) ?? atts[0];
record('T4-5 attachment metadata', att ? 'PASS' : 'FAIL',
  att ? `filename=${att.filename} content_type=${att.content_type ?? att.contentType} size=${att.size ?? att.bytes ?? 'n/a'}` : `attachments=${atts.length}`);

// 4. download via MCP and compare SHA256
const got = await callTool('email_attachment_get', { account_id: ACCOUNT_ID, message_id: sentMsg.message_id, index: 0 });
const returnedBase64 = got.json.attachment?.content_base64 ?? got.json.content_base64 ?? null;
if (!returnedBase64) {
  record('T4-6 attachment download', 'FAIL', `no base64 content in response: ${got.text.slice(0, 200)}`);
} else {
  const decoded = Buffer.from(returnedBase64, 'base64');
  const shaAfter = createHash('sha256').update(decoded).digest('hex');
  const meta = got.json.attachment?.filename ?? '?';
  record('T4-6 round-trip SHA256 match', shaAfter === shaBefore ? 'PASS' : 'FAIL',
    `decoded_bytes=${decoded.length} sha256=${shaAfter.slice(0, 16)}… filename=${meta}`);
}

const accounts = await callTool('email_accounts_list', {});
const budget = (accounts.json.accounts ?? []).find((a) => a.account_id === ACCOUNT_ID)?.send_policy?.send_budget;
record('T4-7 budget accounting (3 submissions expected)', budget && Number(budget.used) === 3 ? 'PASS' : 'FAIL', JSON.stringify(budget));

console.log('\nOWNER ACTION NEEDED (optional): from Gmail, reply to the TEST-04 mail ATTACHING the same file back, to complete the inbound attachment verification.');
finish();
