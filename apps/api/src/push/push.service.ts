import { ForbiddenException, Injectable, NotFoundException, Optional, UnauthorizedException } from '@nestjs/common';
import { PinoLogger } from 'nestjs-pino';
import { errorType, sanitizeLogFields } from '../common/log-sanitizer';
import { DbService } from '../db/db.service';
import { writeAudit } from '../common/audit';
import type { RequestCtx } from '../auth/decorators';
import { can } from '@simplecrm/shared';

const DAY = 86_400_000;

/** A push provider talks to a real push gateway (Expo, FCM, APNs). */
export interface PushProvider {
  /** Send one push. Returns false + a reason when the token is permanently invalid. */
  send(token: string, title: string, body: string, data?: Record<string, unknown>): Promise<{ ok: boolean; reason?: string }>;
}

/** Dev provider: logs the push instead of sending it. No credentials required. */
export class LogPushProvider implements PushProvider {
  constructor(private readonly log: PinoLogger) {}
  async send(token: string, title: string, body: string, data?: Record<string, unknown>): Promise<{ ok: boolean; reason?: string }> {
    this.log.info(sanitizeLogFields({ event: 'push.dev_send', token: token.slice(0, 12), title, body, data }));
    return { ok: true };
  }
}

export interface PushTokenRow {
  id: string;
  token: string;
  platform: string;
  active: boolean;
}

@Injectable()
export class PushService {
  private provider: PushProvider;

  constructor(
    private readonly db: DbService,
    private readonly log: PinoLogger,
    // Tests pass a fake; in the app Nest has nothing to inject here, so the log provider is used.
    @Optional() provider?: PushProvider,
  ) {
    this.provider = provider ?? new LogPushProvider(log);
  }

  /**
   * C7 · Register a push token for one of this user's devices. A token may move between devices;
   * the unique constraint keeps one row per (tenant, user, device, token).
   */
  async registerToken(ctx: RequestCtx, deviceId: string, token: string, platform: 'expo' | 'fcm' | 'apns'): Promise<void> {
    return this.db.tx(ctx.tenantId, async (c) => {
      const device = (await c.query(
        `select id from devices where tenant_id = $1 and user_id = $2 and device_id = $3`,
        [ctx.tenantId, ctx.actor.id, deviceId],
      )).rows[0];
      if (!device) throw new NotFoundException({ error: 'not_found', message: 'No such device.' });

      await c.query(
        `insert into push_tokens (tenant_id, user_id, device_id, token, platform, active, created_at, updated_at)
         values ($1, $2, $3, $4, $5, true, now(), now())
         on conflict (tenant_id, user_id, device_id, token) do update set
           platform = excluded.platform,
           active = true,
           revoked_at = null,
           updated_at = now()`,
        [ctx.tenantId, ctx.actor.id, deviceId, token, platform],
      );
      await writeAudit(c, ctx.tenantId, ctx.actor.id, 'push.register', deviceId, { platform, token: token.slice(0, 12) });
    });
  }

  /**
   * C7 · Revoke one push token for one of this user's devices.
   */
  async unregisterToken(ctx: RequestCtx, deviceId: string, token: string): Promise<void> {
    return this.db.tx(ctx.tenantId, async (c) => {
      const device = (await c.query(
        `select id from devices where tenant_id = $1 and user_id = $2 and device_id = $3`,
        [ctx.tenantId, ctx.actor.id, deviceId],
      )).rows[0];
      if (!device) throw new NotFoundException({ error: 'not_found', message: 'No such device.' });

      await c.query(
        `update push_tokens set active = false, revoked_at = now(), updated_at = now()
         where tenant_id = $1 and user_id = $2 and device_id = $3 and token = $4`,
        [ctx.tenantId, ctx.actor.id, deviceId, token],
      );
      await writeAudit(c, ctx.tenantId, ctx.actor.id, 'push.unregister', deviceId, { token: token.slice(0, 12) });
    });
  }

  /**
   * C7 · Active push tokens for one user. Admin (`user:manage`) may read anyone's in the tenant.
   */
  async listTokens(ctx: RequestCtx, userId?: string): Promise<PushTokenRow[]> {
    const target = userId ?? ctx.actor.id;
    if (userId && userId !== ctx.actor.id && !can(ctx.actor.role, 'user:manage')) {
      throw new ForbiddenException();
    }
    const rows = await this.db.tx(ctx.tenantId, async (c) => {
      const result = await c.query<PushTokenRow>(
        `select id, token, platform, active from push_tokens
         where tenant_id = $1 and user_id = $2 and active = true
         order by created_at desc`,
        [ctx.tenantId, target],
      );
      return result.rows;
    });
    return rows;
  }

  /**
   * C7 · Send one push to every active token of a user. A permanently invalid token is revoked
   * so failed sends do not retry forever; one token failing never blocks the others.
   */
  async sendToUser(tenantId: string, userId: string, title: string, body: string, data?: Record<string, unknown>): Promise<{ sent: number; failed: number; revoked: number }> {
    const tokens = await this.db.tx(tenantId, async (c) => {
      const result = await c.query<PushTokenRow>(
        `select id, token, platform from push_tokens where user_id = $1 and active = true`,
        [userId],
      );
      return result.rows;
    });

    let sent = 0;
    let failed = 0;
    let revoked = 0;

    for (const row of tokens) {
      const result = await this.provider.send(row.token, title, body, data);
      if (result.ok) {
        sent++;
      } else {
        failed++;
        // Permanently invalid token: stop sending to it. Expo returns 410 for an unregistered
        // device token; FCM returns InvalidRegistration. Treat any non-retryable reason as final.
        if (result.reason === 'invalid' || result.reason === 'not_registered' || result.reason === 'token_expired') {
          await this.db.tx(tenantId, async (c) => {
            await c.query(
              `update push_tokens set active = false, revoked_at = now(), updated_at = now()
               where user_id = $1 and token = $2`,
              [userId, row.token],
            );
          });
          revoked++;
        }
      }
    }

    return { sent, failed, revoked };
  }

  /** Mark every active token of a user inactive (signed out / device revoked). */
  async revokeAllForUser(tenantId: string, userId: string): Promise<void> {
    await this.db.query(
      `update push_tokens set active = false, revoked_at = now(), updated_at = now()
       where tenant_id = $1 and user_id = $2 and active = true`,
      [tenantId, userId],
    );
  }
}
