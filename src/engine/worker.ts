import type { EmailStore } from './db.js';
import type { EventService } from './events.js';
import type { AccountRegistry } from './registry.js';
import type { JobQueue, ClaimedJob } from './jobs.js';
import { RETRYABLE_ERROR_CODES } from './jobs.js';
import { nowIso } from './ids.js';
import type { ApprovalService } from '../core/approval.js';
import type { DraftStore } from '../core/draft-store.js';
import { isEmailMcpError } from '../core/errors.js';
import type { Logger } from '../core/logger.js';
import type { SendPolicy } from '../core/policy.js';
import type { OutgoingMessage, SendReceipt } from '../core/types.js';
import type { SendBudget } from './send-budget.js';
import { consumeApprovalByHashFromDb } from './db-approvals.js';

/**
 * Engine worker — the ONLY component that performs SMTP sends.
 *
 * Runs as an independent loop inside the engine daemon. It survives Agent
 * exits because it lives in the daemon process, not in any MCP session.
 *
 * Backoff: retryable failures are deferred with exponential backoff
 * (base * 2^attempt, capped). Non-retryable failures (auth, rejected
 * recipient, policy) fail immediately. Uncertain outcomes (timeout after
 * the SMTP conversation may have accepted the message) are marked UNKNOWN
 * and never retried automatically — a human reconciles via the mailbox.
 */

export interface WorkerOptions {
  pollIntervalMs: number;
  backoffBaseMs: number;
  backoffCapMs: number;
  staleSendingRecoveryMs: number;
}

interface SendOutcome {
  kind: 'sent' | 'deferred' | 'failed' | 'unknown';
  providerMessageId?: string | null;
  errorCode?: string;
  message?: string;
  nextAttemptAt?: string;
}

export class EngineWorker {
  private readonly db: EmailStore;
  private readonly jobs: JobQueue;
  private readonly registry: AccountRegistry;
  private readonly drafts: DraftStore;
  private readonly approvals: ApprovalService;
  private readonly policy: SendPolicy;
  private readonly budget: SendBudget | null;
  private readonly events: EventService;
  private readonly logger: Logger;
  private readonly options: WorkerOptions;
  private running = false;
  private timer: NodeJS.Timeout | null = null;
  private inflight = false;

  constructor(deps: {
    db: EmailStore;
    jobs: JobQueue;
    registry: AccountRegistry;
    drafts: DraftStore;
    approvals: ApprovalService;
    policy: SendPolicy;
    budget?: SendBudget | null;
    events: EventService;
    logger: Logger;
    options: WorkerOptions;
  }) {
    this.db = deps.db;
    this.jobs = deps.jobs;
    this.registry = deps.registry;
    this.drafts = deps.drafts;
    this.approvals = deps.approvals;
    this.policy = deps.policy;
    this.budget = deps.budget ?? null;
    this.events = deps.events;
    this.logger = deps.logger;
    this.options = deps.options;
  }

  start(): void {
    this.running = true;
    const tick = async (): Promise<void> => {
      if (!this.running) {
        return;
      }
      try {
        await this.tick();
      } catch (error) {
        this.logger.error('worker_tick_error', { error });
        await this.events.emit('warn', 'worker_tick_error', null, String(error).slice(0, 400));
      }
      this.timer = setTimeout(tick, this.options.pollIntervalMs);
    };
    void tick();
    this.logger.info('worker_started', { poll_interval_ms: this.options.pollIntervalMs });
  }

