import { randomUUID } from 'node:crypto';

export const REQUEST_ID_HEADER = 'x-request-id';

const SAFE_REQUEST_ID = /^(?=.*[A-Za-z])[A-Za-z0-9._:-]{8,128}$/;
const PHONE_LIKE_ID = /(?:\d[\s().-]*){7,15}/;
const UUID_REQUEST_ID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

export function isValidRequestId(value: unknown): value is string {
  return typeof value === 'string'
    && (UUID_REQUEST_ID.test(value) || (SAFE_REQUEST_ID.test(value) && !PHONE_LIKE_ID.test(value)));
}

export function assignRequestId(
  incoming: unknown,
  setHeader: (name: string, value: string) => unknown,
): string {
  const requestId = isValidRequestId(incoming) ? incoming : randomUUID();
  setHeader(REQUEST_ID_HEADER, requestId);
  return requestId;
}
