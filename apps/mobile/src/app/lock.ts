import * as LocalAuthentication from 'expo-local-authentication';
import * as SecureStore from 'expo-secure-store';

/**
 * C2 · App lock. Everything here is in SecureStore, not React state, so killing the app is not a
 * way past the lock: a cold start always comes up locked, and coming back from the background
 * locks once the user has been away longer than `delaySec`.
 *
 * Unlock is the phone's own biometrics, falling back to the phone's passcode. A phone with
 * neither set up gets an app PIN instead, chosen right after sign-in (while the user has just
 * proven who they are) rather than at the lock screen, where anyone holding the phone could
 * pick one. Five wrong PINs end the session and wipe the local copy.
 */
const PREFS = 'lock.prefs';
const STATE = 'lock.state';
const PIN = 'lock.pin';
export const MAX_PIN_FAILURES = 5;

export interface LockPrefs { enabled: boolean; delaySec: number }
export const DEFAULT_LOCK_PREFS: LockPrefs = { enabled: true, delaySec: 60 };
export const LOCK_DELAYS = [0, 60, 300, 900] as const;

interface LockState { locked: boolean; backgroundAt: number | null; failures: number }
const UNLOCKED: LockState = { locked: false, backgroundAt: null, failures: 0 };

const readJson = async <T>(k: string, fallback: T): Promise<T> => {
  try { const raw = await SecureStore.getItemAsync(k); return raw ? { ...fallback, ...JSON.parse(raw) } : fallback; }
  catch { return fallback; }
};
const writeState = (s: LockState) => SecureStore.setItemAsync(STATE, JSON.stringify(s));

export const getLockPrefs = () => readJson<LockPrefs>(PREFS, DEFAULT_LOCK_PREFS);
export const setLockPrefs = (p: LockPrefs) => SecureStore.setItemAsync(PREFS, JSON.stringify(p));

/** Pure: whether the app should be locked now. Kept separate so the rule is readable in one place. */
export function shouldLock(prefs: LockPrefs, state: LockState, now: number, coldStart: boolean): boolean {
  if (!prefs.enabled) return false;
  if (state.locked || coldStart) return true;
  return state.backgroundAt !== null && now - state.backgroundAt >= prefs.delaySec * 1000;
}

/** Call when the app goes to the background. */
export async function markBackground(now = Date.now()) {
  const s = await readJson<LockState>(STATE, UNLOCKED);
  if (!s.locked && s.backgroundAt === null) await writeState({ ...s, backgroundAt: now });
}

/** Call on launch and on every return to the foreground. Persists the result. */
export async function evaluateLock(coldStart: boolean, now = Date.now()): Promise<boolean> {
  const [prefs, s] = await Promise.all([getLockPrefs(), readJson<LockState>(STATE, UNLOCKED)]);
  const locked = shouldLock(prefs, s, now, coldStart);
  await writeState(locked ? { ...s, locked: true } : UNLOCKED);
  return locked;
}

export const markUnlocked = () => writeState(UNLOCKED);

/** Whether the phone itself can authenticate the user (biometrics or a passcode). */
export async function deviceCanAuthenticate() {
  try { return (await LocalAuthentication.getEnrolledLevelAsync()) !== LocalAuthentication.SecurityLevel.NONE; }
  catch { return false; }
}

export async function unlockWithDevice(): Promise<boolean> {
  const r = await LocalAuthentication.authenticateAsync({ promptMessage: 'Unlock SimpleCRM', disableDeviceFallback: false });
  if (r.success) await markUnlocked();
  return r.success;
}

export const hasPin = async () => !!(await SecureStore.getItemAsync(PIN));
export const setPin = (pin: string) => SecureStore.setItemAsync(PIN, pin);

/** 'ok' unlocks; 'wrong' counts a failure; 'locked_out' means the caller must end the session. */
export async function checkPin(pin: string): Promise<'ok' | 'wrong' | 'locked_out'> {
  const stored = await SecureStore.getItemAsync(PIN);
  const s = await readJson<LockState>(STATE, UNLOCKED);
  if (stored && stored === pin) { await markUnlocked(); return 'ok'; }
  const failures = s.failures + 1;
  await writeState({ ...s, locked: true, failures });
  return failures >= MAX_PIN_FAILURES ? 'locked_out' : 'wrong';
}

/** Whether, right after sign-in, the user must choose an app PIN before going on. */
export async function needsPinSetup() {
  const prefs = await getLockPrefs();
  return prefs.enabled && !(await deviceCanAuthenticate()) && !(await hasPin());
}

/** On sign-out: the next person to sign in on this phone sets their own PIN. Prefs stay. */
export async function clearLock() {
  await SecureStore.deleteItemAsync(PIN);
  await SecureStore.deleteItemAsync(STATE);
}
