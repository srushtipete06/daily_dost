import { Controller, Get, Param, Post, Query } from '@nestjs/common';
import { z } from 'zod';
import { Ctx, RequestCtx } from './decorators';
import { DevicesService } from './devices.service';

const listQuery = z.object({ userId: z.string().uuid().optional(), all: z.enum(['1', 'true']).optional() });

/** A10 · Where your sessions live. Anyone may list and revoke their own; admins anyone's. */
@Controller('v1/devices')
export class DevicesController {
  constructor(private devices: DevicesService) {}

  @Get()
  list(@Ctx() ctx: RequestCtx, @Query() q: unknown) {
    const p = listQuery.parse(q ?? {});
    return this.devices.list(ctx, { userId: p.userId, all: !!p.all });
  }

  @Post(':id/revoke')
  revoke(@Ctx() ctx: RequestCtx, @Param('id') id: string) {
    return this.devices.revoke(ctx, id);
  }
}
