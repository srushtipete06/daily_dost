// A29 · Row Level Security, checked against the database rather than the API.
//
// The API is careful to filter by tenant. This file asks a different question:
// if that filter were ever dropped, would Postgres still hold the line?
// Every query below is deliberately buggy — no `where tenant_id = …` anywhere —
// and the point is that none of them can see the other tenant's rows.
//
//   DATABASE_URL=postgres://crm_app:crm_app@localhost/simplecrm node apps/api/test/rls-check.mjs
import { randomUUID } from 'node:crypto';
import pg from 'pg';

const url = process.env.DATABASE_URL;
if (!url) { console.error('DATABASE_URL is required'); process.exit(2); }
if (/postgres(ql)?:\/\/(postgres|root|admin)[:@]/.test(url)) {
  console.error('refusing to run as a superuser: RLS does not apply to it, so the test would prove nothing.\nUse the crm_app connection string (DATABASE_URL), not DATABASE_ADMIN_URL.');
  process.exit(2);
}

let failed = 0;
const ok = (c, m) => { console.log((c ? '  PASS ' : '  FAIL ') + m); if (!c) failed++; };

const pool = new pg.Pool({ connectionString: url, max: 2 });
const asTenant = async (tenantId, fn) => {
  const c = await pool.connect();
  try {
    await c.query('begin');
    await c.query(`select set_config('app.tenant_id', $1, true)`, [tenantId ?? '']);
    return await fn(c);
  } finally {
    await c.query('rollback').catch(() => undefined); // nothing here is kept
    c.release();
  }
};

// crm_app must not be able to opt out of its own policies.
const [{ rolsuper, rolbypassrls, current_user: who }] = (await pool.query(
  `select rolsuper, rolbypassrls, current_user from pg_roles where rolname = current_user`,
)).rows;
ok(!rolsuper, `the app connects as a non-superuser (${who})`);
ok(!rolbypassrls, 'the app role cannot bypass RLS');

const tables = ['users', 'leads', 'tasks', 'notes', 'messages', 'change_log',
  'applied_mutations', 'campaigns', 'ai_runs', 'audit_log', 'lead_stage_history',
  'user_tokens', 'devices', 'conflict_records'];
const policies = (await pool.query(
  `select c.relname, c.relrowsecurity, c.relforcerowsecurity, count(p.polname)::int as policies
     from pg_class c left join pg_policy p on p.polrelid = c.oid
    where c.relname = any($1) group by 1,2,3`, [tables],
)).rows;
ok(policies.length === tables.length, `every tenant table exists (${policies.length}/${tables.length})`);
const unguarded = policies.filter((t) => !t.relrowsecurity || !t.relforcerowsecurity || t.policies === 0);
ok(unguarded.length === 0, `RLS is enabled and forced on all of them${unguarded.length ? ': ' + unguarded.map((t) => t.relname).join(', ') : ''}`);

// A second tenant to be invisible. Written through the same app role, so even
// setting this up is only possible inside its own tenant's transaction.
const demo = (await pool.query(`select id from tenants where slug = 'demo'`)).rows[0];
ok(!!demo, 'the demo tenant is seeded');
const other = (await pool.query(
  `insert into tenants(slug,name) values('rls-probe','RLS Probe')
   on conflict (slug) do update set name = excluded.name returning id`)).rows[0];

const probeLead = randomUUID();
const probeConflict = randomUUID();
await (async () => {
  const c = await pool.connect();
  try {
    await c.query('begin');
    await c.query(`select set_config('app.tenant_id', $1, true)`, [other.id]);
    const u = (await c.query(
      `insert into users(tenant_id,email,name,role,password_hash) values($1,'probe@rls.test','Probe','owner','x')
       on conflict (tenant_id,email) do update set name = excluded.name returning id`, [other.id])).rows[0];
    await c.query(
      `insert into leads(id,tenant_id,name,phone,owner_id) values($1,$2,'Probe Lead','+919000000000',$3)
       on conflict (id) do nothing`, [probeLead, other.id, u.id]);
    await c.query(
      `insert into conflict_records(id,tenant_id,entity,row_id,field,losing_value,losing_hlc)
       values($1,$2,'leads',$3,'name','"hidden"','0000000000010-0000-probe')`,
      [probeConflict, other.id, probeLead]);
    await c.query(
      `insert into audit_log(tenant_id,user_id,action,target,meta) values($1,$2,'probe.action','probe',$3)`,
      [other.id, u.id, JSON.stringify({ probe: 'hidden' })]);
    await c.query('commit');
  } catch (e) { await c.query('rollback'); throw e; } finally { c.release(); }
})();

console.log('# a query that forgot its tenant filter');
await asTenant(demo.id, async (c) => {
  const leads = (await c.query('select id, name from leads where deleted_at is null')).rows; // buggy on purpose
  ok(leads.length > 0, `the demo tenant still sees its own leads (${leads.length})`);
  ok(!leads.some((l) => l.id === probeLead), "the other tenant's lead is not among them");
  const users = (await c.query('select email from users')).rows;
  ok(!users.some((u) => u.email === 'probe@rls.test'), "and neither is the other tenant's user");
  const audits = (await c.query('select action, target, meta from audit_log')).rows;
  ok(!audits.some((a) => a.action === 'probe.action'), "the other tenant's audit log is not among the rows");
  const conflicts = (await c.query('select id from conflict_records')).rows;
  ok(!conflicts.some((conflict) => conflict.id === probeConflict), "the other tenant's conflict is not among the rows");
});

