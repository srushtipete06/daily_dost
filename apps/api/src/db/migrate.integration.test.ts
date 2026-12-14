import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Client } from 'pg';
import { orderMigrations, readMigrations, runMigrations } from './migrate';

const adminUrl = process.env.MIGRATION_TEST_ADMIN_URL;
const mayCreateDatabases = process.env.MIGRATION_TEST_ALLOW_DATABASE_CREATION === '1';
// These tests create and drop uniquely named databases; opt in only with a disposable PG admin URL.
const postgresIntegration = adminUrl && mayCreateDatabases ? describe : describe.skip;
const migrations = orderMigrations(readMigrations());

postgresIntegration('PostgreSQL migration reconciliation', () => {
  let admin: Client | null = null;
  let createdCrmAppRole = false;
  const databases: string[] = [];

  async function createDatabase(): Promise<string> {
    if (!admin) throw new Error('Migration integration admin client is not connected.');
    const name = `simplecrm_migration_test_${process.pid}_${randomUUID().replaceAll('-', '')}`;
    await admin.query(`create database "${name}"`);
    databases.push(name);
    const url = new URL(adminUrl!);
    url.pathname = `/${name}`;
    return url.toString();
  }

  async function dropDatabase(name: string): Promise<void> {
    if (!admin) throw new Error('Migration integration admin client is not connected.');
    await admin.query(
      `select pg_terminate_backend(pid)
         from pg_stat_activity
        where datname = $1 and pid <> pg_backend_pid()`,
      [name],
    );
    await admin.query(`drop database "${name}"`);
  }

  function run(connectionString: string) {
    return runMigrations(migrations, () => new Client({ connectionString }), vi.fn());
  }

  async function inspect<T extends Record<string, unknown>>(connectionString: string, sql: string): Promise<T[]> {
    const client = new Client({ connectionString });
    await client.connect();
    try {
      return (await client.query<T>(sql)).rows;
    } finally {
      await client.end();
    }
  }

  async function expectCanonicalSchema(connectionString: string): Promise<void> {
    const [schema] = await inspect<{
      invitedPasswordNullable: boolean | null;
      devices: boolean;
      meteringColumns: boolean;
      a22Tables: boolean;
    }>(
      connectionString,
      `select
         (select is_nullable = 'YES' from information_schema.columns
           where table_schema = 'public' and table_name = 'users' and column_name = 'password_hash')
           as "invitedPasswordNullable",
         to_regclass('public.devices') is not null as devices,
         exists (select 1 from information_schema.columns
           where table_schema = 'public' and table_name = 'ai_runs' and column_name = 'cost_micro')
         and exists (select 1 from information_schema.columns
           where table_schema = 'public' and table_name = 'ai_runs' and column_name = 'attempts')
           as "meteringColumns",
         to_regclass('public.sync_tenant_state') is not null
         and to_regclass('public.sync_resync_requests') is not null as "a22Tables"`,
    );
    expect(schema).toEqual({
      invitedPasswordNullable: true,
      devices: true,
      meteringColumns: true,
      a22Tables: true,
    });
  }

  async function seedLegacyA22(connectionString: string): Promise<void> {
    const client = new Client({ connectionString });
    await client.connect();
    try {
      await client.query('begin');
      await client.query(migrations[9].sql);
      await client.query(
        'insert into _migrations(name) values($1)',
        ['0007_change_log_compaction.sql'],
      );
      await client.query('commit');
    } catch (error) {
      await client.query('rollback');
      throw error;
    } finally {
      await client.end();
    }
  }

  beforeAll(async () => {
    if (!adminUrl || !mayCreateDatabases) return;
    admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    const role = await admin.query(`select 1 from pg_roles where rolname = 'crm_app'`);
    if (!role.rowCount) {
      await admin.query(`create role crm_app login password 'crm_app'`);
      createdCrmAppRole = true;
    }
  });

  afterAll(async () => {
    try {
      for (const name of databases.reverse()) await dropDatabase(name);
      if (createdCrmAppRole && admin) await admin.query('drop role crm_app');
    } finally {
      if (admin) await admin.end();
    }
  });

  it('runs a fresh install exactly once in canonical order under concurrent runners', async () => {
    const connectionString = await createDatabase();
    await Promise.all([run(connectionString), run(connectionString)]);

    const ledger = await inspect<{ name: string }>(
      connectionString,
      'select name from _migrations order by name',
    );
    expect(ledger.map(({ name }) => name)).toEqual(migrations.map(({ name }) => name));
    await expectCanonicalSchema(connectionString);
  });

  it('applies missing main migrations then adopts an already-applied legacy A22 entry', async () => {
    const connectionString = await createDatabase();
    await runMigrations(migrations.slice(0, 6), () => new Client({ connectionString }), vi.fn());
    await seedLegacyA22(connectionString);

    await run(connectionString);

    const ledger = await inspect<{ name: string }>(
      connectionString,
      'select name from _migrations order by name',
    );
    const a22Objects = await inspect<{ present: boolean }>(
      connectionString,
      `select
         to_regclass('public.sync_tenant_state') is not null
         and to_regclass('public.sync_resync_requests') is not null
         and to_regprocedure('public.assign_change_log_seq_after_tenant_lock()') is not null
         as present`,
    );
    expect(ledger.map(({ name }) => name)).toEqual(migrations.map(({ name }) => name));
    expect(a22Objects[0]?.present).toBe(true);
    await expectCanonicalSchema(connectionString);
  });

  it('resumes after a main migration fails and releases the migration lock', async () => {
    const connectionString = await createDatabase();
    await runMigrations(migrations.slice(0, 6), () => new Client({ connectionString }), vi.fn());
    await seedLegacyA22(connectionString);
    let injected = false;

    const failOnce = () => {
      const client = new Client({ connectionString });
      return {
        connect: () => client.connect(),
        query: (text: string, values?: string[]) => {
          if (!injected && text === migrations[7].sql) {
            injected = true;
            throw new Error('injected 0008 failure');
          }
          return client.query(text, values);
        },
        end: () => client.end(),
      };
    };

    await expect(runMigrations(migrations, failOnce, vi.fn())).rejects.toThrow('injected 0008 failure');
    const partial = await inspect<{ name: string }>(
      connectionString,
      'select name from _migrations order by name',
    );
    expect(partial.map(({ name }) => name)).toContain('0007_invited_users_have_no_password.sql');
    expect(partial.map(({ name }) => name)).not.toContain('0008_devices.sql');

    await run(connectionString);
    const complete = await inspect<{ name: string }>(
      connectionString,
      'select name from _migrations order by name',
    );
    expect(complete.map(({ name }) => name)).toEqual(migrations.map(({ name }) => name));
  });

  it('rejects unknown, ambiguous, and unverified legacy histories without applying migrations', async () => {
    const unknownUrl = await createDatabase();
    const unknownClient = new Client({ connectionString: unknownUrl });
    await unknownClient.connect();
    await unknownClient.query('create table _migrations (name text primary key, at timestamptz default now())');
    await unknownClient.query(`insert into _migrations(name) values('0007_unknown.sql')`);
    await unknownClient.end();
    await expect(run(unknownUrl)).rejects.toThrow('missing from this checkout');
    expect((await inspect<{ tenants: string | null }>(
      unknownUrl,
      `select to_regclass('public.tenants')::text as tenants`,
    ))[0]?.tenants).toBeNull();

    const legacyUrl = await createDatabase();
    const invalidLegacyClient = new Client({ connectionString: legacyUrl });
    await invalidLegacyClient.connect();
    await invalidLegacyClient.query('create table _migrations (name text primary key, at timestamptz default now())');
    for (const { name } of migrations.slice(0, 6)) {
      await invalidLegacyClient.query('insert into _migrations(name) values($1)', [name]);
    }
    await invalidLegacyClient.query(
      'insert into _migrations(name) values($1)',
      ['0007_change_log_compaction.sql'],
    );
    await invalidLegacyClient.end();
    await expect(run(legacyUrl)).rejects.toThrow('expected schema objects are incomplete');
    expect((await inspect<{ tenants: string | null }>(
      legacyUrl,
      `select to_regclass('public.tenants')::text as tenants`,
    ))[0]?.tenants).toBeNull();

    const ambiguousUrl = await createDatabase();
    const ambiguousClient = new Client({ connectionString: ambiguousUrl });
    await ambiguousClient.connect();
    await ambiguousClient.query('create table _migrations (name text primary key, at timestamptz default now())');
    await ambiguousClient.query(
      `insert into _migrations(name) values
        ('0007_change_log_compaction.sql'), ('0010_change_log_compaction.sql')`,
    );
    await ambiguousClient.end();
    await expect(run(ambiguousUrl)).rejects.toThrow('both legacy and canonical A22 entries');
    expect((await inspect<{ tenants: string | null }>(
      ambiguousUrl,
      `select to_regclass('public.tenants')::text as tenants`,
    ))[0]?.tenants).toBeNull();
  });
});
