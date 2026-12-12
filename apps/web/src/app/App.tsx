import { useEffect, useState } from 'react';
import { HashRouter } from 'react-router-dom';
import { Login } from '../features/auth/Login';
import { startEngine, wipeLocal } from '../sync/store';
import { loadSession, logout, WIPE_EVENT, type Session } from './session';
import { SessionProvider } from './session-context';
import { SettingsProvider } from './settings-context';
import { Shell } from './Shell';

/**
 * Session gate. Everything below it can assume a session, which is why features call
 * useSession() instead of taking it as a prop.
 */
export function App() {
  const [session, setSession] = useState<Session | null>(() => loadSession());
  useEffect(() => { if (session) startEngine(session); }, [session]);
  // A9: the sync pull's `wipe` is handled by the engine (store.ts onWipe); this covers the refresh
  // path, which is all a deactivated device has left once its access token expires.
  useEffect(() => {
    const onWipe = async () => { logout(); await wipeLocal(); setSession(null); };
    window.addEventListener(WIPE_EVENT, onWipe);
    return () => window.removeEventListener(WIPE_EVENT, onWipe);
  }, []);

  if (!session) return <Login onDone={setSession} />;
  return (
    <SessionProvider value={session}>
      <SettingsProvider>
        <HashRouter>
          <Shell onLogout={async () => { logout(); await wipeLocal(); setSession(null); }} />
        </HashRouter>
      </SettingsProvider>
    </SessionProvider>
  );
}
