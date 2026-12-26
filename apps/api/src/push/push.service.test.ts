import { describe, expect, it, vi } from 'vitest';
import { NotFoundException } from '@nestjs/common';
import { PushService } from './push.service';

const TENANT = '11111111-1111-4111-8111-111111111111';
const USER = 'oooooooo-1111-4111-8111-111111111111';
const DEVICE = 'mobile-aaaaaaaa-1111-4111-8111-111111111111';
const TOKEN = 'ExponentPushToken[aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee]';

function ctx(userId: string = USER) {
  return { tenantId: TENANT, actor: { id: userId, role: 'owner', teamIds: [] }, requestId: 'req-1' } as any;
}

function makeDb(sqlResults: Map<string, any>) {
  const query = vi.fn(async (_sql: string, params: any[] = []) => {
    const key = params.join('|');
    const result = sqlResults.get(key);
    if (result === undefined) return { rows: [], rowCount: 0 };
    return result;
  });
  const tx = vi.fn(async (_tenantId: string, fn: (c: { query: typeof query }) => Promise<unknown>) => {
    return fn({ query });
  });
  return { db: { query, tx } as any, query, tx };
}

describe('PushService (C7)', () => {
  it('registers a token for the caller\'s device', async () => {
    const deviceRow = { rows: [{ id: DEVICE }], rowCount: 1 };
    const sql = new Map([[`${TENANT}|${USER}|${DEVICE}`, deviceRow]]);
    const { db, query } = makeDb(sql);
    const provider = { send: vi.fn().mockResolvedValue({ ok: true }) };
    const svc = new PushService(db, { info: vi.fn() } as any, provider as any);

    await svc.registerToken(ctx(USER), DEVICE, TOKEN, 'expo');

    // The insert call is the 2nd query (after device lookup).
    const calls = query.mock.calls;
    const insertCall = calls.find((c) => typeof c[0] === 'string' && c[0].includes('insert into push_tokens'));
    expect(insertCall).toBeDefined();
    expect(insertCall![1]).toEqual([TENANT, USER, DEVICE, TOKEN, 'expo']);
  });

  it('rejects registration for an unknown device', async () => {
    const sql = new Map([[`${TENANT}|${USER}|mobile-nope`, { rows: [], rowCount: 0 }]]);
    const { db } = makeDb(sql);
    const svc = new PushService(db, { info: vi.fn() } as any);

    await expect(svc.registerToken(ctx(USER), 'mobile-nope', TOKEN, 'expo'))
      .rejects.toMatchObject({ message: 'No such device.' });
  });

  it('unregisters a token for the caller\'s device', async () => {
    const deviceRow = { rows: [{ id: DEVICE }], rowCount: 1 };
    const sql = new Map([[`${TENANT}|${USER}|${DEVICE}`, deviceRow]]);
    const { db, query } = makeDb(sql);
    const svc = new PushService(db, { info: vi.fn() } as any);

    await svc.unregisterToken(ctx(USER), DEVICE, TOKEN);

    const calls = query.mock.calls;
    const updateCall = calls.find((c) => typeof c[0] === 'string' && c[0].includes('update push_tokens set active = false'));
    expect(updateCall).toBeDefined();
    expect(updateCall![1]).toEqual([TENANT, USER, DEVICE, TOKEN]);
  });

  it('lists only active tokens for the caller', async () => {
    const rows = [{ id: 't1', token: TOKEN, platform: 'expo', active: true }];
    const sql = new Map([[`${TENANT}|${USER}`, { rows, rowCount: 1 }]]);
    const { db, query } = makeDb(sql);
    const svc = new PushService(db, { info: vi.fn() } as any);

    const out = await svc.listTokens(ctx(USER));

    expect(out).toEqual(rows);
    const calls = query.mock.calls;
    const listCall = calls.find((c) => typeof c[0] === 'string' && c[0].includes('push_tokens') && c[0].includes('active = true'));
    expect(listCall).toBeDefined();
    expect(listCall![1]).toEqual([TENANT, USER]);
  });

  it('forbids listing another user\'s tokens without user:manage', async () => {
    const svc = new PushService(
      { tx: vi.fn() } as any,
      { info: vi.fn() } as any,
    );
    await expect(svc.listTokens({ tenantId: TENANT, actor: { id: USER, role: 'viewer', teamIds: [] }, requestId: 'r' }, 'other-user'))
      .rejects.toMatchObject({ status: 403 });
  });

  it('sends to all active tokens and revokes permanently invalid ones', async () => {
    const rows = [
      { id: 't1', token: 'token-1', platform: 'expo', active: true },
      { id: 't2', token: 'token-2', platform: 'fcm', active: true },
    ];
    const sql = new Map([[`${USER}`, { rows, rowCount: 2 }]]);
    const { db, query, tx } = makeDb(sql);
    const provider = {
      send: vi.fn()
        .mockResolvedValueOnce({ ok: true })
        .mockResolvedValueOnce({ ok: false, reason: 'invalid' }),
    };
    const svc = new PushService(db, { info: vi.fn() } as any, provider as any);

    const out = await svc.sendToUser(TENANT, USER, 'Hi', 'body');

    expect(out).toEqual({ sent: 1, failed: 1, revoked: 1 });
    // Invalid token revoked
    const revokeCall = query.mock.calls.find((c) => typeof c[0] === 'string' && c[0].includes('update push_tokens set active = false'));
    expect(revokeCall).toBeDefined();
    expect(revokeCall![1]).toEqual([USER, 'token-2']);
  });

  it('revokes all tokens for a user', async () => {
    const { db, query } = makeDb(new Map());
    const svc = new PushService(db, { info: vi.fn() } as any);

    await svc.revokeAllForUser(TENANT, USER);

    const calls = query.mock.calls;
    const revokeCall = calls.find((c) => typeof c[0] === 'string' && c[0].includes('update push_tokens set active = false'));
    expect(revokeCall).toBeDefined();
    expect(revokeCall![1]).toEqual([TENANT, USER]);
  });
});
