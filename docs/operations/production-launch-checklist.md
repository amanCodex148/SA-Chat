# SA Chat — Production Launch Checklist

## Pre-Launch
- [ ] Provision production host (ports `80` and `443` open; Docker Engine + Compose v2 installed).
- [ ] Configure DNS `A`/`AAAA` records for `SA_CHAT_DOMAIN` pointing to the production host.
- [ ] Create `.env` directly on the production host from `.env.example` with fresh random `POSTGRES_PASSWORD`, `SYNAPSE_DB_PASSWORD`, and `JWT_SECRET` (`>= 32` chars).
- [ ] Set `ENVIRONMENT=production`, `SA_CHAT_DOMAIN`, `MATRIX_SERVER_NAME`, and `MATRIX_PUBLIC_BASEURL=https://<domain>/`.
- [ ] Run `powershell -ExecutionPolicy Bypass -File ops\scripts\preflight-prod.ps1`.
- [ ] Configure off-site encrypted backup destination and scheduled `ops\scripts\backup-sachat.ps1` task.

## Controlled Cutover
- [ ] Build images: `docker compose -f docker-compose.yml -f docker-compose.prod.yml build`.
- [ ] Start data dependencies: `docker compose -f docker-compose.yml -f docker-compose.prod.yml up -d postgres matrix-postgres redis`.
- [ ] Run migrations explicitly: `docker compose -f docker-compose.yml -f docker-compose.prod.yml run --rm migrate`.
- [ ] Start full stack: `docker compose -f docker-compose.yml -f docker-compose.prod.yml up -d`.

## Post-Launch Smoke Checks
- [ ] Verify all containers healthy: `docker compose -f docker-compose.yml -f docker-compose.prod.yml ps`.
- [ ] Verify ACME TLS & HSTS header: `curl.exe -sSI "https://$env:SA_CHAT_DOMAIN/"`.
- [ ] Verify internal API health/readiness (`/health`, `/health/ready`) and Synapse (`/_matrix/client/versions`).
- [ ] Verify disposable test account E2EE messaging, key backup, and recovery.
- [ ] Verify first scheduled backup + `ops\scripts\verify-backup.ps1 -RestoreDrill`.
