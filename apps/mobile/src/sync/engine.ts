import { useCallback, useEffect, useRef, useState } from 'react';
import type { SyncRow } from '@simplecrm/shared';
import { HttpTransport, SyncEngine, type SyncProgress, type SyncStatus } from '@simplecrm/sync';
import { BASE, endSession, getToken, type Sess } from '../app/session';
import { SqliteAdapter } from './sqlite-adapter';

/** One SQLite file per user + tenant, so two accounts on one phone never mix. */
const dbName = (u: Sess['user']) => `crm-${u.tenantId}-${u.id}`;

/** Sign-out and remote wipe: destroys this user's local copy, outbox included. */
export const destroyLocalData = (u: Sess['user']) => SqliteAdapter.destroy(dbName(u));

/** The entities the mobile screens read. Pulled rows for anything else stay in SQLite, unread. */
const TRACKED = ['leads', 'tasks', 'notes', 'messages'] as const;

/**
 * M3 (mobile) · One engine per signed-in user, with the local SQLite store behind it.
 * Features never construct a SyncEngine; they call this hook and the helpers it returns.
 */
export function useSyncEngine(sess: Sess) {
  const engine = useRef<SyncEngine | null>(null);
  const store = useRef<SqliteAdapter | null>(null);
  const sessRef = useRef(sess); sessRef.current = sess;
  const [status, setStatus] = useState<{ s: SyncStatus; p: number }>({ s: 'idle', p: 0 });
  const [progress, setProgress] = useState<SyncProgress | null>(null);
  const [rows, setRows] = useState<Record<string, SyncRow[]>>({});
  const [ready, setReady] = useState(false);

  const reload = useCallback(async (entity: string) => {
    const all = await store.current!.listRows(entity);
    setRows((prev) => ({ ...prev, [entity]: all.filter((r) => !r.deletedAt) }));
  }, []);

  const reloadAll = useCallback(async () => { for (const e of TRACKED) await reload(e); }, [reload]);

  useEffect(() => {
    let live = true;
    setProgress(null);
    (async () => {
      const adapter = await SqliteAdapter.open(dbName(sess.user));
      if (!live) return;
      store.current = adapter;
      // C2: getToken refreshes before expiry and rotates the refresh token, as on the web.
      const transport = new HttpTransport(BASE, getToken);
      engine.current = new SyncEngine(adapter, transport, sessRef.current.deviceId, {
        onStatus: (s, p) => {
          setStatus({ s, p });
          if (s === 'syncing') setProgress(null);
        },
        onProgress: (progress) => {
          if (live) setProgress(progress);
        },
        onChange: () => void reloadAll(),
        // A9: the account was deactivated with a wipe. App.tsx signs out and destroys the database.
        onWipe: () => { setRows({}); endSession({ wipe: true, why: 'disabled' }); },
      });
      await reloadAll();
      setReady(true);
      void engine.current.sync().catch(() => undefined);
    })();
    return () => { live = false; };
  }, [sess.user.id, sess.user.tenantId, reloadAll]);

  return {
    ready,
    status,
    progress,
    rowsOf: <T extends SyncRow>(entity: string) => (rows[entity] ?? []) as T[],
    sync: () => engine.current?.sync().catch(() => undefined),
    create: (entity: string, data: Record<string, unknown>) => engine.current!.create(entity, data),
    mutate: (entity: string, id: string, patch: Record<string, unknown>) => engine.current!.mutate(entity, id, patch),
  };
}

export type Sync = ReturnType<typeof useSyncEngine>;
