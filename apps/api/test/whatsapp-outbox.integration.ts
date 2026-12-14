import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Client, type PoolClient } from 'pg';
import { SyncService } from '../src/sync/sync.service';
import { serverClock, serverUpdate } from '../src/sync/row-store';
import { DbService } from '../src/db/db.service';
import { WhatsappOutboxService } from '../src/whatsapp/whatsapp-outbox';
import { PermanentWhatsappError } from '../src/whatsapp/whatsapp-failure';

async function main() {
  if (!process.env.DATABASE_URL || !process.env.DATABASE_ADMIN_URL) {
    throw new Error('DATABASE_URL and DATABASE_ADMIN_URL are required for outbox integration tests');
  }

  const db = new DbService();
  const admin = new Client({ connectionString: process.env.DATABASE_ADMIN_URL });
  await admin.connect();
  const suffix = randomUUID();
  const tenantId = (await db.query<{ id: string }>(
    `insert into tenants(slug, name) values($1, 'Outbox integration')
     returning id`,
    [`outbox-test-${suffix}`],
  ))[0]!.id;
  const otherTenantId = (await db.query<{ id: string }>(
    `insert into tenants(slug, name) values($1, 'Outbox isolation test')
     returning id`,
    [`outbox-isolation-${suffix}`],
  ))[0]!.id;
  const userId = randomUUID();
  const leadId = randomUUID();
  const logger = { error: () => undefined };
  const outbox = new WhatsappOutboxService(db, {} as never, logger as never);
  const sync = new SyncService(db, {} as never, logger as never);
  const actor = { id: userId, role: 'owner' as const, teamIds: [] };

  const createMessage = async (client: PoolClient, messageId: string, requestId: string) => {
    const result = await sync.applyMutation(client, tenantId, actor, {
      id: randomUUID(),
      entity: 'messages',
      rowId: messageId,
      op: 'upsert',
      patch: { leadId, body: 'integration test' },
      hlc: serverClock.next(),
    }, requestId);
    assert.equal(result.status, 'applied', 'the real sync mutation path applies the message');
  };

  try {
    await db.tx(tenantId, async (client) => {
      await client.query(
        `insert into users(id, tenant_id, email, name, role, password_hash)
         values($1, $2, $3, 'Outbox Test', 'owner', 'x')`,
        [userId, tenantId, `outbox-${suffix}@integration.test`],
      );
      await client.query(
        `insert into leads(id, tenant_id, owner_id, name) values($1, $2, $3, 'Outbox Test Lead')`,
        [leadId, tenantId, userId],
      );
    });

    const rolledBackMessageId = randomUUID();
    await assert.rejects(db.tx(tenantId, async (client) => {
      await createMessage(client, rolledBackMessageId, `request-${rolledBackMessageId}`);
      throw new Error('rollback probe');
    }), /rollback probe/);
    const rolledBack = await db.tx(tenantId, async (client) => client.query(
      `select 1 from messages m join whatsapp_job_outbox o
         on o.tenant_id = m.tenant_id and o.message_id = m.id
        where m.id = $1`,
      [rolledBackMessageId],
    ));
    assert.equal(rolledBack.rowCount, 0, 'transaction rollback removes message and outbox row');

    const savepointMessageId = randomUUID();
    await db.tx(tenantId, async (client) => {
      await client.query('savepoint mutation');
      await createMessage(client, savepointMessageId, `request-${savepointMessageId}`);
      await client.query('rollback to savepoint mutation');
    });
    const savepointRolledBack = await db.tx(tenantId, async (client) => client.query(
      `select 1 from messages m join whatsapp_job_outbox o
         on o.tenant_id = m.tenant_id and o.message_id = m.id
        where m.id = $1`,
      [savepointMessageId],
    ));
    assert.equal(savepointRolledBack.rowCount, 0, 'savepoint rollback removes message and outbox row');

    const messageId = randomUUID();
    const requestId = `request-${messageId}`;
    await db.tx(tenantId, async (client) => {
      await createMessage(client, messageId, requestId);
      await client.query(
        `update whatsapp_job_outbox set available_at = now() + interval '1 hour'
          where tenant_id = $1 and message_id = $2`,
        [tenantId, messageId],
      );
    });
    const event = await db.tx(tenantId, async (client) => client.query<{ id: string; request_id: string }>(
      `select id, request_id from whatsapp_job_outbox where tenant_id = $1 and message_id = $2`,
      [tenantId, messageId],
    ));
    assert.equal(event.rows.length, 1, 'the real sync mutation path inserts one outbox event');
    assert.equal(event.rows[0]!.request_id, requestId, 'the outbox preserves the request ID');
    const outboxId = event.rows[0]!.id;

    const isolated = await db.tx(otherTenantId, async (client) => client.query(
      `select id from whatsapp_job_outbox where id = $1`,
      [outboxId],
    ));
    assert.equal(isolated.rowCount, 0, 'another tenant cannot read the outbox event');

    const job = { tenantId, messageId, requestId, outboxId };
    assert.equal((await outbox.claimDelivery({ ...job, tenantId: otherTenantId })).kind, 'invalid');
    assert.equal((await outbox.claimDelivery({ ...job, requestId: 'wrong-request' })).kind, 'invalid');
    const competing = await Promise.all([outbox.claimDelivery(job), outbox.claimDelivery(job)]);
    assert.deepEqual(competing.map((claim) => claim.kind).sort(), ['busy', 'claimed']);
    const firstClaim = competing.find((claim) => claim.kind === 'claimed');
    assert.ok(firstClaim && firstClaim.kind === 'claimed');

    await db.tx(tenantId, async (client) => {
      await client.query(
        `update whatsapp_job_outbox set delivery_lease_until = now() - interval '1 second'
          where id = $1`,
        [outboxId],
      );
    });
    const recovered = await outbox.claimDelivery(job);
    assert.equal(recovered.kind, 'claimed', 'an expired delivery lease can be reclaimed');
    if (recovered.kind === 'claimed') {
      assert.notEqual(recovered.token, firstClaim.token, 'lease recovery installs a new claim token');
      await outbox.releaseDelivery(recovered);
    }

    const atomicMessageId = randomUUID();
    const atomicRequestId = `request-${atomicMessageId}`;
    await db.tx(tenantId, (client) => createMessage(client, atomicMessageId, atomicRequestId));
    const atomicOutbox = await db.tx(tenantId, async (client) => client.query<{ id: string }>(
      `select id from whatsapp_job_outbox where tenant_id = $1 and message_id = $2`,
      [tenantId, atomicMessageId],
    ));
    const atomicClaim = await outbox.claimDelivery({
      tenantId,
      messageId: atomicMessageId,
      requestId: atomicRequestId,
      outboxId: atomicOutbox.rows[0]!.id,
    });
    assert.equal(atomicClaim.kind, 'claimed');
    if (atomicClaim.kind !== 'claimed') throw new Error('atomic rollback test could not claim delivery');
    await assert.rejects(outbox.recordTerminalFailure(atomicClaim, new Error('probe'), 0));
    const atomicRollback = await db.tx(tenantId, async (client) => client.query<{ status: string; dlq_count: number }>(
      `select m.status,
              (select count(*)::int from whatsapp_job_dlq d
                where d.tenant_id = m.tenant_id and d.message_id = m.id) as dlq_count
         from messages m where m.tenant_id = $1 and m.id = $2`,
      [tenantId, atomicMessageId],
    ));
    assert.equal(atomicRollback.rows[0]?.status, 'queued', 'failed DLQ insertion rolls back the terminal message update');
    assert.equal(atomicRollback.rows[0]?.dlq_count, 0, 'failed terminal transaction inserts no partial DLQ record');
    await outbox.releaseDelivery(atomicClaim);

    const terminalClaim = await outbox.claimDelivery(job);
    assert.equal(terminalClaim.kind, 'claimed');
    if (terminalClaim.kind !== 'claimed') throw new Error('terminal failure test could not claim delivery');
    await outbox.recordTerminalFailure(
      terminalClaim,
      new PermanentWhatsappError('business_rule', 'no_opt_in'),
      1,
    );
    const terminal = await db.tx(tenantId, async (client) => client.query<{
      status: string;
      error: string | null;
      dlq_id: string;
      failure_category: string;
      attempt_count: number;
      failure_details: Record<string, unknown>;
    }>(
      `select m.status, m.error, d.id as dlq_id, d.failure_category, d.attempt_count, d.failure_details
         from messages m
         join whatsapp_job_dlq d on d.tenant_id = m.tenant_id and d.message_id = m.id
        where m.tenant_id = $1 and m.id = $2`,
      [tenantId, messageId],
    ));
    assert.equal(terminal.rows.length, 1, 'terminal message update and DLQ insert commit together');
    assert.equal(terminal.rows[0]!.status, 'failed');
    assert.equal(terminal.rows[0]!.error, 'no_opt_in');
    assert.equal(terminal.rows[0]!.failure_category, 'business_rule');
    assert.equal(terminal.rows[0]!.attempt_count, 1);
    assert.equal(JSON.stringify(terminal.rows[0]!.failure_details).includes('access token'), false);

    await outbox.recordTerminalFailure(
      terminalClaim,
      new PermanentWhatsappError('business_rule', 'no_opt_in'),
      1,
    );
    const duplicateTerminal = await db.tx(tenantId, async (client) => client.query(
      `select id from whatsapp_job_dlq where tenant_id = $1 and original_outbox_id = $2`,
      [tenantId, outboxId],
    ));
    assert.equal(duplicateTerminal.rowCount, 1, 'duplicate terminal events create only one DLQ record');

    const exhaustedMessageId = randomUUID();
    const exhaustedRequestId = `request-${exhaustedMessageId}`;
    await db.tx(tenantId, (client) => createMessage(client, exhaustedMessageId, exhaustedRequestId));
    const exhaustedOutbox = await db.tx(tenantId, async (client) => client.query<{ id: string }>(
      `select id from whatsapp_job_outbox where tenant_id = $1 and message_id = $2`,
      [tenantId, exhaustedMessageId],
    ));
    const exhaustedJob = {
      tenantId,
      messageId: exhaustedMessageId,
      requestId: exhaustedRequestId,
      outboxId: exhaustedOutbox.rows[0]!.id,
    };
    const exhaustedClaim = await outbox.claimDelivery(exhaustedJob);
    assert.equal(exhaustedClaim.kind, 'claimed');
    if (exhaustedClaim.kind !== 'claimed') throw new Error('retry exhaustion test could not claim delivery');
    await outbox.recordTerminalFailure(exhaustedClaim, new Error('provider response token=private-value'), 4);
    const exhausted = await db.tx(tenantId, async (client) => client.query<{
      status: string;
      attempt_count: number;
      failure_details: Record<string, unknown>;
    }>(
      `select m.status, d.attempt_count, d.failure_details
         from messages m
         join whatsapp_job_dlq d on d.tenant_id = m.tenant_id and d.message_id = m.id
        where m.tenant_id = $1 and m.id = $2`,
      [tenantId, exhaustedMessageId],
    ));
    assert.equal(exhausted.rows[0]?.status, 'failed');
    assert.equal(exhausted.rows[0]?.attempt_count, 4);
    assert.equal(JSON.stringify(exhausted.rows[0]?.failure_details).includes('private-value'), false);

    const strandedMessageId = randomUUID();
    const strandedRequestId = `request-${strandedMessageId}`;
    await db.tx(tenantId, async (client) => {
      await createMessage(client, strandedMessageId, strandedRequestId);
      await client.query(
        `update whatsapp_job_outbox
            set published_at = now(), bull_job_id = id
          where tenant_id = $1 and message_id = $2`,
        [tenantId, strandedMessageId],
      );
    });
    const stranded = await db.tx(tenantId, async (client) => client.query<{ id: string }>(
      `select id from whatsapp_job_outbox where tenant_id = $1 and message_id = $2`,
      [tenantId, strandedMessageId],
    ));
    const terminalQueue = {
      getJob: async (id: string) => id === stranded.rows[0]!.id
        ? { attemptsMade: 4, getState: async () => 'failed' }
        : undefined,
    };
    const recovery = new WhatsappOutboxService(db, terminalQueue as never, logger as never);
    await recovery.reconcileTerminalOutboxJobs(tenantId);
    const reconciled = await db.tx(tenantId, async (client) => client.query<{ status: string; dlq_count: number }>(
      `select m.status,
              (select count(*)::int from whatsapp_job_dlq d
                where d.tenant_id = m.tenant_id and d.message_id = m.id) as dlq_count
         from messages m where m.tenant_id = $1 and m.id = $2`,
      [tenantId, strandedMessageId],
    ));
    assert.equal(reconciled.rows[0]?.status, 'failed', 'a stranded terminal BullMQ job cannot leave a message queued');
    assert.equal(reconciled.rows[0]?.dlq_count, 1, 'terminal reconciliation persists the missing DLQ record');

    const missingMessageId = randomUUID();
    const missingRequestId = `request-${missingMessageId}`;
    await db.tx(tenantId, async (client) => {
      await createMessage(client, missingMessageId, missingRequestId);
      await client.query(
        `update whatsapp_job_outbox
            set published_at = now(), bull_job_id = id
          where tenant_id = $1 and message_id = $2`,
        [tenantId, missingMessageId],
      );
    });
    const missingOutbox = await db.tx(tenantId, async (client) => client.query<{ id: string }>(
      `select id from whatsapp_job_outbox where tenant_id = $1 and message_id = $2`,
      [tenantId, missingMessageId],
    ));
    const missingQueue = { getJob: async () => undefined };
    const missingRecovery = new WhatsappOutboxService(db, missingQueue as never, logger as never);
    await missingRecovery.reconcileTerminalOutboxJobs(tenantId);
    const rearmed = await db.tx(tenantId, async (client) => client.query<{
      published_at: Date | null;
      bull_job_id: string | null;
    }>(
      `select published_at, bull_job_id from whatsapp_job_outbox
        where tenant_id = $1 and id = $2`,
      [tenantId, missingOutbox.rows[0]!.id],
    ));
    assert.equal(rearmed.rows[0]?.published_at, null, 'a missing Redis job is made publishable again');
    assert.equal(rearmed.rows[0]?.bull_job_id, null);

    const dlqId = terminal.rows[0]!.dlq_id;
    const replay = await outbox.requestReplay(tenantId, userId, dlqId);
    assert.equal(replay.replayAttempt, 1, 'an owner replay creates the first durable replay attempt');
    const replayAudit = await db.tx(tenantId, async (client) => client.query(
      `select id from audit_log where tenant_id = $1 and user_id = $2
        and action = 'whatsapp.dlq.replay' and target = $3`,
      [tenantId, userId, dlqId],
    ));
    assert.equal(replayAudit.rowCount, 1, 'an authorized replay is audit logged');
    await assert.rejects(outbox.requestReplay(tenantId, userId, dlqId), /already replaying or resolved/);
    await assert.rejects(outbox.requestReplay(otherTenantId, userId, dlqId), /DLQ record not found/);

    const failedReplayJob = {
      ...job,
      dlqId,
      replayJobId: `dlq-${dlqId}-1`,
    };
    await outbox.recoverTerminalReplay(failedReplayJob);
    const recoveredReplay = await db.tx(tenantId, async (client) => client.query<{
      message_status: string;
      dlq_status: string;
      replay_status: string;
    }>(
      `select m.status as message_status, d.status as dlq_status, r.status as replay_status
         from messages m
         join whatsapp_job_dlq d on d.tenant_id = m.tenant_id and d.message_id = m.id
         join whatsapp_job_dlq_replay_attempts r on r.tenant_id = d.tenant_id and r.dlq_id = d.id
        where m.tenant_id = $1 and m.id = $2 and r.attempt = 1`,
      [tenantId, messageId],
    ));
    assert.equal(recoveredReplay.rows[0]?.message_status, 'failed');
    assert.equal(recoveredReplay.rows[0]?.dlq_status, 'open');
    assert.equal(recoveredReplay.rows[0]?.replay_status, 'failed');

    const replayAgain = await outbox.requestReplay(tenantId, userId, dlqId);
    assert.equal(replayAgain.replayAttempt, 2, 'a failed replay can be safely requested again');
    const replayJob = { ...job, dlqId, replayJobId: `dlq-${dlqId}-2` };
    const replayClaim = await outbox.claimDelivery(replayJob);
    assert.equal(replayClaim.kind, 'claimed', 'a replay can claim only its matching tenant/message job');
    if (replayClaim.kind !== 'claimed') throw new Error('replay test could not claim delivery');
    await db.tx(tenantId, (client) => serverUpdate(client, tenantId, 'messages', messageId, { status: 'sent' }));
    await outbox.completeReplay(replayClaim);
    await outbox.releaseDelivery(replayClaim);

    const resolved = await db.tx(tenantId, async (client) => client.query<{
      status: string;
      last_replay_outcome: string;
      replay_status: string;
      replay_attempt: number;
    }>(
      `select d.status, d.last_replay_outcome, r.status as replay_status, r.attempt as replay_attempt
         from whatsapp_job_dlq d
         join whatsapp_job_dlq_replay_attempts r
           on r.tenant_id = d.tenant_id and r.dlq_id = d.id
        where d.tenant_id = $1 and d.id = $2`,
      [tenantId, dlqId],
    ));
    assert.equal(resolved.rows[0]?.status, 'resolved');
    assert.equal(resolved.rows[0]?.last_replay_outcome, 'succeeded');
    assert.equal(resolved.rows[0]?.replay_status, 'succeeded');
    assert.equal(resolved.rows[0]?.replay_attempt, 2);
    const replayHistory = await db.tx(tenantId, async (client) => client.query<{ attempt: number; status: string }>(
      `select attempt, status from whatsapp_job_dlq_replay_attempts
        where tenant_id = $1 and dlq_id = $2 order by attempt`,
      [tenantId, dlqId],
    ));
    assert.deepEqual(replayHistory.rows, [
      { attempt: 1, status: 'failed' },
      { attempt: 2, status: 'succeeded' },
    ]);

    console.log('PASS outbox transaction rollback');
    console.log('PASS outbox savepoint rollback');
    console.log('PASS outbox tenant isolation');
    console.log('PASS worker tenant/request validation');
    console.log('PASS competing delivery claims');
    console.log('PASS delivery lease recovery');
    console.log('PASS terminal-state/DLQ atomic rollback');
    console.log('PASS atomic terminal failure and DLQ insertion');
    console.log('PASS duplicate terminal event idempotency');
    console.log('PASS retry exhaustion recording and error sanitization');
    console.log('PASS stranded terminal queue-job reconciliation');
    console.log('PASS recovery of missing Redis jobs');
    console.log('PASS tenant-scoped, deduplicated replay, stale replay recovery and history');
  } finally {
    await admin.query('begin');
    try {
      await admin.query(`delete from change_log where tenant_id = any($1::uuid[])`, [[tenantId, otherTenantId]]);
      await admin.query(`delete from applied_mutations where tenant_id = any($1::uuid[])`, [[tenantId, otherTenantId]]);
      await admin.query(`delete from whatsapp_job_dlq_replay_attempts where tenant_id = any($1::uuid[])`, [[tenantId, otherTenantId]]);
      await admin.query(`delete from whatsapp_job_dlq where tenant_id = any($1::uuid[])`, [[tenantId, otherTenantId]]);
      await admin.query(`delete from whatsapp_job_outbox where tenant_id = any($1::uuid[])`, [[tenantId, otherTenantId]]);
      await admin.query(`delete from audit_log where tenant_id = any($1::uuid[])`, [[tenantId, otherTenantId]]);
      await admin.query(`delete from messages where tenant_id = any($1::uuid[])`, [[tenantId, otherTenantId]]);
      await admin.query(`delete from leads where tenant_id = any($1::uuid[])`, [[tenantId, otherTenantId]]);
      await admin.query(`delete from users where tenant_id = any($1::uuid[])`, [[tenantId, otherTenantId]]);
      await admin.query(`delete from tenants where id = any($1::uuid[])`, [[tenantId, otherTenantId]]);
      await admin.query('commit');
    } catch (error) {
      await admin.query('rollback');
      throw error;
    } finally {
      await admin.end();
      await db.pool.end();
    }
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
