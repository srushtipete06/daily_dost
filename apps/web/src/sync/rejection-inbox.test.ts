import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it } from 'vitest';
import Dexie from 'dexie';
import { CrmDb } from './store';
import { RejectionInbox } from './rejection-inbox';

const databases: CrmDb[] = [];

function createInbox() {
  const db = new CrmDb(`rejection-inbox-test-${crypto.randomUUID()}`);
  databases.push(db);
  const inbox = new RejectionInbox(db, db.rejections, db.outbox);
  return { db, inbox };
}

const mutation = {
  id: 'original-mutation',
  entity: 'leads',
  rowId: 'lead-1',
  op: 'upsert' as const,
  patch: { name: 'Offline edit' },
  hlc: '0000000000001-0000-device',
};

afterEach(async () => {
  await Promise.all(databases.splice(0).map(async (db) => {
    db.close();
    await db.delete();
  }));
});

describe('RejectionInbox', () => {
  it('upgrades the existing local database without losing rows, queued edits, or metadata', async () => {
    const name = `rejection-inbox-upgrade-${crypto.randomUUID()}`;
    const legacy = new Dexie(name);
    legacy.version(1).stores({ rows: '[entity+id], entity', outbox: 'id', meta: 'key' });
    await legacy.open();
    await legacy.table('rows').put({ entity: 'leads', id: 'lead-1', row: { id: 'lead-1', _clocks: {} } });
    await legacy.table('outbox').put(mutation);
    await legacy.table('meta').put({ key: 'cursor', value: '42' });
    legacy.close();

    const upgraded = new CrmDb(name);
    databases.push(upgraded);
    await upgraded.open();

    expect(await upgraded.rows.get(['leads', 'lead-1'])).toMatchObject({ row: { id: 'lead-1' } });
    expect(await upgraded.outbox.get(mutation.id)).toEqual(mutation);
    expect(await upgraded.meta.get('cursor')).toEqual({ key: 'cursor', value: '42' });
    expect(await upgraded.rejections.toArray()).toEqual([]);
  });

  it('upgrades the lead-child index from the prior schema while adding rejection storage', async () => {
    const name = `rejection-inbox-parent-index-${crypto.randomUUID()}`;
    const legacy = new Dexie(name);
    legacy.version(1).stores({ rows: '[entity+id], entity', outbox: 'id', meta: 'key' });
    legacy.version(2).stores({
      rows: '[entity+id], entity, [entity+parent]',
      outbox: 'id',
      meta: 'key',
    });
    await legacy.open();
    await legacy.table('rows').put({
      entity: 'notes',
      id: 'note-1',
      row: { id: 'note-1', leadId: 'lead-1', _clocks: {} },
    });
    legacy.close();

    const upgraded = new CrmDb(name);
    databases.push(upgraded);
    await upgraded.open();

    expect(await upgraded.rows.where('[entity+parent]').equals(['notes', 'lead-1']).first())
      .toMatchObject({ id: 'note-1', parent: 'lead-1' });
    expect(await upgraded.rejections.toArray()).toEqual([]);
  });

  it('persists rejected mutations with their reason for recovery after reopening', async () => {
    const { db, inbox } = createInbox();
    await db.open();
    await inbox.record(mutation, 'invalid');
    db.close();

    const reopened = new CrmDb(db.name);
    databases.push(reopened);
    await reopened.open();
    expect(await reopened.rejections.get(mutation.id)).toMatchObject({
      id: mutation.id,
      mutation,
      reason: 'invalid',
      status: 'open',
    });
  });

  it('queues a retry once and retains its outcome in the inbox', async () => {
    const { db, inbox } = createInbox();
    await db.open();
    await inbox.record(mutation, 'invalid');

    const retryId = await inbox.retry(mutation.id, async (saved, id) => {
      await db.outbox.put({ ...saved, id });
      return id;
    });

    expect(await db.outbox.get(retryId)).toMatchObject({ id: retryId, rowId: mutation.rowId });
    expect(await db.rejections.get(mutation.id)).toMatchObject({
      status: 'retried',
      retryMutationId: retryId,
    });
    await expect(inbox.retry(mutation.id, async (_saved, id) => id)).rejects.toThrow(
      'Rejected change is no longer available to retry',
    );
  });

  it('restores a failed enqueue and prevents a concurrent duplicate retry', async () => {
    const { db, inbox } = createInbox();
    await db.open();
    await inbox.record(mutation, 'invalid');

    await expect(inbox.retry(mutation.id, async () => {
      throw new Error('outbox unavailable');
    })).rejects.toThrow('outbox unavailable');
    expect(await db.rejections.get(mutation.id)).toMatchObject({ status: 'open' });

    let finishFirst!: () => void;
    let retryStarted!: () => void;
    const started = new Promise<void>((resolve) => { retryStarted = resolve; });
    const first = inbox.retry(mutation.id, async () => {
      retryStarted();
      await new Promise<void>((resolve) => { finishFirst = resolve; });
      return 'first-retry';
    });
    await started;
    const second = inbox.retry(mutation.id, async (_saved, id) => id);
    await expect(second).rejects.toThrow('Rejected change is no longer available to retry');
    finishFirst();
    await first;
  });

  it('recovers interrupted retries as queued or uncertain without discarding the record', async () => {
    const { db, inbox } = createInbox();
    await db.open();
    await inbox.record(mutation, 'invalid');

    await db.rejections.update(mutation.id, { status: 'retrying', retryMutationId: 'queued-retry' });
    await db.outbox.put({ ...mutation, id: 'queued-retry' });
    await db.rejections.put({
      id: 'interrupted-mutation',
      mutation: { ...mutation, id: 'interrupted-mutation' },
      reason: 'scope',
      createdAt: Date.now(),
      status: 'retrying',
      retryMutationId: 'missing-retry',
    });

    await inbox.recoverPendingRetries();

    expect(await db.rejections.get(mutation.id)).toMatchObject({ status: 'retried' });
    expect(await db.rejections.get('interrupted-mutation')).toMatchObject({ status: 'uncertain' });
  });

  it('retains explicit dismissals and disallows retrying them', async () => {
    const { db, inbox } = createInbox();
    await db.open();
    await inbox.record(mutation, 'invalid');

    await inbox.dismiss(mutation.id);

    expect(await db.rejections.get(mutation.id)).toMatchObject({ status: 'dismissed', mutation });
    await expect(inbox.retry(mutation.id, async (_saved, id) => id)).rejects.toThrow(
      'Rejected change is no longer available to retry',
    );
  });
});
