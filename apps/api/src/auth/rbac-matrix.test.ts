import { afterAll, describe, expect, it, vi } from 'vitest';
import { sign } from 'jsonwebtoken';
import { AuthGuard } from './auth.guard';
import { ALLOW_WIPE, IS_PUBLIC, PERMISSION } from './decorators';
import { ROLES, type Role, type Permission, can, canOnRow, PERMISSIONS } from '@simplecrm/shared';

const originalSecret = process.env.JWT_ACCESS_SECRET;
process.env.JWT_ACCESS_SECRET = 'test-only-access-secret-12345678';
afterAll(() => {
  if (originalSecret === undefined) delete process.env.JWT_ACCESS_SECRET;
  else process.env.JWT_ACCESS_SECRET = originalSecret;
});

const SECRET = 'test-only-access-secret-12345678';
const TENANT_ID = '11111111-1111-1111-1111-111111111111';
const OTHER_TENANT_ID = '22222222-2222-2222-2222-222222222222';
const NOWHERE = '00000000-0000-0000-0000-000000000000';

/** Users seeded per role, all in TENANT_ID unless noted. */
const users: Record<string, { id: string; role: Role; teamIds: string[]; tenantId: string }> = {
  owner: { id: 'oooooooo-1111-4111-8111-111111111111', role: 'owner', teamIds: [], tenantId: TENANT_ID },
  manager: { id: 'mmmmmmmm-2222-4222-8222-222222222222', role: 'sales_manager', teamIds: ['eeeeeeee-3333-4333-8333-333333333333'], tenantId: TENANT_ID },
  exec1: { id: 'eeeeeeee-3333-4333-8333-333333333333', role: 'sales_exec', teamIds: [], tenantId: TENANT_ID },
  marketing: { id: 'mmmmmmmm-4444-4444-8444-444444444444', role: 'marketing_manager', teamIds: [], tenantId: TENANT_ID },
  viewer: { id: 'vvvvvvvv-5555-4555-8555-555555555555', role: 'viewer', teamIds: [], tenantId: TENANT_ID },
  ownerOtherTenant: { id: 'oooooooo-1111-4111-8111-111111111111', role: 'owner', teamIds: [], tenantId: OTHER_TENANT_ID },
};

const allUsers = Object.values(users);

/** 20 real API endpoints × required permission. null = no @Can (authenticated only). */
const ENDPOINTS = [
  { method: 'GET', path: '/v1/auth/me', perm: null as string | null },
  { method: 'POST', path: '/v1/auth/logout', perm: null },
  { method: 'GET', path: '/v1/tenant/settings', perm: null },
  { method: 'PATCH', path: '/v1/tenant/settings', perm: 'settings:manage' },
  { method: 'GET', path: '/v1/admin/users', perm: 'user:manage' },
  { method: 'POST', path: '/v1/admin/users', perm: 'user:manage' },
  { method: 'POST', path: `/v1/admin/users/${NOWHERE}/invite`, perm: 'user:manage' },
  { method: 'GET', path: '/v1/admin/audit', perm: 'audit:read' },
  { method: 'PATCH', path: `/v1/admin/users/${NOWHERE}/role`, perm: 'user:manage' },
  { method: 'GET', path: '/v1/admin/whatsapp/dlq', perm: 'settings:manage' },
  { method: 'POST', path: '/v1/whatsapp/connect', perm: 'settings:manage' },
  { method: 'GET', path: '/v1/records/leads', perm: null },
  { method: 'POST', path: '/v1/records/leads', perm: null },
  { method: 'PATCH', path: `/v1/records/leads/${NOWHERE}`, perm: null },
  { method: 'DELETE', path: `/v1/records/leads/${NOWHERE}`, perm: null },
  { method: 'GET', path: `/v1/leads/${NOWHERE}/score`, perm: 'lead:read' },
  { method: 'POST', path: '/v1/leads/dedupe-check', perm: 'lead:create' },
  { method: 'POST', path: '/v1/marketing/ai/copy', perm: 'campaign:create' },
  { method: 'POST', path: '/v1/marketing/ai/segment', perm: 'ai:use' },
  { method: 'GET', path: '/v1/marketing/ai/usage', perm: 'ai:use' },
];

function makeToken(userId: string, role: Role, tenantId: string = TENANT_ID) {
  return sign({ sub: userId, tid: tenantId, role }, SECRET, { expiresIn: '15m' });
}

/** Build a mock execution context for an endpoint, with an optional bearer token. */
function makeContext(endpoint: (typeof ENDPOINTS)[number], token?: string) {
  const req = {
    id: 'req-matrix-1',
    headers: token ? { authorization: `Bearer ${token}` } : {},
    ctx: undefined as unknown,
  };
  const context = {
    getHandler: () => () => undefined,
    getClass: () => class {},
    switchToHttp: () => ({ getRequest: () => req }),
  };
  return { context, req };
}

