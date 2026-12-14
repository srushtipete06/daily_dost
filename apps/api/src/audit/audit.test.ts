import { BadRequestException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import { AuditService, decodeAuditCursor, encodeAuditCursor } from './audit.service';

describe('A6 · audit log read API', () => {
  it('returns approved fields and a keyset cursor', async () => {
    const rows = [
      { id: 12, user_id: '11111111-1111-1111-1111-111111111111', action: 'settings.update', target: 'tenant', meta: { changed: ['currency'] }, timestamp: '2026-12-10 10:20:30.123456+00' },
      { id: 11, user_id: null, action: 'login', target: null, meta: { deviceId: 'device-secret', email: 'a@b.test' }, timestamp: '2026-12-10 10:19:30.123456+00' },
    ];
    const query = vi.fn()
      .mockResolvedValueOnce({ rows })
      .mockResolvedValueOnce({ rows: [] });
    const db = {
      tx: vi.fn(async (_tenantId: string, fn: (c: { query: typeof query }) => Promise<unknown>) =>
        fn({ query })),
    };
    const service = new AuditService(db as never);

    const page = await service.list('tenant-1', 1);
    expect(page.items).toEqual([{
      id: 12,
      actorId: '11111111-1111-1111-1111-111111111111',
      action: 'settings.update',
      target: 'tenant',
      metadata: { changed: ['currency'] },
      timestamp: '2026-12-10 10:20:30.123456+00',
    }]);
    expect(page.hasMore).toBe(true);
    expect(page.nextCursor).toBeTruthy();
    expect(query.mock.calls[0][1]).toEqual(['tenant-1', 2]);
  });

  it('returns an empty page', async () => {
    const db = {
      tx: vi.fn(async (_tenantId: string, fn: (c: { query: () => Promise<{ rows: never[] }> }) => Promise<unknown>) =>
        fn({ query: async () => ({ rows: [] }) })),
    };
    const service = new AuditService(db as never);
    await expect(service.list('tenant-1', 50)).resolves.toEqual({
      items: [],
      nextCursor: null,
      hasMore: false,
    });
  });

  it('passes cursor values as parameters for keyset paging', async () => {
    const query = vi.fn().mockResolvedValue({ rows: [] });
    const db = {
      tx: vi.fn(async (_tenantId: string, fn: (c: { query: typeof query }) => Promise<unknown>) =>
        fn({ query })),
    };
    const service = new AuditService(db as never);
    const cursor = encodeAuditCursor('2026-12-10 10:20:30.123456+00', 12);
    await service.list('tenant-1', 20, cursor);
    expect(query.mock.calls[0][1]).toEqual([
      'tenant-1',
      '2026-12-10 10:20:30.123456+00',
      12,
      21,
    ]);
  });

  it('rejects malformed cursors', () => {
    expect(() => decodeAuditCursor('not-valid')).toThrow(BadRequestException);
    expect(() => decodeAuditCursor('')).toThrow(BadRequestException);
  });

  it('keeps an id whole even where it looks like a phone number', async () => {
    // A quarter of UUIDs trip redact()'s phone pattern, because its hyphens count as separators.
    // The ids are what the page is for, so this one has to survive the trip intact.
    const trips = 'f1dc8909-959d-4aca-ac72-782084c7af2c';
    const other = '6cd340cd-244a-4818-8c46-91c874670148';
    const row = {
      id: 1, user_id: other, action: 'lead.reassign', target: trips,
      meta: { from: other, to: trips, note: 'moved after person@example.com asked' },
      timestamp: '2026-12-10 10:20:30.123456+00',
    };
    const query = vi.fn().mockResolvedValue({ rows: [row] });
    const db = {
      tx: vi.fn(async (_tenantId: string, fn: (c: { query: typeof query }) => Promise<unknown>) =>
        fn({ query })),
    };
    const page = await new AuditService(db as never).list('tenant-1', 50);
    expect(page.items[0].target).toBe(trips);
    expect(page.items[0].metadata).toEqual({ from: other, to: trips, note: 'moved after [email] asked' });
  });

  it('drops secrets, keeps the identifiers an auditor needs, redacts free text', async () => {
    const row = {
      id: 1,
      user_id: null,
      action: 'login',
      target: null,
      meta: {
        deviceId: 'pixel-8-work',
        accessToken: 'eyJhbGciOi.should.never.be.here',
        email: 'person@example.com',
        phone: '+919876543210',
        note: 'contact person@example.com',
      },
      timestamp: '2026-12-10 10:20:30.123456+00',
    };
    const db = {
      tx: vi.fn(async (_tenantId: string, fn: (c: { query: () => Promise<{ rows: typeof row[] }> }) => Promise<unknown>) =>
        fn({ query: async () => ({ rows: [row] }) })),
    };
    const page = await new AuditService(db as never).list('tenant-1', 50);
    expect(page.items[0].metadata).toEqual({
      deviceId: 'pixel-8-work',
      email: '[email]',
      phone: '[phone]',
      note: 'contact [email]',
    });
  });
});
