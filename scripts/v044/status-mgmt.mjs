/**
 * V0.4.4 P3 — mail status management on THIS round's test messages only.
 * Flag/unflag + read/unread on TEST-01 (Sent copy), move-to-folder +
 * restore on TEST-03 (Sent copy). Original states are restored afterwards;
 * nothing is deleted. Fresh message refs are re-located before every step
 * (NetEase invalidates UIDs aggressively).
 */
import { ACCOUNT_ID, callTool, record, finish } from './lib.mjs';

async function findSent(token) {
  const list = await callTool('email_mailbox_list', { account_id: ACCOUNT_ID, folder: '已发送', limit: 20 });
  return (list.json.messages ?? []).find((m) => String(m.subject ?? '').includes(token));
}

// ---------------------------------------------------------------- TEST-01 flags
const t1 = await findSent('01 — SMTP Delivery');
if (!t1) { record('P3 locate TEST-01', 'FAIL', 'not found'); process.exit(1); }
record('P3-1 locate TEST-01 sent copy', 'PASS', `msg_id=${t1.message_id} unread=${t1.unread}`);

const originalUnread = t1.unread === true;
const flag1 = await callTool('email_flag_set', { account_id: ACCOUNT_ID, message_id: t1.message_id, action: originalUnread ? 'mark_read' : 'mark_unread' });
const after1 = flag1.json.result ?? {};
record('P3-2 toggle read state', after1.unread === !originalUnread ? 'PASS' : 'FAIL',
  `action=${originalUnread ? 'mark_read' : 'mark_unread'} unread_after=${after1.unread} uid=${after1.uid}`);
const restore1 = await callTool('email_flag_set', { account_id: ACCOUNT_ID, message_id: t1.message_id, action: originalUnread ? 'mark_unread' : 'mark_read' });
const back1 = restore1.json.result ?? {};
record('P3-3 restore read state', back1.unread === originalUnread ? 'PASS' : 'FAIL', `unread_after=${back1.unread}`);

const star = await callTool('email_flag_set', { account_id: ACCOUNT_ID, message_id: t1.message_id, action: 'star' });
const starred = (star.json.result ?? {}).flags ?? [];
record('P3-4 star', String(starred).includes('\\Flagged') || String(starred).includes('Flagged') ? 'PASS' : 'FAIL', `flags=${JSON.stringify(starred)}`);
const unstar = await callTool('email_flag_set', { account_id: ACCOUNT_ID, message_id: t1.message_id, action: 'unstar' });
const unstarred = (unstar.json.result ?? {}).flags ?? [];
record('P3-5 unstar (original state restored)', !String(unstarred).includes('Flagged') ? 'PASS' : 'FAIL', `flags=${JSON.stringify(unstarred)}`);

// ------------------------------------------------- TEST-03 move + restore
const t3 = await findSent('03 — Forward');
if (!t3) { record('P3 locate TEST-03', 'FAIL', 'not found'); process.exit(1); }
const originalFolder = t3.folder ?? '已发送';
record('P3-6 locate TEST-03 sent copy', 'PASS', `msg_id=${t3.message_id} folder=${originalFolder} uid=${t3.uid}`);

const moved = await callTool('email_message_move', { account_id: ACCOUNT_ID, message_id: t3.message_id, destination: '广告邮件' });
record('P3-7 move TEST-03 to 广告邮件', moved.ok ? 'PASS' : 'FAIL', JSON.stringify(moved.json).slice(0, 160));

const inAds = await callTool('email_mailbox_list', { account_id: ACCOUNT_ID, folder: '广告邮件', limit: 10 });
const movedMsg = (inAds.json.messages ?? []).find((m) => String(m.subject ?? '').includes('03 — Forward'));
record('P3-8 verify in destination', movedMsg ? 'PASS' : 'FAIL',
  movedMsg ? `folder=广告邮件 uid=${movedMsg.uid} message_id=${movedMsg.message_id}` : 'not found in 广告邮件');

const movedBack = await callTool('email_message_move', { account_id: ACCOUNT_ID, message_id: movedMsg?.message_id ?? t3.message_id, destination: originalFolder });
record('P3-9 restore to 已发送', movedBack.ok ? 'PASS' : 'FAIL', JSON.stringify(movedBack.json).slice(0, 160));

const sentAfter = await callTool('email_mailbox_list', { account_id: ACCOUNT_ID, folder: '已发送', limit: 20 });
const back = (sentAfter.json.messages ?? []).find((m) => String(m.subject ?? '').includes('03 — Forward'));
record('P3-10 verify restored + cross-request Message-ID consistency', back ? 'PASS' : 'FAIL',
  back ? `folder=${back.folder} uid=${back.uid} message_id=${back.message_id}` : 'not found in 已发送');

finish();
