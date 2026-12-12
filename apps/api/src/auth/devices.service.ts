import { ForbiddenException, Injectable, NotFoundException, UnauthorizedException } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { can } from '@simplecrm/shared';
import { DbService } from '../db/db.service';
import type { RequestCtx } from './decorators';
import { lapseAt, madeWhileLapsed, offlineUntil, platformOf } from './devices.logic';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface DeviceRow {
  id: string; user_id: string; device_id: string; platform: string;
  first_seen_at: Date; last_seen_at: Date; online_auth_at: Date;
  lapsed_from: Date | null; lapsed_until: Date | null; revoked_at: Date | null;
}

/** The tenant's offline window, in days (FR-AUTH-03). */
export async function windowDays(c: PoolClient, tenantId: string): Promise<number> {
  const r = await c.query(`select settings from tenants where id = $1`, [tenantId]);
  return Number(r.rows[0]?.settings?.offlineSessionDays ?? process.env.OFFLINE_SESSION_DAYS ?? 14);
}

/**
 * A10 · Device registry. A device is registered the first time it signs in, and every online
 * sign-in (login, refresh, invite accept) restarts its offline window. See devices.logic.ts for
 * the rules and migration 0005 for the table.
 */
@Injectable()
export class DevicesService {
  constructor(private db: DbService) {}

  /**
   * Called inside the sign-in transaction. Records a lapse if the device stayed away longer than
   * the window. A refresh from a revoked device is refused; a password login re-admits it (the
   * user has proven who they are again), which is what "sign that device out" should mean.
   */
  async onlineAuth(c: PoolClient, tenantId: string, userId: string, deviceId: string | undefined, kind: 'login' | 'refresh', platform?: string) {
    if (!deviceId) return;
    const prev: DeviceRow | undefined = (await c.query(
      `select * from devices where user_id = $1 and device_id = $2 for update`, [userId, deviceId])).rows[0];
    if (prev?.revoked_at && kind === 'refresh') throw new UnauthorizedException({ error: 'device_revoked', wipe: false });
    const lapse = lapseAt(prev ? new Date(prev.online_auth_at) : null, new Date(), await windowDays(c, tenantId));
    await c.query(
      `insert into devices(tenant_id,user_id,device_id,platform) values($1,$2,$3,$4)
       on conflict (tenant_id,user_id,device_id) do update set
         last_seen_at = now(), online_auth_at = now(), revoked_at = null,
         lapsed_from  = coalesce($5, devices.lapsed_from),
         lapsed_until = coalesce($6, devices.lapsed_until)`,
      [tenantId, userId, deviceId, platformOf(deviceId, platform), lapse?.from ?? null, lapse?.until ?? null]);
  }

  /**
   * Before a push: refuses a revoked device outright, and returns a test for each change's HLC
   * wall time. A device the registry has never seen (a session from before A10) is registered now,
   * with no lapse: the server cannot know how long it was away.
   */
  async forPush(c: PoolClient, tenantId: string, userId: string, deviceId: string): Promise<(wallMs: number) => boolean> {
    const d: DeviceRow | undefined = (await c.query(
      `update devices set last_seen_at = now() where user_id = $1 and device_id = $2 returning *`, [userId, deviceId])).rows[0];
    if (!d) {
      await c.query(`insert into devices(tenant_id,user_id,device_id,platform) values($1,$2,$3,$4) on conflict do nothing`,
        [tenantId, userId, deviceId, platformOf(deviceId)]);
      return () => false;
    }
    if (d.revoked_at) throw new UnauthorizedException({ error: 'device_revoked', wipe: false });
    return (wallMs) => madeWhileLapsed(wallMs, { from: d.lapsed_from && new Date(d.lapsed_from), until: d.lapsed_until && new Date(d.lapsed_until) });
  }

  /** Your own devices; with `user:manage`, anyone's (`userId`) or everyone's (`all`). */
  list(ctx: RequestCtx, q: { userId?: string; all?: boolean }) {
    const admin = can(ctx.actor.role, 'user:manage');
    if ((q.all || (q.userId && q.userId !== ctx.actor.id)) && !admin) throw new ForbiddenException();
    return this.db.tx(ctx.tenantId, async (c) => {
      const days = await windowDays(c, ctx.tenantId);
      const where = q.all ? '' : 'where d.user_id = $1';
      const args = q.all ? [] : [q.userId ?? ctx.actor.id];
      const rows: Array<DeviceRow & { user_name: string }> = (await c.query(
        `select d.*, u.name as user_name from devices d join users u on u.id = d.user_id ${where}
         order by d.last_seen_at desc`, args)).rows;
      return rows.map((d) => ({
        id: d.id, userId: d.user_id, userName: d.user_name, deviceId: d.device_id, platform: d.platform,
        firstSeenAt: d.first_seen_at, lastSeenAt: d.last_seen_at, onlineAuthAt: d.online_auth_at,
        offlineUntil: offlineUntil(new Date(d.online_auth_at), days), revokedAt: d.revoked_at,
      }));
    });
  }

  /**
   * Signs one device out: its refresh tokens are revoked, its next refresh and push are refused.
   * Your own, or anyone's with `user:manage`. The rest of the user's devices are untouched.
   */
  async revoke(ctx: RequestCtx, id: string) {
    return this.db.tx(ctx.tenantId, async (c) => {
      const d: DeviceRow | undefined = UUID.test(id) ? (await c.query(`select * from devices where id = $1`, [id])).rows[0] : undefined;
      if (!d) throw new NotFoundException({ error: 'not_found', message: 'No such device.' });
      if (d.user_id !== ctx.actor.id && !can(ctx.actor.role, 'user:manage')) throw new ForbiddenException();
      await c.query(`update devices set revoked_at = coalesce(revoked_at, now()) where id = $1`, [id]);
      await c.query(`update refresh_tokens set revoked_at = now() where user_id = $1 and device_id = $2 and revoked_at is null`,
        [d.user_id, d.device_id]);
      await c.query(`insert into audit_log(tenant_id,user_id,action,target,meta) values($1,$2,'device.revoke',$3,$4)`,
        [ctx.tenantId, ctx.actor.id, d.user_id, { deviceId: d.device_id }]);
      return { id, revoked: true };
    });
  }
}
