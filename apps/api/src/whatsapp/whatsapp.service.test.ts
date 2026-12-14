import { afterEach, describe, expect, it, vi } from 'vitest';

const sentryMock = vi.hoisted(() => ({
  init: vi.fn(),
  captureException: vi.fn(),
}));
const cryptoMock = vi.hoisted(() => ({ decrypt: vi.fn(() => 'test-provider-token') }));

vi.mock('@sentry/nestjs', () => sentryMock);
vi.mock('../common/crypto', () => cryptoMock);

import { WhatsappService } from './whatsapp.service';
import { PermanentWhatsappError } from './whatsapp-failure';

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe('WhatsApp queue processing', () => {
  it('logs and reports a terminal failure with the originating request ID', () => {
    const requestId = 'req-client-1234';
    const error = new Error('private provider response');
    const log = { error: vi.fn(), warn: vi.fn() };
    const queue = { add: vi.fn().mockResolvedValue(undefined) };
    const whatsapp = new WhatsappService({} as never, log as never, queue as never);
    const job = { tenantId: 'tenant', messageId: 'message', requestId };

    whatsapp.reportFinalQueueFailure(error, job, 4);

    expect(log.error).toHaveBeenCalledWith(expect.objectContaining({
      event: 'whatsapp.queue_job.failed',
      requestId,
      attempt: 4,
      errorType: 'Error',
    }));
    expect(sentryMock.captureException).toHaveBeenCalledTimes(1);
    expect(sentryMock.captureException).toHaveBeenCalledWith(error, {
      tags: { request_id: requestId, operation: 'whatsapp_queue_job' },
    });
  });

  it('claims a persisted outbox event before sending and releases the claim', async () => {
    const claim = {
      kind: 'claimed' as const,
      tenantId: 'tenant',
      messageId: 'message',
      outboxId: 'outbox',
      requestId: 'request',
      token: 'claim-token',
    };
    const outbox = {
      claimDelivery: vi.fn().mockResolvedValue(claim),
      completeReplay: vi.fn().mockResolvedValue(undefined),
      releaseDelivery: vi.fn().mockResolvedValue(undefined),
    };
    const whatsapp = new WhatsappService({} as never, { error: vi.fn(), warn: vi.fn() } as never, outbox as never);
    const send = vi.spyOn(whatsapp, 'send').mockResolvedValue(undefined);
    const job = { tenantId: 'tenant', messageId: 'message', requestId: 'request', outboxId: 'outbox' };

    await whatsapp.processQueuedMessage(job);

    expect(outbox.claimDelivery).toHaveBeenCalledWith(job);
    expect(send).toHaveBeenCalledWith('tenant', 'message');
    expect(outbox.releaseDelivery).toHaveBeenCalledWith(claim);
  });

  it('does not send a job whose outbox event is not claimable', async () => {
    const outbox = {
      claimDelivery: vi.fn().mockResolvedValue({ kind: 'busy' }),
      releaseDelivery: vi.fn(),
    };
    const whatsapp = new WhatsappService({} as never, { error: vi.fn(), warn: vi.fn() } as never, outbox as never);
    const send = vi.spyOn(whatsapp, 'send');

    await whatsapp.processQueuedMessage({
      tenantId: 'tenant',
      messageId: 'message',
      requestId: 'request',
      outboxId: 'outbox',
    });

    expect(send).not.toHaveBeenCalled();
    expect(outbox.releaseDelivery).not.toHaveBeenCalled();
  });

  it('records permanent business/provider failures without retrying the BullMQ job', async () => {
    const claim = {
      kind: 'claimed' as const,
      tenantId: 'tenant',
      messageId: 'message',
      outboxId: 'outbox',
      requestId: 'request',
      token: 'claim-token',
    };
    const outbox = {
      claimDelivery: vi.fn().mockResolvedValue(claim),
      recordTerminalFailure: vi.fn().mockResolvedValue(undefined),
      completeReplay: vi.fn().mockResolvedValue(undefined),
      releaseDelivery: vi.fn().mockResolvedValue(undefined),
    };
    const whatsapp = new WhatsappService({} as never, { error: vi.fn(), warn: vi.fn() } as never, outbox as never);
    vi.spyOn(whatsapp, 'send').mockRejectedValue(new PermanentWhatsappError('business_rule', 'no_opt_in'));

    await expect(whatsapp.processQueuedMessage({
      tenantId: 'tenant', messageId: 'message', requestId: 'request', outboxId: 'outbox',
    }, 1, 4)).resolves.toBeUndefined();
    expect(outbox.recordTerminalFailure).toHaveBeenCalledWith(
      claim,
      expect.any(PermanentWhatsappError),
      1,
    );
    expect(outbox.releaseDelivery).toHaveBeenCalledWith(claim);
  });

  it('records retry exhaustion on the final attempt and still surfaces the failure to BullMQ', async () => {
    const claim = {
      kind: 'claimed' as const,
      tenantId: 'tenant',
      messageId: 'message',
      outboxId: 'outbox',
      requestId: 'request',
      token: 'claim-token',
    };
    const outbox = {
      claimDelivery: vi.fn().mockResolvedValue(claim),
      recordTerminalFailure: vi.fn().mockResolvedValue(undefined),
      releaseDelivery: vi.fn().mockResolvedValue(undefined),
    };
    const whatsapp = new WhatsappService({} as never, { error: vi.fn(), warn: vi.fn() } as never, outbox as never);
    const transient = new Error('provider timeout');
    vi.spyOn(whatsapp, 'send').mockRejectedValue(transient);

    await expect(whatsapp.processQueuedMessage({
      tenantId: 'tenant', messageId: 'message', requestId: 'request', outboxId: 'outbox',
    }, 3, 4)).rejects.toBe(transient);
    expect(outbox.recordTerminalFailure).not.toHaveBeenCalled();

    await expect(whatsapp.processQueuedMessage({
      tenantId: 'tenant', messageId: 'message', requestId: 'request', outboxId: 'outbox',
    }, 4, 4)).rejects.toBe(transient);
    expect(outbox.recordTerminalFailure).toHaveBeenCalledWith(claim, transient, 4);
  });

  it('classifies permanent provider 4xx errors without retaining raw response bodies', async () => {
    const client = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes('from messages')) {
          return { rows: [{ status: 'queued', lead_id: 'lead', template_name: null, body: 'hello' }] };
        }
        return { rows: [{ phone: '+1234567890', wa_opt_in: true, last_inbound_at: new Date().toISOString() }] };
      }),
    };
    const db = {
      tx: vi.fn(async (_tenantId: string, fn: (connection: typeof client) => Promise<unknown>) => fn(client)),
      query: vi.fn().mockResolvedValue([{ phone_number_id: 'phone-id', token_enc: 'encrypted' }]),
    };
    const whatsapp = new WhatsappService(db as never, { error: vi.fn(), warn: vi.fn() } as never, {} as never);
    const rawResponse = vi.fn().mockResolvedValue('raw provider response with secret token');
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      status: 400,
      ok: false,
      text: rawResponse,
    }));

    await expect(whatsapp.send('tenant', 'message')).rejects.toMatchObject({
      name: 'PermanentWhatsappError',
      category: 'provider_rejected',
      code: 'provider_http_400',
      httpStatus: 400,
    });
    expect(rawResponse).not.toHaveBeenCalled();
  });
});
