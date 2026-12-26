import { Controller, Get, Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { AuthModule } from './auth/auth.module';
import { Public } from './auth/decorators';
import { DbModule } from './db/db.module';
import { DocsModule } from './docs/docs.module';
import { LeadsModule } from './leads/leads.module';
import { MarketingModule } from './marketing/marketing.module';
import { ScoringModule } from './scoring/scoring.module';
import { RecordsModule } from './records/records.module';
import { SyncModule } from './sync/sync.module';
import { TenantModule } from './tenant/tenant.module';
import { WhatsappModule } from './whatsapp/whatsapp.module';
import { AuditModule } from './audit/audit.module';
import { JobsModule } from './jobs/jobs.module';
import { LoggerModule } from 'nestjs-pino';
import { MetricsModule } from './metrics/metrics.module';
import { PushModule } from './push/push.module';
import { pinoHttpOptions } from './common/logging';

@Controller('health')
class HealthController {
  @Public() @Get() ok() { return { ok: true, time: new Date().toISOString() }; }
}

@Module({
  imports: [
    LoggerModule.forRoot({ pinoHttp: pinoHttpOptions }),
    ThrottlerModule.forRoot([{ ttl: 60_000, limit: 300 }]),
    DbModule, TenantModule, AuthModule, MetricsModule, SyncModule, RecordsModule, LeadsModule, WhatsappModule, MarketingModule, ScoringModule, AuditModule, JobsModule, PushModule, DocsModule,
  ],
  controllers: [HealthController],
  providers: [{ provide: APP_GUARD, useClass: ThrottlerGuard }],
})
export class AppModule {}
