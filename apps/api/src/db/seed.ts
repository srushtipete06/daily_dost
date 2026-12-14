import { config } from 'dotenv';
import { resolve } from 'path';
import { Client } from 'pg';
import { hash } from '@node-rs/argon2';
import { Hlc, uuidv7 } from '@simplecrm/shared';
import { errorType } from '../common/log-sanitizer';

config({ path: resolve(__dirname, '../../../../.env') });

/** Demo data = the HTML demo's leads/tasks, plus one local-only user per role. */
async function main() {
  const c = new Client({ connectionString: process.env.DATABASE_ADMIN_URL });
  await c.connect();
  const pw = await hash('Demo@12345');
  const hlc = new Hlc('seed');
  const clocks = (o: Record<string, unknown>) => JSON.stringify(Object.fromEntries(Object.keys(o).map((k) => [k, hlc.next()])));

  await c.query('begin');
  const t = (await c.query(
    `insert into tenants(slug,name,settings) values('demo','Demo Traders','{"aiEnabled":true,"aiMonthlyQuota":500,"offlineSessionDays":14,"defaultRegion":"IN"}')
     on conflict (slug) do update set name = excluded.name returning id`)).rows[0];
  await c.query(`select set_config('app.tenant_id', $1, true)`, [t.id]);
  await c.query('delete from change_log'); await c.query('delete from lead_stage_history'); await c.query('delete from leads'); await c.query('delete from tasks');

  const mk = async (email: string, name: string, role: string, manager?: string) =>
    (await c.query(
      `insert into users(tenant_id,email,name,role,password_hash,manager_id) values($1,$2,$3,$4,$5,$6)
       on conflict (tenant_id,email) do update set role = excluded.role returning id`,
      [t.id, email, name, role, pw, manager ?? null])).rows[0].id as string;

  const owner = await mk('owner@demo.test', 'Olivia Owner', 'owner');
  const mgr = await mk('manager@demo.test', 'Manish Manager', 'sales_manager');
  const exec1 = await mk('exec1@demo.test', 'Rahul Exec', 'sales_exec', mgr);
  const exec2 = await mk('exec2@demo.test', 'Priya Exec', 'sales_exec', mgr);
  await mk('marketing@demo.test', 'Mira Marketing', 'marketing_manager');
  await mk('viewer@demo.test', 'Vik Viewer', 'viewer');

  const leads = [
    ['Rahul Sharma', 'ABC Enterprises', '+919876543210', 'Annual plan', 'Proposal', 'Hot', 45000000, 'Call Rahul', exec1],
    ['Priya Mehta', 'Mehta Traders', '+919876511111', 'Business plan', 'Interested', 'Warm', 18000000, 'Follow up with Priya', exec1],
    ['Kiran Patil', 'Kiran Retail', '+919876522222', 'POS solution', 'Talking', 'Warm', 21000000, 'Prepare proposal', exec2],
    ['Neha Joshi', 'Global Tech', '+919876533333', 'Enterprise plan', 'New', 'Cold', 9500000, 'Review new lead', exec2],
    ['Rajesh Patil', 'Skyline Solutions', '+919876544444', 'Premium plan', 'Negotiation', 'Hot', 32000000, 'Send revised pricing', exec1],
  ] as const;
  for (const [name, company, phone, interest, stage, temp, value, next, ownerId] of leads) {
    const row = { name, company, phone, interest, stage, temp, value_minor: value, currency: 'INR', next_action: next, owner_id: ownerId, tags: [], wa_opt_in: true };
    const id = uuidv7();
    await c.query(
      `insert into leads(id,tenant_id,name,company,phone,interest,stage,temp,value_minor,currency,next_action,owner_id,tags,wa_opt_in,field_clocks)
       values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'[]',true,$13)`,
      [id, t.id, name, company, phone, interest, stage, temp, value, 'INR', next, ownerId,
        clocks({ name, company, phone, interest, stage, temp, valueMinor: 0, currency: 0, nextAction: 0, ownerId: 0, tags: 0, waOptIn: 0 })]);
    await c.query(`insert into change_log(tenant_id,entity,row_id,owner_before,owner_after) values($1,'leads',$2,null,$3)`, [t.id, id, row.owner_id]);

    // A12: a seeded lead starts somewhere too, so give it the same opening history row the API
    // would have written. Without this, demo leads look like they were never moved.
    const hid = uuidv7();
    await c.query(
      `insert into lead_stage_history(id,tenant_id,lead_id,from_stage,to_stage,actor_id,owner_id,field_clocks)
       values($1,$2,$3,null,$4,null,$5,$6)`,
      [hid, t.id, id, stage, row.owner_id, clocks({ leadId: 0, fromStage: 0, toStage: 0, actorId: 0, at: 0, ownerId: 0 })]);
    await c.query(`insert into change_log(tenant_id,entity,row_id,owner_before,owner_after) values($1,'leadStageHistory',$2,null,$3)`, [t.id, hid, row.owner_id]);
    await c.query(
      `insert into tasks(id,tenant_id,title,due_at,assignee_id,lead_id,field_clocks) values($1,$2,$3,now() + interval '4 hours',$4,$5,$6)`,
      [uuidv7(), t.id, next, ownerId, id, clocks({ title: 0, dueAt: 0, assigneeId: 0, leadId: 0 })]);
  }
  // tasks need change_log rows too so they reach devices
  for (const r of (await c.query(`select id, assignee_id from tasks`)).rows) {
    await c.query(`insert into change_log(tenant_id,entity,row_id,owner_before,owner_after) values($1,'tasks',$2,null,$3)`, [t.id, r.id, r.assignee_id]);
  }
  await c.query('commit');
  void owner;
  console.log('Seeded demo tenant and sample users; local-only login credentials are not printed.');
  await c.end();
}
main().catch((e) => {
  console.error(`Database seed failed (${errorType(e)}).`);
  process.exit(1);
});
