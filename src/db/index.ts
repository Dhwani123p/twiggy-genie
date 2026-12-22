// Database access: real Postgres when DATABASE_URL is set (Neon, Supabase...),
// otherwise embedded Postgres via PGlite so the project runs with zero setup.
import { readFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { config } from '../config.js';

export interface Db {
  query<T = any>(sql: string, params?: unknown[]): Promise<T[]>;
  /** Runs fn inside a transaction. */
  tx<R>(fn: (q: Db['query']) => Promise<R>): Promise<R>;
  exec(sql: string): Promise<void>;
  close(): Promise<void>;
}

let dbPromise: Promise<Db> | null = null;

export function getDb(): Promise<Db> {
  if (!dbPromise) dbPromise = open();
  return dbPromise;
}

/** For tests: replace the singleton with a fresh in-memory database. */
export function resetDbForTests() {
  dbPromise = openPglite('memory://');
  return dbPromise;
}

async function open(): Promise<Db> {
  const db = config.databaseUrl ? await openPg(config.databaseUrl) : await openPglite(config.pgliteDir);
  return db;
}

async function openPg(url: string): Promise<Db> {
  const pg = await import('pg');
  const pool = new pg.default.Pool({
    connectionString: url,
    max: 5,
    ssl: /localhost|127\.0\.0\.1/.test(url) ? undefined : true, // verify the server certificate
    connectionTimeoutMillis: 15_000,
  });
  // Serverless Postgres drops idle connections when it suspends. Without a listener that would crash the process.
  pool.on('error', (e) => console.warn('[db] idle connection closed:', e.message));
  const db: Db = {
    async query(sql, params = []) {
      const r = await pool.query(sql, params as any[]);
      return r.rows;
    },
    async tx(fn) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const out = await fn(async (sql, params = []) => (await client.query(sql, params as any[])).rows);
        await client.query('COMMIT');
        return out;
      } catch (e) {
        await client.query('ROLLBACK');
        throw e;
      } finally {
        client.release();
      }
    },
    async exec(sql) {
      await pool.query(sql);
    },
    close: () => pool.end(),
  };
  await migrate(db);
  return db;
}

async function openPglite(dir: string): Promise<Db> {
  const { PGlite } = await import('@electric-sql/pglite');
  if (dir !== 'memory://') mkdirSync(dir, { recursive: true });
  const pg = new PGlite(dir === 'memory://' ? undefined : dir);
  // PGlite is single-connection: serialise transactions so they never interleave.
  let chain: Promise<unknown> = Promise.resolve();
  const db: Db = {
    async query(sql, params = []) {
      await chain;
      const r = await pg.query(sql, params as any[]);
      return r.rows as any[];
    },
    tx(fn) {
      const run = chain.then(() =>
        pg.transaction(async (t) => fn(async (sql, params = []) => (await t.query(sql, params as any[])).rows as any[])),
      );
      chain = run.catch(() => undefined);
      return run;
    },
    async exec(sql) {
      await chain;
      await pg.exec(sql);
    },
    close: () => pg.close(),
  };
  await migrate(db);
  return db;
}

async function migrate(db: Db) {
  const here = path.dirname(fileURLToPath(import.meta.url));
  await db.exec(readFileSync(path.join(here, 'schema.sql'), 'utf8'));
  await seedIfEmpty(db);
}

async function seedIfEmpty(db: Db) {
  const [{ n }] = await db.query<{ n: number }>('SELECT count(*)::int AS n FROM restaurants');
  if (n > 0) return;
  const { seed } = await import('./seed.js');
  await seed(db);
}
