import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const queueMocks = vi.hoisted(() => ({
  getJob: vi.fn(),
  add: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../whatsapp/job-queue', () => ({
  BullMQJobQueue: vi.fn().mockImplementation(() => queueMocks),
  WHATSAPP_JOB_NAME: 'send',
}));

import { BullMQJobQueue } from '../whatsapp/job-queue';
import { JobsService } from './jobs.service';

describe('JobsService (C29)', () => {
  let queue: BullMQJobQueue;
  let query: ReturnType<typeof vi.fn>;
  let tx: ReturnType<typeof vi.fn>;
  let db: { query: typeof query; tx: typeof tx };

  beforeEach(() => {
    vi.clearAllMocks();
    query = vi.fn();
    // Every tx call hands the shared `query` mock to the callback, so a single sequence of
    // mockResolvedValueOnce drives tenants -> campaigns/reminders -> leads -> inserts.
    tx = vi.fn(async (_tenantId: string, fn: (client: { query: typeof query }) => Promise<unknown>) =>
      fn({ query }));
    db = { query, tx } as never;
    // Use the mock object directly (re-creating the class after clearAllMocks loses the mock impl).
    queue = queueMocks as unknown as BullMQJobQueue;
    queueMocks.getJob.mockResolvedValue(undefined);
  });

  afterEach(() => vi.restoreAllMocks());

  function tenantsOf(...ids: string[]) {
    // DbService.query returns the row array directly (see db.service.ts).
    return ids.map((id) => ({ id }));
  }

  it('dispatches an approved due campaign to matching leads and enqueues stable-id send jobs', async () => {
    const tenant = 'tenant-1';
    const campaignId = 'campaign-1';
    const leadId = 'lead-1';

    query
      .mockResolvedValueOnce(tenantsOf(tenant)) // tenants
      .mockResolvedValueOnce({ rows: [{ id: campaignId, name: 'Spring', segment: { match: 'all' as const, conditions: [{ field: 'temp', op: 'eq', value: 'Hot' }] }, template_name: 'tpl', scheduled_at: new Date(), created_by: null }], rowCount: 1 }) // campaigns
      .mockResolvedValueOnce({ rows: [{ id: leadId, phone: '+919999999999', owner_id: 'owner-1', temp: 'Hot' }], rowCount: 1 }) // leads
      .mockResolvedValueOnce({ rows: [], rowCount: 1 }) // insert message (on conflict do nothing -> inserted)
      .mockResolvedValueOnce({ rows: [], rowCount: 1 }); // insert outbox

    const service = new JobsService(db as never, queue as never);
    const out = await service.dispatchCampaigns();

    expect(out.campaigns).toBe(1);
    expect(out.messages).toBe(1);
    expect(queue.add).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: tenant,
        messageId: expect.any(String),
        requestId: `campaign:${campaignId}:${leadId}`,
        outboxId: expect.any(String),
      }),
      expect.any(String),
    );
  });

  it('skips leads that do not match the campaign segment', async () => {
    const tenant = 'tenant-1';
    const campaignId = 'campaign-2';
    const coldLead = 'lead-cold';

    query
      .mockResolvedValueOnce(tenantsOf(tenant)) // tenants
      .mockResolvedValueOnce({ rows: [{ id: campaignId, name: 'C', segment: { match: 'all' as const, conditions: [{ field: 'temp', op: 'eq', value: 'Hot' }] }, template_name: null, scheduled_at: new Date(), created_by: null }], rowCount: 1 }) // campaigns
      .mockResolvedValueOnce({ rows: [{ id: coldLead, phone: '+911111111111', owner_id: 'owner-1', temp: 'Cold' }], rowCount: 1 }); // leads (cold, no match)

    const service = new JobsService(db as never, queue as never);
    const out = await service.dispatchCampaigns();

    expect(out.campaigns).toBe(1);
    expect(out.messages).toBe(0);
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('does not dispatch a campaign that is not approved or not yet due', async () => {
    const tenant = 'tenant-1';

    query
      .mockResolvedValueOnce(tenantsOf(tenant)) // tenants
      .mockResolvedValueOnce({ rows: [], rowCount: 0 }); // campaigns (none approved/due)

    const service = new JobsService(db as never, queue as never);
    const out = await service.dispatchCampaigns();

    expect(out.campaigns).toBe(0);
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('is idempotent: getJob check prevents duplicate enqueue on re-run', async () => {
    const tenant = 'tenant-1';
    const campaignId = 'campaign-3';
    const leadId = 'lead-3';

    query
      .mockResolvedValueOnce(tenantsOf(tenant)) // tenants
      .mockResolvedValueOnce({ rows: [{ id: campaignId, name: 'R', segment: { match: 'all' as const, conditions: [] }, template_name: null, scheduled_at: new Date(), created_by: null }], rowCount: 1 }) // campaigns
      .mockResolvedValueOnce({ rows: [{ id: leadId, phone: '+912222222222', owner_id: 'owner-1', temp: 'Warm' }], rowCount: 1 }) // leads
      .mockResolvedValueOnce({ rows: [], rowCount: 1 }) // insert message
      .mockResolvedValueOnce({ rows: [], rowCount: 1 }); // insert outbox

    queueMocks.getJob.mockResolvedValue({ id: 'outbox-3' } as never); // job already exists

    const service = new JobsService(db as never, queue as never);
    await service.dispatchCampaigns();

    expect(queue.add).not.toHaveBeenCalled();
  });

  it('sends a reminder for a due open task', async () => {
    const tenant = 'tenant-1';
    const taskId = 'task-1';
    const leadId = 'lead-1';

    query
      .mockResolvedValueOnce(tenantsOf(tenant)) // tenants
      .mockResolvedValueOnce({ rows: [{ id: taskId, title: 'Call client', lead_id: leadId, due_at: new Date() }], rowCount: 1 }) // tasks
      .mockResolvedValueOnce({ rows: [], rowCount: 0 }) // no existing reminder message -> insert
      .mockResolvedValueOnce({ rows: [], rowCount: 1 }); // insert outbox

    const service = new JobsService(db as never, queue as never);
    const out = await service.sendReminders();

    expect(out.reminders).toBe(1);
    expect(queue.add).toHaveBeenCalledTimes(1);
  });

  it('skips a reminder whose message was already sent', async () => {
    const tenant = 'tenant-1';
    const taskId = 'task-2';

    query
      .mockResolvedValueOnce(tenantsOf(tenant)) // tenants
      .mockResolvedValueOnce({ rows: [{ id: taskId, title: 'Call client', lead_id: 'lead-2', due_at: new Date() }], rowCount: 1 }) // tasks
      .mockResolvedValueOnce({ rows: [{ status: 'sent' }], rowCount: 1 }); // already reminded -> skip

    const service = new JobsService(db as never, queue as never);
    const out = await service.sendReminders();

    expect(out.reminders).toBe(0);
    expect(queue.add).not.toHaveBeenCalled();
  });
});
