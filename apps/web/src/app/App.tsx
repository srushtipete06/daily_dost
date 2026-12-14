import { useEffect, useState } from 'react';
import { HashRouter } from 'react-router-dom';
import { Login } from '../features/auth/Login';
import { pauseEngine, startEngine, wipeLocal } from '../sync/store';
import { loadSession, logout, SESSION_EVENT, WIPE_EVENT, type Session } from './session';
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

  // B3: the server ended the session (a 401 on refresh). Back to sign-in, but this person's
  // local database stays: if they sign in again, their unsynced changes go up. Signing in as
  // someone else opens a different database (one per user), so nothing mixes.
  const [ended, setEnded] = useState(false);
  useEffect(() => {
    const onChange = () => {
      if (!loadSession()) { pauseEngine(); setSession((cur) => { if (cur) setEnded(true); return null; }); }
    };
    window.addEventListener(SESSION_EVENT, onChange);
    return () => window.removeEventListener(SESSION_EVENT, onChange);
  }, []);

  if (!session) {
    return <Login notice={ended ? 'Your session ended. Sign in again — changes saved on this computer are kept and will sync.' : undefined}
      onDone={(s) => { setEnded(false); setSession(s); }} />;
  }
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
