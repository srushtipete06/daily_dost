import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it } from 'vitest';
import type { Mutation, SyncRow } from '@simplecrm/shared';
import { CrmDb, DexieAdapter } from './store';

const databases: CrmDb[] = [];
let databaseId = 0;

function createAdapter(scope: string) {
  const db = new CrmDb(`simplecrm-test-${scope}-${++databaseId}`);
  databases.push(db);
  return { db, adapter: new DexieAdapter(db) };
}

function row(id: string): SyncRow {
  return { id, _clocks: {}, name: `synced-${id}` };
}

function pendingMutation(id: string): Mutation {
  return {
    id,
    entity: 'leads',
    rowId: id,
    op: 'upsert',
    patch: { name: `offline-${id}` },
    hlc: '0000000000001-0000-web',
  };
}

afterEach(async () => {
  await Promise.all(databases.splice(0).map((db) => db.delete()));
});

describe('DexieAdapter resync', () => {
  it('clears only this tenant database synced rows and preserves pending outbox mutations', async () => {
    const target = createAdapter('tenant-a-user-a');
    const otherTenant = createAdapter('tenant-b-user-b');
    const pending = pendingMutation('pending-a');
    const otherPending = pendingMutation('pending-b');

    await target.adapter.putRow('leads', row('cached-a'));
    await target.adapter.outboxAdd(pending);
    await target.adapter.metaSet('cursor', '12');
    await target.adapter.metaSet('initialSyncCompleted', 'true');

    await otherTenant.adapter.putRow('leads', row('cached-b'));
    await otherTenant.adapter.outboxAdd(otherPending);

    await target.adapter.resetForResync(0, 'resync-request-a');

    expect(await target.adapter.listRows('leads')).toEqual([]);
    expect(await target.adapter.outboxAll()).toEqual([pending]);
    expect(await target.adapter.metaGet('cursor')).toBe('0');
    expect(await target.adapter.metaGet('initialSyncInProgress')).toBe('true');
    expect(await target.adapter.metaGet('initialSyncCompleted')).toBe('false');
    expect(await target.adapter.metaGet('resyncAck')).toBe('resync-request-a');

    expect(await otherTenant.adapter.getRow('leads', 'cached-b')).toEqual(row('cached-b'));
    expect(await otherTenant.adapter.outboxAll()).toEqual([otherPending]);
  });
});
