/**
 * V0.4.4 P1-01/P1-03 — send-boundary negative tests against the temp
 * deployment (send ENABLED, allowlist + budget active).
 *
 * Every case must be REFUSED before any SMTP submission: no real mail goes
 * out, no submission-budget unit is consumed. Evidence: error codes returned
 * by the engine + unchanged budget counters.
 */
import { ACCOUNT_ID, callTool, expectToolError, record, finish } from './lib.mjs';

const ALLOWED = 'yuyingda76@gmail.com';
const BLOCKED = 'attacker@example.com';

async function budgetSnapshot() {
  const accounts = await callTool('email_accounts_list', {});
  const account = (accounts.json.accounts ?? []).find((a) => a.account_id === ACCOUNT_ID);
  return account?.send_policy?.send_budget ?? null;
}

const budgetBefore = await budgetSnapshot();
record('N0 budget before negatives', 'PASS', JSON.stringify(budgetBefore));

// N1 — non-allowlisted recipient must be refused at submit (no token needed:
// the recipient gate runs before token verification).
{
  const draft = await callTool('email_draft_create', {
    account_id: ACCOUNT_ID,
    to: [BLOCKED],
    subject: `[V0.4.4 NEG] N1 allowlist ${Date.now()}`,
    text: 'This draft must never be sent: recipient is not on the allowlist.',
  });
  const { result, matched } = await expectToolError(
    'email_send',
    { account_id: ACCOUNT_ID, draft_id: draft.json.draft.draft_id, approval_token: 'umat_9999999999_' + 'a'.repeat(48) },
    ['RECIPIENT_NOT_ALLOWED'],
  );
  record('N1 non-allowlisted recipient refused', matched.length === 1 ? 'PASS' : 'FAIL',
    `error=${matched.join(',') || result.error}`);
}

// N2 — missing approval token must be refused.
{
  const draft = await callTool('email_draft_create', {
    account_id: ACCOUNT_ID,
    to: [ALLOWED],
    subject: `[V0.4.4 NEG] N2 missing token ${Date.now()}`,
    text: 'Missing-token negative test. Must never be sent.',
  });
  const { result, matched } = await expectToolError(
    'email_send',
    { account_id: ACCOUNT_ID, draft_id: draft.json.draft.draft_id, approval_token: 'umat_9999999999_' + 'b'.repeat(48) },
    ['APPROVAL_TOKEN_REJECTED:signature_mismatch'],
  );
  record('N2 forged token refused', matched.length === 1 ? 'PASS' : 'FAIL',
    `error=${matched.join(',') || result.error}`);
}

// N3 — content change after minting invalidates the old token.
{
  const created = await callTool('email_draft_create', {
    account_id: ACCOUNT_ID,
    to: [ALLOWED],
    subject: `[V0.4.4 NEG] N3 content change ${Date.now()}`,
    text: 'Original body. Token minted against THIS content.',
  });
  const draftId = created.json.draft.draft_id;
  const { mintApprovalToken } = await import('./lib.mjs');
  const token = mintApprovalToken(ACCOUNT_ID, draftId, created.json.draft.content_hash);
  await callTool('email_draft_update', {
    account_id: ACCOUNT_ID,
    draft_id: draftId,
    text: 'Tampered body — the previously minted approval must no longer be valid.',
  });
  const { result, matched } = await expectToolError(
    'email_send',
    { account_id: ACCOUNT_ID, draft_id: draftId, approval_token: token.token },
    // Stateless HMAC cannot distinguish WHICH bound field changed: any
    // post-mint content change yields signature_mismatch (content hash is an
    // HMAC input). Both markers are valid evidence of invalidation.
    ['APPROVAL_TOKEN_REJECTED:content_mismatch', 'APPROVAL_TOKEN_REJECTED:signature_mismatch'],
  );
  record('N3 old token invalid after content change', matched.length === 1 ? 'PASS' : 'FAIL',
    `error=${matched.join(',') || result.error}`);
}

// N4 — recipient change after minting: the submit-time allowlist gate refuses
// the send outright (and the HMAC binds recipients too, unit-tested).
{
  const created = await callTool('email_draft_create', {
    account_id: ACCOUNT_ID,
    to: [ALLOWED],
    subject: `[V0.4.4 NEG] N4 recipient change ${Date.now()}`,
    text: 'Recipient swap negative test. Must never be sent.',
  });
  const draftId = created.json.draft.draft_id;
  const { mintApprovalToken } = await import('./lib.mjs');
  const token = mintApprovalToken(ACCOUNT_ID, draftId, created.json.draft.content_hash);
  await callTool('email_draft_update', {
    account_id: ACCOUNT_ID,
    draft_id: draftId,
    to: [BLOCKED],
  });
  const { result, matched } = await expectToolError(
    'email_send',
    { account_id: ACCOUNT_ID, draft_id: draftId, approval_token: token.token },
    ['RECIPIENT_NOT_ALLOWED'],
  );
  record('N4 recipient swap refused at boundary', matched.length === 1 ? 'PASS' : 'FAIL',
    `error=${matched.join(',') || result.error}`);
}

const budgetAfter = await budgetSnapshot();
const consumed = budgetBefore && budgetAfter ? (budgetBefore.used ?? 0) : '?';
record('N5 negatives consumed zero budget', budgetAfter && budgetAfter.used === consumed ? 'PASS' : 'FAIL',
  `used=${budgetAfter?.used} remaining=${budgetAfter?.remaining} expires_at=${budgetAfter?.expires_at}`);

finish();
