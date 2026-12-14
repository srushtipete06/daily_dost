import { BadRequestException, HttpException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import { SYNC_PROTOCOL, uuidv7, type Mutation } from '@simplecrm/shared';
import { conflictsQuerySchema, pullQuerySchema, SyncController } from './sync.controller';
import { ResyncRequired, findLosingFields, SyncService, UpgradeRequired } from './sync.service';
import { serverClock } from './row-store';

const actor = { id: '11111111-1111-1111-1111-111111111111', role: 'owner' as const, teamIds: [] };

function makeService(
  query: ReturnType<typeof vi.fn>,
  stateRows: { compacted_through_seq: number | string }[] = [],
  requestRows: { request_id: string }[] = [],
) {
  const db = {
    tx: vi.fn(async (_tenantId: string, fn: (c: { query: typeof query }) => Promise<unknown>) =>
      fn({
        query: (async (sql: string, params?: unknown[]) => {
          if (sql.includes('from sync_tenant_state')) return { rows: stateRows };
          if (sql.includes('select request_id from sync_resync_requests')) return { rows: requestRows };
          return query(sql, params);
        }) as typeof query,
      })),
  };
  const devices = { forPush: vi.fn(async () => () => false) };
  return new SyncService(db as never, {} as never, devices as never, { error: vi.fn() } as never);
}

describe('A20 · sync pull pagination', () => {
  it('accepts documented cursor and limit defaults', () => {
    expect(pullQuerySchema.parse({}).cursor).toBe(0);
    expect(pullQuerySchema.parse({}).limit).toBe(500);
  });

  describe('request ID propagation', () => {
    it('persists the HTTP request ID with the message outbox event', async () => {
      const requestId = 'req-client-1234';
      const leadId = uuidv7();
      const messageId = uuidv7();
      const query = vi.fn(async (sql: string) => {
        if (sql.startsWith('insert into applied_mutations')) return { rowCount: 1, rows: [] };
        if (sql.startsWith('select * from messages')) return { rowCount: 0, rows: [] };
        if (sql.startsWith('select owner_id from leads')) return { rowCount: 1, rows: [{ owner_id: actor.id }] };
        return { rowCount: 1, rows: [] };
      });
      const db = {
        tx: vi.fn(async (_tenantId: string, fn: (c: { query: typeof query }) => Promise<unknown>) => fn({ query })),
      };
      const service = new SyncService(
        db as never,
        {} as never,
        { forPush: vi.fn(async () => () => false) } as never,
        { error: vi.fn() } as never,
      );
      const mutation: Mutation = {
        id: 'mutation-safe-id',
        entity: 'messages',
        rowId: messageId,
        op: 'upsert',
        patch: { leadId, body: 'test message' },
        hlc: serverClock.next(),
      };

      await service.push('tenant', actor, {
        protocol: SYNC_PROTOCOL,
        deviceId: 'device',
        mutations: [mutation],
      }, requestId);

      expect(query).toHaveBeenCalledWith(
        expect.stringContaining('insert into whatsapp_job_outbox'),
        ['tenant', messageId, requestId],
      );
    });
  });

  describe('A21 · conflict detection and feed', () => {
    const currentClock = '0000000000010-0000-device-a';

    it('records the stored value and its author when the incoming value wins', () => {
      expect(findLosingFields(
        { id: 'row', _clocks: { name: currentClock }, name: 'stored' },
        { name: 'incoming' },
        '0000000000020-0000-device-b',
        { name: null },
        'incoming-actor',
        { name: 'stored-actor' },
      )).toEqual([{
        field: 'name',
        value: 'stored',
        actorId: 'stored-actor',
        hlc: currentClock,
      }]);
    });

    it('records the incoming value and actor when the incoming value loses', () => {
      expect(findLosingFields(
        { id: 'row', _clocks: { name: currentClock }, name: 'stored' },
        { name: 'incoming' },
        '0000000000005-0000-device-b',
        { name: null },
        'incoming-actor',
        { name: 'stored-actor' },
      )).toEqual([{
        field: 'name',
        value: 'incoming',
        actorId: 'incoming-actor',
        hlc: '0000000000005-0000-device-b',
      }]);
    });

    it('does not classify a latest-base edit, an unchanged value, or a mutation without base clocks as a conflict', () => {
      const current = { id: 'row', _clocks: { name: currentClock }, name: 'same' };
      expect(findLosingFields(current, { name: 'new' }, '0000000000020-0000-device-b',
        { name: currentClock }, 'actor')).toEqual([]);
      expect(findLosingFields(current, { name: 'new' }, '0000000000020-0000-device-b',
        { name: '0000000000030-0000-device-b' }, 'actor')).toEqual([]);
      expect(findLosingFields(current, { name: 'same' }, '0000000000020-0000-device-b',
        { name: null }, 'actor')).toEqual([]);
      expect(findLosingFields(current, { name: 'new' }, '0000000000020-0000-device-b',
        undefined, 'actor')).toEqual([]);
    });

    it('validates optional base clocks and conflict pagination parameters', () => {
      expect(conflictsQuerySchema.parse({}).limit).toBe(50);
      expect(() => conflictsQuerySchema.parse({ limit: '201' })).toThrow();
      expect(() => conflictsQuerySchema.parse({ limit: '1.5' })).toThrow();
      expect(() => conflictsQuerySchema.parse({ cursor: 'bad!' })).not.toThrow();
    });

    it('paginates visible conflicts and masks viewer email values', async () => {
      const timestamp = '2026-12-11T12:00:00.123456Z';
      const rows = [
        {
          id: '22222222-2222-4222-8222-222222222222', entity: 'leads',
          row_id: '33333333-3333-4333-8333-333333333333', field: 'email',
          losing_value: 'older@example.test', losing_actor_id: null,
          losing_hlc: currentClock, timestamp, visible_owner: 'owner-id',
        },
        {
          id: '11111111-1111-4111-8111-111111111111', entity: 'leads',
          row_id: '33333333-3333-4333-8333-333333333333', field: 'email',
          losing_value: 'newer@example.test', losing_actor_id: 'actor-id',
          losing_hlc: currentClock, timestamp: '2026-12-10T12:00:00.123456Z', visible_owner: 'owner-id',
        },
      ];
      const query = vi.fn(async (_sql: string, params: unknown[]) => ({
        rows: params[0] === 'leads' ? rows : [],
      }));
      const service = makeService(query);

      const page = await service.listConflicts('tenant', {
        id: 'viewer-id', role: 'viewer', teamIds: [],
      }, 1);
      expect(page.items).toHaveLength(1);
      expect(page.items[0].losingValue).toBe('[email]');
      expect(page.hasMore).toBe(true);
      expect(page.nextCursor).toBeTruthy();
      expect(query).toHaveBeenCalledTimes(1);
      expect(query.mock.calls[0][1]).toContain(2);
    });

    it('continues the feed after the last returned timestamp and ID', async () => {
      const makeRow = (id: string, timestamp: string) => ({
        id, entity: 'leads', row_id: '33333333-3333-4333-8333-333333333333',
        field: 'name', losing_value: id, losing_actor_id: null,
        losing_hlc: currentClock, timestamp, visible_owner: 'owner-id',
      });
      const query = vi.fn()
        .mockResolvedValueOnce({ rows: [
          makeRow('22222222-2222-4222-8222-222222222222', '2026-12-11T12:00:00.123456Z'),
          makeRow('11111111-1111-4111-8111-111111111111', '2026-12-10T12:00:00.123456Z'),
        ] })
        .mockResolvedValueOnce({ rows: [
          makeRow('11111111-1111-4111-8111-111111111111', '2026-12-10T12:00:00.123456Z'),
        ] });
      const service = makeService(query);
      const viewer = { id: 'viewer-id', role: 'viewer' as const, teamIds: [] };
      const first = await service.listConflicts('tenant', viewer, 1);
      const second = await service.listConflicts('tenant', viewer, 1, first.nextCursor!);

      expect(first.items[0].id).toBe('22222222-2222-4222-8222-222222222222');
      expect(second.items[0].id).toBe('11111111-1111-4111-8111-111111111111');
      expect(query.mock.calls[1][1]).toEqual([
        'leads',
        '2026-12-11T12:00:00.123456Z',
        '22222222-2222-4222-8222-222222222222',
        2,
      ]);
    });

    it('filters conflicts to the actor current row scope and rejects malformed cursors', async () => {
      const query = vi.fn(async () => ({
        rows: [{
          id: '22222222-2222-4222-8222-222222222222', entity: 'leads',
          row_id: '33333333-3333-4333-8333-333333333333', field: 'name',
          losing_value: 'hidden', losing_actor_id: null, losing_hlc: currentClock,
          timestamp: '2026-12-11T12:00:00.123456Z', visible_owner: 'another-owner',
        }],
      }));
      const service = makeService(query);
      const page = await service.listConflicts('tenant', {
        id: 'exec-id', role: 'sales_exec', teamIds: ['exec-id'],
      }, 10);
      expect(page.items).toEqual([]);
      expect(query.mock.calls[0][1]).toContainEqual(['exec-id']);
      await expect(service.listConflicts('tenant', actor, 10, 'bad!')).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  it('rejects an invalid cursor', () => {
    expect(() => pullQuerySchema.parse({ cursor: '-1' })).toThrow();
    expect(() => pullQuerySchema.parse({ cursor: '1.5' })).toThrow();
    expect(() => pullQuerySchema.parse({ cursor: 'abc' })).toThrow();
  });

  it('rejects limits outside 1–1000', () => {
    expect(() => pullQuerySchema.parse({ limit: '0' })).toThrow();
    expect(() => pullQuerySchema.parse({ limit: '-1' })).toThrow();
    expect(() => pullQuerySchema.parse({ limit: '1001' })).toThrow();
    expect(() => pullQuerySchema.parse({ limit: '1.5' })).toThrow();
  });

  it('rejects invalid values directly in the service', async () => {
    const query = vi.fn();
    const service = makeService(query);
    await expect(service.pull('tenant', actor, -1, 500)).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.pull('tenant', actor, 1.5, 500)).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.pull('tenant', actor, Number.MAX_SAFE_INTEGER + 1, 500)).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.pull('tenant', actor, 0, 0)).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.pull('tenant', actor, 0, 1001)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects an unsafe cursor in the query schema', () => {
    expect(() => pullQuerySchema.parse({ cursor: String(Number.MAX_SAFE_INTEGER + 1) })).toThrow();
  });

  it('returns an empty pull result without advancing the cursor', async () => {
    const query = vi.fn()
      .mockResolvedValueOnce({ rows: [{ wipe_requested_at: null }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] });
    const service = makeService(query);

    const page = await service.pull('tenant', actor, 42, 500);
    expect(page).toMatchObject({
      changes: [],
      nextCursor: 42,
      hasMore: false,
    });
  });

  it('returns hasMore=false at an exact page boundary', async () => {
    const query = vi.fn()
      .mockResolvedValueOnce({ rows: [{ wipe_requested_at: null }] })
      .mockResolvedValueOnce({
        rows: [
          { seq: 1, entity: 'leads', row_id: '11111111-1111-1111-1111-111111111111', owner_before: null, owner_after: '11111111-1111-1111-1111-111111111111' },
          { seq: 2, entity: 'leads', row_id: '22222222-2222-2222-2222-222222222222', owner_before: null, owner_after: '11111111-1111-1111-1111-111111111111' },
        ],
      })
      .mockResolvedValueOnce({ rows: [] });
    const service = makeService(query);

    const page = await service.pull('tenant', actor, 0, 2);
    expect(page.nextCursor).toBe(2);
    expect(page.hasMore).toBe(false);
  });

  it('returns hasMore=true and advances only to the retained page', async () => {
    const query = vi.fn()
      .mockResolvedValueOnce({ rows: [{ wipe_requested_at: null }] })
      .mockResolvedValueOnce({
        rows: [
          { seq: 11, entity: 'leads', row_id: '11111111-1111-1111-1111-111111111111', owner_before: null, owner_after: '11111111-1111-1111-1111-111111111111' },
          { seq: 12, entity: 'leads', row_id: '22222222-2222-2222-2222-222222222222', owner_before: null, owner_after: '11111111-1111-1111-1111-111111111111' },
          { seq: 13, entity: 'leads', row_id: '33333333-3333-3333-3333-333333333333', owner_before: null, owner_after: '11111111-1111-1111-1111-111111111111' },
        ],
      })
      .mockResolvedValueOnce({ rows: [] });
    const service = makeService(query);

    const page = await service.pull('tenant', actor, 10, 2);
    expect(page.nextCursor).toBe(12);
    expect(page.hasMore).toBe(true);
    expect(query.mock.calls[1][1]).toEqual(['tenant', 10, 3]);
  });

  it('returns hasMore=false for a partial final page', async () => {
    const query = vi.fn()
      .mockResolvedValueOnce({ rows: [{ wipe_requested_at: null }] })
      .mockResolvedValueOnce({
        rows: [
          { seq: 21, entity: 'leads', row_id: '11111111-1111-1111-1111-111111111111', owner_before: null, owner_after: '11111111-1111-1111-1111-111111111111' },
        ],
      })
      .mockResolvedValueOnce({ rows: [] });
    const service = makeService(query);

    const page = await service.pull('tenant', actor, 20, 2);
    expect(page.nextCursor).toBe(21);
    expect(page.hasMore).toBe(false);
  });

  it('uses limit + 1 in the database query and excludes the lookahead sequence', async () => {
    const query = vi.fn()
      .mockResolvedValueOnce({ rows: [{ wipe_requested_at: null }] })
      .mockResolvedValueOnce({
        rows: [
          { seq: 31, entity: 'leads', row_id: '11111111-1111-1111-1111-111111111111', owner_before: null, owner_after: '11111111-1111-1111-1111-111111111111' },
          { seq: 32, entity: 'leads', row_id: '22222222-2222-2222-2222-222222222222', owner_before: null, owner_after: '11111111-1111-1111-1111-111111111111' },
          { seq: 33, entity: 'leads', row_id: '33333333-3333-3333-3333-333333333333', owner_before: null, owner_after: '11111111-1111-1111-1111-111111111111' },
        ],
      })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] });
    const service = makeService(query);

    const page = await service.pull('tenant', actor, 30, 2);
    expect(query.mock.calls[1][1]).toEqual(['tenant', 30, 3]);
    expect(page.nextCursor).toBe(32);
    expect(page.nextCursor).not.toBe(33);
    expect(page.hasMore).toBe(true);
  });

  it('requires a rebuild when the stored cursor precedes the compacted floor', async () => {
    const query = vi.fn().mockResolvedValueOnce({ rows: [{ wipe_requested_at: null }] });
    const service = makeService(query, [{ compacted_through_seq: '51' }]);

    const error = await service.pull('tenant', actor, 50, 500, undefined, 'device-1').catch((caught) => caught);
    expect(error).toBeInstanceOf(ResyncRequired);
    expect(error).toMatchObject({ baseCursor: 51, resyncId: expect.any(String) });
  });

  it('requires an app update rather than sending an unsupported 410 to legacy clients', async () => {
    const query = vi.fn().mockResolvedValueOnce({ rows: [{ wipe_requested_at: null }] });
    const service = makeService(query, [{ compacted_through_seq: 51 }]);

    const error = await service.pull('tenant', actor, 50, 500).catch((caught) => caught);
    expect(error).toBeInstanceOf(UpgradeRequired);
    expect(error.body.message).toBe('Update the app to safely rebuild its local sync cache.');
  });

  it('maps stale cursor responses to HTTP 410', async () => {
    const requestId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const controller = new SyncController({
      pull: vi.fn().mockRejectedValue(new ResyncRequired(51, requestId)),
    } as never);

    const error = await controller.pull(
      { tenantId: 'tenant', actor } as never,
      '50',
      '500',
      undefined,
      'device-1',
    ).catch((caught) => caught);

    expect(error).toBeInstanceOf(HttpException);
    expect(error.getStatus()).toBe(410);
    expect(error.getResponse()).toMatchObject({ error: 'resync_required', baseCursor: 51, resyncId: requestId });
  });

  it('acknowledges a requested device resync only at the advertised baseline cursor', async () => {
    const requestId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const query = vi.fn()
      .mockResolvedValueOnce({ rows: [{ wipe_requested_at: null }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] });
    const service = makeService(query, [{ compacted_through_seq: 51 }], [{ request_id: requestId }]);

    const page = await service.pull('tenant', actor, 51, 500, undefined, 'device-1', requestId);
    expect(page.nextCursor).toBe(51);
    expect(query.mock.calls[1][0]).toContain('delete from sync_resync_requests');
  });

  it('preserves ownership-loss deletes and tombstones in the pulled baseline', async () => {
    const newOwner = '22222222-2222-2222-2222-222222222222';
    const transferredId = '33333333-3333-3333-3333-333333333333';
    const tombstoneId = '44444444-4444-4444-4444-444444444444';
    const query = vi.fn()
      .mockResolvedValueOnce({ rows: [{ wipe_requested_at: null }] })
      .mockResolvedValueOnce({
        rows: [
          { seq: 1, entity: 'leads', row_id: transferredId, owner_before: actor.id, owner_after: newOwner },
          { seq: 2, entity: 'leads', row_id: tombstoneId, owner_before: actor.id, owner_after: actor.id },
        ],
      })
      .mockResolvedValueOnce({
        rows: [
          { id: transferredId, owner_id: newOwner, field_clocks: {}, deleted_at: null },
          { id: tombstoneId, owner_id: actor.id, field_clocks: {}, deleted_at: new Date() },
        ],
      });
    const service = makeService(query);
    const rep = { ...actor, role: 'sales_exec' as const };

    const page = await service.pull('tenant', rep, 0, 10);

    expect(page.changes).toContainEqual({
      entity: 'leads',
      row: { id: transferredId, _clocks: {} },
      deleted: true,
      reason: 'scope',
    });
    expect(page.changes.find(({ row }) => row.id === tombstoneId))
      .toMatchObject({ deleted: true, reason: 'tombstone' });
  });
});
