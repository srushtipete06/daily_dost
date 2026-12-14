import { Injectable, Logger } from '@nestjs/common';
import { randomBytes } from 'crypto';
import { mkdirSync, writeFileSync } from 'fs';
import { join } from 'path';

/**
 * A9 · Outgoing email. One interface, two transports, no provider SDK:
 *
 *  - `log`  (default) prints the message. With MAILER_OUTBOX_DIR set it also writes each message
 *           there as JSON, which is how the black-box suite reads invite and reset links.
 *  - `http` POSTs `{ from, to, subject, text }` to MAILER_HTTP_URL with a bearer token. Any
 *           provider with a JSON send endpoint, or a small relay in front of one, fits behind it.
 *
 * Production refuses `log` at boot (see env.ts): links carry secrets, and logs are not a mailbox.
 */
export interface Mail {
  to: string;
  subject: string;
  text: string;
}

export interface MailTransport {
  send(mail: Mail & { from: string }): Promise<void>;
}

let seq = 0;

export class LogTransport implements MailTransport {
  private log = new Logger('mail');
  constructor(private outboxDir?: string) {}

  async send(mail: Mail & { from: string }) {
    this.log.log(`to=${mail.to} subject="${mail.subject}"\n${mail.text}`);
    if (!this.outboxDir) return;
    mkdirSync(this.outboxDir, { recursive: true });
    // Name sorts by time, then by a counter for mails in the same millisecond, so "the latest
    // mail to X" is the last matching file.
    const name = `${Date.now()}-${String(seq++ % 1e6).padStart(6, '0')}-${randomBytes(2).toString('hex')}.json`;
    writeFileSync(join(this.outboxDir, name), JSON.stringify({ ...mail, at: new Date().toISOString() }));
  }
}

export class HttpTransport implements MailTransport {
  constructor(private url: string, private token?: string, private fetchFn: typeof fetch = fetch) {}

  async send(mail: Mail & { from: string }) {
    const res = await this.fetchFn(this.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(this.token ? { authorization: `Bearer ${this.token}` } : {}) },
      body: JSON.stringify({ from: mail.from, to: mail.to, subject: mail.subject, text: mail.text }),
    });
    if (!res.ok) throw new Error(`mail relay answered ${res.status}`);
  }
}

export function transportFromEnv(env: NodeJS.ProcessEnv = process.env): MailTransport {
  if (env.MAILER_TRANSPORT === 'http') return new HttpTransport(env.MAILER_HTTP_URL!, env.MAILER_HTTP_TOKEN);
  return new LogTransport(env.MAILER_OUTBOX_DIR || undefined);
}

@Injectable()
export class Mailer {
  private log = new Logger('mail');
  private transport = transportFromEnv();
  private from = process.env.MAILER_FROM || 'SimpleCRM <no-reply@localhost>';

  send(mail: Mail) {
    return this.transport.send({ ...mail, from: this.from });
  }

  /**
   * Fire and forget, for routes whose answer must not depend on whether a mail went out
   * (password/forgot answers the same for a known and an unknown address, in the same time).
   */
  sendInBackground(mail: Mail) {
    this.send(mail).catch((e) => this.log.error(`send to ${mail.to} failed: ${e instanceof Error ? e.message : e}`));
  }
}

/** Where invite and reset links point. The web app uses a hash router. */
export const appLink = (path: string, token: string) =>
  `${(process.env.APP_URL || 'http://localhost:5173').replace(/\/$/, '')}/#/${path}?token=${encodeURIComponent(token)}`;
