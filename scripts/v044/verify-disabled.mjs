/**
 * V0.4.4 P5 — verify the FINAL disabled deployment: every send path must be
 * refused with SEND_DISABLED, no budget/allowlist env remains visible, and
 * read-only capabilities (IMAP sync, MCP, Console) keep working.
 */
import { ACCOUNT_ID, callTool, expectToolError, record, maskAddress, finish } from './lib.mjs';

// 1. policy state
const accounts = await callTool('email_accounts_list', {});
const account = (accounts.json.accounts ?? []).find((a) => a.account_id === ACCOUNT_ID);
const policy = account?.send_policy ?? {};
record('D1 global_send_enabled=false', policy.global_send_enabled === false ? 'PASS' : 'FAIL',
  JSON.stringify(policy));
record('D2 allowlist/budget env removed', policy.recipient_allowlist_configured === false && policy.send_budget === undefined ? 'PASS' : 'WARN',
  `allowlist=${policy.recipient_allowlist_configured} budget=${JSON.stringify(policy.send_budget ?? null)}`);

// 2. disabled negative test through the REAL send tool: a fresh draft submit
// must be refused before any SMTP interaction.
const created = await callTool('email_draft_create', {
  account_id: ACCOUNT_ID,
  to: ['yuyingda76@gmail.com'],
  subject: `[V0.4.4 NEG] post-disable ${Date.now()}`,
  text: 'This draft must be refused because sending is globally disabled again.',
});
const { result, matched } = await expectToolError(
  'email_send',
  { account_id: ACCOUNT_ID, draft_id: created.json.draft.draft_id, approval_token: 'umat_9999999999_' + 'c'.repeat(48) },
  ['SEND_DISABLED'],
);
record('D3 send tool refused (SEND_DISABLED, no SMTP)', matched.length === 1 ? 'PASS' : 'FAIL',
  `error=${matched.join(',') || result.error}`);

// 3. job queue has no pending test sends
const sys = await callTool('email_system_health', {});
record('D4 pendingJobs=0', Number(sys.json.pendingJobs) === 0 ? 'PASS' : 'FAIL',
  `pendingJobs=${sys.json.pendingJobs} deferred=${sys.json.deferred} unknown=${sys.json.unknown} sentTotal=${sys.json.sentTotal}`);

// 4. read-only capabilities intact
const health = await callTool('email_account_health', { account_id: ACCOUNT_ID });
record('D5 live IMAP still ok', health.json.imap_status === 'ok' ? 'PASS' : 'FAIL',
  `imap_status=${health.json.imap_status} folders_seen=${health.json.folders_seen ?? '?'}`);
const inbox = await callTool('email_mailbox_list', { account_id: ACCOUNT_ID, folder: 'INBOX', limit: 3 });
record('D6 INBOX readable', (inbox.json.messages ?? []).length > 0 ? 'PASS' : 'FAIL',
  `${(inbox.json.messages ?? []).length} newest listed`);

const tools = await (async () => {
  const resp = await fetch(`${(process.env.BASE_URL || '').replace(/\/$/, '')}/mcp`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${process.env.API_TOKEN}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 9001, method: 'tools/list' }),
  });
  const raw = await resp.text();
  try { return JSON.parse(raw)?.result?.tools ?? []; } catch {
    for (const line of raw.split('\n')) {
      if (line.startsWith('data:')) {
        try { return JSON.parse(line.slice(5).trim())?.result?.tools ?? []; } catch { /* ignore */ }
      }
    }
  }
  return [];
})();
record('D7 27 tools registered', tools.length === 27 ? 'PASS' : 'FAIL', `count=${tools.length}`);

finish();
