import { describe, it, expect } from 'vitest';
import type { PullResponse, PushRequest, PushResponse, SyncRow } from '@simplecrm/shared';
import { applyPatchLww } from '@simplecrm/shared';
import { SyncEngine, WriteBlocked, type SyncProgress, type SyncStatus, type Transport } from './engine';
import { MemoryAdapter } from './memory-adapter';

/** Minimal in-memory "server" implementing the same merge rule. */
class FakeServer implements Transport {
  rows = new Map<string, SyncRow>(); log: { seq: number; id: string }[] = []; seen = new Set<string>(); online = true;
  async push(req: PushRequest): Promise<PushResponse> {
    if (!this.online) throw new TypeError('offline');
    const results = req.mutations.map((m) => {
      if (this.seen.has(m.id)) return { id: m.id, status: 'duplicate' as const };
      this.seen.add(m.id);
      const cur = this.rows.get(m.rowId) ?? { id: m.rowId, _clocks: {} };
      this.rows.set(m.rowId, applyPatchLww(cur, m.patch ?? {}, m.hlc));
      this.log.push({ seq: this.log.length + 1, id: m.rowId });
      return { id: m.id, status: 'applied' as const };
    });
    return { results, serverTime: new Date().toISOString() };
  }
  async pull(cursor: number): Promise<PullResponse> {
    if (!this.online) throw new TypeError('offline');
    const ids = [...new Set(this.log.filter((l) => l.seq > cursor).map((l) => l.id))];
    return { changes: ids.map((id) => ({ entity: 'leads', row: this.rows.get(id)!, deleted: false })), nextCursor: this.log.length, hasMore: false };
  }
}

