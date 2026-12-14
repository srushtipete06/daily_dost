import Dexie, { type Table } from 'dexie';
import { useLiveQuery } from 'dexie-react-hooks';
import { useSyncExternalStore } from 'react';
import type { Mutation, SyncRow } from '@simplecrm/shared';
import { HttpTransport, SyncEngine, type StorageAdapter, type SyncProgress, type SyncStatus } from '@simplecrm/sync';
import { API_BASE, getToken, type Session, WIPE_EVENT, writeRefusal } from '../app/session';

/** `parent` is the lead a note, message or task hangs off, indexed so a lead's own rows are one lookup (B28). */
interface RowRec { entity: string; id: string; row: SyncRow; parent?: string }
const parentOf = (row: SyncRow) => (typeof row.leadId === 'string' ? row.leadId : undefined);

export class CrmDb extends Dexie {
  rows!: Table<RowRec, [string, string]>;
  outbox!: Table<Mutation, string>;
  meta!: Table<{ key: string; value: string }, string>;
  constructor(name: string) {
    super(name);
    this.version(1).stores({ rows: '[entity+id], entity', outbox: 'id', meta: 'key' });
    // B28: opening a lead read every note and message on the device and filtered them in
    // memory. The compound index answers "this lead's notes" directly. Existing rows are
    // back-filled once, on the first open after the upgrade.
    this.version(2).stores({ rows: '[entity+id], entity, [entity+parent]', outbox: 'id', meta: 'key' })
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
}

let db: CrmDb | null = null;
let adapter: DexieAdapter | null = null;
export let engine: SyncEngine | null = null;

// ---- sync status as an external store (for the status bar)
let state: { status: SyncStatus; pending: number; progress: SyncProgress | null } = {
  status: 'idle',
  pending: 0,
  progress: null,
};
const listeners = new Set<() => void>();
const setState = (s: typeof state) => { state = s; listeners.forEach((l) => l()); };
export const useSyncState = () => useSyncExternalStore((l) => (listeners.add(l), () => listeners.delete(l)), () => state);
export const rejections: string[] = [];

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
  engine = new SyncEngine(adapter, new HttpTransport(API_BASE, getToken), session.deviceId, {
    onStatus: (status, pending) => setState({ ...state, status, pending, progress: status === 'syncing' ? null : state.progress }),
    onProgress: (progress) => setState({ ...state, progress }),
    onRejected: (m, reason) => rejections.push(rejectionText(m.entity, reason)),
    // A9: the engine clears the local rows (A20); this also signs out, or the UI would sit on an
    // empty database. App.tsx does both.
    onWipe: () => { window.dispatchEvent(new Event(WIPE_EVENT)); },
    // B3: past the offline window nothing new is saved; OfflineBanner says why.
    canWrite: () => writeRefusal(),
  });
  // ask the browser not to evict our data
  void navigator.storage?.persist?.();
  const kick = () => void engine?.sync().catch(() => undefined);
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

export async function wipeLocal() { stopEngine?.(); stopEngine = null; await db?.delete(); db = null; adapter = null; engine = null; }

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
