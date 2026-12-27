#!/usr/bin/env bash
set -euo pipefail

# SA Chat backup, SHA-256 manifest, optional off-site rsync, and isolated PostgreSQL restore drill.
# Requires EXPLICIT target project selection so legacy `sachat` and production `sachat-prod` never collide.
#
# Usage:
#   PROJECT_NAME=sachat-prod bash ops/scripts/linux/backup-and-monitor.sh ./backups/sachat-prod [offsite_dest]
#   PROJECT_NAME=sachat      bash ops/scripts/linux/backup-and-monitor.sh ./backups/sachat      [offsite_dest]

PROJECT_NAME="${PROJECT_NAME:-}"
if [[ -z "$PROJECT_NAME" ]]; then
  echo "ERROR: PROJECT_NAME must be explicitly set to 'sachat-prod' or 'sachat'." >&2
  exit 1
fi

case "$PROJECT_NAME" in
  sachat-prod)
    BACKUP_ROOT="${1:-./backups/sachat-prod}"
    COMPOSE_FILES=(-p sachat-prod --env-file .env.prod -f docker-compose.prod.yml)
    VOL_PREFIX="sachat_prod"
    if [[ -f .env.prod ]]; then
      _env_user="$(grep -E '^[[:space:]]*SYNAPSE_DB_USER=' .env.prod | tail -n1 | cut -d= -f2- | tr -d '"' | tr -d "'" | xargs || true)"
      _env_name="$(grep -E '^[[:space:]]*SYNAPSE_DB_NAME=' .env.prod | tail -n1 | cut -d= -f2- | tr -d '"' | tr -d "'" | xargs || true)"
    fi
    SYNAPSE_DB_USER="${SYNAPSE_DB_USER:-${_env_user:-synapse_prod}}"
    SYNAPSE_DB_NAME="${SYNAPSE_DB_NAME:-${_env_name:-synapse_prod}}"
    IS_PROD=1
    ;;
  sachat)
    BACKUP_ROOT="${1:-./backups/sachat}"
    COMPOSE_FILES=(-p sachat -f docker-compose.yml -f docker-compose.dev.yml)
    VOL_PREFIX="sachat"
    SYNAPSE_DB_USER="synapse"
    SYNAPSE_DB_NAME="synapse"
    IS_PROD=0
    ;;
  *)
    echo "ERROR: Unsupported PROJECT_NAME='${PROJECT_NAME}'. Expected 'sachat-prod' or 'sachat'." >&2
    exit 1
    ;;
esac

OFFSITE_DEST="${2:-}"
DISK_WARN_PCT="${DISK_WARN_PCT:-80}"

mkdir -p "$BACKUP_ROOT"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
DEST="${BACKUP_ROOT}/${STAMP}"
mkdir -p "$DEST"
chmod 700 "$DEST"

echo "[1/5] Checking disk utilization (project=${PROJECT_NAME})..."
USED_PCT="$(df -P "$BACKUP_ROOT" | awk 'NR==2 {gsub("%",""); print $5}')"
if [[ "${USED_PCT:-0}" -ge "$DISK_WARN_PCT" ]]; then
  echo "ALERT: Disk usage at ${USED_PCT}% (threshold ${DISK_WARN_PCT}%)" >&2
else
  echo "Disk usage OK (${USED_PCT}%)."
fi

echo "[2/5] Checking Synapse health..."
docker compose "${COMPOSE_FILES[@]}" exec -T synapse curl -fSs http://127.0.0.1:8008/health >/dev/null
echo "Synapse health OK."

echo "[3/5] Dumping PostgreSQL databases and durable volumes..."
docker compose "${COMPOSE_FILES[@]}" exec -T matrix-postgres pg_dump -U "$SYNAPSE_DB_USER" -d "$SYNAPSE_DB_NAME" -Fc > "${DEST}/synapse.pgdump"
docker run --rm -v "${VOL_PREFIX}_synapse_data:/src:ro" -v "$(cd "$DEST" && pwd):/dst" alpine:3.20 \
  tar -czf /dst/synapse_data.tar.gz -C /src .
docker run --rm -v "${VOL_PREFIX}_sygnal_data:/src:ro" -v "$(cd "$DEST" && pwd):/dst" alpine:3.20 \
  tar -czf /dst/sygnal_data.tar.gz -C /src .
docker run --rm -v "${VOL_PREFIX}_sygnal_public:/src:ro" -v "$(cd "$DEST" && pwd):/dst" alpine:3.20 \
  tar -czf /dst/sygnal_public.tar.gz -C /src .
