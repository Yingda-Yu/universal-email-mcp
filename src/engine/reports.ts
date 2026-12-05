import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { EmailStore } from './db.js';
import type { EventService } from './events.js';
import type { AccountRegistry } from './registry.js';
import { nowIso } from './ids.js';
import type { Logger } from '../core/logger.js';

/**
 * Proactive reporting & alerting.
 *
 * - Every 30 minutes: progress report file (sent / failed / pending /
 *   new replies / account anomalies / service state / why targets missed).
 * - Daily digest at EMAIL_ENGINE_DAILY_REPORT_HOUR (local time).
 * - Alerts: AUTH_FAILED, account limits, worker stop, repeated sync
 *   failures — persisted to events + alert files. Never silent.
 *
 * Also maintains RUNTIME_24H_REPORT.md with uptime stats since engine start
 * (process restarts counted via engine_runs) — it becomes the 24h stability
 * report after a full day of continuous running.
 */

export interface ReportOptions {
  reportsDir: string;
  progressIntervalMs: number;
  dailyReportHour: number;
}

export interface SnapshotStats {
  ts: string;
  uptimeSeconds: number;
  sentToday: number;
  sentTotal: number;
  failed: number;
  deferred: number;
  unknown: number;
  pendingJobs: number;
  openPendingItems: number;
  newInbound24h: number;
  accounts: Array<{ account_id: string; project_id: string; status: string; smtp_status: string; imap_status: string; sent_today: number; daily_limit: number; last_error: string | null }>;
  workerAlive: boolean;
  syncHeartbeatAgeSeconds: number | null;
  recentAlerts: Array<{ ts: string; level: string; event_type: string; message: string }>;
}

/** Pure snapshot computation — usable from the daemon and from stdio tools. */
export async function computeSnapshot(deps: {
  db: EmailStore;
  registry: AccountRegistry;
  events: EventService;
  startedAt: number;
}): Promise<SnapshotStats> {
  const { db, registry, events, startedAt } = deps;
  const today = nowIso().slice(0, 10);
  const sentToday = Number((await db.get(
    `SELECT COUNT(*) AS n FROM jobs WHERE status = 'SENT' AND sent_at LIKE ? || '%'`, today))?.n ?? 0);
  const sentTotal = Number((await db.get(`SELECT COUNT(*) AS n FROM jobs WHERE status = 'SENT'`))?.n ?? 0);
  const failed = Number((await db.get(`SELECT COUNT(*) AS n FROM jobs WHERE status = 'FAILED'`))?.n ?? 0);
  const deferred = Number((await db.get(`SELECT COUNT(*) AS n FROM jobs WHERE status = 'DEFERRED'`))?.n ?? 0);
  const unknown = Number((await db.get(`SELECT COUNT(*) AS n FROM jobs WHERE status = 'UNKNOWN'`))?.n ?? 0);
  const pendingJobs = Number((await db.get(
    `SELECT COUNT(*) AS n FROM jobs WHERE status IN ('QUEUED','APPROVED','SENDING','DEFERRED')`))?.n ?? 0);
  const openPendingItems = Number((await db.get(
    `SELECT COUNT(*) AS n FROM pending_items WHERE status = 'open'`))?.n ?? 0);
  const dayAgo = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
  const newInbound24h = Number((await db.get(
    `SELECT COUNT(*) AS n FROM messages WHERE direction = 'inbound' AND created_at >= ?`, dayAgo))?.n ?? 0);
  const syncBeat = await db.get(`SELECT ts FROM heartbeats WHERE role = 'sync'`);
  const syncHeartbeatAgeSeconds =
    syncBeat === undefined ? null : Math.round((Date.now() - Date.parse(String(syncBeat.ts))) / 1000);
  const workerBeat = await db.get(`SELECT ts, pid FROM heartbeats WHERE role = 'worker'`);
  const workerAlive =
    workerBeat !== undefined &&
    Date.now() - Date.parse(String(workerBeat.ts)) < 120_000;
  return {
    ts: nowIso(),
    uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
    sentToday,
    sentTotal,
    failed,
    deferred,
    unknown,
    pendingJobs,
    openPendingItems,
    newInbound24h,
    accounts: (await registry.list()).map((account) => ({
      account_id: account.account_id,
      project_id: account.project_id,
      status: account.account_status,
      smtp_status: account.smtp_status,
      imap_status: account.imap_status,
      sent_today: account.sent_today,
      daily_limit: account.daily_limit,
      last_error: account.last_error,
    })),
    workerAlive,
    syncHeartbeatAgeSeconds,
    recentAlerts: (await events.recent(20)).filter((event) => event.level !== 'info'),
  };
}

