import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

/**
 * V0.4.1 P0-01/P0-02/P0-04 regression tests — deployment workflow isolation.
 *
 * These are static assertions on the workflow YAML: they lock in the
 * production/preview permission boundary so a future edit cannot silently
 * give PR preview deployments the production database, the real-send switch,
 * or the NetEase mailbox credentials again.
 */

const WORKFLOW_PATH = join(__dirname, '..', '..', '.github', 'workflows', 'vercel-deploy-email-engine.yml');
const workflow = readFileSync(WORKFLOW_PATH, 'utf8');

function jobSection(job: 'preview' | 'production'): string {
  const marker = job === 'preview' ? '  preview:\n' : '  production:\n';
  const start = workflow.indexOf(marker);
  expect(start, `workflow must contain job "${job}"`).toBeGreaterThanOrEqual(0);
  const rest = workflow.slice(start + marker.length);
  // Next top-level job starts with exactly two spaces followed by a name and colon.
  const next = rest.search(/^ {2}\S+:\n/m);
  return next === -1 ? rest : rest.slice(0, next);
}

const previewJob = jobSection('preview');
const productionJob = jobSection('production');

describe('deploy workflow: production/preview isolation (V0.4.1 P0-01)', () => {
  it('preview job only syncs EMAIL_PREVIEW_DB_URL (email_engine_preview), never the production URL', () => {
    expect(previewJob).toContain('EMAIL_PREVIEW_DB_URL');
    expect(previewJob).toContain('/email_engine_preview');
    expect(previewJob).not.toContain('EMAIL_ENGINE_DB_URL');
    expect(previewJob).not.toContain("'/email_engine\\1'"); // production derivation
  });

  it('production job only syncs EMAIL_ENGINE_DB_URL (email_engine), never the preview URL', () => {
    expect(productionJob).toContain('EMAIL_ENGINE_DB_URL');
    expect(productionJob).toContain('/email_engine\\1');
    expect(productionJob).not.toContain('EMAIL_PREVIEW_DB_URL');
    expect(productionJob).not.toContain('email_engine_preview');
  });

  it('runtime serverless.ts reads the preview fallback (the P0-01 fix itself)', () => {
    // Guards against someone reverting src/runtime/serverless.ts to
    // EMAIL_ENGINE_DB_URL-only while the workflow still ships
    // EMAIL_PREVIEW_DB_URL for preview targets.
    const serverless = readFileSync(join(__dirname, '..', '..', 'src', 'runtime', 'serverless.ts'), 'utf8');
    expect(serverless).toContain('env.EMAIL_ENGINE_DB_URL ?? env.EMAIL_PREVIEW_DB_URL');
  });
});

describe('deploy workflow: send-disabled defaults (V0.4.1 P0-02)', () => {
  it('preview job never receives EMAIL_ENABLE_SEND in any form', () => {
    expect(previewJob).not.toContain('EMAIL_ENABLE_SEND');
  });

  it('production EMAIL_ENABLE_SEND=true is gated behind explicit owner authorization input', () => {
    // The only occurrence of a "true" value must be inside the
    // enable_production_send conditional branch.
    expect(productionJob).toContain('${ENABLE_PRODUCTION_SEND:-false}" == "true');
    expect(productionJob).toContain('upsert_env EMAIL_ENABLE_SEND "true"');
    // and the branch must be driven by the (default false) dispatch input
    expect(productionJob).toMatch(/enable_production_send/);
  });

  it('the dispatch input defaults to false', () => {
    const inputBlock = workflow.match(/enable_production_send:[\s\S]*?default: false/);
    expect(inputBlock).not.toBeNull();
  });

  it('SendPolicy.fromEnv defaults to global send disabled even without env vars', async () => {
    const { SendPolicy } = await import('../../src/core/policy.js');
    expect(SendPolicy.fromEnv({}).status().global_send_enabled).toBe(false);
    expect(SendPolicy.fromEnv({ EMAIL_ENABLE_SEND: undefined }).status().global_send_enabled).toBe(false);
    expect(SendPolicy.fromEnv({ EMAIL_ENABLE_SEND: 'false' }).status().global_send_enabled).toBe(false);
  });
});

