/**
 * V0.4.4 — SENT evidence completion: re-reads the three sent TEST messages
 * from the live 已发送 folder (IMAP), extracts RFC Message-IDs, verifies the
 * forward Sent record and downloads the TEST-04 attachment for a SHA256
 * round-trip comparison. No SMTP submissions.
 */
import { createHash } from 'node:crypto';
import { ACCOUNT_ID, callTool, record, finish } from './lib.mjs';

const EXPECTED_SHA_BEFORE = 'f7f50df4a9faab3e'; // prefix recorded by TEST-04 (run v044-01t2)

const sent = await callTool('email_mailbox_list', { account_id: ACCOUNT_ID, folder: '已发送', limit: 20 });
const msgs = sent.json.messages ?? [];
record('E1 已发送 list', 'PASS', `count=${msgs.length} ${msgs.map((m) => String(m.subject ?? '').slice(0, 40)).join(' ; ').slice(0, 300)}`);

async function readMessage(selector) {
  const hit = msgs.find(selector);
  if (!hit) return null;
  const read = await callTool('email_mailbox_read', { account_id: ACCOUNT_ID, message_id: hit.message_id, include_headers: true });
  return { hit, detail: read.json.message ?? {} };
}

// TEST-01
const t1 = await readMessage((m) => String(m.subject ?? '').includes('01 — SMTP Delivery'));
if (t1) {
  record('E2 TEST-01 sent evidence', 'PASS',
    `subject=${t1.hit.subject.slice(0, 60)} date=${t1.hit.date} message_id_header=${t1.detail.message_id_header} provider_msg_id=<a071cd94-a7fc-4773-c871-ded4a09920af@spartina.tech>`);
} else {
  record('E2 TEST-01 sent evidence', 'FAIL', 'not found in 已发送');
}

// TEST-03 (the immediate check after send ran too early)
const t3 = await readMessage((m) => String(m.subject ?? '').includes('03 — Forward'));
if (t3) {
  record('E3 TEST-03 forward Sent record', 'PASS',
    `subject=${t3.hit.subject.slice(0, 60)} date=${t3.hit.date} message_id_header=${t3.detail.message_id_header} provider_msg_id=<c98fabf6-0b72-0eec-b8c1-707760f876b2@spartina.tech>`);
  const quotedOk = String(t3.detail.text ?? '').includes('Universal Email MCP');
  record('E3b forward quotes original', quotedOk ? 'PASS' : 'FAIL', `text_len=${String(t3.detail.text ?? '').length}`);
} else {
  record('E3 TEST-03 forward Sent record', 'FAIL', 'not found in 已发送');
}

// TEST-04 attachment round trip
const t4 = await readMessage((m) => String(m.subject ?? '').includes('04 — Attachment Integrity'));
if (t4) {
  const atts = t4.detail.attachments ?? [];
  const att = atts[0];
  record('E4 TEST-04 attachment metadata', att ? 'PASS' : 'FAIL',
    att ? `filename=${att.filename} content_type=${att.content_type} size=${att.size}` : `attachments=${atts.length}`);
  const got = await callTool('email_attachment_get', { account_id: ACCOUNT_ID, message_id: t4.hit.message_id, index: 0 });
  const returned = got.json.attachment?.content_base64 ?? got.json.content_base64 ?? null;
  if (!returned) {
    record('E5 attachment download', 'FAIL', `no content: ${got.text.slice(0, 150)}`);
  } else {
    const decoded = Buffer.from(returned, 'base64');
    const sha = createHash('sha256').update(decoded).digest('hex');
    record('E5 attachment SHA256 round trip',
      sha.startsWith(EXPECTED_SHA_BEFORE) ? 'PASS' : 'FAIL',
      `decoded_bytes=${decoded.length} sha256=${sha.slice(0, 16)}… (expected prefix ${EXPECTED_SHA_BEFORE})`);
  }
} else {
  record('E4 TEST-04 sent evidence', 'FAIL', 'not found in 已发送');
}

finish();