describe('SyncEngine', () => {
  it('queues the field clocks observed when a mutation is made', async () => {
    const server = new FakeServer();
    server.online = false;
    const storage = new MemoryAdapter();
    const observed = '0000000000010-0000-old-device';
    await storage.putRow('leads', { id: 'row', _clocks: { name: observed }, name: 'before' });
    const engine = new SyncEngine(storage, server, 'new-device');

    await engine.mutate('leads', 'row', { name: 'after', email: 'new@example.test' });

    const [mutation] = await storage.outboxAll();
    expect(mutation.baseClocks).toEqual({ name: observed, email: null });
  });

  it('bulk inserts rows and replaces duplicate IDs within a batch', async () => {
    const adapter = new MemoryAdapter();
    await adapter.putRows('leads', [
      { id: 'one', _clocks: {}, name: 'first' },
      { id: 'two', _clocks: {}, name: 'other' },
      { id: 'one', _clocks: {}, name: 'last' },
    ]);

    expect(await adapter.getRow('leads', 'one')).toMatchObject({ name: 'last' });
    expect(await adapter.listRows('leads')).toHaveLength(2);
    expect(await adapter.getRow('contacts', 'one')).toBeUndefined();
  });

  it('applies a page atomically when an upsert fails after a deletion is staged', async () => {
    const adapter = new MemoryAdapter();
    await adapter.putRow('leads', { id: 'existing', _clocks: {}, name: 'keep until commit' });
    const invalidRow: SyncRow = { id: 'new', _clocks: {} };
    Object.defineProperty(invalidRow, 'id', {
      get() { throw new Error('bulk insert failed'); },
    });

    await expect(adapter.applyPageChanges(
      [{ entity: 'leads', row: invalidRow }],
      [{ entity: 'leads', id: 'existing' }],
    )).rejects.toThrow('bulk insert failed');

    expect(await adapter.getRow('leads', 'existing')).toMatchObject({ name: 'keep until commit' });
    expect(await adapter.getRow('leads', 'new')).toBeUndefined();
  });

  it('reports meaningful initial-sync progress across pages', async () => {
    const adapter = new MemoryAdapter();
    const progress: SyncProgress[] = [];
    const statuses: SyncStatus[] = [];
    const transport: Transport = {
      async push() { return { results: [], serverTime: '' }; },
      async pull(cursor) {
        if (cursor === 0) {
          return {
            changes: [{ entity: 'leads', row: { id: 'one', _clocks: {} }, deleted: false },
              { entity: 'leads', row: { id: 'two', _clocks: {} }, deleted: false }],
            nextCursor: 2,
            hasMore: true,
          };
        }
        return {
          changes: [{ entity: 'tasks', row: { id: 'three', _clocks: {} }, deleted: false }],
          nextCursor: 3,
          hasMore: false,
        };
      },
    };
    const engine = new SyncEngine(adapter, transport, 'client', {
      onProgress: (event) => progress.push(event),
      onStatus: (status) => statuses.push(status),
    });

    await engine.sync();

    expect(progress.map(({ state }) => state)).toEqual(['started', 'page', 'page', 'complete']);
    expect(progress.map(({ cursor }) => cursor)).toEqual([0, 2, 3, 3]);
    expect(progress.map(({ pagesProcessed, rowsProcessed }) => [pagesProcessed, rowsProcessed]))
      .toEqual([[0, 0], [1, 2], [2, 3], [2, 3]]);
    expect(progress.every(({ phase, resumed }) => phase === 'initial' && !resumed)).toBe(true);
    expect(statuses).toEqual(['syncing', 'idle']);
    expect(await adapter.metaGet('initialSyncInProgress')).toBe('false');
    expect(await adapter.metaGet('initialSyncCompleted')).toBe('true');
  });

  it('uses the configured pull page size and preserves the 500 default', async () => {
    const adapter = new MemoryAdapter();
    const limits: number[] = [];
    const transport: Transport = {
      async push() { return { results: [], serverTime: '' }; },
      async pull(cursor, limit) {
        limits.push(limit);
        return { changes: [], nextCursor: cursor, hasMore: false };
      },
    };

    await new SyncEngine(adapter, transport, 'default').sync();
    await new SyncEngine(adapter, transport, 'large-page', {}, { pullPageSize: 1000 }).sync();

    expect(limits).toEqual([500, 1000]);
    expect(() => new SyncEngine(adapter, transport, 'invalid', {}, { pullPageSize: 1001 })).toThrow(RangeError);
  });

  it('does not repeat initial-sync reporting after an empty initial sync', async () => {
    const adapter = new MemoryAdapter();
    const progress: SyncProgress[] = [];
    let pullCalls = 0;
    const transport: Transport = {
      async push() { return { results: [], serverTime: '' }; },
      async pull(cursor) {
        pullCalls += 1;
        return { changes: [], nextCursor: cursor, hasMore: false };
      },
    };
    const engine = new SyncEngine(adapter, transport, 'client', {
      onProgress: (event) => progress.push(event),
    });

    await engine.sync();
    expect(await adapter.metaGet('cursor')).toBe('0');
    expect(await adapter.metaGet('initialSyncCompleted')).toBe('true');
    const initialEventCount = progress.length;

    await engine.sync();

    expect(pullCalls).toBe(2);
    expect(progress).toHaveLength(initialEventCount);
    expect(progress.map(({ state }) => state)).toEqual(['started', 'page', 'complete']);
  });

  it('classifies syncs after a successful initial sync as incremental', async () => {
    const adapter = new MemoryAdapter();
    const progress: SyncProgress[] = [];
    let pullCalls = 0;
    const transport: Transport = {
      async push() { return { results: [], serverTime: '' }; },
      async pull(cursor) {
        pullCalls += 1;
        if (pullCalls === 1) {
          return {
            changes: [{ entity: 'leads', row: { id: 'initial', _clocks: {} }, deleted: false }],
            nextCursor: 4,
            hasMore: false,
          };
        }
        return {
          changes: [{ entity: 'leads', row: { id: 'incremental', _clocks: {} }, deleted: false }],
          nextCursor: cursor + 1,
          hasMore: false,
        };
      },
    };
    const engine = new SyncEngine(adapter, transport, 'client', {
      onProgress: (event) => progress.push(event),
    });

    await engine.sync();
    const progressAfterInitial = progress.length;
    await engine.sync();

    expect(progressAfterInitial).toBe(3);
    expect(progress).toHaveLength(progressAfterInitial);
    expect(await adapter.getRow('leads', 'incremental')).toBeDefined();
    expect(await adapter.metaGet('cursor')).toBe('5');
    expect(await adapter.metaGet('initialSyncCompleted')).toBe('true');
  });

  it('recognizes completed and interrupted legacy initial-sync markers', async () => {
    const transport: Transport = {
      async push() { return { results: [], serverTime: '' }; },
      async pull(cursor) {
        return { changes: [], nextCursor: cursor, hasMore: false };
      },
    };
    const completedStorage = new MemoryAdapter();
    await completedStorage.metaSet('initialSyncComplete', 'true');
    const completedProgress: SyncProgress[] = [];

    await new SyncEngine(completedStorage, transport, 'completed-client', {
      onProgress: (event) => completedProgress.push(event),
    }).sync();

    expect(completedProgress).toEqual([]);

    const interruptedStorage = new MemoryAdapter();
    await interruptedStorage.metaSet('cursor', '2');
    await interruptedStorage.metaSet('initialSyncComplete', 'false');
    const resumedProgress: SyncProgress[] = [];

    await new SyncEngine(interruptedStorage, transport, 'resumed-client', {
      onProgress: (event) => resumedProgress.push(event),
    }).sync();

    expect(resumedProgress[0]).toMatchObject({
      state: 'started',
      cursor: 2,
      resumed: true,
    });
    expect(await interruptedStorage.metaGet('initialSyncCompleted')).toBe('true');
  });

  it('stores a pull page atomically while retaining merges and pending edits', async () => {
    class BulkTrackingAdapter extends MemoryAdapter {
      readonly pages: { upserts: { entity: string; row: SyncRow }[]; deletions: { entity: string; id: string }[] }[] = [];
      pendingForPull = false;
      readonly pendingMutation = {
        id: 'pending',
        entity: 'leads',
        rowId: 'local',
        op: 'upsert' as const,
        patch: { pendingField: 'pending' },
        hlc: '0000000000003-0000-local',
      };
      override async outboxAll() {
        return this.pendingForPull ? [this.pendingMutation] : super.outboxAll();
      }
      override async applyPageChanges(
        upserts: { entity: string; row: SyncRow }[],
        deletions: { entity: string; id: string }[],
      ) {
        this.pages.push({ upserts, deletions });
        await super.applyPageChanges(upserts, deletions);
      }
    }

    const adapter = new BulkTrackingAdapter();
    adapter.rows.set('leads:local', {
      id: 'local',
      _clocks: { localField: '0000000000001-0000-local' },
      localField: 'existing',
    });
    const response: PullResponse = {
      changes: [
        { entity: 'leads', row: { id: 'local', _clocks: { remoteField: '0000000000002-0000-server' }, remoteField: 'remote' }, deleted: false },
        { entity: 'leads', row: { id: 'local', _clocks: { laterField: '0000000000004-0000-server' }, laterField: 'later' }, deleted: false },
        { entity: 'leads', row: { id: 'removed', _clocks: {} }, deleted: true },
      ],
      nextCursor: 8,
      hasMore: false,
    };
    const transport: Transport = {
      async push(req) {
        return {
          results: req.mutations.map(({ id }) => ({ id, status: 'applied' as const })),
          serverTime: '',
        };
      },
      async pull() {
        adapter.pendingForPull = true;
        return response;
      },
    };
    const engine = new SyncEngine(adapter, transport, 'client');

    await engine.sync();

    expect(adapter.pages).toHaveLength(1);
    expect(adapter.pages[0].upserts).toHaveLength(1);
    expect(adapter.pages[0].deletions).toEqual([{ entity: 'leads', id: 'removed' }]);
    expect(await adapter.getRow('leads', 'local')).toMatchObject({
      localField: 'existing',
      remoteField: 'remote',
      laterField: 'later',
      pendingField: 'pending',
    });
    expect(await adapter.getRow('leads', 'removed')).toBeUndefined();
    expect(await adapter.metaGet('cursor')).toBe('8');
  });

  it('does not overwrite a local edit arriving while a pull page is being stored', async () => {
    let markPageStarted!: () => void;
    const pageStarted = new Promise<void>((resolve) => { markPageStarted = resolve; });
    let releasePage!: () => void;
    const pageGate = new Promise<void>((resolve) => { releasePage = resolve; });
    class PausingAdapter extends MemoryAdapter {
      override async applyPageChanges(
        upserts: { entity: string; row: SyncRow }[],
        deletions: { entity: string; id: string }[],
      ) {
        markPageStarted();
        await pageGate;
        await super.applyPageChanges(upserts, deletions);
      }
    }

    const adapter = new PausingAdapter();
    const transport: Transport = {
      async push(req) {
        if (req.mutations.length) throw new TypeError('offline');
        return {
          results: [],
          serverTime: '',
        };
      },
      async pull() {
        return {
          changes: [{ entity: 'leads', row: { id: 'one', _clocks: { remoteField: '0000000000001-server' }, remoteField: 'server' }, deleted: false }],
          nextCursor: 1,
          hasMore: false,
        };
      },
    };
    const engine = new SyncEngine(adapter, transport, 'client');
    const syncPromise = engine.sync();
    await pageStarted;
    const mutationPromise = engine.mutate('leads', 'one', { localField: 'local' });
    await Promise.resolve();
    releasePage();
    await Promise.all([syncPromise, mutationPromise]);

    expect(await adapter.getRow('leads', 'one')).toMatchObject({
      remoteField: 'server',
      localField: 'local',
    });
    expect(await adapter.outboxAll()).toHaveLength(1);
    expect(await adapter.metaGet('cursor')).toBe('1');
  });

  it('resumes interrupted initial sync without losing pending edits or cursor progress', async () => {
    class FailingPageAdapter extends MemoryAdapter {
      failNextWrite = true;
      override async applyPageChanges(
        upserts: { entity: string; row: SyncRow }[],
        deletions: { entity: string; id: string }[],
      ) {
        if (this.failNextWrite && deletions.length) {
          this.failNextWrite = false;
          const stagedRows = new Map(this.rows);
          for (const { entity, id } of deletions) stagedRows.delete(`${entity}:${id}`);
          for (const { entity, row } of upserts) stagedRows.set(`${entity}:${row.id}`, row);
          throw new Error('page transaction failed during insertion');
        }
        await super.applyPageChanges(upserts, deletions);
      }
    }

    const adapter = new FailingPageAdapter();
    await adapter.putRow('leads', { id: 'to-delete', _clocks: {}, name: 'preserve until commit' });
    const cursors: number[] = [];
    const progress: SyncProgress[] = [];
    let localEditAdded = false;
    const transport: Transport = {
      async push(req) {
        return {
          results: req.mutations.map(({ id }) => ({ id, status: 'applied' as const })),
          serverTime: '',
        };
      },
      async pull(cursor) {
        cursors.push(cursor);
        if (cursor === 0) {
          return {
            changes: [{ entity: 'leads', row: { id: 'first', _clocks: {}, name: 'first page' }, deleted: false }],
            nextCursor: 2,
            hasMore: true,
          };
        }
        if (!localEditAdded) {
          localEditAdded = true;
          await adapter.putRow('leads', {
            id: 'one',
            _clocks: { localField: '0000000000005-local' },
            localField: 'local edit',
          });
          await adapter.outboxAdd({
            id: 'pending-local-edit',
            entity: 'leads',
            rowId: 'one',
            op: 'upsert',
            patch: { localField: 'local edit' },
            hlc: '0000000000005-local',
          });
        }
        return {
          changes: [
            { entity: 'leads', row: { id: 'to-delete', _clocks: {} }, deleted: true },
            { entity: 'leads', row: { id: 'one', _clocks: { remoteField: '0000000000004-server' }, remoteField: 'remote' }, deleted: false },
            { entity: 'leads', row: { id: 'two', _clocks: {}, name: 'row two' }, deleted: false },
          ],
          nextCursor: 5,
          hasMore: false,
        };
      },
    };
    const engine = new SyncEngine(adapter, transport, 'client', { onProgress: (event) => progress.push(event) });

    await expect(engine.sync()).rejects.toThrow('page transaction failed during insertion');
    expect(await adapter.metaGet('cursor')).toBe('2');
    expect(await adapter.metaGet('initialSyncInProgress')).toBe('true');
    expect(await adapter.metaGet('initialSyncCompleted')).toBeUndefined();
    expect(await adapter.outboxAll()).toHaveLength(1);
    expect(await adapter.getRow('leads', 'first')).toMatchObject({ name: 'first page' });
    expect(await adapter.getRow('leads', 'to-delete')).toMatchObject({ name: 'preserve until commit' });
    expect(await adapter.getRow('leads', 'one')).toMatchObject({ localField: 'local edit' });
    expect(await adapter.getRow('leads', 'two')).toBeUndefined();
    await engine.sync();

    expect(cursors).toEqual([0, 2, 2]);
    expect(await adapter.metaGet('cursor')).toBe('5');
    expect(await adapter.metaGet('initialSyncInProgress')).toBe('false');
    expect(await adapter.metaGet('initialSyncCompleted')).toBe('true');
    expect(await adapter.getRow('leads', 'to-delete')).toBeUndefined();
    expect(await adapter.getRow('leads', 'first')).toMatchObject({ name: 'first page' });
    expect(await adapter.getRow('leads', 'one')).toMatchObject({ localField: 'local edit', remoteField: 'remote' });
    expect(await adapter.getRow('leads', 'two')).toMatchObject({ name: 'row two' });
    expect(await adapter.outboxAll()).toHaveLength(0);
    expect(progress.map(({ state }) => state)).toEqual(['started', 'page', 'interrupted', 'started', 'page', 'complete']);
    expect(progress[1]).toMatchObject({ cursor: 2, pagesProcessed: 1, rowsProcessed: 1, resumed: false });
    expect(progress[2]).toMatchObject({ cursor: 2, pagesProcessed: 1, rowsProcessed: 1, hasMore: true });
    expect(progress[3]).toMatchObject({ cursor: 2, pagesProcessed: 0, rowsProcessed: 0, resumed: true });
    expect(progress.at(-1)).toMatchObject({ cursor: 5, pagesProcessed: 1, rowsProcessed: 3, hasMore: false });
  });

  it('rebuilds rows on a stale cursor while preserving unsent outbox edits', async () => {
    const adapter = new MemoryAdapter();
    await adapter.putRow('leads', { id: 'obsolete', _clocks: {}, name: 'stale cache' });
    await adapter.metaSet('cursor', '4');
    await adapter.metaSet('initialSyncCompleted', 'true');
    const pending = {
      id: 'pending-during-pull',
      entity: 'leads',
      rowId: 'current',
      op: 'upsert' as const,
      patch: { localField: 'offline edit' },
      hlc: '0000000000003-0000-device',
    };
    const requestId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const calls: { cursor: number; deviceId: string; resyncAck?: string }[] = [];
    const transport: Transport = {
      async push() { return { results: [], serverTime: '' }; },
      async pull(cursor, _limit, deviceId, resyncAck) {
        calls.push({ cursor, deviceId, resyncAck });
        if (calls.length === 1) {
          await adapter.outboxAdd(pending);
          throw Object.assign(new Error('cursor expired'), {
            code: 'RESYNC_REQUIRED',
            baseCursor: 7,
            resyncId: requestId,
          });
        }
        return {
          changes: [{
            entity: 'leads',
            row: { id: 'current', _clocks: { remoteField: '0000000000002-0000-server' }, remoteField: 'server value' },
            deleted: false,
          }],
          nextCursor: 8,
          hasMore: false,
        };
      },
    };

    await new SyncEngine(adapter, transport, 'device').sync();

    expect(calls).toEqual([
      { cursor: 4, deviceId: 'device', resyncAck: undefined },
      { cursor: 7, deviceId: 'device', resyncAck: requestId },
    ]);
    expect(await adapter.getRow('leads', 'obsolete')).toBeUndefined();
    expect(await adapter.getRow('leads', 'current')).toMatchObject({
      remoteField: 'server value',
      localField: 'offline edit',
    });
    expect(await adapter.outboxAll()).toEqual([pending]);
    expect(await adapter.metaGet('cursor')).toBe('8');
    expect(await adapter.metaGet('resyncAck')).toBe('');
    expect(await adapter.metaGet('initialSyncCompleted')).toBe('true');
  });

  it('awaits secure wipe cleanup and reports the wiped state without an idle event', async () => {
    const adapter = new MemoryAdapter();
    const progress: SyncProgress[] = [];
    const statuses: SyncStatus[] = [];
    let wipeCallbackFinished = false;
    const transport: Transport = {
      async push() { return { results: [], serverTime: '' }; },
      async pull() {
        adapter.rows.set('leads:private', { id: 'private', _clocks: {}, name: 'private' });
        adapter.outbox.push({
          id: 'pending',
          entity: 'leads',
          rowId: 'private',
          op: 'upsert',
          patch: { name: 'private' },
          hlc: '0000000000001-client',
        });
        await adapter.metaSet('private', 'metadata');
        return { changes: [], nextCursor: 0, hasMore: false, wipe: true };
      },
    };
    const engine = new SyncEngine(adapter, transport, 'client', {
      onProgress: (event) => progress.push(event),
      onStatus: (status) => statuses.push(status),
      onWipe: async () => {
        await Promise.resolve();
        wipeCallbackFinished = true;
      },
    });

    await engine.sync();

    expect(wipeCallbackFinished).toBe(true);
    expect(adapter.rows.size).toBe(0);
    expect(await adapter.outboxAll()).toHaveLength(0);
    expect(adapter.meta.size).toBe(0);
    expect(progress.map(({ state }) => state)).toEqual(['started', 'wiped']);
    expect(statuses).toEqual(['syncing', 'wiped']);
  });

  it('preserves pending outbox operations and A19 upgrade termination', async () => {
    const adapter = new MemoryAdapter();
    const pending = {
      id: 'pending',
      entity: 'leads',
      rowId: 'one',
      op: 'upsert' as const,
      patch: { name: 'local' },
      hlc: '0000000000001-client',
    };
    await adapter.outboxAdd(pending);
    const statuses: SyncStatus[] = [];
    const upgrades: string[] = [];
    let pushCalls = 0;
    const transport: Transport = {
      async push() {
        pushCalls += 1;
        throw Object.assign(new Error('Update required'), { code: 'UPGRADE' });
      },
      async pull() { throw new Error('pull must not run after upgrade response'); },
    };
    const engine = new SyncEngine(adapter, transport, 'client', {
      onStatus: (status) => statuses.push(status),
      onUpgradeRequired: (message) => upgrades.push(message),
    });

    await engine.sync();
    await engine.sync();

    expect(pushCalls).toBe(1);
    expect(await adapter.outboxAll()).toEqual([pending]);
    expect(await adapter.metaGet('cursor')).toBeUndefined();
    expect(statuses).toEqual(['syncing', 'upgrade']);
    expect(upgrades).toEqual(['Update required']);
  });

  it('queues offline, pushes on reconnect, merges across devices', async () => {
    const server = new FakeServer();
    const a = new SyncEngine(new MemoryAdapter(), server, 'devA');
    const b = new SyncEngine(new MemoryAdapter(), server, 'devB');

    server.online = false;
    const row = await a.create('leads', { name: 'Rahul', stage: 'New' });
    await a.mutate('leads', row.id, { stage: 'Proposal' });
    await expect(a.sync()).rejects.toThrow();
    expect(server.rows.size).toBe(0);

    server.online = true;
    await a.sync();
    await b.sync();
    expect(server.rows.get(row.id)?.stage).toBe('Proposal');

    // B edits a different field, A edits stage again; both survive
    await b.mutate('leads', row.id, { temp: 'Hot' });
    await a.mutate('leads', row.id, { stage: 'Negotiation' });
    await a.sync(); await b.sync(); await a.sync();
    const final = server.rows.get(row.id)!;
    expect(final.stage).toBe('Negotiation');
    expect(final.temp).toBe('Hot');
  });

  it('reports indeterminate progress across every page of the first sync', async () => {
    const progress: unknown[] = [];
    let page = 0;
    const transport: Transport = {
      push: async () => ({ results: [], serverTime: new Date().toISOString() }),
      pull: async () => {
        page++;
        return {
          changes: [{ entity: 'leads', row: { id: `row-${page}`, _clocks: {} }, deleted: false }],
          nextCursor: page,
          hasMore: page === 1,
        };
      },
    };
    const storage = new MemoryAdapter();
    const engine = new SyncEngine(storage, transport, 'progress-device', {
      onInitialSyncProgress: (value) => progress.push(value),
    });

    await engine.sync();

    expect(progress).toEqual([
      { pages: 0, records: 0, hasMore: true },
      { pages: 1, records: 1, hasMore: true },
      { pages: 2, records: 2, hasMore: false },
      null,
    ]);
    expect(await storage.metaGet('initialSyncComplete')).toBe('true');
  });

  it('waits for durable rejection handling before removing a rejected mutation', async () => {
    const storage = new MemoryAdapter();
    const mutation = {
      id: 'rejected-change',
      entity: 'leads',
      rowId: 'row-1',
      op: 'upsert' as const,
      patch: { name: 'Rejected' },
      hlc: '0000000000001-0000-device',
    };
    await storage.outboxAdd(mutation);
    const order: string[] = [];
    const transport: Transport = {
      push: async () => ({
        results: [{ id: mutation.id, status: 'rejected', reason: 'invalid' }],
        serverTime: new Date().toISOString(),
      }),
      pull: async () => ({ changes: [], nextCursor: 0, hasMore: false }),
    };
    const engine = new SyncEngine(storage, transport, 'reject-device', {
      onRejected: async (rejected, reason) => {
        await Promise.resolve();
        order.push(`saved:${rejected.id}:${reason}`);
      },
    });

    await engine.sync();

    expect(order).toEqual(['saved:rejected-change:invalid']);
    expect(await storage.outboxAll()).toEqual([]);
  });

  it('keeps a rejected mutation queued if durable rejection handling fails', async () => {
    const storage = new MemoryAdapter();
    const mutation = {
      id: 'rejected-change',
      entity: 'leads',
      rowId: 'row-1',
      op: 'upsert' as const,
      patch: { name: 'Rejected' },
      hlc: '0000000000001-0000-device',
    };
    await storage.outboxAdd(mutation);
    const transport: Transport = {
      push: async () => ({
        results: [{ id: mutation.id, status: 'rejected', reason: 'invalid' }],
        serverTime: new Date().toISOString(),
      }),
      pull: async () => ({ changes: [], nextCursor: 0, hasMore: false }),
    };
    const engine = new SyncEngine(storage, transport, 'reject-device', {
      onRejected: async () => { throw new Error('IndexedDB unavailable'); },
    });

    await expect(engine.sync()).rejects.toThrow('IndexedDB unavailable');
    expect(await storage.outboxAll()).toEqual([mutation]);
  });

  it('retries rejected edits with a new mutation ID and fresh HLC', async () => {
    const storage = new MemoryAdapter();
    const transport: Transport = {
      push: async () => { throw new TypeError('offline'); },
      pull: async () => ({ changes: [], nextCursor: 0, hasMore: false }),
    };
    const engine = new SyncEngine(storage, transport, 'retry-device');
    const rejected = {
      id: 'original-change',
      entity: 'leads',
      rowId: 'row-1',
      op: 'upsert' as const,
      patch: { name: 'Recovered' },
      hlc: '0000000000001-0000-device',
    };

    const retryId = await engine.retryRejected(rejected, 'fresh-change');
    const queued = await storage.outboxAll();

    expect(retryId).toBe('fresh-change');
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({
      id: 'fresh-change',
      rowId: 'row-1',
      patch: { name: 'Recovered' },
    });
    expect(queued[0]?.hlc).not.toBe(rejected.hlc);
    expect((await storage.getRow('leads', 'row-1'))?.name).toBe('Recovered');
  });

  it('B3 · refuses local writes while canWrite says no, and changes nothing', async () => {
    const server = new FakeServer();
    const store = new MemoryAdapter();
    let reason: string | null = null;
    const a = new SyncEngine(store, server, 'devA', { canWrite: () => reason });
    const row = await a.create('leads', { name: 'Asha' });
    await a.sync();

    reason = 'Your offline session has ended.';
    await expect(a.mutate('leads', row.id, { stage: 'Won' })).rejects.toBeInstanceOf(WriteBlocked);
    await expect(a.create('leads', { name: 'Ghost' })).rejects.toThrow('Your offline session has ended.');
    await expect(a.retryRejected({
      id: 'rejected-change',
      entity: 'leads',
      rowId: row.id,
      op: 'upsert',
      patch: { stage: 'Won' },
      hlc: '0000000000001-0000-device',
    }, 'blocked-retry')).rejects.toBeInstanceOf(WriteBlocked);
    expect((await store.getRow('leads', row.id))?.stage).toBeUndefined();
    expect(await store.outboxAll()).toHaveLength(0);

    reason = null;
    await a.mutate('leads', row.id, { stage: 'Won' });
    expect((await store.getRow('leads', row.id))?.stage).toBe('Won');
  });
});
