import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { Pool, PoolClient, types } from 'pg';

types.setTypeParser(20, (v) => Number(v)); // bigint -> number (paise fits in 2^53)

@Injectable()
export class DbService implements OnModuleDestroy {
  readonly pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 20 });

  /** Run `fn` in a transaction with Row Level Security scoped to `tenantId`. */
  async tx<T>(
    tenantId: string,
    fn: (c: PoolClient) => Promise<T>,
    isolation: 'read committed' | 'repeatable read' = 'read committed',
  ): Promise<T> {
    const c = await this.pool.connect();
    try {
      await c.query(isolation === 'repeatable read' ? 'begin isolation level repeatable read' : 'begin');
      await c.query(`select set_config('app.tenant_id', $1, true)`, [tenantId]);
      const out = await fn(c);
      await c.query('commit');
      return out;
    } catch (e) {
      await c.query('rollback').catch(() => undefined);
      throw e;
    } finally {
      c.release();
    }
  }

  /** For tables without RLS (tenants, whatsapp_accounts). */
  query<T = any>(sql: string, params: unknown[] = []) {
    return this.pool.query(sql, params).then((r) => r.rows as T[]);
  }

  onModuleDestroy() { return this.pool.end(); }
}
