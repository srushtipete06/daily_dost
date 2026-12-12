import { Injectable, Logger } from '@nestjs/common';
import type { PoolClient } from 'pg';
import {
  MIN_SYNC_PROTOCOL, SYNC_ENTITIES, SYNC_PROTOCOL, applyPatchLww, camelToSnake, can, canOnRow, isReadOnlyEntity, parseHlc, uuidv7, visibleOwnerIds,
  type Actor, type Mutation, type Resource, type MutationResult, type Permission, type PulledChange, type PullResponse,
  type Page, type PushResponse, type SyncRow,
} from '@simplecrm/shared';
import { DbService } from '../db/db.service';
import { DevicesService } from '../auth/devices.service';
import { WhatsappService } from '../whatsapp/whatsapp.service';
import { normalizePhone } from '../common/phone';
import { TenantSettingsService } from '../tenant/tenant-settings.service';
import { logChange, rowToSync, serverClock, serverInsert, serverUpdate, toCol } from './row-store';

const MAX_CLOCK_SKEW_MS = 24 * 3600 * 1000;

/** Messages are governed by a single `message:send` permission; other entities use CRUD permissions. */
const permFor = (res: Resource, action: 'create' | 'update' | 'delete'): Permission =>
  (res === 'message' ? 'message:send' : `${res}:${action}`) as Permission;

export class UpgradeRequired extends Error {
  constructor(readonly yours: number) { super('client upgrade required'); }
  get body() {
    return {
      error: 'upgrade_required' as const,
      yours: this.yours, current: SYNC_PROTOCOL, minimum: MIN_SYNC_PROTOCOL,
      message: `this build speaks sync protocol ${this.yours}; the server needs ${MIN_SYNC_PROTOCOL}–${SYNC_PROTOCOL}. Update the app.`,
    };
  }
}

/** A19 · Accepts anything the server can still merge safely, and nothing else. */
export const protocolOk = (p: number) => Number.isInteger(p) && p >= MIN_SYNC_PROTOCOL && p <= SYNC_PROTOCOL;

export interface ListOptions {
  limit: number;
  cursor?: string;
  sort?: string;
  dir?: 'asc' | 'desc';
  q?: string;
  ownerId?: string;
  updatedSince?: string;
  filters?: Record<string, string | undefined>;
}

/** What `?q=` searches, per entity. One column each: this is a list filter, not full-text search. */
const SEARCHABLE: Record<string, string> = { leads: 'name', tasks: 'title', notes: 'body', messages: 'body' };

/** Equality filters a client may ask for. Anything else is ignored rather than passed to SQL. */
const FILTERABLE: Record<string, string[]> = {
  leads: ['stage', 'temp', 'source', 'currency'],
  tasks: ['status', 'priority', 'leadId'],
  notes: ['kind', 'leadId'],
  messages: ['direction', 'status', 'leadId'],
};

const SORTABLE: Record<string, string[]> = {
  default: ['updatedAt', 'createdAt'],
  leads: ['updatedAt', 'createdAt', 'name', 'valueMinor', 'stage'],
  tasks: ['updatedAt', 'createdAt', 'dueAt', 'priority'],
  notes: ['updatedAt', 'createdAt'],
  messages: ['updatedAt', 'createdAt'],
};

/**
 * `<sort value>|<id>`, base64url so it survives a query string and is obviously opaque.
 *
 * The value is rendered to text by Postgres, never by JavaScript: a `Date` holds milliseconds and
 * `updated_at` holds microseconds, so a cursor built from a JS Date rounds *down* and the next page
 * silently skips every row inside that microsecond. The suite caught it paging two rows at a time.
 */
const encodeCursor = (value: string | null, id: string) =>
  Buffer.from(`${value ?? ''}|${id}`).toString('base64url');

function decodeCursor(cursor?: string): { value: string; id: string } | null {
  if (!cursor) return null;
  const [value, id] = Buffer.from(cursor, 'base64url').toString().split('|');
  return id ? { value, id } : null;
}

@Injectable()
export class SyncService {
  private log = new Logger('sync');
  constructor(private db: DbService, private wa: WhatsappService, private settings: TenantSettingsService, private devices: DevicesService) {}

