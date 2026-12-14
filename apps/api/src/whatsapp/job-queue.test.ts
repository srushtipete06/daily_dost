import { beforeEach, describe, expect, it, vi } from 'vitest';

const bullMocks = vi.hoisted(() => ({
  Queue: vi.fn(),
  QueueEvents: vi.fn(),
}));

vi.mock('bullmq', () => bullMocks);

import { MetricsService } from '../metrics/metrics.service';
import { BullMQJobQueue, WHATSAPP_JOB_NAME, WHATSAPP_QUEUE_NAME } from './job-queue';

describe('BullMQJobQueue', () => {
  let queue: {
    waitUntilReady: ReturnType<typeof vi.fn>;
    getJobCounts: ReturnType<typeof vi.fn>;
    add: ReturnType<typeof vi.fn>;
    close: ReturnType<typeof vi.fn>;
  };
  let events: {
    on: ReturnType<typeof vi.fn>;
    waitUntilReady: ReturnType<typeof vi.fn>;
    close: ReturnType<typeof vi.fn>;
  };
  let connections: { createConnection: ReturnType<typeof vi.fn> };
  let metrics: MetricsService;
  let log: { error: ReturnType<typeof vi.fn> };

  beforeEach(() => {
    vi.clearAllMocks();
    queue = {
      waitUntilReady: vi.fn().mockResolvedValue(undefined),
      getJobCounts: vi.fn().mockResolvedValue({ waiting: 2, delayed: 3, 'waiting-children': 1 }),
      add: vi.fn().mockResolvedValue(undefined),
      close: vi.fn().mockResolvedValue(undefined),
    };
    events = {
      on: vi.fn().mockReturnThis(),
      waitUntilReady: vi.fn().mockResolvedValue(undefined),
      close: vi.fn().mockResolvedValue(undefined),
    };
    bullMocks.Queue.mockImplementation(() => queue);
    bullMocks.QueueEvents.mockImplementation(() => events);
    connections = { createConnection: vi.fn(() => ({})) };
    metrics = new MetricsService();
    log = { error: vi.fn() };
  });

  it('constructs the shared queue with existing retry timing and publishes pending depth', async () => {
    const adapter = new BullMQJobQueue(connections as never, metrics, log as never);
    await adapter.onModuleInit();

    expect(bullMocks.Queue).toHaveBeenCalledWith(WHATSAPP_QUEUE_NAME, expect.objectContaining({
      connection: expect.any(Object),
      defaultJobOptions: {
        attempts: 4,
        backoff: { type: 'exponential', delay: 4_000 },
      },
    }));
    expect(connections.createConnection).toHaveBeenCalledTimes(2);
    expect(queue.getJobCounts).toHaveBeenCalledWith('waiting', 'delayed', 'waiting-children');
    expect(await metrics.getMetrics()).toContain('simplecrm_whatsapp_job_queue_depth 6');
  });

  it('adds jobs and closes queue event and producer resources on module teardown', async () => {
    const adapter = new BullMQJobQueue(connections as never, metrics, log as never);
    await adapter.onModuleInit();
    const data = { tenantId: 'tenant', messageId: 'message', requestId: 'request' };

    await adapter.add(data);
    expect(queue.add).toHaveBeenCalledWith(WHATSAPP_JOB_NAME, data);
    await adapter.onModuleDestroy();

    expect(events.close).toHaveBeenCalledOnce();
    expect(queue.close).toHaveBeenCalledOnce();
  });

  it('tracks waiting and delayed work but removes active work from pending depth', async () => {
    const listeners = new Map<string, () => void>();
    events.on.mockImplementation((event: string, listener: () => void) => {
      listeners.set(event, listener);
      return events;
    });
    queue.getJobCounts
      .mockResolvedValueOnce({ waiting: 0, delayed: 0, 'waiting-children': 0 })
      .mockResolvedValueOnce({ waiting: 1, delayed: 0, 'waiting-children': 0 })
      .mockResolvedValueOnce({ waiting: 0, delayed: 0, 'waiting-children': 0 })
      .mockResolvedValueOnce({ waiting: 0, delayed: 1, 'waiting-children': 0 })
      .mockResolvedValueOnce({ waiting: 0, delayed: 0, 'waiting-children': 0 })
      .mockResolvedValueOnce({ waiting: 0, delayed: 0, 'waiting-children': 0 });

    const adapter = new BullMQJobQueue(connections as never, metrics, log as never);
    await adapter.onModuleInit();
    const expectDepth = async (value: number) => {
      await vi.waitFor(async () => {
        expect(await metrics.getMetrics()).toContain(`simplecrm_whatsapp_job_queue_depth ${value}`);
      });
    };

    listeners.get('waiting')!();
    await expectDepth(1);
    listeners.get('active')!();
    await expectDepth(0);
    listeners.get('delayed')!();
    await expectDepth(1);
    listeners.get('active')!();
    await expectDepth(0);
    listeners.get('completed')!();
    await expectDepth(0);
  });

  it('rejects enqueue attempts before the provider has initialized', async () => {
    const adapter = new BullMQJobQueue(connections as never, metrics, log as never);
    await expect(adapter.add({ tenantId: 't', messageId: 'm', requestId: 'r' }))
      .rejects.toThrow('WhatsApp BullMQ queue is not initialized');
  });
});
