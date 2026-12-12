import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'crypto';
import type { PoolClient } from 'pg';
import type { Role } from '@simplecrm/shared';
import { AuthService, type TokenPair } from '../auth/auth.service';
import type { RequestCtx } from '../auth/decorators';
import { TeamsService } from '../auth/teams.service';
import { appLink, Mailer, type Mail } from '../common/mailer';
import { DbService } from '../db/db.service';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const sameHash = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

type Kind = 'invite' | 'reset';
const TTL: Record<Kind, string> = { invite: '7 days', reset: '1 hour' };

const USER_COLUMNS = `id, email, name, role, manager_id as "managerId",
  case when status <> 'active' then 'deactivated' when password_hash is null then 'invited' else 'active' end as status,
  invited_at as "invitedAt", last_login_at as "lastLoginAt", deactivated_at as "deactivatedAt",
  wipe_requested_at as "wipeRequestedAt"`;

const invalidToken = () => new BadRequestException({ error: 'invalid_token', message: 'This link is invalid, used or expired.' });

/**
 * A9 · User lifecycle: invite, accept, forgot/reset password, deactivate (+ remote wipe), reactivate.
 *
 * Invite and reset tokens share one table and one format with refresh tokens,
 * `<tenantId>.<id>.<secret>`, so the tenant is known before any database access (RLS needs it).
 * Only the SHA-256 of the secret is stored. A new token of a kind retires the user's older open
 * ones, so only the latest link works.
 */
@Injectable()
export class LifecycleService {
  constructor(private db: DbService, private auth: AuthService, private teams: TeamsService, private mailer: Mailer) {}

  // ------------------------------------------------------------------ admin

  list(ctx: RequestCtx) {
    return this.db.tx(ctx.tenantId, async (c) =>
      (await c.query(`select ${USER_COLUMNS} from users order by name`)).rows);
  }

  /**
   * Without a password the user is invited by email and sets their own. A password is still
   * accepted so that seeds, scripts and the existing A7 checks keep working.
   */
  async create(ctx: RequestCtx, b: { email: string; name: string; role: Role; managerId?: string | null; password?: string }) {
    const passwordHash = b.password ? await this.auth.hashPassword(b.password) : null;
    const out = await this.db.tx(ctx.tenantId, async (c) => {
      const clash = await c.query(`select 1 from users where lower(email) = lower($1)`, [b.email]);
      if (clash.rowCount) throw new ConflictException({ error: 'email_taken', message: 'A user with this email already exists.' });
      const r = await c.query(
        `insert into users(tenant_id,email,name,role,password_hash,manager_id,invited_at)
         values($1,$2,$3,$4,$5,$6, case when $5::text is null then now() end)
         returning ${USER_COLUMNS}`,
        [ctx.tenantId, b.email, b.name, b.role, passwordHash, b.managerId ?? null]);
      const user = r.rows[0];
      await this.audit(c, ctx, 'user.create', user.id, { invited: !passwordHash });
      const mail = passwordHash ? null : await this.inviteMail(c, ctx, user);
      return { user, mail };
    });
    // A7: a new report changes who every manager above them can see.
    this.teams.invalidate(ctx.tenantId);
    if (!out.mail) return out.user;
    return { ...out.user, invite: await this.deliver(out.mail) };
  }

  async resendInvite(ctx: RequestCtx, id: string) {
    const mail = await this.db.tx(ctx.tenantId, async (c) => {
      const user = await this.findUser(c, id);
      if (user.status !== 'invited')
        throw new BadRequestException({ error: 'not_invited', message: 'Only a user who has not accepted an invite can be sent one.' });
      await this.audit(c, ctx, 'user.invite_resend', id);
      return this.inviteMail(c, ctx, user);
    });
    return { id, invite: await this.deliver(mail) };
  }

