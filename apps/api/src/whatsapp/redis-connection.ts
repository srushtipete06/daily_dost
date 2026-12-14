import { Inject, Injectable, OnApplicationShutdown } from '@nestjs/common';
import Redis, { RedisOptions } from 'ioredis';

export const REDIS_URL = Symbol('REDIS_URL');
export const REDIS_CLIENT_FACTORY = Symbol('REDIS_CLIENT_FACTORY');

export type RedisClientFactory = (url: string, options: RedisOptions) => Redis;

@Injectable()
export class RedisConnectionProvider implements OnApplicationShutdown {
  private readonly connections = new Set<Redis>();

  constructor(
    @Inject(REDIS_URL) private readonly redisUrl: string,
    @Inject(REDIS_CLIENT_FACTORY) private readonly createClient: RedisClientFactory,
  ) {}

  createConnection(): Redis {
    const connection = this.createClient(this.redisUrl, {
      maxRetriesPerRequest: null,
      lazyConnect: true,
    });
    this.connections.add(connection);
    return connection;
  }

  async onApplicationShutdown(): Promise<void> {
    const connections = [...this.connections];
    this.connections.clear();
    const results = await Promise.allSettled(connections.map((connection) => connection.quit()));
    const errors = results.flatMap((result) => result.status === 'rejected' ? [result.reason] : []);
    if (errors.length) throw new AggregateError(errors, 'Failed to close Redis connections');
  }
}
