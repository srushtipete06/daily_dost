import Dexie, { type Table } from 'dexie';
import { useLiveQuery } from 'dexie-react-hooks';
import { useSyncExternalStore } from 'react';
import type { Mutation, SyncRow } from '@simplecrm/shared';
import { HttpTransport, SyncEngine, type StorageAdapter, type SyncProgress, type SyncStatus } from '@simplecrm/sync';
import { API_BASE, getToken, type Session, WIPE_EVENT, writeRefusal } from '../app/session';
import { RejectionInbox, type RejectionRecord } from './rejection-inbox';

/** `parent` is the lead a note, message or task hangs off, indexed so a lead's own rows are one lookup (B28). */
interface RowRec { entity: string; id: string; row: SyncRow; parent?: string }
const parentOf = (row: SyncRow) => (typeof row.leadId === 'string' ? row.leadId : undefined);

export class CrmDb extends Dexie {
  rows!: Table<RowRec, [string, string]>;
  outbox!: Table<Mutation, string>;
  meta!: Table<{ key: string; value: string }, string>;
  rejections!: Table<RejectionRecord, string>;
  constructor(name: string) {
    super(name);
    this.version(1).stores({ rows: '[entity+id], entity', outbox: 'id', meta: 'key' });
    this.version(2).stores({
      rows: '[entity+id], entity',
      outbox: 'id',
      meta: 'key',
      rejections: 'id, status, createdAt',
    });
    this.version(3).stores({
      rows: '[entity+id], entity, [entity+parent]',
      outbox: 'id',
      meta: 'key',
      rejections: 'id, status, createdAt',
    })
      .upgrade((tx) => tx.table('rows').toCollection().modify((r: RowRec) => { const p = parentOf(r.row); if (p) r.parent = p; }));
  }
}

/** IndexedDB implementation of the sync StorageAdapter (web + desktop). Mobile uses SQLite. */
export class DexieAdapter implements StorageAdapter {
  constructor(readonly db: CrmDb) {}
  async getRow(e: string, id: string) { return (await this.db.rows.get([e, id]))?.row; }
  async putRow(e: string, row: SyncRow) { await this.db.rows.put({ entity: e, id: row.id, row, parent: parentOf(row) }); }
  // B28: every write path sets `parent`, or the [entity+parent] index misses A20's bulk pages.
  async putRows(e: string, rows: SyncRow[]) {
    await this.db.rows.bulkPut(rows.map((row) => ({ entity: e, id: row.id, row, parent: parentOf(row) })));
  }
  async applyPageChanges(
    upserts: { entity: string; row: SyncRow }[],
    deletions: { entity: string; id: string }[],
  ) {
    await this.db.transaction('rw', this.db.rows, async () => {
      if (deletions.length) {
        await this.db.rows.bulkDelete(deletions.map(({ entity, id }) => [entity, id]));
      }
      if (upserts.length) {
        await this.db.rows.bulkPut(upserts.map(({ entity, row }) => ({ entity, id: row.id, row, parent: parentOf(row) })));
      }
    });
  }
  async clearLocalData() {
    await this.db.transaction('rw', this.db.rows, this.db.outbox, this.db.meta, async () => {
      await this.db.rows.clear();
      await this.db.outbox.clear();
      await this.db.meta.clear();
    });
  }
  async deleteRow(e: string, id: string) { await this.db.rows.delete([e, id]); }
  async listRows(e: string) { return (await this.db.rows.where('entity').equals(e).toArray()).map((r) => r.row); }
  async outboxAdd(m: Mutation) { await this.db.outbox.put(m); }
  async outboxAll() { return this.db.outbox.orderBy('id').toArray(); } // uuidv7 => time ordered
  async outboxRemove(ids: string[]) { await this.db.outbox.bulkDelete(ids); }
  async metaGet(key: string) { return (await this.db.meta.get(key))?.value; }
  async metaSet(key: string, value: string) { await this.db.meta.put({ key, value }); }
  async resetForResync(cursor: number, resyncId: string): Promise<void> {
    await this.db.transaction('rw', this.db.rows, this.db.meta, async () => {
      await this.db.rows.clear();
      await this.db.meta.bulkPut([
        { key: 'cursor', value: String(cursor) },
        { key: 'initialSyncInProgress', value: 'true' },
        { key: 'initialSyncCompleted', value: 'false' },
        { key: 'resyncAck', value: resyncId },
      ]);
    });
  }
}

let db: CrmDb | null = null;
let adapter: DexieAdapter | null = null;
let rejectionInbox: RejectionInbox | null = null;
let recoveryReady: Promise<void> = Promise.resolve();
export let engine: SyncEngine | null = null;

// ---- sync status as an external store (for the status bar)
export interface SyncViewState {
  status: SyncStatus;
  pending: number;
  progress: SyncProgress | null;
  upgradeMessage: string | null;
  rejectionRecoveryError: string | null;
}

