# 06 · Task split for a 3-developer team

`docs/05-development-plan.md` assumes ~6 people (2 BE, 2 FE, 1 MB, 1 QA/OPS part-time). This document
re-cuts the same scope for **3 full-time developers**.

> **Decision, 8 Dec 2026 — the team runs the module cut (§10).** Each developer owns whole features end to end
> across API, web, desktop and mobile: 22 modules, one owner each, **260 ideal-dev-days · 13 sprints ≈ 26 weeks ·
> MVP gate at S8**. **§10 is the plan of record.** Read it first; §10.6 is the first ticket.
>
> §§2–9 are kept for two reasons and are no longer the schedule: §§3–5 hold the task detail (title, estimate,
> requirement ids, done-when) that §10.1 refers to, and §§1, 6, 8 and 9 (repo state, joint tasks, cut list, risks)
> apply to either cut. The 12-sprint track schedule in §7 is superseded by §10.3.

Estimates are *ideal-dev-days*, ±30 %, same basis as doc 05. Module-cut totals:
**Dev 1 90 d · Dev 2 87 d · Dev 3 83 d = 260 d**, at ~7.4 effective days per developer per 2-week sprint.

---

## 1. Where the repo actually stands

One commit, ~3 100 lines of TypeScript. It is a working skeleton, not a half-built product.

**Works today**

| Area | State |
|---|---|
| `packages/shared` | RBAC matrix (5 roles), zod patch schemas for leads/tasks/notes/messages, HLC, per-field LWW merge, segment DSL + evaluator, offline lead score, uuidv7 |
| `packages/sync` | SyncEngine: local-first mutate, outbox, batched push (100), cursor pull (500), pending-edits-on-top merge, wipe signal, memory adapter |
| `apps/api` | NestJS: login/refresh-rotation/logout/me, auth guard + `@Can`, sync push (savepoint-isolated, idempotent, clock-skew check) and scope-aware pull (incl. scope-delete on reassign), generic REST over the 4 synced entities, WhatsApp webhook verify/inbound/status + outbound send with CSW and opt-in checks, AI copy/segment/reply-suggestions with tenant opt-in, quota and PII redaction, Postgres RLS migration, seed |
| `apps/web` | Dexie adapter, login, Today, lead list, pipeline (stage dropdown), task list, Lead drawer (WA thread, notes, score, next-action→task), Marketing panel |
| `apps/mobile` | SecureStore session, SQLite adapter, lead list, add lead |
| `apps/desktop` | Tauri config and `main.rs` only — a shell, nothing wired |

**Tables with no code behind them**: `whatsapp_templates`, `campaigns`, `audit_log` (written only on `user.create`).

**Not started at all**: reports, admin settings beyond user list/create, import/export, duplicate detection,
kanban drag-and-drop, list filters/saved views, pagination, stage history, notifications (local or push),
i18n, OpenAPI docs, observability, campaigns, template manager, media messages, voice.

### Seven things to settle before the first ticket

*Written against the initial commit. Items 1, 6 and 7 were closed in S1 — see §11.*

1. ~~**CI does not protect any of the behaviour the README promises.**~~ **Done (A1, S1.)** It ran only
   `typecheck`, `test`, `build`; the black-box suite needed a live Postgres and ran on nobody's machine.
   CI now runs it against a Postgres service container on every push and pull request, 40 checks.
2. **Pipeline stages are a hard-coded zod enum** (`DEFAULT_STAGES` in `packages/shared/src/entities.ts`)
   while FR-LEAD-02 requires per-tenant stages. Making them configurable is a breaking contract change
   that touches all three clients. → **A16, scheduled S4, before kanban and reports group by stage.**
3. **Notes and messages are scoped by author/sender, not by the parent lead's visibility** (README admits
   this). A reassigned lead's history follows the old author, so an exec can keep reading notes on a lead
   they no longer own. This is an RBAC hole, not a nicety. → **A8, S2.**
4. **The WhatsApp job queue is in-process** (`apps/api/src/whatsapp/job-queue.ts`). An API restart loses
   every queued outbound message. → **A24.**
5. **`change_log` and `applied_mutations` grow forever.** Pull reads `change_log` on every sync. → **A22.**
6. ~~**`apps/mobile` is outside the npm workspace**, so it is never typechecked in CI.~~ **Done (C12, S1.)**
   It still sits outside the workspace on purpose; it now has a lockfile and its own CI job.
7. ~~**Phone numbers are not E.164.**~~ **Done (A14, S1.)** Stored E.164 from the tenant's `defaultRegion`,
   WhatsApp matches the whole number, and existing rows are normalised by `npm run db:backfill:phones`.

---

## 2. The three tracks

| Track | Developer profile | Owns |
|---|---|---|
| **A · Core platform** | Backend + data + DevOps | `packages/shared`, `packages/sync`, `apps/api/src/{auth,users,db,sync,records,common}`, `.github/`, `docker-compose.yml`, release pipelines |
| **B · Web & desktop** | React + product UI | `apps/web/**`, `apps/desktop/**` |
| **C · Mobile & communications** | React Native + full-stack | `apps/mobile/**`, `apps/api/src/{whatsapp,marketing,campaigns}` |

**Boundary rules**

- A owns every shared contract. Any change to `packages/shared` (schemas, `SYNC_ENTITIES`, RBAC matrix) or
  to the OpenAPI document is a **contract PR**: A opens it, B and C review within one working day, nobody
  merges client code against an unmerged contract.
- C owns the WhatsApp/AI/campaign **server** modules; B builds their **web** screens against C's endpoints.
  The endpoint shape is agreed in the contract PR before either side starts.
- A new synced entity follows doc 05 §5: `SYNC_ENTITIES` + migration with RLS + `change_log` handling +
  adapter table (Dexie *and* SQLite) + contract test. A writes the entity, B and C add their adapter tables
  in the same sprint.
- A edits release workflows and signing config; B pairs on the Tauri side of it.
- Trunk-based, short-lived branches, conventional commits (unchanged from doc 05).

**If your three developers are all full-stack generalists**, swap this for vertical slices instead:
dev 1 = sync + leads + pipeline everywhere, dev 2 = tasks + home + reports + admin everywhere,
dev 3 = WhatsApp + AI + campaigns everywhere. Keep rule 1 either way — one owner for `packages/shared`.

---

## 3. Track A — Core platform (84 d)

