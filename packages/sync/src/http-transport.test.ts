import { afterEach, describe, expect, it, vi } from 'vitest';
import { HttpTransport } from './http-transport';

afterEach(() => vi.unstubAllGlobals());

describe('HttpTransport stale-cursor handling', () => {
  it('surfaces the resync floor and request ID from the API response', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(
      JSON.stringify({
        error: 'resync_required',
        baseCursor: 75,
        resyncId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      }),
      { status: 410, headers: { 'content-type': 'application/json' } },
    ));
    vi.stubGlobal('fetch', fetchMock);
    const transport = new HttpTransport('https://api.example.test', async () => 'test-token');

    await expect(transport.pull(20, 500, 'device id')).rejects.toMatchObject({
      code: 'RESYNC_REQUIRED',
      baseCursor: 75,
      resyncId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    });
    const [url] = fetchMock.mock.calls[0];
    expect(String(url)).toContain('deviceId=device+id');
  });
});
