import * as SQLite from 'expo-sqlite';
import type { Mutation, SyncRow } from '@simplecrm/shared';
import type { StorageAdapter } from '@simplecrm/sync';

/**
 * SQLite StorageAdapter for mobile. Rows are stored as JSON per (entity,id): simple and fast enough
 * for tens of thousands of rows; promote hot fields to indexed columns in M4 if needed.
 * Production: open with SQLCipher (expo-sqlite `useSQLCipher` config plugin) and keep the key in SecureStore.
 */
export class SqliteAdapter implements StorageAdapter {
  private constructor(private db: SQLite.SQLiteDatabase) {}

  static async open(name: string) {
    const db = await SQLite.openDatabaseAsync(`${name}.db`);
    await db.execAsync(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS rows (entity TEXT NOT NULL, id TEXT NOT NULL, json TEXT NOT NULL, PRIMARY KEY (entity, id));
      CREATE TABLE IF NOT EXISTS outbox (id TEXT PRIMARY KEY, json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    `);
    return new SqliteAdapter(db);
  }

  /**
   * A9/C2 · Sign-out and remote wipe. Empties the tables first, so the data is gone even if the
   * file cannot be deleted because another connection still holds it, then deletes the file.
   */
  static async destroy(name: string) {
    const db = await SQLite.openDatabaseAsync(`${name}.db`);
    try { await db.execAsync('DELETE FROM rows; DELETE FROM outbox; DELETE FROM meta;'); } catch { /* tables never created */ }
    await db.closeAsync().catch(() => undefined);
    await SQLite.deleteDatabaseAsync(`${name}.db`).catch(() => undefined);
  }

  async getRow(e: string, id: string) {
    const r = await this.db.getFirstAsync<{ json: string }>('SELECT json FROM rows WHERE entity=? AND id=?', e, id);
    return r ? (JSON.parse(r.json) as SyncRow) : undefined;
  }
  async putRow(e: string, row: SyncRow) {
    await this.db.runAsync('INSERT OR REPLACE INTO rows(entity,id,json) VALUES(?,?,?)', e, row.id, JSON.stringify(row));
  }
  async putRows(e: string, rows: SyncRow[]) {
    if (!rows.length) return;
    await this.db.withExclusiveTransactionAsync(async (transaction) => {
      for (const row of rows) {
        await transaction.runAsync(
          'INSERT OR REPLACE INTO rows(entity,id,json) VALUES(?,?,?)',
          e,
          row.id,
          JSON.stringify(row),
        );
      }
    });
  }
  async applyPageChanges(
    upserts: { entity: string; row: SyncRow }[],
    deletions: { entity: string; id: string }[],
  ) {
    if (!upserts.length && !deletions.length) return;
    await this.db.withExclusiveTransactionAsync(async (transaction) => {
      for (const { entity, id } of deletions) {
        await transaction.runAsync('DELETE FROM rows WHERE entity=? AND id=?', entity, id);
      }
      for (const { entity, row } of upserts) {
        await transaction.runAsync(
          'INSERT OR REPLACE INTO rows(entity,id,json) VALUES(?,?,?)',
          entity,
          row.id,
          JSON.stringify(row),
        );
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
  async outboxAdd(m: Mutation) { await this.db.runAsync('INSERT OR REPLACE INTO outbox(id,json) VALUES(?,?)', m.id, JSON.stringify(m)); }
  async outboxAll() {
    return (await this.db.getAllAsync<{ json: string }>('SELECT json FROM outbox ORDER BY id')).map((r) => JSON.parse(r.json) as Mutation);
  }
  async outboxRemove(ids: string[]) {
    for (const id of ids) await this.db.runAsync('DELETE FROM outbox WHERE id=?', id);
  }
  async metaGet(k: string) { return (await this.db.getFirstAsync<{ value: string }>('SELECT value FROM meta WHERE key=?', k))?.value; }
  async metaSet(k: string, v: string) { await this.db.runAsync('INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)', k, v); }
}
