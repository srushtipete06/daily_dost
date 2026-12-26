# 07 · Handover — where the work stands, who takes what, and how to run it

**Written 9 Dec 2026, updated the same evening when PR #3 went up.** Read this with [06-task-split-3-devs.md](06-task-split-3-devs.md) open: that document is
the plan of record (§10 is the module cut the team agreed to run), this one is its current state and the
instructions a new person needs on day one.

Three sections matter most:

- **§2** — what is done, what is in review, what is half-finished on a branch nobody has pushed.
- **§3–§4** — how to run and check the whole thing, from an empty machine.
- **§6** — the remaining 216 ideal-days, split by developer, in the order they should be picked up.

---

## 1 · The product in one paragraph

SimpleCRM is an offline-first CRM for small Indian sales teams: leads, a pipeline, tasks, WhatsApp conversations
and AI-assisted marketing copy. One Postgres database per deployment with row-level security per tenant; a NestJS
API; a React web app that also ships as a Tauri desktop app; an Expo mobile app. Every client holds a full local
copy and syncs through one protocol — hybrid-logical clocks, per-field last-write-wins, an outbox for writes and a
cursor over a change log for reads. The rules the product is judged on live in `packages/shared`: the RBAC matrix,
the entity schemas, the merge logic. The server enforces them; clients use them only to decide what to show.

---

## 2 · Where the work stands

### 2.1 Branches