export class ReportService {
  private readonly db: EmailStore;
  private readonly registry: AccountRegistry;
  private readonly events: EventService;
  private readonly logger: Logger;
  private readonly options: ReportOptions;
  private startedAt: number;
  private timer: NodeJS.Timeout | null = null;
  private lastDailyDate: string | null = null;
  private lastAlertCheck: number = Date.now();

  constructor(deps: { db: EmailStore; registry: AccountRegistry; events: EventService; logger: Logger; options: ReportOptions }) {
    this.db = deps.db;
    this.registry = deps.registry;
    this.events = deps.events;
    this.logger = deps.logger;
    this.options = deps.options;
    this.startedAt = Date.now();
  }

  start(): void {
    mkdirSync(this.options.reportsDir, { recursive: true, mode: 0o700 });
    const tick = async (): Promise<void> => {
      try {
        await this.generateProgressReport();
        await this.checkAlerts();
        await this.maybeDailyReport();
        await this.writeRuntimeReport();
      } catch (error) {
        this.logger.error('report_tick_error', { error: String(error).slice(0, 300) });
      }
      this.timer = setTimeout(tick, this.options.progressIntervalMs);
    };
    this.timer = setTimeout(tick, 5_000);
    this.logger.info('reports_started', { interval_ms: this.options.progressIntervalMs, dir: this.options.reportsDir });
  }

