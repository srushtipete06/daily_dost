import * as SQLite from 'expo-sqlite';
import type { Mutation, SyncRow } from '@simplecrm/shared';
import type { StorageAdapter } from '@simplecrm/sync';
import { destroyEncrypted, openEncrypted } from './db-crypto';

/** The lead a note, message or task hangs off, kept in its own indexed column (C9). */
const parentOf = (row: SyncRow) => (typeof row.leadId === 'string' ? row.leadId : null);

const UPSERT = 'INSERT OR REPLACE INTO rows(entity,id,json,parent) VALUES(?,?,?,?)';

/**
 * SQLite StorageAdapter for mobile. Rows are stored as JSON per (entity,id), plus a `parent` column
 * so a lead's own notes, tasks and messages are one indexed lookup instead of a scan (C9).
 * Bulk writes reuse one prepared statement inside one transaction: 50 k rows is one fsync, not 50 k.
 * C3 · The file is SQLCipher-encrypted with a per-user key from the keychain; see db-crypto.ts.
 */
export class SqliteAdapter implements StorageAdapter {
  private constructor(private db: SQLite.SQLiteDatabase) {}

  static async open(name: string) {
    const db = await openEncrypted(name);
    await db.execAsync(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      CREATE TABLE IF NOT EXISTS rows (entity TEXT NOT NULL, id TEXT NOT NULL, json TEXT NOT NULL, parent TEXT, PRIMARY KEY (entity, id));
      CREATE TABLE IF NOT EXISTS outbox (id TEXT PRIMARY KEY, json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    `);
    await SqliteAdapter.migrate(db);
    return new SqliteAdapter(db);
  }

  /** C9 · Databases made before the `parent` column get it, filled from the stored JSON, once. */
  private static async migrate(db: SQLite.SQLiteDatabase) {
    const v = (await db.getFirstAsync<{ user_version: number }>('PRAGMA user_version'))?.user_version ?? 0;
    if (v >= 1) return;
    const cols = await db.getAllAsync<{ name: string }>('PRAGMA table_info(rows)');
    await db.withExclusiveTransactionAsync(async (tx) => {
      if (!cols.some((c) => c.name === 'parent')) await tx.execAsync('ALTER TABLE rows ADD COLUMN parent TEXT');
      await tx.execAsync(`
        UPDATE rows SET parent = json_extract(json, '$.leadId') WHERE parent IS NULL AND json_type(json, '$.leadId') = 'text';
        CREATE INDEX IF NOT EXISTS rows_entity_parent ON rows(entity, parent) WHERE parent IS NOT NULL;
        PRAGMA user_version = 1;
      `);
    });
  }

  /**
   * A9/C2 · Sign-out and remote wipe. Empties the tables first, so the data is gone even if the
   * file cannot be deleted because another connection still holds it, then deletes the file.
   */
  static async destroy(name: string) {
    try {
      const db = await openEncrypted(name);
      try { await db.execAsync('DELETE FROM rows; DELETE FROM outbox; DELETE FROM meta;'); } catch { /* tables never created */ }
      await db.closeAsync().catch(() => undefined);
    } catch { /* no key or no file: nothing readable to empty */ }
    // C3 · Deleting the key as well means any copy of the file that survives stays unreadable.
    await destroyEncrypted(name);
  }

  async getRow(e: string, id: string) {
    const r = await this.db.getFirstAsync<{ json: string }>('SELECT json FROM rows WHERE entity=? AND id=?', e, id);
    return r ? (JSON.parse(r.json) as SyncRow) : undefined;
  }
  async putRow(e: string, row: SyncRow) {
    await this.db.runAsync(UPSERT, e, row.id, JSON.stringify(row), parentOf(row));
  }
  async putRows(e: string, rows: SyncRow[]) {
    if (!rows.length) return;
    await this.db.withExclusiveTransactionAsync(async (transaction) => {
      const upsert = await transaction.prepareAsync(UPSERT);
      try {
        for (const row of rows) await upsert.executeAsync(e, row.id, JSON.stringify(row), parentOf(row));
      } finally { await upsert.finalizeAsync(); }
    });
  }
  async applyPageChanges(
    upserts: { entity: string; row: SyncRow }[],
    deletions: { entity: string; id: string }[],
  ) {
    if (!upserts.length && !deletions.length) return;
    await this.db.withExclusiveTransactionAsync(async (transaction) => {
      const del = await transaction.prepareAsync('DELETE FROM rows WHERE entity=? AND id=?');
      const upsert = await transaction.prepareAsync(UPSERT);
      try {
        for (const { entity, id } of deletions) await del.executeAsync(entity, id);
        for (const { entity, row } of upserts) await upsert.executeAsync(entity, row.id, JSON.stringify(row), parentOf(row));
      } finally {
        await del.finalizeAsync();
        await upsert.finalizeAsync();
      }
    });
  }
  async clearLocalData() {
    await this.db.withExclusiveTransactionAsync(async (transaction) => {
      await transaction.runAsync('DELETE FROM rows');
      await transaction.runAsync('DELETE FROM outbox');
      await transaction.runAsync('DELETE FROM meta');
    });
  }
  async deleteRow(e: string, id: string) { await this.db.runAsync('DELETE FROM rows WHERE entity=? AND id=?', e, id); }
  async listRows(e: string) {
    return (await this.db.getAllAsync<{ json: string }>('SELECT json FROM rows WHERE entity=?', e)).map((r) => JSON.parse(r.json) as SyncRow);
  }
  /** C9 · One lead's notes, tasks or messages, through the (entity, parent) index. */
  async listChildren(e: string, parent: string) {
    return (await this.db.getAllAsync<{ json: string }>('SELECT json FROM rows WHERE entity=? AND parent=?', e, parent))
      .map((r) => JSON.parse(r.json) as SyncRow);
  }
  async outboxAdd(m: Mutation) { await this.db.runAsync('INSERT OR REPLACE INTO outbox(id,json) VALUES(?,?)', m.id, JSON.stringify(m)); }
  async outboxAll() {
    return (await this.db.getAllAsync<{ json: string }>('SELECT json FROM outbox ORDER BY id')).map((r) => JSON.parse(r.json) as Mutation);
  }
  async outboxRemove(ids: string[]) {
    if (!ids.length) return;
    await this.db.withExclusiveTransactionAsync(async (transaction) => {
      const del = await transaction.prepareAsync('DELETE FROM outbox WHERE id=?');
      try { for (const id of ids) await del.executeAsync(id); } finally { await del.finalizeAsync(); }
    });
  }
  async metaGet(k: string) { return (await this.db.getFirstAsync<{ value: string }>('SELECT value FROM meta WHERE key=?', k))?.value; }
  async metaSet(k: string, v: string) { await this.db.runAsync('INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)', k, v); }
  async resetForResync(cursor: number, resyncId: string) {
    await this.db.withExclusiveTransactionAsync(async (transaction) => {
      await transaction.runAsync('DELETE FROM rows');
      await transaction.runAsync('INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)', 'cursor', String(cursor));
      await transaction.runAsync('INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)', 'initialSyncInProgress', 'true');
      await transaction.runAsync('INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)', 'initialSyncCompleted', 'false');
      await transaction.runAsync('INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)', 'resyncAck', resyncId);
    });
  }
}
