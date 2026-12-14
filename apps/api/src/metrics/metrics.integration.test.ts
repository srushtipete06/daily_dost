import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NestFactory } from '@nestjs/core';
import type { AddressInfo } from 'node:net';
import { MetricsModule } from './metrics.module';
import { MetricsService } from './metrics.service';

const testToken = 'metrics-test-token-12345678901234567890';

describe('Prometheus scrape endpoint', () => {
  let app: Awaited<ReturnType<typeof NestFactory.create>>;
  let metrics: MetricsService;
  let baseUrl: string;
  let previousToken: string | undefined;

  beforeAll(async () => {
    previousToken = process.env.METRICS_TOKEN;
    process.env.METRICS_TOKEN = testToken;
    app = await NestFactory.create(MetricsModule, { logger: ['error'] });
    await app.listen(0, '127.0.0.1');
    const address = app.getHttpServer().address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}`;
    metrics = app.get(MetricsService);
    metrics.countRejectedMutation('forbidden');
    metrics.observeSyncOperation('push', 0.1);
    metrics.setWhatsappQueueDepth(2);
  });

  afterAll(async () => {
    await app.close();
    if (previousToken === undefined) delete process.env.METRICS_TOKEN;
    else process.env.METRICS_TOKEN = previousToken;
  });

  it('serves Prometheus text with only aggregate application metrics', async () => {
    const response = await fetch(`${baseUrl}/metrics`, {
      headers: { authorization: `Bearer ${testToken}` },
    });
    const output = await response.text();

    expect(response.status, output).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/plain; version=0.0.4');
    expect(output).toContain('simplecrm_sync_mutations_rejected_total{reason="forbidden"} 1');
    expect(output).toContain('simplecrm_sync_operation_duration_seconds_count{operation="push"} 1');
    expect(output).toContain('simplecrm_whatsapp_job_queue_depth 2');
    expect(output).not.toContain(testToken);
    expect(output).not.toContain('tenant_id');
    expect(output).not.toContain('request_id');
  });

  it('rejects scrape requests without the configured bearer token', async () => {
    const response = await fetch(`${baseUrl}/metrics`);
    expect(response.status).toBe(401);
  });
});