  /**
   * A8 · Who decides whether a row may be seen.
   *
   * For a lead or a task that is the row's own owner. For a note or a message it is the owner of
   * the lead they hang off: the note belongs to the conversation, not to whoever typed it. A row
   * whose parent cannot be found (a note pushed before its lead arrives) falls back to its author,
   * and is re-logged the moment the lead shows up.
   */
  private async visibilityOwner(c: PoolClient, entity: string, row: Record<string, unknown>): Promise<string | null> {
    const def = SYNC_ENTITIES[entity];
    const own = (row[camelToSnake(def.ownerField)] as string) ?? null;
    if (!def.visibility) return own;
    const parentId = row[def.visibility.parentColumn] as string | undefined;
    if (!parentId) return own;
    const p = (await c.query(`select owner_id from ${def.visibility.parentTable} where id = $1`, [parentId])).rows[0];
    return (p?.owner_id as string) ?? own;
  }

  /**
   * A8 · Everything hanging off a lead changes hands with it: the new owner pulls the notes and
   * the conversation, the old owner gets a scope-delete for them. Stage history carries its own
   * owner column (A12); notes and messages are judged through the lead, so they need no column
   * change — only a change_log entry, which is what makes both devices re-evaluate them.
   */
  private async reassignChildren(c: PoolClient, tenantId: string, leadId: string, oldOwner: string | null, newOwner: string) {
    const hist = await c.query(`select id from lead_stage_history where lead_id = $1 and owner_id <> $2`, [leadId, newOwner]);
    for (const r of hist.rows) await serverUpdate(c, tenantId, 'leadStageHistory', r.id, { ownerId: newOwner });

    for (const [entity, def] of Object.entries(SYNC_ENTITIES)) {
      if (!def.visibility) continue;
      const rows = await c.query(`select id from ${def.table} where ${def.visibility.parentColumn} = $1`, [leadId]);
      for (const r of rows.rows) await logChange(c, tenantId, entity, r.id, oldOwner, newOwner);
    }
  }

  // ------------------------------------------------------------------ PUSH
  async push(tenantId: string, actor: Actor, req: { protocol: number; deviceId: string; mutations: Mutation[] }): Promise<PushResponse> {
    if (!protocolOk(req.protocol)) throw new UpgradeRequired(req.protocol);
    const afterCommit: Array<() => void> = [];
    const results = await this.db.tx(tenantId, async (c) => {
      // A10: a revoked device is refused outright; changes made while its offline window had
      // lapsed are refused one by one (they never reach applied_mutations, so a retry is refused too).
      const lapsed = await this.devices.forPush(c, tenantId, actor.id, req.deviceId);
      const out: MutationResult[] = [];
      for (const m of req.mutations.slice(0, 200)) {
        let wall = NaN;
        try { wall = parseHlc(m.hlc).wall; } catch { /* applyMutation rejects it as invalid */ }
        if (Number.isFinite(wall) && lapsed(wall)) { out.push({ id: m.id, status: 'rejected', reason: 'offline_expired' }); continue; }
        out.push(await this.applyIsolated(c, tenantId, actor, m, afterCommit));
      }
      return out;
    });
    afterCommit.forEach((f) => f());
    return { results, serverTime: new Date().toISOString() };
  }

  /** Each mutation runs in a savepoint so one bad mutation cannot poison the batch. */
  private async applyIsolated(c: PoolClient, tenantId: string, actor: Actor, m: Mutation, after: Array<() => void>): Promise<MutationResult> {
    await c.query('savepoint m');
    try {
      const r = await this.applyMutation(c, tenantId, actor, m, after);
      await c.query('release savepoint m');
      return r;
    } catch (e) {
      await c.query('rollback to savepoint m');
      this.log.error(`mutation ${m.id} failed: ${(e as Error).message}`);
      return { id: m.id, status: 'rejected', reason: 'invalid' };
    }
  }

