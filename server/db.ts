import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Pool } from 'pg';
import { Pool as PgPool } from 'pg';

const MIGRATION_DIRECTORY = fileURLToPath(new URL('./migrations/', import.meta.url));

export async function runMigrations(pool: Pool, directory = MIGRATION_DIRECTORY): Promise<void> {
  const files = (await readdir(directory)).filter(name => /^\d+_[a-z0-9_-]+\.sql$/i.test(name)).sort();
  // One transaction per migration. Acquire the same database-local lock before
  // bootstrapping the ledger and before every existence check. A waiter reads
  // the previous commit under READ COMMITTED, even on a brand new database.
  for (const name of [null, ...files]) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
      await client.query('SELECT pg_advisory_xact_lock(1313296973, 1)');
      if (name === null) {
        await client.query('CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
      } else {
        const exists = await client.query('SELECT 1 FROM schema_migrations WHERE name = $1', [name]);
        if (!exists.rowCount) {
          await client.query(await readFile(join(directory, name), 'utf8'));
          await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [name]);
        }
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally { client.release(); }
  }
}

export function createPool(connectionString = process.env.DATABASE_URL): Pool {
  if (!connectionString) throw new Error('DATABASE_URL is required when account persistence is enabled');
  return new PgPool({ connectionString, max: 12, idleTimeoutMillis: 30_000, connectionTimeoutMillis: 5_000 });
}
