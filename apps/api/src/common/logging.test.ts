import { describe, expect, it } from 'vitest';
import { pinoHttpOptions } from './logging';

describe('HTTP structured logging', () => {
  it('omits headers and bodies and strips query strings from request logs', () => {
    const request = {
      id: 'req-client-1234',
      method: 'POST',
      url: '/v1/sync?access_token=fake-token&email=person@example.test',
      headers: { authorization: 'Bearer fake-token', cookie: 'fake-cookie' },
      body: { message: 'private message' },
    };
    const response = { statusCode: 500 };
    const error = new Error('private exception text');
    const requestSerializer = pinoHttpOptions.serializers?.req as (req: never) => object;
    const errorObject = pinoHttpOptions.customErrorObject as (req: never, res: never, error: Error) => object;
    const output = JSON.stringify({
      request: requestSerializer(request as never),
      failed: errorObject(request as never, response as never, error),
    });

    expect(output).toContain('req-client-1234');
    expect(output).toContain('/v1/sync');
    expect(output).not.toContain('access_token');
    expect(output).not.toContain('fake-token');
    expect(output).not.toContain('person@example.test');
    expect(output).not.toContain('authorization');
    expect(output).not.toContain('fake-cookie');
    expect(output).not.toContain('private message');
    expect(output).not.toContain('private exception text');
  });
});
