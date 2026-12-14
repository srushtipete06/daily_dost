import { describe, expect, it, vi } from 'vitest';
import { assignRequestId, isValidRequestId, REQUEST_ID_HEADER } from './request-id';

describe('request IDs', () => {
  it('preserves a valid incoming ID and returns it in the response header', () => {
    const setHeader = vi.fn();
    const requestId = assignRequestId('req-client-1234', setHeader);

    expect(requestId).toBe('req-client-1234');
    expect(setHeader).toHaveBeenCalledWith(REQUEST_ID_HEADER, requestId);
  });

  it('generates a UUID for missing, unsafe, or phone-like values', () => {
    for (const value of [undefined, 'bad\r\nX-Injected: yes', ['req-one', 'req-two'], '12345678901', 'req-555-123-4567']) {
      const setHeader = vi.fn();
      const requestId = assignRequestId(value, setHeader);
      expect(requestId).toMatch(/^[0-9a-f-]{36}$/i);
      expect(isValidRequestId(requestId)).toBe(true);
      expect(setHeader).toHaveBeenCalledWith(REQUEST_ID_HEADER, requestId);
    }
  });

  it('rejects IDs with characters that can inject log lines', () => {
    expect(isValidRequestId('req-safe_1234')).toBe(true);
    expect(isValidRequestId('req bad 1234')).toBe(false);
    expect(isValidRequestId('12345678901')).toBe(false);
    expect(isValidRequestId('req-555-123-4567')).toBe(false);
  });
});
