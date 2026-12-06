import { availableParallelism } from 'node:os';
import postgres from 'postgres';
import { connectDb, runMigrations } from '../db/client.js';

/**
 * Integration tests acquire a session-level advisory lock on the configured database for the full
 * run so concurrent test invocations sharing the same Postgres instance serialize cleanly instead of
 * colliding on `CREATE DATABASE` / `bokydo_backup_old` / worker databases.
 *
 * Inside a run, migrations execute once into a template database which is then cloned into one
 * isolated database per Vitest worker (`<base>_w1` .. `<base>_wN`), giving each worker independent
 * tables, sequences, and database-scoped Postgres advisory locks.
 */
const LOCK = 'bokydo:test-database';
const SAFE_IDENT = /^[A-Za-z0-9_]+$/;

function quoteIdent(ident: string): string {
  if (!SAFE_IDENT.test(ident)) throw new Error(`Invalid database identifier: ${ident}`);
  return `"${ident}"`;
}

export default async function setup(): Promise<(() => Promise<void>) | undefined> {
  const url = process.env.BOKYDO_TEST_DATABASE_URL;
  if (!url) return undefined;

  const sql = postgres(url, { max: 1, max_lifetime: null, onnotice: () => undefined });
  const rows = (await sql`
    select pg_try_advisory_lock(hashtext(${LOCK})) as taken
  `) as unknown as { taken: boolean }[];
  if (!rows[0]?.taken) {
    console.log('Waiting for the shared test database (another test run is using it)…');
    await sql`select pg_advisory_lock(hashtext(${LOCK}))`;
  }

  const parsed = new URL(url);
  const baseDb = parsed.pathname.replace(/^\//, '');
  const workerCount = Math.min(4, Math.max(2, availableParallelism()));
  const createdDbs: string[] = [];

  if (SAFE_IDENT.test(baseDb) && baseDb.length <= 54) {
    const tplDb = `${baseDb}_tpl`;
    const workerPrefix = `${baseDb}_w`;
    try {
      // Clean up any leftover databases from an abnormally terminated run.
      for (let i = 1; i <= 8; i++) {
        const w = quoteIdent(`${workerPrefix}${i}`);
        // nosemgrep: semgrep.bokydo-no-dynamic-raw-sql -- validated worker identifier matching SAFE_IDENT
        await sql.unsafe(`drop database if exists ${w} with (force)`);
      }
      // nosemgrep: semgrep.bokydo-no-dynamic-raw-sql -- validated template identifier matching SAFE_IDENT
      await sql.unsafe(`drop database if exists ${quoteIdent(tplDb)} with (force)`);
      // nosemgrep: semgrep.bokydo-no-dynamic-raw-sql -- validated template identifier matching SAFE_IDENT
      await sql.unsafe(`create database ${quoteIdent(tplDb)}`);
      createdDbs.push(tplDb);

      const tplUrl = new URL(url);
      tplUrl.pathname = `/${tplDb}`;
      const tpl = connectDb(tplUrl.toString());
      try {
        await runMigrations(tpl.db);
      } finally {
        // Postgres refuses TEMPLATE cloning while any session remains connected to the template DB.
        await tpl.close();
      }

      for (let i = 1; i <= workerCount; i++) {
        const workerDb = `${workerPrefix}${i}`;
        // nosemgrep: semgrep.bokydo-no-dynamic-raw-sql -- validated worker/template identifiers matching SAFE_IDENT
        await sql.unsafe(`create database ${quoteIdent(workerDb)} template ${quoteIdent(tplDb)}`);
        createdDbs.push(workerDb);
      }
      process.env.BOKYDO_TEST_WORKER_DB_PREFIX = workerPrefix;
      process.env.BOKYDO_TEST_WORKER_COUNT = String(workerCount);
    } catch (err) {
      for (const dbName of createdDbs.reverse()) {
        // nosemgrep: semgrep.bokydo-no-dynamic-raw-sql -- validated identifier matching SAFE_IDENT
        await sql
          .unsafe(`drop database if exists ${quoteIdent(dbName)} with (force)`)
          .catch(() => {});
      }
      createdDbs.length = 0;
      delete process.env.BOKYDO_TEST_WORKER_DB_PREFIX;
      delete process.env.BOKYDO_TEST_WORKER_COUNT;
      const code = (err as { code?: string }).code;
      if (code !== '42501') {
        await sql`select pg_advisory_unlock(hashtext(${LOCK}))`.catch(() => {});
        await sql.end().catch(() => {});
        throw err;
      }
      console.warn('Postgres user lacks CREATEDB; falling back to single shared test database.');
    }
  }

  return async () => {
    for (const dbName of createdDbs.reverse()) {
      // nosemgrep: semgrep.bokydo-no-dynamic-raw-sql -- validated identifier matching SAFE_IDENT
      await sql
        .unsafe(`drop database if exists ${quoteIdent(dbName)} with (force)`)
        .catch(() => {});
    }
    await sql`select pg_advisory_unlock(hashtext(${LOCK}))`.catch(() => {});
    await sql.end();
  };
}
