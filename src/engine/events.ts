import type { EmailStore } from './db.js';
import { nowIso } from './ids.js';

/**
 * Alert & audit event log. Every warn/error event is persisted so reports
 * and the admin console can show failures — the engine never fails silently.
 */

export type EventLevel = 'info' | 'warn' | 'error';

export class EventService {
  private readonly db: EmailStore;

  constructor(db: EmailStore) {
    this.db = db;
  }

  async emit(level: EventLevel, eventType: string, ref: string | null, message: string): Promise<void> {
    await this.db.run(
      'INSERT INTO events (ts, level, event_type, ref, message) VALUES (?, ?, ?, ?, ?)',
      nowIso(),
      level,
      eventType,
      ref,
      message.slice(0, 1000),
    );
  }

  async recent(limit = 100, level?: EventLevel): Promise<Array<{ ts: string; level: string; event_type: string; ref: string | null; message: string }>> {
    const rows =
      level === undefined
        ? await this.db.all('SELECT * FROM events ORDER BY event_id DESC LIMIT ?', Math.min(limit, 500))
        : await this.db.all('SELECT * FROM events WHERE level = ? ORDER BY event_id DESC LIMIT ?', level, Math.min(limit, 500));
    return rows.map((row) => ({
      ts: String(row.ts),
      level: String(row.level),
      event_type: String(row.event_type),
      ref: row.ref === null ? null : String(row.ref),
      message: String(row.message),
    }));
  }

  /** Open alerts = warn/error events not superseded by a later 'resolved' marker. */
  async openAlerts(sinceIso: string): Promise<Array<{ ts: string; level: string; event_type: string; ref: string | null; message: string }>> {
    const rows = await this.db.all(
      `SELECT * FROM events
       WHERE level IN ('warn','error') AND ts >= ? AND event_type NOT IN ('job_sent_resolved')
       ORDER BY event_id DESC LIMIT 200`,
      sinceIso,
    );
    return rows.map((row) => ({
      ts: String(row.ts),
      level: String(row.level),
      event_type: String(row.event_type),
      ref: row.ref === null ? null : String(row.ref),
      message: String(row.message),
    }));
  }
}
