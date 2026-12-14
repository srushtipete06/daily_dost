import { Body, Controller, Get, Header, Param, ParseUUIDPipe, Post } from '@nestjs/common';
import { z } from 'zod';
import { Can, Ctx, type RequestCtx } from '../auth/decorators';
import { IMPORT_FIELDS, LeadsService } from './leads.service';

const dedupeSchema = z.object({
  phone: z.string().max(40).nullish(),
  email: z.string().max(200).nullish(),
  name: z.string().max(200).nullish(),
  company: z.string().max(200).nullish(),
  excludeId: z.string().uuid().optional(),
});

const mergeSchema = z.object({ duplicateId: z.string().uuid() });

const importSchema = z.object({
  csv: z.string().min(1).max(5_000_000),
  mapping: z.record(z.enum(['', ...IMPORT_FIELDS] as [string, ...string[]])),
  dryRun: z.boolean().optional(),
  ownerId: z.string().uuid().optional(),
  skipDuplicates: z.boolean().optional(),
});

@Controller('v1/leads')
export class LeadsController {
  constructor(private leads: LeadsService) {}

  /**
   * A13 · Called before a lead is created, and on reconnect for rows created offline.
   *
   * `lead:create`, not `lead:read`: the answer confirms whether a phone or email belongs to a
   * lead and names it, which hands back exactly what A11 masks for a viewer. Anyone who cannot
   * create a lead has no duplicate to check, so this costs nobody the warning.
   */
  @Post('dedupe-check') @Can('lead:create')
  dedupe(@Ctx() ctx: RequestCtx, @Body() body: unknown) {
    return this.leads.dedupeCheck(ctx.tenantId, ctx.actor, dedupeSchema.parse(body));
  }

  @Post(':id/merge') @Can('lead:update')
  merge(@Ctx() ctx: RequestCtx, @Param('id', ParseUUIDPipe) id: string, @Body() body: unknown) {
    return this.leads.merge(ctx.tenantId, ctx.actor, id, mergeSchema.parse(body).duplicateId);
  }

  /** A15 · Dry run by default: pass `dryRun: false` to actually write. */
  @Post('import') @Can('lead:create')
  import(@Ctx() ctx: RequestCtx, @Body() body: unknown) {
    return this.leads.import(ctx.tenantId, ctx.actor, importSchema.parse(body) as never);
  }

  @Get('export') @Can('export:read')
  @Header('content-type', 'application/json; charset=utf-8')
  export(@Ctx() ctx: RequestCtx) {
    return this.leads.exportCsv(ctx.tenantId, ctx.actor);
  }
}
