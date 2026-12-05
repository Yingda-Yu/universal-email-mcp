import type { EngineCore } from '../engine/core.js';
import { classifyReply } from '../engine/classifier.js';
import { nowIso } from '../engine/ids.js';

/**
 * Transport-agnostic API router.
 *
 * The node:http server (src/http/server.ts) and the Vercel serverless
 * entry (api/[[...path]].ts) share this single routing implementation so
 * the REST surface cannot drift between local and cloud runtimes.
 */

export interface RouteResult {
  status: number;
  json: unknown;
}

export interface MappedHttpError {
  status: number;
  payload: { error: { code: string; message: string } };
}

/** Map thrown errors to the same HTTP responses the local server emits. */
export function mapHttpError(error: unknown): MappedHttpError {
  const message = error instanceof Error ? error.message : String(error);
  if (message.startsWith('NOT_FOUND:')) {
    return { status: 404, payload: { error: { code: 'NOT_FOUND', message: message.slice(9) } } };
  }
  if (message.includes('_NOT_FOUND:')) {
    return { status: 404, payload: { error: { code: 'NOT_FOUND', message } } };
  }
  if (message.startsWith('INVALID_') || message.includes('must ') || message.includes('required')) {
    return { status: 400, payload: { error: { code: 'INVALID_ARGUMENT', message } } };
  }
  if (message.startsWith('JOB_NOT_AUTHORIZED') || message.startsWith('ACCOUNT_DISABLED') || message.startsWith('GRANT_')) {
    return { status: 403, payload: { error: { code: 'FORBIDDEN', message } } };
  }
  return { status: 500, payload: { error: { code: 'INTERNAL_ERROR', message: 'internal error; see engine logs' } } };
}

type Query = URLSearchParams;