  stop(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  snapshot(): Promise<SnapshotStats> {
    return computeSnapshot({
      db: this.db,
      registry: this.registry,
      events: this.events,
      startedAt: this.startedAt,
    });
  }

  private async workerAlive(): Promise<boolean> {
    const beat = await this.db.get(`SELECT ts, pid FROM heartbeats WHERE role = 'worker'`);
    if (beat === undefined) {
      return false;
    }
    const ageMs = Date.now() - Date.parse(String(beat.ts));
    return ageMs < 120_000 && Number(beat.pid) === process.pid;
  }

  async generateProgressReport(): Promise<string> {
    const stats = await this.snapshot();
    const now = new Date();
    mkdirSync(this.options.reportsDir, { recursive: true, mode: 0o700 });
    const stamp = now.toISOString().slice(0, 16).replace(/[:T]/g, '-');
    const lines: string[] = [
      `# 邮件引擎进度报告 ${now.toISOString()}`,
      '',
      `- 引擎运行时长：${Math.floor(stats.uptimeSeconds / 60)} 分钟`,
      `- Worker 存活：${stats.workerAlive ? '是' : '否'}`,
      `- 今日已发送：${stats.sentToday} 封（累计 ${stats.sentTotal}）`,
      `- 发送失败：${stats.failed}｜延迟重试：${stats.deferred}｜结果未知(需人工)：${stats.unknown}`,
      `- 未完成任务：${stats.pendingJobs}`,
      `- 24h 新收件：${stats.newInbound24h}｜待人工处理事项：${stats.openPendingItems}`,
      '',
      '## 账号状态',
      '',
      '| 账号 | 项目 | 状态 | SMTP | IMAP | 今日/限额 | 最近错误 |',
      '| --- | --- | --- | --- | --- | --- | --- |',
      ...stats.accounts.map((account) =>
        `| ${account.account_id} | ${account.project_id} | ${account.status} | ${account.smtp_status} | ${account.imap_status} | ${account.sent_today}/${account.daily_limit} | ${account.last_error ?? '-'} |`),
      '',
    ];
    if (stats.recentAlerts.length > 0) {
      lines.push('## 最近告警', '');
      for (const alert of stats.recentAlerts.slice(0, 10)) {
        lines.push(`- [${alert.ts}] ${alert.level.toUpperCase()} ${alert.event_type}${alert.message.length > 0 ? `: ${alert.message.slice(0, 160)}` : ''}`);
      }
      lines.push('');
    }
    const filename = `progress-${stamp}.md`;
    writeFileSync(join(this.options.reportsDir, filename), lines.join('\n'), { mode: 0o600 });
    return filename;
  }

  async maybeDailyReport(): Promise<void> {
    const now = new Date();
    const today = now.toISOString().slice(0, 10);
    if (now.getHours() !== this.options.dailyReportHour || this.lastDailyDate === today) {
      return;
    }
    this.lastDailyDate = today;
    const stats = await this.snapshot();
    const lines: string[] = [
      `# 每日邮件汇总 ${today}`,
      '',
      `- 今日发送：${stats.sentToday} 封`,
      `- 发送失败：${stats.failed}｜重试中：${stats.deferred}｜结果未知：${stats.unknown}`,
      `- 未完成任务：${stats.pendingJobs}`,
      `- 24h 新收件：${stats.newInbound24h}`,
      `- 待人工处理：${stats.openPendingItems}`,
      '',
      '## 账号明细',
      '',
      ...stats.accounts.map((account) =>
        `- ${account.account_id}（${account.project_id}）：${account.sent_today}/${account.daily_limit}，SMTP=${account.smtp_status}，IMAP=${account.imap_status}${account.last_error !== null ? `，最近错误=${account.last_error}` : ''}`),
      '',
      '## 未达标原因（如适用）',
      '',
    ];
    if (stats.pendingJobs > 0) {
      lines.push(`- 存在 ${stats.pendingJobs} 个未完成任务：检查账号凭证/网络/授权范围`);
    }
    if (stats.accounts.some((account) => account.smtp_status === 'auth_failed')) {
      lines.push('- 存在 SMTP 认证失败账号：需要 Owner 更新客户端授权密码');
    }
    if (lines[lines.length - 1] === '## 未达标原因（如适用）' || lines[lines.length - 1] === '') {
      lines.push('- 无明显未达标项');
    }
    const filename = `daily-${today}.md`;
    writeFileSync(join(this.options.reportsDir, filename), `${lines.join('\n')}\n`, { mode: 0o600 });
    await this.events.emit('info', 'daily_report', null, filename);
  }

  async checkAlerts(): Promise<void> {
    const since = new Date(this.lastAlertCheck).toISOString();
    this.lastAlertCheck = Date.now();
    const alerts = await this.events.openAlerts(since);
    const critical = alerts.filter((alert) =>
      alert.event_type.includes('auth') || alert.event_type.includes('failed') || alert.event_type.includes('unknown'));
    if (critical.length === 0) {
      return;
    }
    const stamp = nowIso().slice(0, 16).replace(/[:T]/g, '-');
    const lines = [
      `# ALERT ${stamp}`,
      '',
      ...critical.map((alert) => `- [${alert.ts}] ${alert.event_type} ${alert.ref ?? ''}: ${alert.message}`),
      '',
    ];
    try {
      mkdirSync(join(this.options.reportsDir, 'alerts'), { recursive: true, mode: 0o700 });
      writeFileSync(join(this.options.reportsDir, 'alerts', `alert-${stamp}.md`), lines.join('\n'), { mode: 0o600 });
    } catch (error) {
      this.logger.error('alert_write_failed', { error: String(error) });
    }
  }

  /** Rolling runtime report — becomes the 24h stability evidence. */
  async writeRuntimeReport(targetPath?: string): Promise<void> {
    const stats = await this.snapshot();
    const runs = await this.db.all('SELECT * FROM engine_runs ORDER BY run_id DESC LIMIT 10');
    const lines = [
      '# RUNTIME 稳定性报告（持续更新）',
      '',
      `- 引擎进程 PID：${process.pid}`,
      `- 本次启动时间：${new Date(this.startedAt).toISOString()}`,
      `- 本次运行时长：${(stats.uptimeSeconds / 3600).toFixed(2)} 小时`,
      `- 历史启动次数（最近10次）：`,
      ...runs.map((run) => `  - run#${run.run_id} start=${run.started_at} stop=${run.stopped_at ?? 'running'}`),
      '',
      `- 累计发送：${stats.sentTotal}｜今日：${stats.sentToday}`,
      `- 失败：${stats.failed}｜重试中：${stats.deferred}｜结果未知：${stats.unknown}`,
      `- 未完成任务：${stats.pendingJobs}`,
      `- Worker 存活：${stats.workerAlive ? '是' : '否'}`,
      `- Sync 心跳：${stats.syncHeartbeatAgeSeconds === null ? '无' : `${stats.syncHeartbeatAgeSeconds}s 前`}`,
      '',
      `> 说明：引擎每 30 分钟自动刷新本报告。连续运行满 24 小时后，本文件即为 24 小时稳定性证据（RUNTIME_24H_REPORT）。`,
      '',
      `更新时间：${stats.ts}`,
      '',
    ];
    const path = targetPath ?? join(this.options.reportsDir, 'RUNTIME_24H_REPORT.md');
    writeFileSync(path, lines.join('\n'), { mode: 0o600 });
  }

  async recordRunStart(): Promise<void> {
    await this.db.run('INSERT INTO engine_runs (started_at, pid) VALUES (?, ?)', nowIso(), process.pid);
  }

  async recordRunStop(): Promise<void> {
    await this.db.run(
      'UPDATE engine_runs SET stopped_at = ? WHERE stopped_at IS NULL AND pid = ?',
      nowIso(),
      process.pid,
    );
  }
}