console.log('# the same query with no tenant set at all');
await asTenant(null, async (c) => {
  for (const t of ['leads', 'users', 'tasks', 'change_log', 'audit_log', 'conflict_records']) {
    const n = Number((await c.query(`select count(*)::int as n from ${t}`)).rows[0].n);
    ok(n === 0, `select * from ${t} returns nothing (${n})`);
  }
});

console.log('# writes are fenced too');
await asTenant(demo.id, async (c) => {
  const upd = await c.query(`update leads set name = 'hijacked' where id = $1`, [probeLead]);
  ok(upd.rowCount === 0, "an update aimed at the other tenant's row by id touches nothing");
  const del = await c.query(`delete from leads where id = $1`, [probeLead]);
  ok(del.rowCount === 0, 'so does a delete');
  const mine = (await c.query(`select id from leads limit 1`)).rows[0];
  let crossed = false;
  try {
    await c.query(`update leads set tenant_id = $1 where id = $2`, [other.id, mine.id]);
    crossed = true;
  } catch { /* with check violation */ }
  ok(!crossed, 'a row cannot be moved into another tenant');
  let inserted = false;
  try {
    await c.query(`insert into leads(id,tenant_id,name,owner_id) values($1,$2,'smuggled',$3)`,
      [randomUUID(), other.id, mine.id]);
    inserted = true;
  } catch { /* with check violation */ }
  ok(!inserted, 'and a new row cannot be inserted into one');
});

console.log('# the audit log is append-only for the application role (A6)');
await asTenant(demo.id, async (c) => {
  // An audit log the application can rewrite records only what the application still wants
  // recorded. 0005 leaves it insert-and-read for `crm_app`; changing a row needs a migration.
  const id = (await c.query(
    `insert into audit_log(tenant_id,user_id,action,target) values($1,null,'probe.append',null) returning id`,
    [demo.id])).rows[0]?.id;
  ok(!!id, 'the application can add a row');

  // Savepoints: a refused statement aborts the transaction, and the next probe would then fail
  // for the wrong reason and still look like a pass.
  let rewrote = true;
  await c.query('savepoint probe');
  try { await c.query(`update audit_log set action = 'probe.tamper' where id = $1`, [id]); }
  catch { rewrote = false; await c.query('rollback to savepoint probe'); }
  ok(!rewrote, 'but cannot rewrite one');

  let removed = true;
  await c.query('savepoint probe2');
  try { await c.query('delete from audit_log where id = $1', [id]); }
  catch { removed = false; await c.query('rollback to savepoint probe2'); }
  ok(!removed, 'and cannot delete one');
});

console.log('# conflict records are append-only for the application role (A21)');
await asTenant(demo.id, async (c) => {
  const lead = (await c.query(`select id from leads limit 1`)).rows[0];
  if (!lead) throw new Error('seeded lead required for conflict append-only check');
  const id = randomUUID();
  await c.query(
    `insert into conflict_records(id,tenant_id,entity,row_id,field,losing_value,losing_hlc)
     values($1,$2,'leads',$3,'name','"loser"','0000000000010-0000-probe')`,
    [id, demo.id, lead.id]);
  let rewrote = true;
  await c.query('savepoint conflict_update');
  try { await c.query(`update conflict_records set field = 'tampered' where id = $1`, [id]); }
  catch { rewrote = false; await c.query('rollback to savepoint conflict_update'); }
  ok(!rewrote, 'the application can append a conflict but cannot rewrite one');

  let removed = true;
  await c.query('savepoint conflict_delete');
  try { await c.query(`delete from conflict_records where id = $1`, [id]); }
  catch { removed = false; await c.query('rollback to savepoint conflict_delete'); }
  ok(!removed, 'the application cannot delete a conflict');
});

// Tidy up: the probe tenant's rows, then the tenant itself. The audit row outlives the application
// role's reach now (0005), so that one is removed with the migration/admin connection.
await (async () => {
  const c = await pool.connect();
  try {
    await c.query('begin');
    await c.query(`select set_config('app.tenant_id', $1, true)`, [other.id]);
    await c.query('delete from leads where tenant_id = $1', [other.id]);
    await c.query('delete from users where tenant_id = $1', [other.id]);
    await c.query('commit');
  } finally { c.release(); }

  const adminUrl = process.env.DATABASE_ADMIN_URL;
  if (!adminUrl) {
    console.log('  NOTE  DATABASE_ADMIN_URL is not set; leaving the probe tenant behind for the next migrate/seed to clear');
    return;
  }
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  try {
    await admin.query(`select set_config('app.tenant_id', $1, false)`, [other.id]);
    await admin.query('delete from audit_log where tenant_id = $1', [other.id]);
    await admin.query('delete from conflict_records where tenant_id = $1', [other.id]);
    await admin.query('delete from tenants where id = $1', [other.id]);
  } finally { await admin.end(); }
})();

await pool.end();
console.log(failed ? `\n${failed} FAILED` : '\nALL PASSED');
process.exit(failed ? 1 : 0);
