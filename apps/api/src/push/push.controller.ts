import { Body, Controller, ForbiddenException, Get, NotFoundException, Param, Post, Query } from '@nestjs/common';
import { z } from 'zod';
import { Can, Ctx, Public, RequestCtx } from '../auth/decorators';
import { PushService } from './push.service';

const registerSchema = z.object({
  deviceId: z.string().min(1).max(100),
  token: z.string().min(10).max(500),
  platform: z.enum(['expo', 'fcm', 'apns']),
});

const unregisterSchema = z.object({
  deviceId: z.string().min(1).max(100),
  token: z.string().min(10).max(500),
});

const listQuery = z.object({
  userId: z.string().uuid().optional(),
});

const sendSchema = z.object({
  userId: z.string().uuid(),
  title: z.string().min(1).max(200),
  body: z.string().min(1).max(2000),
});

/** C7 · Mobile push-token registration and delivery. */
@Controller('v1/push')
export class PushController {
  constructor(private readonly push: PushService) {}

  /** Register an Expo/FCM/APNs push token for one of this user's devices. */
  @Post('tokens')
  register(@Ctx() ctx: RequestCtx, @Body() body: unknown) {
    const b = registerSchema.parse(body);
    return this.push.registerToken(ctx, b.deviceId, b.token, b.platform);
  }

  /** Revoke one push token for one of this user's devices. */
  @Post('tokens/revoke')
  unregister(@Ctx() ctx: RequestCtx, @Body() body: unknown) {
    const b = unregisterSchema.parse(body);
    return this.push.unregisterToken(ctx, b.deviceId, b.token);
  }

  /** Active push tokens for a user (default: yourself; `user:manage` for anyone in the tenant). */
  @Get('tokens')
  list(@Ctx() ctx: RequestCtx, @Query() q: unknown) {
    const p = listQuery.parse(q ?? {});
    return this.push.listTokens(ctx, p.userId);
  }

  /** Send a push to every active token of a user (`user:manage` only). */
  @Post('send')
  @Can('user:manage')
  send(@Ctx() ctx: RequestCtx, @Body() body: unknown) {
    const b = sendSchema.parse(body);
    return this.push.sendToUser(ctx.tenantId, b.userId, b.title, b.body);
  }
}
