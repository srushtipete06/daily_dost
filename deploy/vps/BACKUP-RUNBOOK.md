# PostgreSQL Backup & PITR Runbook (A27 / NFR-REL-01)

## Architecture

`deploy/vps/compose.yml` configures PostgreSQL 16 continuous archiving and automated base backups:

- **`db` (`postgres:16`)**:
  - `wal_level=replica`, `archive_mode=on`, `archive_timeout=${PG_ARCHIVE_TIMEOUT_SECONDS:-300}` (caps RPO at ~5 minutes even when write traffic is quiet).
  - Atomic `archive_command` writes each completed WAL segment via `.tmp` + `mv` into the `postgres_wal_archive` volume (`/var/lib/postgresql/wal_archive`).
- **`db-backup` (`postgres:16`)**:
  - Runs `pg_basebackup -Ft -z -X fetch -c fast` every `BACKUP_INTERVAL_SECONDS` (default `86400` s / daily) into `postgres_backups` (`/backups/base/<UTC_TIMESTAMP>`).
  - Verifies `gzip -t base.tar.gz` and `backup_manifest` presence before promoting the snapshot directory out of `.tmp-*`.
  - Prunes snapshots older than `BACKUP_RETENTION_DAYS` (default `14`, target `7–30` days), always keeping at least `BACKUP_MIN_KEEP` (default `2`) snapshots, then runs `pg_archivecleanup` against WAL segments strictly older than the oldest retained snapshot's `backup_label`.

> **Important (off-site durability):** `postgres_backups` and `postgres_wal_archive` live on the VPS host. For disaster recovery against full VPS/disk loss, mirror `/var/lib/docker/volumes/...` (or invoke `backup-postgres.sh` with `OFFSITE_SYNC_CMD`) to external object storage (S3/R2/B2) using external credentials stored outside Git.

## Starting backups & manual snapshots

Start the database and backup scheduler together:

```sh
cd /opt/simplecrm
docker compose --env-file .env -f compose.yml up -d db db-backup
```

Trigger an immediate verified snapshot on demand (safe while production is running):

```sh
./deploy/vps/scripts/backup-postgres.sh
```

Dry-run check:

```sh
./deploy/vps/scripts/backup-postgres.sh --dry-run
```

## Non-destructive PITR restore drill (20 minutes back)

Run quarterly (and before major migrations). The drill uses an **isolated temporary Docker volume and container**, mounts `postgres_wal_archive` **read-only (`:ro`)**, never touches `postgres_data` or the running `db` container, and cleans up after itself:

```sh
./deploy/vps/scripts/restore-pitr-drill.sh --minutes-back 20
```

To test a specific UTC timestamp or base snapshot:

```sh
./deploy/vps/scripts/restore-pitr-drill.sh \
  --target-time "2026-12-18 14:00:00+00" \
  --backup-id 20261218T000000Z
```

Expected verification output:
- `still_in_recovery = f` (promoted to read-write after replaying WAL up to `--target-time`)
- `has_crm_app_role = t`
- Non-zero `_migrations` count and expected row counts across `tenants`, `users`, `leads`, `change_log`, `audit_log`.

## Emergency production PITR cutover (destructive — incident use only)

1. Stop writers immediately (`api` and `db-backup`):
   ```sh
   docker compose --env-file .env -f compose.yml stop api db-backup
   ```
2. Preserve the broken `postgres_data` directory/volume for forensics before making any changes.
3. Restore the chosen base backup + WAL up to the desired pre-incident `recovery_target_time` into a **new** staging volume and verify row counts as in the drill above.
4. Confirm `recovery.signal` is gone (promoted) and `archive_mode=on` is active on the restored volume, swap it into `postgres_data` (or point `db` to it), start `db`, verify `migrate` / `crm_app` role, and start `api` + `web`.
