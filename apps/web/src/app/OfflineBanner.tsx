import { useEffect, useState } from 'react';
import { engine, useSyncState } from '../sync/store';
import { humanLeft, loadSession, offlineState, SESSION_EVENT, type OfflineState } from './session';

/** B3 · The offline window, re-read every minute and whenever the session changes. */
export function useOfflineState(): OfflineState {
  const [st, setSt] = useState(() => offlineState(loadSession()));
  useEffect(() => {
    const update = () => setSt(offlineState(loadSession()));
    const t = setInterval(update, 60_000);
    window.addEventListener(SESSION_EVENT, update);
    return () => { clearInterval(t); window.removeEventListener(SESSION_EVENT, update); };
  }, []);
  return st;
}

/**
 * B3 · Says, before it matters, how long this computer may stay offline; and once that has run
 * out, why nothing new can be saved and what to do. Silent while online and inside the window.
 */
export function OfflineBanner() {
  const st = useOfflineState();
  const sync = useSyncState();
  const [trying, setTrying] = useState(false);

  if (st.expired) {
    return (
      <div className="note warn" role="alert">
        <strong>Connect to the internet to keep working.</strong>{' '}
        This computer has been offline for more than {st.days} days, the limit your workspace sets, so new changes
        can't be saved right now. {sync.pending > 0 ? `Your ${sync.pending} unsynced change${sync.pending === 1 ? ' is' : 's are'} kept and will sync. ` : ''}
        Once you're online this clears by itself, or{' '}
        <button className="btn" disabled={trying} onClick={async () => {
          setTrying(true);
          await engine?.sync().catch(() => undefined);
          setTrying(false);
        }}>{trying ? 'Trying…' : 'try now'}</button>
      </div>
    );
  }
  if (st.warn && sync.status !== 'idle' && sync.status !== 'syncing') {
    return (
      <div className="note" role="status">
        You're offline. Connect within {humanLeft(st.msLeft)}, or this computer will stop saving new changes until you do.
      </div>
    );
  }
  return null;
}
