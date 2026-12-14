import { Injectable, UnauthorizedException } from '@nestjs/common';
import { hash, verify } from '@node-rs/argon2';
import { createHash, randomBytes, randomUUID } from 'crypto';
import { sign } from 'jsonwebtoken';
import type { Role } from '@simplecrm/shared';
import { DbService } from '../db/db.service';
import { DevicesService } from './devices.service';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const REFRESH_DAYS = 30;

export interface TokenPair {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
  /** how long the client may stay offline before re-login (tenant policy) */
  offlineSessionDays: number;
  user: { id: string; name: string; email: string; role: Role; tenantId: string };
}

@Injectable()
export class AuthService {
  constructor(private db: DbService, private devices: DevicesService) {}

  hashPassword(p: string) { return hash(p); }

  async login(tenantSlug: string, email: string, password: string, deviceId?: string): Promise<TokenPair> {
    const [tenant] = await this.db.query(`select id, settings from tenants where slug = $1`, [tenantSlug]);
    if (!tenant) throw new UnauthorizedException('invalid credentials');
    return this.db.tx(tenant.id, async (c) => {
      const r = await c.query(`select * from users where lower(email) = lower($1) and status = 'active'`, [email]);
      const u = r.rows[0];
      // A9: an invited user has no password until they accept, and cannot sign in before then.
      const ok = u?.password_hash ? await verify(u.password_hash, password).catch(() => false) : false;
      if (!ok) throw new UnauthorizedException('invalid credentials');
      await c.query(`insert into audit_log(tenant_id,user_id,action,meta) values($1,$2,'login',$3)`,
        [tenant.id, u.id, { deviceId }]);
      await c.query(`update users set last_login_at = now() where id = $1`, [u.id]);
      return this.issueSession(c, tenant, u, randomUUID(), deviceId);
    });
  }

  /** Rotating refresh token. Re-use of an old token revokes the whole family. */
  async refresh(refreshToken: string, deviceId?: string): Promise<TokenPair> {
    const [tid, id, secret] = refreshToken.split('.');
    if (!tid || !id || !secret) throw new UnauthorizedException();
    const [tenant] = await this.db.query(`select id, settings from tenants where id = $1`, [tid]).catch(() => []);
    if (!tenant) throw new UnauthorizedException();
    return this.db.tx(tenant.id, async (c) => {
      const t = (await c.query(`select * from refresh_tokens where id = $1`, [id])).rows[0];
      if (!t || t.token_hash !== sha(secret)) throw new UnauthorizedException();
      // A9: deactivation revokes every refresh token, so without this check a deactivated device
      // would only hear "reuse detected". Tell it the truth, and whether it must destroy its data.
      // Only a holder of a genuine token gets this far, so it reveals nothing to a guesser.
      const owner = (await c.query(`select status, wipe_requested_at from users where id = $1`, [t.user_id])).rows[0];
      if (!owner || owner.status !== 'active')
        throw new UnauthorizedException({ error: 'user_disabled', wipe: !!owner?.wipe_requested_at });
      // A10: revoking a device revokes its tokens; say so rather than "reuse detected", and do not
      // let the reuse path below revoke the family on the user's other devices.
      if (t.device_id) {
        const dev = (await c.query(`select revoked_at from devices where user_id = $1 and device_id = $2`, [t.user_id, t.device_id])).rows[0];
        if (dev?.revoked_at) throw new UnauthorizedException({ error: 'device_revoked', wipe: false });
      }
      if (t.revoked_at) {
        await c.query(`update refresh_tokens set revoked_at = now() where family_id = $1 and revoked_at is null`, [t.family_id]);
        await c.query('commit'); await c.query('begin'); // persist the revocation, then reject
        throw new UnauthorizedException('refresh token reuse detected');
      }
      if (new Date(t.expires_at) < new Date()) throw new UnauthorizedException('expired');
      const u = (await c.query(`select * from users where id = $1 and status = 'active'`, [t.user_id])).rows[0];
      if (!u) throw new UnauthorizedException();
      await c.query(`update refresh_tokens set revoked_at = now() where id = $1`, [id]);
      return this.issueSession(c, tenant, u, t.family_id, deviceId ?? t.device_id, 'refresh');
    });
  }

  async logout(tenantId: string, userId: string) {
    await this.db.tx(tenantId, (c) => this.revokeAll(c, userId));
  }

  /** Ends every session of this user: used by logout, deactivation and password reset. */
  async revokeAll(c: import('pg').PoolClient, userId: string) {
    await c.query(`update refresh_tokens set revoked_at = now() where user_id = $1 and revoked_at is null`, [userId]);
  }

  /** `tenant` needs `id` and `settings`; `u` is a users row. */
  async issueSession(c: import('pg').PoolClient, tenant: any, u: any, family: string = randomUUID(), deviceId?: string,
    kind: 'login' | 'refresh' = 'login'): Promise<TokenPair> {
    // A10: every online sign-in registers the device and restarts its offline window.
    await this.devices.onlineAuth(c, tenant.id, u.id, deviceId, kind);
    const id = randomUUID();
    const secret = randomBytes(32).toString('base64url');
    await c.query(
      `insert into refresh_tokens(id,tenant_id,user_id,family_id,token_hash,device_id,expires_at)
       values($1,$2,$3,$4,$5,$6, now() + ($7 || ' days')::interval)`,
      [id, tenant.id, u.id, family, sha(secret), deviceId ?? null, String(REFRESH_DAYS)]);
    const expiresIn = 15 * 60;
    return {
      accessToken: sign({ sub: u.id, tid: tenant.id, role: u.role }, process.env.JWT_ACCESS_SECRET!, { expiresIn }),
      refreshToken: `${tenant.id}.${id}.${secret}`,
      expiresIn,
      offlineSessionDays: tenant.settings?.offlineSessionDays ?? Number(process.env.OFFLINE_SESSION_DAYS ?? 14),
      user: { id: u.id, name: u.name, email: u.email, role: u.role, tenantId: tenant.id },
    };
  }
}
