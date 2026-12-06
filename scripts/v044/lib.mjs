/**
 * V0.4.4 ops — shared helpers for the email-mcp-ops workflow scripts.
 * Zero-dependency MCP/REST client + HMAC approval-token minting
 * (same algorithm as src/engine/approval-token.ts, run out-of-band on the
 * runner exactly like the Owner's approve CLI).
 */
import { createHmac } from 'node:crypto';

export const BASE_URL = (process.env.BASE_URL || '').replace(/\/$/, '');
export const API_TOKEN = process.env.API_TOKEN;
export const ACCOUNT_ID = process.env.ACCOUNT_ID || 'jinhong-sales';
export const RUN_ID = process.env.RUN_ID || 'v044';
export const SECRET = process.env.CONSOLE_SESSION_SECRET || '';

if (!BASE_URL || !API_TOKEN) {
  console.error('BASE_URL / API_TOKEN required');
  process.exit(1);
}

const failures = [];
export function record(step, status, detail) {
  console.log(`[${status}] ${step} — ${detail}`);
  if (status === 'FAIL') failures.push(`${step}: ${detail}`);
}
export function maskAddress(addr) {
  const [local, domain] = String(addr || '').split('@');
  if (!domain) return '***';
  const visible = String(local).slice(0, 2);
  return `${visible}${'*'.repeat(Math.max(String(local).length - 2, 2))}@${domain}`;
}
export function finish() {
  if (failures.length > 0) {
    console.error(`\n${failures.length} FAILED step(s)`);
    process.exit(1);
  }
  console.log('\nAll steps passed.');
}

let mcpId = 0;
export async function callTool(name, args, { expectError = false } = {}) {
  mcpId += 1;
  const body = { jsonrpc: '2.0', id: mcpId, method: 'tools/call', params: { name, arguments: args } };
  const resp = await fetch(`${BASE_URL}/mcp`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${API_TOKEN}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify(body),
  });
  const raw = await resp.text();
  let payload = null;
  try { payload = JSON.parse(raw); } catch {
    for (const line of raw.split('\n')) {
      if (line.startsWith('data:')) {
        try { payload = JSON.parse(line.slice(5).trim()); } catch { /* ignore */ }
      }
    }
  }
  if (!payload || payload.error || !payload.result) {
    const detail = payload?.error?.message || (payload ? JSON.stringify(payload).slice(0, 200) : 'no payload');
    throw new Error(`MCP transport error for ${name}: ${detail}`);
  }
  const result = payload.result;
  const text = (result.content || []).map((c) => c.text || '').join('');
  let json = {};
  try { json = JSON.parse(text); } catch { /* non-JSON content */ }
  if (result.isError === true) {
    if (expectError) {
      return { ok: false, json, text, error: text.trim().slice(0, 300) };
    }
    throw new Error(`Tool ${name} errored: ${text.trim().slice(0, 300)}`);
  }
  return { ok: true, json, text, error: null };
}

/** Call a tool and assert it fails with one of the expected error markers. */
export async function expectToolError(name, args, markers) {
  const result = await callTool(name, args, { expectError: true });
  const matched = markers.filter((m) => result.error.includes(m));
  return { result, matched };
}

export async function rest(method, path, body) {
  const resp = await fetch(`${BASE_URL}${path}`, {
    method,
    headers: { Authorization: `Bearer ${API_TOKEN}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await resp.json().catch(() => ({}));
  return { status: resp.status, json };
}

/**
 * Drive the engine job queue directly (same call the 5-minute scheduler
 * makes). GitHub schedule ticks are heavily delayed, so send scripts invoke
 * this after job submission. One call processes a finite batch (max 10 jobs,
 * 55s deadline server-side).
 */
export async function cronDispatch() {
  const secret = process.env.CRON_SECRET || '';
  if (secret.trim().length === 0) throw new Error('CRON_SECRET missing on the runner');
  const resp = await fetch(`${BASE_URL}/api/v1/cron/dispatch`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' },
    body: '{}',
  });
  const json = await resp.json().catch(() => ({}));
  return { status: resp.status, json };
}

/**
 * Mint a stateless engine approval token (umanual HMAC) — identical format to
 * src/engine/approval-token.ts mintApprovalToken(). Executed on the runner,
 * out-of-band from the AI agent, with the Owner-authorized secret.
 */
export function mintApprovalToken(accountId, draftId, contentHash, ttlSeconds = 900) {
  if (SECRET.trim().length === 0) {
    throw new Error('CONSOLE_SESSION_SECRET missing on the runner');
  }
  const expiry = Math.floor(Date.now() / 1000) + ttlSeconds;
  const signature = createHmac('sha256', SECRET)
    .update(`${accountId}|${draftId}|${contentHash}|${expiry}`)
    .digest('hex')
    .slice(0, 48);
  return { token: `umat_${expiry}_${signature}`, expiresAt: expiry * 1000 };
}

/** Create a draft, list drafts to confirm the stored content hash, mint a token. */
export async function createApprovedDraft(draftArgs) {
  const created = await callTool('email_draft_create', draftArgs);
  const draft = created.json.draft ?? {};
  const draftId = draft.draft_id;
  if (!draftId) throw new Error(`draft create returned no id: ${created.text.slice(0, 200)}`);
  const contentHash = draft.content_hash;
  if (!contentHash) {
    // Fall back to email_drafts_list (single source of truth).
    const list = await callTool('email_drafts_list', { account_id: draftArgs.account_id, status: 'draft', limit: 5 });
    const found = (list.json.drafts ?? []).find((d) => d.draft_id === draftId);
    if (!found) throw new Error(`draft ${draftId} not found in drafts_list`);
    return { draftId, contentHash: found.content_hash, draft: found };
  }
  return { draftId, contentHash, draft };
}

/** Submit an approved draft for sending and poll the job to a terminal state,
 * driving the queue with cronDispatch while waiting. */
export async function sendAndWait(accountId, draftId, token, idempotencyKey, { timeoutMs = 240_000 } = {}) {
  const sent = await callTool('email_send', {
    account_id: accountId,
    draft_id: draftId,
    approval_token: token,
    idempotency_key: idempotencyKey,
  });
  const jobId = sent.json.job_id ?? sent.json.job?.job_id;
  if (!jobId) throw new Error(`email_send returned no job id: ${sent.text.slice(0, 300)}`);
  const deadline = Date.now() + timeoutMs;
  let job = null;
  let lastDispatchAt = 0;
  while (Date.now() < deadline) {
    if (Date.now() - lastDispatchAt > 25_000) {
      try {
        const d = await cronDispatch();
        console.log(`[dispatch] HTTP ${d.status} processed=${JSON.stringify(d.json?.stats ?? d.json).slice(0, 120)}`);
      } catch (error) {
        console.log(`[dispatch] failed: ${String(error).slice(0, 120)}`);
      }
      lastDispatchAt = Date.now();
    }
    await new Promise((resolve) => setTimeout(resolve, 6000));
    const status = await callTool('email_job_status', { job_id: jobId });
    job = status.json.job ?? status.json;
    const state = String(job.status ?? '');
    if (['SENT', 'FAILED', 'CANCELLED', 'UNKNOWN'].includes(state)) break;
    if (state === 'DEFERRED' && Number(job.attempts ?? 0) >= Number(job.max_attempts ?? 5)) break;
  }
  return { jobId, job };
}
