import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { Logger, LoggerModule } from 'nestjs-pino';
import { afterEach, describe, expect, it } from 'vitest';
import { AllExceptionsFilter } from './exceptions.filter';
import { pinoHttpOptions } from './logging';

@Module({ imports: [LoggerModule.forRoot({ pinoHttp: pinoHttpOptions })] })
class LoggerTestModule {}

describe('Nest Pino bootstrap logger scope', () => {
  let app: Awaited<ReturnType<typeof NestFactory.create>> | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  it('uses the singleton Logger adapter for Nest and the global exception filter', async () => {
    app = await NestFactory.create(LoggerTestModule, { logger: false });
    const logger = app.get(Logger);

    expect(logger).toBeDefined();
    expect(typeof logger.error).toBe('function');

    app.useLogger(logger);
    app.useGlobalFilters(new AllExceptionsFilter(logger));
    await app.init();
  });
});
