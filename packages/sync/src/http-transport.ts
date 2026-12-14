import {
  SYNC_PROTOCOL,
  type PullResponse,
  type PushRequest,
  type PushResponse,
  type ResyncRequiredBody,
  type UpgradeRequiredBody,
} from '@simplecrm/shared';
import type { Transport } from './engine';

/** fetch-based transport. `getToken` should refresh the access token when needed. */
export class HttpTransport implements Transport {
  constructor(private baseUrl: string, private getToken: () => Promise<string>) {}

  private async call<T>(path: string, init?: RequestInit): Promise<T> {
    const res = await fetch(this.baseUrl + path, {
      ...init,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${await this.getToken()}`, ...(init?.headers ?? {}) },
    });
    if (res.status === 426) {
      // A19: the server says which versions it still speaks, so the app can tell the user what
      // to do instead of looping on a sync that will never succeed.
      const body = (await res.json().catch(() => null)) as UpgradeRequiredBody | null;
      throw Object.assign(new Error(body?.message ?? 'App update required'), { code: 'UPGRADE', protocol: body });
    }
    if (res.status === 410) {
      const body = (await res.json().catch(() => null)) as ResyncRequiredBody | null;
      if (
        body?.error === 'resync_required' &&
        Number.isSafeInteger(body.baseCursor) &&
        body.baseCursor >= 0 &&
        typeof body.resyncId === 'string' &&
        body.resyncId.length > 0
      ) {
        throw Object.assign(new Error('Local sync cursor expired; rebuilding this device.'), {
          code: 'RESYNC_REQUIRED',
          baseCursor: body.baseCursor,
          resyncId: body.resyncId,
        });
      }
    }
    if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}`), { code: 'HTTP', status: res.status });
    return res.json() as Promise<T>;
  }
  push(req: PushRequest) { return this.call<PushResponse>('/v1/sync/push', { method: 'POST', body: JSON.stringify(req) }); }
  pull(cursor: number, limit: number, deviceId: string, resyncAck?: string) {
    const query = new URLSearchParams({
      cursor: String(cursor),
      limit: String(limit),
      protocol: String(SYNC_PROTOCOL),
      deviceId,
    });
    if (resyncAck) query.set('resyncAck', resyncAck);
    return this.call<PullResponse>(`/v1/sync/pull?${query}`);
  }
}
