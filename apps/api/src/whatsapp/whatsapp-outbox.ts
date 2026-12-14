import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { PinoLogger } from 'nestjs-pino';
import { errorType, sanitizeLogFields } from '../common/log-sanitizer';
import { writeAudit } from '../common/audit';
import { DbService } from '../db/db.service';
import { serverUpdate } from '../sync/row-store';
import { BullMQJobQueue } from './job-queue';
import { terminalFailure, type WhatsappFailureCategory } from './whatsapp-failure';
import { WhatsappJob } from './whatsapp-job';

const BACKFILL_PAGE_SIZE = 200;
const PUBLISH_BATCH_SIZE = 25;
const PUBLISH_LEASE_SECONDS = 30;
const DELIVERY_LEASE_SECONDS = 60;
const PUBLISH_RETRY_DELAY_SECONDS = 5;
const PUBLISH_INTERVAL_MS = 1_000;
const DLQ_PUBLISH_BATCH_SIZE = 25;

export async function insertWhatsappJobOutbox(
  client: PoolClient,
  tenantId: string,
  messageId: string,
  requestId: string,
): Promise<void> {
  await client.query(
    `insert into whatsapp_job_outbox(tenant_id, message_id, request_id)
     values($1, $2, $3)
     on conflict (tenant_id, message_id) do nothing`,
    [tenantId, messageId, requestId],
  );
}

export type DeliveryClaimResult =
  | {
      kind: 'claimed';
      tenantId: string;
      messageId: string;
      outboxId: string;
      requestId: string;
      token: string;
      dlqId?: string;
      replayJobId?: string;
    }
  | { kind: 'busy'; retryAfterMs: number }
  | { kind: 'finished' }
  | { kind: 'invalid' };

interface OutboxRecord {
  id: string;
  tenant_id: string;
  message_id: string;
  request_id: string;
}

interface BackfillMessage {
  message_id: string;
  outbox_id: string | null;
  request_id: string | null;
  published_at: Date | string | null;
}

interface ReplayRecord {
  id: string;
  tenant_id: string;
  message_id: string;
  outbox_id: string;
  request_id: string;
  replay_job_id: string | null;
  replay_publish_token: string;
}

@Injectable()
export class WhatsappOutboxService {
  private timer?: NodeJS.Timeout;
  private pumpPromise?: Promise<void>;
  private initialized = false;
  private stopped = false;

  constructor(
    private readonly db: DbService,
    private readonly queue: BullMQJobQueue,
    private readonly log: PinoLogger,
  ) {}

  async initialize(): Promise<void> {
    if (this.initialized) return;
    this.stopped = false;
    await this.queue.initialize();
    await this.backfillQueuedMessages();
    await this.publishPending();
    this.initialized = true;
    this.timer = setInterval(() => {
      void this.publishPending().catch((error: unknown) => this.logFailure('whatsapp.outbox.poll_failed', error));
    }, PUBLISH_INTERVAL_MS);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    await this.pumpPromise;
    this.initialized = false;
  }

