#!/usr/bin/env bash
set -euo pipefail

# Staging health monitoring, disk-space check, backup, SHA-256 manifest,
# optional off-site rsync, and isolated PostgreSQL restore verification.

BACKUP_ROOT="${1:-./backups}"
OFFSITE_DEST="${2:-}"
DISK_WARN_PCT="${DISK_WARN_PCT:-80}"
COMPOSE_FILES=(-f docker-compose.yml -f docker-compose.prod.yml)

mkdir -p "$BACKUP_ROOT"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
DEST="${BACKUP_ROOT}/${STAMP}"
mkdir -p "$DEST"
chmod 700 "$DEST"

echo "[1/5] Checking disk utilization..."
USED_PCT="$(df -P "$BACKUP_ROOT" | awk 'NR==2 {gsub("%",""); print $5}')"
if [[ "${USED_PCT:-0}" -ge "$DISK_WARN_PCT" ]]; then
  echo "ALERT: Disk usage at ${USED_PCT}% (threshold ${DISK_WARN_PCT}%)" >&2
else
  echo "Disk usage OK (${USED_PCT}%)."
fi

echo "[2/5] Checking API readiness..."
docker compose "${COMPOSE_FILES[@]}" exec -T api python -c \
  "import urllib.request; print(urllib.request.urlopen('http://127.0.0.1:8000/health/ready').read().decode())"

echo "[3/5] Dumping PostgreSQL databases and durable volumes..."
docker compose "${COMPOSE_FILES[@]}" exec -T postgres pg_dump -U sa_chat -d sa_chat -Fc > "${DEST}/sa_chat.pgdump"
docker compose "${COMPOSE_FILES[@]}" exec -T matrix-postgres pg_dump -U synapse -d synapse -Fc > "${DEST}/synapse.pgdump"

PROJECT_NAME="$(basename "$(pwd)" | tr '[:upper:]' '[:lower:]' | tr -cd 'a-z0-9_-')"
docker run --rm -v "${PROJECT_NAME}_synapse_data:/src:ro" -v "$(cd "$DEST" && pwd):/dst" alpine:3.20 \
  tar -czf /dst/synapse_data.tar.gz -C /src .
docker run --rm -v "${PROJECT_NAME}_sa_files:/src:ro" -v "$(cd "$DEST" && pwd):/dst" alpine:3.20 \
  tar -czf /dst/sa_files.tar.gz -C /src .

echo "[4/5] Writing SHA-256 manifest and running isolated restore drill..."
(cd "$DEST" && sha256sum sa_chat.pgdump synapse.pgdump synapse_data.tar.gz sa_files.tar.gz > SHA256SUMS)
(cd "$DEST" && sha256sum -c SHA256SUMS)

docker compose "${COMPOSE_FILES[@]}" exec -T postgres psql -U sa_chat -d postgres -c "DROP DATABASE IF EXISTS sa_chat_restore_drill;" >/dev/null
docker compose "${COMPOSE_FILES[@]}" exec -T postgres psql -U sa_chat -d postgres -c "CREATE DATABASE sa_chat_restore_drill;" >/dev/null
docker compose "${COMPOSE_FILES[@]}" exec -T postgres pg_restore -U sa_chat -d sa_chat_restore_drill --no-owner < "${DEST}/sa_chat.pgdump"
ALEMBIC_VER="$(docker compose "${COMPOSE_FILES[@]}" exec -T postgres psql -U sa_chat -d sa_chat_restore_drill -t -A -c 'SELECT version_num FROM alembic_version;')"
docker compose "${COMPOSE_FILES[@]}" exec -T postgres psql -U sa_chat -d postgres -c "DROP DATABASE sa_chat_restore_drill;" >/dev/null
echo "Restore drill verified (alembic_version=${ALEMBIC_VER})."

if [[ -n "$OFFSITE_DEST" ]]; then
  echo "[5/5] Replicating backup to off-site destination..."
  rsync -az --chmod=D700,F600 "$DEST" "$OFFSITE_DEST"
else
  echo "[5/5] Off-site destination not provided; local backup saved at ${DEST}."
fi
