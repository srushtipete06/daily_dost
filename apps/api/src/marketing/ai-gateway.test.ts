import { describe, expect, it, vi } from 'vitest';
import { HttpException } from '@nestjs/common';
import { z } from 'zod';
import { AiGatewayCore, costMicro, extractJson, modelFor, quotaResetsAt, type AiRunRecord, type AiStore } from './ai-gateway';
import type { LlmProvider } from './llm.provider';

const schema = z.object({ answer: z.string() });
const req = { tenantId: 't1', userId: 'u1', feature: 'test', tier: 'large' as const, system: 'sys', user: 'hello', schema };

function setup(opts: { enabled?: boolean; quota?: number; used?: number; replies?: string[]; throws?: Error } = {}) {
  const runs: AiRunRecord[] = [];
  const store: AiStore = {
    policy: async () => ({ enabled: opts.enabled ?? true, monthlyQuota: opts.quota ?? 10 }),
    usedThisMonth: async () => (opts.used ?? 0) + runs.filter((r) => r.status === 'ok' || r.status === 'invalid_output').length,
    log: async (r) => { runs.push(r); },
  };
  const replies = [...(opts.replies ?? ['{"answer":"hi"}'])];
  const complete = vi.fn(async (_o: Parameters<LlmProvider['complete']>[0]) => {
    if (opts.throws) throw opts.throws;
    return { text: replies.shift() ?? '{"answer":"again"}', tokensIn: 100, tokensOut: 20, model: 'm' };
  });
  let t = 1_000_000;
  const gw = new AiGatewayCore(store, { complete }, () => t, { AI_MODEL: 'big', AI_MODEL_SMALL: 'small' } as never);
  return { gw, runs, complete, advance: (ms: number) => { t += ms; } };
}
const status = async (p: Promise<unknown>) => { try { await p; return 0; } catch (e) { return (e as HttpException).getStatus(); } };

describe('C23 · AI gateway', () => {
  it('runs, validates and meters a call', async () => {
    const { gw, runs } = setup();
    expect(await gw.run(req)).toEqual({ value: { answer: 'hi' }, cached: false, model: 'big' });
    expect(runs).toEqual([expect.objectContaining({ status: 'ok', tokensIn: 100, tokensOut: 20, costMicro: 100 * 3 + 20 * 15, attempts: 1, model: 'big' })]);
  });

  it('uses the small model for small work', async () => {
    const { gw, complete } = setup();
    await gw.run({ ...req, tier: 'small' });
    expect(complete.mock.calls[0][0].model).toBe('small');
  });

  it('answers a repeat from the cache, free and without counting against the quota', async () => {
    const { gw, runs, complete, advance } = setup();
    await gw.run(req);
    const again = await gw.run(req);
    expect(again.cached).toBe(true);
    expect(complete).toHaveBeenCalledTimes(1);
    expect(runs.map((r) => r.status)).toEqual(['ok', 'cached']);
    advance(11 * 60_000);
    expect((await gw.run(req)).cached).toBe(false); // past the 10-minute TTL
    expect((await gw.run({ ...req, user: 'different' })).cached).toBe(false);
  });

  it('retries once when the answer does not fit the schema, telling the model why', async () => {
    const { gw, runs, complete } = setup({ replies: ['Sure! {"wrong": 1}', '```json\n{"answer":"fixed"}\n```'] });
    expect((await gw.run(req)).value).toEqual({ answer: 'fixed' });
    expect(complete).toHaveBeenCalledTimes(2);
    expect(complete.mock.calls[1][0].user).toMatch(/not valid for the requested JSON shape \(answer: Required\)/);
    expect(runs[0]).toMatchObject({ status: 'ok', attempts: 2, tokensIn: 200, tokensOut: 40 });
  });

  it('gives up after a second bad answer with a 502, and meters both attempts', async () => {
    const { gw, runs } = setup({ replies: ['nope', 'still nope'] });
    expect(await status(gw.run(req))).toBe(502);
    expect(runs[0]).toMatchObject({ status: 'invalid_output', attempts: 2 });
  });

  it('refuses when AI is off for the workspace (403) or the quota is used up (429, saying when it resets)', async () => {
    expect(await status(setup({ enabled: false }).gw.run(req))).toBe(403);
    const { gw, complete } = setup({ quota: 5, used: 5 });
    try { await gw.run(req); expect.unreachable(); }
    catch (e) {
      expect((e as HttpException).getStatus()).toBe(429);
      expect((e as HttpException).getResponse()).toMatchObject({ error: 'ai_quota_exhausted', quota: 5, used: 5 });
    }
    expect(complete).not.toHaveBeenCalled();
  });

  it('turns a provider failure into a 503 and logs it without charging quota', async () => {
    const { gw, runs } = setup({ throws: new Error('socket hang up') });
    expect(await status(gw.run(req))).toBe(503);
    expect(runs[0].status).toBe('error');
  });

  it('prices, picks models, finds JSON and knows when quota resets', () => {
    expect(costMicro(1_000_000, 0, {} as never)).toBe(3_000_000); // $3
    expect(costMicro(0, 1000, { AI_PRICE_OUT_MICRO_PER_TOKEN: '75' } as never)).toBe(75_000);
    expect(modelFor('small', { AI_MODEL: 'big' } as never)).toBe('big');
    expect(extractJson('Here you go: {"a":1} hope that helps')).toEqual({ a: 1 });
    expect(() => extractJson('no json here')).toThrow();
    expect(quotaResetsAt(new Date('2026-12-12T10:00:00Z')).toISOString()).toBe('2027-01-01T00:00:00.000Z');
  });
});