  async claimDelivery(job: WhatsappJob): Promise<DeliveryClaimResult> {
    if (!job.outboxId) return { kind: 'invalid' };

    return this.db.tx(job.tenantId, async (client) => {
      const selected = await client.query<{
        id: string;
        tenant_id: string;
        message_id: string;
        request_id: string;
        dlq_id: string | null;
        dlq_status: string | null;
        replay_job_id: string | null;
        delivery_busy: boolean;
        retry_after_ms: number | null;
        direction: string;
        status: string;
        deleted_at: Date | null;
      }>(
        `select o.id, o.tenant_id, o.message_id, o.request_id,
                d.id as dlq_id, d.status as dlq_status, d.replay_job_id,
                (o.delivery_claim_token is not null and o.delivery_lease_until > clock_timestamp()) as delivery_busy,
                greatest(1, ceil(extract(epoch from (o.delivery_lease_until - clock_timestamp())) * 1000))::int as retry_after_ms,
                m.direction, m.status, m.deleted_at
           from whatsapp_job_outbox o
           join messages m on m.tenant_id = o.tenant_id and m.id = o.message_id
           left join whatsapp_job_dlq d on d.tenant_id = o.tenant_id and d.original_outbox_id = o.id
          where o.id = $1 and o.tenant_id = $2 and o.message_id = $3
          for update of o, m`,
        [job.outboxId, job.tenantId, job.messageId],
      );
      const row = selected.rows[0];
      if (!row || row.request_id !== job.requestId) return { kind: 'invalid' };
      if (row.direction !== 'out') return { kind: 'invalid' };
      if (job.dlqId) {
        if (row.dlq_id !== job.dlqId || row.dlq_status !== 'replaying' || row.replay_job_id !== job.replayJobId) {
          return { kind: 'invalid' };
        }
      } else if (row.dlq_status === 'replaying') {
        return { kind: 'finished' };
      }
      if (row.status !== 'queued' || row.deleted_at) return { kind: 'finished' };
      if (row.delivery_busy) return { kind: 'busy', retryAfterMs: row.retry_after_ms ?? 1 };

      const token = randomUUID();
      const claimed = await client.query<OutboxRecord>(
        `update whatsapp_job_outbox
            set delivery_claim_token = $4,
                delivery_lease_until = clock_timestamp() + ($5 * interval '1 second')
          where id = $1 and tenant_id = $2 and message_id = $3
          returning id, tenant_id, message_id, request_id`,
        [job.outboxId, job.tenantId, job.messageId, token, DELIVERY_LEASE_SECONDS],
      );
      const claim = claimed.rows[0];
      if (!claim) return { kind: 'invalid' };
      if (job.dlqId) {
        await client.query(
          `update whatsapp_job_dlq
              set replay_started_at = coalesce(replay_started_at, now())
            where tenant_id = $1 and id = $2 and status = 'replaying' and replay_job_id = $3`,
          [job.tenantId, job.dlqId, job.replayJobId],
        );
        await client.query(
          `update whatsapp_job_dlq_replay_attempts
              set status = 'processing', started_at = coalesce(started_at, now())
            where tenant_id = $1 and dlq_id = $2 and job_id = $3 and status in ('pending', 'processing')`,
          [job.tenantId, job.dlqId, job.replayJobId],
        );
      }
      return {
        kind: 'claimed',
        tenantId: claim.tenant_id,
        messageId: claim.message_id,
        outboxId: claim.id,
        requestId: claim.request_id,
        token,
        ...(job.dlqId ? { dlqId: job.dlqId, replayJobId: job.replayJobId } : {}),
      };
    });
  }

  async recordTerminalFailure(
    claim: Extract<DeliveryClaimResult, { kind: 'claimed' }>,
    error: unknown,
    attemptCount: number,
  ): Promise<void> {
    const failure = terminalFailure(error);
    const details = {
      code: failure.safeCode,
      errorType: errorType(error),
      ...(failure.httpStatus === undefined ? {} : { httpStatus: failure.httpStatus }),
    };

    const recorded = await this.db.tx(claim.tenantId, async (client) => {
      const selected = await client.query<{
        status: string;
        delivery_claim_token: string | null;
      }>(
        `select m.status, o.delivery_claim_token
           from whatsapp_job_outbox o
           join messages m on m.tenant_id = o.tenant_id and m.id = o.message_id
          where o.tenant_id = $1 and o.id = $2 and o.message_id = $3
          for update of o, m`,
        [claim.tenantId, claim.outboxId, claim.messageId],
      );
      const row = selected.rows[0];
      if (!row) throw new Error('Cannot record terminal failure for a missing WhatsApp outbox message');
      if (row.status !== 'queued') {
        if (row.status === 'failed') {
          const existing = await client.query(
            `select 1 from whatsapp_job_dlq where tenant_id = $1 and original_outbox_id = $2`,
            [claim.tenantId, claim.outboxId],
          );
          if (!existing.rowCount) throw new Error('Failed WhatsApp message is missing its DLQ record');
        }
        return false;
      }
      if (row.delivery_claim_token !== claim.token) throw new Error('Delivery claim was superseded before terminal failure was recorded');

      if (claim.dlqId) {
        const replay = await client.query(
          `select id from whatsapp_job_dlq
            where tenant_id = $1 and id = $2 and original_outbox_id = $3
              and status = 'replaying' and replay_job_id = $4
            for update`,
          [claim.tenantId, claim.dlqId, claim.outboxId, claim.replayJobId],
        );
        if (!replay.rowCount) throw new Error('DLQ replay attempt is no longer active');
      }

      await serverUpdate(client, claim.tenantId, 'messages', claim.messageId, {
        status: 'failed',
        error: failure.safeCode,
      });

      if (claim.dlqId) {
        await client.query(
          `update whatsapp_job_dlq
              set status = 'open', resolved_at = null, last_replay_outcome = 'failed',
                  last_replay_failure_category = $4, last_replay_failure_details = $5::jsonb,
                  last_replay_at = now(), replay_completed_at = now(),
                  replay_publish_token = null, replay_publish_lease_until = null
            where tenant_id = $1 and id = $2 and original_outbox_id = $3`,
          [claim.tenantId, claim.dlqId, claim.outboxId, failure.category, JSON.stringify(details)],
        );
        await client.query(
          `update whatsapp_job_dlq_replay_attempts
              set status = 'failed', completed_at = now(),
                  failure_category = $4, failure_details = $5::jsonb
            where tenant_id = $1 and dlq_id = $2 and job_id = $3`,
          [claim.tenantId, claim.dlqId, claim.replayJobId, failure.category, JSON.stringify(details)],
        );
      } else {
        await client.query(
          `insert into whatsapp_job_dlq
             (tenant_id, message_id, original_outbox_id, original_job_id,
              failure_category, failure_details, attempt_count)
           values($1, $2, $3, ($3::uuid)::text, $4, $5::jsonb, $6)
           on conflict (tenant_id, original_outbox_id) do nothing`,
          [claim.tenantId, claim.messageId, claim.outboxId, failure.category, JSON.stringify(details), attemptCount],
        );
      }
      await client.query(
        `update whatsapp_job_outbox
            set delivery_claim_token = null, delivery_lease_until = null
          where tenant_id = $1 and id = $2 and delivery_claim_token = $3`,
        [claim.tenantId, claim.outboxId, claim.token],
      );
      return true;
    });
    if (recorded) {
      this.log.error(sanitizeLogFields({
        event: 'whatsapp.dlq.terminal_failure',
        category: failure.category,
        code: failure.safeCode,
        attempt: attemptCount,
        errorType: errorType(error),
      }));
    }
  }

