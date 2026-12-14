import { beforeEach, describe, expect, it, vi } from 'vitest';

const bullMocks = vi.hoisted(() => ({
  Queue: vi.fn(),
  QueueEvents: vi.fn(),
  Worker: vi.fn(),
  DelayedError: class DelayedError extends Error {},
}));

vi.mock('bullmq', () => bullMocks);

import { WhatsappWorker } from './whatsapp-worker';
import { WHATSAPP_QUEUE_NAME } from './job-queue';

describe('WhatsappWorker', () => {
  let worker: {
    on: ReturnType<typeof vi.fn>;
    waitUntilReady: ReturnType<typeof vi.fn>;
    close: ReturnType<typeof vi.fn>;
  };
  let redis: { createConnection: ReturnType<typeof vi.fn> };
  let queue: { initialize: ReturnType<typeof vi.fn>; onModuleDestroy: ReturnType<typeof vi.fn> };
  let outbox: { initialize: ReturnType<typeof vi.fn>; stop: ReturnType<typeof vi.fn> };
  let whatsapp: {
    processQueuedMessage: ReturnType<typeof vi.fn>;
    reportFinalQueueFailure: ReturnType<typeof vi.fn>;
  };
  let log: { error: ReturnType<typeof vi.fn> };
  let listeners: Map<string, (...args: never[]) => void>;

  beforeEach(() => {
    vi.clearAllMocks();
    listeners = new Map();
    worker = {
      on: vi.fn((event: string, handler: (...args: never[]) => void) => {
        listeners.set(event, handler);
        return worker;
      }),
      waitUntilReady: vi.fn().mockResolvedValue(undefined),
      close: vi.fn().mockResolvedValue(undefined),
    };
    bullMocks.Worker.mockImplementation(() => worker);
    redis = { createConnection: vi.fn(() => ({})) };
    queue = {
      initialize: vi.fn().mockResolvedValue(undefined),
      onModuleDestroy: vi.fn().mockResolvedValue(undefined),
    };
    outbox = { initialize: vi.fn().mockResolvedValue(undefined), stop: vi.fn().mockResolvedValue(undefined) };
    whatsapp = {
      processQueuedMessage: vi.fn().mockResolvedValue(undefined),
      reportFinalQueueFailure: vi.fn(),
    };
    log = { error: vi.fn() };
  });

  it('constructs a ready worker and closes it during Nest module teardown', async () => {
    const provider = new WhatsappWorker(redis as never, queue as never, outbox as never, whatsapp as never, log as never);
    await provider.onModuleInit();

    expect(queue.initialize).toHaveBeenCalledOnce();
    expect(outbox.initialize).toHaveBeenCalledOnce();
    expect(bullMocks.Worker).toHaveBeenCalledWith(
      WHATSAPP_QUEUE_NAME,
      expect.any(Function),
      { connection: expect.any(Object) },
    );
    expect(worker.waitUntilReady).toHaveBeenCalledOnce();
    await provider.onModuleDestroy();
    expect(worker.close).toHaveBeenCalledOnce();
  });

  it('closes the worker if Redis readiness fails during module initialization', async () => {
    const error = new Error('Redis unavailable');
    worker.waitUntilReady.mockRejectedValue(error);
    const provider = new WhatsappWorker(redis as never, queue as never, outbox as never, whatsapp as never, log as never);

    await expect(provider.onModuleInit()).rejects.toBe(error);
    expect(worker.close).toHaveBeenCalledOnce();
  });

  it('reports only failures after all configured attempts have been exhausted', async () => {
    const provider = new WhatsappWorker(redis as never, queue as never, outbox as never, whatsapp as never, log as never);
    await provider.onModuleInit();
    const failed = listeners.get('failed')!;
    const job = {
      data: { tenantId: 'tenant', messageId: 'message', requestId: 'request' },
      attemptsMade: 4,
      opts: { attempts: 4 },
    };
    const error = new Error('provider failure');

    failed(job as never, error as never);
    expect(whatsapp.reportFinalQueueFailure).toHaveBeenCalledWith(error, job.data, 4);

    whatsapp.reportFinalQueueFailure.mockClear();
    failed({ ...job, attemptsMade: 2 } as never, error as never);
    expect(whatsapp.reportFinalQueueFailure).not.toHaveBeenCalled();
  });

  it('reschedules a duplicate job until an active delivery lease can be recovered', async () => {
    whatsapp.processQueuedMessage.mockResolvedValue({ kind: 'busy', retryAfterMs: 12_000 });
    const provider = new WhatsappWorker(redis as never, queue as never, outbox as never, whatsapp as never, log as never);
    await provider.onModuleInit();
    const processor = bullMocks.Worker.mock.calls[0]![1] as (
      job: { data: { tenantId: string; messageId: string; requestId: string; outboxId: string }; moveToDelayed: ReturnType<typeof vi.fn> },
      token: string,
    ) => Promise<void>;
    const job = {
      data: { tenantId: 'tenant', messageId: 'message', requestId: 'request', outboxId: 'outbox' },
      attemptsMade: 0,
      opts: { attempts: 4 },
      moveToDelayed: vi.fn().mockResolvedValue(undefined),
    };

    await expect(processor(job, 'lock-token')).rejects.toBeInstanceOf(bullMocks.DelayedError);
    expect(job.moveToDelayed).toHaveBeenCalledWith(expect.any(Number), 'lock-token');
  });

  it('passes the current attempt and configured retry limit to the processor', async () => {
    const provider = new WhatsappWorker(redis as never, queue as never, outbox as never, whatsapp as never, log as never);
    await provider.onModuleInit();
    const processor = bullMocks.Worker.mock.calls[0]![1] as (
      job: { data: { tenantId: string; messageId: string; requestId: string }; attemptsMade: number; opts: { attempts: number } },
      token: string,
    ) => Promise<void>;
    const job = {
      data: { tenantId: 'tenant', messageId: 'message', requestId: 'request' },
      attemptsMade: 2,
      opts: { attempts: 4 },
    };

    await processor(job, 'lock-token');
    expect(whatsapp.processQueuedMessage).toHaveBeenCalledWith(job.data, 3, 4);
  });
});
