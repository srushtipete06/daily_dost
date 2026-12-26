import { defineConfig, devices } from '@playwright/test';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url)))); // repo root (config lives in apps/web)
const E2E_ENV_SCRIPT = resolve(ROOT, 'scripts/e2e-env.mjs');

/**
 * B22 · Playwright end-to-end suite for the SimpleCRM web app.
 *
 * The suite drives the browser against a real, locally-running API + Postgres
 * (started by scripts/e2e-env.mjs, which also migrates and seeds a clean demo
 * workspace). It covers the flows that can be exercised through the UI:
 *  - authentication (sign in / sign out, invalid credentials, required fields)
 *  - lead CRUD via the Add Lead form, including device-side validation failures
 *  - authorization as it shows in the UI (viewer cannot create; execs only see
 *    their own leads; manager sees the team)
 *  - offline sync simulation (create while offline, reconnect, verify it lands)
 *
 * The existing API black-box suite (apps/api/test/e2e-smoke.mjs) already owns the
 * deep role × endpoint matrix and sync-protocol edge cases at HTTP level, so this
 * browser suite intentionally avoids duplicating those and instead tests what a
 * person actually sees and does.
 */
export default defineConfig({
  testDir: './tests',
  fullyParallel: false,
  // A shared, non-idempotent demo database backs these UI tests, so run them
  // serially (one worker) to avoid cross-test interference.
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  workers: 1,
  reporter: 'list',
  use: {
    baseURL: 'http://localhost:5173',
    // The API the web app talks to lives on port 3000 (VITE_API_URL).
    // Trace/screenshots/video help debug failures in CI.
    trace: 'on-first-retry',
    screenshot: 'only-on-failure',
    video: 'retain-on-failure',
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
    },
  ],
  webServer: {
    // Starts Postgres/Redis wait, migrate + seed + backfill, then the API and the
    // Vite dev server. Playwright polls port 5173 until the app answers.
    command: `node "${E2E_ENV_SCRIPT}"`,
    port: 5173,
    timeout: 180_000,
    // Always start fresh: migrate + seed a clean demo workspace before every run.
    // This keeps runs isolated (the suite is not idempotent: it creates rows).
    reuseExistingServer: false,
  },
});
