#!/usr/bin/env bash
set -euo pipefail

# A27 · On-demand / cron PostgreSQL base backup + retention cleanup for deploy/vps/compose.yml.
# Never modifies or stops the production database volume (postgres_data).

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEPLOY_DIR="${DEPLOY_DIR:-$(cd "${SCRIPT_DIR}/.." && pwd)}"
COMPOSE_FILE="${COMPOSE_FILE:-${DEPLOY_DIR}/compose.yml}"
ENV_FILE="${ENV_FILE:-${DEPLOY_DIR}/.env}"
DRY_RUN=0

usage() {
  cat <<'EOF'
Usage: backup-postgres.sh [--dry-run]

Creates a verified pg_basebackup snapshot inside the db-backup volume, prunes
snapshots older than BACKUP_RETENTION_DAYS (keeping at least BACKUP_MIN_KEEP),
and prunes superseded WAL archive segments with pg_archivecleanup.

Environment overrides:
  DEPLOY_DIR      VPS deploy directory (default: parent of scripts/)
  COMPOSE_FILE    Path to compose.yml (default: $DEPLOY_DIR/compose.yml)
  ENV_FILE        Path to .env (default: $DEPLOY_DIR/.env)
  OFFSITE_SYNC_CMD Optional shell command run after backup verification to copy
                   backups/WAL off-site (e.g. rclone/aws s3 sync).
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if [[ ! -f "$COMPOSE_FILE" ]]; then
  echo "Missing compose file: $COMPOSE_FILE" >&2
  exit 1
fi

if [[ "$DRY_RUN" -eq 0 && ! -f "$ENV_FILE" ]]; then
  echo "Missing env file: $ENV_FILE" >&2
  exit 1
fi

compose_cmd=(docker compose --env-file "$ENV_FILE" -f "$COMPOSE_FILE")

if [[ "$DRY_RUN" -eq 1 ]]; then
  echo "[dry-run] Would run pg_basebackup + gzip/manifest verification + retention cleanup via: ${compose_cmd[*]} exec -T db-backup ..."
  if [[ -n "${OFFSITE_SYNC_CMD:-}" ]]; then
    echo "[dry-run] Would invoke OFFSITE_SYNC_CMD after verification."
  fi
  exit 0
fi

"${compose_cmd[@]}" exec -T db-backup sh -ec '
  mkdir -p /backups/base
  ts="$(date -u +%Y%m%dT%H%M%SZ)"
  tmp_dir="/backups/base/.tmp-${ts}"
  out_dir="/backups/base/${ts}"
  rm -rf "${tmp_dir}"
  mkdir -p "${tmp_dir}"

  echo "[backup] Starting pg_basebackup ${ts}"
  pg_basebackup -D "${tmp_dir}" -Ft -z -X fetch -c fast -l "simplecrm-${ts}"
  gzip -t "${tmp_dir}/base.tar.gz"
  test -f "${tmp_dir}/backup_manifest"
  printf "BACKUP_ID=%s\nCREATED_AT_UTC=%s\n" "${ts}" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "${tmp_dir}/metadata.env"
  mv "${tmp_dir}" "${out_dir}"
  echo "[backup] Verified snapshot stored at ${out_dir}"

  retention="${BACKUP_RETENTION_DAYS:-14}"
  min_keep="${BACKUP_MIN_KEEP:-2}"
  count="$(find /backups/base -mindepth 1 -maxdepth 1 -type d ! -name ".*" | wc -l | tr -d " ")"
  if [ "${count}" -gt "${min_keep}" ]; then
    for old in $(find /backups/base -mindepth 1 -maxdepth 1 -type d ! -name ".*" -mtime "+${retention}" | sort); do
      cur="$(find /backups/base -mindepth 1 -maxdepth 1 -type d ! -name ".*" | wc -l | tr -d " ")"
      if [ "${cur}" -le "${min_keep}" ]; then
        break
      fi
      echo "[backup] Pruning expired snapshot ${old}"
      rm -rf "${old}"
    done
  fi

  oldest_backup="$(find /backups/base -mindepth 1 -maxdepth 1 -type d ! -name ".*" | sort | head -n 1)"
  if [ -n "${oldest_backup}" ] && [ -f "${oldest_backup}/base.tar.gz" ]; then
    oldest_wal="$(tar -xzOf "${oldest_backup}/base.tar.gz" backup_label 2>/dev/null | sed -n "s/^START WAL LOCATION: .* (file \([^)]*\)).*/\1/p" | head -n 1 || true)"
    if [ -n "${oldest_wal}" ]; then
      pg_archivecleanup -d /var/lib/postgresql/wal_archive "${oldest_wal}" || true
    fi
  fi
'

if [[ -n "${OFFSITE_SYNC_CMD:-}" ]]; then
  echo "[backup] Running configured off-site sync hook"
  bash -c "$OFFSITE_SYNC_CMD"
fi
