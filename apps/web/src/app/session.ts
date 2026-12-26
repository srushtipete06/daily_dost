import { isTauriRuntime } from './tauri-runtime';

const VITE_BASE = import.meta.env.VITE_API_URL;
const BASE: string = VITE_BASE ?? resolveApiBase();
const KEY = 'simplecrm.session';

/**
 * Resolve the API base without a build-time secret. Production serves the app from $APP_DOMAIN
 * and Caddy reverse-proxies /v1/* to the API (deploy/vps/Caddyfile), so the same origin works
 * with no VITE_API_URL baked at build time. Dev runs Vite on a different port than the API, so
 * localhost falls back to :3000.
 */
function resolveApiBase(): string {
  if (typeof window === 'undefined' || !window.location?.origin) return 'http://localhost:3000';
  const { hostname } = window.location;
  if (hostname === 'localhost' || hostname === '127.0.0.1') return 'http://localhost:3000';
  return window.location.origin;
}
const DESKTOP_SESSION_KEY = 'simplecrm.desktop.session';
const DAY = 86_400_000;

/**
 * Web sessions persist in localStorage; desktop sessions keep token-free metadata there and the
 * refresh token in the OS keychain. Access tokens stay in memory in both runtimes.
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
type SessionMetadata = Omit<Session, 'refreshToken'>;
let desktopMode = false;
let desktopSession: Session | null = null;
let storageError: string | null = null;
let storageInitialization: Promise<void> | null = null;

// ------------------------------------------------------------------ change notifications

/** Fired whenever the stored session changes: sign-in, refresh, sign-out, or the server ending it. */
export const SESSION_EVENT = 'simplecrm:session';
/** A9 · Fired when the server orders this device to destroy its local data. */
export const WIPE_EVENT = 'simplecrm:wipe';
export const AUTH_STORAGE_ERROR_EVENT = 'simplecrm:auth-storage-error';
const announce = () => window.dispatchEvent(new Event(SESSION_EVENT));

// ------------------------------------------------------------------ storage

function reportStorageError(error: unknown): void {
  storageError = 'Secure token storage is unavailable. Check OS Keychain access before signing in.';
  console.error('Desktop secure token storage failed', error);
  window.dispatchEvent(new CustomEvent(AUTH_STORAGE_ERROR_EVENT, { detail: storageError }));
}

function clearStorageError(): void {
  if (!storageError) return;
  storageError = null;
  window.dispatchEvent(new CustomEvent(AUTH_STORAGE_ERROR_EVENT, { detail: null }));
}

export function getAuthStorageError(): string | null {
  return storageError;
}

async function keychain<T>(command: string, args?: Record<string, string>): Promise<T> {
  const { invoke } = await import('@tauri-apps/api/core');
  return invoke<T>(command, args);
}

function metadataFromSession(session: Session): SessionMetadata {
  return {
    offlineUntil: session.offlineUntil,
    offlineDays: session.offlineDays,
    deviceId: session.deviceId,
    user: session.user,
  };
}

function isSessionMetadata(value: unknown): value is SessionMetadata {
  if (!value || typeof value !== 'object') return false;
  const metadata = value as Partial<SessionMetadata>;
  return !('refreshToken' in metadata)
    && !('accessToken' in metadata)
    && Number.isFinite(metadata.offlineUntil)
    && Number.isFinite(metadata.offlineDays)
    && typeof metadata.deviceId === 'string'
    && !!metadata.user
    && typeof metadata.user.id === 'string'
    && typeof metadata.user.name === 'string'
    && typeof metadata.user.email === 'string'
    && typeof metadata.user.role === 'string'
    && typeof metadata.user.tenantId === 'string';
}

