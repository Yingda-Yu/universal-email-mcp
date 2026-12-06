import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { EngineDatabase, SCHEMA_VERSION } from '../../src/engine/db.js';
import { PgEngineDatabase, PG_DDL_STATEMENTS, toPgParams, toPgSql } from '../../src/engine/pg.js';
import { createEngineDatabase, isPostgresUrl } from '../../src/engine/store-factory.js';
import { silentLogger } from '../../src/core/logger.js';

describe('toPgSql placeholder conversion', () => {
  it('converts sequential ? placeholders to $n', () => {
    expect(toPgSql('SELECT * FROM jobs WHERE status = ? AND project_id = ?')).toBe(
      'SELECT * FROM jobs WHERE status = $1 AND project_id = $2',
    );
  });

  it('leaves statements without placeholders unchanged', () => {
    expect(toPgSql('SELECT COUNT(*) AS n FROM jobs')).toBe('SELECT COUNT(*) AS n FROM jobs');
  });

  it('handles a single placeholder in a LIKE expression', () => {
    expect(toPgSql(`SELECT * FROM jobs WHERE sent_at LIKE ? || '%'`)).toBe(
      `SELECT * FROM jobs WHERE sent_at LIKE $1 || '%'`,
    );
  });

  it('numbers every ? occurrence in order', () => {
    expect(toPgSql('VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')).toBe(
      'VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)',
    );
  });

  it('works inside INSERT ... ON CONFLICT statements', () => {
    const input =
      'INSERT INTO engine_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO NOTHING';
    expect(toPgSql(input)).toBe(
      'INSERT INTO engine_meta (key, value) VALUES ($1, $2) ON CONFLICT(key) DO NOTHING',
    );
  });
});

describe('toPgParams conversion', () => {
  it('converts Uint8Array params to Buffer and passes the rest through', () => {
    const bytes = new Uint8Array([1, 2, 3]);
    const result = toPgParams(['text', 42, null, bytes]);
    expect(result[0]).toBe('text');
    expect(result[1]).toBe(42);
    expect(result[2]).toBeNull();
    expect(Buffer.isBuffer(result[3])).toBe(true);
    expect((result[3] as Buffer).equals(Buffer.from([1, 2, 3]))).toBe(true);
  });
});

describe('PG DDL generation', () => {
  const allDdl = PG_DDL_STATEMENTS.join('\n');

  it('contains all P0-04 tables', () => {
    for (const table of [
      'projects', 'accounts', 'grants', 'jobs', 'messages', 'threads', 'drafts',
      'suppressions', 'quota_usage', 'sync_cursors', 'worker_runs', 'events', 'reports',
    ]) {
      expect(allDdl).toContain(`CREATE TABLE IF NOT EXISTS ${table} (`);
    }
    // Original engine tables keep their historical names.
    expect(allDdl).toContain('CREATE TABLE IF NOT EXISTS engine_meta (');
    expect(allDdl).toContain('CREATE TABLE IF NOT EXISTS engine_runs (');
    expect(allDdl).toContain('CREATE TABLE IF NOT EXISTS heartbeats (');
  });

  it('uses BIGSERIAL for auto-increment ids and never AUTOINCREMENT', () => {
    expect(allDdl).toContain('event_id BIGSERIAL PRIMARY KEY');
    expect(allDdl).toContain('run_id BIGSERIAL PRIMARY KEY');
    expect(allDdl).not.toContain('AUTOINCREMENT');
  });

  it('is fully idempotent (IF NOT EXISTS everywhere)', () => {
    expect(PG_DDL_STATEMENTS.every((statement) => !/CREATE (TABLE|INDEX)(?! IF NOT EXISTS)/.test(statement))).toBe(true);
    // Indexes mirror the SQLite schema (jobs/messages/events).
    for (const table of ['jobs', 'messages', 'events']) {
      expect(allDdl).toMatch(new RegExp(`CREATE INDEX IF NOT EXISTS \\w+ ON ${table}\\(`));
    }
  });

  it('records schema_version 4 (P0-03 pending_actions + V0.4.4 send budget tables)', () => {
    expect(SCHEMA_VERSION).toBe(4);
    expect(allDdl).toContain("'schema_version', '4'");
    expect(allDdl).toContain('CREATE TABLE IF NOT EXISTS pending_actions (');
    expect(allDdl).toContain('CREATE TABLE IF NOT EXISTS send_budget (');
    expect(allDdl).toContain('CREATE TABLE IF NOT EXISTS send_submissions (');
  });
});

