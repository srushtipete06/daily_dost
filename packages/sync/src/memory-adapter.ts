import type { Mutation, SyncRow } from '@simplecrm/shared';
import type { StorageAdapter } from './engine';

/** Reference adapter used in tests; also a template for new adapters. */
export class MemoryAdapter implements StorageAdapter {
  rows = new Map<string, SyncRow>();
  outbox: Mutation[] = [];
  meta = new Map<string, string>();
  private k = (e: string, id: string) => `${e}:${id}`;
  async getRow(e: string, id: string) { return this.rows.get(this.k(e, id)); }
  async putRow(e: string, row: SyncRow) { this.rows.set(this.k(e, row.id), row); }
  async putRows(e: string, rows: SyncRow[]) {
    for (const row of rows) this.rows.set(this.k(e, row.id), row);
  }
  async applyPageChanges(
    upserts: { entity: string; row: SyncRow }[],
    deletions: { entity: string; id: string }[],
  ) {
    const nextRows = new Map(this.rows);
    for (const { entity, id } of deletions) nextRows.delete(this.k(entity, id));
    for (const { entity, row } of upserts) nextRows.set(this.k(entity, row.id), row);
    this.rows = nextRows;
  }
  async clearLocalData() {
    this.rows.clear();
    this.outbox = [];
    this.meta.clear();
  }
  async deleteRow(e: string, id: string) { this.rows.delete(this.k(e, id)); }
  async listRows(e: string) { return [...this.rows].filter(([k]) => k.startsWith(e + ':')).map(([, v]) => v); }
  async outboxAdd(m: Mutation) { this.outbox.push(m); }
  async outboxAll() { return [...this.outbox]; }
  async outboxRemove(ids: string[]) { this.outbox = this.outbox.filter((m) => !ids.includes(m.id)); }
  async metaGet(k: string) { return this.meta.get(k); }
  async metaSet(k: string, v: string) { this.meta.set(k, v); }
  async resetForResync(cursor: number, resyncId: string) {
    this.rows.clear();
    this.meta.set('cursor', String(cursor));
    this.meta.set('initialSyncInProgress', 'true');
    this.meta.set('initialSyncCompleted', 'false');
    this.meta.set('resyncAck', resyncId);
  }
}