  async completeReplay(claim: Extract<DeliveryClaimResult, { kind: 'claimed' }>): Promise<void> {
    const dlqId = claim.dlqId;
    const replayJobId = claim.replayJobId;
    if (!dlqId || !replayJobId) return;
    await this.db.tx(claim.tenantId, async (client) => {
      const message = await client.query<{ status: string }>(
        `select status from messages where tenant_id = $1 and id = $2`,
        [claim.tenantId, claim.messageId],
      );
      if (!message.rows[0] || !['sent', 'delivered', 'read'].includes(message.rows[0].status)) {
        throw new Error('Cannot resolve DLQ replay before the message is delivered');
      }
      await this.markReplayResolved(client, claim.tenantId, dlqId, replayJobId);
      await client.query(
        `update whatsapp_job_dlq_replay_attempts
            set status = 'succeeded', completed_at = coalesce(completed_at, now())
          where tenant_id = $1 and dlq_id = $2 and job_id = $3`,
        [claim.tenantId, dlqId, replayJobId],
      );
    });
  }

  async reconcileReplay(job: WhatsappJob): Promise<void> {
    const dlqId = job.dlqId;
    const replayJobId = job.replayJobId;
    if (!dlqId || !replayJobId || !job.outboxId) return;
    await this.db.tx(job.tenantId, async (client) => {
      const message = await client.query<{ status: string }>(
        `select m.status
           from whatsapp_job_dlq d
           join messages m on m.tenant_id = d.tenant_id and m.id = d.message_id
          where d.tenant_id = $1 and d.id = $2 and d.original_outbox_id = $3
            and d.status = 'replaying' and d.replay_job_id = $4
          for update of d, m`,
        [job.tenantId, dlqId, job.outboxId, replayJobId],
      );
      if (message.rows[0] && ['sent', 'delivered', 'read'].includes(message.rows[0].status)) {
        await this.markReplayResolved(client, job.tenantId, dlqId, replayJobId);
        await client.query(
          `update whatsapp_job_dlq_replay_attempts
              set status = 'succeeded', completed_at = coalesce(completed_at, now())
            where tenant_id = $1 and dlq_id = $2 and job_id = $3`,
          [job.tenantId, dlqId, replayJobId],
        );
      }
    });
  }

