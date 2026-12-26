import { Body, Controller, Delete, Get, NotFoundException, Param, ParseUUIDPipe, Patch, Post, Query, BadRequestException } from '@nestjs/common';
import { SYNC_ENTITIES, canOnRow, uuidv7, type Permission } from '@simplecrm/shared';
import { Ctx, RequestCtx } from '../auth/decorators';
import { DbService } from '../db/db.service';
import { SyncService } from '../sync/sync.service';
import { rowToSync, serverClock } from '../sync/row-store';


/**
 * Generic online REST over the synced entities: /v1/records/leads, /tasks, /notes, /messages.
 * Writes reuse SyncService.applyMutation, so REST and sync can never disagree on RBAC or merge rules.
 * (Reference implementation for new modules; add bespoke controllers where REST needs richer queries.)
 */
@Controller('v1/records/:entity')
export class RecordsController {
  constructor(private db: DbService, private sync: SyncService) {}

  private def(entity: string) {
    // A25: validate entity name to prevent injection - only allow known entities
    if (!/^[a-z][a-z0-9]*$/.test(entity) || !SYNC_ENTITIES[entity]) {
      throw new NotFoundException('unknown entity');
    }
    return SYNC_ENTITIES[entity];
  }

  /**
   * A30 · `GET /v1/records/:entity?limit&cursor&sort&dir&q&ownerId&updatedSince&<filters>`
   *
   * Returns `{ items, nextCursor, hasMore }`. Keep passing `nextCursor` back as `cursor` until it
   * is null; there is no page number, because rows move while a long list is being read.
   * Unknown query keys are ignored, and only the columns in SyncService's own allow-lists are
   * ever filtered or sorted on — nothing from the query string reaches SQL as an identifier.
   */
  @Get()
  list(@Ctx() ctx: RequestCtx, @Param('entity') entity: string, @Query() query: Record<string, string>) {
    this.def(entity);
    const { limit, cursor, sort, dir, q, ownerId, updatedSince, offset, ...filters } = query;
    return this.db.tx(ctx.tenantId, async (c) => {
      const page = await this.sync.listVisible(c, entity, ctx.actor, {
        limit: Math.min(Math.max(Number(limit) || 50, 1), 200),
        cursor, sort, dir: dir === 'asc' ? 'asc' : 'desc', q, ownerId, updatedSince, filters,
      });
      if (!page) throw new NotFoundException(); // no read permission: do not reveal the entity
      return page;
    });
  }

  @Get(':id')
  get(@Ctx() ctx: RequestCtx, @Param('entity') entity: string, @Param('id', ParseUUIDPipe) id: string) {
    const d = this.def(entity);
    return this.db.tx(ctx.tenantId, async (c) => {
      const r = (await c.query(`select * from ${d.table} where id = $1 and deleted_at is null`, [id])).rows[0];
      const owner = r?.[d.ownerField.replace(/[A-Z]/g, (m) => '_' + m.toLowerCase())];
      if (!r || !canOnRow(ctx.actor, `${d.resource}:read` as Permission, owner)) throw new NotFoundException();
      return rowToSync(entity, r, ctx.actor);
    });
  }

  @Post()
  create(@Ctx() ctx: RequestCtx, @Param('entity') entity: string, @Body() body: Record<string, unknown>) {
    return this.write(ctx, entity, (body.id as string) ?? uuidv7(), 'upsert', body);
  }

  @Patch(':id')
  update(@Ctx() ctx: RequestCtx, @Param('entity') entity: string, @Param('id', ParseUUIDPipe) id: string, @Body() body: Record<string, unknown>) {
    return this.write(ctx, entity, id, 'upsert', body);
  }

  @Delete(':id')
  remove(@Ctx() ctx: RequestCtx, @Param('entity') entity: string, @Param('id', ParseUUIDPipe) id: string) {
    return this.write(ctx, entity, id, 'delete');
  }

  private async write(ctx: RequestCtx, entity: string, rowId: string, op: 'upsert' | 'delete', patch?: Record<string, unknown>) {
    const d = this.def(entity);
    const result = await this.db.tx(ctx.tenantId, async (c) => {
      const res = await this.sync.applyMutation(c, ctx.tenantId, ctx.actor,
        { id: `rest-${uuidv7()}`, entity, rowId, op, patch, hlc: serverClock.next() }, ctx.requestId);
      if (res.status === 'rejected') return res;
      const r = (await c.query(`select * from ${d.table} where id = $1`, [rowId])).rows[0];
      return { ...res, row: r ? rowToSync(entity, r, ctx.actor) : null };
    });
    if (result.status === 'rejected') throw new BadRequestException(`rejected: ${result.reason}`);
    return result;
  }
}
