import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Queue, Worker, type Job } from 'bullmq';
import { PinoLogger } from 'nestjs-pino';
import { loadEnv } from '../common/env';
import { errorType, sanitizeLogFields } from '../common/log-sanitizer';
import { RedisConnectionProvider } from '../whatsapp/redis-connection';
import { JobsService } from './jobs.service';

export const JOBS_QUEUE_NAME = 'scheduled-jobs';

/**
 * C29 · Scheduled jobs: campaign dispatch, reminder pushes (score refresh is provided by the
 * existing ScoringScheduler on its own `lead-scores` queue).
 *
 * Idempotency across restarts and overlapping runs:
 *  - Every scheduler is registered with a stable id through `upsertJobScheduler`. BullMQ keeps
 *    exactly one schedule per id no matter how many API instances start, so there is never a
 *    duplicate schedule after a restart or a scale-up.
 *  - The worker runs with `concurrency: 1`, so a job type never executes concurrently with itself
 *    on this instance, and with one scheduler there is only one producer of these jobs.
 *  - JobsService enqueues the actual sends with stable ids (`campaign:<campaign>:<lead>`,
 *    `reminder:<task>`) and checks `getJob` before `add`, so a retry or a duplicate enqueue never
 *    sends the same message twice.
 */
export const CAMPAIGN_SCHEDULER = {
  id: 'campaign-dispatch-scheduler',
  pattern: '* * * * *',
  tz: 'Asia/Kolkata',
  job: 'campaign-dispatch',
} as const;

export const REMINDER_SCHEDULER = {
  id: 'reminder-push-scheduler',
  pattern: '* * * * *',
  tz: 'Asia/Kolkata',
  job: 'reminder-push',
} as const;

@Injectable()
export class JobScheduler implements OnModuleInit, OnModuleDestroy {
  private queue?: Queue;
  private worker?: Worker;

  constructor(
    private readonly redis: RedisConnectionProvider,
    private readonly jobs: JobsService,
    private readonly log: PinoLogger,
  ) {}

  async onModuleInit(): Promise<void> {
    if (loadEnv().JOBS_SCHEDULER === 'off') return;

    this.queue = new Queue(JOBS_QUEUE_NAME, { connection: this.redis.createConnection() });

    for (const scheduler of [CAMPAIGN_SCHEDULER, REMINDER_SCHEDULER]) {
      // Idempotent: re-registering the same id replaces the existing schedule instead of adding a
      // second one, so restarts and additional API instances cannot create duplicate schedules.
      await this.queue.upsertJobScheduler(scheduler.id, {
        pattern: scheduler.pattern,
        tz: scheduler.tz,
      }, {
        name: scheduler.job,
        opts: { removeOnComplete: 100, removeOnFail: 100 },
      });
    }

    this.worker = new Worker(
      JOBS_QUEUE_NAME,
      async (job) => this.handle(job),
      { connection: this.redis.createConnection(), concurrency: 1 },
    );
    this.worker.on('error', (error) =>
      this.log.error(sanitizeLogFields({ event: 'jobs.worker.error', errorType: errorType(error) })),
    );
    await this.worker.waitUntilReady();

    this.log.info(sanitizeLogFields({ event: 'jobs.scheduler.ready' }));
  }

  private async handle(job: Job): Promise<void> {
    const started = Date.now();
    try {
      switch (job.name) {
        case CAMPAIGN_SCHEDULER.job:
          await this.jobs.dispatchCampaigns();
          break;
        case REMINDER_SCHEDULER.job:
          await this.jobs.sendReminders();
          break;
        default:
          this.log.warn(sanitizeLogFields({ event: 'jobs.unknown_job', job: job.name }));
      }
      this.log.info(sanitizeLogFields({ event: 'jobs.job_done', job: job.name, ms: Date.now() - started }));
    } catch (error) {
      this.log.error(sanitizeLogFields({ event: 'jobs.job_failed', job: job.name, errorType: errorType(error) }));
      throw error;
    }
  }

  async onModuleDestroy(): Promise<void> {
    await this.worker?.close();
    await this.queue?.close();
  }
}
