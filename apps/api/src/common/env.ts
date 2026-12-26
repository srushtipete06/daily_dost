import { z } from 'zod';

/**
 * A2 · One schema for every environment variable the API reads. Boot fails loudly and names the
 * variable, instead of a 500 three hours later when the first WhatsApp webhook arrives.
 * Anything added to `process.env` elsewhere belongs here too — see the drift test in env.test.ts.
 */
const hex64 = z.string().regex(/^[0-9a-f]{64}$/i, 'must be 64 hex characters (32 bytes)');
const secret = z.string().min(16, 'must be at least 16 characters');
const redisUrl = z.string().url().refine(
  (value) => ['redis:', 'rediss:'].includes(new URL(value).protocol),
  'must use redis:// or rediss://',
);

export const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(3000),
  SENTRY_DSN: z.preprocess((value) => value === '' ? undefined : value, z.string().url().optional()),
  SENTRY_RELEASE: z.preprocess((value) => value === '' ? undefined : value, z.string().min(1).optional()),
  METRICS_TOKEN: z.preprocess((value) => value === '' ? undefined : value, z.string().min(32).optional()),

  // database
  DATABASE_URL: z.string().url(),
  DATABASE_ADMIN_URL: z.string().url().optional(),
  REDIS_URL: redisUrl,
  // A28's one-off migration job uses this to rotate the legacy crm_app password.
  CRM_APP_PASSWORD: z.string().regex(/^[a-f0-9]{64}$/i).optional(),

  // auth
  JWT_ACCESS_SECRET: secret,
  JWT_REFRESH_SECRET: secret,
  ENCRYPTION_KEY: hex64,
  OFFLINE_SESSION_DAYS: z.coerce.number().int().min(1).max(90).default(14),

  // A9 · email (invites, password resets). See common/mailer.ts.
  APP_URL: z.string().url().default('http://localhost:5173'),
  MAILER_TRANSPORT: z.enum(['log', 'http']).default('log'),
  MAILER_FROM: z.string().min(3).default('SimpleCRM <no-reply@localhost>'),
  MAILER_HTTP_URL: z.string().url().optional(),
  MAILER_HTTP_TOKEN: z.string().optional(),
  MAILER_OUTBOX_DIR: z.string().optional(),

  // A25 · CORS - comma-separated list of allowed origins (required in production)
  ALLOWED_ORIGINS: z
    .string()
    .optional()
    .transform((val) =>
      val ? val.split(',').map((o) => o.trim()).filter(Boolean) : [],
    )
    .refine(
      (arr) => arr.every((o) => { try { new URL(o); return true; } catch { return false; } }),
      { message: 'each ALLOWED_ORIGINS entry must be a valid URL' },
    ),

  // WhatsApp Cloud API
  WA_APP_SECRET: z.string().optional(),
  WA_VERIFY_TOKEN: z.string().optional(),
  WA_GRAPH_VERSION: z.string().regex(/^v\d+\.\d+$/).default('v21.0'),

  // AI
  AI_PROVIDER: z.enum(['anthropic', 'none']).default('anthropic'),
  /** C22 · `off` skips the nightly lead rescoring job (the on-demand score still works). */
  SCORING_NIGHTLY: z.enum(['on', 'off']).default('on'),
  AI_MODEL: z.string().default('claude-sonnet-5-5'),
  // C23 · the model for classification-style work (segments, next best action); falls back to AI_MODEL.
  AI_MODEL_SMALL: z.string().optional(),
  // C23 · price per token in micro-dollars, for metering ($3 / $15 per million tokens by default).
  AI_PRICE_IN_MICRO_PER_TOKEN: z.coerce.number().nonnegative().default(3),
  AI_PRICE_OUT_MICRO_PER_TOKEN: z.coerce.number().nonnegative().default(15),
  ANTHROPIC_API_KEY: z.string().optional(),

  // Local-only A22 benchmark controls; the benchmark rejects non-local database hosts.
  A22_BENCH_DATABASE_URL: z.string().url().optional(),
  A22_BENCH_ROWS: z.coerce.number().int().positive().optional(),
  A22_BENCH_SAMPLES: z.coerce.number().int().positive().optional(),

  // C29 · scheduled jobs (campaign dispatch, reminder pushes). `off` stops the schedulers;
  // score refresh stays controlled by SCORING_NIGHTLY.
  JOBS_SCHEDULER: z.enum(['on', 'off']).default('on'),
})
  .superRefine((env, ctx) => {
    const add = (path: string, message: string) => ctx.addIssue({ code: z.ZodIssueCode.custom, path: [path], message });
    if (env.AI_PROVIDER === 'anthropic' && !env.ANTHROPIC_API_KEY)
      add('ANTHROPIC_API_KEY', 'required when AI_PROVIDER=anthropic (set AI_PROVIDER=none to disable AI)');
    if (env.MAILER_TRANSPORT === 'http' && !env.MAILER_HTTP_URL)
      add('MAILER_HTTP_URL', 'required when MAILER_TRANSPORT=http');
    if (env.NODE_ENV === 'production') {
      if (!env.SENTRY_DSN) add('SENTRY_DSN', 'required in production');
      if (!env.METRICS_TOKEN) add('METRICS_TOKEN', 'required in production to protect the metrics endpoint');
      if (env.MAILER_TRANSPORT === 'log') add('MAILER_TRANSPORT', 'must be http in production: invite and reset links would only reach the log');
      if (env.MAILER_OUTBOX_DIR) add('MAILER_OUTBOX_DIR', 'must not be set in production: it writes sign-in links to disk');
      if (env.ALLOWED_ORIGINS.length === 0)
        add('ALLOWED_ORIGINS', 'required in production: set a comma-separated list of allowed origins');
      if (!env.WA_APP_SECRET) add('WA_APP_SECRET', 'required in production: webhook signatures cannot be verified without it');
      if (!env.WA_VERIFY_TOKEN) add('WA_VERIFY_TOKEN', 'required in production: Meta cannot complete the webhook handshake');
      for (const k of ['JWT_ACCESS_SECRET', 'JWT_REFRESH_SECRET'] as const)
        if (env[k].startsWith('change-me')) add(k, 'still the example value from .env.example');
    }
  });

export type Env = z.infer<typeof envSchema>;

/** Validates process.env, or throws an Error listing every problem at once. */
export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const parsed = envSchema.safeParse(source);
  if (parsed.success) return parsed.data;
  const lines = parsed.error.issues.map((i) => `  ${i.path.join('.') || '(root)'}: ${i.message}`);
  throw new Error(`Invalid environment (copy .env.example to .env and fill it in):\n${lines.join('\n')}`);
}