describe('PgEngineDatabase metadata (no live connection)', () => {
  // Fake credentials only — constructing the store never opens a connection.
  it('declares the postgres dialect and row-lock support', () => {
    const store = new PgEngineDatabase('postgres://user:placeholder@localhost:5432/testdb', silentLogger());
    expect(store.dialect).toBe('postgres');
    expect(store.supportsRowLock).toBe(true);
    store.close();
  });

  it('supports the postgresql:// URL scheme in the factory classifier', () => {
    expect(isPostgresUrl('postgres://user@host/db')).toBe(true);
    expect(isPostgresUrl('postgresql://user@host/db')).toBe(true);
    expect(isPostgresUrl('/tmp/engine.db')).toBe(false);
    expect(isPostgresUrl('./data/engine.db')).toBe(false);
  });
});

describe('SQLite store via factory (async contract)', () => {
  let dataDir: string;
  let storePath: string;

  beforeAll(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'email-pg-store-test-'));
    storePath = join(dataDir, 'engine.db');
  });

  afterAll(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('returns an EngineDatabase for file paths with sqlite dialect', async () => {
    const store = await createEngineDatabase({ url: storePath, logger: silentLogger() });
    expect(store.dialect).toBe('sqlite');
    expect(store.supportsRowLock).toBe(false);
    expect(store).toBeInstanceOf(EngineDatabase);
    await store.close();
  });

  it('creates the schema-v4 target tables on the SQLite side too', async () => {
    const store = await createEngineDatabase({ url: join(dataDir, 'schema4.db'), logger: silentLogger() });
    for (const table of ['projects', 'threads', 'drafts', 'pending_actions', 'suppressions', 'quota_usage', 'sync_cursors', 'reports', 'send_budget', 'send_submissions']) {
      const row = await store.get(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`,
        table,
      );
      expect(row, table).toBeDefined();
    }
    const version = await store.get(`SELECT value FROM engine_meta WHERE key = 'schema_version'`);
    expect(String(version?.value)).toBe('4');
    await store.close();
  });

  it('run/get/all/transaction are promise-based and behave as before', async () => {
    const store = await createEngineDatabase({ url: join(dataDir, 'async.db'), logger: silentLogger() });
    await store.run('INSERT INTO projects (id, name, created_at) VALUES (?, ?, ?)', 'p1', 'Project One', '2026-01-01T00:00:00Z');
    const row = await store.get('SELECT name FROM projects WHERE id = ?', 'p1');
    expect(row?.name).toBe('Project One');
    expect(await store.get('SELECT name FROM projects WHERE id = ?', 'missing')).toBeUndefined();
    const rows = await store.all('SELECT id FROM projects');
    expect(rows.length).toBe(1);

    const inside = await store.transaction(async () => {
      await store.run('INSERT INTO projects (id, name, created_at) VALUES (?, ?, ?)', 'p2', 'Project Two', '2026-01-02T00:00:00Z');
      return await store.get('SELECT COUNT(*) AS n FROM projects');
    });
    expect(Number(inside?.n)).toBe(2);

    await expect(store.transaction(async () => {
      await store.run('INSERT INTO projects (id, name, created_at) VALUES (?, ?, ?)', 'p3', 'Project Three', '2026-01-03T00:00:00Z');
      throw new Error('rollback me');
    })).rejects.toThrow('rollback me');
    expect(Number((await store.get('SELECT COUNT(*) AS n FROM projects WHERE id = ?', 'p3'))?.n)).toBe(0);
    await store.close();
  });

  it('run() reports affected rows for mutations', async () => {
    const store = await createEngineDatabase({ url: join(dataDir, 'affected.db'), logger: silentLogger() });
    await store.run('INSERT INTO projects (id, name, created_at) VALUES (?, ?, ?)', 'p1', 'Project One', '2026-01-01T00:00:00Z');
    const updated = await store.run(`UPDATE projects SET name = 'Renamed' WHERE id = ?`, 'p1');
    expect(updated.affected).toBe(1);
    const missed = await store.run(`UPDATE projects SET name = 'Renamed' WHERE id = ?`, 'missing');
    expect(missed.affected).toBe(0);
    await store.close();
  });
});
