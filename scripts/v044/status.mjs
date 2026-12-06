/**
 * V0.4.4 P0-01 — baseline status check against the deployed production engine.
 * Read-only. Verifies health, MCP registration, account + send policy state,
 * live IMAP reachability and the current folder/trash situation.
 */
import {
  BASE_URL, API_TOKEN, ACCOUNT_ID, callTool, rest, record, maskAddress, finish,
} from './lib.mjs';

const health = await rest('GET', '/api/v1/health');
record('S1 REST health', health.status === 200 ? 'PASS' : 'FAIL',
  `HTTP ${health.status} ${JSON.stringify(health.json).slice(0, 200)}`);

const sys = await callTool('email_system_health', {});
record('S2 system health', sys.ok ? 'PASS' : 'FAIL',
  JSON.stringify(sys.json).slice(0, 400));

const tools = await (async () => {
  const resp = await fetch(`${BASE_URL}/mcp`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${API_TOKEN}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 9999, method: 'tools/list' }),
  });
  const raw = await resp.text();
  let payload = null;
  try { payload = JSON.parse(raw); } catch {
    for (const line of raw.split('\n')) {
      if (line.startsWith('data:')) { try { payload = JSON.parse(line.slice(5).trim()); } catch { /* ignore */ } }
    }
  }
  return payload?.result?.tools ?? [];
})();
record('S3 MCP tools/list', tools.length === 27 ? 'PASS' : 'FAIL', `count=${tools.length}`);

const accounts = await callTool('email_accounts_list', {});
const account = (accounts.json.accounts ?? []).find((a) => a.account_id === ACCOUNT_ID);
record('S4 account registered', account ? 'PASS' : 'FAIL',
  account
    ? `email=${maskAddress(account.email)} status=${account.account_status} provider=${account.provider}`
    : 'jinhong-sales missing');
if (account) {
  const policy = account.send_policy ?? {};
  record('S5 global_send_enabled', policy.global_send_enabled === false ? 'PASS' : 'WARN',
    `global_send_enabled=${policy.global_send_enabled} allowlist=${policy.recipient_allowlist_configured} budget=${JSON.stringify(policy.send_budget ?? null)}`);
}

const acctHealth = await callTool('email_account_health', { account_id: ACCOUNT_ID });
record('S6 account health (live IMAP)', acctHealth.json.imap_status === 'ok' ? 'PASS' : 'FAIL',
  `imap_status=${acctHealth.json.imap_status} folders_seen=${acctHealth.json.folders_seen ?? '?'} error=${String(acctHealth.json.imap_error ?? 'none').slice(0, 120)}`);

const folders = await callTool('email_folders_list', { account_id: ACCOUNT_ID });
const folderNames = (folders.json.folders ?? folders.json ?? []).map((f) => f.path ?? f.name ?? f);
record('S7 folders list', folderNames.length > 0 ? 'PASS' : 'FAIL', `paths=${folderNames.join(', ')}`);

const inbox = await callTool('email_mailbox_list', { account_id: ACCOUNT_ID, folder: 'INBOX', limit: 5 });
const inboxMsgs = inbox.json.messages ?? [];
record('S8 INBOX newest', inboxMsgs.length > 0 ? 'PASS' : 'FAIL',
  inboxMsgs.map((m) => `${(m.subject ?? '').slice(0, 30)}|${m.date ?? ''}`).join(' ; ').slice(0, 300));

const trash = await callTool('email_mailbox_list', { account_id: ACCOUNT_ID, folder: '已删除', limit: 20 });
const trashMsgs = trash.json.messages ?? [];
record('S9 已删除 folder contents', 'PASS',
  `count=${trashMsgs.length} ${trashMsgs.map((m) => `${(m.subject ?? '').slice(0, 25)}|${m.date ?? ''}`).join(' ; ').slice(0, 400)}`);

finish();
