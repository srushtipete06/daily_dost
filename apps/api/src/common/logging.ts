import type { Options } from 'pino-http';
import { assignRequestId } from './request-id';
import { errorType, sanitizeLogValue } from './log-sanitizer';

function safeRequestPath(url: string | undefined): string {
  try {
    return (sanitizeLogValue(new URL(url ?? '/', 'http://localhost').pathname) as string) || '/';
  } catch {
    return '/';
  }
}

export const pinoHttpOptions: Options = {
  genReqId: (req, res) => assignRequestId(req.headers['x-request-id'], (name, value) => res.setHeader(name, value)),
  customLogLevel: (_req, res, error) => error || res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info',
  customSuccessObject: (req, res) => ({
    event: 'http.request.completed',
    requestId: String(req.id),
    method: req.method,
    path: safeRequestPath(req.url),
    statusCode: res.statusCode,
  }),
  customErrorObject: (req, res, error) => ({
    event: 'http.request.failed',
    requestId: String(req.id),
    method: req.method,
    path: safeRequestPath(req.url),
    statusCode: res.statusCode,
    errorType: errorType(error),
  }),
  serializers: {
    req: (req) => ({
      id: String(req.id),
      method: req.method,
      path: safeRequestPath(req.url),
    }),
    res: (res) => ({ statusCode: res.statusCode }),
    err: (error) => ({ type: errorType(error) }),
  },
  redact: {
    paths: ['req.headers', 'req.body', 'req.rawBody', 'res.headers', 'res.body', 'err.message', 'err.stack'],
    censor: '[REDACTED]',
  },
};
