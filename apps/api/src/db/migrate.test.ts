import { describe, expect, it, vi } from 'vitest';
import {
  orderMigrations,
  pendingMigrations,
  runMigrations,
  type Migration,
  type MigrationClient,
} from './migrate';

function recordingClient(
  applied: string[] = [],
  options: { validLegacyA22Schema?: boolean; failSqlOnce?: string; lockRetries?: number } = {},
) {
  const calls: string[] = [];
  const executed: string[] = [];
  let transactionSnapshot: string[] | null = null;
  let failureSql = options.failSqlOnce;
  let lockRetries = options.lockRetries ?? 0;
  const client: MigrationClient = {
    connect: async () => undefined,
    end: async () => undefined,
    query: async (text, values = []) => {
      calls.push(text);
      if (text.startsWith('select pg_try_advisory_lock')) {
        if (lockRetries > 0) {
          lockRetries -= 1;
          return { rows: [{ locked: false }], rowCount: 1 };
        }
        return { rows: [{ locked: true }], rowCount: 1 };
      }
      if (text === 'select name from _migrations order by name') {
        return { rows: applied.map((name) => ({ name })), rowCount: applied.length };
      }
      if (text.includes(' as valid')) {
        return { rows: [{ valid: options.validLegacyA22Schema ?? false }], rowCount: 1 };
      }
      if (text.startsWith('update _migrations')) {
        const [next, old] = values;
        if (applied.includes(next) || !applied.includes(old)) return { rows: [], rowCount: 0 };
        applied[applied.indexOf(old)] = next;
        return { rows: [{ name: next }], rowCount: 1 };
      }
      if (text === 'begin') transactionSnapshot = [...applied];
      if (text === 'rollback' && transactionSnapshot) {
        applied.splice(0, applied.length, ...transactionSnapshot);
        transactionSnapshot = null;
      }
      if (text === 'commit') transactionSnapshot = null;
      if (text === 'insert into _migrations(name) values($1)') {
        applied.push(values[0]);
      }
      if (/^select '\d{4}_.*\.sql';$/.test(text)) {
        if (text === failureSql) {
          failureSql = undefined;
          throw new Error('injected migration failure');
        }
        executed.push(text);
      }
      return { rows: [], rowCount: 1 };
    },
  };
  return { client, calls, executed };
}

const migration = (name: string, sql = `select '${name}';`): Migration => ({ name, sql });

