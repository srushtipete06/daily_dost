import * as Sentry from '@sentry/nestjs';
import { HttpException } from '@nestjs/common';
import apiPackage from '../../package.json';
import { ZodError } from 'zod';
import type { Env } from './env';
import { sanitizeSentryEvent } from './log-sanitizer';

const captured = new WeakSet<object>();

export function initializeSentry(env: Pick<Env, 'SENTRY_DSN' | 'SENTRY_RELEASE' | 'NODE_ENV'>): void {
  if (!env.SENTRY_DSN) return;
  Sentry.init({
    dsn: env.SENTRY_DSN,
    environment: env.NODE_ENV,
    release: env.SENTRY_RELEASE ?? `simplecrm-api@${apiPackage.version}`,
    defaultIntegrations: false,
    beforeSend: sanitizeSentryEvent,
    beforeBreadcrumb: () => null,
  });
}

export function shouldCaptureException(error: unknown): boolean {
  if (error instanceof ZodError) return false;
  return !(error instanceof HttpException) || error.getStatus() >= 500;
}

export function captureUnexpectedException(
  error: unknown,
  context: { requestId?: string; operation?: string } = {},
): boolean {
  if (!shouldCaptureException(error)) return false;
  if (error && (typeof error === 'object' || typeof error === 'function')) {
    if (captured.has(error)) return false;
    captured.add(error);
  }
  const tags = {
    ...(context.requestId ? { request_id: context.requestId } : {}),
    ...(context.operation ? { operation: context.operation } : {}),
  };
  Sentry.captureException(error, Object.keys(tags).length ? { tags } : undefined);
  return true;
}
