import { config } from 'dotenv';
import { resolve } from 'path';
import { Pool } from 'pg';
import { compactTenantChangeLog, requestDeviceResync } from './change-log-maintenance';

config({ path: resolve(__dirname, '../../../../.env') });

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

async function main() {
  const [operation, tenantId, ...args] = process.argv.slice(2);
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL must be configured.');
  if (!uuid.test(tenantId ?? '')) throw new Error('A valid tenant UUID is required.');
  if (operation === 'resync-device') {
    const [userId, deviceId] = args;
    if (args.length !== 2) throw new Error('resync-device requires exactly a user UUID and device ID.');
    if (!uuid.test(userId ?? '')) throw new Error('A valid user UUID is required.');
    if (!deviceId || deviceId.length > 100) throw new Error('A device ID of 1–100 characters is required.');
  } else if (operation !== 'compact') {
    throw new Error('Usage: change-log-cli.ts compact <tenant-uuid> --confirm-tenant=<tenant-uuid> | resync-device <tenant-uuid> <user-uuid> <device-id>');
  } else if (args.length !== 1 || args[0] !== `--confirm-tenant=${tenantId}`) {
    throw new Error('Compaction requires --confirm-tenant=<tenant-uuid> matching the selected tenant.');
  }

  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  const client = await pool.connect();
  try {
    await client.query('begin');
    await client.query(`select set_config('app.tenant_id', $1, true)`, [tenantId]);
    const role = await client.query<{ rolsuper: boolean; rolbypassrls: boolean }>(
      `select rolsuper, rolbypassrls from pg_roles where rolname = current_user`,
    );
    if (!role.rows[0] || role.rows[0].rolsuper || role.rows[0].rolbypassrls) {
      throw new Error('Maintenance requires a non-superuser database role subject to tenant RLS.');
    }

    if (operation === 'compact') {
      const { watermark, baselineRows } = await compactTenantChangeLog(client, tenantId);
      await client.query('commit');
      console.log(`Compaction complete. Cursor floor: ${watermark}; baseline rows: ${baselineRows}.`);
    } else {
      await requestDeviceResync(client, tenantId, args[0], args[1]);
      await client.query('commit');
      console.log('Device resync requested.');
    }
  } catch (error) {
    await client.query('rollback').catch(() => undefined);
    throw error;
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch((error: unknown) => {
  console.error('Change-log maintenance failed:', error instanceof Error ? error.message : 'unknown error');
  process.exitCode = 1;
});
