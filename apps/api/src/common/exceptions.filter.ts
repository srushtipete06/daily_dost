import { ArgumentsHost, Catch, ExceptionFilter, HttpException, HttpStatus } from '@nestjs/common';
import { Logger } from 'nestjs-pino';
import { ZodError } from 'zod';
import { captureUnexpectedException } from './sentry';
import { errorType, sanitizeLogFields } from './log-sanitizer';

/** Consistent error shape; never leaks stack traces or SQL. */
@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  constructor(private readonly log: Logger) {}

  catch(e: unknown, host: ArgumentsHost) {
    const http = host.switchToHttp();
    const res = http.getResponse();
    const req = http.getRequest<{ id?: unknown }>();
    const requestId = typeof req.id === 'string' ? req.id : undefined;
    if (e instanceof ZodError) return res.status(400).json({ error: 'validation_failed', issues: e.issues });
    if (e instanceof HttpException) {
      if (e.getStatus() >= 500) this.report(e, requestId);
      const body = e.getResponse();
      return res.status(e.getStatus()).json(typeof body === 'string' ? { error: body } : body);
    }
    this.report(e, requestId);
    res.status(HttpStatus.INTERNAL_SERVER_ERROR).json({ error: 'internal_error' });
  }

  private report(error: unknown, requestId?: string) {
    this.log.error(sanitizeLogFields({ event: 'http.unhandled_exception', requestId, errorType: errorType(error) }));
    captureUnexpectedException(error, { requestId, operation: 'http' });
  }
}
