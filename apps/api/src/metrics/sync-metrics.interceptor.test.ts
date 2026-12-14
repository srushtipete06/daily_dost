import { lastValueFrom, of, throwError } from 'rxjs';
import { describe, expect, it } from 'vitest';
import type { CallHandler, ExecutionContext } from '@nestjs/common';
import { MetricsService } from './metrics.service';
import { SyncMetricsInterceptor } from './sync-metrics.interceptor';

function contextFor(handlerName: string): ExecutionContext {
  return {
    getHandler: () => ({ name: handlerName }),
  } as ExecutionContext;
}

describe('SyncMetricsInterceptor', () => {
  it('counts each rejected push result once with only bounded reason labels', async () => {
    const metrics = new MetricsService();
    const interceptor = new SyncMetricsInterceptor(metrics);
    const next = {
      handle: () => of({
        results: [
          { status: 'rejected', reason: 'forbidden' },
          { status: 'rejected', reason: 'invalid' },
          { status: 'applied' },
          { status: 'rejected', reason: 'tenant-123' },
        ],
      }),
    } as CallHandler;

    await lastValueFrom(interceptor.intercept(contextFor('push'), next));
    const output = await metrics.getMetrics();
    expect(output).toContain('simplecrm_sync_mutations_rejected_total{reason="forbidden"} 1');
    expect(output).toContain('simplecrm_sync_mutations_rejected_total{reason="invalid"} 1');
    expect(output).toContain('simplecrm_sync_mutations_rejected_total{reason="other"} 1');
    expect(output).toContain('simplecrm_sync_operation_duration_seconds_count{operation="push"} 1');
    expect(output).not.toContain('tenant-123');
  });

  it('observes latency when a pull operation fails', async () => {
    const metrics = new MetricsService();
    const interceptor = new SyncMetricsInterceptor(metrics);
    const error = new Error('database unavailable');
    const next = { handle: () => throwError(() => error) } as CallHandler;

    await expect(lastValueFrom(interceptor.intercept(contextFor('pull'), next))).rejects.toBe(error);
    const output = await metrics.getMetrics();
    expect(output).toContain('simplecrm_sync_operation_duration_seconds_count{operation="pull"} 1');
  });
});
