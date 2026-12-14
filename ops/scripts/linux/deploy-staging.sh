#!/usr/bin/env bash
set -euo pipefail

# Reproducible deployment script for the dedicated Ubuntu staging server.
# Never runs `docker compose down -v` and never prints .env secrets.

COMPOSE_FILES=(-f docker-compose.yml -f docker-compose.prod.yml)

if [[ ! -f ".env" ]]; then
  echo "ERROR: .env is missing. Run ops/scripts/linux/init-staging-env.sh --domain <STAGING_DOMAIN> first." >&2
  exit 1
fi

BRANCH="$(git branch --show-current)"
if [[ "$BRANCH" != "main" ]]; then
  echo "WARNING: Deploying from branch '$BRANCH' (expected 'main' for stable staging)." >&2
fi

if [[ -n "$(git status --short)" ]]; then
  echo "ERROR: Working tree is not clean. Commit or clean tracked changes before deploying." >&2
  exit 1
fi

set -a
# shellcheck disable=SC1091
source .env
set +a

if [[ "${ENVIRONMENT:-}" != "production" ]]; then
  echo "ERROR: ENVIRONMENT must be 'production' in .env." >&2
  exit 1
fi

if [[ -z "${SA_CHAT_DOMAIN:-}" ]]; then
  echo "ERROR: SA_CHAT_DOMAIN must be set in .env." >&2
  exit 1
fi

echo "[1/6] Validating production Compose configuration..."
docker compose "${COMPOSE_FILES[@]}" config -q

echo "[2/6] Building images..."
docker compose "${COMPOSE_FILES[@]}" build

echo "[3/6] Starting PostgreSQL and Redis..."
docker compose "${COMPOSE_FILES[@]}" up -d postgres matrix-postgres redis

echo "[4/6] Running Alembic migrations..."
docker compose "${COMPOSE_FILES[@]}" run --rm migrate

echo "[5/6] Starting full SA Chat staging stack..."
docker compose "${COMPOSE_FILES[@]}" up -d

echo "[6/6] Verifying internal health and external HTTPS..."
docker compose "${COMPOSE_FILES[@]}" ps
docker compose "${COMPOSE_FILES[@]}" exec -T api python -c \
  "import urllib.request; print('API_HEALTH=' + urllib.request.urlopen('http://127.0.0.1:8000/health/ready').read().decode())"
docker compose "${COMPOSE_FILES[@]}" exec -T synapse curl -fSs http://localhost:8008/_matrix/client/versions >/dev/null
curl -fsSI "https://${SA_CHAT_DOMAIN}/" | grep -iE "^(HTTP/|strict-transport-security:)"

echo "Staging deployment verified on https://${SA_CHAT_DOMAIN}/"
