import { Body, Controller, Get, HttpException, Post, Query } from '@nestjs/common';
import { z } from 'zod';
import { AllowWipe, Ctx, RequestCtx } from '../auth/decorators';
import { SyncService, UpgradeRequired } from './sync.service';

const pushSchema = z.object({
  protocol: z.number(),
  deviceId: z.string().min(1).max(100),
  mutations: z.array(z.object({
    id: z.string().min(1).max(100),
    entity: z.string(),
    rowId: z.string().uuid(),
    op: z.enum(['upsert', 'delete']),
    patch: z.record(z.unknown()).optional(),
    hlc: z.string().regex(/^\d{13}-\d{4}-.+$/),
  })).max(200),
});

@Controller('v1/sync')
export class SyncController {
  constructor(private sync: SyncService) {}

  @Post('push')
  async push(@Ctx() ctx: RequestCtx, @Body() body: unknown) {
    const req = pushSchema.parse(body);
    try { return await this.sync.push(ctx.tenantId, ctx.actor, req); }
    catch (e) { throw asHttp(e); }
  }

  /**
   * A19 · `protocol` is optional so an older build keeps working until MIN_SYNC_PROTOCOL moves;
   * once it does, that build is told to upgrade here rather than being handed rows it cannot merge.
   */
  @Get('pull') @AllowWipe()
  async pull(
    @Ctx() ctx: RequestCtx,
    @Query('cursor') cursor = '0',
    @Query('limit') limit = '500',
    @Query('protocol') protocol?: string,
  ) {
    try {
      return await this.sync.pull(ctx.tenantId, ctx.actor, Number(cursor) || 0, Number(limit) || 500,
        protocol === undefined ? undefined : Number(protocol));
    } catch (e) { throw asHttp(e); }
  }
}

/** 426 carries the numbers, so a client can say *which* version it needs rather than "update". */
const asHttp = (e: unknown) => (e instanceof UpgradeRequired ? new HttpException(e.body, 426) : e);
