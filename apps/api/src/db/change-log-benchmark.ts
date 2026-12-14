import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { Pool, type PoolClient } from 'pg';
import { compactTenantChangeLog } from './change-log-maintenance';

const databaseUrl = process.env.A22_BENCH_DATABASE_URL;
const rowCount = Number(process.env.A22_BENCH_ROWS ?? 10_000_000);
const samples = Number(process.env.A22_BENCH_SAMPLES ?? 30);
const pageLimit = 501;

if (!databaseUrl) throw new Error('Set A22_BENCH_DATABASE_URL to a dedicated local A22 benchmark database.');
const url = new URL(databaseUrl);
if (!['localhost', '127.0.0.1', '::1'].includes(url.hostname)) {
  throw new Error('The A22 benchmark only connects to a local database.');
}
if (!url.pathname.toLowerCase().includes('a22')) {
  throw new Error('The database name must include "a22" to guard against using an application database.');
}
if (!Number.isSafeInteger(rowCount) || rowCount < 1) throw new Error('A22_BENCH_ROWS must be a positive safe integer.');
if (!Number.isSafeInteger(samples) || samples < 1) throw new Error('A22_BENCH_SAMPLES must be a positive integer.');

const round = (value: number) => Math.round(value * 100) / 100;
function summarize(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  const percentile = (fraction: number) => sorted[Math.max(0, Math.ceil(sorted.length * fraction) - 1)];
  return {
    p50Ms: round(percentile(0.5)),
    p95Ms: round(percentile(0.95)),
    maxMs: round(sorted.at(-1) ?? 0),
  };
}

async function pullSamples(client: PoolClient, tenantId: string, cursor: number) {
  const timings: number[] = [];
  let rows = 0;
  for (let i = 0; i < samples; i += 1) {
    const started = performance.now();
    const result = await client.query(
      `select seq, entity, row_id, owner_before, owner_after from change_log
       where tenant_id = $1 and seq > $2 order by seq limit $3`,
      [tenantId, cursor, pageLimit],
    );
    timings.push(performance.now() - started);
    rows = result.rowCount ?? 0;
  }
  const planResult = await client.query(
    `explain (analyze, buffers, format json)
     select seq, entity, row_id, owner_before, owner_after from change_log
     where tenant_id = $1 and seq > $2 order by seq limit $3`,
    [tenantId, cursor, pageLimit],
  );
  const plan = (planResult.rows[0]['QUERY PLAN'] as Array<{ Plan: Record<string, number> }>)[0].Plan;
  return {
    pageRows: rows,
    timings: summarize(timings),
    plan: {
      actualRows: plan['Actual Rows'],
      sharedHitBlocks: plan['Shared Hit Blocks'],
      sharedReadBlocks: plan['Shared Read Blocks'],
    },
  };
}

async function main() {
  const pool = new Pool({ connectionString: databaseUrl, max: 2 });
  const client = await pool.connect();
  try {
    const role = await client.query(
      `select r.rolsuper, r.rolbypassrls from pg_roles r where r.rolname = current_user`,
    );
    if (!role.rows[0] || role.rows[0].rolsuper || role.rows[0].rolbypassrls) {
      throw new Error('The benchmark requires a database role subject to tenant RLS.');
    }
    const migration = await client.query(`select to_regclass('sync_tenant_state') as state`);
    if (!migration.rows[0]?.state) throw new Error('Apply migrations through 0010 before running the benchmark.');

    await client.query('begin');
    const tenantId: string = (await client.query(
      `insert into tenants(slug, name) values($1, 'A22 benchmark') returning id`,
      [`a22-bench-${randomUUID()}`],
    )).rows[0].id;
    await client.query(`select set_config('app.tenant_id', $1, true)`, [tenantId]);
    const userId = (await client.query(
      `insert into users(tenant_id, email, name, role, password_hash)
       values($1, $2, 'A22 benchmark', 'owner', 'benchmark-only') returning id`,
      [tenantId, `${randomUUID()}@a22.invalid`],
    )).rows[0].id;
    const fixtureKey = randomUUID();

    await client.query(
      `insert into leads(id, tenant_id, owner_id, name)
       select md5($2 || i::text)::uuid, $1, $3, 'A22 benchmark row'
       from generate_series(1, 500) as i`,
      [tenantId, fixtureKey, userId],
    );
    await client.query(
      `insert into change_log(tenant_id, entity, row_id)
       select $1, 'a22_benchmark_history', md5($2 || i::text)::uuid
       from generate_series(1::bigint, $3::bigint) as i`,
      [tenantId, fixtureKey, rowCount],
    );
    const historyWatermark = Number((await client.query(
      `select currval(pg_get_serial_sequence('public.change_log', 'seq')::regclass)::text as seq`,
    )).rows[0].seq);
    await client.query(
      `insert into change_log(tenant_id, entity, row_id, owner_after)
       select $1, 'leads', id, owner_id from leads where tenant_id = $1 order by id`,
      [tenantId],
    );
    await client.query('analyze change_log');
    const before = await pullSamples(client, tenantId, historyWatermark);

    const compactStarted = performance.now();
    const compacted = await compactTenantChangeLog(client, tenantId);
    const compactionMs = performance.now() - compactStarted;
    const after = await pullSamples(client, tenantId, compacted.watermark);

    if (before.pageRows !== 500 || after.pageRows !== 500 || compacted.baselineRows !== 500) {
      throw new Error('Expected the benchmark to pull the same 500-row baseline before and after compaction.');
    }

    const result = {
      benchmark: 'A22 tenant change-log compaction',
      generatedAt: new Date().toISOString(),
      syntheticHistoryRows: rowCount,
      measuredPullSamples: samples,
      pageLimit,
      beforeCompaction: before,
      afterCompaction: after,
      compaction: {
        durationMs: round(compactionMs),
        cursorFloor: compacted.watermark,
        baselineRows: compacted.baselineRows,
      },
      note: 'All benchmark rows are rolled back; sequence values are not transactional and may have gaps.',
    };
    console.log(JSON.stringify(result, null, 2));
    await client.query('rollback');
  } catch (error) {
    await client.query('rollback').catch(() => undefined);
    throw error;
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch((error: unknown) => {
  console.error('A22 benchmark failed:', error instanceof Error ? error.message : 'unknown error');
  process.exitCode = 1;
});
