import { BadRequestException, Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { PinoLogger } from 'nestjs-pino';
import { isDeepStrictEqual } from 'node:util';
import type { PoolClient } from 'pg';
import {
  MIN_SYNC_PROTOCOL, SYNC_ENTITIES, SYNC_PROTOCOL, applyPatchLww, camelToSnake, can, canOnRow, compareHlc, isReadOnlyEntity, missingLostReason, parseHlc, uuidv7, visibleOwnerIds,
  type Actor, type ConflictPage, type ConflictRecord, type Mutation, type Resource, type MutationResult, type Permission, type PulledChange, type PullResponse,
  type Page, type PushResponse, type SyncRow,
} from '@simplecrm/shared';
import { DbService } from '../db/db.service';
import { writeAudit } from '../common/audit';
import { insertWhatsappJobOutbox } from '../whatsapp/whatsapp-outbox';
import { DevicesService } from '../auth/devices.service';
import { maskViewerSensitiveFields } from '../common/masking';
import { normalizePhone } from '../common/phone';
import { captureUnexpectedException } from '../common/sentry';
import { errorType, sanitizeLogFields } from '../common/log-sanitizer';
import { TenantSettingsService } from '../tenant/tenant-settings.service';
import { lockChangeLogTenant, logChange, rowToSync, serverClock, serverInsert, serverUpdate, toCol } from './row-store';

const MAX_CLOCK_SKEW_MS = 24 * 3600 * 1000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const CONFLICT_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

interface LosingField {
  field: string;
  value: unknown;
  actorId: string | null;
  hlc: string;
}

/** Find overwritten versions only when the mutation was based on a different field clock. */
export function findLosingFields(
  current: SyncRow,
  patch: Record<string, unknown>,
  incomingHlc: string,
  baseClocks: Record<string, string | null> | undefined,
  incomingActorId: string,
  fieldActors: Record<string, string | null> = {},
): LosingField[] {
  if (!baseClocks) return [];
  const losing: LosingField[] = [];
  for (const [field, incomingValue] of Object.entries(patch)) {
    if (!Object.prototype.hasOwnProperty.call(baseClocks, field)) continue;
    const currentHlc = current._clocks[field];
    if (
      !currentHlc ||
      compareHlc(baseClocks[field] ?? undefined, currentHlc) >= 0 ||
      isDeepStrictEqual(current[field], incomingValue)
    ) continue;

    if (compareHlc(incomingHlc, currentHlc) > 0) {
      losing.push({ field, value: current[field] ?? null, actorId: fieldActors[field] ?? null, hlc: currentHlc });
    } else {
      losing.push({ field, value: incomingValue, actorId: incomingActorId, hlc: incomingHlc });
    }
  }
  return losing;
}

const encodeConflictCursor = (timestamp: string, id: string) =>
  Buffer.from(`${timestamp}|${id}`).toString('base64url');

function decodeConflictCursor(cursor?: string): { timestamp: string; id: string } | null {
  if (!cursor) return null;
  if (cursor.length > 512 || !/^[A-Za-z0-9_-]+$/.test(cursor)) {
    throw new BadRequestException({ error: 'validation_failed', message: 'invalid cursor' });
  }
  const decoded = Buffer.from(cursor, 'base64url').toString();
  const [timestamp, id, ...extra] = decoded.split('|');
  const parsedTimestamp = timestamp && CONFLICT_TIMESTAMP_RE.test(timestamp)
    ? new Date(`${timestamp.slice(0, 19)}Z`)
    : null;
  if (
    Buffer.from(decoded).toString('base64url') !== cursor ||
    !timestamp || !CONFLICT_TIMESTAMP_RE.test(timestamp) ||
    !parsedTimestamp || !Number.isFinite(parsedTimestamp.valueOf()) ||
    parsedTimestamp.toISOString().slice(0, 19) !== timestamp.slice(0, 19) ||
    !id || !UUID_RE.test(id) || extra.length
  ) {
    throw new BadRequestException({ error: 'validation_failed', message: 'invalid cursor' });
  }
  return { timestamp, id };
}

/** Messages are governed by a single `message:send` permission; other entities use CRUD permissions. */
const permFor = (res: Resource, action: 'create' | 'update' | 'delete'): Permission =>
  (res === 'message' ? 'message:send' : `${res}:${action}`) as Permission;

export class UpgradeRequired extends Error {
  constructor(readonly yours: number, private readonly detail?: string) { super('client upgrade required'); }
  get body() {
    return {
      error: 'upgrade_required' as const,
      yours: this.yours, current: SYNC_PROTOCOL, minimum: MIN_SYNC_PROTOCOL,
      message: this.detail ?? `this build speaks sync protocol ${this.yours}; the server needs ${MIN_SYNC_PROTOCOL}–${SYNC_PROTOCOL}. Update the app.`,
    };
  }
}

export class ResyncRequired extends Error {
  constructor(readonly baseCursor: number, readonly resyncId: string) {
    super('local sync cursor is no longer available');
  }
  get body() {
    return { error: 'resync_required' as const, baseCursor: this.baseCursor, resyncId: this.resyncId };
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
  constructor(
    private db: DbService,
    private settings: TenantSettingsService,
    private devices: DevicesService,
    private readonly log: PinoLogger,
  ) {}

  /** Read conflicts only for target rows currently visible to this actor. */
  async listConflicts(tenantId: string, actor: Actor, limit = 50, cursor?: string): Promise<ConflictPage> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
      throw new BadRequestException({ error: 'validation_failed', message: 'invalid limit' });
    }
    const after = decodeConflictCursor(cursor);
    return this.db.tx(tenantId, async (c) => {
      const candidates: Array<ConflictRecord & { visibleOwner: string | null }> = [];
      for (const [entity, def] of Object.entries(SYNC_ENTITIES)) {
        if (!def.writable.length) continue;
        const permission = `${def.resource}:read` as Permission;
        const scope = visibleOwnerIds(actor, permission);
        if (!scope || (Array.isArray(scope) && !scope.length)) continue;

        const ownerColumn = camelToSnake(def.ownerField);
        const ownerExpression = def.visibility
          ? `coalesce(parent.owner_id, target.${ownerColumn})`
          : `target.${ownerColumn}`;
        const params: unknown[] = [entity];
        const where = ['cr.entity = $1'];
        if (after) {
          params.push(after.timestamp, after.id);
          where.push(`(cr.created_at, cr.id) < ($${params.length - 1}::timestamptz, $${params.length}::uuid)`);
        }
        if (Array.isArray(scope)) {
          params.push(scope);
          where.push(`${ownerExpression} = any($${params.length}::uuid[])`);
        }
        params.push(limit + 1);
        const parentJoin = def.visibility
          ? `left join ${def.visibility.parentTable} parent on parent.id = target.${def.visibility.parentColumn}`
          : '';
        const rows = (await c.query(
          `select cr.id::text, cr.entity, cr.row_id::text, cr.field, cr.losing_value,
                  cr.losing_actor_id::text, cr.losing_hlc,
                  to_char(cr.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as timestamp,
                  ${ownerExpression} as visible_owner
             from conflict_records cr
             join ${def.table} target on target.id = cr.row_id
             ${parentJoin}
            where ${where.join(' and ')}
            order by cr.created_at desc, cr.id desc
            limit $${params.length}`,
          params,
        )).rows;

        for (const row of rows) {
          if (!canOnRow(actor, permission, row.visible_owner)) continue;
          let losingValue = row.losing_value;
          if (actor.role === 'viewer') {
            losingValue = maskViewerSensitiveFields(
              { [row.field as string]: losingValue },
              actor,
              entity,
            )[row.field as string];
          }
          candidates.push({
            id: row.id as string,
            entity: row.entity as string,
            rowId: row.row_id as string,
            field: row.field as string,
            losingValue,
            losingActorId: row.losing_actor_id as string | null,
            losingHlc: row.losing_hlc as string,
            timestamp: row.timestamp as string,
            visibleOwner: row.visible_owner as string | null,
          });
        }
      }

      candidates.sort((a, b) =>
        b.timestamp.localeCompare(a.timestamp) || b.id.localeCompare(a.id));
      const hasMore = candidates.length > limit;
      const page = candidates.slice(0, limit);
      const items: ConflictRecord[] = page.map(({ visibleOwner: _visibleOwner, ...item }) => item);
      const last = items[items.length - 1];
      return {
        items,
        nextCursor: hasMore && last ? encodeConflictCursor(last.timestamp, last.id) : null,
        hasMore,
      };
    });
  }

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
  async push(
    tenantId: string,
    actor: Actor,
    req: { protocol: number; deviceId: string; mutations: Mutation[] },
    requestId: string = randomUUID(),
  ): Promise<PushResponse> {
    if (!protocolOk(req.protocol)) throw new UpgradeRequired(req.protocol);
    const results = await this.db.tx(tenantId, async (c) => {
      // A10: a revoked device is refused outright; changes made while its offline window had
      // lapsed are refused one by one (they never reach applied_mutations, so a retry is refused too).
      const lapsed = await this.devices.forPush(c, tenantId, actor.id, req.deviceId);
      const out: MutationResult[] = [];
      for (const m of req.mutations.slice(0, 200)) {
        let wall = NaN;
        try { wall = parseHlc(m.hlc).wall; } catch { /* applyMutation rejects it as invalid */ }
        if (Number.isFinite(wall) && lapsed(wall)) { out.push({ id: m.id, status: 'rejected', reason: 'offline_expired' }); continue; }
        out.push(await this.applyIsolated(c, tenantId, actor, m, requestId));
      }
      return out;
    });
    return { results, serverTime: new Date().toISOString() };
  }

  /** Each mutation runs in a savepoint so one bad mutation cannot poison the batch. */
  private async applyIsolated(
    c: PoolClient,
    tenantId: string,
    actor: Actor,
    m: Mutation,
    requestId: string,
  ): Promise<MutationResult> {
    await c.query('savepoint m');
    try {
      const r = await this.applyMutation(c, tenantId, actor, m, requestId);
      await c.query('release savepoint m');
      return r;
    } catch (e) {
      await c.query('rollback to savepoint m');
      this.log.error(sanitizeLogFields({ event: 'sync.mutation.failed', requestId, errorType: errorType(e) }));
      captureUnexpectedException(e, { requestId, operation: 'sync_mutation' });
      return { id: m.id, status: 'rejected', reason: 'invalid' };
    }
  }

  /** Shared by /sync/push and REST writes. Server is authoritative for permissions + validation. */
  async applyMutation(
    c: PoolClient,
    tenantId: string,
    actor: Actor,
    m: Mutation,
    requestId: string = randomUUID(),
  ): Promise<MutationResult> {
    await lockChangeLogTenant(c, tenantId);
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

    let lostStage: string | null = null;
    if (m.entity === 'leads') {
      const settings = await this.settings.forClient(c, tenantId);
      lostStage = settings.lostStage;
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

    // B9: a lead enters the lost stage with a reason, on every path (sync, REST, import).
    if (lostStage && !patch.deletedAt
      && missingLostReason(lostStage, existing && { stage: existing.stage, lostReason: existing.lost_reason }, patch)) {
      return { id: m.id, status: 'rejected', reason: 'invalid' };
    }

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
      const losingFields = findLosingFields(
        current,
        patch,
        m.hlc,
        m.baseClocks,
        actor.id,
        existing.field_actors ?? {},
      );
      for (const conflict of losingFields) {
        await c.query(
          `insert into conflict_records
             (id, tenant_id, entity, row_id, field, losing_value, losing_actor_id, losing_hlc)
           values ($1,$2,$3,$4,$5,$6::jsonb,$7,$8)`,
          [
            uuidv7(), tenantId, m.entity, m.rowId, conflict.field,
            JSON.stringify(conflict.value), conflict.actorId, conflict.hlc,
          ],
        );
      }
      const next = applyPatchLww(current, patch, m.hlc);
      const changed = Object.keys(next._clocks).filter((f) => next._clocks[f] !== current._clocks[f]);
      if (changed.length) {
        const fieldActors: Record<string, string | null> = { ...(existing.field_actors ?? {}) };
        changed.forEach((field) => { fieldActors[field] = actor.id; });
        const sets = changed.map((f, i) => `${camelToSnake(f)} = $${i + 4}`);
        const vals = changed.map((f) => toCol(camelToSnake(f), next[f]));
        await c.query(
          `update ${def.table}
              set ${sets.join(', ')}, field_clocks = $1, field_actors = $2, updated_at = now()
            where id = $3`,
          [JSON.stringify(next._clocks), JSON.stringify(fieldActors), m.rowId, ...vals]);
        const owner = def.visibility
          ? ((await this.visibilityOwner(c, m.entity, { ...existing, ...{ [def.visibility.parentColumn]: next[def.visibility.via] ?? existing[def.visibility.parentColumn] } })) ?? oldOwner)
          : ((next[def.ownerField] as string) ?? oldOwner);
        await logChange(c, tenantId, m.entity, m.rowId, oldOwner, owner);

        // A6 · Deletes and reassignments are what people ask the audit log about afterwards, and
        // both sync and REST come through here, so one insert covers every way in.
        if (isDelete) {
          await writeAudit(c, tenantId, actor.id, `${res}.delete`, m.rowId, { entity: m.entity, owner: oldOwner });
        } else if (owner && owner !== oldOwner) {
          await writeAudit(c, tenantId, actor.id, `${res}.reassign`, m.rowId, { entity: m.entity, from: oldOwner, to: owner });
        }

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
    const fieldActors = Object.fromEntries(fields.map((field) => [field, actor.id]));
    const cols = ['id', 'tenant_id', ...fields.map(camelToSnake), 'field_clocks', 'field_actors'];
    const vals = [
      m.rowId, tenantId, ...fields.map((f) => toCol(camelToSnake(f), next[f])),
      JSON.stringify(next._clocks), JSON.stringify(fieldActors),
    ];
    await c.query(`insert into ${def.table}(${cols.join(',')}) values(${vals.map((_, i) => `$${i + 1}`).join(',')})`, vals);
    await logChange(c, tenantId, m.entity, m.rowId, null, owner);
    if (m.entity === 'leads') {
      await this.recordStageChange(c, tenantId, m.rowId, null, (next.stage as string) ?? 'New', actor.id, owner);
      // A note or a message can reach the server before the lead it belongs to (two devices, one
      // outbox each). Re-log the orphans now that the lead — and therefore their visibility — exists.
      await this.reassignChildren(c, tenantId, m.rowId, null, owner);
    }
    if (m.entity === 'messages') await insertWhatsappJobOutbox(c, tenantId, m.rowId, requestId);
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
  async pull(
    tenantId: string,
    actor: Actor,
    cursor: number,
    limit: number,
    protocol = SYNC_PROTOCOL,
    deviceId?: string,
    resyncAck?: string,
  ): Promise<PullResponse> {
    // A19: a client too old to merge safely is stopped here too, not only on push. Letting it
    // pull and then refusing its writes is the worst of both: it shows data it cannot save.
    if (!protocolOk(protocol)) throw new UpgradeRequired(protocol);
    if (!Number.isSafeInteger(cursor) || cursor < 0) {
      throw new BadRequestException({ error: 'validation_failed', message: 'invalid cursor' });
    }
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000) {
      throw new BadRequestException({ error: 'validation_failed', message: 'invalid limit' });
    }
    return this.db.tx(tenantId, async (c) => {
      // A9: a remote wipe outranks everything else this device was about to receive.
      const me = (await c.query(`select wipe_requested_at, status from users where id = $1`, [actor.id])).rows[0];

    if (me?.wipe_requested_at) {
        // For an active user (a role change, A6 + A11) clear it as it goes out: leaving it set
        // would wipe them on every pull. For a deactivated one (A9) keep it: each of their
        // devices must get the order, not just the first to ask, and they can reach nothing else.
        if (me.status === 'active') {
          await c.query(`update users set wipe_requested_at = null where id = $1`, [actor.id]);
        }

      return {
        changes: [],
        nextCursor: cursor,
        hasMore: false,
        wipe: true,
        protocol: SYNC_PROTOCOL,
        serverTime: new Date().toISOString(),
      };
    }

    const state = (await c.query(
      `select compacted_through_seq from sync_tenant_state where tenant_id = $1`,
      [tenantId],
    )).rows[0];
    const baseCursor = Number(state?.compacted_through_seq ?? 0);
    if (!Number.isSafeInteger(baseCursor) || baseCursor < 0) {
      throw new Error('Stored change-log cursor floor exceeds the safe integer range supported by sync clients.');
    }

    if (deviceId) {
      const request = (await c.query(
        `select request_id from sync_resync_requests where tenant_id = $1 and user_id = $2 and device_id = $3`,
        [tenantId, actor.id, deviceId],
      )).rows[0];
      if (request) {
        const requestId = String(request.request_id);
        if (resyncAck !== requestId || cursor !== baseCursor) {
          throw new ResyncRequired(baseCursor, requestId);
        }
        await c.query(
          `delete from sync_resync_requests where tenant_id = $1 and user_id = $2 and device_id = $3 and request_id = $4`,
          [tenantId, actor.id, deviceId, requestId],
        );
      }
    }

    if (cursor < baseCursor) {
      if (!deviceId) {
        throw new UpgradeRequired(protocol, 'Update the app to safely rebuild its local sync cache.');
      }
      throw new ResyncRequired(baseCursor, randomUUID());
    }

    const logPage = (
      await c.query(
        `select seq, entity, row_id, owner_before, owner_after
        from change_log
        where tenant_id = $1 and seq > $2
        order by seq
        limit $3`,
        [tenantId, cursor, limit + 1],
      )
    ).rows;

const hasMore = logPage.length > limit;
const log = hasMore ? logPage.slice(0, limit) : logPage;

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
            changes.push({ entity, row: rowToSync(entity, r, actor), deleted: !!r.deleted_at, reason: r.deleted_at ? 'tombstone' : undefined });
          } else if (seen.some((o) => canOnRow(actor, readPerm, o))) {
            changes.push({ entity, row: { id: r.id, _clocks: {} }, deleted: true, reason: 'scope' });
          }
        }
      }
      return {
        changes, nextCursor: log[log.length - 1].seq as number, hasMore,
        protocol: SYNC_PROTOCOL, serverTime: new Date().toISOString(),
      };
    }, 'repeatable read');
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
      items: items.map((r) => rowToSync(entity, r, actor)),
      nextCursor: hasMore && last ? encodeCursor(last.__cursor, last.id) : null,
      hasMore,
    };
  }
}
