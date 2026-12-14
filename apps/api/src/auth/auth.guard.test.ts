import { sign } from 'jsonwebtoken';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuthGuard } from './auth.guard';
import { ALLOW_WIPE } from './decorators';

const originalSecret = process.env.JWT_ACCESS_SECRET;
afterEach(() => {
  if (originalSecret === undefined) delete process.env.JWT_ACCESS_SECRET;
  else process.env.JWT_ACCESS_SECRET = originalSecret;
});

describe('AuthGuard request context', () => {
  it('preserves the validated HTTP request ID in authenticated context', async () => {
    const secret = 'test-only-access-secret-123456';
    process.env.JWT_ACCESS_SECRET = secret;
    const actorId = '11111111-1111-4111-8111-111111111111';
    const req = {
      id: 'req-client-1234',
      headers: { authorization: `Bearer ${sign({ sub: actorId, tid: 'tenant' }, secret)}` },
      ctx: undefined as unknown,
    };
    const reflector = { getAllAndOverride: vi.fn(() => undefined) };
    const db = {
      tx: vi.fn(async (_tenantId: string, fn: (client: { query: () => Promise<unknown> }) => Promise<unknown>) =>
        fn({ query: async () => ({ rowCount: 1, rows: [{ id: actorId, role: 'owner', status: 'active' }] }) })),
    };
    const teams = { teamIds: vi.fn(async () => []) };
    const guard = new AuthGuard(reflector as never, db as never, teams as never);
    const context = {
      getHandler: () => () => undefined,
      getClass: () => class {},
      switchToHttp: () => ({ getRequest: () => req }),
    };

    await expect(guard.canActivate(context as never)).resolves.toBe(true);
    expect(req.ctx).toMatchObject({ tenantId: 'tenant', requestId: 'req-client-1234' });
  });

  it('preserves the request ID in the wipe-only context for deactivated users', async () => {
    const secret = 'test-only-access-secret-123456';
    process.env.JWT_ACCESS_SECRET = secret;
    const actorId = '11111111-1111-4111-8111-111111111111';
    const req = {
      id: 'req-wipe-1234',
      headers: { authorization: `Bearer ${sign({ sub: actorId, tid: 'tenant' }, secret)}` },
      ctx: undefined as unknown,
    };
    const reflector = {
      getAllAndOverride: vi.fn((key: string) => key === ALLOW_WIPE ? true : undefined),
    };
    const db = {
      tx: vi.fn(async (_tenantId: string, fn: (client: { query: () => Promise<unknown> }) => Promise<unknown>) =>
        fn({ query: async () => ({
          rowCount: 1,
          rows: [{ id: actorId, role: 'owner', status: 'inactive', wipe_requested_at: 'pending' }],
        }) })),
    };
    const teams = { teamIds: vi.fn(async () => []) };
    const guard = new AuthGuard(reflector as never, db as never, teams as never);
    const context = {
      getHandler: () => () => undefined,
      getClass: () => class {},
      switchToHttp: () => ({ getRequest: () => req }),
    };

    await expect(guard.canActivate(context as never)).resolves.toBe(true);
    expect(req.ctx).toMatchObject({
      tenantId: 'tenant',
      actor: { id: actorId, role: 'owner', teamIds: [] },
      requestId: 'req-wipe-1234',
    });
    expect(teams.teamIds).not.toHaveBeenCalled();
  });
});
