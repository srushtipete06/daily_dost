# B22 · Playwright end-to-end tests (SimpleCRM web app)

This folder holds the Playwright browser suite added for ticket **B22** ("Playwright e2e for critical flows, including offline simulation"). It drives the real web app (Vite dev server) against a real API + Postgres database, exercising the flows a person actually sees and does through the UI.

## How to run

```bash
# From the repo root (starts Postgres/Redis wait, migrate + seed, the API and Vite,
# then runs the browser tests against http://localhost:5173):
cd apps/web
npm run test:e2e:playwright
```

The suite is launched by `playwright.config.ts` `webServer`, which runs `scripts/e2e-env.mjs`. That script:
1. Loads repo-root `.env` as defaults
2. Waits for Postgres (5433) and Redis (6379)
3. Runs `db:migrate`, `db:seed`, `db:backfill:phones` (clean demo workspace)
4. Starts the API on port 3000 and waits for `/health`
5. Starts the Vite dev server on port 5173 (`VITE_API_URL=http://localhost:3000`)
6. Stays alive for the duration of the test run

The database is re-seeded before every run because the suite is **not idempotent** (it creates rows), matching the existing black-box suite's contract.

Environment assumptions (met in this dev environment; CI must provide equivalents):
- Postgres and Redis already listening (locally on 5433/6379 per `.env`), or start them with `npm run db:up` (docker compose)
- The workspace packages (`@simplecrm/shared`, `@simplecrm/sync`) already built (`npm run build`)
- Playwright Chromium browser installed (`npx playwright install chromium`)

In CI, run with `CI=1` so `webServer` always starts fresh (`reuseExistingServer: false`), retries are enabled, and there is a single worker. Playwright needs the Chromium dependencies on the CI image (`npx playwright install-deps chromium`) plus the env vars the API validates at boot.

## What is covered

| File | Flows covered |
|------|---------------|
| `auth.spec.ts` | Sign-in page loads; every seeded role (owner, manager, exec1, exec2, marketing, viewer) signs in and reaches the shell; invalid credentials are rejected and stay on the sign-in page; required-field submission does not create a session |
| `leads.spec.ts` | Seeded lead list scoping (exec1 sees only own 3 leads); create a lead through the Add Lead form and see it in the list; device validation failures — empty name, invalid phone, invalid email (modal stays open, nothing created); filter the list by stage |
| `rbac.spec.ts` | Viewer can read leads but has no "+ Add lead" button (lead:create denied); manager sees the whole team's 5 leads; exec1 sees only own leads, not exec2's |
| `sync.spec.ts` | Sync reports "Up to date" while online; create a lead while offline (pending change, "Offline" status), reconnect, click "Sync now", verify "Up to date" and the lead is present; lead survives a reload (IndexedDB persistence) |

Total: **16 tests, all passing** (see Execution results below).

### Deliberately NOT duplicated here

The existing API black-box suite (`apps/api/test/e2e-smoke.mjs`, 110 checks) already owns the deep HTTP-level behavior: the full role × endpoint matrix (20 routes), sync protocol negotiation, HLC/skew rejection, field-level merge, causal conflicts, duplicate detection/merge, CSV import/export, invite/reset/deactivate lifecycle, device registry & offline window, WhatsApp DLQ, webhook signature, audit log, next-action/metering, lead score, keyset pagination/filter/sort/search. This browser suite intentionally does not repeat those; it covers the UI surface of auth, CRUD, authorization and sync instead.

## Execution results

Last run (Chromium, single worker, locally):

```
16 passed (17.5s)
```

- 5 Authentication
- 6 Leads (CRUD)
- 3 Authorization
- 2 Sync & offline simulation

The environment manager (migrate + seed + API + Vite) starts and stops cleanly with each run.

## Coverage map against requirements

- **FR-AUTH-01** email/password login — `auth.spec.ts`
- **FR-AUTH-03 / FR-AUTH-10** session + offline window — exercised implicitly; the deep offline-window clock test lives in the API black-box suite (`e2e-smoke.mjs` §A10)
- **FR-LEAD-01** lead create — `leads.spec.ts` (success + validation failures)
- **FR-LEAD-04** list/search/filter — `leads.spec.ts` (stage filter)
- **FR-RBAC-02 / FR-RBAC-04** permission checks & UI hides disabled actions — `rbac.spec.ts` (create denied for viewer; list scoping)
- **FR-SYNC-02 / FR-SYNC-03** sync state + idempotent push/pull — `sync.spec.ts` (offline create, reconnect, verify)

## Remaining blockers / known limitations

1. **CI not yet wired up.** `.github/workflows/ci.yml` runs the API black-box + RLS suites but not this Playwright suite. `playwright.config.ts` is CI-ready (`reuseExistingServer: false`, retries, single worker), but CI still needs: the Chromium system dependencies (`npx playwright install-deps chromium`), the API boot-time env vars, and a step to run `npm run test:e2e:playwright -w @simplecrm/web` after the API is up. Not done here because it can't be verified against a real CI image from this environment.
2. **Desktop (Tauri) and mobile (Expo) are not covered.** B22's offline-simulation intent also names desktop/mobile, but this suite targets the web app (the browser-testable surface). Tauri requires Rust builds; mobile requires Expo/simulators — neither is part of this browser suite (matches README: "Not run in CI: the Tauri desktop build, the Expo app").
3. **Offline simulation uses `context.setOffline(true)`**, which cuts the browser's network. It validates the local outbox + reconnect + sync path through the UI, but it is not a full one-hour airplane-mode drill (that lives in the API black-box suite and ticket C10 for mobile).
4. **Shared database.** Tests run against one shared demo workspace, so they must run serially (`workers: 1`, `fullyParallel: false`) to avoid cross-test interference. The suite re-seeds the DB before each run.
5. **The API is started by `scripts/e2e-env.mjs` from the repo root;** `playwright.config.ts` resolves that path from its own location so the command works whether invoked from `apps/web` or the repo root.

## Files added

- `apps/web/playwright.config.ts` — Playwright config + webServer environment manager
- `scripts/e2e-env.mjs` — starts migrate/seed, API and Vite for the suite
- `apps/web/package.json` — `@playwright/test` devDependency + `test:e2e:playwright` script
- `apps/web/tests/helpers.ts` — sign-in, leads, RBAC and API helpers
- `apps/web/tests/auth.spec.ts`
- `apps/web/tests/leads.spec.ts`
- `apps/web/tests/rbac.spec.ts`
- `apps/web/tests/sync.spec.ts`
- `apps/web/tests/README.md` (this file)
