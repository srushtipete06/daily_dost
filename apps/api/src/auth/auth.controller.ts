import { Body, Controller, Get, HttpCode, Post } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { z } from 'zod';
import { LifecycleService } from '../users/lifecycle.service';
import { AuthService } from './auth.service';
import { Ctx, Public, RequestCtx } from './decorators';

const password = z.string().min(10).max(200);
const acceptSchema = z.object({ token: z.string().min(10).max(300), password, deviceId: z.string().max(100).optional() });
const forgotSchema = z.object({ tenant: z.string().min(1).max(100), email: z.string().email().max(200) });
const resetSchema = z.object({ token: z.string().min(10).max(300), password });

// A25: Added max length constraints to prevent abuse
const loginSchema = z.object({
  tenant: z.string().min(1).max(100),
  email: z.string().email().max(200),
  password: z.string().min(1).max(500),
  deviceId: z.string().max(100).optional()
});
const refreshSchema = z.object({ refreshToken: z.string().min(10).max(500), deviceId: z.string().max(100).optional() });

@Controller('v1/auth')
export class AuthController {
  constructor(private auth: AuthService, private lifecycle: LifecycleService) {}

  @Public() @Post('login')
  login(@Body() body: unknown) {
    const b = loginSchema.parse(body);
    return this.auth.login(b.tenant, b.email, b.password, b.deviceId);
  }

  @Public() @Post('refresh')
  refresh(@Body() body: unknown) {
    const b = refreshSchema.parse(body);
    return this.auth.refresh(b.refreshToken, b.deviceId);
  }

  // ---- A9 · public lifecycle routes. Tighter rate limit: these are the ones worth guessing at.

  @Public() @Throttle({ default: { limit: 10, ttl: 60_000 } }) @Post('invite/accept')
  acceptInvite(@Body() body: unknown) {
    const b = acceptSchema.parse(body);
    return this.lifecycle.acceptInvite(b.token, b.password, b.deviceId);
  }

  /** Always 202 with the same body: whether an address has an account is not something to reveal. */
  @Public() @Throttle({ default: { limit: 5, ttl: 60_000 } }) @Post('password/forgot') @HttpCode(202)
  async forgot(@Body() body: unknown) {
    const b = forgotSchema.parse(body);
    await this.lifecycle.forgot(b.tenant, b.email);
    return { ok: true };
  }

  @Public() @Throttle({ default: { limit: 10, ttl: 60_000 } }) @Post('password/reset')
  reset(@Body() body: unknown) {
    const b = resetSchema.parse(body);
    return this.lifecycle.resetPassword(b.token, b.password);
  }

  @Post('logout')
  async logout(@Ctx() ctx: RequestCtx) {
    await this.auth.logout(ctx.tenantId, ctx.actor.id);
    return { ok: true };
  }

  @Get('me')
  me(@Ctx() ctx: RequestCtx) {
    return { id: ctx.actor.id, role: ctx.actor.role, tenantId: ctx.tenantId };
  }
}
