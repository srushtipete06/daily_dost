import { Module } from '@nestjs/common';
import { WhatsappModule } from '../whatsapp/whatsapp.module';
import { JobScheduler } from './jobs.scheduler';
import { JobsService } from './jobs.service';

@Module({
  imports: [WhatsappModule],
  providers: [JobsService, JobScheduler],
  exports: [JobsService],
})
export class JobsModule {}