| ID | Task | d | Reqs | Deps | Done when |
|---|---|---|---|---|---|
| A1 | CI gate against a real Postgres: service container, `npm run test:e2e`, smoke suite on every PR | 2 | NFR-MAINT-01 | — | A deliberate RBAC regression turns CI red |
| A2 | Validate env at boot with zod (JWT secrets, `ENC_KEY`, `WA_*`, `ANTHROPIC_API_KEY`); complete `.env.example` | 1 | NFR-SEC-01 | — | API refuses to start with a missing secret, naming it |
| A3 | OpenAPI 3 published at `/docs`, all routes + error shapes | 2 | §5 | — | B and C generate clients from it |
| A4 | Structured logs, request ids, Sentry, PII redaction in log pipeline | 2 | NFR-OBS-01 | — | One request id traces API → sync → queue |
| A5 | Prometheus metrics + sync-health counters (push/pull latency, rejections by reason, queue depth) | 2 | NFR-OBS-01 | A4 | Dashboard shows rejection spikes by reason |
| A6 | Audit log coverage: auth, permission changes, exports, deletes, reassignments; append-only; `GET /v1/admin/audit` paged | 2 | FR-RBAC-06 | — | Every mutating admin action appears; rows cannot be updated or deleted |
| A7 | Teams hierarchy: multi-level `manager_id`, per-request `teamIds` cache | 2 | FR-RBAC-05 | — | 3-level tree test passes; no N+1 on pull |
| A8 | Scope notes/messages by parent-lead visibility instead of author/sender | 3 | FR-RBAC-03 | A7 | Exec loses a lead's notes on reassign, by sync *and* REST |
| A9 | User lifecycle: invite by email/link, password reset, deactivate + remote-wipe flag; email adapter (log transport in dev) | 4 | FR-AUTH-06 | — | Deactivated user is locked out within one request and wiped on next sync |
| A10 | Device registry + offline-session enforcement (`offlineSessionDays`) | 3 | FR-AUTH-03 | A9 | Device past the window must re-auth online; server rejects its pushes |
| A11 | Field-level masking (phone/email for viewer), server-side | 2 | FR-RBAC-05 | A3 | Masked fields never leave the server for a viewer, in sync or REST |
| A12 | `lead_stage_history` entity written in `applyMutation`, exposed read-only in pull | 2 | FR-LEAD-03 | — | Every stage change carries actor + timestamp and reaches all clients |
| A13 | Duplicate detection: phone/email candidates, `POST /v1/leads/dedupe-check`, merge endpoint | 2 | FR-LEAD-07 | A14 | Two offline-created duplicates are flagged and mergeable without data loss |
| A14 | E.164 normalisation (libphonenumber), tenant default region, backfill migration; WA matching on full number | 1 | FR-LEAD-01 | — | `+91 98…`, `098…` and `919 8…` resolve to one lead |
| A15 | Import/export API: CSV/XLSX parse, column mapping, dry-run report, dedupe, permission-gated export + audit entry | 3 | FR-LEAD-08 | A13 | 5 000-row import dry-run reports errors per row and imports nothing |
| A16 | Per-tenant pipeline stages, sources, tags, lost reasons, currency, timezone, working hours — stages stop being a zod enum | 3 | FR-ADM-02, FR-LEAD-02 | A3 | Tenant adds a stage; all three clients render it without a release |
| A17 | Tenant data export + erasure on request, retention settings | 2 | FR-ADM-05, NFR-PRIV-01 | A15 | Full-tenant export restores into a clean DB; erasure leaves no rows |
| A18 | Reports API: funnel/conversion, pipeline value by stage and owner, won/lost by period, source performance, task completion, leaderboard; scope-aware | 5 | FR-REP-02, FR-REP-03 | A16 | Numbers match a hand-written SQL check per role scope |
| A19 | Protocol/schema negotiation + `426` upgrade path | 2 | FR-SYNC-06 | — | An old client gets a forced-upgrade message instead of corrupt merges |
| A20 | Initial-sync paging and bulk path; 100 k rows < 60 s | 3 | FR-SYNC-05, NFR-PERF-02 | A19 | Measured on a mid laptop, recorded in the repo |
| A21 | Conflict records: keep the overwritten value in history, expose a conflicts feed | 2 | FR-SYNC-04 | A12 | Two-device same-field edit leaves an auditable loser value |
| A22 | `change_log` compaction/partitioning + per-tenant resync tool | 3 | risk register | A20 | Pull cost is flat after 10 M log rows; resync rebuilds one tenant's device |
| A23 | 3-device convergence property test (`fast-check`) in `packages/sync` — **joint with B and C** | 3 | doc 03 §8 | A19 | 1 000 random interleavings converge to one state on all 3 adapters |
| A24 | Durable job queue (BullMQ/Redis) behind the existing `JobQueue` interface: retries, DLQ, metrics | 3 | README gap | A5 | Queued sends survive an API restart; failures land in the DLQ |
| A25 | Rate limiting review, CSP, helmet, OWASP ASVS L2 checklist, dependency scanning | 3 | NFR-SEC-01 | — | Checklist signed off; scanner clean on high severities |
| A26 | k6 load test: CRUD p95 < 300 ms @200 concurrent, 1 k-change pull < 2 s | 2 | NFR-PERF-02 | A24 | Results committed; regressions visible in CI nightly |
| A27 | Backups with PITR + a tested restore drill | 2 | NFR-REL-01 | — | Restore to a point 20 min back, documented runbook |
| A28 | Release pipeline: API image, web deploy, version stamping, migration gate | 3 | M0 | A1 | Tagged release ships API + web with migrations applied in order |
| A29 | Real API/RBAC integration suite replacing the 100-line smoke script: role × endpoint matrix, RLS test with a deliberately buggy query | 4 | NFR-MAINT-01 | A1 | ≥70 % coverage on domain/sync/rbac; every role × endpoint asserted |
| A30 | Cursor pagination + filter/sort query params on records REST | 2 | FR-LEAD-04 | A3 | B's list screens page 50 k leads without loading them all |
| A31 | i18n infrastructure in `packages/shared`: catalogs, extraction, en/hi/mr, plural rules | 3 | NFR-I18N-01 | — | A missing key fails the build, not the UI |
| A32 | Signed desktop installers in CI: Windows `.msi`/`.exe`, macOS `.dmg` notarised, updater feed — **certs ordered in S1** | 4 | NFR-UPD-01 | A28 | A tagged build installs and self-updates on Win 10/11 and macOS |
| A33 | Desktop test matrix (WebView2 Win 10/11, macOS Intel + ARM) + crash reporting | 2 | risk register | A32 | Matrix green; a forced crash appears in Sentry with a symbolised trace |

## 4. Track B — Web & desktop (87 d)

| ID | Task | d | Reqs | Deps | Done when |
|---|---|---|---|---|---|
| B1 | Design system: tokens, components, focus states, WCAG 2.1 AA base (replaces ad-hoc `styles.css`) | 3 | §5 | — | Every screen built from tokens; contrast checked |
| B2 | App shell: routing, role-aware nav, ⌘/Ctrl+K command palette, bottom tabs under 768 px | 3 | §5 | B1 | Nav reflects permissions; palette reaches every screen |
| B3 | Session hardening: offline-session countdown, forced re-auth, token storage review | 2 | FR-AUTH-03 | A10 | Expired offline session blocks writes with a clear explanation |
| B4 | Sync UX: offline/syncing/pending/error/conflict states, initial-sync progress, rejection inbox | 3 | FR-SYNC-02 | A19 | A rejected offline edit is explained and recoverable, never silently dropped |
| B5 | Lead list: search, filters (stage, owner, temp, source, tag, date), sort, saved views, virtualised rows | 5 | FR-LEAD-04 | A30 | 50 k leads scroll at 60 fps; filters survive reload |
| B6 | Lead form: full field set driven by the shared zod schemas, duplicate warning, tags editor | 3 | FR-LEAD-01, FR-LEAD-07 | A13 | Invalid input is caught client-side with the same messages the server gives |
| B7 | Kanban with drag-and-drop, optimistic move, stage guard | 3 | FR-LEAD-05 | A16 | Drag offline, reconnect, stage holds; columns come from tenant config |
| B8 | Lead 360 rebuild: unified timeline (notes, calls, WA, stage changes, tasks), next action, quick actions | 4 | FR-LEAD-06 | A12 | Timeline is correct offline and ordered by event time, not sync time |
| B9 | Won / Lost flow with mandatory lost reason | 1 | FR-LEAD-02 | A16 | Lost cannot be saved without a reason, on any client path |
| B10 | Import wizard (CSV/XLSX, mapping, dry-run report) + export | 3 | FR-LEAD-08 | A15 | A messy 5 000-row file is mapped, previewed and imported |
| B11 | Tasks: list, filters, quick add, overdue/today, complete and snooze | 3 | FR-TASK-01, FR-TASK-02 | — | Counts are computed, never hard-coded |
| B12 | Role-aware home: rep widgets vs manager pipeline value, overdue count, leaderboard | 3 | FR-REP-01 | A18 | Each of the 5 roles sees a home page that matches its scope |
| B13 | Reports screens: funnel, pipeline by stage and owner, won/lost, source performance, task completion, CSV | 5 | FR-REP-02 | A18 | Charts label real values; offline shows the user's own scope from local data |
| B14 | WhatsApp inbox: global + per-lead, CSW banner, template picker, delivery ticks, media, queued-offline state | 5 | FR-WA-03, FR-WA-04, FR-WA-07 | C19 | Outside the 24 h window the UI explains why and offers templates only |
| B15 | Template manager UI: create, submit, status, variable→field mapping | 3 | FR-WA-05 | C14 | A rejected template shows Meta's reason |
| B16 | AI screens: copy generator with edit-and-approve, segment builder with preview and save, reply suggestions in the inbox, next-best-action on Lead 360, quota indicator | 4 | FR-AI-01…05 | C21, C23 | Nothing AI-written can leave the app without a human click |
| B17 | Campaign builder: segment → template → schedule → approval → results | 4 | FR-WA-09 | C26, C27 | A manager's approval is required before a send starts |
| B18 | Admin screens: users/invites/roles/teams, pipeline config, sources/tags/lost reasons, tenant + AI settings, WhatsApp connect, audit viewer, export/delete | 6 | FR-ADM-01…05 | A9, A16, A17 | An owner can set up a new workspace without touching SQL |
| B19 | Web strings + locale-aware currency and dates (en/hi/mr) | 2 | NFR-I18N-01 | A31 | No hard-coded user-facing string remains in `apps/web` |
| B20 | PWA: service worker, install prompt, `navigator.storage.persist()`, offline shell | 2 | §2.2 | B4 | Reload works with the network off |
| B21 | a11y audit, keyboard shortcuts, `prefers-reduced-motion` | 2 | §5 | B18 | Axe clean on critical screens; full keyboard path through a lead |
| B22 | Playwright e2e for critical flows, including offline simulation | 4 | NFR-MAINT-01 | A1 | Login → create offline → reconnect → verify, in CI |
| B23 | Tauri shell: single instance, deep links, window state, token in OS keychain | 3 | M7, FR-AUTH-04 | — | Second launch focuses the running window; token never hits `localStorage` |
| B24 | Desktop OS notifications, tray, offline reminder scheduling | 3 | FR-TASK-03, FR-NOT-01 | B11 | A reminder fires with the network off and the app in the tray |
| B25 | Desktop app lock (PIN) + encrypted local store key | 2 | FR-AUTH-04 | B23 | Locked app shows no data until the PIN is entered |
| B28 | Web performance pass: 50 k leads < 100 ms render, indexed Dexie queries, bundle budget | 3 | NFR-PERF-01 | B5 | Measured and recorded; budget enforced in CI |
| B29 | Error, empty and conflict states with plain-language copy across the app | 2 | §5 | B4 | Every failure says what happened and what to do next |
| B30 | Web release: HTTPS hosting, env config, versioned builds | 1 | §9.5 | A28 | Production URL serves a versioned build |

## 5. Track C — Mobile & communications (87 d)

