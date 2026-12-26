import { Injectable } from '@nestjs/common';
import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import { DbService } from '../db/db.service';
import { BullMQJobQueue } from '../whatsapp/job-queue';
import { type WhatsappJob } from '../whatsapp/whatsapp-job';
import { matchesSegment, type Segment } from '@simplecrm/shared';

const REMINDER_NAMESPACE = 'simplecrm:reminder';
const CAMPAIGN_MESSAGE_NAMESPACE = 'simplecrm:campaign-message';
const CAMPAIGN_OUTBOX_NAMESPACE = 'simplecrm:campaign-outbox';

/** Deterministic UUID v5 so a re-run never creates a duplicate message or outbox row. */
function deterministicUUID(namespace: string, name: string): string {
  const hash = createHash('sha1').update(`${namespace}\0${name}`).digest();
  const bytes = [...hash];
  bytes[6] = (bytes[6] & 0x0f) | 0x50; // version 5
  bytes[8] = (bytes[8] & 0x3f) | 0x80; // RFC 4122 variant
  const hex = bytes.map((b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

interface CampaignRow {
  id: string;
  name: string;
  segment: unknown;
  template_name: string | null;
  scheduled_at: Date | null;
  created_by: string | null;
}

interface LeadRow {
  id: string;
  phone: string | null;
  ownerId: string | null;
  stage: string | null;
  temp: string | null;
  source: string | null;
  company: string | null;
  tags: unknown[];
  valueMinor: number | null;
}

interface TaskRow {
  id: string;
  title: string;
  lead_id: string | null;
  due_at: Date | null;
}

@Injectable()
export class JobsService {
  constructor(
    private readonly db: DbService,
    private readonly queue: BullMQJobQueue,
  ) {}

  /**
   * C29 · Campaign dispatch. Every minute, dispatch approved campaigns whose `scheduled_at` has
   * passed. For each lead matching the campaign segment, create a templated outbound message and
   * enqueue a WhatsApp send job with a stable id, then mark the campaign `dispatched`.
   *
   * Idempotent across restarts and overlapping runs:
   *  - Message and outbox ids are deterministic per (campaign, lead), so `ON CONFLICT DO NOTHING`
   *    makes a re-run skip leads already queued.
   *  - Send jobs use the outbox id as the BullMQ job id, and `getJob` is checked before `add`,
   *    so a job is never enqueued twice.
   *  - A campaign is flipped to `dispatched` only after all its leads are queued, so a crash
   *    mid-campaign re-queues only the remaining (not-yet-queued) leads on the next run.
   */
  async dispatchCampaigns(): Promise<{ campaigns: number; messages: number }> {
    let campaigns = 0;
    let messages = 0;

    for (const { id: tenantId } of await this.db.query<{ id: string }>('select id from tenants order by id')) {
      const result = await this.db.tx(tenantId, async (client) => {
        const due = (await client.query<CampaignRow>(
          `select id, name, segment, template_name, scheduled_at, created_by
             from campaigns
            where status = 'approved' and scheduled_at is not null and scheduled_at <= now()`,
          [],
        )).rows;

        let tenantMessages = 0;
        for (const campaign of due) {
          const segment = campaign.segment as Segment | undefined;
          const leads = await this.selectLeads(client);
          const matching = segment ? leads.filter((l) => matchesSegment(segment, l as unknown as Record<string, unknown>)) : leads;

          for (const lead of matching) {
            if (!lead.phone) continue;
            const messageId = deterministicUUID(CAMPAIGN_MESSAGE_NAMESPACE, `${campaign.id}:${lead.id}`);
            const outboxId = deterministicUUID(CAMPAIGN_OUTBOX_NAMESPACE, `${campaign.id}:${lead.id}`);
            const requestId = `campaign:${campaign.id}:${lead.id}`;

            const inserted = await client.query(
              `insert into messages
                 (id, tenant_id, lead_id, direction, status, body, template_name, template_vars, owner_id)
               values ($1, $2, $3, 'out', 'queued', $4, $5, $6::jsonb, $7)
               on conflict (id) do nothing`,
              [messageId, tenantId, lead.id, `Campaign: ${campaign.name}`, campaign.template_name ?? null,
               '[]', lead.ownerId],
            );
            if (inserted.rowCount === 0) continue; // already queued by an earlier run

            await client.query(
              `insert into whatsapp_job_outbox
                 (id, tenant_id, message_id, request_id)
               values ($1, $2, $3, $4)
               on conflict (id) do nothing`,
              [outboxId, tenantId, messageId, requestId],
            );

            const data: WhatsappJob = { tenantId, messageId, requestId, outboxId };
            const existing = await this.queue.getJob(outboxId);
            if (!existing) await this.queue.add(data, outboxId);

            tenantMessages++;
          }

          await client.query(
            `update campaigns set status = 'dispatched' where id = $1 and status = 'approved'`,
            [campaign.id],
          );
        }

        return { campaigns: due.length, messages: tenantMessages };
      });

      campaigns += result.campaigns;
      messages += result.messages;
    }

    return { campaigns, messages };
  }

  /**
   * C29 · Reminder pushes. Every minute, push a reminder for every open task whose `due_at` has
   * passed and that has not already been reminded (sent/delivered/read) or failed.
   *
   * Idempotent: the message id is deterministic per task, so a re-run skips tasks already
   * reminded; send jobs use the outbox id and are de-duplicated by `getJob`.
   */
  async sendReminders(): Promise<{ reminders: number }> {
    let reminders = 0;

    for (const { id: tenantId } of await this.db.query<{ id: string }>('select id from tenants order by id')) {
      const result = await this.db.tx(tenantId, async (client) => {
        const due = (await client.query<TaskRow>(
          `select id, title, lead_id, due_at
             from tasks
            where status = 'open' and due_at is not null and due_at <= now() and deleted_at is null`,
          [],
        )).rows;

        let tenantReminders = 0;
        for (const task of due) {
          if (!task.lead_id) continue;
          const messageId = deterministicUUID(REMINDER_NAMESPACE, task.id);
          const outboxId = deterministicUUID(REMINDER_NAMESPACE, `outbox:${task.id}`);
          const requestId = `reminder:${task.id}`;

          const existing = await client.query<{ status: string }>(
            `select status from messages where id = $1`, [messageId]);
          const row = existing.rows[0];
          if (row && !['queued'].includes(row.status)) continue; // already reminded or terminal

          const inserted = await client.query(
            `insert into messages
               (id, tenant_id, lead_id, direction, status, body, template_name, template_vars, owner_id)
             select $1, $2, l.id, 'out', 'queued', $3, null, '[]'::jsonb, l.owner_id
               from leads l where l.id = $4 and l.deleted_at is null
               on conflict (id) do nothing`,
            [messageId, tenantId, `Reminder: "${task.title}" is due.`, task.lead_id],
          );
          if (inserted.rowCount === 0) continue;

          await client.query(
            `insert into whatsapp_job_outbox
               (id, tenant_id, message_id, request_id)
             values ($1, $2, $3, $4)
             on conflict (id) do nothing`,
            [outboxId, tenantId, messageId, requestId],
          );

          const data: WhatsappJob = { tenantId, messageId, requestId, outboxId };
          const job = await this.queue.getJob(outboxId);
          if (!job) await this.queue.add(data, outboxId);

          tenantReminders++;
        }

        return tenantReminders;
      });

      reminders += result;
    }

    return { reminders };
  }

  private async selectLeads(client: PoolClient): Promise<LeadRow[]> {
    const rows = await client.query<LeadRow>(
      `select id, phone, owner_id as "ownerId", stage, temp, source, company, tags, value_minor as "valueMinor"
         from leads where deleted_at is null`,
      [],
    );
    return rows.rows;
  }
}
