import { sign } from 'jsonwebtoken';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthGuard } from './auth.guard';
import { PERMISSION } from './decorators';

const originalSecret = process.env.JWT_ACCESS_SECRET;
afterEach(() => {
  if (originalSecret === undefined) delete process.env.JWT_ACCESS_SECRET;
  else process.env.JWT_ACCESS_SECRET = originalSecret;
});

describe('AuthGuard security', () => {
  const secret = 'test-only-access-secret-123456';
  beforeEach(() => { process.env.JWT_ACCESS_SECRET = secret; });

  // A25: Test that JWT tenant claim is used for data access - tenant isolation is enforced by JWT
  it('uses tenant from JWT claims for data access', async () => {
    const userId = '11111111-1111-4111-8111-111111111111';
    const tenantId = 'tenant-a';

    // Token contains tenant-a
    const token = sign({ sub: userId, tid: tenantId }, secret);

    const req = {
      id: 'req-test',
      headers: { authorization: `Bearer ${token}` },
      ctx: undefined as unknown,
    };
    const reflector = { getAllAndOverride: vi.fn(() => undefined) };
    const db = {
      tx: vi.fn(async (passedTenantId: string, fn: (client: { query: () => Promise<unknown> }) => Promise<unknown>) => {
        // Verify the tenant ID from JWT is passed to db.tx
        expect(passedTenantId).toBe(tenantId);
        return fn({ query: async () => ({ rowCount: 1, rows: [{ id: userId, role: 'owner', status: 'active' }] }) });
      }),
    };
    const teams = { teamIds: vi.fn(async () => []) };
    const guard = new AuthGuard(reflector as never, db as never, teams as never);
    const context = {
      getHandler: () => () => undefined,
      getClass: () => class {},
      switchToHttp: () => ({ getRequest: () => req }),
    };

    const result = await guard.canActivate(context as never);
    expect(result).toBe(true);
    // Verify db.tx was called with the correct tenant from JWT
    expect(db.tx).toHaveBeenCalledWith(tenantId, expect.any(Function));
  });

  // A25: Test that deactivated users are rejected
  it('rejects deactivated users', async () => {
    const userId = '11111111-1111-4111-8111-111111111111';
    const req = {
      id: 'req-test',
      headers: { authorization: `Bearer ${sign({ sub: userId, tid: 'tenant' }, secret)}` },
      ctx: undefined as unknown,
    };
    const reflector = { getAllAndOverride: vi.fn(() => undefined) };
    const db = {
      tx: vi.fn(async (_tenantId: string, fn: (client: { query: () => Promise<unknown> }) => Promise<unknown>) =>
        fn({ query: async () => ({ rowCount: 1, rows: [{ id: userId, role: 'owner', status: 'inactive' }] }) })),
    };
    const teams = { teamIds: vi.fn() };
    const guard = new AuthGuard(reflector as never, db as never, teams as never);
    const context = {
      getHandler: () => () => undefined,
      getClass: () => class {},
      switchToHttp: () => ({ getRequest: () => req }),
    };

    await expect(guard.canActivate(context as never)).rejects.toThrow();
  });

  // A25: Test permission enforcement - sales_exec cannot do owner actions
  it('enforces role-based permissions - sales_exec cannot manage users', async () => {
    const userId = '11111111-1111-4111-8111-111111111111';
    const req = {
      id: 'req-test',
      headers: { authorization: `Bearer ${sign({ sub: userId, tid: 'tenant' }, secret)}` },
      ctx: undefined as unknown,
    };
    const reflector = {
      getAllAndOverride: vi.fn((key: string) => {
        if (key === PERMISSION) return 'user:manage';
        return undefined;
      }),
    };
    const db = {
      tx: vi.fn(async (_tenantId: string, fn: (client: { query: () => Promise<unknown> }) => Promise<unknown>) =>
        fn({ query: async () => ({ rowCount: 1, rows: [{ id: userId, role: 'sales_exec', status: 'active' }] }) })),
    };
    const teams = { teamIds: vi.fn(async () => ['userId']) };
    const guard = new AuthGuard(reflector as never, db as never, teams as never);
    const context = {
      getHandler: () => () => undefined,
      getClass: () => class {},
      switchToHttp: () => ({ getRequest: () => req }),
    };

    // sales_exec doesn't have user:manage permission - should throw ForbiddenException
    await expect(guard.canActivate(context as never)).rejects.toThrow();
  });

  // A25: Test viewer role has limited access
  it('enforces viewer role cannot create or update', async () => {
    const userId = '11111111-1111-4111-8111-111111111111';
    const req = {
      id: 'req-test',
      headers: { authorization: `Bearer ${sign({ sub: userId, tid: 'tenant' }, secret)}` },
      ctx: undefined as unknown,
    };
    const reflector = {
      getAllAndOverride: vi.fn((key: string) => {
        if (key === PERMISSION) return 'lead:create';
        return undefined;
      }),
    };
    const db = {
      tx: vi.fn(async (_tenantId: string, fn: (client: { query: () => Promise<unknown> }) => Promise<unknown>) =>
        fn({ query: async () => ({ rowCount: 1, rows: [{ id: userId, role: 'viewer', status: 'active' }] }) })),
    };
    const teams = { teamIds: vi.fn(async () => []) };
    const guard = new AuthGuard(reflector as never, db as never, teams as never);
    const context = {
      getHandler: () => () => undefined,
      getClass: () => class {},
      switchToHttp: () => ({ getRequest: () => req }),
    };

    // viewer doesn't have lead:create permission - should throw
    await expect(guard.canActivate(context as never)).rejects.toThrow();
  });

  // A25: Test invalid JWT is rejected
  it('rejects invalid JWT tokens', async () => {
    const req = {
      id: 'req-test',
      headers: { authorization: 'Bearer invalid.token.here' },
      ctx: undefined as unknown,
    };
    const reflector = { getAllAndOverride: vi.fn(() => undefined) };
    const db = { tx: vi.fn() };
    const teams = { teamIds: vi.fn() };
    const guard = new AuthGuard(reflector as never, db as never, teams as never);
    const context = {
      getHandler: () => () => undefined,
      getClass: () => class {},
      switchToHttp: () => ({ getRequest: () => req }),
    };

    await expect(guard.canActivate(context as never)).rejects.toThrow();
  });

  // A25: Test missing authorization header
  it('rejects requests without authorization header', async () => {
    const req = {
      id: 'req-test',
      headers: {},
      ctx: undefined as unknown,
    };
    const reflector = { getAllAndOverride: vi.fn(() => undefined) };
    const db = { tx: vi.fn() };
    const teams = { teamIds: vi.fn() };
    const guard = new AuthGuard(reflector as never, db as never, teams as never);
    const context = {
      getHandler: () => () => undefined,
      getClass: () => class {},
      switchToHttp: () => ({ getRequest: () => req }),
    };

    await expect(guard.canActivate(context as never)).rejects.toThrow();
  });

  // A25: Test expired JWT is rejected
  it('rejects expired JWT tokens', async () => {
    const userId = '11111111-1111-4111-8111-111111111111';
    const expiredToken = sign({ sub: userId, tid: 'tenant' }, secret, { expiresIn: '-1s' });

    const req = {
      id: 'req-test',
      headers: { authorization: `Bearer ${expiredToken}` },
      ctx: undefined as unknown,
    };
    const reflector = { getAllAndOverride: vi.fn(() => undefined) };
    const db = { tx: vi.fn() };
    const teams = { teamIds: vi.fn() };
    const guard = new AuthGuard(reflector as never, db as never, teams as never);
    const context = {
      getHandler: () => () => undefined,
      getClass: () => class {},
      switchToHttp: () => ({ getRequest: () => req }),
    };

    await expect(guard.canActivate(context as never)).rejects.toThrow();
  });
});