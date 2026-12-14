const BASE: string = import.meta.env.VITE_API_URL ?? 'http://localhost:3000';
const KEY = 'simplecrm.session';
const DAY = 86_400_000;

/**
 * What survives a reload, in localStorage. B3 token review: the access token is not in here — it
 * lives in memory only (`memory` below), so a stolen copy of storage yields at most the refresh
 * token, which is single-use, revoked on reuse, and revocable per device (A10). See
 * docs/06-task-split-3-devs.md, B3, for the rest of the review.
 */
export interface Session {
  refreshToken: string;
  /** ms epoch. Past this the session must reach the server before anything new is saved. */
  offlineUntil: number;
  /** The tenant's window, for telling the user how long it is. */
  offlineDays: number;
  deviceId: string;
  user: { id: string; name: string; email: string; role: import('@simplecrm/shared').Role; tenantId: string };
}

let memory: { accessToken: string; expiresAt: number } | null = null;

// ------------------------------------------------------------------ change notifications

/** Fired whenever the stored session changes: sign-in, refresh, sign-out, or the server ending it. */
export const SESSION_EVENT = 'simplecrm:session';
/** A9 · Fired when the server orders this device to destroy its local data. */
export const WIPE_EVENT = 'simplecrm:wipe';
const announce = () => window.dispatchEvent(new Event(SESSION_EVENT));

// ------------------------------------------------------------------ storage

/**
 * The stored session, even when its offline window has run out: B3 keeps it, so the person is
 * told what happened and their unsynced changes stay put, instead of landing on a blank login.
 */
export function loadSession(): Session | null {
  try {
    const s = JSON.parse(localStorage.getItem(KEY) ?? 'null') as (Session & { accessToken?: string }) | null;
    if (!s?.refreshToken || !s.user) return null;
    if (s.accessToken) save(strip(s)); // written before B3: drop the stored access token
    return strip(s);
  } catch { return null; }
}
const strip = (s: Session & { accessToken?: string; expiresAt?: number }): Session => ({
  refreshToken: s.refreshToken, offlineUntil: s.offlineUntil, offlineDays: s.offlineDays ?? 14,
  deviceId: s.deviceId, user: s.user,
});
const save = (s: Session | null) => (s ? localStorage.setItem(KEY, JSON.stringify(s)) : localStorage.removeItem(KEY));

export const deviceId = () => {
  let d = localStorage.getItem('simplecrm.device');
  if (!d) { d = 'web-' + crypto.randomUUID(); localStorage.setItem('simplecrm.device', d); }
  return d;
};

function adopt(r: any): Session {
  memory = { accessToken: r.accessToken, expiresAt: Date.now() + r.expiresIn * 1000 };
  return {
    refreshToken: r.refreshToken, offlineUntil: Date.now() + r.offlineSessionDays * DAY,
    offlineDays: r.offlineSessionDays, deviceId: deviceId(), user: r.user,
  };
}

// ------------------------------------------------------------------ the offline window

export interface OfflineState {
  /** Past the window: nothing new may be saved until the server has been reached. */
  expired: boolean;
  /** Inside the last stretch of the window: time to warn. */
  warn: boolean;
  msLeft: number;
  days: number;
}
export const WARN_MS = 3 * DAY;

export function offlineState(s: Session | null, now = Date.now()): OfflineState {
  const msLeft = s ? s.offlineUntil - now : 0;
  return { expired: !!s && msLeft <= 0, warn: !!s && msLeft > 0 && msLeft <= WARN_MS, msLeft, days: s?.offlineDays ?? 14 };
}

/** "2 days", "5 hours", "under an hour". */
export function humanLeft(ms: number) {
  if (ms >= DAY) { const d = Math.floor(ms / DAY); return `${d} day${d === 1 ? '' : 's'}`; }
  if (ms >= 3_600_000) { const h = Math.floor(ms / 3_600_000); return `${h} hour${h === 1 ? '' : 's'}`; }
  return 'under an hour';
}

/** B3 · The reason the sync engine gives when it refuses a write, or null. */
export function writeRefusal(now = Date.now()): string | null {
  const st = offlineState(loadSession(), now);
  return st.expired
    ? `This computer has been offline for more than ${st.days} days, so it can't save new changes. Connect to the internet to continue — changes you already made are kept and will sync.`
    : null;
}

// ------------------------------------------------------------------ network

export async function login(tenant: string, email: string, password: string): Promise<Session> {
  const res = await fetch(`${BASE}/v1/auth/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ tenant, email, password, deviceId: deviceId() }),
  });
  if (!res.ok) throw new Error(res.status === 401 ? 'Invalid credentials' : 'Login failed');
  const s = adopt(await res.json());
  save(s);
  announce();
  return s;
}

export function logout() { memory = null; save(null); announce(); }

let refreshing: Promise<string> | null = null;
/**
 * Returns a valid access token, refreshing when it is near expiry or not in memory (after a
 * reload). A successful refresh is an online sign-in: it restarts the offline window (A10 does the
 * same on the server). Offline with a token in memory, the stale token is returned and the request
 * fails on its own.
 */
export async function getToken(): Promise<string> {
  const s = loadSession();
  if (!s) throw Object.assign(new Error('no session'), { code: 'AUTH' });
  if (memory && memory.expiresAt - Date.now() > 60_000) return memory.accessToken;
  refreshing ??= (async () => {
    try {
      let res: Response;
      try {
        res = await fetch(`${BASE}/v1/auth/refresh`, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ refreshToken: s.refreshToken, deviceId: s.deviceId }),
        });
      } catch (e) {
        if (memory) return memory.accessToken;
        throw e;
      }
      if (res.status === 401) {
        // A9: a deactivated account with a remote wipe pending says so here once its access token
        // has expired; App.tsx destroys the local copy when it hears this. Otherwise the session
        // simply ended (revoked, expired, a password reset): App.tsx asks for a sign-in and keeps
        // this person's local data, so their unsynced changes go up afterwards.
        const body = await res.json().catch(() => ({}));
        logout();
        if ((body as { wipe?: boolean }).wipe) window.dispatchEvent(new Event(WIPE_EVENT));
        throw Object.assign(new Error('session ended'), { code: 'AUTH' });
      }
      if (!res.ok) {
        if (memory) return memory.accessToken;
        throw new Error('refresh failed');
      }
      const next = adopt(await res.json());
      save(next);
      announce();
      return memory!.accessToken;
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
