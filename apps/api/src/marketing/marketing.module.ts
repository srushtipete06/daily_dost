import { Module } from '@nestjs/common';
import { SyncModule } from '../sync/sync.module';
import { MarketingController } from './marketing.controller';
import { MarketingService } from './marketing.service';
import { AiGateway } from './ai-gateway';

@Module({ imports: [SyncModule], controllers: [MarketingController], providers: [MarketingService, AiGateway], exports: [AiGateway] })
export class MarketingModule {}
