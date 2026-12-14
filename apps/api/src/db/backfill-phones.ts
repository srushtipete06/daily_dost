import { config } from 'dotenv';
import { resolve } from 'path';
import { Client } from 'pg';
import { errorType } from '../common/log-sanitizer';
import { normalizePhone, regionOf } from '../common/phone';

config({ path: resolve(__dirname, '../../../../.env') });

/**
 * A14 · Rewrites every stored lead phone to E.164 using the tenant's default region.
 * Idempotent: a number already in E.164 normalises to itself and is skipped, so it is safe to run
 * after every migration and safe to re-run if it is interrupted.
 *
 *   npm run db:backfill:phones            apply
 *   npm run db:backfill:phones -- --dry   report only
 */
async function main() {
  const dry = process.argv.includes('--dry');
  const c = new Client({ connectionString: process.env.DATABASE_ADMIN_URL });
  await c.connect();

  const tenants = (await c.query<{ id: string; settings: unknown }>('select id, settings from tenants')).rows;
  let changed = 0, unparseable = 0, seen = 0;

  for (const t of tenants) {
    const region = regionOf(t.settings);
    const leads = (await c.query<{ id: string; phone: string }>(
      `select id, phone from leads where tenant_id = $1 and phone is not null and phone <> ''`, [t.id])).rows;
    for (const l of leads) {
      seen++;
      const n = normalizePhone(l.phone, region);
      if (!n.valid) { unparseable++; console.warn(`  ? ${l.id}: cannot parse phone as ${region} — left as is`); continue; }
      if (n.e164 === l.phone) continue;
      changed++;
      console.log(`  ${dry ? 'would update' : 'updated'} phone for lead ${l.id}`);
      if (!dry) await c.query(`update leads set phone = $1, updated_at = now() where id = $2`, [n.e164, l.id]);
    }
  }

  await c.end();
  console.log(`\n${seen} number(s) checked · ${changed} ${dry ? 'would change' : 'changed'} · ${unparseable} left unparsed`);
  if (unparseable) console.log('Unparsed numbers stay exactly as they were; fix them in the app or set the tenant default region.');
}

main().catch((e) => {
  console.error(`Phone backfill failed (${errorType(e)}).`);
  process.exit(1);
});
