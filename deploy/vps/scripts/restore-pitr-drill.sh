#!/usr/bin/env bash
set -euo pipefail

# A27 · Non-destructive PostgreSQL Point-in-Time Recovery (PITR) restore drill.
# Restores into an isolated ephemeral Docker volume & container with the WAL archive
# mounted read-only (:ro). Never modifies production db or postgres_data.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEPLOY_DIR="${DEPLOY_DIR:-$(cd "${SCRIPT_DIR}/.." && pwd)}"
COMPOSE_FILE="${COMPOSE_FILE:-${DEPLOY_DIR}/compose.yml}"
ENV_FILE="${ENV_FILE:-${DEPLOY_DIR}/.env}"

TARGET_TIME=""
BACKUP_ID=""
MINUTES_BACK=20
DRY_RUN=0

usage() {
  cat <<'EOF'
Usage: restore-pitr-drill.sh [options]

Safely verifies PostgreSQL PITR by restoring a base backup + archived WALs into
an isolated ephemeral container (no production volumes or ports touched).

Options:
  --target-time <UTC>  Target recovery timestamp (e.g. "2026-12-18 14:00:00+00")
  --minutes-back <N>   Restore to N minutes before now UTC (default: 20)
  --backup-id <ID>     Specific base backup directory name under /backups/base
  --dry-run            Validate arguments and print drill plan without running Docker
  -h, --help           Show this help message
EOF
}

compute_minutes_back_utc() {
  local mins="$1"
  if date -u -d "-${mins} minutes" "+%Y-%m-%d %H:%M:%S+00" >/dev/null 2>&1; then
    date -u -d "-${mins} minutes" "+%Y-%m-%d %H:%M:%S+00"
  else
    date -u -v-"${mins}M" "+%Y-%m-%d %H:%M:%S+00"
  fi
}

validate_timestamp() {
  local ts="$1"
  if [[ ! "$ts" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}[T\ ][0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]+)?(Z|[+-][0-9]{2}(:[0-9]{2})?)?$ ]]; then
    echo "Invalid --target-time format: '$ts'. Expected UTC timestamp such as '2026-12-18 14:00:00+00'." >&2
    exit 2
  fi
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --target-time)
      TARGET_TIME="${2:-}"
      shift 2
      ;;
    --minutes-back)
      MINUTES_BACK="${2:-}"
      shift 2
      ;;
    --backup-id)
      BACKUP_ID="${2:-}"
      shift 2
      ;;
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

if [[ ! "$MINUTES_BACK" =~ ^[0-9]+$ ]]; then
  echo "--minutes-back must be a non-negative integer, got: '$MINUTES_BACK'" >&2
  exit 2
fi

if [[ -z "$TARGET_TIME" ]]; then
  TARGET_TIME="$(compute_minutes_back_utc "$MINUTES_BACK")"
fi
validate_timestamp "$TARGET_TIME"

if [[ -n "$BACKUP_ID" && ! "$BACKUP_ID" =~ ^[A-Za-z0-9._-]+$ ]]; then
  echo "Invalid --backup-id: '$BACKUP_ID'" >&2
  exit 2
fi

if [[ ! -f "$COMPOSE_FILE" ]]; then
  echo "Missing compose file: $COMPOSE_FILE" >&2
  exit 1
fi

DRILL_ID="pitr-drill-$$-$(date -u +%Y%m%d%H%M%S)"
DRILL_VOLUME="simplecrm_${DRILL_ID}_data"
DRILL_CONTAINER="simplecrm-${DRILL_ID}"

if [[ "$DRY_RUN" -eq 1 ]]; then
  echo "[dry-run] Target recovery time : ${TARGET_TIME}"
  echo "[dry-run] Base backup selected : ${BACKUP_ID:-<latest eligible <= target time>}"
  echo "[dry-run] Isolated volume      : ${DRILL_VOLUME} (production postgres_data untouched)"
  echo "[dry-run] WAL mount mode       : read-only (:ro)"
  echo "[dry-run] Isolated container   : ${DRILL_CONTAINER}"
  exit 0
fi

if [[ ! -f "$ENV_FILE" ]]; then
  echo "Missing env file: $ENV_FILE" >&2
  exit 1
fi

set -a
# shellcheck disable=SC1090
source "$ENV_FILE"
set +a

: "${POSTGRES_DB:?POSTGRES_DB must be set in $ENV_FILE}"
: "${POSTGRES_USER:?POSTGRES_USER must be set in $ENV_FILE}"
: "${POSTGRES_PASSWORD:?POSTGRES_PASSWORD must be set in $ENV_FILE}"

compose_cmd=(docker compose --env-file "$ENV_FILE" -f "$COMPOSE_FILE")
project_name="$("${compose_cmd[@]}" config --format json 2>/dev/null | node -e "const d = JSON.parse(require('fs').readFileSync(0,'utf8')); process.stdout.write(d.name || 'vps');" 2>/dev/null || basename "$DEPLOY_DIR")"
backups_volume="${project_name}_postgres_backups"
wal_volume="${project_name}_postgres_wal_archive"

