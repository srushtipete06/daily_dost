import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HttpTransport, LogTransport, appLink, transportFromEnv } from './mailer';

const mail = { from: 'CRM <a@b.c>', to: 'x@y.z', subject: 'Hi', text: 'body' };

describe('A9 · mailer', () => {
  it('log transport writes each message to the outbox when one is set', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'outbox-'));
    const t = new LogTransport(dir);
    await t.send(mail);
    await t.send({ ...mail, subject: 'Second' });
    const files = readdirSync(dir).sort();
    expect(files).toHaveLength(2);
    expect(JSON.parse(readFileSync(join(dir, files[1]), 'utf8')).subject).toBe('Second');
  });

  it('http transport posts the message with the bearer token, and fails on a non-2xx', async () => {
    const fetchFn = vi.fn().mockResolvedValue({ ok: true, status: 202 });
    await new HttpTransport('https://relay.test/send', 'tok', fetchFn as any).send(mail);
    const [url, init] = fetchFn.mock.calls[0];
    expect(url).toBe('https://relay.test/send');
    expect(init.headers.authorization).toBe('Bearer tok');
    expect(JSON.parse(init.body)).toEqual({ from: mail.from, to: mail.to, subject: 'Hi', text: 'body' });

    const failing = vi.fn().mockResolvedValue({ ok: false, status: 500 });
    await expect(new HttpTransport('https://relay.test/send', undefined, failing as any).send(mail)).rejects.toThrow(/500/);
  });

  it('picks the transport from the environment', () => {
    expect(transportFromEnv({ MAILER_TRANSPORT: 'http', MAILER_HTTP_URL: 'https://r.test' } as any)).toBeInstanceOf(HttpTransport);
    expect(transportFromEnv({} as any)).toBeInstanceOf(LogTransport);
  });

  it('builds links for the hash router and escapes the token', () => {
    expect(appLink('invite', 'a.b.c+d')).toMatch(/\/#\/invite\?token=a\.b\.c%2Bd$/);
  });
});