  stop(): void {
    this.running = false;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  isRunning(): boolean {
    return this.running;
  }

  async heartbeat(): Promise<void> {
    await this.db.run(
      `INSERT INTO heartbeats (role, ts, pid) VALUES ('worker', ?, ?)
       ON CONFLICT(role) DO UPDATE SET ts = excluded.ts, pid = excluded.pid`,
      nowIso(),
      process.pid,
    );
  }

  async tick(): Promise<number> {
    await this.registry.rollDailyCountersIfNeeded();
    const recovered = await this.jobs.recoverStaleSending(this.options.staleSendingRecoveryMs);
    if (recovered > 0) {
      this.logger.warn('stale_sending_recovered', { jobs: recovered });
      await this.events.emit('warn', 'stale_sending_recovered', null, `reset ${recovered} stale SENDING job(s)`);
    }
    if (this.inflight) {
      return 0;
    }
    const claimed = await this.jobs.claimNext(new Date());
    if (claimed === null) {
      await this.heartbeat();
      return 0;
    }
    this.inflight = true;
    try {
      await this.executeJob(claimed);
    } finally {
      this.inflight = false;
      await this.heartbeat();
    }
    return 1;
  }

  private async executeJob(job: ClaimedJob): Promise<void> {
    this.logger.info('job_claimed', { job_id: job.jobId, account_id: job.accountId, attempt: job.attempts });
    let outcome: SendOutcome;
    try {
      outcome = await this.sendWithProvider(job);
    } catch (error) {
      outcome = classifyError(error, job.attempts, this.options);
    }
    switch (outcome.kind) {
      case 'sent': {
        await this.jobs.markSent(job.jobId, outcome.providerMessageId ?? null, nowIso());
        // V0.4.4: mark the draft sent so replay protection (DRAFT_ALREADY_SENT)
        // holds even if the approval ledger row is consumed separately.
        if (job.draftId !== null) {
          try {
            await this.drafts.markSent(job.accountId, job.draftId, {
              providerMessageId: outcome.providerMessageId ?? null,
              accepted: [],
              rejected: [],
              response: '250 OK (engine send)',
              partial: false,
              sentAt: nowIso(),
            });
          } catch (markError) {
            // A draft already marked sent by a concurrent path is fine; anything
            // else is logged but must not fail the completed SMTP send.
            this.logger.warn('draft_mark_sent_failed', { job_id: job.jobId, error: String(markError).slice(0, 200) });
          }
        }
        await this.registry.recordSendSuccess(job.accountId);
        await this.recordOutboundMessage(job, outcome.providerMessageId ?? null);
        this.logger.info('job_sent', {
          job_id: job.jobId,
          account_id: job.accountId,
          provider_message_id: outcome.providerMessageId ?? null,
        });
        await this.events.emit('info', 'job_sent', job.jobId, `sent via ${job.accountId}`);
        break;
      }
      case 'deferred': {
        await this.jobs.markDeferred(job.jobId, outcome.errorCode ?? 'UNKNOWN_ERROR', outcome.message ?? '', outcome.nextAttemptAt ?? nowIso());
        await this.registry.recordSendFailure(job.accountId, outcome.errorCode ?? 'UNKNOWN_ERROR', outcome.message ?? '');
        this.logger.warn('job_deferred', {
          job_id: job.jobId,
          attempt: job.attempts,
          error_code: outcome.errorCode,
          next_attempt_at: outcome.nextAttemptAt,
        });
        await this.events.emit('warn', 'job_deferred', job.jobId, `${outcome.errorCode}: ${(outcome.message ?? '').slice(0, 200)}`);
        break;
      }
      case 'failed': {
        await this.jobs.markFailed(job.jobId, outcome.errorCode ?? 'UNKNOWN_ERROR', outcome.message ?? '');
        await this.registry.recordSendFailure(job.accountId, outcome.errorCode ?? 'UNKNOWN_ERROR', outcome.message ?? '');
        this.logger.error('job_failed', { job_id: job.jobId, error_code: outcome.errorCode });
        await this.events.emit('error', 'job_failed', job.jobId, `${outcome.errorCode}: ${(outcome.message ?? '').slice(0, 300)}`);
        break;
      }
      case 'unknown': {
        await this.jobs.markUnknown(job.jobId, outcome.message ?? '');
        await this.registry.recordSendFailure(job.accountId, 'RESULT_UNKNOWN', outcome.message ?? '');
        this.logger.error('job_unknown', { job_id: job.jobId });
        await this.events.emit('error', 'job_result_unknown', job.jobId, 'SMTP result could not be determined; NO automatic resend. Reconcile in mailbox.');
        break;
      }
    }
  }

  private async sendWithProvider(job: ClaimedJob): Promise<SendOutcome> {
    const provider = await this.registry.providerFor(job.accountId);
    if (!provider.capabilities().send) {
      return { kind: 'failed', errorCode: 'CAPABILITY_UNSUPPORTED', message: 'account provider cannot send' };
    }
    const remaining = await this.registry.remainingQuota(job.accountId);
    if (remaining <= 0) {
      return this.defer(job, 'DAILY_LIMIT_REACHED', 'account daily send limit reached');
    }
    // Policy gates still apply (global EMAIL_ENABLE_SEND, recipient allowlist).
    // V0.4.4 P1-02: the temporary authorization expiry is a hard gate on the
    // SMTP boundary too — a lapsed test window can never dispatch a job.
    this.policy.assertSendEnabled(await this.registry.resolvedConfigFor(job.accountId));
    this.budget?.assertWithinAuthorizationWindow();
    // V0.4.4 P1-01: the allowlist check must cover EVERY envelope recipient —
    // cc and bcc included — not just the primary To list.
    this.policy.assertRecipients([
      ...job.payload.to,
      ...(job.payload.cc ?? []),
      ...(job.payload.bcc ?? []),
    ]);

    let outgoing: OutgoingMessage;
    if (job.draftId !== null) {
      const draft = await this.drafts.get(job.accountId, job.draftId);
      if (draft.status === 'sent') {
        return { kind: 'failed', errorCode: 'DRAFT_ALREADY_SENT', message: 'draft already sent' };
      }
      outgoing = {
        to: draft.to,
        cc: draft.cc,
        bcc: draft.bcc,
        subject: draft.subject,
        text: draft.text,
        html: draft.html,
        inReplyTo: draft.inReplyTo,
        references: draft.references,
        ...(draft.attachments === undefined ? {} : { attachments: draft.attachments }),
      };
      // Consume the human approval token bound to this draft. V0.4.4: when
      // the configured approval service is a different backend (daemon file
      // ledger) and the token was registered in the shared DB ledger by
      // jobSubmitDraft (stateless engine HMAC), fall back to the DB ledger.
      if (job.approvalTokenHash !== null) {
        try {
          await this.approvals.consumeByHash({
            accountId: job.accountId,
            draftId: job.draftId,
            contentHash: draft.contentHash,
            tokenHash: job.approvalTokenHash,
          });
        } catch (error) {
          if (isEmailMcpError(error) && error.code === 'APPROVAL_INVALID') {
            await consumeApprovalByHashFromDb(this.db, {
              accountId: job.accountId,
              draftId: job.draftId,
              contentHash: draft.contentHash,
              tokenHash: job.approvalTokenHash,
            });
          } else {
            throw error;
          }
        }
      } else {
        return { kind: 'failed', errorCode: 'APPROVAL_REQUIRED', message: 'draft send requires an approval token' };
      }
    } else {
      outgoing = {
        to: job.payload.to.map((address) => ({ address })),
        cc: (job.payload.cc ?? []).map((address) => ({ address })),
        bcc: (job.payload.bcc ?? []).map((address) => ({ address })),
        subject: job.payload.subject,
        text: job.payload.text ?? null,
        html: job.payload.html ?? null,
        inReplyTo: job.payload.in_reply_to ?? null,
        references: job.payload.references ?? [],
      };
    }
    this.policy.consumeRateLimit(job.accountId);
    // V0.4.4 P1-02: atomically consume the durable submission budget BEFORE
    // talking to SMTP. Retries re-enter sendWithProvider, so every actual
    // submission counts toward the limit and cannot exceed it under
    // concurrency (transactional counter in the database).
    await this.budget?.consumeSubmission(this.db, {
      jobId: job.jobId,
      accountId: job.accountId,
      attempt: job.attempts,
      subject: outgoing.subject,
      recipients: [
        ...outgoing.to.map((address) => address.address),
        ...outgoing.cc.map((address) => address.address),
        ...outgoing.bcc.map((address) => address.address),
      ],
    });
    const receipt: SendReceipt = await provider.send(outgoing);
    return {
      kind: 'sent',
      providerMessageId: receipt.providerMessageId,
    };
  }

  private defer(job: ClaimedJob, errorCode: string, message: string): SendOutcome {
    if (job.attempts >= job.maxAttempts) {
      return { kind: 'failed', errorCode, message };
    }
    const backoff = Math.min(this.options.backoffBaseMs * 2 ** job.attempts, this.options.backoffCapMs);
    return {
      kind: 'deferred',
      errorCode,
      message,
      nextAttemptAt: new Date(Date.now() + backoff).toISOString(),
    };
  }

  private async recordOutboundMessage(job: ClaimedJob, providerMessageId: string | null): Promise<void> {
    const now = nowIso();
    const pk = `out:${job.jobId}`;
    await this.db.run(
      `INSERT INTO messages (message_pk, account_id, project_id, direction, folder,
         subject, from_addr, to_addrs, cc_addrs, date, snippet, body_text, message_id_header,
         dedupe_hash, provider_message_id, created_at)
       VALUES (?, ?, ?, 'outbound', 'SENT', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT DO NOTHING`,
      pk,
      job.accountId,
      job.projectId,
      job.payload.subject,
      job.accountId,
      JSON.stringify(job.payload.to),
      JSON.stringify(job.payload.cc ?? []),
      now,
      (job.payload.text ?? '').slice(0, 200),
      job.payload.text ?? null,
      job.payload.in_reply_to ?? null,
      `outbound:${job.jobId}`,
      providerMessageId,
      now,
    );
  }
}

export function classifyError(error: unknown, attempts: number, options: WorkerOptions): SendOutcome {
  const message = error instanceof Error ? error.message : String(error);
  let code = 'UNKNOWN_ERROR';
  if (isEmailMcpError(error)) {
    code = error.code;
    if (code === 'TIMEOUT' && /after DATA|accepted|250/i.test(message)) {
      return { kind: 'unknown', message };
    }
    if (error.retryable || RETRYABLE_ERROR_CODES.has(code)) {
      if (attempts >= 5) {
        return { kind: 'failed', errorCode: code, message };
      }
      const backoff = Math.min(options.backoffBaseMs * 2 ** attempts, options.backoffCapMs);
      return { kind: 'deferred', errorCode: code, message, nextAttemptAt: new Date(Date.now() + backoff).toISOString() };
    }
    return { kind: 'failed', errorCode: code, message };
  }
  if (typeof error === 'object' && error !== null && 'code' in error && typeof (error as { code: unknown }).code === 'string') {
    code = (error as { code: string }).code;
  }
  const isRetryable = RETRYABLE_ERROR_CODES.has(code) || /ECONNRESET|ETIMEDOUT|ECONNREFUSED|EAI_AGAIN|socket/i.test(message);
  if (!isRetryable) {
    return { kind: 'failed', errorCode: code, message };
  }
  if (attempts >= 5) {
    return { kind: 'failed', errorCode: code, message };
  }
  const backoff = Math.min(options.backoffBaseMs * 2 ** attempts, options.backoffCapMs);
  return {
    kind: 'deferred',
    errorCode: code,
    message,
    nextAttemptAt: new Date(Date.now() + backoff).toISOString(),
  };
}
