import type { PoolClient } from 'pg';
import { Hlc, SYNC_ENTITIES, applyPatchLww, camelToSnake, type SyncRow } from '@simplecrm/shared';
import type { Actor } from '@simplecrm/shared';
import { maskViewerSensitiveFields } from '../common/masking';

/** Server-side clock. `receive()` is called for every client HLC so server writes always order after them. */
export const serverClock = new Hlc('server');

const JSON_COLS = new Set(['tags', 'template_vars']);
export const toCol = (col: string, v: unknown) =>
  JSON_COLS.has(col) && v !== null && v !== undefined ? JSON.stringify(v) : v;

export async function lockChangeLogTenant(c: PoolClient, tenantId: string) {
  await c.query(`select pg_advisory_xact_lock(hashtextextended($1, 0))`, [tenantId]);
}

/** DB row (snake_case) -> wire row (camelCase) containing only fields clients may see. */
export function rowToSync(entity: string, r: Record<string, any>, actor?: Actor): SyncRow {
  const def = SYNC_ENTITIES[entity];
  const out: SyncRow = { id: r.id, _clocks: r.field_clocks ?? {}, deletedAt: r.deleted_at?.toISOString?.() ?? null };
  for (const f of new Set([...def.writable, ...def.readonly, def.ownerField])) {
    if (f === 'deletedAt') continue;
    const v = r[camelToSnake(f)];
    if (v !== undefined) out[f] = v instanceof Date ? v.toISOString() : v;
  }
  return entity === 'leads'
    ? maskViewerSensitiveFields(out as unknown as Record<string, unknown>, actor, entity) as unknown as SyncRow
    : out;
}

export async function logChange(c: PoolClient, tenantId: string, entity: string, rowId: string, before: string | null, after: string | null) {
  await c.query(`insert into change_log(tenant_id, entity, row_id, owner_before, owner_after) values($1,$2,$3,$4,$5)`,
    [tenantId, entity, rowId, before, after]);
}

/** Server-authored update. Records the initiating user when available, stamps clocks, and logs the change. */
export async function serverUpdate(
  c: PoolClient,
  tenantId: string,
  entity: string,
  rowId: string,
  patch: Record<string, unknown>,
  actorId?: string | null,
) {
  await lockChangeLogTenant(c, tenantId);
  const def = SYNC_ENTITIES[entity];
  const row = (await c.query(`select * from ${def.table} where id = $1 for update`, [rowId])).rows[0];
  if (!row) return;
  const current = rowToSync(entity, row);
  const next = applyPatchLww(current, patch, serverClock.next());
  const changed = Object.keys(next._clocks).filter((f) => next._clocks[f] !== current._clocks[f]);
  if (!changed.length) return;
  const tracksActors = def.writable.length > 0;
  const fieldActors: Record<string, string | null> = { ...(row.field_actors ?? {}) };
  if (tracksActors) changed.forEach((field) => { fieldActors[field] = actorId ?? null; });
  const idParam = tracksActors ? 3 : 2;
  const firstValueParam = idParam + 1;
  const sets = changed.map((f, i) => `${camelToSnake(f)} = $${i + firstValueParam}`);
  const actorSet = tracksActors ? ', field_actors = $2' : '';
  const params = [
    JSON.stringify(next._clocks),
    ...(tracksActors ? [JSON.stringify(fieldActors)] : []),
    rowId,
    ...changed.map((f) => toCol(camelToSnake(f), next[f])),
  ];
  await c.query(
    `update ${def.table} set ${sets.join(', ')}, field_clocks = $1${actorSet}, updated_at = now() where id = $${idParam}`,
    params,
  );
  const owner = row[camelToSnake(def.ownerField)] as string;
  await logChange(c, tenantId, entity, rowId, owner, (next[def.ownerField] as string) ?? owner);
}

export async function serverInsert(
  c: PoolClient,
  tenantId: string,
  entity: string,
  id: string,
  fields: Record<string, unknown>,
  actorId?: string | null,
) {
  await lockChangeLogTenant(c, tenantId);
  const def = SYNC_ENTITIES[entity];
  const next = applyPatchLww({ id, _clocks: {} } as SyncRow, fields, serverClock.next());
  const names = Object.keys(next._clocks);
  const cols = ['id', 'tenant_id', ...names.map(camelToSnake), 'field_clocks'];
  const vals = [id, tenantId, ...names.map((f) => toCol(camelToSnake(f), next[f])), JSON.stringify(next._clocks)];
  if (def.writable.length) {
    cols.push('field_actors');
    vals.push(JSON.stringify(Object.fromEntries(names.map((field) => [field, actorId ?? null]))));
  }
  await c.query(`insert into ${def.table}(${cols.join(',')}) values(${vals.map((_, i) => `$${i + 1}`).join(',')})`, vals);
  await logChange(c, tenantId, entity, id, null, fields[def.ownerField] as string);
}
