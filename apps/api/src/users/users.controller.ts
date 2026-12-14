import { Body, Controller, Get, NotFoundException, Param, ParseUUIDPipe, Patch, Post } from '@nestjs/common';
import { z } from 'zod';
import { ROLES } from '@simplecrm/shared';
import { Can, Ctx, RequestCtx } from '../auth/decorators';
import { TeamsService } from '../auth/teams.service';
import { writeAudit } from '../common/audit';
import { DbService } from '../db/db.service';
import { LifecycleService } from './lifecycle.service';

const roleSchema = z.object({ role: z.enum(ROLES) });
const createSchema = z.object({
  email: z.string().email(), name: z.string().min(1), role: z.enum(ROLES),
  // A9: leave it out to invite the user by email instead; they then choose their own.
  password: z.string().min(10).max(200).optional(),
  managerId: z.string().uuid().nullable().optional(),
});
const deactivateSchema = z.object({ wipe: z.boolean().default(false) }).default({});

/** Admin user management: create/invite, resend invite, role, deactivate (+ remote wipe), reactivate. */
@Controller('v1/admin/users')
export class UsersController {
  constructor(private lifecycle: LifecycleService, private db: DbService, private teams: TeamsService) {}

  @Get() @Can('user:manage')
  list(@Ctx() ctx: RequestCtx) {
    return this.lifecycle.list(ctx);
  }

  @Post() @Can('user:manage')
  create(@Ctx() ctx: RequestCtx, @Body() body: unknown) {
    return this.lifecycle.create(ctx, createSchema.parse(body));
  }

  @Post(':id/invite') @Can('user:manage')
  resendInvite(@Ctx() ctx: RequestCtx, @Param('id') id: string) {
    return this.lifecycle.resendInvite(ctx, id);
  }

  @Post(':id/deactivate') @Can('user:manage')
  deactivate(@Ctx() ctx: RequestCtx, @Param('id') id: string, @Body() body: unknown) {
    return this.lifecycle.deactivate(ctx, id, deactivateSchema.parse(body ?? {}).wipe);
  }

  @Post(':id/reactivate') @Can('user:manage')
  reactivate(@Ctx() ctx: RequestCtx, @Param('id') id: string) {
    return this.lifecycle.reactivate(ctx, id);
  }

  /**
   * A6 + A11 · Change someone's role.
   *
   * Two things have to happen besides the update. The change is audited, because a permission
   * change is the event an audit log exists for. And the user's devices are told to start over:
   * masking (A11) and scope are applied as rows leave the server, so whatever they pulled under
   * the old role is still sitting in their local database — a demoted rep would keep every lead's
   * phone number offline, and a promoted one would keep seeing `[phone]` until each lead changed.
   * The wipe flag is the mechanism A9 already built; pull hands it over and clears it, and the
   * device re-syncs from scratch under the new role.
   */
  @Patch(':id/role') @Can('user:manage')
  setRole(@Ctx() ctx: RequestCtx, @Param('id', ParseUUIDPipe) id: string, @Body() body: unknown) {
    const { role } = roleSchema.parse(body);
    return this.db.tx(ctx.tenantId, async (c) => {
      const before = (await c.query(`select id, role from users where id = $1 for update`, [id])).rows[0];
      if (!before) throw new NotFoundException();
      if (before.role === role) return { id, role, changed: false };

      await c.query(`update users set role = $1 where id = $2`, [role, id]);
      await writeAudit(c, ctx.tenantId, ctx.actor.id, 'user.role_change', id, { from: before.role, to: role });
      await c.query(`update users set wipe_requested_at = now() where id = $1`, [id]);
      // A7: the hierarchy the cache holds was built from the old roles.
      this.teams.invalidate(ctx.tenantId);
      return { id, role, changed: true };
    });
  }
}
