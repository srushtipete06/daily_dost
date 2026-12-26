import { Module } from '@nestjs/common';
import { MetricsModule } from '../metrics/metrics.module';
import { loadEnv } from '../common/env';
import Redis, { RedisOptions } from 'ioredis';
import { WhatsappController } from './whatsapp.controller';
import { WhatsappService } from './whatsapp.service';
import { BullMQJobQueue, WHATSAPP_JOB_QUEUE } from './job-queue';
import { REDIS_CLIENT_FACTORY, REDIS_URL, RedisConnectionProvider } from './redis-connection';
import { WhatsappWorker } from './whatsapp-worker';
import { WhatsappOutboxService } from './whatsapp-outbox';

@Module({
  imports: [MetricsModule],
  controllers: [WhatsappController],
  providers: [
    { provide: REDIS_URL, useFactory: () => loadEnv().REDIS_URL },
    { provide: REDIS_CLIENT_FACTORY, useValue: (url: string, options: RedisOptions) => new Redis(url, options) },
    RedisConnectionProvider,
    BullMQJobQueue,
    { provide: WHATSAPP_JOB_QUEUE, useExisting: BullMQJobQueue },
    WhatsappOutboxService,
    WhatsappWorker,
    WhatsappService,
  ],
  exports: [WhatsappService, RedisConnectionProvider, BullMQJobQueue],
})
export class WhatsappModule {}
