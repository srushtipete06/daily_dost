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

  // A25: Security headers - helmet with enhanced configuration
  app.use(helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", 'data:', 'https:'],
        connectSrc: ["'self'", 'https:'],
        fontSrc: ["'self'"],
        objectSrc: ["'none'"],
        mediaSrc: ["'self'"],
        frameSrc: ["'none'"],
      },
    },
    crossOriginEmbedderPolicy: false,
  }));

  // A25: CORS - tighten to known origins in production (required there; dev defaults to localhost)
  const devDefaults = ['http://localhost:5173', 'http://localhost:3001', 'http://127.0.0.1:5173'];
  const allowedOrigins =
    env.NODE_ENV === 'production'
      ? env.ALLOWED_ORIGINS
      : env.ALLOWED_ORIGINS.length > 0
        ? env.ALLOWED_ORIGINS
        : devDefaults;
  app.enableCors({
    origin: allowedOrigins,
    credentials: false, // JWT in Authorization header, no cookies needed
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Request-ID'],
    maxAge: 86400, // 24 hours preflight cache
  });

  app.useGlobalFilters(new AllExceptionsFilter(logger));
  await app.listen(env.PORT);
  logger.log({ event: 'api.started', port: env.PORT, allowedOrigins });
}
bootstrap();
