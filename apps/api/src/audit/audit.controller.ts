import { Controller, Get, Query } from '@nestjs/common';
import { z } from 'zod';
import { Can, Ctx, type RequestCtx } from '../auth/decorators';
import { AuditService } from './audit.service';

const auditQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  cursor: z.string().max(512).optional(),
});

@Controller('v1/admin')
export class AuditController {
  constructor(private audit: AuditService) {}

  @Get('audit')
  @Can('audit:read')
  getAudit(@Ctx() ctx: RequestCtx, @Query() query: Record<string, string>) {
    const parsed = auditQuerySchema.parse({
      limit: query.limit,
      cursor: query.cursor,
    });
    return this.audit.list(ctx.tenantId, parsed.limit, parsed.cursor);
  }
}