  async listDeadLetters(tenantId: string, limit: number) {
    return this.db.tx(tenantId, async (client) => (await client.query(
      `select id, message_id, original_job_id, failure_category, failure_details,
              attempt_count, status, created_at, resolved_at, replay_attempts,
              replay_job_id, replay_queued_at, replay_started_at, replay_completed_at,
              last_replay_at, last_replay_outcome, last_replay_failure_category,
              last_replay_failure_details,
              coalesce((
                select jsonb_agg(jsonb_build_object(
                  'attempt', r.attempt, 'jobId', r.job_id, 'status', r.status,
                  'requestedAt', r.requested_at, 'queuedAt', r.queued_at,
                  'startedAt', r.started_at, 'completedAt', r.completed_at,
                  'failureCategory', r.failure_category, 'failureDetails', r.failure_details
                ) order by r.attempt)
                  from whatsapp_job_dlq_replay_attempts r
                 where r.tenant_id = d.tenant_id and r.dlq_id = d.id
              ), '[]'::jsonb) as replay_history
         from whatsapp_job_dlq d
        where d.tenant_id = $1
        order by d.created_at desc, d.id desc
        limit $2`,
      [tenantId, limit],
    )).rows);
  }

  async requestReplay(
    tenantId: string,
    actorId: string,
    dlqId: string,
  ): Promise<{ id: string; replayAttempt: number }> {
    return this.db.tx(tenantId, async (client) => {
      const lookup = await client.query<{ original_outbox_id: string }>(
        `select original_outbox_id from whatsapp_job_dlq where tenant_id = $1 and id = $2`,
        [tenantId, dlqId],
      );
      const outboxId = lookup.rows[0]?.original_outbox_id;
      if (!outboxId) throw new NotFoundException('DLQ record not found');

      const delivery = await client.query<{
        message_id: string;
        request_id: string;
        message_status: string;
        deleted_at: Date | null;
        delivery_busy: boolean;
      }>(
        `select o.message_id, o.request_id, m.status as message_status, m.deleted_at,
                (o.delivery_claim_token is not null and o.delivery_lease_until > clock_timestamp()) as delivery_busy
           from whatsapp_job_outbox o
           join messages m on m.tenant_id = o.tenant_id and m.id = o.message_id
          where o.tenant_id = $1 and o.id = $2
          for update of o, m`,
        [tenantId, outboxId],
      );
      const message = delivery.rows[0];
      const deadLetter = await client.query<{ status: string; replay_attempts: number }>(
        `select status, replay_attempts from whatsapp_job_dlq
          where tenant_id = $1 and id = $2 and original_outbox_id = $3
          for update`,
        [tenantId, dlqId, outboxId],
      );
      if (!message || !deadLetter.rows[0]) throw new NotFoundException('DLQ record not found');
      if (deadLetter.rows[0].status !== 'open') throw new ConflictException('DLQ record is already replaying or resolved');
      if (message.message_status !== 'failed' || message.deleted_at || message.delivery_busy) {
        throw new ConflictException('Message is not eligible for replay');
      }

      const replayAttempt = deadLetter.rows[0].replay_attempts + 1;
      const replayJobId = `dlq-${dlqId}-${replayAttempt}`;
      await serverUpdate(client, tenantId, 'messages', message.message_id, { status: 'queued', error: null });
      await client.query(
        `update whatsapp_job_dlq
            set status = 'replaying', resolved_at = null, replay_attempts = $3,
                replay_job_id = $4, replay_available_at = now(), replay_queued_at = null,
                replay_started_at = null, replay_completed_at = null, last_replay_at = now(),
                last_replay_outcome = 'pending', last_replay_failure_category = null,
                last_replay_failure_details = null, replay_publish_token = null,
                replay_publish_lease_until = null
          where tenant_id = $1 and id = $2`,
        [tenantId, dlqId, replayAttempt, replayJobId],
      );
      await client.query(
        `insert into whatsapp_job_dlq_replay_attempts
           (tenant_id, dlq_id, attempt, job_id, status)
         values($1, $2, $3, $4, 'pending')`,
        [tenantId, dlqId, replayAttempt, replayJobId],
      );
      await writeAudit(client, tenantId, actorId, 'whatsapp.dlq.replay', dlqId, { attempt: replayAttempt });
      return { id: dlqId, replayAttempt };
    });
  }

