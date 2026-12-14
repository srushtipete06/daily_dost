import { describe, expect, it, vi } from 'vitest';
import { RedisConnectionProvider, RedisClientFactory } from './redis-connection';

describe('RedisConnectionProvider', () => {
  it('constructs BullMQ-compatible Redis clients and closes every connection at shutdown', async () => {
    const clients = [{ quit: vi.fn().mockResolvedValue('OK') }, { quit: vi.fn().mockResolvedValue('OK') }];
    const factory = vi.fn()
      .mockReturnValueOnce(clients[0])
      .mockReturnValueOnce(clients[1]) as unknown as RedisClientFactory;
    const provider = new RedisConnectionProvider('redis://localhost:6379', factory);

    expect(provider.createConnection()).toBe(clients[0]);
    expect(provider.createConnection()).toBe(clients[1]);
    expect(factory).toHaveBeenNthCalledWith(1, 'redis://localhost:6379', {
      maxRetriesPerRequest: null,
      lazyConnect: true,
    });
    await provider.onApplicationShutdown();

    expect(clients[0].quit).toHaveBeenCalledOnce();
    expect(clients[1].quit).toHaveBeenCalledOnce();
  });

  it('surfaces connection cleanup failures after attempting to close every client', async () => {
    const failure = new Error('connection close failed');
    const clients = [
      { quit: vi.fn().mockRejectedValue(failure) },
      { quit: vi.fn().mockResolvedValue('OK') },
    ];
    const factory = vi.fn()
      .mockReturnValueOnce(clients[0])
      .mockReturnValueOnce(clients[1]) as unknown as RedisClientFactory;
    const provider = new RedisConnectionProvider('redis://localhost:6379', factory);
    provider.createConnection();
    provider.createConnection();

    await expect(provider.onApplicationShutdown()).rejects.toThrow(AggregateError);
    expect(clients[1].quit).toHaveBeenCalledOnce();
  });
});