  /** Shared by /sync/push and REST writes. Server is authoritative for permissions + validation. */
  async applyMutation(c: PoolClient, tenantId: string, actor: Actor, m: Mutation, after: Array<() => void> = []): Promise<MutationResult> {
    const def = SYNC_ENTITIES[m.entity];
    if (!def) return { id: m.id, status: 'rejected', reason: 'unknown_entity' };
    // A12: server-written entities (stage history) are pull-only. Checked before the idempotency
    // insert so a retry gets the same answer instead of "duplicate".
    if (isReadOnlyEntity(m.entity)) return { id: m.id, status: 'rejected', reason: 'forbidden' };

    // Role-level gate, before anything else is looked at. Whether the actor may touch *this row*
    // depends on who owns it and is checked below; what we can say already is whether the role may
    // write this kind of row at all. Two reasons to do it here: a caller with no business writing
    // should not be told whether their payload parses, and a delete of a row this server has never
    // seen must not come back "applied" to someone who could never have deleted it.
    const coarse: Permission[] = m.op === 'delete'
      ? [permFor(def.resource, 'delete')]
      : [permFor(def.resource, 'create'), permFor(def.resource, 'update')];
    if (!coarse.some((perm) => can(actor.role, perm))) return { id: m.id, status: 'rejected', reason: 'forbidden' };

    // idempotency: a mutation id is applied at most once
    const ins = await c.query(`insert into applied_mutations(id, tenant_id) values($1,$2) on conflict do nothing`, [m.id, tenantId]);
    if (!ins.rowCount) return { id: m.id, status: 'duplicate' };

    if (parseHlc(m.hlc).wall > Date.now() + MAX_CLOCK_SKEW_MS) return { id: m.id, status: 'rejected', reason: 'clock' };
    serverClock.receive(m.hlc);

    let patch: Record<string, unknown> = m.op === 'delete' ? { deletedAt: new Date().toISOString() } : (m.patch ?? {});
    const allowed = Object.fromEntries(Object.entries(patch).filter(([k]) => def.writable.includes(k)));
    const parsed = def.schema.safeParse(allowed);
    if (!parsed.success) return { id: m.id, status: 'rejected', reason: 'invalid' };
    patch = parsed.data as Record<string, unknown>;

    if (m.entity === 'leads') {
      const settings = await this.settings.forClient(c, tenantId);
      // A14: store one spelling of a phone number, whatever the client typed.
      if ('phone' in patch) patch.phone = normalizePhone(patch.phone as string | null, settings.defaultRegion as never).value;
      // A16: stages are per-tenant data, so this is the only place that knows which are real.
      if ('stage' in patch && !settings.stages.includes(patch.stage as string)) {
        return { id: m.id, status: 'rejected', reason: 'invalid' };
      }
    }

    const res = def.resource;
    const ownerCol = camelToSnake(def.ownerField);
    const existing = (await c.query(`select * from ${def.table} where id = $1 for update`, [m.rowId])).rows[0];

    if (existing) {
      const oldOwner = await this.visibilityOwner(c, m.entity, existing);
      const isDelete = !!patch.deletedAt;
      const perm = permFor(res, isDelete ? 'delete' : 'update');
      if (!canOnRow(actor, perm, oldOwner)) return { id: m.id, status: 'rejected', reason: 'forbidden' };
      const newOwner = patch[def.ownerField] as string | undefined;
      if (newOwner && newOwner !== oldOwner) {
        const reassign = res === 'lead' ? ('lead:reassign' as Permission) : permFor(res, 'update');
        if (!canOnRow(actor, reassign, oldOwner) || !canOnRow(actor, reassign, newOwner)) {
          return { id: m.id, status: 'rejected', reason: 'forbidden' };
        }
      }
      const current = rowToSync(m.entity, existing);
      const next = applyPatchLww(current, patch, m.hlc);
      const changed = Object.keys(next._clocks).filter((f) => next._clocks[f] !== current._clocks[f]);
      if (changed.length) {
        const sets = changed.map((f, i) => `${camelToSnake(f)} = $${i + 3}`);
        const vals = changed.map((f) => toCol(camelToSnake(f), next[f]));
        await c.query(
          `update ${def.table} set ${sets.join(', ')}, field_clocks = $1, updated_at = now() where id = $2`,
          [JSON.stringify(next._clocks), m.rowId, ...vals]);
        const owner = def.visibility
          ? ((await this.visibilityOwner(c, m.entity, { ...existing, ...{ [def.visibility.parentColumn]: next[def.visibility.via] ?? existing[def.visibility.parentColumn] } })) ?? oldOwner)
          : ((next[def.ownerField] as string) ?? oldOwner);
        await logChange(c, tenantId, m.entity, m.rowId, oldOwner, owner);

        if (m.entity === 'leads') {
          const leadOwner = owner ?? actor.id; // leads.owner_id is NOT NULL; this only quiets the type
          // A12: one history row per stage change, with who moved it and when.
          if (changed.includes('stage')) {
            await this.recordStageChange(c, tenantId, m.rowId, current.stage as string | null, next.stage as string, actor.id, leadOwner);
          }
          // Everything that hangs off the lead follows it.
          if (leadOwner !== oldOwner) await this.reassignChildren(c, tenantId, m.rowId, oldOwner, leadOwner);
        }
      }
      return { id: m.id, status: 'applied' };
    }

    // ---- create
    if (m.op === 'delete') return { id: m.id, status: 'applied' };
    // `author` is who wrote it and is stored on the row; `owner` is who may see it (A8). For a
    // lead or a task they are the same person; for a note or a message the lead decides.
    const author = (patch[def.ownerField] as string | undefined) ?? actor.id;
    const owner = def.visibility
      ? ((await this.visibilityOwner(c, m.entity, { [def.visibility.parentColumn]: patch[def.visibility.via], [camelToSnake(def.ownerField)]: author })) ?? author)
      : author;
    if (!canOnRow(actor, permFor(res, 'create'), owner)) return { id: m.id, status: 'rejected', reason: 'forbidden' };

    // server-controlled fields are never taken from the client
    const serverFields = m.entity === 'messages' ? { direction: 'out', status: 'queued' } : {};
    const next = applyPatchLww({ id: m.rowId, _clocks: {} } as SyncRow, { ...patch, ...serverFields, [def.ownerField]: author }, m.hlc);
    const fields = Object.keys(next._clocks);
    const cols = ['id', 'tenant_id', ...fields.map(camelToSnake), 'field_clocks'];
    const vals = [m.rowId, tenantId, ...fields.map((f) => toCol(camelToSnake(f), next[f])), JSON.stringify(next._clocks)];
    await c.query(`insert into ${def.table}(${cols.join(',')}) values(${vals.map((_, i) => `$${i + 1}`).join(',')})`, vals);
    await logChange(c, tenantId, m.entity, m.rowId, null, owner);
    if (m.entity === 'leads') {
      await this.recordStageChange(c, tenantId, m.rowId, null, (next.stage as string) ?? 'New', actor.id, owner);
      // A note or a message can reach the server before the lead it belongs to (two devices, one
      // outbox each). Re-log the orphans now that the lead — and therefore their visibility — exists.
      await this.reassignChildren(c, tenantId, m.rowId, null, owner);
    }
    if (m.entity === 'messages') after.push(() => this.wa.enqueue(tenantId, m.rowId));
    return { id: m.id, status: 'applied' };
  }

