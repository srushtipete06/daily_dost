import { beforeEach, describe, expect, it, vi } from 'vitest';

const queueMocks = vi.hoisted(() => ({
  upsertJobScheduler: vi.fn(),
  waitUntilReady: vi.fn(),
  close: vi.fn(),
}));

const workerMocks = vi.hoisted(() => ({
  on: vi.fn(),
  waitUntilReady: vi.fn(),
  close: vi.fn(),
}));

vi.mock('bullmq', () => ({
  Queue: vi.fn().mockImplementation(() => queueMocks),
  Worker: vi.fn().mockImplementation(() => workerMocks),
}));

import { Worker } from 'bullmq';
import { PinoLogger } from 'nestjs-pino';
import { RedisConnectionProvider } from '../whatsapp/redis-connection';
import * as envModule from '../common/env';
import { JobScheduler } from './jobs.scheduler';

describe('JobScheduler (C29)', () => {
  let redis: { createConnection: ReturnType<typeof vi.fn> };
  let jobs: { dispatchCampaigns: ReturnType<typeof vi.fn>; sendReminders: ReturnType<typeof vi.fn> };
  let log: { error: ReturnType<typeof vi.fn>; info: ReturnType<typeof vi.fn>; warn: ReturnType<typeof vi.fn> };

  beforeEach(() => {
    vi.clearAllMocks();
    redis = { createConnection: vi.fn(() => ({})) };
    jobs = {
      dispatchCampaigns: vi.fn().mockResolvedValue({ campaigns: 0, messages: 0 }),
      sendReminders: vi.fn().mockResolvedValue({ reminders: 0 }),
    };
    log = { error: vi.fn(), info: vi.fn(), warn: vi.fn() };
  });

  it('registers each scheduler exactly once (idempotent ids: restarts/scale-out replace, not duplicate)', async () => {
    vi.spyOn(envModule, 'loadEnv').mockReturnValue({ JOBS_SCHEDULER: 'on' } as never);

    const scheduler = new JobScheduler(redis as never, jobs as never, log as never);
    await scheduler.onModuleInit();

    expect(queueMocks.upsertJobScheduler).toHaveBeenCalledTimes(2);
    expect(queueMocks.upsertJobScheduler).toHaveBeenCalledWith(
      'campaign-dispatch-scheduler',
      { pattern: '* * * * *', tz: 'Asia/Kolkata' },
      { name: 'campaign-dispatch', opts: { removeOnComplete: 100, removeOnFail: 100 } },
    );
    expect(queueMocks.upsertJobScheduler).toHaveBeenCalledWith(
      'reminder-push-scheduler',
      { pattern: '* * * * *', tz: 'Asia/Kolkata' },
      { name: 'reminder-push', opts: { removeOnComplete: 100, removeOnFail: 100 } },
    );
    expect(workerMocks.waitUntilReady).toHaveBeenCalledOnce();
  });

  it('does not schedule when JOBS_SCHEDULER=off', async () => {
    vi.spyOn(envModule, 'loadEnv').mockReturnValue({ JOBS_SCHEDULER: 'off' } as never);

    const scheduler = new JobScheduler(redis as never, jobs as never, log as never);
    await scheduler.onModuleInit();

    expect(queueMocks.upsertJobScheduler).not.toHaveBeenCalled();
    expect(workerMocks.waitUntilReady).not.toHaveBeenCalled();
  });

  it('runs the worker with concurrency 1 so a job type never overlaps itself', async () => {
    vi.spyOn(envModule, 'loadEnv').mockReturnValue({ JOBS_SCHEDULER: 'on' } as never);

    const scheduler = new JobScheduler(redis as never, jobs as never, log as never);
    await scheduler.onModuleInit();

    const mockedWorker = vi.mocked(Worker);
    expect(mockedWorker).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(Function),
      expect.objectContaining({ concurrency: 1 }),
    );
  });
});
