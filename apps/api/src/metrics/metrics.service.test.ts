import { describe, expect, it } from 'vitest';
import { MetricsService } from './metrics.service';

describe('Prometheus metrics service', () => {
  it('exports push/pull latency, bounded rejection reasons, and pending queue depth', async () => {
    const metrics = new MetricsService();
    metrics.observeSyncOperation('push', 0.125);
    metrics.observeSyncOperation('pull', 0.25);
    metrics.countRejectedMutation('forbidden');
    metrics.countRejectedMutation('unknown_entity');
    metrics.setWhatsappQueueDepth(3);

    const output = await metrics.getMetrics();
    expect(output).toContain('simplecrm_sync_operation_duration_seconds_count{operation="push"} 1');
    expect(output).toContain('simplecrm_sync_operation_duration_seconds_count{operation="pull"} 1');
    expect(output).toContain('simplecrm_sync_mutations_rejected_total{reason="forbidden"} 1');
    expect(output).toContain('simplecrm_sync_mutations_rejected_total{reason="unknown_entity"} 1');
    expect(output).toContain('simplecrm_whatsapp_job_queue_depth 3');
  });

  it('maps untrusted rejection labels to a bounded value and never emits identifiers', async () => {
    const metrics = new MetricsService();
    const sensitiveValue = 'tenant-42-request-99-phone-5551234';
    metrics.countRejectedMutation(sensitiveValue);

    const output = await metrics.getMetrics();
    expect(output).toContain('simplecrm_sync_mutations_rejected_total{reason="other"} 1');
    expect(output).not.toContain(sensitiveValue);
    expect(output).not.toContain('tenant_id');
    expect(output).not.toContain('request_id');
    expect(output).not.toContain('phone');
  });

  it('rejects invalid queue depths instead of publishing misleading values', () => {
    const metrics = new MetricsService();
    expect(() => metrics.setWhatsappQueueDepth(-1)).toThrow(RangeError);
    expect(() => metrics.setWhatsappQueueDepth(1.5)).toThrow(RangeError);
  });
});
