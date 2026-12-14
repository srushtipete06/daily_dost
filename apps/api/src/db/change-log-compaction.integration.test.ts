import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool, type PoolClient } from 'pg';
import { compactTenantChangeLog, requestDeviceResync } from './change-log-maintenance';

const databaseUrl = process.env.A22_TEST_DATABASE_URL;
const integration = databaseUrl ? describe : describe.skip;

integration('A22 change-log database integration', () => {
  let pool: Pool;
  let tenantId: string;
  let ownerA: string;
  let ownerB: string;
  let otherTenantId: string | undefined;
  let otherTenantUserId: string | undefined;

  async function scopedClient(id: string): Promise<PoolClient> {
    const client = await pool.connect();
    await client.query('begin');
    await client.query(`select set_config('app.tenant_id', $1, true)`, [id]);
    return client;
  }

  async function createTenant(): Promise<{ id: string; userId: string }> {
    const client = await pool.connect();
    try {
      await client.query('begin');
      const tenant = (await client.query(
        `insert into tenants(slug, name) values($1, 'A22 integration') returning id`,
        [`a22-${randomUUID()}`],
      )).rows[0];
      await client.query(`select set_config('app.tenant_id', $1, true)`, [tenant.id]);
      const user = (await client.query(
        `insert into users(tenant_id, email, name, role, password_hash)
         values($1, $2, 'A22 integration', 'owner', 'integration-only')
         returning id`,
        [tenant.id, `${randomUUID()}@a22.invalid`],
      )).rows[0];
      await client.query('commit');
      return { id: tenant.id, userId: user.id };
    } catch (error) {
      await client.query('rollback').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async function removeTenant(id: string) {
    const client = await pool.connect();
    try {
      await client.query('begin');
      await client.query(`select set_config('app.tenant_id', $1, true)`, [id]);
      await client.query(`delete from sync_resync_requests where tenant_id = $1`, [id]);
      await client.query(`delete from sync_tenant_state where tenant_id = $1`, [id]);
      await client.query(`delete from change_log where tenant_id = $1`, [id]);
      await client.query(`delete from applied_mutations where tenant_id = $1`, [id]);
      await client.query(`delete from messages where tenant_id = $1`, [id]);
      await client.query(`delete from notes where tenant_id = $1`, [id]);
      await client.query(`delete from tasks where tenant_id = $1`, [id]);
      await client.query(`delete from lead_stage_history where tenant_id = $1`, [id]);
      await client.query(`delete from leads where tenant_id = $1`, [id]);
      await client.query(`delete from refresh_tokens where tenant_id = $1`, [id]);
      await client.query(`delete from users where tenant_id = $1`, [id]);
      await client.query('commit');
      await client.query(`delete from tenants where id = $1`, [id]);
    } catch (error) {
      await client.query('rollback').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  beforeAll(async () => {
    pool = new Pool({ connectionString: databaseUrl, max: 5 });
    const role = await pool.query(
      `select r.rolsuper, r.rolbypassrls from pg_roles r where r.rolname = current_user`,
    );
    if (!role.rows[0] || role.rows[0].rolsuper || role.rows[0].rolbypassrls) {
      throw new Error('A22 integration tests require a database role subject to RLS.');
    }
    const migration = await pool.query(`select to_regclass('sync_tenant_state') as state`);
    if (!migration.rows[0]?.state) throw new Error('Apply migrations through 0010 before running A22 integration tests.');

    const fixture = await createTenant();
    tenantId = fixture.id;
    ownerA = fixture.userId;
    const sameTenantUser = await pool.connect();
    try {
      await sameTenantUser.query('begin');
      await sameTenantUser.query(`select set_config('app.tenant_id', $1, true)`, [tenantId]);
      ownerB = (await sameTenantUser.query(
        `insert into users(tenant_id, email, name, role, password_hash)
         values($1, $2, 'A22 second owner', 'owner', 'integration-only')
         returning id`,
        [tenantId, `${randomUUID()}@a22.invalid`],
      )).rows[0].id;
      await sameTenantUser.query('commit');
    } catch (error) {
      await sameTenantUser.query('rollback').catch(() => undefined);
      throw error;
    } finally {
      sameTenantUser.release();
    }
    const second = await createTenant();
    otherTenantId = second.id;
    otherTenantUserId = second.userId;
  });

  afterAll(async () => {
    if (pool) {
      if (otherTenantId) await removeTenant(otherTenantId);
      if (tenantId) await removeTenant(tenantId);
      await pool.end();
    }
  });

  it('assigns tenant sequences only after earlier tenant transactions commit', async () => {
    const first = await scopedClient(tenantId);
    const second = await scopedClient(tenantId);
    try {
      const earlier = await first.query(
        `insert into change_log(tenant_id, entity, row_id) values($1, 'a22-test', $2) returning seq`,
        [tenantId, randomUUID()],
      );
      await second.query(`set local lock_timeout = '100ms'`);
      await expect(second.query(
        `insert into change_log(tenant_id, entity, row_id) values($1, 'a22-test', $2)`,
        [tenantId, randomUUID()],
      )).rejects.toMatchObject({ code: '55P03' });
      await second.query('rollback');
      await first.query('commit');

      await second.query('begin');
      await second.query(`select set_config('app.tenant_id', $1, true)`, [tenantId]);
      const later = await second.query(
        `insert into change_log(tenant_id, entity, row_id) values($1, 'a22-test', $2) returning seq`,
        [tenantId, randomUUID()],
      );
      await second.query('commit');
      expect(BigInt(later.rows[0].seq)).toBeGreaterThan(BigInt(earlier.rows[0].seq));
    } finally {
      await first.query('rollback').catch(() => undefined);
      await second.query('rollback').catch(() => undefined);
      first.release();
      second.release();
    }
  });

  it('compacts history into current ownership and tombstone baselines without deleting idempotency records', async () => {
    const client = await scopedClient(tenantId);
    const leadId = randomUUID();
    const noteId = randomUUID();
    const mutationId = `a22-${randomUUID()}`;
    try {
      await client.query(
        `insert into leads(id, tenant_id, owner_id, deleted_at)
         values($1, $2, $3, now())`,
        [leadId, tenantId, ownerB],
      );
      await client.query(
        `insert into notes(id, tenant_id, lead_id, author_id, body)
         values($1, $2, $3, $4, 'compaction fixture')`,
        [noteId, tenantId, leadId, ownerA],
      );
      await client.query(
        `insert into change_log(tenant_id, entity, row_id, owner_before, owner_after)
         values($1, 'leads', $2, $3, $4), ($1, 'notes', $5, $3, $4), ($1, 'old', $6, null, null)`,
        [tenantId, leadId, ownerA, ownerB, noteId, randomUUID()],
      );
      await client.query(
        `insert into applied_mutations(id, tenant_id) values($1, $2)`,
        [mutationId, tenantId],
      );
      const priorWatermark = BigInt((await client.query(
        `select coalesce(max(seq), 0)::text as seq from change_log where tenant_id = $1`,
        [tenantId],
      )).rows[0].seq);

      const result = await compactTenantChangeLog(client, tenantId);
      const baseline = await client.query(
        `select entity, row_id, owner_before, owner_after from change_log
         where tenant_id = $1 and row_id = any($2::uuid[])`,
        [tenantId, [leadId, noteId]],
      );
      const byEntity = new Map(baseline.rows.map((row) => [row.entity, row]));
      expect(BigInt(result.watermark)).toBeGreaterThan(priorWatermark);
      expect((await client.query(
        `select compacted_through_seq from sync_tenant_state where tenant_id = $1`,
        [tenantId],
      )      ).rows[0].compacted_through_seq).toBe(String(result.watermark));
      expect(byEntity.get('leads')).toMatchObject({ owner_before: null, owner_after: ownerB });
      expect(byEntity.get('notes')).toMatchObject({ owner_before: null, owner_after: ownerB });
      expect((await client.query(
        `select deleted_at from leads where tenant_id = $1 and id = $2`,
        [tenantId, leadId],
      )).rows[0].deleted_at).not.toBeNull();
      expect((await client.query(
        `select count(*)::int as count from change_log where tenant_id = $1 and entity = 'old'`,
        [tenantId],
      )).rows[0].count).toBe(0);
      expect((await client.query(
        `select count(*)::int as count from applied_mutations where tenant_id = $1 and id = $2`,
        [tenantId, mutationId],
      )).rows[0].count).toBe(1);
    } finally {
      await client.query('rollback').catch(() => undefined);
      client.release();
    }
  });

  it('keeps new maintenance state and resync requests tenant-isolated by forced RLS', async () => {
    if (!otherTenantId || !otherTenantUserId) throw new Error('The second tenant fixture was not initialized.');
    const client = await pool.connect();
    try {
      const policies = await client.query(
        `select relname, relrowsecurity, relforcerowsecurity
           from pg_class
          where relname = any($1::text[])`,
        [['sync_tenant_state', 'sync_resync_requests']],
      );
      expect(policies.rows).toHaveLength(2);
      expect(policies.rows.every((row) => row.relrowsecurity && row.relforcerowsecurity)).toBe(true);

      await client.query('begin');
      await client.query(`select set_config('app.tenant_id', $1, true)`, [otherTenantId]);
      await client.query(
        `insert into sync_tenant_state(tenant_id, compacted_through_seq) values($1, 10)`,
        [otherTenantId],
      );
      await client.query(
        `insert into sync_resync_requests(tenant_id, user_id, device_id) values($1, $2, 'other-device')`,
        [otherTenantId, otherTenantUserId],
      );
      await client.query(
        `insert into change_log(tenant_id, entity, row_id) values($1, 'a22-tenant', $2)`,
        [otherTenantId, randomUUID()],
      );
      await client.query(`select set_config('app.tenant_id', $1, true)`, [tenantId]);
      await expect(requestDeviceResync(client, tenantId, otherTenantUserId, 'cross-tenant-device'))
        .rejects.toThrow('User does not belong to the specified tenant.');

      const state = await client.query(`select count(*)::int as count from sync_tenant_state where tenant_id = $1`, [otherTenantId]);
      const requests = await client.query(`select count(*)::int as count from sync_resync_requests where tenant_id = $1`, [otherTenantId]);
      const log = await client.query(`select count(*)::int as count from change_log where tenant_id = $1`, [otherTenantId]);
      expect(state.rows[0].count).toBe(0);
      expect(requests.rows[0].count).toBe(0);
      expect(log.rows[0].count).toBe(0);
      await client.query('rollback');
    } finally {
      await client.query('rollback').catch(() => undefined);
      client.release();
    }
  });
});
