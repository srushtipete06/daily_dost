import { HttpException, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { createHash } from 'crypto';
import type { z } from 'zod';
import { DbService } from '../db/db.service';
import { makeProvider, type LlmProvider } from './llm.provider';

/**
 * C23 · The one way AI is called. Every feature goes through `run`, which in order:
 *
 *  1. **Guards** — the workspace opted in, and has quota left this month (else a 429 that says
 *     when it resets). Cached answers and failures do not count against the quota.
 *  2. **Caches** — an identical request (same tenant, feature, model and prompt) inside the TTL is
 *     answered from memory, at no cost.
 *  3. **Calls** the provider with the feature's model: the small one for classification-style
 *     work, the large one for writing.
 *  4. **Validates** the output against the feature's zod schema, and on a bad answer asks once
 *     more, telling the model what was wrong. A second bad answer is a 502, never bad data.
 *  5. **Meters** every attempt into `ai_runs`: tokens, cost in micro-dollars, status, attempts.
 *
 * Storage sits behind `AiStore` so the rules above are unit-tested without a database.
 */

export type ModelTier = 'small' | 'large';

export interface AiPolicy { enabled: boolean; monthlyQuota: number }
export interface AiRunRecord {
  tenantId: string; userId: string | null; feature: string; model: string | null;
  status: 'ok' | 'cached' | 'invalid_output' | 'error'; tokensIn: number; tokensOut: number; costMicro: number; attempts: number;
}
export interface AiStore {
  policy(tenantId: string): Promise<AiPolicy>;
  /** Runs that count against this month's quota. */
  usedThisMonth(tenantId: string): Promise<number>;
  log(run: AiRunRecord): Promise<void>;
}

export interface AiRequest<T> {
  tenantId: string;
  userId: string | null;
  feature: string;
  tier: ModelTier;
  system: string;
  user: string;
  schema: z.ZodType<T, z.ZodTypeDef, unknown>;
  maxTokens?: number;
  /** 0 disables caching for this call (e.g. anything with a random element the user wants fresh). */
  cacheTtlMs?: number;
}

export const DEFAULT_CACHE_TTL_MS = 10 * 60_000;
const CACHE_MAX = 500;

/** Price per token, in micro-dollars. Configurable because prices and models change. */
export function costMicro(tokensIn: number, tokensOut: number, env: NodeJS.ProcessEnv = process.env) {
  const pin = Number(env.AI_PRICE_IN_MICRO_PER_TOKEN ?? 3);   // $3 per million input tokens
  const pout = Number(env.AI_PRICE_OUT_MICRO_PER_TOKEN ?? 15); // $15 per million output tokens
  return Math.round(tokensIn * pin + tokensOut * pout);
}

export const modelFor = (tier: ModelTier, env: NodeJS.ProcessEnv = process.env) =>
  tier === 'small' ? (env.AI_MODEL_SMALL || env.AI_MODEL || 'claude-haiku-5-5') : (env.AI_MODEL || 'claude-sonnet-5-5');

/** The first day of next month, UTC: when this month's quota resets. */
export const quotaResetsAt = (now = new Date()) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));

/** Models sometimes wrap JSON in a code fence or a sentence; take the outermost object. */
export function extractJson(text: string): unknown {
  const t = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  try { return JSON.parse(t); } catch { /* fall through */ }
  const a = t.indexOf('{'), b = t.lastIndexOf('}');
  if (a >= 0 && b > a) return JSON.parse(t.slice(a, b + 1));
  throw new SyntaxError('no JSON object in the output');
}

export class AiGatewayCore {
  private cache = new Map<string, { at: number; value: unknown }>();
  constructor(private store: AiStore, private llm: LlmProvider, private now: () => number = Date.now, private env: NodeJS.ProcessEnv = process.env) {}