describe('deploy workflow: credential boundary (V0.4.1 P0-04/P0-05)', () => {
  it('preview job never touches NetEase mailbox credentials', () => {
    expect(previewJob).not.toContain('EMAIL_JINHONG_CLIENT_PASSWORD');
    expect(previewJob).not.toContain('EMAIL_JINHONG_ADDRESS');
    expect(previewJob).not.toContain('jinhong.sales@spartina.tech');
  });

  it('production is the only job handling mailbox credentials and console/cron secrets', () => {
    expect(productionJob).toContain('EMAIL_JINHONG_CLIENT_PASSWORD');
    expect(productionJob).toContain('CONSOLE_SESSION_SECRET');
    expect(productionJob).toContain('CRON_SECRET');
  });

  it('database connection strings never leak into GITHUB_OUTPUT', () => {
    // The old "Derive database URLs" step wrote prod_url/preview_url to
    // $GITHUB_OUTPUT — Actions outputs are visible to anyone with read
    // access and would expose the Neon password.
    expect(workflow).not.toMatch(/prod_url.*GITHUB_OUTPUT/);
    expect(workflow).not.toMatch(/preview_url.*GITHUB_OUTPUT/);
    expect(workflow).not.toContain('id: db');
  });

  it('Vercel token is passed via environment, never as a CLI argument', () => {
    expect(workflow).not.toContain('--token');
    expect(workflow).toContain('VERCEL_TOKEN: ${{ secrets.VERCEL_TOKEN }}');
  });
});

describe('deploy workflow: hardening (V0.4.1 P0-04)', () => {
  it('deploys via the Vercel REST API (restricted tokens break the CLI)', () => {
    // The scoped access token cannot serve vercel CLI commands (CLI loads
    // /v2/user at startup → 404). Both jobs must deploy through
    // POST /v13/deployments instead, and no CLI invocation may remain.
    expect(workflow).not.toContain('vercel@');
    expect(workflow).toContain('v13/deployments');
    expect(workflow).not.toContain('--scope "$');
  });

  it('production job only runs on workflow_dispatch, never on pull_request', () => {
    const prodIf = productionJob.match(/if: \$\{\{(.+?)\}\}/);
    expect(prodIf).not.toBeNull();
    expect(prodIf![1]).toContain("github.event_name == 'workflow_dispatch'");
    expect(prodIf![1]).not.toContain('pull_request');
  });

  it('pull_request trigger exists and preview job covers it', () => {
    expect(workflow).toContain('pull_request:');
    expect(previewJob).toContain("github.event_name == 'pull_request'");
  });

  it('deep smoke test asserts DB isolation, send-disabled, MCP initialize and exactly 27 tools', () => {
    expect(previewJob).toContain('email_engine_preview');
    expect(previewJob).toContain('.policy.global_send_enabled == false');
    expect(previewJob).toContain('.result.tools | length');
    expect(previewJob).toContain('"27"');
    expect(previewJob).toContain("serverInfo.name == \"universal-email-mcp\"");
    // production smoke also proves the tool set
    expect(productionJob).toContain('.result.tools | length');
    expect(productionJob).toContain('"27"');
  });

  it('supports an explicit team scope via optional VERCEL_TEAM_ID secret', () => {
    expect(workflow).toContain('VERCEL_TEAM_ID');
    expect(workflow).toMatch(/VERCEL_TEAM_ID:-\$\{RESOLVED_TEAM_SCOPE:-\}/);
    // slug-based access for restricted (team-scoped) tokens
    expect(workflow).toContain('slug=spartina-tech');
    expect(workflow).toContain('slug=${TEAM_SCOPE}&');
  });
});
