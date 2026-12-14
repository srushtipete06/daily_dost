import { Inject, Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Job, Queue, QueueEvents } from 'bullmq';
import { PinoLogger } from 'nestjs-pino';
import { MetricsService } from '../metrics/metrics.service';
import { errorType, sanitizeLogFields } from '../common/log-sanitizer';
import { RedisConnectionProvider } from './redis-connection';
import { WhatsappJob } from './whatsapp-job';

export interface JobQueue<T> {
  add(data: T, jobId?: string): Promise<void>;
}

export const WHATSAPP_JOB_QUEUE = Symbol('WHATSAPP_JOB_QUEUE');
export const WHATSAPP_QUEUE_NAME = 'whatsapp';
export const WHATSAPP_JOB_NAME = 'send';

const DEFAULT_JOB_OPTIONS = {
  attempts: 4,
  backoff: { type: 'exponential' as const, delay: 4_000 },
};

@Injectable()
export class BullMQJobQueue implements JobQueue<WhatsappJob>, OnModuleInit, OnModuleDestroy {
  private queue?: Queue<WhatsappJob>;
  private events?: QueueEvents;
  private depthRefresh = Promise.resolve();
  private initialization?: Promise<void>;

  constructor(
    private readonly redis: RedisConnectionProvider,
    private readonly metrics: MetricsService,
    @Inject(PinoLogger) private readonly log: PinoLogger,
  ) {}

  async onModuleInit(): Promise<void> {
    await this.initialize();
  }

  async initialize(): Promise<void> {
    if (this.initialization) return this.initialization;
    this.queue = new Queue<WhatsappJob>(WHATSAPP_QUEUE_NAME, {
      connection: this.redis.createConnection(),
      defaultJobOptions: DEFAULT_JOB_OPTIONS,
    });
    this.events = new QueueEvents(WHATSAPP_QUEUE_NAME, {
      connection: this.redis.createConnection(),
    });

    this.events.on('waiting', () => this.scheduleDepthRefresh());
    this.events.on('active', () => this.scheduleDepthRefresh());
    this.events.on('completed', () => this.scheduleDepthRefresh());
    this.events.on('failed', () => this.scheduleDepthRefresh());
    this.events.on('delayed', () => this.scheduleDepthRefresh());
    this.events.on('stalled', () => this.scheduleDepthRefresh());
    this.events.on('error', (error) => this.log.error(sanitizeLogFields({
      event: 'whatsapp.queue_events.error',
      errorType: errorType(error),
    })));

    this.initialization = Promise.all([this.queue.waitUntilReady(), this.events.waitUntilReady()])
      .then(() => this.refreshDepth())
      .catch(async (error: unknown) => {
        try {
          await this.closeResources();
        } catch (closeError) {
          throw new AggregateError([error, closeError], 'Failed to initialize and close WhatsApp queue');
        }
        throw error;
      });
    return this.initialization;
  }

  async add(data: WhatsappJob, jobId?: string): Promise<void> {
    if (!this.queue) throw new Error('WhatsApp BullMQ queue is not initialized');
    if (jobId) await this.queue.add(WHATSAPP_JOB_NAME, data, { jobId });
    else await this.queue.add(WHATSAPP_JOB_NAME, data);
    this.scheduleDepthRefresh();
  }

  async getJob(jobId: string): Promise<Job<WhatsappJob> | undefined> {
    if (!this.queue) throw new Error('WhatsApp BullMQ queue is not initialized');
    return this.queue.getJob(jobId);
  }

  async getExistingJobs(): Promise<Job<WhatsappJob>[]> {
    if (!this.queue) throw new Error('WhatsApp BullMQ queue is not initialized');
    const jobs: Job<WhatsappJob>[] = [];
    const states = ['waiting', 'active', 'delayed', 'paused', 'waiting-children', 'prioritized', 'failed', 'completed'] as const;
    const pageSize = 500;
    for (const state of states) {
      for (let start = 0; ; start += pageSize) {
        const page = await this.queue.getJobs([state], start, start + pageSize - 1, true);
        jobs.push(...page);
        if (page.length < pageSize) break;
      }
    }
    return jobs;
  }

  async onModuleDestroy(): Promise<void> {
    await this.closeResources();
  }

  private scheduleDepthRefresh(): void {
    this.depthRefresh = this.depthRefresh
      .then(() => this.refreshDepth())
      .catch((error: unknown) => {
        this.log.error(sanitizeLogFields({
          event: 'whatsapp.queue_depth.refresh_failed',
          errorType: errorType(error),
        }));
      });
  }

  private async refreshDepth(): Promise<void> {
    if (!this.queue) return;
    const counts = await this.queue.getJobCounts('waiting', 'delayed', 'waiting-children');
    this.metrics.setWhatsappQueueDepth(counts.waiting + counts.delayed + counts['waiting-children']);
  }

  private async closeResources(): Promise<void> {
    const resources = [this.events, this.queue].filter((resource) => resource !== undefined);
    this.events = undefined;
    this.queue = undefined;
    const results = await Promise.allSettled(resources.map((resource) => resource.close()));
    const errors = results.flatMap((result) => result.status === 'rejected' ? [result.reason] : []);
    this.initialization = undefined;
    if (errors.length) throw new AggregateError(errors, 'Failed to close WhatsApp BullMQ queue resources');
  }
}

export function isFinalQueueFailure(job: Job<WhatsappJob> | undefined): job is Job<WhatsappJob> {
  return !!job && job.attemptsMade >= (job.opts.attempts ?? 1);
}
