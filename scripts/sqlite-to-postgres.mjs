#!/usr/bin/env node
/**
 * One-shot migration: local SQLite engine.db -> PostgreSQL (Neon).
 *
 * Usage:
 *   DATABASE_URL=postgres://... node scripts/sqlite-to-postgres.mjs [sqlite路径]
 *
 * - Reads every engine table from the SQLite file (node:sqlite) and inserts
 *   rows into PostgreSQL through the @neondatabase/serverless HTTP driver.
 * - Idempotent: INSERT ... ON CONFLICT DO NOTHING by primary/unique keys, so
 *   re-running never duplicates rows.
 * - After data load, advances BIGSERIAL sequences (events/engine_runs/...)
 *   so future auto-inserts do not collide with migrated ids.
 * - NEVER prints or logs the connection string.
 */
import { Buffer } from 'node:buffer';
import { DatabaseSync } from 'node:sqlite';

import { neon } from '@neondatabase/serverless';

const TABLES = [
  'engine_meta',
  'accounts',
  'grants',
  'jobs',
  'messages',
  'pending_items',
  'events',
  'heartbeats',
  'engine_runs',
  'projects',
  'threads',
  'drafts',
  'suppressions',
  'quota_usage',
  'sync_cursors',
  'worker_runs',
  'reports',
];

// Tables with auto-increment PKs whose sequences must be advanced after load.
const AUTO_PK = {
  events: 'event_id',
  engine_runs: 'run_id',
  suppressions: 'suppression_id',
  quota_usage: 'quota_id',
  sync_cursors: 'cursor_id',
  worker_runs: 'run_id',
  reports: 'report_id',
};

const CHUNK_ROWS = 100;

function quoteIdent(name) {
  if (!/^[a-z_][a-z0-9_]*$/i.test(name)) {
    throw new Error(`Refusing to migrate unexpected table/column name: ${name}`);
  }
  return `"${name}"`;
}

function buildChunkInsert(table, columns, rows) {
  // rows: array of value-arrays; produces a single multi-row INSERT statement.
  const valuesSql = [];
  const params = [];
  for (const row of rows) {
    const start = params.length;
    const placeholders = row.map((_, index) => `$${start + index + 1}`);
    valuesSql.push(`(${placeholders.join(', ')})`);
    params.push(...row);
  }
  const text =
    `INSERT INTO ${quoteIdent(table)} (${columns.map(quoteIdent).join(', ')}) ` +
    `VALUES ${valuesSql.join(', ')} ON CONFLICT DO NOTHING`;
  return { text, params };
}

async function main() {
  const databaseUrl = process.env.DATABASE_URL;
  if (databaseUrl === undefined || databaseUrl.length === 0) {
    console.error('ERROR: DATABASE_URL is required (postgres://...). The URL value is never printed.');
    process.exit(1);
  }
  const sqlitePath = process.argv[2] ?? 'engine.db';

  const sqlite = new DatabaseSync(sqlitePath);
  const sql = neon(databaseUrl);

  let totalRows = 0;
  for (const table of TABLES) {
    let rows;
    try {
      rows = sqlite.prepare(`SELECT * FROM ${quoteIdent(table)}`).all();
    } catch {
      console.log(`${table}: table missing in SQLite (skipped)`);
      continue;
    }
    if (rows.length === 0) {
      console.log(`${table}: 0 rows (skipped)`);
      continue;
    }
    const columns = Object.keys(rows[0]);
    let migrated = 0;
    for (let start = 0; start < rows.length; start += CHUNK_ROWS) {
      const chunk = rows.slice(start, start + CHUNK_ROWS).map((row) =>
        columns.map((column) => {
          const value = row[column];
          return value === undefined ? null : (value instanceof Uint8Array ? Buffer.from(value) : value);
        }),
      );
      const { text, params } = buildChunkInsert(table, columns, chunk);
      await sql.query(text, params);
      migrated += chunk.length;
    }
    totalRows += migrated;
    console.log(`${table}: ${migrated} row(s)`);
  }

  // Advance sequences so future auto-generated ids do not collide with migrated rows.
  for (const [table, column] of Object.entries(AUTO_PK)) {
    try {
      await sql.query(
        `SELECT setval(pg_get_serial_sequence('${table}', '${column}'), ` +
        `GREATEST((SELECT COALESCE(MAX(${quoteIdent(column)}), 0) FROM ${quoteIdent(table)}), 1))`,
      );
    } catch (error) {
      // Table without a sequence (not created yet) — non-fatal.
      console.log(`${table}: sequence not advanced (${error instanceof Error ? error.message.split('\n')[0] : 'unknown error'})`);
    }
  }

  console.log(`Migration complete: ${totalRows} row(s) across ${TABLES.length} table(s).`);
}

main().catch((error) => {
  // NeonDbError messages never contain the connection string.
  console.error('Migration failed:', error instanceof Error ? error.message : String(error));
  process.exit(1);
});
