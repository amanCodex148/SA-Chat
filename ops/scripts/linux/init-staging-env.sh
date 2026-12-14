#!/usr/bin/env bash
set -euo pipefail

# Generate a fresh, staging-only .env directly on the Ubuntu staging host.
# Never prints secrets and never reuses dev/local/prod credentials.

DOMAIN=""
FORCE="false"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --domain)
      DOMAIN="${2:-}"
      shift 2
      ;;
    --force)
      FORCE="true"
      shift
      ;;
    *)
      echo "Usage: $0 --domain <STAGING_DOMAIN> [--force]" >&2
      exit 2
      ;;
  esac
done

if [[ -z "$DOMAIN" || "$DOMAIN" == *"example.com"* || "$DOMAIN" == *"<"* ]]; then
  echo "ERROR: Pass a real staging FQDN via --domain <STAGING_DOMAIN>." >&2
  exit 2
fi

if [[ -f ".env" && "$FORCE" != "true" ]]; then
  echo "ERROR: .env already exists. Refusing to overwrite without --force." >&2
  exit 1
fi

if [[ ! -f ".env.example" ]]; then
  echo "ERROR: .env.example not found in $(pwd)." >&2
  exit 1
fi

PG_PASS="$(openssl rand -hex 24)"
SYN_PASS="$(openssl rand -hex 24)"
JWT_SEC="$(openssl rand -hex 32)"

cat > .env <<EOF
ENVIRONMENT=production
SA_CHAT_DOMAIN=${DOMAIN}
MATRIX_SERVER_NAME=${DOMAIN}
MATRIX_PUBLIC_BASEURL=https://${DOMAIN}/
POSTGRES_PASSWORD=${PG_PASS}
DATABASE_URL=postgresql+asyncpg://sa_chat:${PG_PASS}@postgres:5432/sa_chat
SYNAPSE_DB_PASSWORD=${SYN_PASS}
REDIS_URL=redis://redis:6379/0
JWT_SECRET=${JWT_SEC}
ACCESS_TOKEN_MINUTES=10
REFRESH_TOKEN_DAYS=30
SESSION_ONLY_REFRESH_HOURS=12
MESSAGING_ENABLED=false
CORS_ORIGINS=
SYNAPSE_REFRESHABLE_ACCESS_TOKEN_LIFETIME=5m
SYNAPSE_NONREFRESHABLE_ACCESS_TOKEN_LIFETIME=24h
SYNAPSE_REFRESH_TOKEN_LIFETIME=30d
SYNAPSE_SESSION_LIFETIME=90d
SYNAPSE_RC_LOGIN_BURST=5
SYNAPSE_RC_MESSAGE_PER_SECOND=0.5
SYNAPSE_RC_MESSAGE_BURST=20
UPLOAD_DIR=/app/var/uploads
MAX_UPLOAD_BYTES=104857600
EOF

chmod 600 .env
echo "Generated .env for staging domain '${DOMAIN}' (chmod 600; secrets not printed)."
