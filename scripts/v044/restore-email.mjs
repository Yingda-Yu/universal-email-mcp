/**
 * V0.4.4 P0-02 — restore the mailbox message that a V0.4.3 move test left in
 * 「已删除」. Identification evidence (run 47649596785, 2026-12-06T12:35Z):
 *   subject = 系统退信 / "The email is returned"
 *   from    = postmaster@qiye.163.com
 *   date    = 2026-12-03T18:32:03Z
 * The script only acts when EXACTLY ONE message in 已删除 matches this
 * identity — otherwise it aborts without touching anything.
 */
import { ACCOUNT_ID, callTool, record, finish } from './lib.mjs';

const EXPECT = {
  fromPart: 'postmaster',
  date: '2026-12-03',
  subjectTokens: ['系统退信', 'The email is returned'],
};

function matches(msg) {
  const subject = String(msg.subject ?? '');
  // from is an array of {name, address} in mailbox_list wire format; stringified match covers both shapes.
  const from = JSON.stringify(msg.from ?? msg.from_addr ?? '');
  const date = String(msg.date ?? msg.internal_date ?? '');
  const subjectHit = EXPECT.subjectTokens.some((token) => subject.includes(token));
  const fromHit = from.toLowerCase().includes(EXPECT.fromPart);
  const dateHit = date.startsWith(EXPECT.date);
  return subjectHit && fromHit && dateHit;
}

const trash = await callTool('email_mailbox_list', { account_id: ACCOUNT_ID, folder: '已删除', limit: 50 });
const trashMsgs = trash.json.messages ?? [];
const candidates = trashMsgs.filter(matches);
record('R1 identify candidate in 已删除', 'PASS',
  `trash_total=${trashMsgs.length} candidates=${candidates.length} ${candidates.map((m) => `${(m.subject ?? '').slice(0, 30)}|${m.date ?? ''}|${m.message_id ?? ''}`).join(' ; ').slice(0, 300)}`);

if (candidates.length === 0) {
  // Already restored? Verify it is back in INBOX.
  const inbox = await callTool('email_mailbox_list', { account_id: ACCOUNT_ID, folder: 'INBOX', limit: 50 });
  const restored = (inbox.json.messages ?? []).filter(matches);
  if (restored.length > 0) {
    record('R2 already restored', 'PASS',
      `INBOX contains the message: ${(restored[0].subject ?? '').slice(0, 40)} date=${restored[0].date} msg_id=${restored[0].message_id}`);
  } else {
    record('R2 message not found in 已删除 or INBOX', 'WARN', 'no action taken (no unambiguous candidate)');
  }
  finish();
}

if (candidates.length > 1) {
  record('R2 restore aborted', 'FAIL', `ambiguous candidates=${candidates.length} — refusing to guess`);
  process.exit(1);
}

const target = candidates[0];
const before = await callTool('email_mailbox_read', { account_id: ACCOUNT_ID, message_id: target.message_id });
record('R2 read before restore', 'PASS',
  `subject=${(before.json.subject ?? '').slice(0, 40)} message_id_header=${before.json.message_id_header ?? '?'} date=${before.json.date ?? '?'}`);

const moved = await callTool('email_message_move', { account_id: ACCOUNT_ID, message_id: target.message_id, destination: 'INBOX' });
record('R3 move to INBOX', moved.ok ? 'PASS' : 'FAIL', JSON.stringify(moved.json).slice(0, 200));

// Verify: INBOX now contains it, 已删除 no longer does.
const inbox = await callTool('email_mailbox_list', { account_id: ACCOUNT_ID, folder: 'INBOX', limit: 50 });
const inInbox = (inbox.json.messages ?? []).filter(matches);
record('R4 INBOX contains restored message', inInbox.length === 1 ? 'PASS' : 'FAIL',
  `matches=${inInbox.length} subject=${(inInbox[0]?.subject ?? '').slice(0, 40)} date=${inInbox[0]?.date ?? ''}`);

const trashAfter = await callTool('email_mailbox_list', { account_id: ACCOUNT_ID, folder: '已删除', limit: 50 });
const stillThere = (trashAfter.json.messages ?? []).filter(matches);
record('R5 已删除 no longer contains it', stillThere.length === 0 ? 'PASS' : 'FAIL', `remaining=${stillThere.length}`);

finish();