  async recoverTerminalReplay(job: WhatsappJob): Promise<void> {
    if (!job.dlqId || !job.replayJobId || !job.outboxId) return;
    await this.db.tx(job.tenantId, async (client) => {
      const selected = await client.query<{ status: string }>(
        `select m.status
           from whatsapp_job_dlq d
           join messages m on m.tenant_id = d.tenant_id and m.id = d.message_id
          where d.tenant_id = $1 and d.id = $2 and d.original_outbox_id = $3
            and d.status = 'replaying' and d.replay_job_id = $4
          for update of d, m`,
        [job.tenantId, job.dlqId, job.outboxId, job.replayJobId],
      );
      const message = selected.rows[0];
      if (!message) return;
      if (['sent', 'delivered', 'read'].includes(message.status)) {
        await this.markReplayResolved(client, job.tenantId, job.dlqId!, job.replayJobId!);
        await client.query(
          `update whatsapp_job_dlq_replay_attempts
              set status = 'succeeded', completed_at = coalesce(completed_at, now())
            where tenant_id = $1 and dlq_id = $2 and job_id = $3`,
          [job.tenantId, job.dlqId, job.replayJobId],
        );
        return;
      }

      const details = { code: 'replay_job_ended_without_delivery', errorType: 'Error' };
      if (message.status === 'queued') {
        await serverUpdate(client, job.tenantId, 'messages', job.messageId, {
          status: 'failed',
          error: details.code,
        });
      }
      await client.query(
        `update whatsapp_job_dlq
            set status = 'open', resolved_at = null, last_replay_outcome = 'failed',
                last_replay_failure_category = 'retry_exhausted',
                last_replay_failure_details = $4::jsonb, last_replay_at = coalesce(last_replay_at, now()),
                replay_completed_at = now(), replay_publish_token = null,
                replay_publish_lease_until = null
          where tenant_id = $1 and id = $2 and original_outbox_id = $3
            and status = 'replaying' and replay_job_id = $5`,
        [job.tenantId, job.dlqId, job.outboxId, JSON.stringify(details), job.replayJobId],
      );
      await client.query(
        `update whatsapp_job_dlq_replay_attempts
            set status = 'failed', completed_at = now(),
                failure_category = 'retry_exhausted', failure_details = $4::jsonb
          where tenant_id = $1 and dlq_id = $2 and job_id = $3`,
        [job.tenantId, job.dlqId, job.replayJobId, JSON.stringify(details)],
      );
    });
  }

  async releaseDelivery(claim: Extract<DeliveryClaimResult, { kind: 'claimed' }>): Promise<void> {
    await this.db.tx(claim.tenantId, async (client) => {
      await client.query(
        `update whatsapp_job_outbox
            set delivery_claim_token = null, delivery_lease_until = null
          where tenant_id = $1 and id = $2 and delivery_claim_token = $3`,
        [claim.tenantId, claim.outboxId, claim.token],
      );
    });
  }

