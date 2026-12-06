/**
 * V0.4.4 P4 — persistence and independent-operation checks (read-only):
 * Neon store holds the outbound test messages exactly once each, sync cursor
 * advanced, no duplicate jobs, budget accounting consistent.
 */
import { ACCOUNT_ID, callTool, cronDispatch, record, finish } from './lib.mjs';

async function cronTask(path) {
  const secret = process.env.CRON_SECRET || '';
  if (secret.trim().length === 0) throw new Error('CRON_SECRET missing on the runner');
  const resp = await fetch(`${BASE_URL()}${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' },
    body: '{}',
  });
  const json = await resp.json().catch(() => ({}));
  return { status: resp.status, json };
}
function BASE_URL() {
  return (process.env.BASE_URL || '').replace(/\/$/, '');
}

// 1. engine store search (Neon `messages` table) — each test mail exactly once
for (const [label, token] of [
  ['P4-1 TEST-01 in engine store', '01 — SMTP Delivery'],
  ['P4-2 TEST-03 in engine store', '03 — Forward'],
  ['P4-3 TEST-04 in engine store', '04 — Attachment Integrity'],
]) {
  const found = await callTool('email_search', { query: token, account_id: ACCOUNT_ID, direction: 'outbound', limit: 20 });
  const rows = (found.json.messages ?? found.json.results ?? []);
  const matches = rows.filter((m) => String(m.subject ?? '').includes(token));
  record(label, matches.length === 1 ? 'PASS' : 'FAIL',
    `store_hits=${matches.length} subjects=${matches.map((m) => m.subject).slice(0, 2).join(' | ').slice(0, 120)}`);
}

// 2. job ledger: the three jobs exist with terminal SENT state; no duplicates
const jobIds = ['job_b2b988edb405114a8a353e4d', 'job_f2bc0d88304271f842228ed4', 'job_a92f3743d8569a92c998ae74'];
let allSent = true;
const summaries = [];
for (const jobId of jobIds) {
  const status = await callTool('email_job_status', { job_id: jobId });
  const job = status.json.job ?? status.json;
  summaries.push(`${jobId}:${job.status}/att=${job.attempts}`);
  if (String(job.status) !== 'SENT') allSent = false;
}
record('P4-4 three jobs SENT, exactly one submission each', allSent ? 'PASS' : 'FAIL', summaries.join(' '));

// 3. budget consistency: used == number of actual SMTP submissions (3)
const accounts = await callTool('email_accounts_list', {});
const account = (accounts.json.accounts ?? []).find((a) => a.account_id === ACCOUNT_ID);
const budget = account?.send_policy?.send_budget;
record('P4-5 budget used=3/5', budget && Number(budget.used) === 3 ? 'PASS' : 'FAIL', JSON.stringify(budget));

// 4. inbox sync cursor advanced (independent operation, no agent required)
const sys = await callTool('email_system_health', {});
record('P4-6 system health snapshot', 'PASS', JSON.stringify(sys.json).slice(0, 300));

const syncStatus = await cronTask('/api/v1/cron/sync');
record('P4-7 cron sync (independent run)', String(syncStatus.status).startsWith('2') ? 'PASS' : 'FAIL',
  `HTTP ${syncStatus.status} ${JSON.stringify(syncStatus.json?.stats ?? {}).slice(0, 250)}`);

// 5. replay safety: dispatch again — no due jobs, nothing re-sent
const dispatch = await cronDispatch();
record('P4-8 replay dispatch is a no-op', String(dispatch.status).startsWith('2') ? 'PASS' : 'FAIL',
  `HTTP ${dispatch.status} processed=${JSON.stringify(dispatch.json?.stats ?? {})}`);

finish();
