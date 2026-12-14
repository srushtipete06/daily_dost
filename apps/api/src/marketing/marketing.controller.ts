import { Body, Controller, Get, Post } from '@nestjs/common';
import { z } from 'zod';
import { Can, Ctx, RequestCtx } from '../auth/decorators';
import { MarketingService } from './marketing.service';

@Controller('v1/marketing/ai')
export class MarketingController {
  constructor(private m: MarketingService) {}

  @Post('copy') @Can('campaign:create')
  copy(@Ctx() ctx: RequestCtx, @Body() body: unknown) {
    const b = z.object({
      goal: z.string().min(3).max(500), audience: z.string().min(3).max(300),
      tone: z.string().max(50).default('friendly'), language: z.string().max(30).default('English'),
      offer: z.string().max(300).optional(),
    }).parse(body);
    return this.m.campaignCopy(ctx.tenantId, ctx.actor, b);
  }

  @Post('segment') @Can('ai:use')
  segment(@Ctx() ctx: RequestCtx, @Body() body: unknown) {
    const b = z.object({ description: z.string().min(3).max(500) }).parse(body);
    return this.m.buildSegment(ctx.tenantId, ctx.actor, b.description);
  }

  /** C23 · This month's AI usage: quota, what is left, cost and the split by feature. */
  @Get('usage') @Can('ai:use')
  usage(@Ctx() ctx: RequestCtx) {
    return this.m.usage(ctx.tenantId);
  }

  /** C21 · Next best action for one lead: rules always, AI-phrased when it can be. */
  @Post('next-action') @Can('lead:read')
  nextAction(@Ctx() ctx: RequestCtx, @Body() body: unknown) {
    const b = z.object({ leadId: z.string().uuid() }).parse(body);
    return this.m.nextAction(ctx.tenantId, ctx.actor, b.leadId);
  }

  @Post('reply-suggestions') @Can('message:send')
  replies(@Ctx() ctx: RequestCtx, @Body() body: unknown) {
    const b = z.object({ leadId: z.string().uuid() }).parse(body);
    return this.m.suggestReplies(ctx.tenantId, ctx.actor, b.leadId);
  }
}
