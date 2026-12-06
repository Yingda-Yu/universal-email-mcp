import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

import { buildServices, closeServices } from '../app.js';
import { createEngineDatabase } from './store-factory.js';
import { AccountRegistry } from './registry.js';
import { GrantService } from './grants.js';
import { JobQueue } from './jobs.js';
import { EventService } from './events.js';
import { EngineWorker } from './worker.js';
import { InboxSyncService } from './sync.js';
import { ReportService } from './reports.js';
import { EngineCore } from './core.js';
import { SendBudget } from './send-budget.js';
import { createHttpServer, type HttpServerHandle } from '../http/server.js';
import { parseBooleanEnv, parsePositiveIntEnv } from './env.js';
import { createLogger } from '../core/logger.js';

/**
 * Enterprise Email Engine daemon entry (dist/engine.js).
 *
 * A fully independent background service: it does NOT depend on any IDE,
 * Agent session or MCP client. It runs the send worker, the inbox sync
 * loop and the reporting loop 24/7, exposes the REST API + admin console
 * over HTTP, and recovers queue state after restarts.
 */

export interface EngineEnvOptions {
  dbPath: string;
  dataDir: string;
  reportsDir: string;
  httpEnabled: boolean;
  httpHost: string;
  httpPort: number;
  apiToken: string | null;
  workerIntervalMs: number;
  syncIntervalMs: number;
  reportIntervalMs: number;
  dailyReportHour: number;
  catalogUrl: string | null;
}

export function parseEngineEnv(env: NodeJS.ProcessEnv, dataDir: string): EngineEnvOptions {
  return {
    dbPath: env.EMAIL_ENGINE_DB ?? join(dataDir, 'engine.db'),
    dataDir,
    reportsDir: env.EMAIL_ENGINE_REPORTS_DIR ?? join(dataDir, 'reports'),
    httpEnabled: parseBooleanEnv(env.EMAIL_ENGINE_HTTP, true),
    httpHost: env.EMAIL_ENGINE_HOST ?? '127.0.0.1',
    httpPort: parsePositiveIntEnv(env.EMAIL_ENGINE_PORT, 8787, 'EMAIL_ENGINE_PORT'),
    apiToken: env.EMAIL_ENGINE_API_TOKEN ?? null,
    workerIntervalMs: parsePositiveIntEnv(env.EMAIL_ENGINE_WORK_INTERVAL_SECONDS, 5, 'EMAIL_ENGINE_WORK_INTERVAL_SECONDS') * 1000,
    syncIntervalMs: parsePositiveIntEnv(env.EMAIL_ENGINE_SYNC_INTERVAL_SECONDS, 60, 'EMAIL_ENGINE_SYNC_INTERVAL_SECONDS') * 1000,
    reportIntervalMs: parsePositiveIntEnv(env.EMAIL_ENGINE_REPORT_INTERVAL_SECONDS, 1800, 'EMAIL_ENGINE_REPORT_INTERVAL_SECONDS') * 1000,
    dailyReportHour: parsePositiveIntEnv(env.EMAIL_ENGINE_DAILY_REPORT_HOUR, 20, 'EMAIL_ENGINE_DAILY_REPORT_HOUR'),
    catalogUrl: env.EMAIL_CATALOG_URL ?? null,
  };
}

