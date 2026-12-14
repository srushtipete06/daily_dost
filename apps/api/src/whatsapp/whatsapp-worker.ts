import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { DelayedError, Job, Worker } from 'bullmq';
import { PinoLogger } from 'nestjs-pino';
import { errorType, sanitizeLogFields } from '../common/log-sanitizer';
import { RedisConnectionProvider } from './redis-connection';
import { BullMQJobQueue, isFinalQueueFailure, WHATSAPP_QUEUE_NAME } from './job-queue';
import { WhatsappService } from './whatsapp.service';
import { WhatsappJob } from './whatsapp-job';
import { WhatsappOutboxService } from './whatsapp-outbox';

@Injectable()
export class WhatsappWorker implements OnModuleInit, OnModuleDestroy {
  private worker?: Worker<WhatsappJob>;

  constructor(
    private readonly redis: RedisConnectionProvider,
    private readonly queue: BullMQJobQueue,
    private readonly outbox: WhatsappOutboxService,
    private readonly whatsapp: WhatsappService,
    private readonly log: PinoLogger,
  ) {}

  async onModuleInit(): Promise<void> {
    try {
      await this.queue.initialize();
      await this.outbox.initialize();
      this.worker = new Worker<WhatsappJob>(
        WHATSAPP_QUEUE_NAME,
        async (job, token) => {
          const result = await this.whatsapp.processQueuedMessage(
            job.data,
            job.attemptsMade + 1,
            job.opts.attempts ?? 4,
          );
          if (result?.kind === 'busy') {
            await job.moveToDelayed(Date.now() + result.retryAfterMs, token);
            throw new DelayedError();
          }
        },
        { connection: this.redis.createConnection() },
      );
      this.worker.on('failed', (job, error) => {
        if (isFinalQueueFailure(job)) {
          this.whatsapp.reportFinalQueueFailure(error, job.data, job.attemptsMade);
        }
      });
      this.worker.on('error', (error) => this.log.error(sanitizeLogFields({
        event: 'whatsapp.worker.error',
        errorType: errorType(error),
      })));
      await this.worker.waitUntilReady();
    } catch (error) {
      const worker = this.worker;
      this.worker = undefined;
      const cleanup = await Promise.allSettled([
        ...(worker ? [worker.close()] : []),
        this.outbox.stop(),
        this.queue.onModuleDestroy(),
      ]);
      const closeErrors = cleanup.flatMap((result) => result.status === 'rejected' ? [result.reason] : []);
      if (closeErrors.length) throw new AggregateError([error, ...closeErrors], 'Failed to initialize and close WhatsApp worker');
      throw error;
    }
  }

  async onModuleDestroy(): Promise<void> {
    const worker = this.worker;
    this.worker = undefined;
    const cleanup = await Promise.allSettled([
      this.outbox.stop(),
      ...(worker ? [worker.close()] : []),
    ]);
    const errors = cleanup.flatMap((result) => result.status === 'rejected' ? [result.reason] : []);
    if (errors.length) throw new AggregateError(errors, 'Failed to stop WhatsApp worker and outbox');
  }
}
