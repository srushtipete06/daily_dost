import 'react-native-get-random-values';
import * as SecureStore from 'expo-secure-store';
import * as SQLite from 'expo-sqlite';

/**
 * C3 · SQLCipher for the local database.
 *
 * Each signed-in user's database gets its own random 256-bit key, kept in the Android Keystore /
 * iOS Keychain through SecureStore (this device only, readable only after first unlock). The file
 * on disk is encrypted, so pulling it off the phone gives nothing readable without that key.
 * Deleting the key on sign-out or remote wipe makes any copy left behind unreadable for good.
 */
const KEY_OPTS: SecureStore.SecureStoreOptions = { keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY };

/** SecureStore keys allow letters, digits, '.', '-' and '_'. */
const keyName = (name: string) => `dailydost.dbkey.${name.replace(/[^A-Za-z0-9._-]/g, '_')}`;
export const encryptedFile = (name: string) => `${name}.enc.db`;
export const plainFile = (name: string) => `${name}.db`;

const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
/** A raw key in SQLCipher's blob form, so no passphrase derivation runs on every open. */
export const keyPragma = (keyHex: string) => {
  if (!/^[0-9a-f]{64}$/.test(keyHex)) throw new Error('bad database key');
  return `"x'${keyHex}'"`;
};

async function getOrCreateKey(name: string): Promise<string> {
  const existing = await SecureStore.getItemAsync(keyName(name), KEY_OPTS);
  if (existing) return existing;
  const key = hex(crypto.getRandomValues(new Uint8Array(32)));
  await SecureStore.setItemAsync(keyName(name), key, KEY_OPTS);
  return key;
}

/**
 * Before C3 the database was a plain file. If one is there with tables in it, copy it into the
 * encrypted file with `sqlcipher_export`, then delete the plain one. Safe to run again after a crash:
 * the plain file is only deleted once the copy is complete.
 */
async function migratePlain(name: string, keyHex: string) {
  const plain = await SQLite.openDatabaseAsync(plainFile(name));
  try {
    const tables = (await plain.getFirstAsync<{ n: number }>("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table'"))?.n ?? 0;
    if (tables > 0) {
      const target = plain.databasePath.replace(/[^/\\]+$/, encryptedFile(name)).replace(/'/g, "''");
      const version = (await plain.getFirstAsync<{ user_version: number }>('PRAGMA user_version'))?.user_version ?? 0;
      await plain.execAsync(`
        ATTACH DATABASE '${target}' AS enc KEY ${keyPragma(keyHex)};
        SELECT sqlcipher_export('enc');
        PRAGMA enc.user_version = ${Number(version)};
        DETACH DATABASE enc;
      `);
    }
  } finally {
    await plain.closeAsync().catch(() => undefined);
  }
  await SQLite.deleteDatabaseAsync(plainFile(name)).catch(() => undefined);
}

const MIGRATED = (name: string) => `${keyName(name)}.migrated`;

/** Opens the user's encrypted database, moving an old plain one into it the first time. */
export async function openEncrypted(name: string): Promise<SQLite.SQLiteDatabase> {
  const keyHex = await getOrCreateKey(name);
  if ((await SecureStore.getItemAsync(MIGRATED(name), KEY_OPTS)) !== '1') {
    await migratePlain(name, keyHex);
    await SecureStore.setItemAsync(MIGRATED(name), '1', KEY_OPTS);
  }
  const db = await SQLite.openDatabaseAsync(encryptedFile(name));
  // The key must be the very first statement on the connection.
  await db.execAsync(`PRAGMA key = ${keyPragma(keyHex)};`);
  // Fails here, not later, if the key is wrong or this build lacks SQLCipher.
  await db.getFirstAsync('SELECT count(*) FROM sqlite_master');
  return db;
}

/** Sign-out and remote wipe: delete both files and the key, so no copy can ever be opened again. */
export async function destroyEncrypted(name: string) {
  for (const file of [encryptedFile(name), plainFile(name)]) await SQLite.deleteDatabaseAsync(file).catch(() => undefined);
  await SecureStore.deleteItemAsync(keyName(name), KEY_OPTS).catch(() => undefined);
  await SecureStore.deleteItemAsync(MIGRATED(name), KEY_OPTS).catch(() => undefined);
}
