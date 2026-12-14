import { CallHandler, ExecutionContext, Injectable, NestInterceptor } from '@nestjs/common';
import { finalize, Observable, tap } from 'rxjs';
import { MetricsService, SyncOperation } from './metrics.service';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

@Injectable()
export class SyncMetricsInterceptor implements NestInterceptor {
  constructor(private readonly metrics: MetricsService) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const handler = context.getHandler().name;
    if (handler !== 'push' && handler !== 'pull') return next.handle();

    const operation: SyncOperation = handler;
    const startedAt = process.hrtime.bigint();
    return next.handle().pipe(
      tap((response: unknown) => {
        if (operation !== 'push' || !isRecord(response) || !Array.isArray(response.results)) return;
        for (const result of response.results) {
          if (!isRecord(result) || result.status !== 'rejected') continue;
          this.metrics.countRejectedMutation(typeof result.reason === 'string' ? result.reason : 'other');
        }
      }),
      finalize(() => {
        const elapsedSeconds = Number(process.hrtime.bigint() - startedAt) / 1_000_000_000;
        this.metrics.observeSyncOperation(operation, elapsedSeconds);
      }),
    );
  }
}
