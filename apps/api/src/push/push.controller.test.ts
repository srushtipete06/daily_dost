import { describe, expect, it, vi } from 'vitest';
import { PushController } from './push.controller';

const TENANT = '11111111-1111-4111-8111-111111111111';
const USER = '22222222-1111-4111-8111-111111111111';
const OTHER_USER = '33333333-1111-4111-8111-111111111111';
const DEVICE = 'mobile-aaaaaaaa-1111-4111-8111-111111111111';
const TOKEN = 'ExponentPushToken[aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee]';

function ctx(userId: string = USER) {
  return { tenantId: TENANT, actor: { id: userId, role: 'owner', teamIds: [] }, requestId: 'req-1' } as any;
}

function serviceMock() {
  return {
    registerToken: vi.fn().mockResolvedValue(undefined),
    unregisterToken: vi.fn().mockResolvedValue(undefined),
    listTokens: vi.fn().mockResolvedValue([]),
    sendToUser: vi.fn().mockResolvedValue({ sent: 1, failed: 0, revoked: 0 }),
  };
}

describe('PushController (C7)', () => {
  it('registers a token for the caller\'s device', async () => {
    const svc = serviceMock();
    const ctrl = new PushController(svc as any);
    await ctrl.register(ctx(USER), { deviceId: DEVICE, token: TOKEN, platform: 'expo' });
    expect(svc.registerToken).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: TENANT, actor: expect.objectContaining({ id: USER }) }),
      DEVICE, TOKEN, 'expo',
    );
  });

  it('unregisters a token for the caller\'s device', async () => {
    const svc = serviceMock();
    const ctrl = new PushController(svc as any);
    await ctrl.unregister(ctx(USER), { deviceId: DEVICE, token: TOKEN });
    expect(svc.unregisterToken).toHaveBeenCalledWith(
      expect.objectContaining({ actor: expect.objectContaining({ id: USER }) }),
      DEVICE, TOKEN,
    );
  });

  it('lists tokens for the caller by default (service defaults userId to caller)', async () => {
    const svc = serviceMock();
    const ctrl = new PushController(svc as any);
    await ctrl.list(ctx(USER), {});
    expect(svc.listTokens).toHaveBeenCalledWith(expect.objectContaining({ actor: expect.objectContaining({ id: USER }) }), undefined);
  });

  it('lists tokens for another user when userId is provided', async () => {
    const svc = serviceMock();
    const ctrl = new PushController(svc as any);
    await ctrl.list(ctx(USER), { userId: OTHER_USER });
    expect(svc.listTokens).toHaveBeenCalledWith(expect.objectContaining({ actor: expect.objectContaining({ id: USER }) }), OTHER_USER);
  });

  it('delegates send to the service with tenant and user', async () => {
    const svc = serviceMock();
    const ctrl = new PushController(svc as any);
    await ctrl.send(
      { tenantId: TENANT, actor: { id: USER, role: 'owner', teamIds: [] }, requestId: 'r' } as any,
      { userId: USER, title: 'Hi', body: 'body' },
    );
    expect(svc.sendToUser).toHaveBeenCalledWith(TENANT, USER, 'Hi', 'body');
  });

  it('rejects invalid registration body', () => {
    const svc = serviceMock();
    const ctrl = new PushController(svc as any);
    expect(() => ctrl.register(ctx(USER), { deviceId: DEVICE, token: 'short', platform: 'expo' }))
      .toThrow();
  });
});