  /** A12 · Append-only; rows are never updated except to follow a reassignment. */
  private async recordStageChange(
    c: PoolClient, tenantId: string, leadId: string,
    fromStage: string | null, toStage: string, actorId: string, ownerId: string,
  ) {
    await serverInsert(c, tenantId, 'leadStageHistory', uuidv7(), {
      leadId, fromStage, toStage, actorId, at: new Date().toISOString(), ownerId,
    });
  }



  // ------------------------------------------------------------------ PULL
  /**
   * Returns changes after `cursor` that the actor may see. Visibility is evaluated against the
   * *current* owner (visible -> send row) and the *previous* owner (lost visibility -> send scope-delete).
   */
  async pull(tenantId: string, actor: Actor, cursor: number, limit: number, protocol = SYNC_PROTOCOL): Promise<PullResponse> {
    // A19: a client too old to merge safely is stopped here too, not only on push. Letting it
    // pull and then refusing its writes is the worst of both: it shows data it cannot save.
    if (!protocolOk(protocol)) throw new UpgradeRequired(protocol);
    limit = Math.min(Math.max(limit || 500, 1), 1000);
    return this.db.tx(tenantId, async (c) => {
      // A9: a remote wipe outranks everything else this device was about to receive.
      const me = (await c.query(`select wipe_requested_at from users where id = $1`, [actor.id])).rows[0];
      if (me?.wipe_requested_at) return { changes: [], nextCursor: cursor, hasMore: false, wipe: true, protocol: SYNC_PROTOCOL, serverTime: new Date().toISOString() };
      const log = (await c.query(
        `select seq, entity, row_id, owner_before from change_log where seq > $1 order by seq limit $2`, [cursor, limit])).rows;
      if (!log.length) return { changes: [], nextCursor: cursor, hasMore: false, protocol: SYNC_PROTOCOL, serverTime: new Date().toISOString() };

      const latest = new Map<string, any>();            // current state is sent once per row
      const ownersSeen = new Map<string, Set<string>>(); // every owner this row had within the batch
      for (const l of log) {
        const k = `${l.entity}:${l.row_id}`;
        latest.set(k, l);
        if (!ownersSeen.has(k)) ownersSeen.set(k, new Set());
        if (l.owner_before) ownersSeen.get(k)!.add(l.owner_before);
        if (l.owner_after) ownersSeen.get(k)!.add(l.owner_after);
      }
      const byEntity = new Map<string, string[]>();
      for (const l of latest.values()) {
        if (!byEntity.has(l.entity)) byEntity.set(l.entity, []);
        byEntity.get(l.entity)!.push(l.row_id);
      }

      const changes: PulledChange[] = [];
      for (const [entity, ids] of byEntity) {
        const def = SYNC_ENTITIES[entity];
        if (!def) continue;
        const readPerm = `${def.resource}:read` as Permission;
        if (!visibleOwnerIds(actor, readPerm)) continue;
        // A8: a note or a message is read through its lead, so the owner comes from the join.
        const rows = (await c.query(
          def.visibility
            ? `select t.*, p.owner_id as vis_owner from ${def.table} t
                 left join ${def.visibility.parentTable} p on p.id = t.${def.visibility.parentColumn}
                where t.id = any($1)`
            : `select * from ${def.table} where id = any($1)`, [ids])).rows;
        for (const r of rows) {
          const owner = (def.visibility ? r.vis_owner : undefined) ?? (r[camelToSnake(def.ownerField)] as string);
          const seen = [...(ownersSeen.get(`${entity}:${r.id}`) ?? [])];
          if (canOnRow(actor, readPerm, owner)) {
            changes.push({ entity, row: rowToSync(entity, r), deleted: !!r.deleted_at, reason: r.deleted_at ? 'tombstone' : undefined });
          } else if (seen.some((o) => canOnRow(actor, readPerm, o))) {
            changes.push({ entity, row: { id: r.id, _clocks: {} }, deleted: true, reason: 'scope' });
          }
        }
      }
      return {
        changes, nextCursor: log[log.length - 1].seq as number, hasMore: log.length === limit,
        protocol: SYNC_PROTOCOL, serverTime: new Date().toISOString(),
      };
    });
  }