  private async backfillQueuedMessages(): Promise<void> {
    const jobs = await this.queue.getExistingJobs();
    const jobsByMessage = new Map<string, typeof jobs>();
    for (const job of jobs) {
      const data = job.data;
      if (!job.id || !data || typeof data.tenantId !== 'string' || typeof data.messageId !== 'string') continue;
      const key = this.messageKey(data.tenantId, data.messageId);
      const matches = jobsByMessage.get(key) ?? [];
      matches.push(job);
      jobsByMessage.set(key, matches);
    }

    const tenants = await this.db.query<{ id: string }>('select id from tenants order by id');
    for (const tenant of tenants) {
      let afterId: string | null = null;
      while (!this.stopped) {
        const actions = await this.db.tx(tenant.id, async (client) => {
          const result = await client.query<BackfillMessage>(
            `select m.id as message_id, o.id as outbox_id, o.request_id, o.published_at
               from messages m
               left join whatsapp_job_outbox o
                 on o.tenant_id = m.tenant_id and o.message_id = m.id
              where m.tenant_id = $1 and m.direction = 'out' and m.status = 'queued'
                and m.deleted_at is null and ($2::uuid is null or m.id > $2::uuid)
              order by m.id
              limit $3`,
            [tenant.id, afterId, BACKFILL_PAGE_SIZE],
          );
          const pageActions: Array<{ outboxId: string; requestId: string; jobs: typeof jobs }> = [];
          for (const message of result.rows) {
            const matches = jobsByMessage.get(this.messageKey(tenant.id, message.message_id)) ?? [];
            const preferred = matches.find((job) => job.id === message.outbox_id) ?? matches[0];
            const outboxId = message.outbox_id ?? randomUUID();
            const requestId = message.request_id
              ?? (typeof preferred?.data?.requestId === 'string' ? preferred.data.requestId : randomUUID());

            if (!message.outbox_id) {
              await client.query(
                `insert into whatsapp_job_outbox
                   (id, tenant_id, message_id, request_id, bull_job_id, published_at)
                 values($1, $2, $3, $4, $5, case when $5::text is null then null else now() end)
                 on conflict (tenant_id, message_id) do nothing`,
                [outboxId, tenant.id, message.message_id, requestId, preferred?.id ?? null],
              );
            }

            const stored = await client.query<{ id: string; request_id: string; published_at: Date | string | null }>(
              `select id, request_id, published_at
                 from whatsapp_job_outbox
                where tenant_id = $1 and message_id = $2
                for update`,
              [tenant.id, message.message_id],
            );
            const record = stored.rows[0];
            if (!record) throw new Error('Outbox backfill failed to create or locate a message event');

            if (matches.length) {
              const matching = matches.find((job) => job.id === record.id) ?? matches[0]!;
              await client.query(
                `update whatsapp_job_outbox
                    set bull_job_id = $3, published_at = coalesce(published_at, now()),
                        publish_lease_token = null, publish_lease_until = null
                  where tenant_id = $1 and id = $2`,
                [tenant.id, record.id, matching.id],
              );
              pageActions.push({ outboxId: record.id, requestId: record.request_id, jobs: matches });
            } else if (record.published_at) {
              await client.query(
                `update whatsapp_job_outbox
                    set bull_job_id = null, published_at = null, available_at = now(),
                        publish_lease_token = null, publish_lease_until = null
                  where tenant_id = $1 and id = $2`,
                [tenant.id, record.id],
              );
            }
          }
          return {
            actions: pageActions,
            lastId: result.rows.at(-1)?.message_id ?? null,
            pageLength: result.rows.length,
          };
        });

        for (const action of actions.actions) {
          let foundInRedis = false;
          for (const oldJob of action.jobs) {
            if (!oldJob.id) continue;
            const persisted = await this.queue.getJob(oldJob.id);
            if (!persisted) continue;
            foundInRedis = true;
            await persisted.updateData({
              ...persisted.data,
              tenantId: tenant.id,
              messageId: persisted.data.messageId,
              requestId: action.requestId,
              outboxId: action.outboxId,
            });
          }
          if (!foundInRedis) await this.resetMissingPublishedJob(tenant.id, action.outboxId);
        }

        if (!actions.lastId || actions.pageLength < BACKFILL_PAGE_SIZE) break;
        afterId = actions.lastId;
      }
    }
  }

  private async resetMissingPublishedJob(tenantId: string, outboxId: string): Promise<void> {
    await this.db.tx(tenantId, async (client) => {
      await client.query(
        `update whatsapp_job_outbox
            set bull_job_id = null, published_at = null, available_at = now()
           from messages m
          where whatsapp_job_outbox.tenant_id = $1 and whatsapp_job_outbox.id = $2
            and whatsapp_job_outbox.published_at is not null
            and m.tenant_id = whatsapp_job_outbox.tenant_id and m.id = whatsapp_job_outbox.message_id
            and m.direction = 'out' and m.status = 'queued' and m.deleted_at is null
            and (whatsapp_job_outbox.delivery_claim_token is null
              or whatsapp_job_outbox.delivery_lease_until <= clock_timestamp())
            and not exists (
              select 1 from whatsapp_job_dlq d
               where d.tenant_id = whatsapp_job_outbox.tenant_id
                 and d.original_outbox_id = whatsapp_job_outbox.id
            )`,
        [tenantId, outboxId],
      );
    });
  }

  private async publishPending(): Promise<void> {
    if (this.stopped) return;
    if (this.pumpPromise) return this.pumpPromise;
    this.pumpPromise = this.publishPendingInternal().finally(() => {
      this.pumpPromise = undefined;
    });
    return this.pumpPromise;
  }