  /**
   * Locks the user out on their next request (the guard reads the user live), ends every session,
   * and with `wipe` makes their devices destroy their local copy on the next sync.
   */
  async deactivate(ctx: RequestCtx, id: string, wipe: boolean) {
    if (id === ctx.actor.id) throw new BadRequestException({ error: 'cannot_deactivate_self', message: 'You cannot deactivate your own account.' });
    const user = await this.db.tx(ctx.tenantId, async (c) => {
      const target = await this.findUser(c, id);
      if (target.role === 'owner' && target.status !== 'deactivated') {
        const owners = await c.query(`select count(*)::int as n from users where role = 'owner' and status = 'active'`);
        if (owners.rows[0].n <= 1) throw new BadRequestException({ error: 'last_owner', message: 'A workspace needs at least one active owner.' });
      }
      await c.query(
        `update users set status = 'disabled', deactivated_at = coalesce(deactivated_at, now()),
           wipe_requested_at = case when $2 then coalesce(wipe_requested_at, now()) else wipe_requested_at end
         where id = $1`, [id, wipe]);
      await this.auth.revokeAll(c, id);
      await c.query(`update user_tokens set used_at = now() where user_id = $1 and used_at is null`, [id]);
      await this.audit(c, ctx, 'user.deactivate', id, { wipe });
      return this.findUser(c, id);
    });
    this.teams.invalidate(ctx.tenantId);
    return user;
  }

  /** Clears the wipe order too: a device that has not synced since will simply sync again. */
  async reactivate(ctx: RequestCtx, id: string) {
    const user = await this.db.tx(ctx.tenantId, async (c) => {
      await this.findUser(c, id);
      await c.query(`update users set status = 'active', deactivated_at = null, wipe_requested_at = null where id = $1`, [id]);
      await this.audit(c, ctx, 'user.reactivate', id);
      return this.findUser(c, id);
    });
    this.teams.invalidate(ctx.tenantId);
    return user;
  }

  // ------------------------------------------------------------------ public

  /** Sets the password and signs the user straight in. */
  async acceptInvite(token: string, password: string, deviceId?: string): Promise<TokenPair> {
    const hash = await this.auth.hashPassword(password);
    return this.consume(token, 'invite', async (c, tenant, user) => {
      await c.query(`update users set password_hash = $2, last_login_at = now() where id = $1`, [user.id, hash]);
      await c.query(`insert into audit_log(tenant_id,user_id,action,target) values($1,$2,'user.invite_accept',$3)`, [tenant.id, user.id, user.id]);
      return this.auth.issueSession(c, tenant, user, randomUUID(), deviceId);
    });
  }

  /** Answers identically, and without waiting for the mail, whether or not the address exists. */
  async forgot(tenantSlug: string, email: string): Promise<void> {
    const [tenant] = await this.db.query(`select id from tenants where slug = $1`, [tenantSlug]);
    if (!tenant) return;
    const mail = await this.db.tx(tenant.id, async (c) => {
      const u = (await c.query(`select id, email, name from users where lower(email) = lower($1) and status = 'active'`, [email])).rows[0];
      if (!u) return null;
      const t = await this.issueToken(c, tenant.id, u.id, 'reset', null);
      await c.query(`insert into audit_log(tenant_id,user_id,action,target) values($1,$2,'user.password_forgot',$3)`, [tenant.id, u.id, u.id]);
      return {
        to: u.email,
        subject: 'Reset your SimpleCRM password',
        text: `Hi ${u.name},\n\nSomeone asked to reset the password for this account. If it was you, open this link within an hour:\n\n${appLink('reset', t.token)}\n\nIf it was not you, ignore this email; your password has not changed.`,
      } satisfies Mail;
    });
    if (mail) this.mailer.sendInBackground(mail);
  }

  /** Sets a new password and ends every existing session of that user. */
  async resetPassword(token: string, password: string) {
    const hash = await this.auth.hashPassword(password);
    await this.consume(token, 'reset', async (c, tenant, user) => {
      await c.query(`update users set password_hash = $2 where id = $1`, [user.id, hash]);
      await this.auth.revokeAll(c, user.id);
      await c.query(`insert into audit_log(tenant_id,user_id,action,target) values($1,$2,'user.password_reset',$3)`, [tenant.id, user.id, user.id]);
    });
    return { ok: true };
  }