| ID | Task | d | Reqs | Deps | Done when |
|---|---|---|---|---|---|
| C1 | Mobile shell: bottom tabs, navigation, theming, offline banner | 3 | §2.2 | — | Tabs reflect the role; offline state is always visible |
| C2 | Mobile auth hardening: refresh rotation, SecureStore keys, biometric/PIN lock, offline session | 3 | FR-AUTH-02…04 | A10 | Token refresh works after days offline; lock survives force-quit |
| C3 | SQLCipher-encrypted SQLite, key in the keychain, migration from the plain DB | 2 | FR-AUTH-04 | C2 | Pulling the file off the device yields nothing readable |
| C4 | Mobile leads: list with search and filters, lead detail (timeline, stage change, call/WhatsApp quick actions), add and edit | 6 | FR-LEAD-01…06 | A12, A16 | Full lead workflow with the network off |
| C5 | Mobile tasks, Today view, offline local notifications | 4 | FR-TASK-01…03 | — | Reminder fires in airplane mode |
| C6 | Mobile notes + WhatsApp thread: send inside CSW, queue offline, view media, `wa.me` fallback | 4 | FR-WA-03, FR-WA-07, FR-WA-08 | C19 | Queued message sends on reconnect and shows its status ticks |
| C7 | Push registration (FCM/APNs via Expo) + per-user notification preferences | 3 | FR-NOT-01 | A9 | Assignment and inbound-message pushes arrive on both platforms |
| C8 | Mobile sync UX: status, pending count, manual sync, wipe on deactivation, initial-sync progress | 2 | FR-SYNC-02 | A19 | Deactivated user's device wipes itself on next sync |
| C9 | Mobile data performance: SQLite indexes in the adapter, list virtualisation | 2 | NFR-PERF-01 | C4 | 50 k local leads scroll without stutter |
| C10 | Mobile offline/airplane test script (Detox or a recorded manual drill) | 3 | §9.2 | C4 | One hour of offline edits reconnects with zero loss |
| C11 | EAS builds: TestFlight + Play internal track, OTA updates | 3 | NFR-UPD-01, §9.5 | — | A tester installs from the store track and gets a JS-only OTA fix |
| C12 | Typecheck and build `apps/mobile` in CI despite it sitting outside the workspace | 1 | NFR-MAINT-01 | A1 | A broken shared-type change fails CI on mobile too |
| C13 | WhatsApp connect: Embedded Signup, envelope-encrypted tokens, rotation — **start Meta business verification in S1** | 3 | FR-WA-01 | — | A tenant connects its own number without ops help |
| C14 | Template manager API: create, submit to Meta, sync status, variable mapping | 4 | FR-WA-05 | C13 | Status changes from Meta land within one poll cycle |
| C15 | Media messages: fetch from Meta, store in S3/R2, serve, lazy attachment sync | 4 | FR-WA-02, FR-SYNC-05 | C13 | An inbound image is viewable on web and mobile; large files sync last |
| C16 | Opt-in/opt-out store, STOP keyword handling, marketing-category send block | 2 | FR-WA-06 | — | A STOP blocks every later marketing send for that contact |
| C17 | Send throttling by messaging tier, quality-rating monitor, retry with backoff | 3 | FR-WA-09 | A24 | A 5 000-recipient send respects the tier limit and pauses on a quality drop |
| C18 | Inbound assignment rules (round-robin, by source) + unknown-number policy | 2 | FR-WA-02, FR-LEAD-11 | — | A new WhatsApp lead lands on the right rep, not always the owner |
| C19 | Conversation/thread model + global inbox API with scope and unread counts | 3 | FR-WA-03 | A8 | A rep's inbox shows only their leads' threads |
| C20 | WhatsApp test harness: sandbox number round-trip, webhook replay fixtures, signature tests | 3 | §9.3 | C13 | Inbound, status and failure paths are reproducible without Meta |
| C21 | Next-best-action endpoint | 2 | FR-AI-04 | — | Suggestion cites the signal it used (last contact, stage age) |
| C22 | Server-side enhanced lead score + nightly batch, reconciled with the offline baseline | 3 | FR-AI-03 | A24 | Offline and server scores never disagree by more than a stated margin |
| C23 | AI plumbing: structured-output retry, response cache, token/cost metering, per-tenant quota surface, model config | 3 | FR-AI-08, FR-AI-09 | — | Quota exhaustion returns a friendly 429 and is visible in admin |
| C24 | AI eval harness: 50-sample golden set per language, prompt-injection red team, failure-mode tests | 4 | doc 04 §C | C23 | Golden-set pass ≥ 90 %; injection suite fully green |
| C25 | Provider fallback and graceful degradation offline | 2 | FR-AI-09 | C23 | Provider outage degrades to rules-based output, never a crash |
| C26 | Campaign model + CRUD API (segment, template, schedule) | 3 | M11 | C14 | A saved campaign survives a restart with its segment snapshot |
| C27 | Approval workflow + throttled send worker + per-recipient status | 4 | FR-WA-09 | C17, C26 | Send cannot start unapproved; per-recipient failures are retried or reported |
| C28 | Campaign results and attribution metrics API | 3 | M11, FR-AI-06 | C27 | Delivered/read/replied/won attributed back to the campaign |
| C29 | Scheduled jobs: reminder pushes, campaign dispatch, score refresh | 2 | FR-NOT-01 | A24 | Jobs are idempotent across restarts and overlapping runs |
| C30 | Mobile i18n wiring (en/hi/mr) | 1 | NFR-I18N-01 | A31 | No hard-coded user-facing string remains in `apps/mobile` |

## 6. Joint tasks (nobody owns these alone)

| ID | Task | Who | When |
|---|---|---|---|
| J1 | 3-device convergence property test across memory, Dexie and SQLite adapters | A leads, B + C supply adapters | S4 |
| J2 | Airplane-mode acceptance drill: 1 h of edits on desktop and mobile, reconnect, prove zero loss and correct field merge | All three | S7 (MVP gate) and again in S12 |
| J3 | Security review: ASVS L2 checklist walkthrough, pen-test prep, prompt-injection review | All three | S12 |
| J4 | Release drill: tag, build, sign, deploy, restore from backup, roll back | A leads | S12 |
| J5 | Weekly contract review of `packages/shared` and the OpenAPI document | All three, 30 min | Every sprint |

## 7. Sprint plan (12 × 2 weeks)

| Sprint | A · Platform | B · Web & desktop | C · Mobile & comms | Exit demo |
|---|---|---|---|---|
| S1 | A1 A2 A3 · order signing certs | B1 B2 | C12 C1 C13 · start Meta verification | CI runs the RBAC + RLS suite against real Postgres on every PR |
| S2 | A29 A7 | B23 B3 B4 | C2 C3 | An exec provably cannot read a teammate's lead by REST or sync; mobile DB encrypted |
| S3 | A8 A19 A30 | B5 B28 | C9 C10 C4▸ | 50 k-lead list; notes follow lead visibility; mobile airplane drill scripted |
| S4 | A16 J1/A23 | B6 B7 B9 | ◂C4 C11 | Kanban drag-and-drop on tenant-configured stages; 3-device property test green |
| S5 | A20 A12 A13 | B8 B11 | C5 C7 | Lead 360 timeline with stage history; offline reminders fire on desktop and mobile |
| S6 | A15 A14 A6 A32▸ | B12 B24 B25 | C18 C16 C19 | Role-aware home for all 5 roles; desktop tray, notifications and app lock |
| S7 | ◂A32 A33 A17 A11 | B10 B18▸ | C14 C20 | **MVP gate** — J2 airplane drill, signed installers, admin setup without SQL |
| S8 | A24 A9 | ◂B18 B14 | C6 C15 | WhatsApp inbox on web and mobile; queued offline send delivers on reconnect |
| S9 | A18 A21 | B15 B13 | C17 C25 C21 | Templates outside the 24 h window; reports match hand-written SQL per role |
| S10 | A4 A5 A31 | B16 B20 B19 | C22 C23 C30 | AI copy, segments, replies and next-best-action behind quota and opt-in |
| S11 | A22 A10 | B17 B22 | C26 C24 | Campaign builder with approval; AI golden set ≥ 90 %, injection suite green |
| S12 | A25 A26 A27 A28 | B21 B29 B30 | C27 C28 C29 | **Launch gate** — J2, J3, J4, load test, store submissions |

▸/◂ marks a task split across two sprints.

## 8. What a 3-person team should cut

Keep these out of the 24 weeks and revisit after launch. Each is explicitly deferred in the SRS priority
column (S or C), so cutting them does not break the MVP exit criteria in §9.

- FR-VOI-01 voice assistant
- FR-LEAD-09 contacts & companies as separate entities
- FR-LEAD-10 custom fields
- FR-LEAD-12 products & quotations
- FR-ADM-04 billing and usage metering (needed before paid customers, not before pilots)
- FR-AUTH-05 SSO and TOTP 2FA
- FR-SYNC-04 conflict **inbox UI** — A21 keeps the data, the screen waits
- FR-AI-06 A/B variants and send-time suggestion · FR-AI-07 auto-tagging, voice transcription
- FR-TASK-05 recurring tasks, calendar views, Google/Outlook sync
- FR-WA-10 auto-replies and chatbot flows
- Custom roles (FR-RBAC-05, partial — field masking ships as A11, custom roles do not)
- Data residency / region selection (NFR-PRIV-01, partial)

## 9. Risks specific to this split

| Risk | Why it bites a 3-person team | Mitigation |
|---|---|---|
| One developer is the single point of knowledge for sync | A owns the hardest subsystem alone | J1 is written jointly; B and C each own one storage adapter; A records a 30-min walkthrough of `sync.service.ts` in S3 |
| Contract changes stall two people at once | `packages/shared` touches everything | Contract PRs reviewed within one working day; J5 weekly; never merge client code against an unmerged contract |
| Code-signing and Meta verification lead times | Both can block a whole sprint and neither is engineering work | Certs ordered S1, Meta verification started S1 — both before any code needs them |
| C carries both mobile and all of comms | Easiest track to overrun | WhatsApp server work (C13–C20) is sequenced ahead of its UI so B is never blocked waiting; if C slips, B16/B17 move right, not the MVP gate |
| No dedicated QA | Nobody is paid to break things | A29 + B22 + C10 are tickets, not goodwill; J2 runs twice; a sprint is not done until its exit demo runs |
| Desktop and mobile packaging land late | Both are MVP exit criteria (§9.5) | A32/A33 in S6–S7 and C11 in S4, ahead of the gate, not inside it |