  async run<T>(r: AiRequest<T>): Promise<{ value: T; cached: boolean; model: string }> {
    const policy = await this.store.policy(r.tenantId);
    if (!policy.enabled) {
      throw new HttpException({ error: 'ai_not_enabled', message: 'AI features are off for this workspace. An admin can turn them on in Settings.' }, 403);
    }
    const model = modelFor(r.tier, this.env);
    const ttl = r.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
    const key = createHash('sha256').update([r.tenantId, r.feature, model, r.system, r.user].join('\u0000')).digest('hex');
    const hit = ttl > 0 ? this.cache.get(key) : undefined;
    if (hit && this.now() - hit.at < ttl) {
      await this.store.log({ tenantId: r.tenantId, userId: r.userId, feature: r.feature, model, status: 'cached', tokensIn: 0, tokensOut: 0, costMicro: 0, attempts: 0 });
      return { value: hit.value as T, cached: true, model };
    }

    const used = await this.store.usedThisMonth(r.tenantId);
    if (used >= policy.monthlyQuota) {
      const resetsAt = quotaResetsAt(new Date(this.now()));
      throw new HttpException({
        error: 'ai_quota_exhausted', quota: policy.monthlyQuota, used, resetsAt: resetsAt.toISOString(),
        message: `This workspace has used all ${policy.monthlyQuota} AI requests for the month. They reset on ${resetsAt.toISOString().slice(0, 10)}.`,
      }, 429);
    }

    let tokensIn = 0, tokensOut = 0, attempts = 0;
    let user = r.user;
    let lastProblem = '';
    try {
      while (attempts < 2) {
        attempts++;
        const out = await this.llm.complete({ system: r.system, user, maxTokens: r.maxTokens, model });
        tokensIn += out.tokensIn; tokensOut += out.tokensOut;
        let parsed: z.SafeParseReturnType<unknown, T>;
        try { parsed = r.schema.safeParse(extractJson(out.text)); }
        catch (e) { parsed = { success: false, error: { issues: [{ message: (e as Error).message, path: [] }] } } as never; }
        if (parsed.success) {
          await this.store.log({ tenantId: r.tenantId, userId: r.userId, feature: r.feature, model, status: 'ok', tokensIn, tokensOut, costMicro: costMicro(tokensIn, tokensOut, this.env), attempts });
          if (ttl > 0) this.remember(key, parsed.data);
          return { value: parsed.data, cached: false, model };
        }
        lastProblem = parsed.error.issues.slice(0, 3).map((i) => `${i.path.join('.') || 'output'}: ${i.message}`).join('; ');
        // One retry, telling the model exactly what was wrong. The data stays quoted as before.
        user = `${r.user}\n\nYour previous answer was not valid for the requested JSON shape (${lastProblem}). Reply again with ONLY the JSON object.`;
      }
    } catch (e) {
      await this.store.log({ tenantId: r.tenantId, userId: r.userId, feature: r.feature, model, status: 'error', tokensIn, tokensOut, costMicro: costMicro(tokensIn, tokensOut, this.env), attempts }).catch(() => undefined);
      if (e instanceof HttpException) throw e; // e.g. ai_disabled from the disabled provider
      throw new ServiceUnavailableException({ error: 'ai_unavailable', message: 'AI is temporarily unavailable. Please try again.' });
    }
    await this.store.log({ tenantId: r.tenantId, userId: r.userId, feature: r.feature, model, status: 'invalid_output', tokensIn, tokensOut, costMicro: costMicro(tokensIn, tokensOut, this.env), attempts });
    throw new HttpException({ error: 'ai_invalid_output', message: 'The AI gave an answer we could not use, twice. Nothing was changed; please try again.', detail: lastProblem }, 502);
  }

  private remember(key: string, value: unknown) {
    if (this.cache.size >= CACHE_MAX) this.cache.delete(this.cache.keys().next().value as string); // oldest first
    this.cache.set(key, { at: this.now(), value });
  }
}

/** The Postgres-backed store and the Nest service everything injects. */
@Injectable()
export class AiGateway extends AiGatewayCore {
  constructor(private db: DbService) {
    super({
      policy: async (tenantId) => {
        const s = (await db.query(`select settings from tenants where id = $1`, [tenantId]))[0]?.settings ?? {};
        return { enabled: !!s.aiEnabled, monthlyQuota: Number(s.aiMonthlyQuota ?? 500) };
      },
      usedThisMonth: (tenantId) => db.tx(tenantId, async (c) =>
        (await c.query(`select count(*)::int n from ai_runs where created_at >= date_trunc('month', now()) and status in ('ok', 'invalid_output')`)).rows[0].n),
      log: (r) => db.tx(r.tenantId, async (c) => {
        await c.query(
          `insert into ai_runs(tenant_id,user_id,feature,model,status,tokens_in,tokens_out,cost_micro,attempts) values($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
          [r.tenantId, r.userId, r.feature, r.model, r.status, r.tokensIn, r.tokensOut, r.costMicro, r.attempts]);
      }),
    }, makeProvider());
  }

  /** C23 · What the quota screen shows. */
  usage(tenantId: string) {
    return this.db.tx(tenantId, async (c) => {
      const s = (await c.query(`select settings from tenants where id = $1`, [tenantId])).rows[0]?.settings ?? {};
      const rows = (await c.query(
        `select feature, count(*) filter (where status in ('ok','invalid_output'))::int as runs,
                count(*) filter (where status = 'cached')::int as cached,
                count(*) filter (where status in ('error','invalid_output'))::int as failures,
                coalesce(sum(tokens_in),0)::int as "tokensIn", coalesce(sum(tokens_out),0)::int as "tokensOut",
                coalesce(sum(cost_micro),0)::bigint as "costMicro"
           from ai_runs where created_at >= date_trunc('month', now()) group by feature order by feature`)).rows;
      const used = rows.reduce((n, r) => n + r.runs, 0);
      const quota = Number(s.aiMonthlyQuota ?? 500);
      return {
        enabled: !!s.aiEnabled, quota, used, remaining: Math.max(0, quota - used), resetsAt: quotaResetsAt().toISOString(),
        costMicro: rows.reduce((n, r) => n + Number(r.costMicro), 0),
        models: { small: modelFor('small'), large: modelFor('large') },
        byFeature: rows.map((r) => ({ ...r, costMicro: Number(r.costMicro) })),
      };
    });
  }
}
