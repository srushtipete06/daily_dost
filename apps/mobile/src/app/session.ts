import * as SecureStore from 'expo-secure-store';
import 'react-native-get-random-values';
import type { Role } from '@simplecrm/shared';

// Android emulator reaches the host at 10.0.2.2
export const BASE = process.env.EXPO_PUBLIC_API_URL ?? 'http://localhost:3000';
const KEY = 'session';
const DEVICE_KEY = 'deviceId';

/**
 * C2 · What survives a restart, in SecureStore (Keychain / Keystore). The access token is not in
 * here: it lives in memory only (see `memory` below), so a backup or a rooted copy of the
 * keystore yields at most a refresh token, which is single-use and revoked on reuse.
 */
export interface Sess {
  refreshToken: string;
  deviceId: string;
  /** ms epoch. Past this, the app will not open until a refresh succeeds (tenant policy). */
  offlineUntil: number;
  user: { id: string; name: string; email: string; role: Role; tenantId: string };
}

export async function deviceId(): Promise<string> {
  let id = await SecureStore.getItemAsync(DEVICE_KEY);
  if (!id) {
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
    id = `mobile-${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
    await SecureStore.setItemAsync(DEVICE_KEY, id);
  }
  return id;
}

/** The login / refresh / invite-accept response (`Session` in docs/openapi.yaml). */
interface TokenPair {
  accessToken: string; refreshToken: string; expiresIn: number; offlineSessionDays: number;
  user: Sess['user'];
}

let memory: { accessToken: string; expiresAt: number } | null = null;
let refreshing: Promise<string> | null = null;

// ------------------------------------------------------------------ session end

export type EndReason = { wipe: boolean; why: 'signed_out' | 'rejected' | 'disabled' };
const endListeners = new Set<(r: EndReason) => void>();
/** App.tsx listens: it clears the session and, on `wipe`, destroys the local database. */
export function onSessionEnded(fn: (r: EndReason) => void) { endListeners.add(fn); return () => { endListeners.delete(fn); }; }
export function endSession(r: EndReason) {
  memory = null;
  endListeners.forEach((fn) => fn(r));
}

// ------------------------------------------------------------------ storage

export const readSession = async (): Promise<Sess | null> => {
  const raw = await SecureStore.getItemAsync(KEY);
  if (!raw) return null;
  const session = JSON.parse(raw) as Partial<Sess> & { accessToken?: string };
  if (!session.refreshToken || !session.user) return null;
  const storedDeviceId = session.deviceId ?? await deviceId();
  const migrated: Sess = {
    refreshToken: session.refreshToken,
    deviceId: storedDeviceId,
    offlineUntil: session.offlineUntil ?? 0,
    user: session.user,
  };
  if (session.deviceId !== storedDeviceId || session.offlineUntil === undefined) {
    await writeSession(migrated);
  }
  return migrated;
};
export const writeSession = (s: Sess) => SecureStore.setItemAsync(KEY, JSON.stringify(s));
export const clearSession = async () => { memory = null; await SecureStore.deleteItemAsync(KEY); };

/** Past its offline window, a session must reach the server before the app opens. */
export const offlineExpired = (s: Sess, now = Date.now()) => s.offlineUntil <= now;

function adopt(r: TokenPair, id: string): Sess {
  memory = { accessToken: r.accessToken, expiresAt: Date.now() + r.expiresIn * 1000 };
  return { refreshToken: r.refreshToken, deviceId: id, user: r.user, offlineUntil: Date.now() + r.offlineSessionDays * 86_400_000 };
}

export async function login(tenant: string, email: string, password: string): Promise<Sess> {
  const id = (await readSession())?.deviceId ?? await deviceId();
  const s = adopt(await post('/v1/auth/login', { tenant, email, password, deviceId: id }) as TokenPair, id);
  await writeSession(s);
  return s;
}

// ------------------------------------------------------------------ network

export async function post(path: string, body: unknown) {
  const r = await fetch(BASE + path, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  if (!r.ok) throw new Error(r.status === 401 ? 'Invalid credentials' : 'Request failed');
  return r.json();
}

/** Thrown when the server could not be reached. Distinct from the session having ended. */
export class OfflineError extends Error { code = 'OFFLINE' as const; }
/** Thrown when the session is over (401 on refresh): the caller should already be signed out. */
export class SessionEndedError extends Error { code = 'AUTH' as const; }

/**
 * C2 · Returns a usable access token, as apps/web/src/app/session.ts does: refreshed 60 s before
 * it expires, one refresh in flight at a time however many callers ask, and the session ended on
 * a 401. Offline with a token still in memory, the stale token is returned and the request fails
 * on its own; offline with none, OfflineError.
 *
 * Rotation: the refresh token is single-use. The new one is written to SecureStore before the
 * new access token is handed out, so a crash after this point cannot leave the old one behind.
 */
export async function getToken(): Promise<string> {
  if (memory && memory.expiresAt - Date.now() > 60_000) return memory.accessToken;
  refreshing ??= (async () => {
    try {
      const s = await readSession();
      if (!s) throw new SessionEndedError('no session');
      let res: Response;
      try {
        res = await fetch(`${BASE}/v1/auth/refresh`, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ refreshToken: s.refreshToken, deviceId: s.deviceId }),
        });
      } catch {
        if (memory) return memory.accessToken;
        throw new OfflineError('offline');
      }
      if (res.status === 401) {
        // A9: a deactivated account says whether this phone must also destroy its data.
        const body = (await res.json().catch(() => ({}))) as { error?: string; wipe?: boolean };
        await clearSession();
        endSession({ wipe: !!body.wipe, why: body.error === 'user_disabled' ? 'disabled' : 'rejected' });
        throw new SessionEndedError('session ended');
      }
      if (!res.ok) {
        if (memory) return memory.accessToken;
        throw new OfflineError(`refresh failed (${res.status})`);
      }
      const next = adopt(await res.json() as TokenPair, s.deviceId);
      await writeSession(next);
      return memory!.accessToken;
    } finally { refreshing = null; }
  })();
  return refreshing;
}

/** Forces a refresh now (used at launch when the offline window has passed). */
export async function refreshNow(): Promise<string> {
  memory = null;
  return getToken();
}
