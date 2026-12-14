import { config } from 'dotenv';
import { resolve, join } from 'path';
import { readdirSync, readFileSync } from 'fs';
import { Client } from 'pg';

export interface Migration {
  name: string;
  sql: string;
}

export interface MigrationClient {
  connect(): Promise<unknown>;
  query(
    text: string,
    values?: string[],
  ): Promise<{ rows: Array<{ name?: string; valid?: boolean; locked?: boolean }>; rowCount: number | null }>;
  end(): Promise<void>;
}

const LEGACY_A22_MIGRATION = '0007_change_log_compaction.sql';
const A22_MIGRATION = '0010_change_log_compaction.sql';
const A22_BASE_MIGRATION_COUNT = 6;
const MIGRATION_LOCK_SQL = `select pg_try_advisory_lock(hashtextextended('simplecrm:migration-runner', 0)) as locked`;
const MIGRATION_UNLOCK_SQL = `select pg_advisory_unlock(hashtextextended('simplecrm:migration-runner', 0))`;
const MIGRATION_LOCK_RETRY_MS = 50;

export function orderMigrations(migrations: readonly Migration[]): Migration[] {
  const numbered = migrations.map((migration) => {
    const match = /^(\d{4})_[a-z0-9][a-z0-9_-]*\.sql$/.exec(migration.name);
    if (!match) throw new Error(`Invalid migration filename: ${migration.name}`);
    return { migration, number: Number(match[1]) };
  }).sort((a, b) => a.number - b.number);

  let expected = 1;
  let previous: number | undefined;
  for (const { migration, number } of numbered) {
    if (number === previous) {
      throw new Error(`Duplicate migration number ${String(number).padStart(4, '0')}: ${migration.name}.`);
    }
    if (number !== expected) {
      const expectedName = String(expected).padStart(4, '0');
      throw new Error(`Migration sequence gap: expected ${expectedName} before ${migration.name}.`);
    }
    expected += 1;
    previous = number;
  }

  return numbered.map(({ migration }) => migration);
}

export interface PendingMigrationOptions {
  legacyA22SchemaVerified?: boolean;
}

export function pendingMigrations(
  migrations: readonly Migration[],
  appliedNames: readonly string[],
  options: PendingMigrationOptions = {},
): Migration[] {
  const available = new Set(migrations.map(({ name }) => name));
  const legacyA22Applied = appliedNames.includes(LEGACY_A22_MIGRATION);
  if (legacyA22Applied && appliedNames.includes(A22_MIGRATION)) {
    throw new Error('Migration ledger contains both legacy and canonical A22 entries.');
  }
  if (legacyA22Applied && !options.legacyA22SchemaVerified) {
    throw new Error('Legacy A22 migration cannot be accepted until its schema is verified.');
  }
  if (legacyA22Applied && !available.has(A22_MIGRATION)) {
    throw new Error(`Legacy A22 migration requires ${A22_MIGRATION} in this checkout.`);
  }

  const unknown = appliedNames.filter((name) => name !== LEGACY_A22_MIGRATION && !available.has(name));
  if (unknown.length) {
    throw new Error(`Applied migration is missing from this checkout: ${unknown.join(', ')}.`);
  }

  const applied = new Set(appliedNames.filter((name) => name !== LEGACY_A22_MIGRATION));
  if (legacyA22Applied) {
    const a22Index = migrations.findIndex(({ name }) => name === A22_MIGRATION);
    if (a22Index < A22_BASE_MIGRATION_COUNT) {
      throw new Error('Canonical migration sequence is invalid for legacy A22 reconciliation.');
    }
    const precedingMigrations = migrations.slice(0, a22Index);
    if (applied.size < A22_BASE_MIGRATION_COUNT) {
      throw new Error('Legacy A22 migration ledger is missing its required 0001–0006 prefix.');
    }
    const expectedApplied = precedingMigrations.slice(0, applied.size).map(({ name }) => name);
    if (
      applied.size > precedingMigrations.length ||
      expectedApplied.length !== applied.size ||
      expectedApplied.some((name) => !applied.has(name))
    ) {
      throw new Error('Legacy A22 migration ledger is not a contiguous prefix before A22.');
    }
    return migrations.filter(({ name }) => name !== A22_MIGRATION && !applied.has(name));
  }

  const expectedApplied = migrations.slice(0, applied.size).map(({ name }) => name);
  if (expectedApplied.length !== applied.size || expectedApplied.some((name) => !applied.has(name))) {
    throw new Error('Applied migrations are not a contiguous prefix of the migration sequence.');
  }

  return migrations.filter(({ name }) => !applied.has(name));
}

export function readMigrations(directory = join(__dirname, 'migrations')): Migration[] {
  return readdirSync(directory)
    .filter((name) => name.endsWith('.sql'))
    .map((name) => ({ name, sql: readFileSync(join(directory, name), 'utf8') }));
}