---

# 10 · Module-wise distribution — **the plan of record**

Sections 1–9 split the work by track, one layer of the stack per developer. This section splits the same scope
**by module**: each developer owns whole features end to end, across API, web, desktop and mobile. Same 91 tasks
plus one new one (B31), re-levelled from scratch rather than relabelled — the track schedule does not survive
module ownership (it put 21 days on one developer in S2 and nothing on another for three sprints).

This is the cut the team agreed to run on 8 Dec 2026. Where §7 and §10.3 disagree, §10.3 wins.

## 10.1 Modules

The M0–M13 numbering from doc 05, extended. Four modules from doc 05 were too large for one owner inside the MVP
window and are split: M4 (41 d) into M4a–M4d, M8 (36 d) into M8a–M8d. Nothing is larger than 20 days, so no feature
waits on one person for more than about three sprints.

| Module | Owner | d | Tasks | Window | Depends on | Done when |
|---|---|---|---|---|---|---|
| **M0** Platform & DevOps | Dev 1 | 16 | A1 A2 A3 A4 A5 A24 A28 C12 | S1–S9 | — | PR gates run the RBAC and RLS suite against real Postgres; a tagged release ships API and web with migrations; queued jobs survive a restart |
| **M14** Client foundations | Dev 2 | 14 | B1 B2 B31 C1 C11 | S1–S2 | — | Design tokens, routing, per-module feature folders and CODEOWNERS in place before three people edit one screen file |
| **M4a** Leads data & server | Dev 3 | 8 | A12 A13 A14 A15 | S1–S2 | M0 | Stage history, duplicate detection and import land server-side, on E.164 numbers |
| **M8a** WhatsApp platform & inbound | Dev 3 | 13 | C13 C16 C18 C19 C20 | S1–S4 | M2 (A8) | A tenant connects its own number; inbound creates or links a lead; STOP is honoured; the harness replays webhooks without Meta |
| **M2** RBAC & tenancy | Dev 1 | 13 | A6 A7 A8 A11 A29 | S2–S6 | M0 | Every role × endpoint asserted; RLS holds with a deliberately buggy query; notes and messages follow lead visibility |
| **M6** Admin & settings | Dev 3 | 11 | A16 A17 B18 | S2–S8 | M1 (A9) | An owner sets up a workspace — stages, sources, users, exports — without touching SQL |
| **M1** Auth, users & devices | Dev 2 | 16 | A9 A10 B3 B25 C2 C3 | S3–S9 | M0 | Refresh rotation and reuse detection proven; a deactivated user is locked out within one request and wiped on next sync; app lock on desktop and mobile |
| **M3** Sync engine | Dev 1 | 20 | A19 A20 A21 A22 A23 A30 B4 C8 | S3–S11 | M2 | 3-device property test converges; 100k-row initial sync under 60 s; pull cost flat past 10M log rows |
| **M4b** Lead list & capture | Dev 2 | 12 | B5 B6 B9 B28 | S4–S5 | M4a · M3 (A30) | 50k leads scroll at 60 fps, filters survive a reload, duplicates warn on create |
| **M5** Tasks, reminders & home | Dev 3 | 13 | B11 B12 B24 C5 | S4–S10 | M9 (A18) | Today counts are computed; reminders fire offline on desktop and mobile; each role's home matches its scope |
| **M4c** Pipeline & Lead 360 | Dev 2 | 10 | B7 B8 B10 | S6–S8 | M4a · M6 (A16) | Kanban drags offline on tenant-configured stages; the timeline is ordered by event time, not sync time |
| **M8b** Templates & media | Dev 3 | 11 | C14 C15 B15 | S6–S7 | M8a | Template status syncs from Meta; an inbound image is viewable on web and mobile; large files sync last |
| **M4d** Leads on mobile | Dev 2 | 8 | C4 C9 | S7–S8 | M4a · M14 | The full lead workflow runs with the network off |
| **M8d** Sending & throttling | Dev 3 | 3 | C17 | S7 | M0 (A24) | A 5,000-recipient send respects the tier limit and pauses on a quality drop |
| **M7** Desktop packaging | Dev 1 | 9 | B23 A32 A33 | S7–S8 | M0 (A28) · M14 | Signed installers self-update on Windows 10/11 and macOS Intel and ARM |
| **M9** Reports | Dev 3 | 10 | A18 B13 | S9–S10 | M6 (A16) · M4a | Numbers match a hand-written SQL check for every role scope |
| **M10** AI marketing | Dev 2 | 18 | B16 C21 C22 C23 C24 C25 | S9–S13 | M0 (A24) · M8a | Golden-set pass ≥ 90 %, injection suite green, quotas enforced, nothing sent without a human click |
| **M8c** Inbox (web + mobile) | Dev 2 | 9 | B14 C6 | S10–S11 | M8a · M8b | Outside the 24 h window the UI explains why; a queued offline send delivers on reconnect |
| **M11** Campaigns | Dev 3 | 14 | B17 C26 C27 C28 | S9–S12 | M8b · M8d | Approval gates the send; per-recipient status and attribution are reportable |
| **M12** Notifications & push | Dev 1 | 5 | C7 C29 | S10–S13 | M1 (A9) · M5 | Assignment and inbound-message pushes land on both platforms; jobs are idempotent across restarts |
| **M15** i18n & accessibility | Dev 1 | 10 | A31 B19 B20 B21 C30 | S9–S13 | M14 | A missing key fails the build; Axe clean on critical screens; the PWA reloads offline |
| **M13** Quality, security & launch | Dev 1 | 17 | A25 A26 A27 B22 B29 B30 C10 | S8–S13 | everything | ASVS L2 signed off, load targets met, restore drill passed, e2e running in CI |

Task detail (title, estimate, requirement ids, done-when) is unchanged — see §3–§5.

**B31 is new and exists only in this cut**: *Feature-folder layout and CODEOWNERS — break `apps/web/src/App.tsx` and
`apps/mobile/App.tsx` into per-module folders (2 d, Dev 2, S1)*. Done when three owners can edit three modules without
touching one shared file.

## 10.2 Who owns what

| Developer | Modules | Days | Tasks |
|---|---|---|---|
| **Dev 1 · Platform, sync & release** | M0, M2, M3, M7, M12, M13, M15 | 90 | 38 |
| **Dev 2 · Clients, leads & AI** | M14, M1, M4b, M4c, M4d, M8c, M10 | 87 | 28 |
| **Dev 3 · Domain server, comms & reporting** | M4a, M5, M6, M8a, M8b, M8d, M9, M11 | 83 | 26 |

260 ideal-dev-days. At ~7.4 effective days per developer per sprint: **13 sprints ≈ 26 weeks, MVP gate at S8**.

## 10.3 Sprint plan

| Sprint | Dev 1 | Dev 2 | Dev 3 | Exit demo |
|---|---|---|---|---|
| S1 | A1 A2 A3 C12 | B1 B2 B31 | C13 A14 A12 | CI gates on real Postgres · per-module folders and CODEOWNERS · Meta verification filed |
| S2 | A29 A7 | C1 C11 | A16 A13 A15 | Role × endpoint matrix green · tenant-configurable stages · mobile shell and store builds |
| S3 | A8 A19 A30 | A9 C2 | C18 C16 C20 | Notes follow lead visibility · cursor pagination · mobile auth · WhatsApp inbound creates leads |
| S4 | A23 A24 | B5 B6 | C19 A17 B11 | 3-device property test converges · lead list over 50k rows · scope-aware inbox API |
| S5 | A20 B4 A6 | B9 B28 A10 | C5 B24 | Lead capture with duplicate warning · sync status UX · offline reminders on mobile and desktop |
| S6 | C8 A28 A11 | B7 B8 | C14 C15 | Kanban and Lead 360 on tenant stages · templates and media from Meta · mobile sync status |
| S7 | B23 A32 | C4 C3 | B15 C17 | Desktop shell and the first signed build · leads on mobile offline · throttled sending |
| **S8** | A33 C10 A27 | C9 B10 B25 | B18 | **MVP gate** — J2 airplane drill, signed installers, admin setup without SQL, import wizard |
| S9 | A4 A5 A31 | B3 C23 C21 | A18 C26 | Reports API matches SQL per role · AI plumbing and next-best-action · campaign model |
| S10 | C7 A21 B20 | B14 C22 | B13 B12 | WhatsApp inbox on web · report screens · nightly lead score · push registration |
| S11 | A22 B22 | C6 C25 | C27 C28 | Inbox on mobile · campaign send with approval · change-log compaction · e2e in CI |
| S12 | A25 A26 B21 | B16 | B17 | AI copy and segments in the product · campaign builder · security and load tests |
| **S13** | C29 B29 B30 B19 C30 | C24 | — | **Launch gate** — J2, J3, J4, i18n and accessibility pass, store submissions |

No sprint exceeds 8 days for any developer. S12–S13 taper on purpose: the joint drills (J2, J3, J4) take that time.

## 10.4 What this cut costs, against the track cut