  /** REST list helper: rows visible to the actor (current owner scope). */
  /**
   * A30 · The REST list: a keyset page, filtered and sorted, scoped the same way a pull is.
   *
   * Keyset rather than offset because the list screens page through tens of thousands of leads
   * while rows are being edited: `offset 20000` both re-sorts the table and skips or repeats rows
   * as the data moves under it. The cursor is the last row's sort value and id.
   */
  async listVisible(c: PoolClient, entity: string, actor: Actor, opts: ListOptions): Promise<Page<SyncRow> | null> {
    const def = SYNC_ENTITIES[entity];
    const scope = visibleOwnerIds(actor, `${def.resource}:read` as Permission);
    if (!scope) return null;

    // A8: scope a note or a message by the lead it hangs off, not by who wrote it.
    const from = def.visibility
      ? `${def.table} t left join ${def.visibility.parentTable} p on p.id = t.${def.visibility.parentColumn}`
      : `${def.table} t`;
    const ownerExpr = def.visibility ? `coalesce(p.owner_id, t.${camelToSnake(def.ownerField)})` : `t.${camelToSnake(def.ownerField)}`;

    const where = ['t.deleted_at is null'];
    const params: unknown[] = [];
    const add = (sql: string, value: unknown) => { params.push(value); where.push(sql.replace('?', `$${params.length}`)); };

    if (scope !== 'all') add(`${ownerExpr} = any(?)`, scope);
    if (opts.ownerId) add(`${ownerExpr} = ?`, opts.ownerId);
    if (opts.q) add(`(t.${SEARCHABLE[entity] ?? 'id::text'} ilike '%' || ? || '%')`, opts.q);
    if (opts.updatedSince) add('t.updated_at > ?', opts.updatedSince);
    for (const [col, value] of Object.entries(opts.filters ?? {})) {
      if (!FILTERABLE[entity]?.includes(col) || value === undefined) continue;
      add(`t.${camelToSnake(col)} = ?`, value);
    }

    const sortCol = (SORTABLE[entity] ?? SORTABLE.default).includes(opts.sort ?? '') ? camelToSnake(opts.sort!) : 'updated_at';
    const dir = opts.dir === 'asc' ? 'asc' : 'desc';
    const cmp = dir === 'asc' ? '>' : '<';
    const after = decodeCursor(opts.cursor);
    if (after) {
      params.push(after.value, after.id);
      where.push(`(t.${sortCol}, t.id) ${cmp} ($${params.length - 1}, $${params.length})`);
    }

    params.push(opts.limit + 1);
    // `__cursor` is the sort value as Postgres itself prints it, so the next page resumes on exactly
    // the value this page ended on. Casting it back in the comparison keeps the index usable.
    const rows = (await c.query(
      `select t.*, t.${sortCol}::text as __cursor from ${from} where ${where.join(' and ')}
       order by t.${sortCol} ${dir}, t.id ${dir} limit $${params.length}`,
      params)).rows;

    const hasMore = rows.length > opts.limit;
    const items = rows.slice(0, opts.limit);
    const last = items[items.length - 1];
    return {
      items: items.map((r) => rowToSync(entity, r)),
      nextCursor: hasMore && last ? encodeCursor(last.__cursor, last.id) : null,
      hasMore,
    };
  }
}
