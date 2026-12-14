import type { ErrorEvent } from '@sentry/nestjs';

const REDACTED = '[REDACTED]';
const EXACT_SENSITIVE_KEYS = new Set([
  'authorization', 'headers', 'cookie', 'cookies', 'request', 'response',
  'body', 'requestbody', 'responsebody', 'rawbody', 'prompt', 'note', 'notes',
  'message', 'messages', 'content', 'payload', 'query', 'querystring',
  'searchparams', 'exception', 'stack', 'cause', 'error', 'err', 'url',
]);
const SENSITIVE_KEY_PARTS = [
  'password', 'passwd', 'token', 'secret', 'signature', 'email', 'phone',
  'credential', 'apikey', 'privatekey', 'encryptionkey', 'accesskey',
];
const EMAIL = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi;
const PHONE = /(?<![A-Za-z0-9])\+?(?:\d[\s().-]*){7,15}(?![A-Za-z0-9])/g;
const URL_QUERY = /(\bhttps?:\/\/[^\s?#]+)\?[^\s#]*/gi;
const SENSITIVE_QUERY_VALUE = /([?&](?:access_token|refresh_token|token|authorization|auth|secret|signature|code|email|phone|password|key|q|query)=)[^&#\s]*/gi;

function normalizedKey(key: string): string {
  return key.replace(/[^a-zA-Z0-9]/g, '').toLowerCase();
}

function isSensitiveKey(key: string): boolean {
  const normalized = normalizedKey(key);
  return EXACT_SENSITIVE_KEYS.has(normalized)
    || SENSITIVE_KEY_PARTS.some((part) => normalized.includes(part));
}

function sanitizeText(value: string): string {
  return value
    .replace(URL_QUERY, '$1?[REDACTED]')
    .replace(SENSITIVE_QUERY_VALUE, '$1[REDACTED]')
    .replace(EMAIL, REDACTED)
    .replace(PHONE, REDACTED);
}

export function sanitizeLogValue(value: unknown, seen = new WeakSet<object>()): unknown {
  if (typeof value === 'string') return sanitizeText(value);
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof Error) return { type: errorType(value) };
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) {
    if (seen.has(value)) return '[Circular]';
    seen.add(value);
    return value.map((item) => sanitizeLogValue(item, seen));
  }
  if (value && typeof value === 'object') {
    if (seen.has(value)) return '[Circular]';
    seen.add(value);
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [
      key,
      normalizedKey(key) === 'requestid'
        ? item
        : isSensitiveKey(key) ? REDACTED : sanitizeLogValue(item, seen),
    ]));
  }
  return value;
}

export function sanitizeLogFields(fields: Record<string, unknown>): Record<string, unknown> {
  return sanitizeLogValue(fields) as Record<string, unknown>;
}

export function errorType(error: unknown): string {
  const name = error instanceof Error ? error.name : 'NonErrorThrown';
  return /^[A-Za-z][A-Za-z0-9_.]{0,63}$/.test(name) ? name : 'Error';
}

export function sanitizeSentryEvent(event: ErrorEvent): ErrorEvent {
  const clean = sanitizeLogValue(event) as ErrorEvent;
  delete clean.request;
  delete clean.user;
  delete clean.contexts;
  delete clean.extra;
  delete clean.logentry;
  delete clean.transaction;
  delete clean.spans;
  delete clean.measurements;
  delete clean.debug_meta;
  delete clean.threads;
  clean.message = undefined;
  clean.breadcrumbs = [];
  clean.exception = {
    values: (event.exception?.values ?? []).map(({ type }) => ({
      type: type && /^[A-Za-z][A-Za-z0-9_.]{0,63}$/.test(type) ? type : 'Error',
      value: 'Unexpected server error',
    })),
  };
  return clean;
}