1. **The MVP gate moves from S7 to S8, and the plan from 12 sprints to 13.** MVP-critical modules come to 146 days,
   and whole modules cannot be sliced as finely across three owners as layers can. Levelling costs about one sprint.
2. **All three developers edit `apps/web`, `apps/api` and `apps/mobile`.** The file ownership in §2 disappears, so
   B31 is a precondition in S1: `apps/web/src/App.tsx` (236 lines holding Today, the lead list, the pipeline, tasks
   and both modals) and `apps/mobile/App.tsx` (101 lines holding everything) become per-module feature folders, with
   CODEOWNERS mapping folder to module owner.
3. **Cross-owner dependencies rise from a handful to twelve.** Five sit on the critical path:
   - A16 tenant stages (Dev 3, S2) gates Dev 2's kanban in S6
   - A30 pagination (Dev 1, S3) gates Dev 2's lead list in S4
   - A8 lead-visibility scoping (Dev 1, S3) gates Dev 3's inbox API in S4
   - A24 durable queue (Dev 1, S4) gates Dev 3's throttling in S7 and Dev 2's AI batch in S10
   - A9 user lifecycle (Dev 2, S3) gates Dev 3's admin screens in S8
4. **One module, one reviewer.** CODEOWNERS makes the module owner a required reviewer on their folders. The
   shared-contract rule in §2 does not change: `packages/shared` and the OpenAPI document stay with Dev 1, and a
   change to either is a contract PR reviewed by the other two within one working day.
5. **What you gain.** Each developer demos a working feature rather than a layer, nobody waits on someone else's half
   of their own feature, and every module's done-when is testable by its owner alone.

## 10.5 Choosing between the two cuts

| | Track cut (§2–§7) | Module cut (§10) |
|---|---|---|
| Ownership | One layer each: API, web+desktop, mobile+comms | One feature each, end to end |
| File conflicts | Structurally impossible — one directory per person | Managed by feature folders and CODEOWNERS |
| MVP gate | S7 | S8 |
| Total | 12 sprints · 258 d | 13 sprints · 260 d |
| Cross-dev dependencies | A handful, mostly contract PRs | Twelve, five on the critical path |
| Best when | Your three have clearly different strengths (backend / web / mobile) | Your three are generalists and you want feature-level accountability |
| Weak spot | Nobody sees a feature end to end; the API owner becomes a bottleneck | Everybody must be fluent in all three clients |

Doc 05's own assumption — specialists in fixed roles — favours the track cut. A team of three generalists who want to
each demo a working feature every sprint should take the module cut and spend S1 on B31 before anything else.

**The team chose the module cut.** The track cut stays in §§2–9 as the task-detail reference and as the fallback if
module ownership proves unworkable — the signal would be two consecutive sprints where a critical-path handoff
(§10.4 item 3) slips, which would mean the three are not in fact interchangeable across the clients.

## 10.6 B31 in detail — the first ticket

Everything in §10 rests on three people being able to edit three modules without meeting in one file. Today they
cannot: `apps/web/src/App.tsx` is 236 lines holding Today, the lead list, the pipeline, the task list and both
modals, and `apps/mobile/App.tsx` is 101 lines holding login, the lead list and add-lead. B31 is a pure move — no
behaviour change, no new screens — and it is the first PR merged in S1, before A1 or B1, because every later task
in this plan touches one of these trees.

**Target layout.** `apps/api` already has per-feature Nest modules, so only the two client trees move.

```
apps/web/src/
  app/                    shell, router, providers, error boundary   M14  Dev 2
  features/
    auth/                 login, app lock, device list               M1   Dev 2
    leads/                list, filters, saved views, capture        M4b  Dev 2
    pipeline/             kanban, Lead 360, timeline                 M4c  Dev 2
    home/                 Today, counts                              M5   Dev 3
    tasks/                task list, reminders                       M5   Dev 3
    inbox/                WhatsApp threads, composer                 M8c  Dev 2
    templates/            template manager, media                    M8b  Dev 3
    marketing/            AI copy, segments, suggestions             M10  Dev 2
    campaigns/            builder, approval, status                  M11  Dev 3
    reports/              report screens                             M9   Dev 3
    admin/                users, stages, sources, import/export      M6   Dev 3
  sync/                   Dexie adapter, engine wiring, status UX    M3   Dev 1
  i18n/                   locale bundles, key extraction             M15  Dev 1
  ui/                     tokens, primitives (contract: see below)   M14  Dev 2

apps/mobile/src/
  app/                    navigation, providers                      M14  Dev 2
  features/{auth,leads,tasks,inbox}/                                 as web
  sync/                   SQLite adapter, background sync            M3   Dev 1
  notifications/          local + push registration                  M12  Dev 1
```

**CODEOWNERS draft.** Replace the placeholders with the three GitHub handles; last match wins in CODEOWNERS, so the
order below matters.

```
# .github/CODEOWNERS — module owner is a required reviewer on their own folders
# Dev 1 platform/sync/release · Dev 2 clients/leads/AI · Dev 3 domain server/comms/reporting

*                               DEV1-HANDLE

# shared contracts — contract PR, both other devs review within one working day
/packages/shared/               DEV1-HANDLE DEV2-HANDLE DEV3-HANDLE
/packages/sync/                 DEV1-HANDLE
/docs/openapi.yaml              DEV1-HANDLE DEV2-HANDLE DEV3-HANDLE
/apps/api/src/db/migrations/    DEV1-HANDLE

# API
/apps/api/src/auth/             DEV2-HANDLE
/apps/api/src/sync/             DEV1-HANDLE
/apps/api/src/leads/            DEV3-HANDLE
/apps/api/src/tasks/            DEV3-HANDLE
/apps/api/src/admin/            DEV3-HANDLE
/apps/api/src/reports/          DEV3-HANDLE
/apps/api/src/whatsapp/         DEV3-HANDLE
/apps/api/src/campaigns/        DEV3-HANDLE
/apps/api/src/marketing/        DEV2-HANDLE

# web
/apps/web/src/app/              DEV2-HANDLE
/apps/web/src/ui/               DEV2-HANDLE
/apps/web/src/sync/             DEV1-HANDLE
/apps/web/src/i18n/             DEV1-HANDLE
/apps/web/src/features/         DEV2-HANDLE
/apps/web/src/features/home/    DEV3-HANDLE
/apps/web/src/features/tasks/   DEV3-HANDLE
/apps/web/src/features/templates/  DEV3-HANDLE
/apps/web/src/features/campaigns/  DEV3-HANDLE
/apps/web/src/features/reports/    DEV3-HANDLE
/apps/web/src/features/admin/      DEV3-HANDLE

# mobile and desktop
/apps/mobile/src/features/      DEV2-HANDLE
/apps/mobile/src/sync/          DEV1-HANDLE
/apps/mobile/src/notifications/ DEV1-HANDLE
/apps/desktop/                  DEV1-HANDLE
/.github/                       DEV1-HANDLE
```

**Rules that make the layout hold.**

1. A feature folder imports from `app/`, `ui/`, `sync/`, `i18n/` and `@simplecrm/shared` — never from another
   `features/*` folder. Cross-feature needs go through a shared primitive or the sync layer, which is a
   contract PR. Enforce with an ESLint `no-restricted-imports` rule in B31's own PR, so the first violation
   fails CI rather than review.
2. `ui/` is Dev 2's but behaves like a contract: a change to an existing primitive needs one other reviewer,
   a new primitive does not.
3. Route registration is the one shared file. `app/routes.tsx` holds one lazy import per feature; adding a
   route is a one-line diff and Dev 2 reviews it.

**Done when** three developers each open a PR touching three different `features/*` folders, CI passes on all
three, each PR has exactly one required reviewer, and none of the three diffs overlaps a line with another.
Estimate 2 d (Dev 2, S1) — 1 d web, 0.5 d mobile, 0.5 d the lint rule and CODEOWNERS.

---

# 11 · Status

For the running state of the branches, how to run and check everything, and who picks up what next, see [07-handover.md](07-handover.md).

## S1 — `s1/foundation` (PR #1)

| Task | Owner | What landed |
|---|---|---|
| **B31** | Dev 2 | `apps/web/src/App.tsx` (236 lines) and `apps/mobile/App.tsx` (101 lines) split into `app/`, `features/*`, `sync/`, `ui/`, `i18n/`. `.github/CODEOWNERS` maps folder → owner (placeholders to swap for real handles). `scripts/check-boundaries.mjs` fails CI on a cross-feature import or a raw colour outside the tokens, and runs as `npm run lint`. |
| **B1** | Dev 2 | `apps/web/src/ui/tokens.css` (colour, spacing, type, radii, focus) + a rewritten stylesheet with no literal colours, AA-contrast text pairs, visible focus rings, a skip link, reduced-motion support, and a focus-trapping `Modal`. `apps/mobile/src/ui/theme.ts` carries the same values for React Native. |
| **B2** | Dev 2 | Shell with react-router: `app/routes.tsx` is one lazy import per feature, permission-filtered for both the nav and the route guard; ⌘/Ctrl+K palette over screens, actions and lead search; bottom tabs under 768 px; search and the open lead live in the URL, which is what keeps features from importing each other. |
| **A1** | Dev 1 | CI runs boundaries → typecheck → unit → build → migrate → seed → backfill → the black-box suite against a Postgres 16 service container, and fails if the API does not come up. Verified locally against real Postgres: 40/40 checks pass, and a deliberate RBAC change (giving `viewer` `lead:create`) turns it red. |
| **A2** | Dev 1 | `apps/api/src/common/env.ts`: one zod schema for every variable, listing *all* problems at boot. Production refuses example secrets and missing WhatsApp config; `AI_PROVIDER=none` is now a real provider so CI needs no API key. A test fails if any `process.env.X` in the source is missing from the schema. `.env.example` rewritten with what each value is and how to generate it. |
| **A3** | Dev 1 | `docs/openapi.yaml` (18 paths, error shapes, security) served at `/docs`, `/docs/openapi.json`, `/docs/openapi.yaml` — rendered server-side, no CDN. A test fails if a controller route is missing from the spec, if the spec names a route no controller declares, or if an operation has no summary or no 4xx. |
| **C12** | Dev 1 | `apps/mobile` has a lockfile and its own CI job; it typechecks against the shared packages, so a breaking `@simplecrm/shared` change can no longer ship green. |
| **A12** | Dev 3 | `lead_stage_history`: written by the server inside the same transaction as the stage change, with actor and timestamp; pull-only (a client push is rejected `forbidden`); follows the lead on reassign, so the new owner pulls it and the old one gets a scope-delete. Backfilled for existing leads, with change-log rows so clients actually receive them. |
| **A14** | Dev 3 | Phones stored E.164 using the tenant's `defaultRegion`; WhatsApp matches the whole number instead of the last ten digits. `npm run db:backfill:phones` normalises existing rows, is idempotent, and leaves unparseable numbers alone rather than destroying them. |