  private async publishPendingInternal(): Promise<void> {
    const tenants = await this.db.query<{ id: string }>('select id from tenants order by id');
    for (const tenant of tenants) {
      if (this.stopped) return;
      const token = randomUUID();
      const rows = await this.db.tx(tenant.id, async (client) => {
        const claimed = await client.query<OutboxRecord>(
          `with candidates as (
             select id
               from whatsapp_job_outbox
              where tenant_id = $1 and published_at is null and available_at <= now()
                and (publish_lease_until is null or publish_lease_until <= now())
              order by available_at, created_at
              for update skip locked
              limit $2
           )
           update whatsapp_job_outbox o
              set publish_lease_token = $3,
                  publish_lease_until = clock_timestamp() + ($4 * interval '1 second'),
                  publish_attempts = publish_attempts + 1
             from candidates c
            where o.id = c.id and o.tenant_id = $1
            returning o.id, o.tenant_id, o.message_id, o.request_id`,
          [tenant.id, PUBLISH_BATCH_SIZE, token, PUBLISH_LEASE_SECONDS],
        );
        return claimed.rows;
      });

      for (const row of rows) await this.publishOne(row, token);
      await this.reconcileTerminalOutboxJobs(tenant.id);
      await this.publishPendingReplays(tenant.id);
    }
  }

  async reconcileTerminalOutboxJobs(tenantId: string): Promise<void> {
    const rows = await this.db.tx(tenantId, async (client) => {
      const result = await client.query<{
        id: string;
        message_id: string;
        request_id: string;
        bull_job_id: string;
      }>(
        `select o.id, o.message_id, o.request_id, o.bull_job_id
           from whatsapp_job_outbox o
           join messages m on m.tenant_id = o.tenant_id and m.id = o.message_id
           left join whatsapp_job_dlq d on d.tenant_id = o.tenant_id and d.original_outbox_id = o.id
          where o.tenant_id = $1 and o.published_at is not null and o.bull_job_id is not null
            and m.direction = 'out' and m.status = 'queued' and m.deleted_at is null
            and d.id is null
          order by o.published_at, o.created_at
          limit $2`,
        [tenantId, PUBLISH_BATCH_SIZE],
      );
      return result.rows;
    });

    for (const row of rows) {
      const queuedJob = await this.queue.getJob(row.bull_job_id);
      if (!queuedJob) {
        await this.resetMissingPublishedJob(tenantId, row.id);
        continue;
      }
      const state = await queuedJob.getState();
      if (state !== 'failed' && state !== 'completed') continue;
      const claim = await this.claimDelivery({
        tenantId,
        messageId: row.message_id,
        requestId: row.request_id,
        outboxId: row.id,
      });
      if (claim.kind === 'claimed') {
        await this.recordTerminalFailure(
          claim,
          new Error('queue_job_ended_without_delivery'),
          Math.max(1, queuedJob.attemptsMade),
        );
      }
    }
  }

  private async publishPendingReplays(tenantId: string): Promise<void> {
    const token = randomUUID();
    const rows = await this.db.tx(tenantId, async (client) => {
      const claimed = await client.query<ReplayRecord>(
        `with candidates as (
           select id, tenant_id, original_outbox_id
             from whatsapp_job_dlq
           where tenant_id = $1 and status = 'replaying' and replay_available_at <= now()
              and (replay_publish_lease_until is null or replay_publish_lease_until <= now())
            order by replay_available_at, created_at
            for update skip locked
            limit $2
         )
         update whatsapp_job_dlq d
            set replay_publish_token = $3,
                replay_publish_lease_until = clock_timestamp() + ($4 * interval '1 second')
           from candidates c
           join whatsapp_job_outbox o
             on o.tenant_id = c.tenant_id and o.id = c.original_outbox_id
          where d.id = c.id and d.tenant_id = $1
          returning d.id, d.tenant_id, d.message_id, d.original_outbox_id as outbox_id,
                    o.request_id, d.replay_job_id, d.replay_publish_token`,
        [tenantId, DLQ_PUBLISH_BATCH_SIZE, token, PUBLISH_LEASE_SECONDS],
      );
      return claimed.rows;
    });

    for (const row of rows) {
      if (!row.replay_job_id) throw new Error('DLQ replay is missing its stable job ID');
      const data: WhatsappJob = {
        tenantId: row.tenant_id,
        messageId: row.message_id,
        requestId: row.request_id,
        outboxId: row.outbox_id,
        dlqId: row.id,
        replayJobId: row.replay_job_id,
      };
      try {
        const existing = await this.queue.getJob(row.replay_job_id);
        if (existing) {
          if (
            existing.data.tenantId !== data.tenantId
            || existing.data.messageId !== data.messageId
            || existing.data.outboxId !== data.outboxId
            || existing.data.dlqId !== row.id
            || existing.data.replayJobId !== row.replay_job_id
          ) throw new Error('BullMQ replay identity conflicts with the persisted DLQ attempt');
          const state = await existing.getState();
          if (state === 'failed' || state === 'completed') {
            await this.recoverTerminalReplay(data);
            continue;
          }
        } else {
          await this.queue.add(data, row.replay_job_id);
        }
        await this.db.tx(tenantId, async (client) => {
          await client.query(
            `update whatsapp_job_dlq
                set replay_queued_at = coalesce(replay_queued_at, now()),
                    replay_available_at = now() + ($5 * interval '1 second'),
                    replay_publish_token = null, replay_publish_lease_until = null
              where tenant_id = $1 and id = $2 and status = 'replaying'
                and replay_job_id = $3 and replay_publish_token = $4`,
            [tenantId, row.id, row.replay_job_id, token, PUBLISH_RETRY_DELAY_SECONDS],
          );
          await client.query(
            `update whatsapp_job_dlq_replay_attempts
                set status = 'pending', queued_at = coalesce(queued_at, now())
              where tenant_id = $1 and dlq_id = $2 and job_id = $3 and status = 'pending'`,
            [tenantId, row.id, row.replay_job_id],
          );
        });
      } catch (error) {
        try {
          await this.db.tx(tenantId, async (client) => {
            await client.query(
              `update whatsapp_job_dlq
                  set replay_publish_token = null, replay_publish_lease_until = null,
                      replay_available_at = now() + ($4 * interval '1 second')
                where tenant_id = $1 and id = $2 and status = 'replaying'
                  and replay_job_id = $3 and replay_publish_token = $5`,
              [tenantId, row.id, row.replay_job_id, PUBLISH_RETRY_DELAY_SECONDS, token],
            );
          });
        } catch (releaseError) {
          throw new AggregateError([error, releaseError], 'Failed to publish and release WhatsApp DLQ replay');
        }
        this.logFailure('whatsapp.dlq.replay_publish_failed', error);
      }
    }
  }