export async function startEngine(options: {
  env?: NodeJS.ProcessEnv;
  configPath?: string;
  logger?: ReturnType<typeof createLogger>;
}): Promise<{ core: EngineCore; worker: EngineWorker; sync: InboxSyncService; reports: ReportService; http: HttpServerHandle | null; shutdown: () => Promise<void> }> {
  const env = options.env ?? process.env;
  const logger = options.logger ?? createLogger({ level: (env.EMAIL_LOG_LEVEL as 'info') ?? 'info' });
  const services = await buildServices({ env, ...(options.configPath === undefined ? {} : { configPath: options.configPath }), logger });
  const dataDir = services.config.dataDir;
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });

  const engineOptions = parseEngineEnv(env, dataDir);
  const db = await createEngineDatabase({ url: engineOptions.dbPath, logger });
  const registry = new AccountRegistry(db, logger);
  await registry.seedFromResolved(services.config.accounts);
  const grants = new GrantService(db);
  const jobs = new JobQueue(db, grants);
  const events = new EventService(db);
  // V0.4.4 P1-02: durable submission budget / authorization expiry (env-driven).
  const budget = SendBudget.fromEnv(env);

  const worker = new EngineWorker({
    db,
    jobs,
    registry,
    drafts: services.drafts,
    approvals: services.approvals,
    policy: services.policy,
    budget,
    events,
    logger,
    options: {
      pollIntervalMs: engineOptions.workerIntervalMs,
      backoffBaseMs: 30_000,
      backoffCapMs: 3_600_000,
      staleSendingRecoveryMs: 120_000,
    },
  });

  const sync = new InboxSyncService({
    db,
    registry,
    grants,
    events,
    logger,
    options: { maxMessagesPerPass: 50, maxBodyChars: 20_000 },
    catalogUrl: engineOptions.catalogUrl,
  });

  const reports = new ReportService({
    db,
    registry,
    events,
    logger,
    options: {
      reportsDir: engineOptions.reportsDir,
      progressIntervalMs: engineOptions.reportIntervalMs,
      dailyReportHour: engineOptions.dailyReportHour,
    },
  });

  const core = new EngineCore({
    db,
    registry,
    grants,
    jobs,
    events,
    sync,
    reports,
    drafts: services.drafts,
    approvals: services.approvals,
    policy: services.policy,
    budget,
    logger,
  });

  await reports.recordRunStart();
  worker.start();
  reports.start();

  let syncTimer: NodeJS.Timeout | null = null;
  const runSyncPass = async (): Promise<void> => {
    try {
      registry.rollDailyCountersIfNeeded();
      const accounts = (await registry.list()).filter((account) => account.account_status === 'active');
      for (const account of accounts) {
        const result = await sync.syncAccount(account);
        if (result.errors.length > 0) {
          logger.warn('sync_pass_errors', { account_id: account.account_id, errors: result.errors.slice(0, 3) });
        }
        if (result.stored > 0 || result.bounces > 0) {
          logger.info('sync_pass', {
            account_id: account.account_id,
            stored: result.stored,
            bounces: result.bounces,
            replies: result.customerReplies,
            auto: result.autoRepliesQueued,
          });
        }
      }
      sync.heartbeat();
    } catch (error) {
      logger.error('sync_pass_error', { error: String(error).slice(0, 300) });
    }
  };
  const scheduleSync = (): void => {
    syncTimer = setTimeout(async () => {
      await runSyncPass();
      if (shuttingDown === false) {
        scheduleSync();
      }
    }, engineOptions.syncIntervalMs);
  };
  void runSyncPass();
  scheduleSync();

  let http: HttpServerHandle | null = null;
  if (engineOptions.httpEnabled) {
    http = createHttpServer({
      core,
      host: engineOptions.httpHost,
      port: engineOptions.httpPort,
      apiToken: engineOptions.apiToken,
      logger,
    });
  }

  let shuttingDown = false;
  const shutdown = async (): Promise<void> => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    logger.info('engine_stopping', {});
    worker.stop();
    reports.stop();
    if (syncTimer !== null) {
      clearTimeout(syncTimer);
      syncTimer = null;
    }
    await reports.recordRunStop();
    await reports.writeRuntimeReport();
    if (http !== null) {
      await new Promise<void>((resolve) => http?.server.close(() => resolve()));
    }
    await registry.closeAll();
    await closeServices(services);
    db.close();
    logger.info('engine_stopped', {});
  };

  process.on('SIGTERM', () => {
    void shutdown().then(() => process.exit(0));
  });
  process.on('SIGINT', () => {
    void shutdown().then(() => process.exit(0));
  });

  logger.info('engine_started', {
    pid: process.pid,
    accounts: (await registry.list()).length,
    http: engineOptions.httpEnabled ? `${engineOptions.httpHost}:${engineOptions.httpPort}` : 'disabled',
    db: engineOptions.dbPath,
  });

  return { core, worker, sync, reports, http, shutdown };
}

/** CLI entry: `node dist/engine.js` */
export async function main(): Promise<void> {
  await startEngine({});
}

const isDirectRun = process.argv[1] !== undefined && /engine[\\/](main\.)?js$/.test(process.argv[1]);
if (isDirectRun) {
  void main();
}
