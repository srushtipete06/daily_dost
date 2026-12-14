import type { PoolClient } from 'pg';

/**
 * A6 · One way to write an audit row.
 *
 * The log is append-only for this role (migration 0005), so a write here is final: it is the
 * record of what the application did, including what it did wrong. Keep `meta` to facts an
 * auditor needs — ids, counts, before and after — and never secrets; `AuditService` redacts free
 * text on the way out, but a secret that was never written cannot leak.
 */
export async function writeAudit(
  c: PoolClient,
  tenantId: string,
  actorId: string | null,
  action: string,
  target: string | null = null,
  meta?: Record<string, unknown>,
) {
  await c.query(
    `insert into audit_log(tenant_id, user_id, action, target, meta) values($1,$2,$3,$4,$5)`,
    [tenantId, actorId, action, target, meta === undefined ? null : JSON.stringify(meta)]);
}