docker run --rm -v "${VOL_PREFIX}_caddy_data:/src:ro" -v "$(cd "$DEST" && pwd):/dst" alpine:3.20 \
  tar -czf /dst/caddy_data.tar.gz -C /src .
docker run --rm -v "${VOL_PREFIX}_caddy_config:/src:ro" -v "$(cd "$DEST" && pwd):/dst" alpine:3.20 \
  tar -czf /dst/caddy_config.tar.gz -C /src .

ARTIFACTS=(synapse.pgdump synapse_data.tar.gz sygnal_data.tar.gz sygnal_public.tar.gz caddy_data.tar.gz caddy_config.tar.gz)
if [[ "$IS_PROD" -eq 0 ]]; then
  docker compose "${COMPOSE_FILES[@]}" exec -T postgres pg_dump -U sa_chat -d sa_chat -Fc > "${DEST}/sa_chat.pgdump"
  docker run --rm -v "${VOL_PREFIX}_sa_files:/src:ro" -v "$(cd "$DEST" && pwd):/dst" alpine:3.20 \
    tar -czf /dst/sa_files.tar.gz -C /src .
  ARTIFACTS+=(sa_chat.pgdump sa_files.tar.gz)
fi

echo "[4/5] Writing SHA-256 manifest, verifying archives, and running isolated restore drills..."
(cd "$DEST" && sha256sum "${ARTIFACTS[@]}" > SHA256SUMS)
(cd "$DEST" && sha256sum -c SHA256SUMS)
for archive in "${ARTIFACTS[@]}"; do
  if [[ "$archive" == *.tar.gz ]]; then
    tar -tzf "${DEST}/${archive}" >/dev/null
  fi
done

docker compose "${COMPOSE_FILES[@]}" exec -T matrix-postgres psql -U "$SYNAPSE_DB_USER" -d postgres -c "DROP DATABASE IF EXISTS synapse_restore_drill;" >/dev/null
docker compose "${COMPOSE_FILES[@]}" exec -T matrix-postgres psql -U "$SYNAPSE_DB_USER" -d postgres -c "CREATE DATABASE synapse_restore_drill;" >/dev/null
docker compose "${COMPOSE_FILES[@]}" exec -T matrix-postgres pg_restore -U "$SYNAPSE_DB_USER" -d synapse_restore_drill --no-owner --no-acl < "${DEST}/synapse.pgdump"
SYNAPSE_USERS="$(docker compose "${COMPOSE_FILES[@]}" exec -T matrix-postgres psql -U "$SYNAPSE_DB_USER" -d synapse_restore_drill -t -A -c 'SELECT count(*) FROM users;')"
docker compose "${COMPOSE_FILES[@]}" exec -T matrix-postgres psql -U "$SYNAPSE_DB_USER" -d postgres -c "DROP DATABASE synapse_restore_drill;" >/dev/null
echo "Synapse restore drill verified (users=${SYNAPSE_USERS})."

if [[ "$IS_PROD" -eq 0 ]]; then
  docker compose "${COMPOSE_FILES[@]}" exec -T postgres psql -U sa_chat -d postgres -c "DROP DATABASE IF EXISTS sa_chat_restore_drill;" >/dev/null
  docker compose "${COMPOSE_FILES[@]}" exec -T postgres psql -U sa_chat -d postgres -c "CREATE DATABASE sa_chat_restore_drill;" >/dev/null
  docker compose "${COMPOSE_FILES[@]}" exec -T postgres pg_restore -U sa_chat -d sa_chat_restore_drill --no-owner --no-acl < "${DEST}/sa_chat.pgdump"
  ALEMBIC_VER="$(docker compose "${COMPOSE_FILES[@]}" exec -T postgres psql -U sa_chat -d sa_chat_restore_drill -t -A -c 'SELECT version_num FROM alembic_version;')"
  docker compose "${COMPOSE_FILES[@]}" exec -T postgres psql -U sa_chat -d postgres -c "DROP DATABASE sa_chat_restore_drill;" >/dev/null
  echo "Legacy sa_chat restore drill verified (alembic_version=${ALEMBIC_VER})."
fi

if [[ -n "$OFFSITE_DEST" ]]; then
  echo "[5/5] Replicating backup to off-site destination..."
  rsync -az --chmod=D700,F600 "$DEST" "$OFFSITE_DEST"
else
  echo "[5/5] Off-site destination not provided; local backup saved at ${DEST}."
fi
