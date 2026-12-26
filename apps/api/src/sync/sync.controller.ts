import { Body, Controller, Get, HttpException, Post, Query, UseInterceptors } from '@nestjs/common';
import { z } from 'zod';
import { AllowWipe, Ctx, RequestCtx } from '../auth/decorators';
import { SyncMetricsInterceptor } from '../metrics/sync-metrics.interceptor';
import { ResyncRequired, SyncService, UpgradeRequired } from './sync.service';

const pushSchema = z.object({
  protocol: z.number(),
  deviceId: z.string().min(1).max(100),
  mutations: z.array(z.object({
    id: z.string().min(1).max(100),
    entity: z.string().min(1).max(50), // A25: prevent entity injection
    rowId: z.string().uuid(),
    op: z.enum(['upsert', 'delete']),
    patch: z.record(z.unknown()).refine(
      // A25: limit patch size to prevent DoS
      (val) => JSON.stringify(val).length <= 1_000_000,
      { message: 'patch exceeds 1MB limit' }
    ).optional(),
    hlc: z.string().regex(/^\d{13}-\d{4}-.+$/),
    baseClocks: z.record(z.union([
      z.string().regex(/^\d{13}-\d{4}-.+$/),
      z.null(),
    ])).optional(),
  })).max(200).refine(
    // A25: total mutations size limit
    (mutations) => JSON.stringify(mutations).length <= 2_000_000,
    { message: 'total mutations exceed 2MB limit' }
  ),
});

export const conflictsQuerySchema = z.object({
  limit: z.string().regex(/^[1-9]\d*$/, 'invalid limit').optional()
    .transform((v) => v === undefined ? 50 : Number(v))
    .pipe(z.number().safe().int().min(1).max(200)),
  cursor: z.string().max(512).optional(),
});

export const pullQuerySchema = z.object({
  cursor: z.string().regex(/^(0|[1-9]\d*)$/, 'invalid cursor').optional()
    .transform((v) => v === undefined ? 0 : Number(v))
    .pipe(z.number().safe().int().min(0)),
  limit: z.string().regex(/^[1-9]\d*$/, 'invalid limit').optional()
    .transform((v) => v === undefined ? 500 : Number(v))
    .pipe(z.number().safe().int().min(1).max(1000)),
  deviceId: z.string().min(1).max(100).optional(),
  resyncAck: z.string().uuid().optional(),
});

@Controller('v1/sync')
@UseInterceptors(SyncMetricsInterceptor)
export class SyncController {
  constructor(private sync: SyncService) {}

  @Post('push')
  async push(@Ctx() ctx: RequestCtx, @Body() body: unknown) {
    const req = pushSchema.parse(body);
    try { return await this.sync.push(ctx.tenantId, ctx.actor, req, ctx.requestId); }
    catch (e) { throw asHttp(e); }
  }

  @Get('conflicts')
  async conflicts(
    @Ctx() ctx: RequestCtx,
    @Query('limit') limit?: string,
    @Query('cursor') cursor?: string,
  ) {
    const query = conflictsQuerySchema.parse({ limit, cursor });
    return this.sync.listConflicts(ctx.tenantId, ctx.actor, query.limit, query.cursor);
  }

  /**
   * A19 · `protocol` is optional so an older build keeps working until MIN_SYNC_PROTOCOL moves;
   * once it does, that build is told to upgrade here rather than being handed rows it cannot merge.
   */
  @Get('pull') @AllowWipe()
  async pull(
    @Ctx() ctx: RequestCtx,
    @Query('cursor') cursor?: string,
    @Query('limit') limit?: string,
    @Query('protocol') protocol?: string,
    @Query('deviceId') deviceId?: string,
    @Query('resyncAck') resyncAck?: string,
  ) {
    try {
      const query = pullQuerySchema.parse({ cursor, limit, deviceId, resyncAck });
      return await this.sync.pull(ctx.tenantId, ctx.actor, query.cursor, query.limit,
        protocol === undefined ? undefined : Number(protocol), query.deviceId, query.resyncAck);
    } catch (e) { throw asHttp(e); }
  }
}

/** 426 carries the numbers, so a client can say *which* version it needs rather than "update". */
const asHttp = (e: unknown) => {
  if (e instanceof UpgradeRequired) return new HttpException(e.body, 426);
  if (e instanceof ResyncRequired) return new HttpException(e.body, 410);
  return e;
};
