import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { envSchema, loadEnv } from './env';

const base = {
  DATABASE_URL: 'postgres://u:p@localhost:5432/db',
  REDIS_URL: 'redis://localhost:6379',
  JWT_ACCESS_SECRET: 'x'.repeat(32),
  JWT_REFRESH_SECRET: 'y'.repeat(32),
  ENCRYPTION_KEY: 'a'.repeat(64),
  AI_PROVIDER: 'none',
};

describe('A2 · environment validation', () => {
  it('accepts a complete environment and applies defaults', () => {
    const env = loadEnv(base as NodeJS.ProcessEnv);
    expect(env.PORT).toBe(3000);
    expect(env.WA_GRAPH_VERSION).toBe('v21.0');
    expect(env.OFFLINE_SESSION_DAYS).toBe(14);
    expect(env.SENTRY_DSN).toBeUndefined();
  });

  it('accepts an empty Sentry DSN in local environments and requires it in production', () => {
    expect(loadEnv({ ...base, SENTRY_DSN: '' } as NodeJS.ProcessEnv).SENTRY_DSN).toBeUndefined();
    expect(() => loadEnv({ ...base, NODE_ENV: 'production' } as NodeJS.ProcessEnv)).toThrow(/SENTRY_DSN/);
  });

  it('allows metrics access without a token locally and requires a strong token in production', () => {
    expect(loadEnv({ ...base, METRICS_TOKEN: '' } as NodeJS.ProcessEnv).METRICS_TOKEN).toBeUndefined();
    expect(() => loadEnv({ ...base, NODE_ENV: 'production', METRICS_TOKEN: 'short' } as NodeJS.ProcessEnv))
      .toThrow(/METRICS_TOKEN/);
  });

  it('names every missing or malformed variable at once', () => {
    const bad = { ...base, ENCRYPTION_KEY: 'too-short', DATABASE_URL: undefined } as unknown as NodeJS.ProcessEnv;
    expect(() => loadEnv(bad)).toThrow(/ENCRYPTION_KEY/);
    expect(() => loadEnv(bad)).toThrow(/DATABASE_URL/);
  });

  it('requires a Redis URL with a Redis protocol', () => {
    expect(() => loadEnv({ ...base, REDIS_URL: undefined } as unknown as NodeJS.ProcessEnv)).toThrow(/REDIS_URL/);
    expect(() => loadEnv({ ...base, REDIS_URL: 'http://localhost:6379' } as NodeJS.ProcessEnv))
      .toThrow(/REDIS_URL.*redis:\/\/ or rediss:\/\//);
  });

  it('requires an API key when the AI provider is anthropic', () => {
    expect(() => loadEnv({ ...base, AI_PROVIDER: 'anthropic' } as NodeJS.ProcessEnv)).toThrow(/ANTHROPIC_API_KEY/);
  });

  it('refuses example secrets and missing WhatsApp config in production', () => {
    const prod = { ...base, NODE_ENV: 'production', JWT_ACCESS_SECRET: 'change-me-access-0000' } as NodeJS.ProcessEnv;
    expect(() => loadEnv(prod)).toThrow(/JWT_ACCESS_SECRET/);
    expect(() => loadEnv(prod)).toThrow(/WA_APP_SECRET/);
  });

  it('A9 · refuses the log mailer in production and an http mailer with no URL', () => {
    expect(() => loadEnv({ ...base, MAILER_TRANSPORT: 'http' } as NodeJS.ProcessEnv)).toThrow(/MAILER_HTTP_URL/);
    const prod = {
      ...base,
      NODE_ENV: 'production',
      WA_APP_SECRET: 's',
      WA_VERIFY_TOKEN: 'v',
      SENTRY_DSN: 'https://public@example.invalid/1',
      METRICS_TOKEN: 'm'.repeat(32),
      ALLOWED_ORIGINS: 'http://localhost:5173',
    } as NodeJS.ProcessEnv;
    expect(() => loadEnv(prod)).toThrow(/MAILER_TRANSPORT/);
    expect(loadEnv({ ...prod, MAILER_TRANSPORT: 'http', MAILER_HTTP_URL: 'https://relay.test/send' } as NodeJS.ProcessEnv).MAILER_TRANSPORT).toBe('http');
  });

  it('trims and validates ALLOWED_ORIGINS and requires it in production', () => {
    const dev = loadEnv({ ...base, ALLOWED_ORIGINS: '  https://a.test , https://b.test  ' });
    expect(dev.ALLOWED_ORIGINS).toEqual(['https://a.test', 'https://b.test']);
    const completeProd = {
      ...base,
      NODE_ENV: 'production',
      ALLOWED_ORIGINS: 'http://ok.test',
      SENTRY_DSN: 'https://public@example.invalid/1',
      METRICS_TOKEN: 'm'.repeat(32),
      WA_APP_SECRET: 's',
      WA_VERIFY_TOKEN: 'v',
      MAILER_TRANSPORT: 'http',
      MAILER_HTTP_URL: 'https://relay.test/send',
    } as NodeJS.ProcessEnv;
    expect(() => loadEnv(completeProd)).not.toThrow();
    expect(() => loadEnv({ ...base, NODE_ENV: 'production' } as NodeJS.ProcessEnv)).toThrow(/ALLOWED_ORIGINS/);
    expect(() => loadEnv({ ...base, ALLOWED_ORIGINS: 'not-a-url' })).toThrow(/ALLOWED_ORIGINS.*valid URL/);
  });

  it('knows about every variable the source actually reads', () => {
    const known = new Set(Object.keys(envSchema._def.schema.shape));
    const files: string[] = [];
    const walk = (d: string) => readdirSync(d).forEach((n) => {
      const p = join(d, n);
      if (statSync(p).isDirectory()) walk(p);
      else if (p.endsWith('.ts') && !p.endsWith('.test.ts')) files.push(p);
    });
    walk(join(__dirname, '..'));
    const used = new Set<string>();
    for (const f of files)
      for (const m of readFileSync(f, 'utf8').matchAll(/process\.env(?:\.([A-Z0-9_]+)|\[['"]([A-Z0-9_]+)['"]\])/g))
        used.add((m[1] ?? m[2])!);
    const missing = [...used].filter((k) => !known.has(k));
    expect(missing, `add these to envSchema: ${missing.join(', ')}`).toEqual([]);
  });
});
