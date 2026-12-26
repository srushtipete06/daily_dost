/**
 * B22 · Starts a throwaway end-to-end environment for the Playwright suite:
 *
 *   1. Loads repo-root .env as defaults (never overrides existing env)
 *   2. Waits for Postgres + Redis to accept connections
 *   3. Runs db:migrate, db:seed, db:backfill:phones (clean demo workspace)
 *   4. Starts the API on PORT (3000) and waits for /health
 *   5. Starts the Vite dev server on port 5173 (VITE_API_URL -> API)
 *   6. Stays alive so Playwright can connect to port 5173
 *
 * Intended to be launched by apps/web/playwright.config.ts `webServer`.
 * Run `npm run db:up` (docker compose) first if you manage Postgres/Redis via
 * Docker; locally they are expected to already be listening (see .env).
 */
import { spawn } from 'node:child_process';
import { createConnection } from 'node:net';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// The repo root, derived from this script's own location so the command works no
// matter what the current working directory is (playwright invokes webServer from
// apps/web, while this script lives in the repo root).
const ROOT = fileURLToPath(new URL('..', import.meta.url));

function loadEnv() {
  try {
    const text = readFileSync(`${ROOT}/.env`, 'utf8');
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq === -1) continue;
      const key = trimmed.slice(0, eq).trim();
      const val = trimmed.slice(eq + 1).trim();
      if (!(key in process.env)) process.env[key] = val;
    }
  } catch { /* no .env present: caller must supply everything */ }
}
loadEnv();

// Test-friendly overrides. AI and outbound mail are not exercised by this suite.
process.env.NODE_ENV = 'test';
process.env.PORT = '3000';
process.env.AI_PROVIDER = 'none';
process.env.MAILER_TRANSPORT = 'log';

const PORT = Number(process.env.PORT ?? 3000);
const API_URL = `http://localhost:${PORT}`;
const DB_URL = process.env.DATABASE_URL ?? 'postgres://crm_app:crm_app@localhost:5433/simplecrm';

function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

function waitForPort(host, port, ms = 90_000, label = `${host}:${port}`) {
  const deadline = Date.now() + ms;
  const attempt = () =>
    new Promise((resolve) => {
      const sock = createConnection({ host, port });
      let done = false;
      const finish = (ok) => { if (!done) { done = true; sock.destroy(); resolve(ok); } };
      sock.on('connect', () => finish(true));
      sock.on('error', () => finish(false));
      sock.setTimeout(1000);
      sock.on('timeout', () => finish(false));
      const timer = setTimeout(() => {
        if (!done) { done = true; sock.destroy(); resolve(false); }
      }, 1500);
    }).then((ok) => {
      if (ok) return;
      if (Date.now() < deadline) { return sleep(1000).then(attempt); }
      throw new Error(`Timed out waiting for ${label}`);
    });
  return attempt();
}

async function waitForHealth(url, ms = 90_000, label = url) {
  const deadline = Date.now() + ms;
  const attempt = () =>
    fetch(url, { signal: AbortSignal.timeout(2000) })
      .then((r) => (r.ok ? undefined : Promise.reject(new Error(`${label} returned ${r.status}`))))
      .catch((err) => {
        if (Date.now() < deadline) { return sleep(1000).then(attempt); }
        throw new Error(`${label} did not become healthy: ${err.message}`);
      });
  return attempt();
}

function run(label, cmd, args = [], options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      stdio: 'inherit',
      env: process.env,
      cwd: options.cwd ?? ROOT,
      ...options,
    });
    child.on('exit', (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`${label} exited ${code === null ? signal : code}`));
    });
    child.on('error', (err) => reject(new Error(`${label} failed to start: ${err.message}`)));
  });
}

async function main() {
  console.log('[e2e-env] waiting for Postgres and Redis...');
  await waitForPort('localhost', 5433, 90_000, 'Postgres (5433)');
  await waitForPort('localhost', 6379, 90_000, 'Redis (6379)');

  console.log('[e2e-env] migrating, seeding and normalising phones...');
  await run('db:migrate', 'npm', ['run', 'db:migrate']);
  await run('db:seed', 'npm', ['run', 'db:seed']);
  await run('db:backfill:phones', 'npm', ['run', 'db:backfill:phones']);

  console.log('[e2e-env] starting the API...');
  const api = spawn('node', ['apps/api/dist/main.js'], { stdio: 'inherit', env: process.env, cwd: ROOT });
  api.on('exit', (code, signal) => {
    console.error(`[e2e-env] API exited ${code === null ? signal : code}`);
  });
  await waitForHealth(`${API_URL}/health`, 90_000, 'API /health');
  console.log('[e2e-env] API is healthy');

  console.log('[e2e-env] starting the web dev server...');
  const web = spawn(
    'npx', ['vite', '--port', '5173'],
    { stdio: 'inherit', env: { ...process.env, VITE_API_URL: API_URL, NODE_ENV: 'test' }, cwd: `${ROOT}/apps/web` },
  );
  web.on('exit', (code, signal) => {
    console.error(`[e2e-env] web dev server exited ${code === null ? signal : code}`);
  });
  await waitForHealth('http://localhost:5173/', 90_000, 'web app');
  console.log('[e2e-env] web app is up; keeping environment alive for Playwright');

  // Never exit: keep the API and dev server running for the duration of the tests.
  await new Promise(() => {});
}

main().catch((err) => {
  console.error('[e2e-env] fatal:', err.message);
  process.exit(1);
});
