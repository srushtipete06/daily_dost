import { Injectable } from '@nestjs/common';
import { PinoLogger } from 'nestjs-pino';
import { createHmac, timingSafeEqual } from 'crypto';
import { SYNC_ENTITIES, uuidv7 } from '@simplecrm/shared';
import { DbService } from '../db/db.service';
import { captureUnexpectedException } from '../common/sentry';
import { errorType, sanitizeLogFields } from '../common/log-sanitizer';
import { decrypt } from '../common/crypto';
import { e164FromWhatsapp } from '../common/phone';
import { serverInsert, serverUpdate } from '../sync/row-store';
import { WhatsappJob } from './whatsapp-job';
import { PermanentWhatsappError } from './whatsapp-failure';
import { WhatsappOutboxService } from './whatsapp-outbox';

const CSW_MS = 24 * 3600 * 1000;
const digits = (s: string) => s.replace(/\D/g, '');

@Injectable()
export class WhatsappService {
  constructor(
    private db: DbService,
    private readonly log: PinoLogger,
    private readonly outbox: WhatsappOutboxService,
  ) {}

  async processQueuedMessage(
    job: WhatsappJob,
    attemptNumber = 1,
    maxAttempts = 4,
  ): Promise<{ kind: 'busy'; retryAfterMs: number } | undefined> {
    const claim = await this.outbox.claimDelivery(job);
    if (claim.kind === 'busy') return claim;
    if (claim.kind === 'finished') {
      await this.outbox.reconcileReplay(job);
      return;
    }
    if (claim.kind !== 'claimed') return;
    try {
      try {
        await this.send(claim.tenantId, claim.messageId);
      } catch (error) {
        if (error instanceof PermanentWhatsappError || attemptNumber >= maxAttempts) {
          await this.outbox.recordTerminalFailure(claim, error, attemptNumber);
          if (error instanceof PermanentWhatsappError) return;
        }
        throw error;
      }
      await this.outbox.completeReplay(claim);
    } finally {
      await this.outbox.releaseDelivery(claim);
    }
  }

  reportFinalQueueFailure(error: unknown, job: WhatsappJob, attempt: number): void {
    this.log.error(sanitizeLogFields({
      event: 'whatsapp.queue_job.failed',
      requestId: job.requestId,
      attempt,
      errorType: errorType(error),
    }));
    captureUnexpectedException(error, { requestId: job.requestId, operation: 'whatsapp_queue_job' });
  }

  reportWebhookFailure(error: unknown, requestId: string) {
    this.log.error(sanitizeLogFields({
      event: 'whatsapp.webhook.failed',
      requestId,
      errorType: errorType(error),
    }));
    captureUnexpectedException(error, { requestId, operation: 'whatsapp_webhook' });
  }

  // ---------------------------------------------------------------- webhook security
  verifyChallenge(q: Record<string, string>): string | null {
    return q['hub.mode'] === 'subscribe' && q['hub.verify_token'] === process.env.WA_VERIFY_TOKEN ? q['hub.challenge'] : null;
  }

  verifySignature(raw: Buffer | undefined, header: string | undefined): boolean {
    if (!raw || !header || !process.env.WA_APP_SECRET) return false;
    const expected = 'sha256=' + createHmac('sha256', process.env.WA_APP_SECRET).update(raw).digest('hex');
    const a = Buffer.from(expected), b = Buffer.from(header);
    return a.length === b.length && timingSafeEqual(a, b);
  }

  // ---------------------------------------------------------------- inbound
  /** Processes a Meta webhook payload. Always idempotent (wamid is unique per tenant). */
  async handleWebhook(payload: any, requestId: string) {
    for (const entry of payload?.entry ?? []) {
      for (const ch of entry.changes ?? []) {
        const v = ch.value;
        const phoneNumberId = v?.metadata?.phone_number_id as string | undefined;
        if (!phoneNumberId) continue;
        const [acct] = await this.db.query(`select tenant_id from whatsapp_accounts where phone_number_id = $1`, [phoneNumberId]);
        if (!acct) {
          this.log.warn(sanitizeLogFields({ event: 'whatsapp.webhook.unknown_account', requestId }));
          continue;
        }
        const tenantId = acct.tenant_id as string;
        for (const m of v.messages ?? []) await this.onInbound(tenantId, m, v.contacts?.[0]?.profile?.name);
        for (const s of v.statuses ?? []) await this.onStatus(tenantId, s);
      }
    }
  }