| Branch | State | Contains | Action needed |
|---|---|---|---|
| `main` | CI green | S1 + all of S2 + S3 part (A8 A19 A30) + A6 A11 | — |
| `s2/stages-dedupe-teams` | merged (PR #2) | S2: A16 A13 A15 A7 A29 C1 C11 | — |
| `s3/visibility-pagination-comms` | merged (PR #3) | S3 part: A8 A19 A30, plus migration `0003` | — |
| `Dev1/a6-a11-audit-masking` | PR #4 merged; **PR #5 open, CI green** | A6 audit read API and A11 viewer masking; #5 is the code review's remaining fixes | Review and merge #5 — see §2.5 |

### 2.2 Delivered in S1 (on `main`)

| Task | What it is |
|---|---|
| A1 | CI gate: boundaries → typecheck → unit → build → migrate → seed → black-box suite against a real Postgres |
| A2 | Env validated at boot with zod; every variable documented in `.env.example` |
| A3 | OpenAPI 3.1 at `/docs`, with a test that fails on drift in either direction |
| C12 | `apps/mobile` typechecked in CI despite sitting outside the workspace |
| B1 | Design tokens, AA contrast, focus rings, skip link, focus-trapping modal |
| B2 | App shell: lazy route registry, permission-filtered nav and guard, ⌘K palette, bottom tabs |
| B31 | Per-module feature folders, CODEOWNERS, `scripts/check-boundaries.mjs` as a CI gate |
| A12 | `lead_stage_history`, server-written and pull-only, following the lead on reassign |
| A14 | E.164 phone storage with a per-tenant default region, plus a backfill script |

### 2.3 Merged in S2 (PR #2)

| Task | What it is |
|---|---|
| A16 | Stages, sources, tags, currency, working hours are per-tenant data; validated server-side on every write |
| A13 | Duplicate detection and merge (`/v1/leads/dedupe-check`, `/v1/leads/{id}/merge`) |
| A15 | CSV import (dry run by default, per-row report) and audited export |
| A7 | Team-hierarchy cache, invalidated when a user is created |
| A29 | Role × endpoint matrix (20 routes × 5 roles) and an RLS suite run as the application's own DB role |
| C1 | Mobile shell: permission-filtered tabs, offline banner, four screens |
| C11 | EAS build profiles and a filled-in Expo config |

Two permission defects were found by A29 and fixed in that PR (a delete of an unknown row answered "applied" to
every role; a caller with no write permission learned whether their payload parsed before being refused).

> **Correction to §11 of the plan:** the duplicate warning added to the web lead form is part of **B6** (lead form),
> not B28 (web performance pass). B6 is still open for its remaining field work.

### 2.4 Three of eight S3 tasks (merged, PR #3)

| Task | What it is |
|---|---|
| A8 | Notes and messages are visible through the lead they hang off, not their author or sender |
| A19 | Protocol floor enforced on pull as well as push, with a 426 that names the versions |
| A30 | The records list is a keyset page with allow-listed filter, sort and search |

Migration `0003` has been applied to a fresh database and the suite passes: **132 black-box checks** (22 of them
new) and **18 RLS checks**. The remaining five S3 tasks — A9, C2, C16, C18, C20 — are unstarted; see §5 and §6.

### 2.5 A6 and A11 (PR #4 merged, PR #5 open)

| Task | What it is |
|---|---|
| A6 | `GET /v1/admin/audit` — an owner-only keyset page over the audit log; coverage of deletes, reassignments and permission changes; the log is append-only for the application role |
| A11 | Phone and email are masked to `[phone]` / `[email]` for a viewer, on every read path: sync pull, the records list and a single-lead read |

PR #4 shipped the read API and the masking. A code review of it found eight things; the two that
blocked merge went in before it merged, and the rest are in **PR #5**:

- **The duplicate check was a phone-number oracle.** `POST /v1/leads/dedupe-check` answered a
  viewer's "does this number exist?" with the lead's name, company, owner and stage, which is the
  mapping A11 removes — masking the phone in the reply changes nothing for a caller who typed the
  number. It now needs `lead:create`, which a viewer and a marketing manager do not have. Both
  clients already gate the entry points on that permission, so nobody loses the warning.
- **The audit log was writable by the application role.** Migration `0001` granted it
  `update, delete` on every table. Migration `0005` revokes them on `audit_log`: the application
  appends and reads, and changing a row takes a migration. The RLS suite proves it.
- **A6's coverage half was missing.** Nothing recorded a lead delete, a reassignment or a
  permission change. All three are written now — the first two in `applyMutation`, where sync and
  REST both pass, and the third by a new `PATCH /v1/admin/users/:id/role`.
- **Masking had no way to take effect.** It is applied as rows leave the server, so a demoted rep
  kept every lead's real phone number in their local database and a promoted one kept seeing
  `[phone]`. A role change now flags that user for the remote wipe A9 already built, and pull
  clears the flag as it hands it over.
- **Redaction was destroying the log's own ids.** `redact`'s phone pattern matches a quarter of all
  UUIDs, because a UUID's hyphens count as separators:
  `f1dc8909-959d-4aca-ac72-782084c7af2c` came back as `f1dc8909-959d-4aca-ac[phone]c7af2c`. An id
  now passes through whole. `redact` itself is unchanged — see §9.
- Smaller: login rows keep their device id instead of coming back empty, the audit index is built
  `concurrently`, and the new routes joined the role × endpoint matrix.

### 2.6 Budget

260 ideal-dev-days planned, **48 delivered** (S1 17 d, S2 20 d, S3 part 7 d, A6 + A11 4 d), **212 remaining**
(Dev 1 60, Dev 2 73, Dev 3 72, less PR #5 which is in review). At ~7.4 effective
days per developer per sprint that is S3–S13, MVP gate still at S8, provided the external blockers in §7 are
started now rather than when their sprint arrives.

---

## 3 · Running the app from an empty machine

### 3.1 Prerequisites

| Tool | Version | Needed for |
|---|---|---|
| Node | ≥ 20 (CI uses 22) | everything |
| npm | 11.x | workspaces |
| Docker | any recent | Postgres, Redis, MinIO |
| Rust | stable | desktop app only ([rustup.rs](https://rustup.rs)) |
| Xcode / Android Studio | current | running the mobile app on a simulator |

Postgres can also be a local install instead of Docker; §3.6 shows a throwaway cluster that needs no root.

### 3.2 Install

```bash
git clone <repo> && cd daily_dost
npm install
```

`apps/mobile` is **deliberately outside** the npm workspace — React Native's Metro resolver breaks on a hoisted
`node_modules`, so it keeps its own lockfile:

```bash
npm run mobile:install
```

### 3.3 Environment

```bash
cp .env.example .env
```

The API validates the whole file at boot and refuses to start with a message naming everything that is wrong, so
nothing here fails silently. For local work the defaults are fine except:

- `ENCRYPTION_KEY` — 64 hex characters: `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`
- `AI_PROVIDER=none` — set this unless you have an Anthropic key; the AI endpoints then answer `503 ai_disabled`
  instead of the app refusing to boot.
- `WA_APP_SECRET` / `WA_VERIFY_TOKEN` — any non-empty strings locally; webhooks are signature-checked against them.

### 3.4 Database

```bash
npm run db:up
```

Starts Postgres 16 (5432), Redis (6379) and MinIO (9000, console 9001) from `docker-compose.yml`.

```bash
npm run db:migrate
npm run db:seed
```

`db:migrate` runs as `DATABASE_ADMIN_URL` and creates the restricted `crm_app` role the API itself connects as —
that role has no `BYPASSRLS`, which is what makes the RLS suite meaningful. `db:seed` writes the demo workspace.

### 3.5 Run

| What | Command | URL |
|---|---|---|
| Everything (turbo, parallel) | `npm run dev` | — |
| API only | `npm run dev -w @simplecrm/api` | http://localhost:3000 · docs at `/docs` |
| Web only | `npm run dev -w @simplecrm/web` | http://localhost:5173 |
| Desktop | `npm run desktop:dev` | its own window |
| Mobile | `cd apps/mobile && npm start` | press `i` / `a` |

**Demo logins** — workspace `demo`, password `Demo@12345`:

| Email | Role | Sees |
|---|---|---|
| `owner@demo.test` | owner | everything, including admin and settings |
| `manager@demo.test` | sales_manager | their team's leads, tasks and messages |
| `exec1@demo.test` / `exec2@demo.test` | sales_exec | only their own |
| `marketing@demo.test` | marketing_manager | all leads read-only, campaigns and AI |
| `viewer@demo.test` | viewer | leads read-only, nothing else |

Pointing a client at another API: web reads `VITE_API_URL`, mobile reads `EXPO_PUBLIC_API_URL`. An **Android
emulator reaches the host at `http://10.0.2.2:3000`**, not `localhost`.

### 3.6 A throwaway Postgres without Docker

Useful when Docker is unavailable or you want a database you can drop between test runs:

```bash
initdb -D /tmp/crmpg -U crm && pg_ctl -D /tmp/crmpg -o "-p 55432" -l /tmp/crmpg.log start && createdb -p 55432 -U crm simplecrm
```

Then set `DATABASE_URL=postgres://crm_app:crm_app@localhost:55432/simplecrm` and
`DATABASE_ADMIN_URL=postgres://crm:crm@localhost:55432/simplecrm` before `db:migrate`.

---

## 4 · Running the checks

| Check | Command | Needs |
|---|---|---|
| Module boundaries | `npm run lint` | — |
| Types, every package | `npm run typecheck` | — |
| Unit tests | `npm test` | — |
| Build | `npm run build` | — |
| Black-box + RLS suites | `npm run test:e2e` | a running API and a **freshly seeded** database |
| RLS only | `npm run test:rls` | `DATABASE_URL` (the `crm_app` one) |
| Mobile types | `npm run mobile:typecheck` | `npm run mobile:install` first |
| Expo config resolves | `cd apps/mobile && npx expo config --type public` | — |

The black-box suite prints its own count (`ALL PASSED (110 checks)`), so no README or CI label can go stale. The
RLS suite adds 18 checks and refuses to run as a superuser, because RLS would not apply and the test would prove
nothing.

**The one trap:** `test:e2e` is *not idempotent*. It creates rows and asserts exact counts, so a second run against
the same database fails. Reset first:

```bash
dropdb -U crm simplecrm && createdb -U crm -O crm simplecrm && npm run db:migrate && npm run db:seed
```

CI does this automatically on every push and pull request: two jobs, `build · unit · e2e` against a Postgres 16
service container, and `mobile typecheck`.

---

## 5 · The S3 branch

`s3/visibility-pagination-comms` — [PR #3](https://github.com/dhanashreee194/daily_dost/pull/3), **merged**. It
is on `main`; this section stays because what it changed affects everyone's tickets.

**What is in it**

- **A8** (Dev 1, M2) — notes and messages are visible through the lead they hang off, not through their author or
  sender. `SyncEntityDef` gained a `visibility` descriptor; push, pull and the REST list all resolve the parent
  lead's owner; children follow a lead when it is reassigned; migration `0003` re-logs existing rows so every
  client re-evaluates them.
- **A19** (Dev 1, M3) — `MIN_SYNC_PROTOCOL` beside `SYNC_PROTOCOL`; pull enforces it as push already did; the 426
  body says which protocol versions the server speaks; the client stops syncing instead of retrying forever.
- **A30** (Dev 1, M3) — the records list is a keyset page, `{items, nextCursor, hasMore}`, with filter, sort,
  search and owner scoping over allow-listed columns only.
- **Groundwork that belongs to other people** — migration `0003` also adds the A9 lifecycle columns and the
  invite/reset token table (Dev 2), the C16 consent store and the C18 round-robin cursor (Dev 3); the assignment
  rules are already part of the tenant-settings contract with validation.

**What the paging checks found, and what it cost to fix**

The cursor was built from the JavaScript `Date` of the last row — milliseconds — while `updated_at` holds
microseconds. Each page resumed just before the row it should have resumed after, so every row inside that
microsecond was skipped: a walk in pages of two returned 12 of 15 leads. The cursor is now the value as Postgres
prints it, and the suite walks the list two rows at a time and asserts the pages tile it exactly. Seeded rows
share a timestamp, which is why a 15-row demo workspace caught what a hand test on live data would not have.

**What is left of S3**

Five tasks — A9, C2, C16, C18, C20 — are unstarted and are §6's "next" rows; A6 and A11 (§2.5) were
pulled forward out of S3 and S6 and are on `main`, with the review's remaining fixes in PR #5.

**Risk to watch:** A8 changes who can see existing rows. On a real deployment the migration's re-log makes every
client re-pull affected notes and messages; on a large tenant that is a burst of change-log rows. Worth a look at
`A22` (change-log compaction) before this ships to anyone with real volume.

---

## 6 · Remaining work, by developer

Status column: **next** = start here, **open** = not started, **blocked** = waiting on something in §7.
Days are the plan's ideal-day estimates.

### 6.1 Dev 1 · Platform, sync & release — 60 d remaining

Owns M0, M2, M3, M7, M12, M13, M15. The through-line: the sync engine and everything that proves the system is
safe to run.

| # | Task | d | Sprint | Status | Notes |
|---|---|---|---|---|---|
| A8 A19 A30 | ~~land the S3 branch~~ | 7 | S3 | done | PR #3, merged; verified against a real database (§5) |
| A6 | ~~Audit log coverage + `GET /v1/admin/audit` paged~~ | 2 | S3 | done | PR #4 merged; coverage, append-only and the id fix in PR #5 (§2.5) |
| A11 | ~~Field-level masking (phone/email for viewer)~~ | 2 | S6 | done | PR #4 merged; the dedupe oracle and the wipe-on-role-change in PR #5 (§2.5) |
| A20 | Initial-sync paging, 100 k rows < 60 s | 3 | S4 | **next** | |
| A21 | Conflict records + conflicts feed | 2 | S5 | open | pairs with B4 |
| A22 | `change_log` compaction and per-tenant resync | 3 | S11 | open | pull this forward if a pilot tenant has volume (see §5) |
| A23 | 3-device convergence property test (`fast-check`) | 3 | S4 | open | joint with Dev 2 and Dev 3 |
| A24 | Durable job queue behind the existing `JobQueue` interface | 3 | S4 | open | interface already exists in `apps/api/src/whatsapp/job-queue.ts` |
| A4 | Structured logs, request ids, Sentry, PII redaction | 2 | S9 | blocked | needs a Sentry DSN |
| A5 | Prometheus metrics + sync-health counters | 2 | S9 | open | |
| A28 | Release pipeline: API image, web deploy, migration gate | 3 | S6 | open | |
| B4 | Sync UX: offline/syncing/pending/error/conflict, rejection inbox | 3 | S5 | open | the engine already emits an `upgrade` state nothing renders yet |
| C8 | Mobile sync UX, wipe on deactivation, initial-sync progress | 2 | S6 | open | the server side is on `main`; a role change sets the same flag (PR #5), so the client has two reasons to wipe |
| B23 A32 A33 | Desktop shell, signed installers, test matrix | 9 | S7–S8 | blocked | code-signing certificates must be ordered now |
| C7 | Push registration (FCM/APNs via Expo) + per-user notification preferences | 3 | S10–S13 | done | Backend `POST /v1/push/tokens` register/revoke/list, `POST /v1/push/send`, `push_tokens` table, dev log provider; mobile `registerPushToken` ready for expo-notifications |
| C29 | Scheduled jobs: reminder pushes, campaign dispatch, score refresh | 2 | S10–S13 | open | |
| A31 B19 B20 B21 C30 | i18n and accessibility | 10 | S9–S13 | open | a missing key must fail the build |
| A25 A26 A27 B22 B29 B30 C10 | Security, load, backups, Playwright, launch | 17 | S8–S13 | open | |

**Start with:** A20 — A23 and A24 sit in the same sprint and the three are the last of the sync engine's
unproven claims. After them, B4: the engine can now reach two states no client renders, `upgrade` (A19) and the
remote wipe (A9, and a role change — §2.5).

### 6.2 Dev 2 · Clients, leads & AI — 73 d remaining

Owns M14 (done), M1, M4b, M4c, M4d, M8c, M10.

| # | Task | d | Sprint | Status | Notes |
|---|---|---|---|---|---|
| A9 | User lifecycle: invite, password reset, deactivate + remote wipe, email adapter | 4 | S3 | **in review** | branch `Dev2/a9-c2-a10-auth-and-devices`; no web screens for accept/reset yet; a deactivation wipe stays set so every device gets it, a role-change wipe is still cleared on the first pull |
| C2 | Mobile auth hardening: refresh rotation, SecureStore, biometric/PIN, offline session | 3 | S3 | **in review** | branch `Dev2/a9-c2-a10-auth-and-devices`; not yet tried on a device |
| A10 | Device registry + offline-session enforcement | 3 | S5 | **in review** | branch `Dev2/a9-c2-a10-auth-and-devices`; no screens yet |
| B3 | Session hardening: offline countdown, forced re-auth | 2 | S9 | **in review** | branch `Dev2/b3-web-session-hardening`; token review in 06 |
| B25 | Desktop app lock (PIN) + encrypted local store key | 2 | S8 | open | |
| C3 | SQLCipher-encrypted SQLite + key in the keychain | 2 | S3 | open | |
| B5 B6 B9 B28 | Lead list, lead form, won/lost flow, web performance pass | 12 | S4–S5 | **B5, B9, B28 in review** | `Dev2/b5-lead-list`, then `Dev2/b9-b28-won-lost-and-speed` on it; B6 on `Dev2/b6-lead-form` |
| B7 B8 B10 | Kanban, Lead 360, import wizard | 10 | S6–S8 | **in review** | branch `Dev2/b7-b8-b10-board-lead360-import` (on B9 + B28); XLSX is "save as CSV" |
| C4 C9 | Leads on mobile, mobile data performance | 8 | S7–S8 | open | the shell and the lead sheet exist (C1) |
| B14 C6 | WhatsApp inbox on web and mobile | 9 | S10–S11 | open | needs Dev 3's C19 thread model |
| B16 C21 C22 C23 C24 C25 | AI screens, next-best-action, scoring, plumbing, evals, fallback | 18 | S9–S13 | blocked | needs an Anthropic key for anything beyond the disabled provider |

**Start with:** A9, because three later tasks (B18 admin screens, A10 devices, C8 mobile wipe) all wait on it, and
half its schema is already written.

### 6.3 Dev 3 · Domain server, comms & reporting — 72 d remaining

Owns M4a (done), M5, M6, M8a, M8b, M8d, M9, M11.

| # | Task | d | Sprint | Status | Notes |
|---|---|---|---|---|---|
| C16 | Opt-in/opt-out store, STOP handling, marketing-category block | 2 | S3 | **next** | `wa_consent` table is in migration `0003`; settings carry `marketingBlockedOnOptOut` |
| C18 | Inbound assignment rules + unknown-number policy | 2 | S3 | **next** | contract and `assignment_state` table exist; the logic does not |
| C20 | WhatsApp test harness: replay fixtures, signature tests | 3 | S3 | open | the e2e suite already covers the signature path; fixtures are missing |
| C13 | WhatsApp connect: Embedded Signup, token rotation | 3 | S1 | blocked | **Meta business verification — file it today if it is not filed** |
| C19 | Conversation/thread model + global inbox API | 3 | S4 | open | unblocks Dev 2's B14 and C6 |
| A17 | Tenant data export + erasure, retention settings | 2 | S8 | open | |
| B18 | Admin screens: users, pipeline config, WhatsApp connect, audit viewer | 6 | S8 | open | the APIs exist: `GET /v1/admin/audit`, `GET`/`POST /v1/admin/users`, `PATCH /v1/admin/users/:id/role` (§2.5). Stages are still changed with a `PATCH` by hand |
| B11 B12 B24 C5 | Tasks, role-aware home, desktop reminders, mobile tasks | 13 | S4–S10 | open | B12 needs A18 |
| C14 C15 B15 | Template manager API and UI, media messages | 11 | S6–S7 | blocked | needs a connected WhatsApp number (C13) |
| C17 | Send throttling by tier, quality monitor, backoff | 3 | S7 | open | |
| A18 B13 | Reports API and screens | 10 | S9–S10 | open | numbers must match a hand-written SQL check per role |
| B17 C26 C27 C28 | Campaigns: builder, model, approval, results | 14 | S9–S12 | open | |

**Start with:** C16 and C18 together — they share the inbound path in `whatsapp.service.ts`, the tables are already
in `0003`, and both are two-day tasks that make inbound WhatsApp behave like a real product.

### 6.4 The three "next" tickets, spelled out

**A9 · User lifecycle (Dev 2, 4 d)**

- Schema is done: `users.deactivated_at`, `invited_at`, `last_login_at`, `wipe_requested_at`, and `user_tokens`
  (one table for invites and resets, SHA-256 of the secret only, never the secret).
- Build: `POST /v1/admin/users` creates with an invite instead of a password; `POST /v1/admin/users/{id}/deactivate`
  (revoke refresh tokens, set `deactivated_at`, optionally `wipe_requested_at`); `/reactivate`; public
  `POST /v1/auth/invite/accept`, `/v1/auth/password/forgot`, `/v1/auth/password/reset`.
- Token format: `<tenantId>.<id>.<secret>`, the same shape as refresh tokens, so the tenant can be found before
  any database access.
- Email adapter in `apps/api/src/common/mailer.ts`: a log transport for dev, one HTTP transport behind
  `MAILER_*` env, both behind one interface. No provider SDK.
- Done when: a deactivated user is refused on their **next request** (the guard already reads the user live) and
  their device wipes on the next sync — the `wipe` flag in the pull response is already implemented on the S3 branch.
- `forgot` must answer the same way whether or not the address exists.

**C2 · Mobile auth hardening (Dev 2, 3 d)**

- `apps/mobile/src/app/session.ts` still has `accessTokenOf = (s) => s.accessToken` and a `C2` comment where the
  rotation should be. Port `getToken()` from `apps/web/src/app/session.ts`: refresh at 60 s before expiry, single
  in-flight refresh, sign out on 401.
- Store the refresh token in SecureStore (it already is) and keep the access token in memory only.
- App lock: `expo-local-authentication`, with a PIN fallback, re-locking on background after a configurable delay;
  it must survive a force-quit, so the lock state belongs in SecureStore, not in React state.
- Offline session: the login response carries `offlineSessionDays`; refuse to open the app past that window
  without a successful refresh.

**C16 + C18 · Consent and assignment (Dev 3, 4 d)**

- `wa_consent` is append-only and keyed by **phone number**, not lead id, so a STOP survives a merge or a delete.
  Read "current consent" as the latest row per phone.
- Inbound: STOP / UNSUBSCRIBE sets opted out, START / UNSTOP sets opted in, and both write a row with a reason.
  `onInbound` in `whatsapp.service.ts` already has the STOP check against `leads.wa_opt_in` — move it to the store.
- Outbound: a template whose category is `MARKETING` must not be sent to an opted-out number when
  `settings.marketingBlockedOnOptOut` is true. `whatsapp_templates.category` already exists; `send()` currently
  only checks `wa_opt_in` and the 24 h window.
- Assignment: `settings.assignment` carries `mode` (`owner` | `round_robin` | `by_source`), `pool`, `bySource` and
  `unknownNumber`. `onInbound` currently hands every unknown number to the workspace owner. Use
  `assignment_state.last_user_id` for the rota, skip users who are no longer active, and honour
  `unknownNumber: 'ignore'` by logging the message against no lead rather than inventing one.
- Done when: a STOP blocks every later marketing send for that contact, and a new WhatsApp lead lands on the right
  rep rather than always the owner.

### 6.5 C29 · Scheduled jobs (reminder pushes, campaign dispatch, score refresh)

Built on the A24 durable job queue (`JobQueue` interface + `BullMQJobQueue` in `apps/api/src/whatsapp/job-queue.ts`).
New code lives in `apps/api/src/jobs/`:

- `jobs.scheduler.ts` — `JobScheduler` registers two BullMQ schedulers with stable ids via `upsertJobScheduler`:
  `campaign-dispatch-scheduler` and `reminder-push-scheduler`, both `* * * * *` (every minute, Asia/Kolkata).
  `upsertJobScheduler` keeps exactly one schedule per id no matter how many API instances start, so restarts and
  scale-out never create duplicate schedules. The worker runs with `concurrency: 1`, so a job type never overlaps
  itself. Controlled by `JOBS_SCHEDULER` (on/off, default on). Score refresh is provided by the existing
  `ScoringScheduler` on its own `lead-scores` queue (`SCORING_NIGHTLY`, 02:30 IST).

- `jobs.service.ts` — `JobsService.dispatchCampaigns()` and `JobsService.sendReminders()`.
  - Campaign dispatch: every minute, dispatches approved campaigns whose `scheduled_at` has passed. Creates one
    outbound message + outbox row per matching lead (deterministic UUID v5 per campaign:lead, `ON CONFLICT DO
    NOTHING`), then enqueues a WhatsApp send job keyed by the outbox id. `getJob` is checked before `add`, so a job
    is never enqueued twice. A campaign is flipped to `dispatched` only after all its leads are queued, so a crash
    mid-campaign re-queues only the remaining leads on the next run.
  - Reminder pushes: every minute, creates a reminder message for every open task whose `due_at` has passed and that
    has not already been reminded (sent/delivered/read) or failed. Deterministic message id per task, de-duplicated
    send jobs.

Idempotency across restarts and overlapping runs: stable scheduler ids + `upsertJobScheduler` (one schedule),
concurrency-1 worker (no self-overlap), deterministic ids + `ON CONFLICT DO NOTHING` (no duplicate messages), and
`getJob`-before-`add` (no duplicate sends).

Wired into `AppModule` via `JobsModule` (imports `WhatsappModule` to reuse `BullMQJobQueue`).

---

## 7 · External blockers — start these before their sprint

| Blocker | Blocks | Who asks for it | Lead time |
|---|---|---|---|
| **Meta business verification** + a WhatsApp Business account | C13, then C14 C15 C17 B14 B15 C6 (~30 d of work) | whoever owns the company's Meta Business account | weeks — **the long pole** |
| Apple Developer + Google Play accounts, distribution certificates | real EAS builds (C11 is configured but has never built) | whoever owns the developer accounts | days |
| Expo account and project id (`eas init`) | the same | Dev 2 | minutes |
| Windows code-signing (EV / Azure Trusted Signing) and Apple Developer ID | A32 signed installers | procurement | weeks |
| Anthropic API key | M10 (18 d of AI work); everything else runs with `AI_PROVIDER=none` | whoever holds billing | minutes |
| Sentry DSN, a metrics endpoint | A4, A5 | ops | days |
| Three GitHub handles in `.github/CODEOWNERS`, and "Require review from Code Owners" on `main` | the module cut's review rule | repo admin | minutes |

---

## 8 · Working agreements

- **A feature folder never imports another feature folder.** `scripts/check-boundaries.mjs` fails CI on it, on an
  `app/` file outside the composition allow-list importing a feature, and on a raw `#rrggbb` outside the token
  files. Cross-feature state travels through the URL on web (`app/navigation.ts`) and through `app/Shell.tsx` on
  mobile.
- **The contract is hand-written and tested.** Add a route, add it to `docs/openapi.yaml`; the drift test fails in
  both directions, and on an operation with no summary or no 4xx.
- **Stages, sources, tags and currency are data.** Never re-introduce a stage enum in a client; read the tenant
  settings (`useSettings` / `useStages` on web and mobile).
- **The server is authoritative.** Clients use `PERMISSIONS` only to hide UI. Every permission decision is made
  again in `applyMutation` or a `@Can` guard, and the role × endpoint matrix in the e2e suite is written out by
  hand so a change to the matrix has to be made twice, on purpose.
- **Branch per sprint-task group**, `s<n>/<topic>`; commit messages say *why*, not *what*; PR bodies list what was
  verified and what was not. CI must be green before review, and the suite must have been run against a fresh
  database locally.
- **One writer per set of files.** The module cut exists so three people are not in `App.tsx` at once; CODEOWNERS
  makes the module owner a required reviewer.

---

## 9 · Known gaps and traps

1. **`test:e2e` is not idempotent** — reset the database between runs (§4). A ticket for a teardown is still open.
2. **CODEOWNERS is inert** — it holds `@DEV1-HANDLE`-style placeholders and the branch rule is not switched on.
3. **`apps/mobile` is outside the workspace** — its dependencies install separately; CI has a second job for it.
4. **No EAS build has ever run.** `eas.json` is configuration only.
5. **Migration `0003` changes what existing clients can see** — it re-logs every note and message against its
   lead's owner, so each client re-pulls them. On a large tenant that is a burst of change-log rows.
6. **No admin UI for settings** (B18) — stages are changed with a `PATCH` today. The users, roles and audit
   APIs behind that screen do exist (§2.5).
7. **AI is disabled by default** (`AI_PROVIDER=none` returns `503 ai_disabled`) so CI needs no key.
8. **Notes and messages change visibility rules** in the S3 branch; anyone testing against an old database must
   re-run migrations to get the re-log.
9. **The sync engine can now reach an `upgrade` state** that no client renders yet (Dev 1, B4).
10. **`audit_log` is append-only for the application role** — `revoke update, delete, truncate` in migration
    `0005`. A retention policy (A17) is a migration, not a `delete` from the API, and the RLS suite fails if the
    grant comes back.
11. **A role change wipes that user's devices.** `PATCH /v1/admin/users/:id/role` sets the A9 wipe flag, because
    masking and scope are applied as rows leave the server and the device is still holding what it pulled under
    the old role. Expect a full re-sync for that one user after every promotion or demotion.
12. **`redact` still mangles identifiers** — its phone pattern matches a quarter of all UUIDs. The audit page
    keeps ids whole (§2.5), but A4's log redaction uses the same function, so a log line can contain `[phone]`
    where an id was. Do not reuse `redact` on a value that is an id.

---

## 10 · Definition of done, per task

A task is done when all of these are true, not when the code compiles:

1. The behaviour is covered by the black-box suite (`apps/api/test/e2e-smoke.mjs`) or by unit tests where it has no
   HTTP surface — and the suite still passes on a **fresh** database.
2. New or changed routes are in `docs/openapi.yaml`; the drift test passes.
3. `npm run lint && npm run typecheck && npm test && npm run build` are clean, and `npm run mobile:typecheck` if
   mobile was touched.
4. Permissions are enforced server-side and asserted in the role × endpoint matrix.
5. Anything a user can see works offline, or says plainly that it does not.
6. The plan doc's §11 status table has a row saying what landed and what did not.
