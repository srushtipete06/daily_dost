import { describe, expect, it } from 'vitest';
import type { ErrorEvent } from '@sentry/nestjs';
import { sanitizeLogFields, sanitizeLogValue, sanitizeSentryEvent } from './log-sanitizer';

describe('structured log sanitizer', () => {
  it('redacts nested credentials, contact details, payloads, and exception text', () => {
    const sanitized = sanitizeLogFields({
      requestId: 'req-client-1234',
      user: {
        email: 'person@example.test',
        phone: '+1 (415) 555-0100',
        passwordHash: 'fake-hash',
      },
      request: {
        headers: { authorization: 'Bearer fake-token', cookie: 'fake-cookie' },
        body: { notes: 'private note', prompt: 'private prompt' },
        query: { accessToken: 'fake-token' },
      },
      whatsappSignature: 'fake-signature',
      diagnostic: '?access_token=fake-query-token&email=person@example.test',
      messageId: 'message-abc123',
      error: new Error('fake exception details'),
    });

    const output = JSON.stringify(sanitized);
    expect(output).not.toContain('person@example.test');
    expect(output).not.toContain('+1 (415) 555-0100');
    expect(output).not.toContain('fake-hash');
    expect(output).not.toContain('fake-token');
    expect(output).not.toContain('fake-cookie');
    expect(output).not.toContain('private note');
    expect(output).not.toContain('private prompt');
    expect(output).not.toContain('fake-signature');
    expect(output).not.toContain('fake-query-token');
    expect(output).not.toContain('fake exception details');
    expect(sanitized).toMatchObject({
      requestId: 'req-client-1234',
      messageId: 'message-abc123',
      error: '[REDACTED]',
    });
    expect(sanitizeLogValue(new Error('private exception text'))).toEqual({ type: 'Error' });
  });

  it('removes request and user data and replaces raw Sentry exception messages', () => {
    const event = {
      message: 'submitted private text',
      request: { url: 'https://example.test/?email=person@example.test', data: { phone: '+14155550100' } },
      user: { email: 'person@example.test', ip_address: '192.0.2.1' },
      extra: { password: 'fake-password' },
      breadcrumbs: [{ category: 'http', message: 'submitted private text' }],
      exception: { values: [{ type: 'Error', value: 'submitted private text' }] },
    } as ErrorEvent;

    const sanitized = sanitizeSentryEvent(event);
    const output = JSON.stringify(sanitized);

    expect(sanitized.request).toBeUndefined();
    expect(sanitized.user).toBeUndefined();
    expect(sanitized.breadcrumbs).toEqual([]);
    expect(output).not.toContain('person@example.test');
    expect(output).not.toContain('+14155550100');
    expect(output).not.toContain('fake-password');
    expect(output).not.toContain('submitted private text');
    expect(output).toContain('Unexpected server error');
  });
});
