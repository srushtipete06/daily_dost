import { HttpException, UnauthorizedException } from '@nestjs/common';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { initializeSentry, captureUnexpectedException, shouldCaptureException } from './sentry';
import { ZodError } from 'zod';

const sentryMock = vi.hoisted(() => ({
  init: vi.fn(),
  captureException: vi.fn(),
}));

vi.mock('@sentry/nestjs', () => sentryMock);

afterEach(() => vi.clearAllMocks());

describe('Sentry error reporting', () => {
  it('does not initialize without a DSN and disables default PII when configured', () => {
    initializeSentry({ SENTRY_DSN: undefined, SENTRY_RELEASE: undefined, NODE_ENV: 'test' });
    expect(sentryMock.init).not.toHaveBeenCalled();

    initializeSentry({
      SENTRY_DSN: 'https://public@example.invalid/1',
      SENTRY_RELEASE: 'api@0.1.0',
      NODE_ENV: 'production',
    });
    expect(sentryMock.init).toHaveBeenCalledWith(expect.objectContaining({
      defaultIntegrations: false,
      environment: 'production',
      release: 'api@0.1.0',
      beforeSend: expect.any(Function),
      beforeBreadcrumb: expect.any(Function),
    }));
  });

  it('skips validation and authorization errors but captures server failures once', () => {
    const validation = new ZodError([]);
    const unauthorized = new UnauthorizedException();
    const serverError = new Error('safe test error');
    const serverHttpError = new HttpException('server error', 500);

    expect(shouldCaptureException(validation)).toBe(false);
    expect(shouldCaptureException(unauthorized)).toBe(false);
    expect(shouldCaptureException(serverError)).toBe(true);
    expect(shouldCaptureException(serverHttpError)).toBe(true);
    expect(captureUnexpectedException(validation)).toBe(false);
    expect(captureUnexpectedException(unauthorized)).toBe(false);
    expect(captureUnexpectedException(serverError, { requestId: 'req-client-1234', operation: 'http' })).toBe(true);
    expect(captureUnexpectedException(serverError, { requestId: 'req-client-1234', operation: 'http' })).toBe(false);
    expect(sentryMock.captureException).toHaveBeenCalledTimes(1);
    expect(sentryMock.captureException).toHaveBeenCalledWith(serverError, {
      tags: { request_id: 'req-client-1234', operation: 'http' },
    });
  });
});