  // ------------------------------------------------------------------ internals

  private async consume<T>(token: string, kind: Kind, fn: (c: PoolClient, tenant: any, user: any) => Promise<T>): Promise<T> {
    const [tid, id, secret] = token.split('.');
    // Shape first: a malformed id must not reach Postgres, where a cast error aborts the transaction.
    if (!secret || !UUID.test(tid ?? '') || !UUID.test(id ?? '')) throw invalidToken();
    const [tenant] = await this.db.query(`select id, settings from tenants where id = $1`, [tid]).catch(() => []);
    if (!tenant) throw invalidToken();
    return this.db.tx(tenant.id, async (c) => {
      const t = (await c.query(`select * from user_tokens where id = $1 for update`, [id])).rows[0];
      if (!t || t.kind !== kind || t.used_at || new Date(t.expires_at) < new Date() || !sameHash(t.token_hash, sha(secret))) throw invalidToken();
      const user = (await c.query(`select * from users where id = $1 and status = 'active'`, [t.user_id])).rows[0];
      if (!user) throw invalidToken();
      await c.query(`update user_tokens set used_at = now() where id = $1`, [id]);
      return fn(c, tenant, user);
    });
  }

  private async issueToken(c: PoolClient, tenantId: string, userId: string, kind: Kind, createdBy: string | null) {
    // Only the newest link of a kind works: retire the older ones.
    await c.query(`update user_tokens set used_at = now() where user_id = $1 and kind = $2 and used_at is null`, [userId, kind]);
    const id = randomUUID();
    const secret = randomBytes(32).toString('base64url');
    const r = await c.query(
      `insert into user_tokens(id,tenant_id,user_id,kind,token_hash,expires_at,created_by)
       values($1,$2,$3,$4,$5, now() + $6::interval, $7) returning expires_at`,
      [id, tenantId, userId, kind, sha(secret), TTL[kind], createdBy]);
    return { token: `${tenantId}.${id}.${secret}`, expiresAt: r.rows[0].expires_at as Date };
  }

  private async inviteMail(c: PoolClient, ctx: RequestCtx, user: { id: string; email: string; name: string }) {
    const t = await this.issueToken(c, ctx.tenantId, user.id, 'invite', ctx.actor.id);
    await c.query(`update users set invited_at = now() where id = $1`, [user.id]);
    return {
      expiresAt: t.expiresAt,
      mail: {
        to: user.email,
        subject: 'You have been invited to SimpleCRM',
        text: `Hi ${user.name},\n\nYou have been added to a SimpleCRM workspace. Open this link within 7 days to set your password:\n\n${appLink('invite', t.token)}\n`,
      } satisfies Mail,
    };
  }

  /** A mail that fails leaves the user created; the admin sees `sent: false` and can resend. */
  private async deliver(m: { mail: Mail; expiresAt: Date }) {
    try {
      await this.mailer.send(m.mail);
      return { sent: true, expiresAt: m.expiresAt };
    } catch {
      return { sent: false, expiresAt: m.expiresAt };
    }
  }

  private async findUser(c: PoolClient, id: string) {
    const r = UUID.test(id) ? await c.query(`select ${USER_COLUMNS} from users where id = $1`, [id]) : { rows: [] as any[] };
    if (!r.rows[0]) throw new NotFoundException({ error: 'not_found', message: 'No such user.' });
    return r.rows[0];
  }

  private audit(c: PoolClient, ctx: RequestCtx, action: string, target: string, meta?: object) {
    return c.query(`insert into audit_log(tenant_id,user_id,action,target,meta) values($1,$2,$3,$4,$5)`,
      [ctx.tenantId, ctx.actor.id, action, target, meta ?? null]);
  }
}
