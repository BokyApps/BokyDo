import { readMigrationFiles } from 'drizzle-orm/migrator';
import { connectDb, MIGRATIONS_DIR, runMigrations, type DbHandle } from '../db/client.js';

function resolveTestDatabaseUrl(): string | undefined {
  const raw = process.env.BOKYDO_TEST_DATABASE_URL;
  if (!raw) return undefined;
  const prefix = process.env.BOKYDO_TEST_WORKER_DB_PREFIX;
  const poolId = process.env.VITEST_POOL_ID;
  if (!prefix || !poolId) return raw;
  const count = Number(process.env.BOKYDO_TEST_WORKER_COUNT ?? '0');
  const slot = Number(poolId);
  if (!Number.isInteger(slot) || slot < 1 || (count > 0 && slot > count)) return raw;
  const url = new URL(raw);
  url.pathname = `/${prefix}${slot}`;
  return url.toString();
}

export const TEST_DATABASE_URL = resolveTestDatabaseUrl();

const EXPECTED_MIGRATIONS = readMigrationFiles({ migrationsFolder: MIGRATIONS_DIR }).length;

async function truncatePublicTables(handle: DbHandle): Promise<void> {
  await handle.sql.unsafe(
    "do $$ declare tbls text; begin select string_agg(format('%I.%I', schemaname, tablename), ', ') into tbls from pg_tables where schemaname = 'public'; if tbls is not null then execute 'truncate table ' || tbls || ' restart identity cascade'; end if; end $$;",
  );
}

let schemaVerified = false;

/**
 * Fresh, migrated database. Reuses the already-migrated worker schema via `TRUNCATE ... RESTART
 * IDENTITY CASCADE` and transparently falls back to a full drop + migrate if the schema is missing
 * or was altered (e.g., after backup/restore or custom DDL checks).
 */
export async function freshDb(): Promise<DbHandle> {
  if (!TEST_DATABASE_URL) throw new Error('BOKYDO_TEST_DATABASE_URL not set');
  const handle = connectDb(TEST_DATABASE_URL);
  if (schemaVerified) {
    try {
      await truncatePublicTables(handle);
      return handle;
    } catch {
      schemaVerified = false;
    }
  }

  const [migTable] = (await handle.sql`
    select count(*)::int as n
    from pg_tables
    where schemaname = 'drizzle' and tablename = '__drizzle_migrations'
  `) as unknown as [{ n: number }];
  if (migTable?.n === 1) {
    const [migCount] = (await handle.sql`
      select count(*)::int as n from drizzle.__drizzle_migrations
    `) as unknown as [{ n: number }];
    const [pubCount] = (await handle.sql`
      select count(*)::int as n from pg_tables where schemaname = 'public'
    `) as unknown as [{ n: number }];
    if (migCount?.n === EXPECTED_MIGRATIONS && (pubCount?.n ?? 0) > 0) {
      await truncatePublicTables(handle);
      schemaVerified = true;
      return handle;
    }
  }

  await handle.sql.unsafe(
    'drop schema if exists public cascade; drop schema if exists drizzle cascade; create schema public;',
  );
  await runMigrations(handle.db);
  schemaVerified = true;
  return handle;
}
