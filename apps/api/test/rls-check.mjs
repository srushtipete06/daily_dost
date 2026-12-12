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
  'user_tokens', 'devices'];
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
});

console.log('# the same query with no tenant set at all');
await asTenant(null, async (c) => {
  for (const t of ['leads', 'users', 'tasks', 'change_log', 'audit_log']) {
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

// Tidy up: the probe tenant's rows, then the tenant itself.
await (async () => {
  const c = await pool.connect();
  try {
    await c.query('begin');
    await c.query(`select set_config('app.tenant_id', $1, true)`, [other.id]);
    await c.query('delete from leads where tenant_id = $1', [other.id]);
    await c.query('delete from users where tenant_id = $1', [other.id]);
    await c.query('commit');
    await c.query('delete from tenants where id = $1', [other.id]);
  } finally { c.release(); }
})();

await pool.end();
console.log(failed ? `\n${failed} FAILED` : '\nALL PASSED');
process.exit(failed ? 1 : 0);
