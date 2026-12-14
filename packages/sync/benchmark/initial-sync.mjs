import { DatabaseSync } from 'node:sqlite';
import {
  mkdirSync,
  mkdtempSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { cpus, freemem, hostname, platform, release, totalmem, arch } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import syncPackage from '../dist/index.js';

const { SyncEngine } = syncPackage;
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const args = process.argv.slice(2);

function option(name, fallback) {
  const index = args.indexOf(name);
  return index < 0 ? fallback : args[index + 1];
}

const rowCount = Number(option('--rows', '100000'));
const runs = Number(option('--runs', '1'));
const outputPath = option('--output', null);

if (!Number.isSafeInteger(rowCount) || rowCount < 1) throw new Error('--rows must be a positive safe integer');
if (!Number.isSafeInteger(runs) || runs < 1) throw new Error('--runs must be a positive integer');
if (Number(process.versions.node.split('.')[0]) < 22) {
  throw new Error('The benchmark requires Node.js 22+ with node:sqlite support');
}

class SQLiteBenchmarkAdapter {
  constructor(path) {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE rows (entity TEXT NOT NULL, id TEXT NOT NULL, json TEXT NOT NULL, PRIMARY KEY (entity, id));
      CREATE TABLE outbox (id TEXT PRIMARY KEY, json TEXT NOT NULL);
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    `);
    this.selectRow = this.db.prepare('SELECT json FROM rows WHERE entity=? AND id=?');
    this.insertRow = this.db.prepare('INSERT OR REPLACE INTO rows(entity,id,json) VALUES(?,?,?)');
    this.deleteRowStatement = this.db.prepare('DELETE FROM rows WHERE entity=? AND id=?');
    this.pageTransactionMs = [];
  }

  async getRow(entity, id) {
    const result = this.selectRow.get(entity, id);
    return result ? JSON.parse(result.json) : undefined;
  }

  async putRow(entity, row) {
    this.insertRow.run(entity, row.id, JSON.stringify(row));
  }

  async putRows(entity, rows) {
    await this.applyPageChanges(rows.map((row) => ({ entity, row })), []);
  }

  async applyPageChanges(upserts, deletions) {
    const started = performance.now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const { entity, id } of deletions) this.deleteRowStatement.run(entity, id);
      for (const { entity, row } of upserts) {
        this.insertRow.run(entity, row.id, JSON.stringify(row));
      }
      this.db.exec('COMMIT');
      this.pageTransactionMs.push(performance.now() - started);
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  async clearLocalData() {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.exec('DELETE FROM rows; DELETE FROM outbox; DELETE FROM meta; COMMIT;');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  async deleteRow(entity, id) {
    this.deleteRowStatement.run(entity, id);
  }

  async listRows(entity) {
    return this.db.prepare('SELECT json FROM rows WHERE entity=?').all(entity)
      .map(({ json }) => JSON.parse(json));
  }

  async outboxAdd(mutation) {
    this.db.prepare('INSERT OR REPLACE INTO outbox(id,json) VALUES(?,?)')
      .run(mutation.id, JSON.stringify(mutation));
  }

  async outboxAll() {
    return this.db.prepare('SELECT json FROM outbox ORDER BY id').all()
      .map(({ json }) => JSON.parse(json));
  }

  async outboxRemove(ids) {
    const remove = this.db.prepare('DELETE FROM outbox WHERE id=?');
    for (const id of ids) remove.run(id);
  }

  async metaGet(key) {
    return this.db.prepare('SELECT value FROM meta WHERE key=?').get(key)?.value;
  }

  async metaSet(key, value) {
    this.db.prepare('INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)').run(key, value);
  }

  countRows() {
    return Number(this.db.prepare('SELECT count(*) AS count FROM rows').get().count);
  }

  sqliteVersion() {
    return this.db.prepare('SELECT sqlite_version() AS version').get().version;
  }

  close() {
    this.db.close();
  }
}

const round = (value) => Math.round(value * 100) / 100;
function summarize(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const percentile = (fraction) => sorted[Math.max(0, Math.ceil(sorted.length * fraction) - 1)];
  return {
    min: round(sorted[0] ?? 0),
    median: round(percentile(0.5) ?? 0),
    p95: round(percentile(0.95) ?? 0),
    max: round(sorted.at(-1) ?? 0),
    mean: round(values.reduce((sum, value) => sum + value, 0) / (values.length || 1)),
  };
}

async function benchmark(pageSize, run) {
  const directory = mkdtempSync(join(repoRoot, '.a20-benchmark-'));
  const databasePath = join(directory, 'sync-benchmark.sqlite');
  const adapter = new SQLiteBenchmarkAdapter(databasePath);
  const pageProcessingMs = [];
  const requestedLimits = [];
  let pageBoundary;
  const transport = {
    async push() {
      return { results: [], serverTime: new Date().toISOString() };
    },
    async pull(cursor, limit) {
      requestedLimits.push(limit);
      if (limit !== pageSize) throw new Error(`Expected page size ${pageSize}, got ${limit}`);
      const end = Math.min(cursor + limit, rowCount);
      const changes = Array.from({ length: end - cursor }, (_, offset) => {
        const sequence = cursor + offset + 1;
        const clock = `${String(sequence).padStart(13, '0')}-0000-benchmark`;
        return {
          entity: 'leads',
          row: {
            id: `lead-${sequence}`,
            _clocks: { name: clock, email: clock, phone: clock, stage: clock },
            name: `Contact ${sequence}`,
            email: `contact-${sequence}@benchmark.example`,
            phone: `+1555${String(sequence).padStart(7, '0')}`,
            company: `Company ${sequence % 10000}`,
            stage: ['new', 'qualified', 'proposal', 'won'][sequence % 4],
            source: 'benchmark',
            value: sequence % 250000,
          },
          deleted: false,
        };
      });
      return { changes, nextCursor: end, hasMore: end < rowCount };
    },
  };
  const engine = new SyncEngine(adapter, transport, `benchmark-${run}-${pageSize}`, {
    onProgress(progress) {
      const now = performance.now();
      if (progress.state === 'started') pageBoundary = now;
      if (progress.state === 'page' && pageBoundary !== undefined) {
        pageProcessingMs.push(now - pageBoundary);
        pageBoundary = now;
      }
    },
  }, { pullPageSize: pageSize });

  try {
    const started = performance.now();
    await engine.sync();
    const durationMs = performance.now() - started;
    const storedRows = adapter.countRows();
    if (storedRows !== rowCount) {
      throw new Error(`Expected ${rowCount} stored rows, got ${storedRows}`);
    }
    const expectedPages = Math.ceil(rowCount / pageSize);
    if (pageProcessingMs.length !== expectedPages) {
      throw new Error(`Expected ${expectedPages} measured pages, got ${pageProcessingMs.length}`);
    }

    return {
      run,
      pageSize,
      requestedRows: rowCount,
      storedRows,
      pages: pageProcessingMs.length,
      durationMs: round(durationMs),
      rowsPerSecond: round((storedRows * 1000) / durationMs),
      pageProcessingMs: summarize(pageProcessingMs),
      sqliteTransactionMs: summarize(adapter.pageTransactionMs),
      requestedLimits: [...new Set(requestedLimits)],
      sqliteVersion: adapter.sqliteVersion(),
    };
  } finally {
    adapter.close();
    for (const suffix of ['', '-wal', '-shm']) rmSync(`${databasePath}${suffix}`, { force: true });
    rmdirSync(directory);
  }
}

const results = [];
for (let run = 1; run <= runs; run += 1) {
  for (const pageSize of [500, 1000]) {
    results.push(await benchmark(pageSize, run));
  }
}

const report = {
  benchmark: 'A20 initial sync through SyncEngine and transactional SQLite storage',
  generatedAt: new Date().toISOString(),
  machine: {
    hostname: hostname(),
    platform: `${platform()} ${release()}`,
    architecture: arch(),
    cpuModel: cpus()[0]?.model ?? 'unknown',
    logicalCpus: cpus().length,
    totalMemoryBytes: totalmem(),
    freeMemoryBytesAtEnd: freemem(),
    node: process.version,
    sqlite: results[0]?.sqliteVersion,
  },
  configuration: { rows: rowCount, runs, pageSizes: [500, 1000] },
  results,
};

const json = `${JSON.stringify(report, null, 2)}\n`;
if (outputPath) {
  const resolvedOutput = resolve(repoRoot, outputPath);
  mkdirSync(dirname(resolvedOutput), { recursive: true });
  writeFileSync(resolvedOutput, json);
  process.stdout.write(`Wrote benchmark JSON to ${resolvedOutput}\n`);
}
process.stdout.write(json);