let state: SyncViewState = {
  status: 'idle',
  pending: 0,
  progress: null,
  upgradeMessage: null,
  rejectionRecoveryError: null,
};
const listeners = new Set<() => void>();
const setState = (s: SyncViewState) => { state = s; listeners.forEach((l) => l()); };
export const useSyncState = () => useSyncExternalStore((l) => (listeners.add(l), () => listeners.delete(l)), () => state);

export function useRejections(): RejectionRecord[] {
  return useLiveQuery(async () => {
    const records = await db?.rejections.toArray();
    return records?.sort((a, b) => b.createdAt - a.createdAt) ?? [];
  }, [db?.name]) ?? [];
}

/** B3 · What the person reads when the server refused a change, by reason. */
export function rejectionText(entity: string, reason: string) {
  const what = entity.replace(/s$/, '');
  if (reason === 'offline_expired')
    return `A ${what} change made after this computer's offline limit ran out was not saved. Make it again now that you're back online.`;
  if (reason === 'forbidden') return `A ${what} change was refused: your role can't make it.`;
  return `A ${what} change was rejected (${reason}).`;
}

let stopEngine: (() => void) | null = null;

/** One database per user+tenant so accounts never mix on a shared machine. */
export function startEngine(session: Session) {
  stopEngine?.(); // a second sign-in in the same tab must not leave the first one's timers running
  db = new CrmDb(`simplecrm-${session.user.tenantId}-${session.user.id}`);
  adapter = new DexieAdapter(db);
  rejectionInbox = new RejectionInbox(db, db.rejections, db.outbox);
  engine = new SyncEngine(adapter, new HttpTransport(API_BASE, getToken), session.deviceId, {
    onStatus: (status, pending) => setState({
      ...state,
      status,
      pending,
      ...(status === 'syncing' ? { progress: null } : {}),
      ...(status === 'upgrade' ? {} : { upgradeMessage: null }),
    }),
    onProgress: (progress) => setState({ ...state, progress }),
    onUpgradeRequired: (message) => setState({ ...state, upgradeMessage: message }),
    onRejected: (mutation, reason) => rejectionInbox!.record(mutation, reason),
    onWipe: () => { window.dispatchEvent(new Event(WIPE_EVENT)); },
    canWrite: () => writeRefusal(),
  });
  recoveryReady = rejectionInbox.recoverPendingRetries().then(() => {
    setState({ ...state, rejectionRecoveryError: null });
  }).catch((error: unknown) => {
    const message = error instanceof Error ? error.message : 'Unable to recover saved rejected changes';
    setState({ ...state, status: 'error', rejectionRecoveryError: message });
    throw error;
  });
  // ask the browser not to evict our data
  void navigator.storage?.persist?.();
  const kick = () => void recoveryReady.then(() => engine?.sync()).catch(() => undefined);
  const onVisible = () => document.visibilityState === 'visible' && kick();
  window.addEventListener('online', kick);
  document.addEventListener('visibilitychange', onVisible);
  const timer = setInterval(kick, 60_000);
  stopEngine = () => {
    window.removeEventListener('online', kick);
    document.removeEventListener('visibilitychange', onVisible);
    clearInterval(timer);
  };
  kick();
}

export async function syncNow(): Promise<void> {
  await recoveryReady;
  await engine?.sync();
}

export async function retryRejected(id: string): Promise<string> {
  await recoveryReady;
  if (!rejectionInbox || !engine) throw new Error('Sync engine is not ready');
  return rejectionInbox.retry(id, (mutation, retryId) => engine!.retryRejected(mutation, retryId));
}

export async function dismissRejected(id: string): Promise<void> {
  await recoveryReady;
  if (!rejectionInbox) throw new Error('Rejection inbox is not ready');
  await rejectionInbox.dismiss(id);
}

export async function wipeLocal() {
  stopEngine?.();
  stopEngine = null;
  await db?.delete();
  db = null;
  adapter = null;
  rejectionInbox = null;
  engine = null;
  state = {
    status: 'idle',
    pending: 0,
    progress: null,
    upgradeMessage: null,
    rejectionRecoveryError: null,
  };
  listeners.forEach((listener) => listener());
}

/** B3 · The session ended but this person may sign back in: stop syncing, keep their data. */
export function pauseEngine() { stopEngine?.(); stopEngine = null; engine = null; }

/** B28 · Live query over one lead's notes, messages or tasks, through the [entity+parent] index. */
export function useChildRows<T = any>(entity: string, parentId: string): T[] {
  return (useLiveQuery(async () => (await db?.rows.where('[entity+parent]').equals([entity, parentId]).toArray())?.map((r) => r.row)
    .filter((r) => !r.deletedAt) ?? [], [entity, parentId, db?.name]) ?? []) as T[];
}

/** Live query over a local entity table: UI re-renders when rows change, online or offline. */
export function useRows<T = any>(entity: string): T[] {
  return (useLiveQuery(async () => (await db?.rows.where('entity').equals(entity).toArray())?.map((r) => r.row)
    .filter((r) => !r.deletedAt) ?? [], [entity, db?.name]) ?? []) as T[];
}