async function initializeDesktopAuthStorage(): Promise<void> {
  if (!isTauriRuntime()) return;

  desktopMode = true;
  desktopSession = null;
  storageError = null;
  let legacy: (Session & { accessToken?: string }) | null = null;

  try {
    const raw = localStorage.getItem(KEY);
    if (raw) {
      const saved = JSON.parse(raw) as (Session & { accessToken?: string }) | null;
      if (saved?.refreshToken && saved.user) legacy = saved;
    }

    const savedMetadata = JSON.parse(localStorage.getItem(DESKTOP_SESSION_KEY) ?? 'null') as unknown;
    const metadata = isSessionMetadata(savedMetadata)
      ? savedMetadata
      : legacy && isSessionMetadata(metadataFromSession(strip(legacy)))
        ? metadataFromSession(strip(legacy))
        : null;
    if (savedMetadata !== null && !isSessionMetadata(savedMetadata)) {
      localStorage.removeItem(DESKTOP_SESSION_KEY);
      reportStorageError(new Error('Desktop session metadata is invalid or contains a token.'));
    }
    let refreshToken = await keychain<string | null>('get_refresh_token');

    if (!refreshToken && legacy?.refreshToken) {
      await keychain<void>('set_refresh_token', { token: legacy.refreshToken });
      refreshToken = legacy.refreshToken;
    }

    if (refreshToken && metadata) {
      if (!isSessionMetadata(savedMetadata)) {
        localStorage.setItem(DESKTOP_SESSION_KEY, JSON.stringify(metadata));
      }
      localStorage.removeItem(KEY);
      desktopSession = { ...metadata, refreshToken };
      clearStorageError();
    }
    if (refreshToken && !metadata) localStorage.removeItem(KEY);
  } catch (error) {
    desktopSession = null;
    reportStorageError(error);
  }
}

/** Initializes desktop keychain state before the authenticated React shell reads its session. */
export function initializeAuthStorage(): Promise<void> {
  storageInitialization ??= initializeDesktopAuthStorage();
  return storageInitialization;
}

async function persistSession(session: Session | null): Promise<void> {
  if (!desktopMode) {
    save(session);
    return;
  }

  if (!session) {
    desktopSession = null;
    memory = null;
    let failure: unknown;
    for (const key of [KEY, DESKTOP_SESSION_KEY]) {
      try {
        localStorage.removeItem(key);
      } catch (error) {
        failure ??= error;
      }
    }
    try {
      await keychain<void>('delete_refresh_token');
    } catch (error) {
      failure ??= error;
    }
    announce();
    if (failure) {
      reportStorageError(failure);
      throw new Error('Could not securely clear the desktop refresh token.');
    }
    return;
  }

  try {
    await keychain<void>('set_refresh_token', { token: session.refreshToken });
    const metadata = metadataFromSession(session);
    localStorage.setItem(DESKTOP_SESSION_KEY, JSON.stringify(metadata));
    localStorage.removeItem(KEY);
    desktopSession = session;
    clearStorageError();
  } catch (error) {
    desktopSession = null;
    memory = null;
    try {
      await keychain<void>('delete_refresh_token');
    } catch (cleanupError) {
      console.error('Could not clean up a refresh token after a failed desktop sign-in', cleanupError);
    }
    for (const key of [KEY, DESKTOP_SESSION_KEY]) {
      try {
        localStorage.removeItem(key);
      } catch (removeError) {
        console.error('Could not remove failed desktop session metadata', removeError);
      }
    }
    reportStorageError(error);
    throw new Error('Could not securely store the desktop refresh token.');
  }
}

/**
 * The stored session, even when its offline window has run out: B3 keeps it, so the person is
 * told what happened and their unsynced changes stay put, instead of landing on a blank login.
 */
export function loadSession(): Session | null {
  if (desktopMode || isTauriRuntime()) return desktopSession;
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
  if (isTauriRuntime()) await initializeAuthStorage();
  const res = await fetch(`${BASE}/v1/auth/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ tenant, email, password, deviceId: deviceId() }),
  });
  if (!res.ok) throw new Error(res.status === 401 ? 'Invalid credentials' : 'Login failed');
  const s = adopt(await res.json());
  await persistSession(s);
  announce();
  return s;
}

export async function logout(): Promise<void> {
  if (!desktopMode && !isTauriRuntime()) {
    memory = null;
    save(null);
    announce();
    return;
  }
  await initializeAuthStorage();
  memory = null;
  await persistSession(null);
}

let refreshing: Promise<string> | null = null;
/**
 * Returns a valid access token, refreshing when it is near expiry or not in memory (after a
 * reload). A successful refresh is an online sign-in: it restarts the offline window (A10 does the
 * same on the server). Offline with a token in memory, the stale token is returned and the request
 * fails on its own.
 */
export async function getToken(): Promise<string> {
  if (isTauriRuntime()) await initializeAuthStorage();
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
        try {
          await logout();
        } catch (error) {
          console.error('Could not clear the desktop session after the server ended it', error);
        }
        if ((body as { wipe?: boolean }).wipe) window.dispatchEvent(new Event(WIPE_EVENT));
        throw Object.assign(new Error('session ended'), { code: 'AUTH' });
      }
      if (!res.ok) {
        if (memory) return memory.accessToken;
        throw new Error('refresh failed');
      }
      const next = adopt(await res.json());
      await persistSession(next);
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
