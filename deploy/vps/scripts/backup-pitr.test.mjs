import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const vpsDir = join(import.meta.dirname, '..');
const composePath = join(vpsDir, 'compose.yml');
const envExamplePath = join(vpsDir, '.env.example');
const backupScript = join(vpsDir, 'scripts', 'backup-postgres.sh');
const drillScript = join(vpsDir, 'scripts', 'restore-pitr-drill.sh');
const runbookPath = join(vpsDir, 'BACKUP-RUNBOOK.md');

test('compose.yml enables PostgreSQL 16 WAL archiving and scheduled base backups', () => {
  const compose = readFileSync(composePath, 'utf8');
  assert.match(compose, /wal_level=replica/);
  assert.match(compose, /archive_mode=on/);
  assert.match(compose, /archive_timeout=\$\{PG_ARCHIVE_TIMEOUT_SECONDS:-300\}/);
  assert.match(compose, /archive_command=test ! -f \/var\/lib\/postgresql\/wal_archive\/%f && cp %p \/var\/lib\/postgresql\/wal_archive\/%f\.tmp && mv/);
  assert.match(compose, /\n\s{2}db-backup:\n/);
  assert.match(compose, /pg_basebackup -D/);
  assert.match(compose, /pg_archivecleanup -d \/var\/lib\/postgresql\/wal_archive/);
  assert.match(compose, /\n\s{2}postgres_wal_archive:\n/);
  assert.match(compose, /\n\s{2}postgres_backups:\n/);
});

test('.env.example documents backup retention and archive timeout variables', () => {
  const envExample = readFileSync(envExamplePath, 'utf8');
  assert.match(envExample, /^BACKUP_RETENTION_DAYS=14$/m);
  assert.match(envExample, /^BACKUP_INTERVAL_SECONDS=86400$/m);
  assert.match(envExample, /^BACKUP_MIN_KEEP=2$/m);
  assert.match(envExample, /^PG_ARCHIVE_TIMEOUT_SECONDS=300$/m);
});

test('backup and restore drill scripts pass bash syntax checks', () => {
  execFileSync('bash', ['-n', backupScript], { stdio: 'pipe' });
  execFileSync('bash', ['-n', drillScript], { stdio: 'pipe' });
});

test('backup-postgres.sh dry-run succeeds without touching production data', () => {
  const out = execFileSync('bash', [backupScript, '--dry-run'], { encoding: 'utf8' });
  assert.match(out, /\[dry-run\] Would run pg_basebackup/);
});

test('restore-pitr-drill.sh dry-run defaults to 20 minutes back and isolates volumes read-only', () => {
  const out = execFileSync('bash', [drillScript, '--dry-run'], { encoding: 'utf8' });
  assert.match(out, /\[dry-run\] Target recovery time : \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\+00/);
  assert.match(out, /production postgres_data untouched/);
  assert.match(out, /read-only \(:ro\)/);
});

test('restore-pitr-drill.sh rejects invalid timestamps and non-numeric --minutes-back', () => {
  assert.throws(
    () => execFileSync('bash', [drillScript, '--dry-run', '--target-time', 'not-a-timestamp'], { stdio: 'pipe' }),
    /Command failed/,
  );
  assert.throws(
    () => execFileSync('bash', [drillScript, '--dry-run', '--minutes-back', 'abc'], { stdio: 'pipe' }),
    /Command failed/,
  );
});

test('BACKUP-RUNBOOK.md documents 20-minute drill and production cutover', () => {
  const runbook = readFileSync(runbookPath, 'utf8');
  assert.match(runbook, /--minutes-back 20/);
  assert.match(runbook, /Emergency production PITR cutover/);
});
