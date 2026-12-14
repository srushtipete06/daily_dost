import type { PoolClient } from 'pg';
import { SYNC_ENTITIES, camelToSnake } from '@simplecrm/shared';
import { lockChangeLogTenant } from '../sync/row-store';

export async function compactTenantChangeLog(c: PoolClient, tenantId: string) {
  await lockChangeLogTenant(c, tenantId);

  // This fresh sequence value fences every earlier tenant cursor without trusting MAX(seq).
  const result = await c.query<{ watermark: string }>(
    `select nextval(pg_get_serial_sequence('public.change_log', 'seq')::regclass)::text as watermark`,
  );
  const watermarkBig = BigInt(result.rows[0]?.watermark ?? '0');
  if (watermarkBig > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error('Change-log cursor exceeds the safe integer range supported by sync clients.');
  }
  const watermark = Number(watermarkBig);

  await c.query(`delete from change_log where tenant_id = $1 and seq <= $2`, [tenantId, watermark]);
  await c.query(
    `insert into sync_tenant_state(tenant_id, compacted_through_seq, updated_at)
     values($1, $2, now())
     on conflict (tenant_id) do update
       set compacted_through_seq = excluded.compacted_through_seq, updated_at = excluded.updated_at`,
    [tenantId, watermark],
  );

  let baselineRows = 0;
  for (const [entity, def] of Object.entries(SYNC_ENTITIES)) {
    const ownerColumn = camelToSnake(def.ownerField);
    const join = def.visibility
      ? `left join ${def.visibility.parentTable} p on p.id = t.${def.visibility.parentColumn}`
      : '';
    const owner = def.visibility
      ? `coalesce(p.owner_id, t.${ownerColumn})`
      : `t.${ownerColumn}`;
    const inserted = await c.query(
      `insert into change_log(tenant_id, entity, row_id, owner_before, owner_after)
       select $1, $2, t.id, null, ${owner}
       from ${def.table} t ${join}
       where t.tenant_id = $1`,
      [tenantId, entity],
    );
    baselineRows += inserted.rowCount ?? 0;
  }

  return { watermark, baselineRows };
}

export async function requestDeviceResync(
  c: PoolClient,
  tenantId: string,
  userId: string,
  deviceId: string,
) {
  const user = await c.query(
    `select id from users where tenant_id = $1 and id = $2`,
    [tenantId, userId],
  );
  if (!user.rowCount) throw new Error('User does not belong to the specified tenant.');

  await c.query(
    `insert into sync_resync_requests(tenant_id, user_id, device_id)
     values($1, $2, $3)
     on conflict (tenant_id, user_id, device_id)
     do update set request_id = gen_random_uuid(), requested_at = now()`,
    [tenantId, userId, deviceId],
  );
}
