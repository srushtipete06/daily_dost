# 03 · Offline-first sync design

Goal: the app is fully usable with no internet; when online, devices converge without data loss, duplicates, or permission leaks.

## 1. Principles
1. **Local DB is the source the UI reads.** The network is a background concern.
2. **Client-generated IDs** (UUIDv7) → records can be created offline without collisions.
3. **Mutations, not state, are pushed** (small, idempotent, replayable).
4. **Per-field last-writer-wins** using a **Hybrid Logical Clock (HLC)**. Two people editing different fields of one lead both win; same field → later HLC wins (deterministic on every device).
5. **Soft deletes (tombstones)** so deletes propagate.
6. **Server is the authority** for permissions, validation and ordering (`server_seq`).
7. **Scope-aware pull**: the server only sends rows the user may see (RBAC).

## 2. Data on every synced row
| Column | Purpose |
|---|---|
| `id` uuid | client-generated |
| `tenant_id` | isolation |
| `field_clocks` jsonb | `{ "stage": "<hlc>", "value": "<hlc>" ... }` last write per field |
| `deleted_at` | tombstone |
| `updated_at` | display only (never used for merging) |

HLC string: `<13-digit wall ms>-<4-digit counter>-<nodeId>`; lexicographic comparison = causal-ish ordering; tolerant of clock skew (a device with a wrong clock cannot "win forever" because the HLC advances from the max seen).

The pull cursor is `change_log.seq` (a database-wide bigserial); rows themselves carry no sequence column.
Writes for a tenant acquire a transaction-scoped advisory lock before changing sync rows, and the
change-log trigger allocates the sequence only after acquiring that same lock. This prevents a
transaction from committing a lower tenant cursor after a client has advanced past it.
The lock is acquired before synced-row updates in the API to avoid a compaction/read deadlock;
it serializes a tenant's sync writes, so transactions holding it should remain short.

## 3. Protocol

### Push `POST /v1/sync/push`
```json
{ "protocol": 1, "deviceId": "d_123",
  "mutations": [
    { "id": "m_01J..", "entity": "leads", "rowId": "…", "op": "upsert",
      "patch": { "stage": "Proposal", "note": "…" }, "hlc": "0001764…-0000-d_123" },
    { "id": "m_01K..", "entity": "tasks", "rowId": "…", "op": "delete", "hlc": "…" } ] }
```
Server, per mutation, in one transaction:
1. Skip if `mutation.id` already in `applied_mutations` (idempotency) → return `applied`.
2. Check permission (`lead:update:own` etc.) against the **current** row owner. Denied → `rejected` with reason (client reverts the optimistic change and shows a notice).
3. Validate `patch` against the entity whitelist + zod schema (`packages/shared`).
4. Merge: for each field, if `hlc > field_clocks[field]` write value and clock. Otherwise ignore (loser).
5. Insert a `change_log` row `(seq, entity, row_id, tenant_id)`; row gets `server_seq`.
Response: `{ results: [{id, status: applied|duplicate|rejected, reason?}], serverTime }`.

### Pull `GET /v1/sync/pull?cursor=<seq>&limit=500`
Returns changes with `seq > cursor` for rows **visible to this user**:
```json
{ "changes": [ {"entity":"leads","row": {…full row incl. field_clocks…}, "deleted": false} ],
  "nextCursor": 1845, "hasMore": false }
```
Visibility transitions: if a lead moves from user A to B, the server emits for A a `deleted:true, reason:"scope"` change (local removal, not a real delete) and for B the row. Implemented by writing a change_log entry that carries `visible_to_before/after` owner ids.

The client also sends its stable `deviceId`. If its cursor is below the tenant's
`compacted_through_seq`, the API responds with HTTP 410 and
`{ "error":"resync_required", "baseCursor":<seq>, "resyncId":"<uuid>" }`.
The client clears cached synced rows, keeps its HLC/device identity and unsent outbox, then
rebuilds from `baseCursor` through the normal paged pull. Pending edits are overlaid on pulled rows.
An operator-requested resync is scoped by tenant, user, and device and is acknowledged only when
that device starts from the advertised baseline cursor.
Legacy clients that do not send a device ID receive the existing HTTP 426 upgrade response
instead of an unhandled 410; they must update before a compacted cursor can be recovered.

### Change-log compaction and maintenance

Migration `0010_change_log_compaction.sql` adds the RLS-protected tenant cursor floor and
per-device resync requests. Compaction takes the tenant write barrier and allocates a sequence
fence after all earlier tenant writes have committed. Every prior device cursor is below that
fence; compaction removes that tenant's log rows through the fence and appends a current-state
baseline above it. Baselines include tombstoned rows and use the current parent-lead owner for notes and
messages, so a device rebuilding cannot regain stale ownership. `applied_mutations` is not touched.
Partitioning is not enabled; it requires benchmark evidence.

Manual commands (provisional operational interface; scheduling, retention interval, and
operator authorization/UX still require product and operations decisions):

```sh
npm run db:compact-change-log -w @simplecrm/api -- <tenant-uuid> --confirm-tenant=<tenant-uuid>
npm run db:resync-device -w @simplecrm/api -- <tenant-uuid> <user-uuid> <device-id>
```

