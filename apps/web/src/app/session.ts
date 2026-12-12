const BASE: string = import.meta.env.VITE_API_URL ?? 'http://localhost:3000';
const KEY = 'simplecrm.session';

export interface Session {
  accessToken: string; refreshToken: string; expiresAt: number; offlineUntil: number;
  deviceId: string;
  user: { id: string; name: string; email: string; role: import('@simplecrm/shared').Role; tenantId: string };
}

export function loadSession(): Session | null {
  try { const s = JSON.parse(localStorage.getItem(KEY) ?? 'null') as Session | null;
    return s && s.offlineUntil > Date.now() ? s : null; } catch { return null; }
}
const save = (s: Session | null) => (s ? localStorage.setItem(KEY, JSON.stringify(s)) : localStorage.removeItem(KEY));
export const deviceId = () => {
  let d = localStorage.getItem('simplecrm.device');
  if (!d) { d = 'web-' + crypto.randomUUID(); localStorage.setItem('simplecrm.device', d); }
  return d;
};

function toSession(r: any): Session {
  return {
    accessToken: r.accessToken, refreshToken: r.refreshToken, expiresAt: Date.now() + r.expiresIn * 1000,
    offlineUntil: Date.now() + r.offlineSessionDays * 86_400_000, deviceId: deviceId(), user: r.user,
  };
}

export async function login(tenant: string, email: string, password: string): Promise<Session> {
  const res = await fetch(`${BASE}/v1/auth/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ tenant, email, password, deviceId: deviceId() }),
  });
  if (!res.ok) throw new Error(res.status === 401 ? 'Invalid credentials' : 'Login failed');
  const s = toSession(await res.json());
  save(s);
  return s;
}

export function logout() { save(null); }

/** A9 · Fired when the server orders this device to destroy its local data. */
export const WIPE_EVENT = 'simplecrm:wipe';

let refreshing: Promise<string> | null = null;
/** Returns a valid access token; refreshes when near expiry. Offline => returns the stale token (sync will just fail). */
export async function getToken(): Promise<string> {
  const s = loadSession();
  if (!s) throw Object.assign(new Error('no session'), { code: 'AUTH' });
  if (s.expiresAt - Date.now() > 60_000) return s.accessToken;
  refreshing ??= (async () => {
    try {
      const res = await fetch(`${BASE}/v1/auth/refresh`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ refreshToken: s.refreshToken, deviceId: s.deviceId }),
      });
      if (res.status === 401) {
        // A9: a deactivated account with a remote wipe pending says so here once its access token
        // has expired; App.tsx destroys the local copy when it hears this.
        const body = await res.json().catch(() => ({}));
        logout();
        if ((body as { wipe?: boolean }).wipe) window.dispatchEvent(new Event(WIPE_EVENT));
        throw Object.assign(new Error('session ended'), { code: 'AUTH' });
      }
      if (!res.ok) throw new Error('refresh failed');
      const next = toSession(await res.json());
      save(next);
      return next.accessToken;
    } finally { refreshing = null; }
  })();
  return refreshing;
}

export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(BASE + path, {
    ...init, headers: { 'content-type': 'application/json', authorization: `Bearer ${await getToken()}`, ...(init?.headers ?? {}) },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((body as any).error ?? `HTTP ${res.status}`);
  return body as T;
}
export const API_BASE = BASE;
