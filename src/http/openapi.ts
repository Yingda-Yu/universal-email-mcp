/** Minimal OpenAPI 3.1 description of the engine REST API. */

export const openApiDocument = {
  openapi: '3.1.0',
  info: {
    title: 'Universal Email Engine API',
    version: '0.2.0',
    description:
      'REST API of the independent enterprise email engine. Mutating requests require Authorization: Bearer <EMAIL_ENGINE_API_TOKEN>. Loopback GETs are readable without a token for local dashboards.',
  },
  servers: [
    { url: 'https://email.spartina.tech', description: 'Production (Vercel; falls back to <project>.vercel.app until the custom domain is bound)' },
    { url: 'http://127.0.0.1:8787', description: 'Local daemon' },
  ],
  paths: {
    '/api/v1/health': { get: { summary: 'Liveness probe', responses: { '200': { description: 'ok' } } } },
    '/api/v1/system/health': { get: { summary: 'Engine health: heartbeats, queue, accounts, policy', responses: { '200': { description: 'ok' } } } },
    '/api/v1/accounts': {
      get: { summary: 'List accounts', responses: { '200': { description: 'ok' } } },
      post: {
        summary: 'Add/update an account (credentials stay in env vars via credential_ref)',
        requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/AccountInput' } } } },
        responses: { '201': { description: 'created' } },
      },
    },
    '/api/v1/accounts/{id}/health': { get: { summary: 'Probe one account (live IMAP check)', responses: { '200': { description: 'ok' } } } },
    '/api/v1/accounts/{id}/status': { post: { summary: 'Enable/disable account', responses: { '200': { description: 'ok' } } } },
    '/api/v1/jobs': {
      get: { summary: 'List jobs (filters: status, account_id, project_id, limit)', responses: { '200': { description: 'ok' } } },
      post: {
        summary: 'Create send job (grant-gated; needs active auto_send grant)',
        requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/JobInput' } } } },
        responses: { '202': { description: 'queued' } },
      },
    },
    '/api/v1/jobs/{id}': { get: { summary: 'Job status', responses: { '200': { description: 'ok' } } } },
    '/api/v1/jobs/{id}/cancel': { post: { summary: 'Cancel queued/deferred job', responses: { '200': { description: 'ok' } } } },
    '/api/v1/drafts/{draft_id}/submit': {
      post: {
        summary: 'Queue an approved draft with its human approval token',
        requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/SubmitDraft' } } } },
        responses: { '202': { description: 'queued' } },
      },
    },
    '/api/v1/messages': { get: { summary: 'List synced messages (filters: account_id, direction, classification, since)', responses: { '200': { description: 'ok' } } } },
    '/api/v1/messages/{pk}': { get: { summary: 'Read one synced message', responses: { '200': { description: 'ok' } } } },
    '/api/v1/inbox/sync': { post: { summary: 'Trigger incremental inbox sync now', responses: { '200': { description: 'ok' } } } },
    '/api/v1/pending': { get: { summary: 'Pending human-action items', responses: { '200': { description: 'ok' } } } },
    '/api/v1/replies/classify': { post: { summary: 'Classify a reply text', responses: { '200': { description: 'ok' } } } },
    '/api/v1/grants': {
      get: { summary: 'List task grants', responses: { '200': { description: 'ok' } } },
      post: { summary: 'Create a revocable long-term task grant (scoped recipients + daily cap)', responses: { '201': { description: 'created' } } },
    },
    '/api/v1/grants/{id}/status': { post: { summary: 'Pause/revoke/activate a grant', responses: { '200': { description: 'ok' } } } },
    '/api/v1/events': { get: { summary: 'Recent events/alerts', responses: { '200': { description: 'ok' } } } },
    '/api/v1/reports/progress': { post: { summary: 'Generate a progress report now', responses: { '200': { description: 'ok' } } } },
    '/mcp': { post: { summary: 'MCP Streamable HTTP endpoint (same engine tools as stdio)', responses: { '200': { description: 'JSON-RPC response' } } } },
  },
  components: {
    schemas: {
      AccountInput: {
        type: 'object',
        required: ['account_id', 'provider', 'email'],
        properties: {
          account_id: { type: 'string' },
          project_id: { type: 'string' },
          provider: { type: 'string', enum: ['imap-smtp', 'mock'] },
          preset: { type: 'string', nullable: true },
          email: { type: 'string' },
          username: { type: 'string', nullable: true },
          credential_ref: { type: 'string', nullable: true, description: 'Name of the env var holding the client authorization password' },
          imap: { type: 'object', nullable: true, properties: { host: { type: 'string' }, port: { type: 'integer' }, secure: { type: 'boolean' } } },
          smtp: { type: 'object', nullable: true, properties: { host: { type: 'string' }, port: { type: 'integer' }, secure: { type: 'boolean' } } },
          mock_fixture: { type: 'string', nullable: true },
          daily_limit: { type: 'integer' },
          status: { type: 'string', enum: ['active', 'disabled'] },
        },
      },
      JobInput: {
        type: 'object',
        required: ['account_id', 'mail_type', 'subject', 'to'],
        properties: {
          account_id: { type: 'string' },
          project_id: { type: 'string' },
          mail_type: { type: 'string', description: 'e.g. followup, confirmation, catalog, auto_reply' },
          subject: { type: 'string' },
          to: { type: 'array', items: { type: 'string' } },
          cc: { type: 'array', items: { type: 'string' } },
          text: { type: 'string' },
          html: { type: 'string' },
          in_reply_to: { type: 'string', nullable: true },
          idempotency_key: { type: 'string', description: 'Deduplication key — same key never creates duplicate sends' },
        },
      },
      SubmitDraft: {
        type: 'object',
        required: ['account_id', 'approval_token'],
        properties: {
          account_id: { type: 'string' },
          approval_token: { type: 'string' },
          mail_type: { type: 'string' },
          idempotency_key: { type: 'string' },
        },
      },
    },
  },
} as const;