They use `DATABASE_URL` with a non-superuser role subject to tenant RLS. Compaction is explicit;
no retention period or automatic schedule is currently defined. To run the reproducible
10-million-row benchmark, use a dedicated local database whose name contains `a22`, apply
migrations through 0010, then set `A22_BENCH_DATABASE_URL` and run
`npm run db:benchmark-change-log -w @simplecrm/api`. Benchmark work is rolled back; sequence
gaps are expected. Database integration tests use `A22_TEST_DATABASE_URL` against a migrated,
non-superuser test database.

### Client engine (`packages/sync`)
```
mutate(entity,id,patch) → apply locally (merge with own clocks) → append to outbox → schedule sync
sync():  push outbox in order (batches of 100) → on applied remove from outbox
         pull until !hasMore → merge rows (field-wise by HLC; preserve any still-pending local mutations on top)
```
Pending local edits are re-applied over pulled rows, so a pull never "un-does" something the user typed offline.

Initial pulls persist an `initialSyncInProgress` marker and the numeric cursor after each atomic page
application. A restarted client resumes from that cursor and reports per-attempt page/change counts,
cursor, and whether the run resumed; the pull API does not provide a total for percentage progress.
Explicit remote wipes securely clear local rows, outbox, and sync metadata before reporting the wiped state.

## 4. Conflicts and edge cases
The sync engine includes each edited field's observed base clock in the mutation. The server records
a conflict only when the current server clock has advanced beyond that observed clock (or the client
observed no clock) and the values differ. Matching clocks mean the edit was based on the latest
version and is an ordinary sequential edit; a base clock ahead of the server is not a conflict.
Clients that omit base clocks remain compatible, but their writes do not produce conflict records
because the server cannot establish whether the value was stale. Values written before A21 did not
retain per-field authorship, so their losing actor is reported as null rather than guessed.

| Case | Behaviour |
|---|---|
| Same field edited from a stale base on 2 devices | Higher HLC wins; the losing value, actor, HLC and server timestamp are kept in conflict history |
| Stage moved to Won on A, Lost on B | LWW decides; accepted transitions are appended to stage history and a stale-base loser is kept in conflict history; conflict inbox UI is deferred |
| Edit to a row deleted elsewhere | Delete wins unless edit HLC > delete HLC and tenant setting `undelete_on_edit` (default off) |
| Lead reassigned while rep edits offline | On push, permission check fails for old owner → `rejected: scope`; client drops the edit and shows notice; edit is stored in activity as a note draft so nothing is silently lost |
| Duplicate phone from two offline devices | Both create rows (different ids); server flags `duplicate_of` candidates; user merges (FR-LEAD-07) |
| Device clock wrong (years ahead) | HLC `receive` clamps drift: server rejects mutation HLCs more than 24 h ahead of server time (`rejected: clock`) and returns `serverTime`; client resets its clock base and retries |
| Large initial sync | Paged by cursor 0; progress UI; indexes created after bulk load |
| Schema change | `protocol` + `schemaVersion` negotiated; old clients get 426 with upgrade prompt; additive migrations only (expand/contract) |
| Token expired offline | Local usage continues until offline-session limit; sync resumes after silent refresh or re-login |
| Remote wipe | a deactivated user gets `401 user disabled` on the next call; the client treats that as a wipe signal and deletes its local DB (`/sync/pull` can also return `{wipe:true}`) |

## 5. Online-only features inside an offline app
- **WhatsApp send**: create local `messages` row `status=queued` (synced entity). Worker sends when it arrives on the server (if the device was offline, it arrives on reconnect). Webhook updates status → pull → UI ticks.
- **AI**: request queue with "will run when online"; rules-based scoring has an offline fallback.
- **Reports**: computed locally for the user's scope; the "team" report needs server.

## 6. Storage adapters
```ts
interface StorageAdapter {
  getRow(entity, id): Promise<Row | undefined>
  putRows(entity, rows: Row[]): Promise<void>
  listRows(entity, filter?): Promise<Row[]>
  outbox: { push(m), peek(n), remove(ids), count() }
  meta: { get(key), set(key, value) }   // cursor, deviceId, hlc
}
```
Implementations: `DexieAdapter` (web, desktop), `SqliteAdapter` (mobile). Contract tests in `packages/sync` run against any adapter.

## 7. Why not CRDTs / PouchDB / realtime-BaaS
CRM rows are small records with mostly one editor at a time; field-level LWW gives the needed behaviour with far less complexity and storage overhead, keeps server-authoritative RBAC (CouchDB/PouchDB replicate whole databases or need per-user DBs), and runs on plain Postgres.

## 8. Testing strategy
- Property tests: random interleavings of mutations on 3 simulated devices → all converge to identical state.
- Airplane-mode e2e script on desktop and mobile.
- Fault injection: kill during push, duplicate delivery, out-of-order delivery.

A23 runs the same 1,000 seeded scenarios against `MemoryAdapter` and the real Dexie adapter using
isolated fake IndexedDB databases. The current Node test setup cannot execute the real
`expo-sqlite` adapter: it requires Expo's native SQLite module and native runtime. Developer 3
must provide an Expo/native test job or another supported real-SQLite harness, then run this shared
property contract against three isolated `SqliteAdapter` databases. A mocked SQLite adapter does
not satisfy the A23 acceptance criterion.