/** Build the guard for a specific endpoint permission, with a mock Db. */
function buildGuard(perm: string | null) {
  const allUsersList = allUsers;
  const mockQuery = vi.fn(async (_sql: string, params: unknown[] = []) => {
    const userId = String(params[0]);
    const user = allUsersList.find((u) => u.id === userId);
    if (user) {
      return { rows: [{ id: user.id, role: user.role, status: 'active', wipe_requested_at: null }], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  });
  const mockTx = vi.fn(async (_tenantId: string, fn: (client: { query: typeof mockQuery }) => Promise<unknown>) => {
    const client = { query: mockQuery };
    return fn(client);
  });
  const mockTeams = {
    teamIds: vi.fn(async (_c: unknown, _tenantId: string, userId: string) => {
      const user = allUsersList.find((u) => u.id === userId);
      return user ? user.teamIds : [];
    }),
  };
  const reflector = {
    getAllAndOverride: vi.fn((key: string, _targets: unknown[]) => {
      if (key === IS_PUBLIC) return false;
      if (key === ALLOW_WIPE) return false;
      if (key === PERMISSION) return perm;
      return undefined;
    }),
  };
  return new AuthGuard(reflector as never, { tx: mockTx, query: mockQuery } as never, mockTeams as never);
}

describe('A29 · Role × endpoint authorization matrix', () => {
  it('covers exactly 20 real endpoints', () => {
    expect(ENDPOINTS).toHaveLength(20);
  });

  it('every endpoint × role returns the expected allow/deny decision from the real guard', async () => {
    let failures = 0;
    let total = 0;

    for (const endpoint of ENDPOINTS) {
      for (const role of ROLES) {
        const user = Object.values(users).find((u) => u.role === role && u.tenantId === TENANT_ID)!;
        const token = makeToken(user.id, role, user.tenantId);
        const { context } = makeContext(endpoint, token);
        total++;

        const guard = buildGuard(endpoint.perm);
        const hasPerm = endpoint.perm === null || can(role, endpoint.perm as Permission);
        try {
          const ok = await guard.canActivate(context as never);
          if (!hasPerm) {
            failures++;
            console.log(`UNEXPECTED ALLOW: ${endpoint.method} ${endpoint.path} as ${role}`);
          } else if (!ok) {
            failures++;
            console.log(`UNEXPECTED DENY: ${endpoint.method} ${endpoint.path} as ${role}`);
          }
        } catch (e) {
          if (hasPerm) {
            failures++;
            console.log(`UNEXPECTED THROW: ${endpoint.method} ${endpoint.path} as ${role}: ${(e as Error).message}`);
          } else if ((e as { status?: number }).status !== 403) {
            failures++;
            console.log(`WRONG STATUS: ${endpoint.method} ${endpoint.path} as ${role}: ${(e as { status?: number }).status}`);
          }
        }
      }
    }

    expect(failures).toBe(0);
    expect(total).toBe(20 * 5); // 100 authorization decisions
  });

  it('unauthenticated requests are rejected with 401 on every endpoint', async () => {
    let failures = 0;

    for (const endpoint of ENDPOINTS) {
      const guard = buildGuard(endpoint.perm);
      const { context } = makeContext(endpoint); // no token
      try {
        await guard.canActivate(context as never);
        failures++;
        console.log(`UNEXPECTED ALLOW (no token): ${endpoint.method} ${endpoint.path}`);
      } catch (e) {
        if ((e as { status?: number }).status !== 401) {
          failures++;
          console.log(`WRONG STATUS (no token): ${endpoint.method} ${endpoint.path}: ${(e as { status?: number }).status}`);
        }
      }
    }
    expect(failures).toBe(0);
  });

  it('tenant isolation: the JWT tenant id is applied to the request context', async () => {
    const guard = buildGuard(null);
    const token = makeToken(users.owner.id, users.owner.role, OTHER_TENANT_ID);
    const { context, req } = makeContext(ENDPOINTS[0], token); // GET /v1/auth/me
    await guard.canActivate(context as never);
    const ctx = req.ctx as { tenantId: string; actor: { id: string } };
    expect(ctx.tenantId).toBe(OTHER_TENANT_ID);
    expect(ctx.actor.id).toBe(users.owner.id);
  });

  it('resource ownership: canOnRow enforces ownership for own-scoped permissions', () => {
    const exec1: { id: string; role: Role; teamIds: string[] } = { id: users.exec1.id, role: 'sales_exec' as Role, teamIds: [] };
    // exec1 has 'own' scope for lead:read - can read their own lead, not another's
    expect(canOnRow(exec1, 'lead:read', users.exec1.id)).toBe(true);
    expect(canOnRow(exec1, 'lead:read', users.manager.id)).toBe(false);
    // owner has 'all' scope - can read any row
    const owner: { id: string; role: Role; teamIds: string[] } = { id: users.owner.id, role: 'owner' as Role, teamIds: [] };
    expect(canOnRow(owner, 'lead:read', users.exec1.id)).toBe(true);
    expect(canOnRow(owner, 'lead:read', users.manager.id)).toBe(true);
    // viewer has 'all' scope for lead:read but no task:read at all
    const viewer: { id: string; role: Role; teamIds: string[] } = { id: users.viewer.id, role: 'viewer' as Role, teamIds: [] };
    expect(canOnRow(viewer, 'lead:read', users.exec1.id)).toBe(true);
    expect(canOnRow(viewer, 'task:read', users.exec1.id)).toBe(false);
  });

  it('PERMISSIONS matrix matches expected role coverage', () => {
    // owner has every permission defined in the matrix
    for (const [perm] of Object.entries(PERMISSIONS.owner)) {
      expect(can('owner', perm as any)).toBe(true);
    }
    // viewer has only lead:read and report:read
    expect(can('viewer', 'lead:read')).toBe(true);
    expect(can('viewer', 'report:read')).toBe(true);
    expect(can('viewer', 'task:read')).toBe(false);
    expect(can('viewer', 'user:manage')).toBe(false);
    // marketing_manager can create campaigns but not approve them
    expect(can('marketing_manager', 'campaign:create')).toBe(true);
    expect(can('marketing_manager', 'campaign:approve')).toBe(false);
    // sales_manager can read all campaigns but only team-scoped tasks
    expect(can('sales_manager', 'campaign:read')).toBe(true);
    expect(can('sales_manager', 'task:read')).toBe(true);
  });
});
