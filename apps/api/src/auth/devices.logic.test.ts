import { describe, expect, it } from 'vitest';
import { lapseAt, madeWhileLapsed, offlineUntil, platformOf } from './devices.logic';

const day = (n: number) => new Date(Date.UTC(2026, 11, 1) + n * 86_400_000);

describe('A10 · offline window', () => {
  it('names the platform from the device id unless the client says', () => {
    expect(platformOf('mobile-abc')).toBe('mobile');
    expect(platformOf('desktop-abc')).toBe('desktop');
    expect(platformOf('web-abc')).toBe('web');
    expect(platformOf('anything')).toBe('web');
    expect(platformOf('web-abc', 'desktop')).toBe('desktop');
    expect(platformOf('web-abc', 'toaster')).toBe('web');
  });

  it('records no lapse for a first sign-in or one inside the window', () => {
    expect(lapseAt(null, day(0), 14)).toBeNull();
    expect(lapseAt(day(0), day(14), 14)).toBeNull();
  });

  it('records the time past the window as a lapse', () => {
    expect(lapseAt(day(0), day(20), 14)).toEqual({ from: day(14), until: day(20) });
  });

  it('refuses changes made inside the lapse, and only those', () => {
    const lapse = { from: day(14), until: day(20) };
    expect(madeWhileLapsed(day(1).getTime(), lapse)).toBe(false);   // made in the window, pushed late: fine
    expect(madeWhileLapsed(day(14).getTime(), lapse)).toBe(true);
    expect(madeWhileLapsed(day(19).getTime(), lapse)).toBe(true);
    expect(madeWhileLapsed(day(20).getTime(), lapse)).toBe(false);  // after signing in again: fine
    expect(madeWhileLapsed(day(15).getTime(), { from: null, until: null })).toBe(false);
  });

  it('says when the device must next sign in', () => {
    expect(offlineUntil(day(0), 14)).toEqual(day(14));
  });
});
