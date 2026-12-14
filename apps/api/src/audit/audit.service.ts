import { BadRequestException, Injectable } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { DbService } from '../db/db.service';
import { redact } from '../common/redact';

export interface AuditPage {
  items: Array<{
    id: number;
    actorId: string | null;
    action: string;
    target: string | null;
    metadata: Record<string, unknown> | null;
    timestamp: string;
  }>;
  nextCursor: string | null;
  hasMore: boolean;
}

interface AuditCursor {
  timestamp: string;
  id: number;
}

const MAX_CURSOR_LENGTH = 512;
/**
 * Secrets are dropped outright: nothing that could be replayed belongs in a record an owner reads.
 *
 * Identifiers are kept. An audit log that hides which device signed in, or which address an invite
 * went to, cannot answer the question it exists for — and its reader is the workspace owner, who
 * can already list every user and their email. Free text is still passed through `redact`, which
 * masks an address or a number that found its way into a message.
 */
const SECRET_META_KEYS = new Set([
  'password', 'secret', 'token', 'accesstoken', 'refreshtoken', 'apikey', 'authorization',
]);

export function encodeAuditCursor(timestamp: string, id: number): string {
  return Buffer.from(`${timestamp}|${id}`, 'utf8').toString('base64url');
}

export function decodeAuditCursor(cursor: string): AuditCursor {
  if (!cursor || cursor.length > MAX_CURSOR_LENGTH || !/^[A-Za-z0-9_-]+$/.test(cursor)) {
    throw new BadRequestException({ error: 'validation_failed', message: 'invalid cursor' });
  }
  let decoded: string;
  try {
    decoded = Buffer.from(cursor, 'base64url').toString('utf8');
  } catch {
    throw new BadRequestException({ error: 'validation_failed', message: 'invalid cursor' });
  }
  if (encodeAuditCursorFromDecoded(decoded) !== cursor) {
    throw new BadRequestException({ error: 'validation_failed', message: 'invalid cursor' });
  }
  const parts = decoded.split('|');
  if (parts.length !== 2) {
    throw new BadRequestException({ error: 'validation_failed', message: 'invalid cursor' });
  }
  const [timestamp, idText] = parts;
  const id = Number(idText);
  if (!timestamp || !/^\d+$/.test(idText) || !Number.isSafeInteger(id) || id < 1 || Number.isNaN(Date.parse(timestamp))) {
    throw new BadRequestException({ error: 'validation_failed', message: 'invalid cursor' });
  }
  return { timestamp, id };
}

function encodeAuditCursorFromDecoded(decoded: string): string {
  return Buffer.from(decoded, 'utf8').toString('base64url');
}

/**
 * An id is not free text, and `redact`'s phone pattern — a digit, then eight or more digits,
 * spaces, dots, dashes or brackets, then a digit — matches a quarter of all UUIDs, because the
 * hyphens count: `f1dc8909-959d-4aca-ac72-782084c7af2c` comes back as `f1dc8909-959d-4aca-ac[phone]c7af2c`.
 * The audit page exists to say which row and which user, so an id is kept whole and only the rest
 * is redacted. `redact` itself is left as it is: in a log line or an LLM prompt a mangled id is
 * untidy, here it destroyed the record.
 */
const ID_VALUE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function sanitizeMetadata(value: unknown): unknown {
  if (typeof value === 'string') return ID_VALUE.test(value) ? value : redact(value);
  if (Array.isArray(value)) return value.map(sanitizeMetadata);
  if (!value || typeof value !== 'object') return value;

  const out: Record<string, unknown> = {};
  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
    if (SECRET_META_KEYS.has(key.toLowerCase())) continue;
    out[key] = sanitizeMetadata(nested);
  }
  return out;
}

@Injectable()
export class AuditService {
  constructor(private db: DbService) {}

  async list(tenantId: string, limit: number, cursor?: string): Promise<AuditPage> {
    const after = cursor ? decodeAuditCursor(cursor) : null;
    return this.db.tx(tenantId, async (c: PoolClient) => {
      const params: unknown[] = [];
      const where = ['tenant_id = $1'];
      params.push(tenantId);

      if (after) {
        params.push(after.timestamp, after.id);
        where.push(`(created_at, id) < ($${params.length - 1}, $${params.length})`);
      }

      params.push(limit + 1);
      const rows = (await c.query(
        `select id, user_id, action, target, meta, created_at::text as timestamp
           from audit_log
          where ${where.join(' and ')}
          order by created_at desc, id desc
          limit $${params.length}`,
        params,
      )).rows;

      const hasMore = rows.length > limit;
      const items = rows.slice(0, limit).map((r) => ({
        id: r.id as number,
        actorId: r.user_id as string | null,
        action: r.action as string,
        target: r.target as string | null,
        metadata: r.meta === null || r.meta === undefined
          ? null
          : sanitizeMetadata(r.meta) as Record<string, unknown>,
        timestamp: r.timestamp as string,
      }));
      const last = items[items.length - 1];
      return {
        items,
        nextCursor: hasMore && last
          ? encodeAuditCursor(last.timestamp, last.id)
          : null,
        hasMore,
      };
    });
  }
}