describe('migration runner', () => {
  it('rejects gaps in migration filenames before creating a database client', async () => {
    const createClient = vi.fn<() => MigrationClient>();

    await expect(runMigrations([
      migration('0001_init.sql'),
      migration('0002_second.sql'),
      migration('0004_later.sql'),
    ], createClient, vi.fn())).rejects.toThrow('Migration sequence gap: expected 0003');

    expect(createClient).not.toHaveBeenCalled();
  });

  it('orders migrations numerically and wraps transactional migrations in order', async () => {
    const { client, calls } = recordingClient();
    const migrations = [
      migration('0002_second.sql'),
      migration('0001_init.sql'),
    ];

    await runMigrations(migrations, () => client, vi.fn());

    expect(calls.filter((call) => call.startsWith("select '000"))).toEqual([
      "select '0001_init.sql';",
      "select '0002_second.sql';",
    ]);
    expect(calls.filter((call) => call === 'begin')).toHaveLength(2);
    expect(calls.filter((call) => call === 'commit')).toHaveLength(2);
  });

  it('rejects an applied ledger that is not a contiguous prefix', async () => {
    const { client, calls } = recordingClient(['0001_init.sql', '0003_third.sql']);

    await expect(runMigrations([
      migration('0001_init.sql'),
      migration('0002_second.sql'),
      migration('0003_third.sql'),
    ], () => client, vi.fn())).rejects.toThrow('not a contiguous prefix');

    expect(calls.some((call) => call.startsWith("select '"))).toBe(false);
    expect(calls.some((call) => call.startsWith('insert into _migrations'))).toBe(false);
  });

  it('preserves no-transaction migrations', async () => {
    const { client, calls } = recordingClient();

    await runMigrations([
      migration('0001_init.sql'),
      migration('0002_concurrent_index.sql', '-- migrate:no-transaction\ncreate index concurrently x on t(id);'),
    ], () => client, vi.fn());

    expect(calls.filter((call) => call === 'begin')).toHaveLength(1);
    expect(calls).toContain('-- migrate:no-transaction\ncreate index concurrently x on t(id);');
  });

  it('retries advisory-lock acquisition without blocking on the lock query', async () => {
    const { client, calls } = recordingClient([], { lockRetries: 1 });

    await runMigrations([migration('0001_init.sql')], () => client, vi.fn());

    expect(calls.filter((call) => call.startsWith('select pg_try_advisory_lock'))).toHaveLength(2);
    expect(calls).toContain(
      'select pg_advisory_unlock(hashtextextended(\'simplecrm:migration-runner\', 0))',
    );
  });

  it('sorts valid migration names by their numeric prefixes', () => {
    expect(orderMigrations([
      migration('0002_second.sql'),
      migration('0001_init.sql'),
    ]).map(({ name }) => name)).toEqual(['0001_init.sql', '0002_second.sql']);
  });

  it('rejects duplicate migration numbers before connecting', async () => {
    const createClient = vi.fn<() => MigrationClient>();
    await expect(runMigrations([
      migration('0001_init.sql'),
      migration('0002_second.sql'),
      migration('0002_duplicate.sql'),
    ], createClient, vi.fn())).rejects.toThrow('Duplicate migration number 0002');
    expect(createClient).not.toHaveBeenCalled();
  });

  it('runs a fresh canonical chain in numeric order even when files are discovered out of order', async () => {
    const migrations = Array.from({ length: 10 }, (_, i) =>
      migration(`${String(i + 1).padStart(4, '0')}_migration_${i + 1}.sql`));
    const { client, executed, calls } = recordingClient();

    await runMigrations([...migrations].reverse(), () => client, vi.fn());

    expect(executed).toEqual(migrations.map(({ sql }) => sql));
    expect(calls.filter((call) => call === 'insert into _migrations(name) values($1)')).toHaveLength(10);
  });

  it('runs the missing main migrations for a verified legacy A22 entry and normalizes it', async () => {
    const migrations = [
      ...Array.from({ length: 9 }, (_, i) => migration(`${String(i + 1).padStart(4, '0')}_migration_${i + 1}.sql`)),
      migration('0010_change_log_compaction.sql'),
    ];
    const applied = [
      ...migrations.slice(0, 6).map(({ name }) => name),
      '0007_change_log_compaction.sql',
    ];
    const { client, executed, calls } = recordingClient(applied, { validLegacyA22Schema: true });

    await runMigrations(migrations, () => client, vi.fn());

    expect(executed).toEqual(migrations.slice(6, 9).map(({ sql }) => sql));
    expect([...applied].sort()).toEqual(migrations.map(({ name }) => name).sort());
    expect(calls).toContain(
      'select pg_try_advisory_lock(hashtextextended(\'simplecrm:migration-runner\', 0)) as locked',
    );
    expect(calls).toContain('select pg_advisory_unlock(hashtextextended(\'simplecrm:migration-runner\', 0))');
    const normalizationIndex = calls.findIndex((call) => call.startsWith('update _migrations'));
    expect(calls[normalizationIndex - 1]).toBe('begin');
    expect(calls[normalizationIndex + 1]).toBe('commit');
  });

  it('resumes legacy reconciliation after an intermediate migration fails', async () => {
    const migrations = [
      ...Array.from({ length: 9 }, (_, i) => migration(`${String(i + 1).padStart(4, '0')}_migration_${i + 1}.sql`)),
      migration('0010_change_log_compaction.sql'),
    ];
    const applied = [
      ...migrations.slice(0, 6).map(({ name }) => name),
      '0007_change_log_compaction.sql',
    ];
    const { client, executed } = recordingClient(applied, {
      validLegacyA22Schema: true,
      failSqlOnce: migrations[7].sql,
    });

    await expect(runMigrations(migrations, () => client, vi.fn())).rejects.toThrow('injected migration failure');
    expect(applied).toContain(migrations[6].name);
    expect(applied).not.toContain(migrations[7].name);

    await runMigrations(migrations, () => client, vi.fn());

    expect([...applied].sort()).toEqual(migrations.map(({ name }) => name).sort());
    expect(executed.filter((sql) => sql === migrations[6].sql)).toHaveLength(1);
    expect(executed.filter((sql) => sql === migrations[7].sql)).toHaveLength(1);
  });

  it('fails closed on missing A22 schema and ambiguous ledger names', async () => {
    const migrations = [
      ...Array.from({ length: 9 }, (_, i) => migration(`${String(i + 1).padStart(4, '0')}_migration_${i + 1}.sql`)),
      migration('0010_change_log_compaction.sql'),
    ];
    const baseline = migrations.slice(0, 6).map(({ name }) => name);
    const missingSchema = recordingClient([...baseline, '0007_change_log_compaction.sql']);
    await expect(runMigrations(migrations, () => missingSchema.client, vi.fn()))
      .rejects.toThrow('expected schema objects are incomplete');
    expect(missingSchema.executed).toEqual([]);

    const ambiguous = recordingClient([
      ...baseline,
      '0007_change_log_compaction.sql',
      '0010_change_log_compaction.sql',
    ], { validLegacyA22Schema: true });
    await expect(runMigrations(migrations, () => ambiguous.client, vi.fn()))
      .rejects.toThrow('both legacy and canonical A22 entries');
    expect(ambiguous.executed).toEqual([]);
  });

  it('maps only the verified legacy A22 marker and rejects malformed prefixes', () => {
    const migrations = [
      ...Array.from({ length: 9 }, (_, i) => migration(`${String(i + 1).padStart(4, '0')}_migration_${i + 1}.sql`)),
      migration('0010_change_log_compaction.sql'),
    ];
    const legacy = [
      ...migrations.slice(0, 6).map(({ name }) => name),
      '0007_change_log_compaction.sql',
    ];

    expect(pendingMigrations(migrations, legacy, { legacyA22SchemaVerified: true })
      .map(({ name }) => name)).toEqual(migrations.slice(6, 9).map(({ name }) => name));
    expect(() => pendingMigrations(migrations, legacy)).toThrow('until its schema is verified');
    expect(() => pendingMigrations(migrations, [
      ...migrations.slice(0, 5).map(({ name }) => name),
      '0007_change_log_compaction.sql',
    ], { legacyA22SchemaVerified: true })).toThrow('missing its required 0001–0006 prefix');
    expect(() => pendingMigrations(migrations, [
      ...migrations.slice(0, 6).map(({ name }) => name),
      migrations[7].name,
      '0007_change_log_compaction.sql',
    ], { legacyA22SchemaVerified: true })).toThrow('not a contiguous prefix');
  });
});