  private async publishOne(row: OutboxRecord, token: string): Promise<void> {
    const data: WhatsappJob = {
      tenantId: row.tenant_id,
      messageId: row.message_id,
      requestId: row.request_id,
      outboxId: row.id,
    };
    try {
      const existing = await this.queue.getJob(row.id);
      if (existing) {
        const current = existing.data;
        if (current.tenantId !== data.tenantId || current.messageId !== data.messageId) {
          throw new Error('BullMQ job identity conflicts with the persisted outbox event');
        }
        if (current.outboxId !== row.id || current.requestId !== row.request_id) {
          await existing.updateData(data);
        }
      } else {
        await this.queue.add(data, row.id);
      }
      await this.db.tx(row.tenant_id, async (client) => {
        await client.query(
          `update whatsapp_job_outbox
              set bull_job_id = $4, published_at = coalesce(published_at, now()),
                  publish_lease_token = null, publish_lease_until = null
            where tenant_id = $1 and id = $2 and publish_lease_token = $3`,
          [row.tenant_id, row.id, token, row.id],
        );
      });
    } catch (error) {
      try {
        await this.db.tx(row.tenant_id, async (client) => {
          await client.query(
            `update whatsapp_job_outbox
                set publish_lease_token = null, publish_lease_until = null,
                    available_at = now() + ($4 * interval '1 second')
              where tenant_id = $1 and id = $2 and publish_lease_token = $3`,
            [row.tenant_id, row.id, token, PUBLISH_RETRY_DELAY_SECONDS],
          );
        });
      } catch (releaseError) {
        throw new AggregateError([error, releaseError], 'Failed to publish and release WhatsApp outbox event');
      }
      this.logFailure('whatsapp.outbox.publish_failed', error);
    }
  }

  private messageKey(tenantId: string, messageId: string): string {
    return `${tenantId}\u0000${messageId}`;
  }

  private async markReplayResolved(
    client: PoolClient,
    tenantId: string,
    dlqId: string,
    replayJobId: string,
  ): Promise<void> {
    await client.query(
      `update whatsapp_job_dlq
          set status = 'resolved', resolved_at = coalesce(resolved_at, now()),
              last_replay_outcome = 'succeeded', replay_completed_at = coalesce(replay_completed_at, now()),
              replay_publish_token = null, replay_publish_lease_until = null
        where tenant_id = $1 and id = $2 and status = 'replaying' and replay_job_id = $3`,
      [tenantId, dlqId, replayJobId],
    );
  }

  private logFailure(event: string, error: unknown): void {
    this.log.error(sanitizeLogFields({ event, errorType: errorType(error) }));
  }
}
