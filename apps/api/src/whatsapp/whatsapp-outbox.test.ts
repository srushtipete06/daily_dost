import { afterEach, describe, expect, it, vi } from 'vitest';
import { WhatsappOutboxService } from './whatsapp-outbox';

afterEach(() => vi.restoreAllMocks());

describe('WhatsappOutboxService startup reconciliation', () => {
  it('links an existing legacy Redis job to the outbox instead of publishing a duplicate', async () => {
    let stored: { id: string; request_id: string; published_at: null } | undefined;
    const legacyJob = {
      id: 'legacy-job-id',
      data: { tenantId: 'tenant', messageId: 'message', requestId: 'request-from-job' },
      updateData: vi.fn().mockResolvedValue(undefined),
    };
    const queue = {
      initialize: vi.fn().mockResolvedValue(undefined),
      getExistingJobs: vi.fn().mockResolvedValue([legacyJob]),
      getJob: vi.fn().mockResolvedValue(legacyJob),
      add: vi.fn(),
    };
    const query = vi.fn(async (sql: string, params: unknown[] = []) => {
      if (sql.includes('select m.id as message_id')) {
        return {
          rows: [{ message_id: 'message', outbox_id: null, request_id: null, published_at: null }],
          rowCount: 1,
        };
      }
      if (sql.startsWith('insert into whatsapp_job_outbox')) {
        stored = { id: String(params[0]), request_id: String(params[3]), published_at: null };
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes('select id, request_id, published_at')) {
        return { rows: [stored], rowCount: 1 };
      }
      if (sql.includes('with candidates as')) return { rows: [], rowCount: 0 };
      return { rows: [], rowCount: 1 };
    });
    const db = {
      query: vi.fn().mockResolvedValue([{ id: 'tenant' }]),
      tx: vi.fn(async (_tenantId: string, fn: (client: { query: typeof query }) => Promise<unknown>) =>
        fn({ query })),
    };
    const service = new WhatsappOutboxService(db as never, queue as never, { error: vi.fn() } as never);

    await service.initialize();
    await service.stop();

    expect(legacyJob.updateData).toHaveBeenCalledWith(expect.objectContaining({
      tenantId: 'tenant',
      messageId: 'message',
      requestId: 'request-from-job',
      outboxId: expect.any(String),
    }));
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('marks an existing stable-ID Redis job published without adding a duplicate', async () => {
    const outboxRow = {
      id: 'stable-outbox-id',
      tenant_id: 'tenant',
      message_id: 'message',
      request_id: 'request',
    };
    const existingJob = {
      id: outboxRow.id,
      data: {
        tenantId: outboxRow.tenant_id,
        messageId: outboxRow.message_id,
        requestId: outboxRow.request_id,
        outboxId: outboxRow.id,
      },
      updateData: vi.fn(),
    };
    const queue = {
      initialize: vi.fn().mockResolvedValue(undefined),
      getExistingJobs: vi.fn().mockResolvedValue([]),
      getJob: vi.fn().mockResolvedValue(existingJob),
      add: vi.fn(),
    };
    const query = vi.fn(async (sql: string) => {
      if (sql.includes('select m.id as message_id')) return { rows: [], rowCount: 0 };
      if (sql.includes('whatsapp_job_dlq')) return { rows: [], rowCount: 0 };
      if (sql.includes('with candidates as')) return { rows: [outboxRow], rowCount: 1 };
      return { rows: [], rowCount: 1 };
    });
    const db = {
      query: vi.fn().mockResolvedValue([{ id: 'tenant' }]),
      tx: vi.fn(async (_tenantId: string, fn: (client: { query: typeof query }) => Promise<unknown>) =>
        fn({ query })),
    };
    const service = new WhatsappOutboxService(db as never, queue as never, { error: vi.fn() } as never);

    await service.initialize();
    await service.stop();

    expect(queue.getJob).toHaveBeenCalledWith(outboxRow.id);
    expect(existingJob.updateData).not.toHaveBeenCalled();
    expect(queue.add).not.toHaveBeenCalled();
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining('set bull_job_id = $4'),
      ['tenant', outboxRow.id, expect.any(String), outboxRow.id],
    );
  });
});