**Not done in S1, and why**

- **C13 (WhatsApp connect)** — the `/v1/whatsapp/connect` endpoint and envelope-encrypted token storage already exist and are now in the contract. Embedded Signup, token rotation and **Meta business verification** need a Meta app, a business account and ops credentials. File the verification now: it is the long pole in M8a.
- **A1's `test:e2e` is not idempotent.** It passes on a fresh database and fails on a second run against the same one, because it creates rows and asserts exact counts. Fine in CI, a trap locally: reset the database between runs, or give the suite a teardown (worth a ticket in S2).
- **CODEOWNERS is inert** until the three handles replace the placeholders and "Require review from Code Owners" is switched on for the default branch.

## S2 — on `s2/stages-dedupe-teams`

| Task | Owner | What landed |
|---|---|---|
| **A16** | Dev 3 | Tenant settings are a contract, not an enum: `packages/shared/src/tenant-settings.ts` (stages, won/lost, sources, tags, lost reasons, currency, timezone, dialling region, working hours, AI quota) with `resolveTenantSettings` — a corrupt field falls back on its own instead of discarding the workspace — and `validateSettingsPatch`. `GET/PATCH /v1/tenant/settings`, 30 s per-process cache, audited writes. A stage is now checked against the tenant's list on every push, so `"Site visit"` works with no deploy; removing a stage that still has leads is refused and the refusal names it. `OPEN_STAGES` and `DEFAULT_STAGES` are deprecated; web and mobile render the workspace's own stages, with the last known copy cached for a cold offline start. |
| **A13** | Dev 3 | `POST /v1/leads/dedupe-check` — exact phone (E.164), case-insensitive email, and name+company together. A candidate the actor may not read is still reported, with its details masked, so two reps cannot silently duplicate each other's work. `POST /v1/leads/{id}/merge` fills only the target's empty fields, unions tags, moves notes, messages, tasks and stage history, tombstones the duplicate and writes an audit row. The web lead form shows the warning while the rep types (part of B6, brought forward because A13 made it cheap; the rest of B6 is still open). |
| **A15** | Dev 3 | RFC 4180 CSV in `apps/api/src/common/csv.ts` (5 unit tests). `POST /v1/leads/import` is a **dry run by default**: a per-row report of create / skip / error, duplicates inside the file and already in the workspace, phones normalised, stages checked against the workspace, 5000-row cap. `GET /v1/leads/export` is permission-gated by `export:read` scope and always audited. |
| **A7** | Dev 1 | The recursive team-hierarchy query moved out of the request path into `TeamsService` with a 30 s TTL cache, invalidated when a user is created — a manager sees a new report's leads immediately, not a cache lifetime later. |
| **A29** | Dev 1 | Two new suites. A **role × endpoint matrix**: 20 routes × 5 roles, written out by hand so a change to `PERMISSIONS` has to be made twice, on purpose, and printed as a table in the CI log. An **RLS suite** (`npm run test:rls`) that connects as `crm_app` and runs deliberately buggy queries — no `where tenant_id` anywhere — proving Postgres holds the line: cross-tenant reads, updates, deletes, tenant reassignment and smuggled inserts all come back empty or rejected, and a transaction with no `app.tenant_id` sees nothing at all. |
| **C1** | Dev 2 | Mobile shell: `app/routes.ts` is the registry (the mobile twin of the web's `routes.tsx`, and the only mobile file that imports more than one feature), `app/Shell.tsx` owns permission-filtered bottom tabs, the offline banner and the open-lead state. Four screens — Today, Leads (search, capture, lead sheet with tenant stages), Tasks (tick off offline), You (sync state, workspace, sign out). 44 pt touch targets, tokens only, no navigation dependency: the app has four tabs and no deep links until C9. |
| **C11** | Dev 2 | `apps/mobile/eas.json` with development / preview / production profiles (channels, API URL per profile, APK for testers, app-bundle for the store, `autoIncrement` against remote versions) and a `submit` profile for the Play internal track. `app.json` filled in: scheme, runtime version policy, permissions, icon, adaptive icon and splash drawn from the same tokens. CI runs `expo config` so a malformed config or missing asset fails there, not on a build machine. |

**Two defects the role matrix found, both fixed in this branch**

1. `DELETE /v1/records/leads/{id}` on a row the server has never seen answered **200 applied to every role**, viewer included. The delete-of-a-missing-row shortcut sat above the permission check.
2. A caller with no write permission at all was told whether their payload parsed before being told they could not write.

Both come from the same ordering: `applyMutation` now runs a **role-level gate** — may this role write this kind of row at all — before the idempotency insert, validation or any row lookup, and keeps the row-level `canOnRow` check where it was.

**Also changed, deliberately**

- **A merge needs `lead:update` on both rows, not `lead:delete` on the duplicate.** Only the owner has `lead:delete`, so the original rule left the people who actually create duplicates — sales execs — unable to clean up after themselves. Nothing is destroyed by a merge: the duplicate keeps its row and points at the survivor.
- The e2e suite **prints its own check count** (110 on a fresh database, plus 18 RLS checks), so no CI label or README can go stale again.

**Not done in S2, and why**

- **EAS builds have never run.** `eas.json` is configuration; a build needs an Expo account and project id, an Apple distribution certificate and a Play service-account key. Those are credentials, and they belong to whoever owns the developer accounts. `apps/mobile/README.md` says exactly which commands they run once.
- **The admin screen for settings does not exist yet** (B18 owns it). Stages are changed with a `PATCH`, which is fine for the team and not fine for a customer.
- **`test:e2e` is still not idempotent** — the S1 note stands. It now creates more rows than before, so reset the database between runs.
- **The mobile shell has no deep links** (C9) and no lead detail beyond the sheet (C4).

## S3 (part) — on `s3/visibility-pagination-comms`

Three of the sprint's eight tasks. The rest of S3 — A9, C2, C16, C18, C20 — is unstarted and described
in [07-handover.md](07-handover.md) §6, with the schema it needs already in migration `0003`.

| Task | Owner | What landed |
|---|---|---|
| **A8** | Dev 1 | A note or a message is now visible through the **lead it hangs off**, not through the person who wrote or sent it. `SyncEntityDef` carries a `visibility` descriptor (`{parentTable, parentColumn, via}`); push, pull and the REST list all resolve the parent's owner through it, and children follow a lead when it is reassigned — the new owner receives them, the old owner gets a scope-delete. Migration `0003` re-logs every existing note and message against its lead's owner, so clients re-evaluate what they are holding. The manager who rings a rep's client no longer writes into a note only they can see. |
| **A19** | Dev 1 | `MIN_SYNC_PROTOCOL` beside `SYNC_PROTOCOL`. Pull enforces the floor that push already enforced, and the 426 body carries `{error, yours, current, minimum, message}` so a client can say *which* version it needs. `protocol` on pull is optional: an older build keeps working until the floor moves. The client stops syncing on a 426 and surfaces an `upgrade` status instead of retrying forever; local edits stay in the outbox and go up after the update. |
| **A30** | Dev 1 | `GET /v1/records/:entity` is a keyset page — `{items, nextCursor, hasMore}` — with filter, sort, search, owner scoping and `updatedSince`, over **allow-listed columns only**: nothing from the query string reaches SQL as an identifier, and an unknown key is ignored rather than refused. Keyset rather than `offset`, because the lead list pages through tens of thousands of rows while they are being edited. |

**A defect the new paging checks found, fixed here**

The cursor was built from the JavaScript `Date` of the last row, which holds **milliseconds**, while
`updated_at` holds **microseconds**. The next page therefore resumed just *before* the row it should
have resumed after, and every row inside that microsecond was skipped — 12 of 15 rows survived a walk
in pages of two. The cursor is now the value as Postgres itself prints it (`::text`), so a page resumes
exactly where the last one ended. Seeded rows share a timestamp, which is why a 15-row demo workspace
was enough to catch it; a production list would have dropped rows quietly.

**Verified**

Migration `0003` applied to a fresh database; `npm run test:e2e` → **ALL PASSED (132 checks)**, 22 of
them new, plus the 18 RLS checks. The contract in `docs/openapi.yaml` now describes the page envelope,
the 426 body, the `protocol` query parameter, `wipe`, and `reason: scope` on a change.

**Not done**

- **A9, C2, C16, C18, C20** — the rest of the sprint. Migration `0003` already carries their schema
  (lifecycle columns, `user_tokens`, `wa_consent`, `assignment_state`), and the assignment rules are
  in the tenant-settings contract, but no endpoint or service uses them yet.
- **No client renders the `upgrade` state** the sync engine can now reach (B4, Dev 1).
- **`change_log` grows by one row per note and message** when a lead is reassigned. Fine at demo size;
  A22 (compaction) should land before a tenant with real volume runs this.

## S3 (part 2) — A6 and A11, on `Dev1/a6-a11-audit-masking`

PR [#4](https://github.com/dhanashreee194/daily_dost/pull/4) (merged) and
PR [#5](https://github.com/dhanashreee194/daily_dost/pull/5) (open). A6 was S3's and A11 was S6's;
both are Dev 1's, and A11 came forward because the audit work had already opened the question of
what a viewer is allowed to see.

| Task | Owner | What landed |
|---|---|---|
| **A6** | Dev 1 | `GET /v1/admin/audit` — an owner-only keyset page (`{items, nextCursor, hasMore}`) over the log, with the cursor carrying the timestamp as Postgres prints it, the same shape A30 settled on. Coverage is the other half: a lead **delete** and a **reassignment** are written in `applyMutation`, where sync and REST both pass, so one insert covers every route in; a **permission change** is written by the new `PATCH /v1/admin/users/:id/role`; `user.create` records the role it granted. Migration `0005` revokes `update, delete, truncate` on `audit_log` from `crm_app`, so the log is append-only for the application and a retention change (A17) is a migration. |
| **A11** | Dev 1 | Phone and email come back as `[phone]` / `[email]` for a viewer on every read path — sync pull, the records list, a single-lead read — masked centrally in `rowToSync` rather than per endpoint, with the actor threaded through. |

**What the code review of #4 changed**

Eight findings; the two that blocked merge landed before it merged, the rest are in #5.

- **The duplicate check was an enumeration oracle.** `POST /v1/leads/dedupe-check` was gated on
  `lead:read`, which a viewer holds at `all` scope, and it answers "does this phone exist?" with the
  lead's name, company, owner and stage. Masking the phone in the reply hides nothing from a caller
  who supplied the number — this is the mapping A11 exists to remove, and it was verified against a
  running API. The route now needs `lead:create`. Nobody loses the warning: it is a step in creating
  a lead, and both clients already gate the entry points on that permission.
- **The audit log was rewritable by the API's own role**, because `0001` granted `update, delete` on
  every table in the schema — the RLS suite's own teardown was deleting audit rows through it, which
  is how we know. `0005` revokes them, and the suite now proves the property instead: append
  succeeds, rewrite and delete are refused, each behind its own savepoint so a refusal cannot be
  mistaken for the next probe failing.
- **Masking had no way to take effect.** It is applied as rows leave the server, and pull is driven
  by `change_log`, so a role change re-sent nothing: a demoted rep kept every lead's real phone
  number in their local database indefinitely, and a promoted one would have kept seeing `[phone]`
  until each lead changed. A role change now sets the A9 wipe flag for that user, and pull clears it
  as it hands it over — only an active user reaches pull, so leaving it set would have wiped them on
  every pull forever.
- **Metadata was dropping the keys an auditor needs.** Whole keys were removed by name, and a login
  row's only metadata is its device id, so every login came back `{}`. Secrets are still dropped;
  identifiers are kept and free text is still redacted.

**A defect the review did not find, caught while verifying the fixes**

`redact` masks anything phone-shaped — a digit, then eight or more digits, dashes, dots, spaces or
brackets, then a digit — and a UUID's hyphens count, so it matched **a quarter of all ids**:

```
f1dc8909-959d-4aca-ac72-782084c7af2c  ->  f1dc8909-959d-4aca-ac[phone]c7af2c
```

The audit page exists to say which row and which user, and it was destroying one id in four,
including the `lead.merge` and `lead.import` rows that predate this work. It showed up as a
one-in-four flake in the new reassignment check, which is the only reason it was found at all. An id
now passes through whole and only the rest is redacted. `redact` itself is unchanged: in a log line a
mangled id is untidy, here it destroyed the record — but anyone reusing it on an identifier should
know (see [07-handover.md](07-handover.md) §9).

**Verified**

Three consecutive runs against a freshly migrated and seeded database: **ALL PASSED (158 checks)**
and **21 RLS checks**, with lint, typecheck, mobile typecheck, 48 unit tests and the build clean. CI
green on both jobs for #4 and #5.

**Not done**

- **No UI reads any of this.** The audit viewer and the user/role screens are B18 (Dev 3, S8); the
  APIs behind them exist.
- **No client acts on the wipe a role change triggers** — C8 (Dev 1, S6) is where the mobile and
  desktop sides land. The server's half is done and the e2e suite walks it.
- **The index on `audit_log` is built `concurrently`**, which needed `migrate.ts` to honour
  `-- migrate:no-transaction` on a file's first line. Such a migration must be safe to re-run: a
  failed concurrent build leaves an invalid index, and the statement uses `if not exists`.

## S3 (part) — A9 on `Dev2/a9-c2-a10-auth-and-devices`

| Task | Owner | What landed |
|---|---|---|
| **A9** | Dev 2 | `POST /v1/admin/users` without a password creates an **invited** user and mails a link; `/{id}/invite` resends (only the newest link works); `/{id}/deactivate` (`{ wipe }`) and `/{id}/reactivate`. Public `POST /v1/auth/invite/accept` (sets the password and signs in), `/password/forgot` (always 202, same body, mail sent in the background, 5/min) and `/password/reset` (ends every session). Tokens are `<tenantId>.<id>.<secret>`, SHA-256 only, constant-time compare, single use, 7 days / 1 hour, in `user_tokens`. `common/mailer.ts`: a `log` transport (with `MAILER_OUTBOX_DIR`, the e2e suite reads links from it) and an `http` transport behind `MAILER_*`; production refuses `log`. Migration `0006` lets `password_hash` be null. You cannot deactivate yourself or the last active owner. The list shows `active` / `invited` / `deactivated`, last sign-in and any pending wipe. |

**What the wipe needed that the handover did not say**

The pull already answered `wipe: true`, but a deactivated user never reached it: the guard refused them first,
and once their access token expired the refresh answered "reuse detected" (deactivation had revoked it) and
said nothing about wiping. Now the guard lets a deactivated user with a pending wipe reach `GET /v1/sync/pull`
and **only** that route, with no team scope, and both the guard's 401 and the refresh 401 carry
`{ error: 'user_disabled', wipe }` — so a phone that was offline for a week still wipes when it comes back.
The web client signs out and deletes its database on either signal.

**Verified** — CI on the branch: typecheck, 28 unit tests (4 new for the mailer, 1 for the env rules), build, and
`npm run test:e2e` → **ALL PASSED (170 checks)**, 38 of them new, plus the 18 RLS checks. The contract gains 5
operations and an `AdminUser` schema, and the role column's enum is corrected to the real role names.

**Not done**

- **No screens yet.** The web app has no invite-accept or reset page at `/#/invite` and `/#/reset` (the links
  point there), and no admin users screen (B18). Until then the flow is exercised through the API.
- **A deactivated user's leads keep their owner.** Reassigning them is a separate admin action.
- **The HTTP mail transport has not met a real provider** — it needs a relay URL and token from ops.

## S3 (part) — C2 on `Dev2/a9-c2-a10-auth-and-devices`

| Task | Owner | What landed |
|---|---|---|
| **C2** | Dev 2 | `apps/mobile/src/app/session.ts`: `getToken()` ported from the web — refresh 60 s before expiry, one refresh in flight, the rotated refresh token written to SecureStore **before** the new access token is used, session ended on 401. The access token is held in memory only. `offlineSessionDays` from the login response becomes `offlineUntil`; past it the app shows "Connect to continue" until a refresh succeeds. App lock (`app/lock.ts`, `features/auth/LockScreen.tsx`): `expo-local-authentication` with the phone's passcode as fallback, or an app PIN chosen right after sign-in on a phone with no screen lock; state in SecureStore so a force-quit comes back locked; background re-lock delay on the You tab (immediately / 1 / 5 / 15 min, default 1). Five wrong PINs sign out and clear the data. A9's wipe, from the pull or a refresh 401, signs out and deletes the SQLite file. |

**Also fixed** — the You tab said signing out clears the phone's copy; it did not. Sign-out now deletes the database.
A session the server merely refused (after a password reset, say) keeps it, so unsynced work survives.

**Verified** — CI's mobile job typechecks the app against the shared packages and resolves the Expo config with
the new plugin. **Not run on a device or emulator**: the lock, biometrics and the SQLite delete need a real
phone, which this work did not have.

**Not done**

- **`apps/mobile/package-lock.json` does not list `expo-local-authentication`.** It could not be regenerated
  without registry access; CI's `npm ci || npm install` fallback covers it. Run `npm run mobile:install` and
  commit the lockfile.
- **C3 (SQLCipher)** is still open: the database is deleted on wipe but not encrypted at rest.
- **The app PIN is kept in SecureStore as typed**, not hashed: the Keystore/Keychain encrypts it, and hashing a
  4–8 digit PIN adds little. Revisit if it ever leaves SecureStore.

## S3 (part) — A10 on `Dev2/a9-c2-a10-auth-and-devices`

| Task | Owner | What landed |
|---|---|---|
| **A10** | Dev 2 | Migration `0007`: `devices`, one row per user + device, under RLS. Login, refresh and invite accept register the device and restart its offline window; when two online sign-ins are further apart than `offlineSessionDays`, the time past the window is kept as the device's lapse. A push refuses each change whose HLC wall time falls in that lapse (`rejected` / `offline_expired`, a new reason in `@simplecrm/shared`). `GET /v1/devices` (own; `?userId=` or `?all=1` with `user:manage`) and `POST /v1/devices/{id}/revoke` (own, or anyone's with `user:manage`): the device's refresh tokens are revoked and its next refresh and push answer 401 `device_revoked`, while the user's other devices keep their sessions. A password sign-in admits a revoked device again. |

**Verified** — CI: 5 new unit tests for the window rules (`devices.logic.ts`), and the black-box suite at
**ALL PASSED (192 checks)**, 22 new. The lapse is proven end to end: the suite moves a device's last online
sign-in back 20 days through the app's own RLS-bound role, refreshes, and pushes three changes — made inside
the window, after it lapsed, and after signing in again — and only the middle one is refused. The RLS suite
now also covers `user_tokens` and `devices`.

**Not done**

- **No screens.** There is no device list on the web or mobile yet; it belongs with the admin screens (B18)
  and the You tab.
- **A revoked device's access token still works for up to 15 minutes** for reads: the access token does not
  name its device. Pushes are refused at once.
- **Clients do not yet explain `offline_expired`**: the change is dropped from the outbox like any rejection.
  B3 adds the countdown and the explanation.

## S3 (part) — B3 on `Dev2/b3-web-session-hardening` (on top of A9 + C2 + A10)

| Task | Owner | What landed |
|---|---|---|
| **B3** | Dev 2 | **Offline countdown:** in the last 3 days of the offline window, while the app can't reach the server, a banner says how long is left. **Expired window:** the web app used to drop the session on reload, landing the person on a blank sign-in with their unsynced work out of sight. Now it keeps the session; the sync engine refuses new writes (`canWrite` → `WriteBlocked`, in `@simplecrm/sync`, so mobile can use it too), and a banner explains why, how many changes are kept, and that reaching the server clears it — a refresh is an online sign-in (A10). **Forced re-auth:** when the server ends the session (401 on refresh), the app returns to sign-in with a note, and the person's local database is kept, so their changes go up after they sign in again. **Rejections** are now explained in words, including A10's `offline_expired`. |

**Token storage review (web)**

| What | Where | Why |
|---|---|---|
| Access token (15 min) | memory only | It authorises every request. Not in localStorage, so it is not readable by anything that reads storage, and a reload just refreshes. **Changed in B3**: it used to be stored. |
| Refresh token (30 days) | localStorage | It has to survive a reload and a week offline. Single-use with reuse detection (a stolen copy, once used, ends the family), revocable per device (A10), ended by deactivation and password reset (A9). |
| Device id | localStorage | Not a secret; names the device to the registry. |

The remaining risk is script injection (XSS): a script running in the page can read localStorage. The fix is
to move the refresh token to an `HttpOnly; Secure; SameSite=Strict` cookie scoped to `/v1/auth/refresh`, which
needs the web app and the API on the same site plus a CSRF check — a deployment decision, so it is left as a
follow-up rather than done here. Until then the defence is a strict Content-Security-Policy (no inline scripts),
which A25 (security pass) should add.

**Verified** — a new unit test proves a refused write changes nothing and queues nothing, and that writes
resume when allowed; web and mobile typecheck in CI. **Not clicked through in a browser.**

## S3 (part) — B5 on `Dev2/b5-lead-list` (from main; independent of the auth PRs)

| Task | Owner | What landed |
|---|---|---|
| **B5** | Dev 2 | The lead list gets search (the shell's box now also matches phone, email and tags), filters by stage, temperature, source, tags (a lead must carry all chosen), owner and a date range on *added* or *changed*, six sorts (stage follows the tenant's pipeline order, not the alphabet), and saved views per person. The query lives in the URL, so a reload, a bookmark or a shared link shows the same list; a bare Leads URL restores the last query used. Rows are virtualised (`ui/VirtualList.tsx`, fixed row height, overscan): only the rows in view are in the DOM. Everything runs on the device's own copy, so it works offline. The rules are plain data and pure functions in `@simplecrm/shared` (`lead-query.ts`) so the mobile list (C4) can use the same ones. |

**Dates without columns** — client rows carry no `created_at` / `updated_at`; the field clocks do. The earliest
clock is when the row was first written, the latest when it last changed (`rowTimes`).

**Verified** — 10 unit tests on the query (filters, search, both date fields, all sorts, URL round-trip,
malformed URLs, and 50,000 leads filtered and sorted inside the test's budget); web typecheck and build in CI.
**Not measured in a browser**: "60 fps at 50 k" is B28's to measure and record. Owner names appear only for
people who can manage users (it is the only user list the API offers); everyone else filters by "Me" or "Anyone".

## S3 (part) — B9 and B28 on `Dev2/b9-b28-won-lost-and-speed` (on top of B5)

| Task | Owner | What landed |
|---|---|---|
| **B9** | Dev 2 | A lead enters the workspace's lost stage only with a reason. The rule is `missingLostReason` in `@simplecrm/shared` (`won-lost.ts`), and `applyMutation` refuses a change that breaks it, so sync, REST and import all obey it — the acceptance test's "on any client path". It is judged only when a change moves a lead into the lost stage or touches its reason, so leads lost before the rule stay editable. Web: `LostReasonDialog` on the board and in the drawer (six common reasons, one tap; anything else typed); before this, both screens sent `"Not specified"`. Mobile: the same reasons inline in the lead sheet. The drawer shows a lost lead's reason. |
| **B28** | Dev 2 | CI now enforces a **bundle budget** (`scripts/check-bundle.mjs`) and a **50,000-lead query budget** (`scripts/bench-leads.mjs`). Dexie gets a version 2 with an `[entity+parent]` index (parent = `leadId`, back-filled on upgrade): the lead drawer's notes and messages are one index lookup instead of reading every note on the device. |

**Measured in CI (B28), recorded here**

| What | Measured | Budget |
|---|---|---|
| Entry chunk (gzip) | 108.8 kB | 130 kB |
| Largest screen chunk (lead list, gzip) | 3.9 kB | 25 kB |
| All JavaScript (gzip) | 115.8 kB | 200 kB |
| CSS (gzip) | 2.9 kB | 10 kB |
| 50k leads, no filter, newest first | 52.4 ms | 100 ms |
| 50k leads, search "company 4" | 13.4 ms | 100 ms |
| 50k leads, stage + temp + source, by value | 1.1 ms | 100 ms |
| 50k leads, tag + owner + date range | 3.5 ms | 100 ms |
| 50k leads, sort by stage | 12.8 ms | 100 ms |

Medians of 7 runs on a GitHub Actions runner. Rendering is bounded by B5's virtualised list: the DOM holds the
rows in view, about 20, at any count. **Not measured: frame rate while scrolling in a real browser** — that
needs Playwright (A27); the budget scripts are where it would plug in.

**Verified** — 4 unit tests for the lost rule, 9 black-box checks (create straight into Lost, blank reason,
wiping a reason, editing an old lost lead, reopening), web and mobile typecheck: CI **ALL PASSED (173 checks)**.

## S3 (part) — B7, B8 and B10 on `Dev2/b7-b8-b10-board-lead360-import` (on top of B9 + B28)

| Task | Owner | What landed |
|---|---|---|
| **B7** | Dev 2 | Pipeline cards drag between the workspace's own stage columns (HTML5 drag-and-drop; the per-card select stays as the keyboard path). A move is a local write, so it is instant and holds offline until the next sync. Both paths go through `planStageMove` (shared): real stages only, only with `lead:update`, and the lost stage asks for B9's reason. |
| **B8** | Dev 2 | The lead drawer is rebuilt as Lead 360: stage and temperature, one-tap actions (call, WhatsApp, email, log a call, add note, add task, mark won, mark lost), an editable next action that can become a task, score, WhatsApp reply, details, and one timeline of notes, calls, WhatsApp, stage changes and tasks. `buildTimeline` (shared) orders it by **event time** — a row's first write, a message's `createdAt`, a stage change's `at`, the clock of a task's `done` — never by when it reached the device; it reads through B28's index. |
| **B10** | Dev 2 | An import wizard over A15's endpoint: choose a CSV (5 MB checked before upload), map columns with a first guess from real-world headers (`guessImportMapping`), see the dry-run report row by row, then import. **Export** downloads the scoped, audited CSV. The API's import field list now comes from shared, so the wizard and the server cannot drift. |

**Verified** — 10 unit tests (timeline ordering against sync order, ties, deletes; every move rule; header guessing;
CSV preview with quotes, CRLF and a BOM). CI: **ALL PASSED (173 checks)**; bundle entry 112.0 kB of 130.

**Not done**

- **XLSX.** There is no spreadsheet parser in the web bundle and none could be added here; the wizard asks for
  "Save As → CSV". Adding SheetJS would cost about 100 kB gzip — over B28's budget unless loaded only by the wizard.
- **The 5,000-row acceptance file** has not been run through the wizard in a browser; the server side of that path
  is A15's and is covered by its own checks.
- **Import's `valueMinor` column is taken as minor units** (A15 behaviour), so the wizard labels it "in paise /
  cents". A "rupees" option belongs in A15.
- **Not clicked through in a browser.**
