import { Body, Controller, Get, Param, Post } from '@nestjs/common';
import { z } from 'zod';
import { ROLES } from '@simplecrm/shared';
import { Can, Ctx, RequestCtx } from '../auth/decorators';
import { LifecycleService } from './lifecycle.service';

const createSchema = z.object({
  email: z.string().email(), name: z.string().min(1), role: z.enum(ROLES),
  // A9: leave it out to invite the user by email instead; they then choose their own.
  password: z.string().min(10).max(200).optional(),
  managerId: z.string().uuid().nullable().optional(),
});
const deactivateSchema = z.object({ wipe: z.boolean().default(false) }).default({});

/** Admin user management: create/invite, resend invite, deactivate (+ remote wipe), reactivate. */
@Controller('v1/admin/users')
export class UsersController {
  constructor(private lifecycle: LifecycleService) {}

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
}
