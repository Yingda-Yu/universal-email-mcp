// CRM outbound adapter example — idempotent enqueue + status polling.
// Usage: EMAIL_ENGINE_URL / EMAIL_ENGINE_API_TOKEN env vars required.
const ENGINE = process.env.EMAIL_ENGINE_URL ?? 'http://127.0.0.1:8787';
const TOKEN = process.env.EMAIL_ENGINE_API_TOKEN;

if (TOKEN === undefined || TOKEN.length === 0) {
  console.error('EMAIL_ENGINE_API_TOKEN is required (never hardcode it).');
  process.exit(1);
}

function headers() {
  return { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' };
}

/**
 * Enqueue a CRM follow-up send. The idempotency key guarantees the same
 * (contact, sequence) pair is NEVER sent twice, even across engine restarts.
 */
export async function enqueueSend(contactId, sequence, email) {
  const response = await fetch(`${ENGINE}/api/v1/jobs`, {
    method: 'POST',
    headers: headers(),
    body: JSON.stringify({
      account_id: process.env.CRM_EMAIL_ACCOUNT ?? 'jinhong-sales',
      project_id: process.env.CRM_EMAIL_PROJECT ?? 'jinhong',
      mail_type: email.mail_type ?? 'followup',
      idempotency_key: `crm:${contactId}:${sequence}`,
      subject: email.subject,
      to: email.to,
      text: email.text,
    }),
  });
  const body = await response.json();
  if (response.status === 202) {
    return { jobId: body.job_id, status: body.status };
  }
  throw new Error(`enqueue rejected (${response.status}): ${JSON.stringify(body)}`);
}

export async function jobStatus(jobId) {
  const response = await fetch(`${ENGINE}/api/v1/jobs/${jobId}`, { headers: headers() });
  if (!response.ok) {
    throw new Error(`status failed: ${response.status}`);
  }
  const { status, provider_message_id, sent_at, last_error } = await response.json();
  return { status, providerMessageId: provider_message_id, sentAt: sent_at, lastError: last_error };
}

export async function pullCustomerReplies(sinceIso) {
  const query = new URLSearchParams({ direction: 'inbound', limit: '50' });
  if (sinceIso !== undefined) {
    query.set('since', sinceIso);
  }
  const response = await fetch(`${ENGINE}/api/v1/messages?${query}`, { headers: headers() });
  const { messages } = await response.json();
  return messages.filter((message) => message.classification !== 'bounce' && message.classification !== 'auto_reply');
}

// Demo when executed directly:
const isDirectRun = process.argv[1] !== undefined && process.argv[1].endsWith('crm-outbound-adapter-example.mjs');
if (isDirectRun) {
  const job = await enqueueSend('contact-demo-001', 1, {
    subject: 'Product catalog — Jinhong',
    to: ['buyer@partner.example'],
    text: 'Hello, our catalog: https://example.tech/catalog',
  });
  console.log('enqueued:', job);
  console.log('status:', await jobStatus(job.jobId));
}