cleanup() {
  docker rm -f "$DRILL_CONTAINER" >/dev/null 2>&1 || true
  docker volume rm -f "$DRILL_VOLUME" >/dev/null 2>&1 || true
}
trap cleanup EXIT

echo "[drill] Creating isolated recovery volume ${DRILL_VOLUME} (production data untouched)"
docker volume create "$DRILL_VOLUME" >/dev/null

echo "[drill] Preparing PITR data directory for target time: ${TARGET_TIME}"
docker run --rm \
  -v "${backups_volume}:/backups:ro" \
  -v "${wal_volume}:/wal_archive:ro" \
  -v "${DRILL_VOLUME}:/restore_data" \
  -e "BACKUP_ID=${BACKUP_ID}" \
  -e "TARGET_TIME=${TARGET_TIME}" \
  postgres:16 \
  sh -ec '
    if [ -n "$BACKUP_ID" ]; then
      backup_dir="/backups/base/${BACKUP_ID}"
    else
      target_compact="$(printf "%s" "$TARGET_TIME" | sed -E "s/[^0-9]//g" | cut -c1-14)"
      backup_dir=""
      for d in $(find /backups/base -mindepth 1 -maxdepth 1 -type d ! -name ".*" | sort); do
        bname="$(basename "$d" | sed -E "s/[^0-9]//g" | cut -c1-14)"
        if [ -n "$bname" ] && [ "$bname" -le "$target_compact" ]; then
          backup_dir="$d"
        fi
      done
      if [ -z "$backup_dir" ]; then
        backup_dir="$(find /backups/base -mindepth 1 -maxdepth 1 -type d ! -name ".*" | sort | head -n 1)"
      fi
    fi

    if [ -z "$backup_dir" ] || [ ! -f "${backup_dir}/base.tar.gz" ]; then
      echo "No eligible base backup found in /backups/base" >&2
      exit 1
    fi

    echo "[drill] Extracting ${backup_dir}/base.tar.gz"
    tar -xzf "${backup_dir}/base.tar.gz" -C /restore_data
    if [ -f "${backup_dir}/pg_wal.tar.gz" ]; then
      mkdir -p /restore_data/pg_wal
      tar -xzf "${backup_dir}/pg_wal.tar.gz" -C /restore_data/pg_wal
    fi

    touch /restore_data/recovery.signal
    cat >> /restore_data/postgresql.auto.conf <<EOC
restore_command = '\''cp /wal_archive/%f %p'\''
recovery_target_time = '\''${TARGET_TIME}'\''
recovery_target_action = '\''promote'\''
archive_mode = off
EOC
    chown -R 999:999 /restore_data
    chmod 700 /restore_data
  '

echo "[drill] Starting isolated PostgreSQL 16 recovery instance ${DRILL_CONTAINER}"
docker run -d \
  --name "$DRILL_CONTAINER" \
  -v "${DRILL_VOLUME}:/var/lib/postgresql/data" \
  -v "${wal_volume}:/wal_archive:ro" \
  -e "POSTGRES_USER=${POSTGRES_USER}" \
  -e "POSTGRES_PASSWORD=${POSTGRES_PASSWORD}" \
  -e "POSTGRES_DB=${POSTGRES_DB}" \
  postgres:16 >/dev/null

echo "[drill] Waiting for WAL replay and promotion to read-write..."
for _ in $(seq 1 60); do
  if docker exec "$DRILL_CONTAINER" pg_isready -U "$POSTGRES_USER" -d "$POSTGRES_DB" >/dev/null 2>&1; then
    in_rec="$(docker exec "$DRILL_CONTAINER" psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -tAc "SELECT pg_is_in_recovery();" 2>/dev/null || echo "t")"
    if [[ "$in_rec" == "f" ]]; then
      break
    fi
  fi
  sleep 2
done

in_rec="$(docker exec "$DRILL_CONTAINER" psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -tAc "SELECT pg_is_in_recovery();")"
if [[ "$in_rec" != "f" ]]; then
  echo "[drill] Recovery did not promote in time. Container logs:" >&2
  docker logs "$DRILL_CONTAINER" >&2 || true
  exit 1
fi

echo "[drill] Running read-only verification checks against recovered database"
docker exec "$DRILL_CONTAINER" psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1 -c "
SELECT
  now() AT TIME ZONE 'UTC' AS verified_at_utc,
  pg_is_in_recovery() AS still_in_recovery,
  EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'crm_app') AS has_crm_app_role;
SELECT count(*) AS applied_migrations FROM _migrations;
SELECT
  (SELECT count(*) FROM tenants) AS tenants,
  (SELECT count(*) FROM users) AS users,
  (SELECT count(*) FROM leads) AS leads,
  (SELECT count(*) FROM change_log) AS change_log,
  (SELECT count(*) FROM audit_log) AS audit_log;
"

echo "[drill] SUCCESS: Isolated PITR restore to '${TARGET_TIME}' promoted and verified cleanly."
