# A20 Phase 4: Initial-sync benchmark

## Run it

From the repository root, with workspace dependencies installed:

```sh
npm run benchmark -w @simplecrm/sync
```

The default run syncs 100,000 rows for page sizes 500 and 1,000. To repeat each case
three times and save the raw JSON output:

```sh
npm run benchmark -w @simplecrm/sync -- --runs 3 --output docs/a20-phase4-results.json
```

`--rows N` can be used for a smaller smoke run. The script builds the shared and sync
packages first, writes each case to a temporary SQLite database, verifies the stored
row count, and removes its database files afterward. It requires Node.js 22.5 or later
for the built-in `node:sqlite` module; the runtime may print its experimental-feature
warning.

## Method

The benchmark runs the compiled `SyncEngine` and its actual pull-page merge and
`applyPageChanges` path. Its benchmark-only `StorageAdapter` uses a real SQLite database,
the same rows/outbox/meta schema, prepared statements, and a transaction for each page;
it is not a Map-backed storage benchmark. The synthetic in-process transport generates
page-sized responses and does not include HTTP or server/database latency. The SQLite
binding is Node's synchronous `node:sqlite`, not Expo SQLite's native async binding, so
these results measure the engine and transactional SQLite workload on this runtime, not
mobile-device performance.

Reported page processing time is measured from the beginning of a pull attempt through
the engine's page-completed progress event. It includes synthetic response generation,
engine merging, and SQLite writes. SQLite transaction time is reported separately.

## Recorded run

Captured from one run of 100,000 rows per page-size case on 2026-12-11.

- Machine: Apple M4, 10 logical CPUs, 16 GiB RAM, arm64, Darwin 24.6.0.
- Runtime: Node.js v24.12.0; SQLite 3.50.4.
- Runs per page size: 1.

**Page size 500**

- Verified rows: 100,000; pages: 200.
- Total sync duration: 915.80 ms.
- Throughput: 109,194.41 rows/second.
- Page processing time (min / median / p95 / max / mean): 2.93 / 3.31 / 18.03 / 34.84 / 4.58 ms.
- SQLite transaction time (min / median / p95 / max / mean): 1.54 / 1.81 / 16.56 / 33.41 / 3.02 ms.

**Page size 1,000**

- Verified rows: 100,000; pages: 100.
- Total sync duration: 812.33 ms.
- Throughput: 123,103.03 rows/second.
- Page processing time (min / median / p95 / max / mean): 5.87 / 6.36 / 21.92 / 23.54 / 8.12 ms.
- SQLite transaction time (min / median / p95 / max / mean): 3.11 / 3.42 / 19.03 / 19.72 / 5.22 ms.

These are single-run local measurements, not a performance guarantee. Use `--runs` on
the target machine to capture repeat results before comparing environments.
