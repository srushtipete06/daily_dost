import { Injectable } from '@nestjs/common';
import { Counter, Gauge, Histogram, Registry } from '@prometheus-io/client';

export const SYNC_OPERATIONS = ['push', 'pull'] as const;
export type SyncOperation = (typeof SYNC_OPERATIONS)[number];

export const REJECTION_REASONS = ['invalid', 'unknown_entity', 'forbidden', 'clock', 'other'] as const;
export type RejectionReason = (typeof REJECTION_REASONS)[number];

const REJECTION_REASON_SET: ReadonlySet<string> = new Set(REJECTION_REASONS);

function isRejectionReason(reason: string): reason is RejectionReason {
  return REJECTION_REASON_SET.has(reason);
}

export function boundedRejectionReason(reason: string): RejectionReason {
  return isRejectionReason(reason) ? reason : 'other';
}

@Injectable()
export class MetricsService {
  private readonly registry = new Registry();

  private readonly syncDuration = new Histogram<'operation'>({
    name: 'simplecrm_sync_operation_duration_seconds',
    help: 'Duration of sync push and pull operations in seconds.',
    labelNames: ['operation'],
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
    registers: [this.registry],
  });

  private readonly rejectedMutations = new Counter<'reason'>({
    name: 'simplecrm_sync_mutations_rejected_total',
    help: 'Number of sync mutations rejected, grouped by bounded rejection reason.',
    labelNames: ['reason'],
    registers: [this.registry],
  });

  private readonly whatsappQueueDepth = new Gauge({
    name: 'simplecrm_whatsapp_job_queue_depth',
    help: 'Number of WhatsApp jobs pending execution, excluding active jobs.',
    registers: [this.registry],
  });

  constructor() {
    this.whatsappQueueDepth.set(0);
  }

  observeSyncOperation(operation: SyncOperation, durationSeconds: number): void {
    this.syncDuration.observe({ operation }, durationSeconds);
  }

  countRejectedMutation(reason: string): void {
    this.rejectedMutations.inc({ reason: boundedRejectionReason(reason) });
  }

  setWhatsappQueueDepth(pending: number): void {
    if (!Number.isSafeInteger(pending) || pending < 0) {
      throw new RangeError('WhatsApp queue depth must be a non-negative integer');
    }
    this.whatsappQueueDepth.set(pending);
  }

  get contentType(): string {
    return this.registry.contentType;
  }

  getMetrics(): Promise<string> {
    return this.registry.metrics();
  }
}
