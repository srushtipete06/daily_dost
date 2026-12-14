import { Module } from '@nestjs/common';
import { MetricsModule } from '../metrics/metrics.module';
import { SyncController } from './sync.controller';
import { SyncService } from './sync.service';

@Module({ imports: [MetricsModule], controllers: [SyncController], providers: [SyncService], exports: [SyncService] })
export class SyncModule {}
