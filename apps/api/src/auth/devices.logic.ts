/**
 * A10 · The offline-window rules as pure functions, so they can be read and tested in one place.
 * DevicesService applies them to the `devices` table.
 */
const DAY = 86_400_000;

export type Platform = 'web' | 'desktop' | 'mobile';

/** Clients name their device `<platform>-<random>`; anything else counts as web. */
export function platformOf(deviceId: string, declared?: string): Platform {
  if (declared === 'web' || declared === 'desktop' || declared === 'mobile') return declared;
  if (deviceId.startsWith('mobile-')) return 'mobile';
  if (deviceId.startsWith('desktop-')) return 'desktop';
  return 'web';
}

export interface Lapse { from: Date; until: Date }

/**
 * On an online sign-in (login, refresh, invite accept): if the previous one was more than the
 * window ago, the time past the window is a lapse. Changes the device made then were made by a
 * session that should already have ended.
 */
export function lapseAt(previousAuth: Date | null, now: Date, windowDays: number): Lapse | null {
  if (!previousAuth) return null;
  const end = previousAuth.getTime() + windowDays * DAY;
  return now.getTime() > end ? { from: new Date(end), until: now } : null;
}

/** Whether a change stamped at `wallMs` (its HLC wall clock) falls inside the lapse. */
export function madeWhileLapsed(wallMs: number, lapse: { from: Date | null; until: Date | null }): boolean {
  if (!lapse.from || !lapse.until) return false;
  return wallMs >= lapse.from.getTime() && wallMs < lapse.until.getTime();
}

/** When this device must next sign in online. */
export const offlineUntil = (onlineAuthAt: Date, windowDays: number) => new Date(onlineAuthAt.getTime() + windowDays * DAY);
