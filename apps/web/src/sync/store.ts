import Dexie, { type Table } from 'dexie';
import { useLiveQuery } from 'dexie-react-hooks';
import { useSyncExternalStore } from 'react';
import type { Mutation, SyncRow } from '@simplecrm/shared';
import { HttpTransport, SyncEngine, type StorageAdapter, type SyncStatus } from '@simplecrm/sync';
import { API_BASE, getToken, type Session, WIPE_EVENT } from '../app/session';

interface RowRec { entity: string; id: string; row: SyncRow }
class CrmDb extends Dexie {
  rows!: Table<RowRec, [string, string]>;
  outbox!: Table<Mutation, string>;
  meta!: Table<{ key: string; value: string }, string>;
  constructor(name: string) {
    super(name);
    this.version(1).stores({ rows: '[entity+id], entity', outbox: 'id', meta: 'key' });
  }
}

/** IndexedDB implementation of the sync StorageAdapter (web + desktop). Mobile uses SQLite. */
export class DexieAdapter implements StorageAdapter {
  constructor(readonly db: CrmDb) {}
  async getRow(e: string, id: string) { return (await this.db.rows.get([e, id]))?.row; }
  async putRow(e: string, row: SyncRow) { await this.db.rows.put({ entity: e, id: row.id, row }); }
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
let state: { status: SyncStatus; pending: number } = { status: 'idle', pending: 0 };
const listeners = new Set<() => void>();
const setState = (s: typeof state) => { state = s; listeners.forEach((l) => l()); };
export const useSyncState = () => useSyncExternalStore((l) => (listeners.add(l), () => listeners.delete(l)), () => state);
export const rejections: string[] = [];

/** One database per user+tenant so accounts never mix on a shared machine. */
export function startEngine(session: Session) {
  db = new CrmDb(`simplecrm-${session.user.tenantId}-${session.user.id}`);
  adapter = new DexieAdapter(db);
  engine = new SyncEngine(adapter, new HttpTransport(API_BASE, getToken), session.deviceId, {
    onStatus: (status, pending) => setState({ status, pending }),
    onRejected: (m, reason) => rejections.push(`${m.entity} change was rejected (${reason})`),
    // A9: sign out as well as wiping, or the UI would sit on a deleted database. App.tsx does both.
    onWipe: () => window.dispatchEvent(new Event(WIPE_EVENT)),
  });
  // ask the browser not to evict our data
  void navigator.storage?.persist?.();
  const kick = () => void engine?.sync().catch(() => undefined);
  window.addEventListener('online', kick);
  document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && kick());
  setInterval(kick, 60_000);
  kick();
}

export async function wipeLocal() { await db?.delete(); db = null; adapter = null; engine = null; }

/** Live query over a local entity table: UI re-renders when rows change, online or offline. */
export function useRows<T = any>(entity: string): T[] {
  return (useLiveQuery(async () => (await db?.rows.where('entity').equals(entity).toArray())?.map((r) => r.row)
    .filter((r) => !r.deletedAt) ?? [], [entity, db?.name]) ?? []) as T[];
}