async function verifyLegacyA22Schema(client: MigrationClient): Promise<void> {
  const result = await client.query(`
    select
      to_regclass('public.sync_tenant_state') is not null
      and to_regclass('public.sync_resync_requests') is not null
      and to_regprocedure('public.assign_change_log_seq_after_tenant_lock()') is not null
      and exists (
        select 1 from pg_constraint
        where conrelid = to_regclass('public.users')
          and conname = 'users_tenant_id_id_key' and contype = 'u'
      )
      and exists (
        select 1 from pg_trigger
        where tgrelid = to_regclass('public.change_log')
          and tgname = 'change_log_assign_commit_order'
          and tgfoid = to_regprocedure('public.assign_change_log_seq_after_tenant_lock()')::oid
          and not tgisinternal and tgenabled in ('O', 'A')
      )
      and not exists (
        select 1 from pg_attrdef d
        join pg_attribute a on a.attrelid = d.adrelid and a.attnum = d.adnum
        where d.adrelid = to_regclass('public.change_log') and a.attname = 'seq'
      )
      and exists (
        select 1 from pg_class
        where oid = to_regclass('public.sync_tenant_state')
          and relrowsecurity and relforcerowsecurity
      )
      and exists (
        select 1 from pg_class
        where oid = to_regclass('public.sync_resync_requests')
          and relrowsecurity and relforcerowsecurity
      )
      and exists (
        select 1 from pg_attribute
        where attrelid = to_regclass('public.sync_tenant_state')
          and attname = 'compacted_through_seq'
          and atttypid = 'bigint'::regtype
          and not attisdropped
      )
      and (
        select count(*) = 3
        from pg_attribute
        where attrelid = to_regclass('public.sync_resync_requests')
          and attname in ('user_id', 'device_id', 'request_id')
          and not attisdropped
      )
      and exists (
        select 1 from pg_policy
        where polrelid = to_regclass('public.sync_tenant_state')
          and polname = 'tenant_isolation'
      )
      and exists (
        select 1 from pg_policy
        where polrelid = to_regclass('public.sync_resync_requests')
          and polname = 'tenant_isolation'
      ) as valid
  `);
  if (result.rows[0]?.valid !== true) {
    throw new Error('Legacy A22 ledger entry exists but its expected schema objects are incomplete.');
  }
}

async function normalizeLegacyA22Entry(client: MigrationClient, migrations: readonly Migration[]): Promise<void> {
  const precedingNames = migrations
    .slice(0, migrations.findIndex(({ name }) => name === A22_MIGRATION))
    .map(({ name }) => name);
  const applied = await client.query('select name from _migrations order by name');
  const appliedNames = new Set(applied.rows.map(({ name }) => name));
  const missing = precedingNames.filter((name) => !appliedNames.has(name));
  if (missing.length) {
    throw new Error(`Cannot normalize legacy A22 entry before migrations complete: ${missing.join(', ')}.`);
  }

  await client.query('begin');
  try {
    const result = await client.query(
      `update _migrations
          set name = $1
        where name = $2
          and not exists (select 1 from _migrations where name = $1)
        returning name`,
      [A22_MIGRATION, LEGACY_A22_MIGRATION],
    );
    if (result.rows.length !== 1) {
      throw new Error('Could not atomically normalize the legacy A22 migration ledger entry.');
    }
    await client.query('commit');
  } catch (error) {
    await client.query('rollback');
    throw error;
  }
}

async function acquireMigrationLock(client: MigrationClient): Promise<void> {
  while (true) {
    const result = await client.query(MIGRATION_LOCK_SQL);
    if (result.rows[0]?.locked === true) return;
    await new Promise<void>((resolve) => setTimeout(resolve, MIGRATION_LOCK_RETRY_MS));
  }
}

export async function runMigrations(
  input: readonly Migration[],
  createClient: () => MigrationClient,
  log: (message: string) => void = console.log,
): Promise<void> {
  // Validate the complete file sequence before constructing or connecting a database client.
  const migrations = orderMigrations(input);
  const client = createClient();
  await client.connect();
  let locked = false;
  try {
    await acquireMigrationLock(client);
    locked = true;
    await client.query('create table if not exists _migrations (name text primary key, at timestamptz default now())');
    const result = await client.query('select name from _migrations order by name');
    const appliedNames = result.rows.map(({ name }) => {
      if (!name) throw new Error('Migration ledger contains a row without a name.');
      return name;
    });
    const legacyA22Applied = appliedNames.includes(LEGACY_A22_MIGRATION);
    if (legacyA22Applied && appliedNames.includes(A22_MIGRATION)) {
      throw new Error('Migration ledger contains both legacy and canonical A22 entries.');
    }
    if (legacyA22Applied) await verifyLegacyA22Schema(client);
    const pending = pendingMigrations(migrations, appliedNames, {
      legacyA22SchemaVerified: legacyA22Applied,
    });

    for (const migration of pending) {
      log(`applying ${migration.name}`);
      if (/^\s*--\s*migrate:no-transaction/.test(migration.sql)) {
        await client.query(migration.sql);
        await client.query('insert into _migrations(name) values($1)', [migration.name]);
        continue;
      }

      await client.query('begin');
      try {
        await client.query(migration.sql);
        await client.query('insert into _migrations(name) values($1)', [migration.name]);
        await client.query('commit');
      } catch (error) {
        await client.query('rollback');
        throw error;
      }
    }
    if (legacyA22Applied) await normalizeLegacyA22Entry(client, migrations);
    log('migrations up to date');
  } finally {
    try {
      if (locked) await client.query(MIGRATION_UNLOCK_SQL);
    } finally {
      await client.end();
    }
  }
}

async function main() {
  config({ path: resolve(__dirname, '../../../../.env') });

  await runMigrations(
    readMigrations(),
    () => new Client({ connectionString: process.env.DATABASE_ADMIN_URL }),
  );
}

if (require.main === module) {
  main().catch((error: unknown) => {
    console.error(error);
    process.exit(1);
  });
}