  private async onInbound(tenantId: string, m: any, profileName?: string) {
    const from = digits(String(m.from ?? ''));
    if (!from) return;
    const body = m.type === 'text' ? String(m.text?.body ?? '') : `[${m.type}]`;
    await this.db.tx(tenantId, async (c) => {
      const dup = await c.query(`select 1 from messages where wa_message_id = $1`, [m.id]);
      if (dup.rowCount) return;

      // A14: match on the whole number. The old `right(phone, 10)` suffix match put a Delhi
      // landline and a Mumbai mobile on the same lead, and broke outright outside India.
      // The digits comparison is the fallback for rows written before the backfill.
      const e164 = e164FromWhatsapp(from);
      let lead = (await c.query(
        `select id, owner_id from leads
          where deleted_at is null
            and (phone = $1 or regexp_replace(coalesce(phone,''), '\\D', '', 'g') = $2)
          order by (phone = $1) desc
          limit 1`, [e164, from])).rows[0];
      if (!lead) {
        const owner = (await c.query(`select id from users where role = 'owner' and status = 'active' order by created_at limit 1`)).rows[0];
        const id = uuidv7();
        await serverInsert(c, tenantId, 'leads', id, {
          name: profileName ?? e164 ?? `+${from}`, phone: e164, source: 'WhatsApp', stage: 'New', temp: 'Warm',
          valueMinor: 0, currency: 'INR', tags: [], ownerId: owner.id,
        });
        lead = { id, owner_id: owner.id };
      }
      // opt-out keywords
      const stop = /^(stop|unsubscribe)$/i.test(body.trim());
      await serverUpdate(c, tenantId, 'leads', lead.id, {
        lastInboundAt: new Date().toISOString(), ...(stop ? { waOptIn: false } : {}),
      });
      await serverInsert(c, tenantId, 'messages', uuidv7(), {
        leadId: lead.id, body, direction: 'in', status: 'received', waMessageId: m.id, ownerId: lead.owner_id,
      });
    });
  }

  private async onStatus(tenantId: string, s: any) {
    const status = ({ sent: 'sent', delivered: 'delivered', read: 'read', failed: 'failed' } as Record<string, string>)[s.status];
    if (!status) return;
    await this.db.tx(tenantId, async (c) => {
      const r = (await c.query(`select id, status from messages where wa_message_id = $1`, [s.id])).rows[0];
      if (!r) return;
      const rank = ['queued', 'sent', 'delivered', 'read'];
      if (status !== 'failed' && rank.indexOf(status) <= rank.indexOf(r.status)) return; // webhooks can arrive out of order
      await serverUpdate(c, tenantId, 'messages', r.id, { status, ...(status === 'failed' ? { error: s.errors?.[0]?.title ?? 'failed' } : {}) });
    });
  }

  // ---------------------------------------------------------------- outbound
  /** Sends one queued message, enforcing opt-in and the 24h customer-service window. */
  async send(tenantId: string, messageId: string) {
    const ctx = await this.db.tx(tenantId, async (c) => {
      const m = (await c.query(`select * from messages where id = $1`, [messageId])).rows[0];
      if (!m || m.status !== 'queued') return null;
      const lead = (await c.query(`select phone, wa_opt_in, last_inbound_at from leads where id = $1`, [m.lead_id])).rows[0];
      return { m, lead };
    });
    if (!ctx) return;
    const { m, lead } = ctx;
    if (!lead?.phone) throw new PermanentWhatsappError('business_rule', 'lead_has_no_phone');
    const [acct] = await this.db.query(`select phone_number_id, token_enc from whatsapp_accounts where tenant_id = $1`, [tenantId]);
    if (!acct) throw new PermanentWhatsappError('business_rule', 'whatsapp_not_connected');

    const inWindow = lead.last_inbound_at && Date.now() - new Date(lead.last_inbound_at).getTime() < CSW_MS;
    const isTemplate = !!m.template_name;
    if (!isTemplate && !inWindow) throw new PermanentWhatsappError('business_rule', 'outside_24h_window_use_template');
    if (isTemplate && !lead.wa_opt_in && !inWindow) throw new PermanentWhatsappError('business_rule', 'no_opt_in');

    const body = isTemplate
      ? { messaging_product: 'whatsapp', to: digits(lead.phone), type: 'template',
          template: { name: m.template_name, language: { code: 'en' },
            components: m.template_vars?.length ? [{ type: 'body', parameters: m.template_vars.map((t: string) => ({ type: 'text', text: t })) }] : [] } }
      : { messaging_product: 'whatsapp', to: digits(lead.phone), type: 'text', text: { body: m.body } };

    const res = await fetch(`https://graph.facebook.com/${process.env.WA_GRAPH_VERSION ?? 'v21.0'}/${acct.phone_number_id}/messages`, {
      method: 'POST',
      headers: { authorization: `Bearer ${decrypt(acct.token_enc)}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    if (res.status >= 500 || res.status === 429 || res.status === 408) {
      throw new Error(`whatsapp transient ${res.status}`);
    }
    if (!res.ok) throw new PermanentWhatsappError('provider_rejected', `provider_http_${res.status}`, res.status);
    const json: any = await res.json().catch(() => ({}));
    await this.db.tx(tenantId, (c) => serverUpdate(c, tenantId, 'messages', messageId, { status: 'sent', waMessageId: json.messages?.[0]?.id }));
  }
}

void SYNC_ENTITIES; // keep import for future template sync