export async function handleApiRoute(
  core: EngineCore,
  path: string,
  method: string,
  query: Query,
  body: Record<string, unknown>,
): Promise<RouteResult> {
  // ---- system
  if (path === '/api/v1/system/health' && method === 'GET') {
    return { status: 200, json: await core.systemHealth() };
  }

  // ---- accounts
  if (path === '/api/v1/accounts' && method === 'GET') {
    const projectId = query.get('project_id') ?? undefined;
    return { status: 200, json: { accounts: await core.accountsList(projectId) } };
  }
  if (path === '/api/v1/accounts' && method === 'POST') {
    const view = await core.accountUpsert({
      account_id: String(body.account_id),
      project_id: body.project_id === undefined ? undefined : String(body.project_id),
      provider: String(body.provider) as 'imap-smtp' | 'mock',
      preset: body.preset === undefined || body.preset === null ? null : String(body.preset),
      email: String(body.email),
      username: body.username === undefined ? null : String(body.username),
      credential_ref: body.credential_ref === undefined ? null : String(body.credential_ref),
      imap: (body.imap as { host: string; port: number; secure: boolean } | undefined) ?? null,
      smtp: (body.smtp as { host: string; port: number; secure: boolean } | undefined) ?? null,
      mock_fixture: body.mock_fixture === undefined ? null : String(body.mock_fixture),
      daily_limit: body.daily_limit === undefined ? undefined : Number(body.daily_limit),
      status: body.status === undefined ? undefined : (String(body.status) as 'active' | 'disabled'),
    });
    return { status: 201, json: view };
  }
  const accountHealthMatch = /^\/api\/v1\/accounts\/([^/]+)\/health$/.exec(path);
  if (accountHealthMatch !== null && method === 'GET') {
    return { status: 200, json: await core.accountHealth(decodeURIComponent(accountHealthMatch[1] ?? '')) };
  }
  const accountStatusMatch = /^\/api\/v1\/accounts\/([^/]+)\/status$/.exec(path);
  if (accountStatusMatch !== null && method === 'POST') {
    const status = String(body.status);
    if (status !== 'active' && status !== 'disabled') {
      throw new Error('INVALID_ARGUMENT: status must be active or disabled');
    }
    return { status: 200, json: await core.accountSetStatus(decodeURIComponent(accountStatusMatch[1] ?? ''), status) };
  }

  // ---- jobs
  if (path === '/api/v1/jobs' && method === 'GET') {
    const status = query.get('status');
    return {
      status: 200,
      json: {
        jobs: await core.jobs.list({
          projectId: query.get('project_id') ?? undefined,
          accountId: query.get('account_id') ?? undefined,
          ...(status === null || status === '' ? {} : { status: status as never }),
          limit: query.get('limit') === null ? undefined : Number(query.get('limit')),
        }),
      },
    };
  }
  if (path === '/api/v1/jobs' && method === 'POST') {
    if (typeof body.to !== 'object' || !Array.isArray(body.to)) {
      throw new Error('INVALID_ARGUMENT: to must be an array of recipient addresses');
    }
    if (typeof body.subject !== 'string' || body.subject.trim().length === 0) {
      throw new Error('INVALID_ARGUMENT: subject is required');
    }
    if (typeof body.mail_type !== 'string' || body.mail_type.trim().length === 0) {
      throw new Error('INVALID_ARGUMENT: mail_type is required (e.g. followup, confirmation, catalog, auto_reply)');
    }
    const view = await core.jobCreate({
      account_id: String(body.account_id),
      project_id: body.project_id === undefined ? undefined : String(body.project_id),
      mail_type: String(body.mail_type),
      subject: String(body.subject),
      to: (body.to as unknown[]).map(String),
      cc: Array.isArray(body.cc) ? (body.cc as unknown[]).map(String) : undefined,
      bcc: Array.isArray(body.bcc) ? (body.bcc as unknown[]).map(String) : undefined,
      text: body.text === undefined ? undefined : String(body.text),
      html: body.html === undefined ? undefined : String(body.html),
      in_reply_to: body.in_reply_to === undefined ? undefined : String(body.in_reply_to),
      references: Array.isArray(body.references) ? (body.references as unknown[]).map(String) : undefined,
      draft_id: body.draft_id === undefined ? undefined : String(body.draft_id),
      approval_token: body.approval_token === undefined ? undefined : String(body.approval_token),
      idempotency_key: body.idempotency_key === undefined ? undefined : String(body.idempotency_key),
      created_by: body.created_by === undefined ? undefined : String(body.created_by),
    });
    return { status: 202, json: view };
  }
  const jobMatch = /^\/api\/v1\/jobs\/([^/]+)$/.exec(path);
  if (jobMatch !== null && method === 'GET') {
    return { status: 200, json: await core.jobStatus(decodeURIComponent(jobMatch[1] ?? '')) };
  }
  const jobCancelMatch = /^\/api\/v1\/jobs\/([^/]+)\/cancel$/.exec(path);
  if (jobCancelMatch !== null && method === 'POST') {
    return {
      status: 200,
      json: await core.jobCancel(decodeURIComponent(jobCancelMatch[1] ?? ''), String(body.reason ?? 'cancelled via API')),
    };
  }

  // ---- draft submit (human approval-token path)
  const draftSubmitMatch = /^\/api\/v1\/drafts\/([^/]+)\/submit$/.exec(path);
  if (draftSubmitMatch !== null && method === 'POST') {
    if (typeof body.approval_token !== 'string' || body.approval_token.length === 0) {
      throw new Error('INVALID_ARGUMENT: approval_token is required');
    }
    const view = await core.jobSubmitDraft({
      account_id: String(body.account_id),
      draft_id: decodeURIComponent(draftSubmitMatch[1] ?? ''),
      approval_token: String(body.approval_token),
      mail_type: body.mail_type === undefined ? undefined : String(body.mail_type),
      idempotency_key: body.idempotency_key === undefined ? undefined : String(body.idempotency_key),
      project_id: body.project_id === undefined ? undefined : String(body.project_id),
    });
    return { status: 202, json: view };
  }

  // ---- messages & inbox
  if (path === '/api/v1/messages' && method === 'GET') {
    return {
      status: 200,
      json: {
        messages: await core.messagesList({
          account_id: query.get('account_id') ?? undefined,
          project_id: query.get('project_id') ?? undefined,
          direction: query.get('direction') === null ? undefined : (query.get('direction') as 'inbound' | 'outbound'),
          classification: query.get('classification') ?? undefined,
          since: query.get('since') ?? undefined,
          limit: query.get('limit') === null ? undefined : Number(query.get('limit')),
        }),
      },
    };
  }
  const messageMatch = /^\/api\/v1\/messages\/([^/]+)$/.exec(path);
  if (messageMatch !== null && method === 'GET') {
    const message = await core.messageGet(decodeURIComponent(messageMatch[1] ?? ''));
    if (message === null) {
      throw new Error('NOT_FOUND:message');
    }
    return { status: 200, json: { message } };
  }
  if (path === '/api/v1/inbox/sync' && method === 'POST') {
    return {
      status: 200,
      json: { results: await core.inboxSync(body.project_id === undefined ? undefined : String(body.project_id)) },
    };
  }
  if (path === '/api/v1/pending' && method === 'GET') {
    return {
      status: 200,
      json: { items: await core.pendingItems((query.get('status') as 'open' | 'resolved' | 'all' | null) ?? 'open') },
    };
  }
  if (path === '/api/v1/replies/classify' && method === 'POST') {
    if (typeof body.text !== 'string') {
      throw new Error('INVALID_ARGUMENT: text is required');
    }
    return {
      status: 200,
      json: classifyReply({
        subject: typeof body.subject === 'string' ? body.subject : '',
        text: body.text,
        fromPostmaster: body.from_postmaster === true,
      }),
    };
  }

  // ---- grants
  if (path === '/api/v1/grants' && method === 'GET') {
    return {
      status: 200,
      json: { grants: await core.grants.list(query.get('project_id') ?? undefined, query.get('account_id') ?? undefined) },
    };
  }
  if (path === '/api/v1/grants' && method === 'POST') {
    const view = await core.grants.create({
      projectId: String(body.project_id ?? 'default'),
      accountId: String(body.account_id),
      name: String(body.name ?? 'grant'),
      mailTypes: Array.isArray(body.mail_types) ? (body.mail_types as unknown[]).map(String) : [],
      recipientExact: Array.isArray(body.recipient_exact) ? (body.recipient_exact as unknown[]).map(String) : [],
      recipientDomains: Array.isArray(body.recipient_domains) ? (body.recipient_domains as unknown[]).map(String) : [],
      dailyCap: Number(body.daily_cap ?? 10),
      autoSend: body.auto_send === true,
      validFrom: String(body.valid_from ?? nowIso()),
      validUntil: String(body.valid_until ?? new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString()),
    });
    return { status: 201, json: view };
  }
  const grantStatusMatch = /^\/api\/v1\/grants\/([^/]+)\/status$/.exec(path);
  if (grantStatusMatch !== null && method === 'POST') {
    const status = String(body.status);
    if (!['active', 'paused', 'revoked'].includes(status)) {
      throw new Error('INVALID_ARGUMENT: status must be active, paused or revoked');
    }
    return {
      status: 200,
      json: await core.grants.setStatus(
        decodeURIComponent(grantStatusMatch[1] ?? ''),
        status as 'active' | 'paused' | 'revoked',
        String(body.reason ?? ''),
      ),
    };
  }

  // ---- events & reports
  if (path === '/api/v1/events' && method === 'GET') {
    return {
      status: 200,
      json: { events: await core.events.recent(query.get('limit') === null ? undefined : Number(query.get('limit'))) },
    };
  }
  if (path === '/api/v1/reports/progress' && method === 'POST') {
    if (core.reports === null) {
      throw new Error('NOT_FOUND:report service requires the daemon');
    }
    const filename = await core.reports.generateProgressReport();
    return { status: 200, json: { report: filename } };
  }

  throw new Error(`NOT_FOUND:${path}`);
}
