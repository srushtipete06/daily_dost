import { Module } from '@nestjs/common';
import { MetricsAccessGuard, MetricsController } from './metrics.controller';
import { MetricsService } from './metrics.service';
import { SyncMetricsInterceptor } from './sync-metrics.interceptor';

@Module({
  controllers: [MetricsController],
  providers: [MetricsAccessGuard, MetricsService, SyncMetricsInterceptor],
  exports: [MetricsService, SyncMetricsInterceptor],
})
export class MetricsModule {}
