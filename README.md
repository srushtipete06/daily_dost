# SimpleCRM

Role-based CRM that runs as a **Windows/macOS desktop app and mobile app fully offline**, and as a **web app**,
with **WhatsApp** and **AI marketing**. One TypeScript codebase for domain logic, sync and API.

> Start with `docs/`. Everything the team needs to begin is here: requirements, architecture, sync design, plan, and a working skeleton.

## Documents
| Doc | Purpose |
|---|---|
| [docs/00-demo-analysis.md](docs/00-demo-analysis.md) | What the HTML demo gets right, its bugs, and missing features |
| [docs/01-SRS.md](docs/01-SRS.md) | Requirements (IDs, roles matrix, NFRs, acceptance) |
| [docs/02-architecture.md](docs/02-architecture.md) · [architecture.html](docs/architecture.html) | Stack decisions, diagrams, deployment, scaling, cost |
| [docs/03-offline-sync-design.md](docs/03-offline-sync-design.md) | Sync protocol, conflicts, edge cases |
| [docs/04-whatsapp-and-ai.md](docs/04-whatsapp-and-ai.md) | WhatsApp rules/flow and AI marketing design + guardrails |
| [docs/05-development-plan.md](docs/05-development-plan.md) | Module-wise plan, sprints, risks |

## Repo layout
```
packages/shared   RBAC matrix, entity schemas (zod), HLC, LWW merge, lead scoring, segment DSL, uuidv7
packages/sync     SyncEngine + StorageAdapter/Transport interfaces (+ memory adapter, tests)
apps/api          NestJS: auth, RBAC guard, sync push/pull, records REST, WhatsApp, AI marketing; Postgres RLS
apps/web          React + Vite PWA, Dexie adapter, role-aware screens ported from the demo
apps/desktop      Tauri 2 shell around apps/web (Windows + macOS)
apps/mobile       Expo app + SQLite adapter (NOT in the npm workspace on purpose; see its metro.config.js)
```

## Quick start
Requirements: Node 20+, Docker (or any Postgres 16).
```bash
cp .env.example .env            # set secrets
npm install
npm run db:up                   # postgres, redis, minio
npm run db:migrate && npm run db:seed
npm run db:backfill:phones      # normalises existing phones to E.164 (idempotent)
npm run build                   # builds shared/sync first
npm run dev                     # api :3000 + web :5173
```
The API validates its environment at boot and names anything missing or malformed, so a bad `.env`
fails immediately instead of at the first request. The API contract is served at
http://localhost:3000/docs (`/docs/openapi.json`, `/docs/openapi.yaml`) and lives in `docs/openapi.yaml`.
Sign in at http://localhost:5173 with workspace `demo`; `npm run db:seed` creates local-only sample users without printing their credentials. Change them outside local development.

### API observability

`SENTRY_DSN` is optional for local development and tests. Set it in the root `.env` to enable
server-side API error reporting; production startup requires it, so provide it through the hosting
platform's secret manager. Never use a `VITE_` variable for the DSN. `SENTRY_RELEASE` may be set
by deployment configuration to identify a release. Request IDs are returned in `x-request-id` and
are carried into sync and queued-job failure logs. Logs omit request/response bodies and scrub
common credentials and personal data before reporting. Sentry's default integrations are disabled;
only explicitly captured errors are sent after event scrubbing.

`GET /metrics` exposes Prometheus text-format sync latency, rejection counts by bounded reason, and
pending WhatsApp queue depth. It does not expose default process metrics or tenant/request labels.
When `METRICS_TOKEN` is unset, the endpoint is open for local development; production startup
requires a 32-character token, supplied through the hosting platform's secret manager, and scrapes
must send it as a bearer token. Example rejection-rate query:
`sum by (reason) (rate(simplecrm_sync_mutations_rejected_total[5m]))`. Prometheus scrape targets
and dashboard provisioning remain deployment/Ops configuration and are not included in this repo.

Desktop: install Rust, then `npm run desktop:dev` (see apps/desktop/README.md).
Mobile: `cd apps/mobile && npm install && npx expo start` (Android emulator: `EXPO_PUBLIC_API_URL=http://10.0.2.2:3000`).

Smoke test (needs API running + a freshly seeded DB): `npm run test:e2e` — the black-box suite
followed by the RLS suite. It is not idempotent: reset the database between runs.
Row Level Security on its own (needs only `DATABASE_URL`): `npm run test:rls`
Module boundaries (who may import what, see `docs/06-task-split-3-devs.md` §10.6): `npm run lint`

Handover — branch state, per-developer assignments and full run instructions: [docs/07-handover.md](docs/07-handover.md).

## What is verified vs. not
**CI runs all of this on every push and pull request** (`.github/workflows/ci.yml`): module-boundary check,
typecheck, unit tests, builds, then migrate + seed + the black-box and RLS suites (`npm run test:e2e`, 110 + 18
checks, each suite printing its own count) against a real Postgres service container, plus a separate job that
typechecks `apps/mobile` against the shared packages and resolves its Expo config.

The black-box suite covers login for all 6 roles, scope-aware sync pull, RBAC on push, idempotent replay,
HLC skew rejection, field-level merge, offline-created rows, reassign visibility, server-side status
propagation, WhatsApp webhook signature checks, refresh-token rotation + reuse detection, lead stage history
(server-written, pull-only, scoped), E.164 phone normalisation, per-tenant stages, duplicate detection and
merge, CSV import and export, team-hierarchy cache invalidation, and a role × endpoint matrix over 20 routes.

The RLS suite is separate because it asks a different question: it connects as the application's own
database role and runs queries that deliberately forget `where tenant_id = …`, so a future bug in the
API still cannot read another tenant's rows.

**Not run in CI:** the Tauri desktop build (needs Rust), the Expo app on a device or simulator,
real WhatsApp and LLM calls (need credentials), browser UI walkthrough.

## Known simplifications (tracked in the plan)
- Notes/messages are scoped by author/sender, not by the parent lead's visibility (fix in M4/M8).
- Job queue is in-process with retry; swap for BullMQ/Redis in M8 (interface unchanged).
- ~~Phone numbers are not normalised to E.164~~ — done: stored E.164 using the tenant's `defaultRegion`,
  WhatsApp matches on the whole number, and `npm run db:backfill:phones` normalises existing rows.
- Web stores the session in `localStorage`; desktop/mobile should use OS keychain/SecureStore (mobile does).
- Mobile does not yet refresh tokens or use SQLCipher; desktop updater/notifications/signing are M7.
- No pagination UI, custom roles, contacts/companies, quotes, email, campaigns CRUD, billing (see SRS priorities S/C).
- `change_log` grows forever; compaction/partitioning is listed in the scaling path.
