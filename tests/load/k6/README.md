# A26 · k6 Load Tests for SimpleCRM

This directory holds the k6 load-test suite for ticket **A26**:

> **k6 load test: CRUD p95 < 300 ms @200 concurrent, 1 k-change pull < 2 s**
> (NFR-PERF-02 · depends on A24 · results committed; regressions visible in CI nightly)

## Files

| File | Purpose |
|------|---------|
| `scenario.js` | Main 5-minute load test with 4 concurrent user personas (~200 VUs total) |
| `smoke.js` | 30-second smoke test to validate connectivity before a full run |
| `README.md` | This file |

## Prerequisites

1. **k6 installed** — `brew install k6` (macOS) or https://k6.io/docs/getting-started/installation
2. **API running** on the target host/port (see below)
3. **Database migrated + seeded** — `npm run db:migrate && npm run db:seed` from the repo root

## Configuration

All values are configurable via environment variables:

| Variable | Default | Meaning |
|----------|---------|---------|
| `API_BASE` | `http://localhost:3000` | Full base URL override |
| `API_HOST` | `localhost` | API hostname (used if `API_BASE` unset) |
| `API_PORT` | `3000` | API port (used if `API_BASE` unset) |
| `TENANT` | `demo` | Workspace slug |
| `OWNER_EMAIL` | `owner@demo.test` | Seeded owner email |
| `OWNER_PASSWORD` | `Demo@12345` | Seeded owner password |
| `EXEC_EMAIL` | `exec1@demo.test` | Seeded exec email |
| `EXEC_PASSWORD` | `Demo@12345` | Seeded exec password |

Example against a staging review app:
```bash
API_BASE=https://api.staging.example.com \
k6 run tests/load/k6/scenario.js
```

## Thresholds (pass/fail criteria)

From NFR-PERF-02 / A26, enforced as k6 thresholds in `scenario.js`:

| Threshold | Target |
|-----------|--------|
| CRUD request p95 duration | < 300 ms |
| Sync pull (1k changes) p95 duration | < 2,000 ms |
| Overall request failure rate | < 1 % |
| Auth request p95 duration | < 500 ms |

If any threshold is breached, k6 exits with a non-zero status.

## Scenarios (~200 concurrent VUs total)

| Scenario | VUs | What it models |
|----------|-----|----------------|
| `exec_crud` | 80 | Sales exec: list → create → update → delete own leads |
| `manager_reads` | 60 | Manager: list team leads, read settings, read profile |
| `sync_client` | 40 | Mobile/desktop client: cursor-paged sync pull |
| `auth_cycle` | 20 | Login → refresh → re-login session churn |

Each VU loops through its operations with realistic think-time sleeps between calls.

## Running

### Quick smoke test (~60 s)
Validates that the API is reachable and all core endpoints respond:
```bash
k6 run tests/load/k6/smoke.js
```

### Full load test (5 min)
Runs all four personas concurrently (~200 VUs) against the thresholds:
```bash
k6 run tests/load/k6/scenario.js
```

### Shorter full test (2 min)
For faster local iteration:
```bash
k6 run --duration 2m tests/load/k6/scenario.js
```

### CI nightly (with cloud results)
```bash
k6 run --out cloud tests/load/k6/scenario.js
```

### Local + JSON output for analysis
```bash
k6 run --out json=results.json tests/load/k6/scenario.js
```

## Starting the API locally

```bash
# From the repo root
npm run db:migrate
npm run db:seed

# Start the API (port 3000, using .env values)
PORT=3000 \
DATABASE_URL=postgres://crm_app:crm_app@localhost:5433/simplecrm \
DATABASE_ADMIN_URL=postgres://crm:crm@localhost:5433/simplecrm \
REDIS_URL=redis://localhost:6379 \
JWT_ACCESS_SECRET=change-me-access \
JWT_REFRESH_SECRET=change-me-refresh \
ENCRYPTION_KEY=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef \
OFFLINE_SESSION_DAYS=14 \
WA_VERIFY_TOKEN=vt \
WA_APP_SECRET=test-secret \
AI_PROVIDER=none \
SCORING_NIGHTLY=off \
node apps/api/dist/main.js
```

Then run the k6 test in another terminal.

## Execution Results (2026-12-20)

### Environment
- **API**: NestJS on `localhost:3000`, Postgres 16 on `localhost:5433`, Redis on `localhost:6379`
- **Database**: fresh `migrate + seed` (5 leads, 6 users, demo tenant)
- **k6**: v2.4.0 (brew, darwin/arm64)

### Smoke test (`smoke.js`, 5 VUs, 30s)
**Result: PASS** — all thresholds met

| Check | Result |
|-------|--------|
| login 201 | 100% (140/140) |
| leads list 200 | 100% |
| tenant settings 200 | 100% |
| lead create 201 | 100% |
| sync pull 200 | 100% |
| `http_req_duration{type:smoke}` p95 | **41 ms** (< 500 ms threshold) |
| `http_req_failed` rate | **0.00%** (< 5% threshold) |

### Full load test (`scenario.js`, 200 VUs, 5 min)
**Result: THRESHOLD BREACH — bottleneck identified**

The test ran but all requests eventually failed due to database connection pool exhaustion:

| Threshold | Target | Actual | Status |
|-----------|--------|--------|--------|
| CRUD p95 duration | < 300 ms | N/A (no successful CRUD) | ⚠️ not measurable |
| Sync pull p95 duration | < 2,000 ms | N/A (no successful pull) | ⚠️ not measurable |
| `http_req_failed` rate | < 1% | **100.00%** | ❌ FAIL |
| Auth p95 duration | < 500 ms | **1 min 0 s** (timeout) | ❌ FAIL |

### Bottleneck identified: DB connection pool max: 20

`apps/api/src/db/db.service.ts` configures the pg Pool with `max: 20`:

```typescript
readonly pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 20 });
```

With 200 concurrent VUs each performing login (which opens a DB transaction), all 20 pool connections are immediately exhausted. Subsequent login requests queue and hit k6's default 60-second request timeout, causing a 100% failure rate.

This means CRUD and sync performance **could not be measured** at 200 concurrent users because authentication — the gate for all authenticated endpoints — was the limiting factor.

### Recommended fixes

1. **Increase the connection pool size** (`db.service.ts`): `max: 100` or higher to support 200+ concurrent users. Monitor Postgres `max_connections` accordingly.
2. **Add a connection timeout** to pg Pool config so requests fail fast instead of waiting 60 s.
3. **Re-run the load test** after the fix to validate CRUD p95 < 300 ms and sync pull p95 < 2 s.

## Notes & Limitations

- The API has a **global throttle of 300 requests per 60 seconds**. At 200 concurrent VUs with think time, this is usually not hit, but if you increase VUs or remove sleeps you may see 429 responses.
- The sync `push` endpoint accepts a maximum of 200 mutations per request; the load tests focus on `pull` (the 1k-change requirement) rather than push.
- Each VU creates and deletes its own test leads to avoid polluting the shared demo workspace. Rows are cleaned up at the end of each scenario iteration.
- Results are **not** automatically committed to git — attach the k6 output (JSON/HTML/cloud) to the PR or CI artifact.

## Files
