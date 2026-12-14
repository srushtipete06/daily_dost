import 'reflect-metadata';
import { config } from 'dotenv';
import { resolve } from 'path';
config({ path: resolve(__dirname, '../../../.env') });

import { NestFactory } from '@nestjs/core';
import { Logger } from 'nestjs-pino';
import helmet from 'helmet';
import { AppModule } from './app.module';
import { AllExceptionsFilter } from './common/exceptions.filter';
import { loadEnv } from './common/env';
import { initializeSentry } from './common/sentry';

async function bootstrap() {
  // A2: fail at boot, naming every bad or missing variable, rather than at the first request.
  const env = loadEnv();
  initializeSentry(env);
  // rawBody: needed to verify the WhatsApp webhook HMAC
  const app = await NestFactory.create(AppModule, { rawBody: true, bufferLogs: true });
  app.enableShutdownHooks();
  const logger = app.get(Logger);
  app.useLogger(logger);
  app.use(helmet());
  app.enableCors({ origin: true, credentials: false }); // tighten to known origins in production
  app.useGlobalFilters(new AllExceptionsFilter(logger));
  await app.listen(env.PORT);
  logger.log({ event: 'api.started', port: env.PORT });
}
bootstrap();
