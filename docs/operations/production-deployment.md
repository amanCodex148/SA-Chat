# SA Chat Production Deployment & Preflight Runbook

This runbook defines the safe, reproducible production deployment sequence for SA Chat using PowerShell-compatible commands.

## 1. Domain, Caddy, Synapse & CORS Alignment

Before initializing production volumes (`postgres_data`, `matrix_postgres_data`, `synapse_data`, `redis_data`, `caddy_data`):

1. Point DNS `A`/`AAAA` records for `SA_CHAT_DOMAIN` (e.g. `chat.example.com`) to the host's public IP and allow inbound TCP `80` and `443`.
2. **Configure `.env` directly on the production host** (copy `.env.example` to `.env`, generate cryptographically random secrets directly on the host — never commit `.env` or paste secrets into chat):
   ```powershell
   # Generate random secrets directly on the host:
   $bytes = New-Object byte[] 32
   [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
   # Store base64/hex values directly in .env (restrict ACLs to host admins/service user)
   ```
   Required `.env` values:
   - `ENVIRONMENT=production`
   - `SA_CHAT_DOMAIN=chat.example.com`
   - `MATRIX_SERVER_NAME=chat.example.com` (immutable once Synapse initializes `/data/homeserver.yaml` and its database)
   - `MATRIX_PUBLIC_BASEURL=https://chat.example.com/`
   - `POSTGRES_PASSWORD`, `SYNAPSE_DB_PASSWORD`: strong random passwords (≥ 16 chars, no placeholders)
   - `JWT_SECRET`: strong random secret (≥ 32 chars)
   - `CORS_ORIGINS`: leave empty for same-origin Caddy/Nginx proxying, or set explicit `https://...` origins
3. **DNS, Firewall & ACME Certificate Verification**:
   ```powershell
   Resolve-DnsName $env:SA_CHAT_DOMAIN
   Test-NetConnection -ComputerName $env:SA_CHAT_DOMAIN -Port 80
   Test-NetConnection -ComputerName $env:SA_CHAT_DOMAIN -Port 443
   # After starting Caddy, verify TLS certificate & HSTS header:
   curl.exe -sSI "https://$env:SA_CHAT_DOMAIN/" | Select-String -Pattern "HTTP/|Strict-Transport-Security"
   ```
3. **TLS & Security Headers (`ops/caddy/Caddyfile.prod`)**:
   - Port `80` redirects permanently (`308`) to `https://{host}{uri}`.
   - Caddy provisions Let's Encrypt TLS certificates automatically via ACME (`caddy_data` volume) and sets `Strict-Transport-Security "max-age=31536000; includeSubDomains"` (no `preload` until domain-wide HTTPS readiness is confirmed).
   - Nginx (`nginx.conf`) proxies `/api/`, `/ws` (WebSocket `Upgrade`), `/_matrix/`, and `/_synapse/` internally with `client_max_body_size 120m`.

## 2. Preflight Verification (Read-Only)

Run the preflight script (validates `.env` without printing secrets, checks dev & prod Compose configs, checks `migrate` service, and checks image/backup readiness):

```powershell
powershell -ExecutionPolicy Bypass -File ops\scripts\preflight-prod.ps1
```

Build production images without starting services:

```powershell
docker compose -f docker-compose.yml -f docker-compose.prod.yml build
```

## 3. Controlled Migration & Startup Sequence

1. **Take pre-migration PostgreSQL backups** (recommended: run `ops\scripts\backup-sachat.ps1`, or dump inside the container with `-f` and copy out—never use PowerShell `>` redirection on binary `-Fc` dumps in Windows PowerShell 5.1):
   ```powershell
   $ts = (Get-Date).ToUniversalTime().ToString("yyyyMMddTHHmmssZ")
   docker compose -f docker-compose.yml -f docker-compose.prod.yml exec -T postgres pg_dump -U sa_chat -d sa_chat -Fc -f "/tmp/sa_chat_$ts.dump"
   docker compose -f docker-compose.yml -f docker-compose.prod.yml cp "postgres:/tmp/sa_chat_$ts.dump" ".\sa_chat_$ts.dump"
   docker compose -f docker-compose.yml -f docker-compose.prod.yml exec -T postgres rm -f "/tmp/sa_chat_$ts.dump"
   docker compose -f docker-compose.yml -f docker-compose.prod.yml exec -T matrix-postgres pg_dump -U synapse -d synapse -Fc -f "/tmp/synapse_$ts.dump"
   docker compose -f docker-compose.yml -f docker-compose.prod.yml cp "matrix-postgres:/tmp/synapse_$ts.dump" ".\synapse_$ts.dump"
   docker compose -f docker-compose.yml -f docker-compose.prod.yml exec -T matrix-postgres rm -f "/tmp/synapse_$ts.dump"
   ```
2. **Start database & Redis dependencies and run `migrate` explicitly**:
   ```powershell
   docker compose -f docker-compose.yml -f docker-compose.prod.yml up -d postgres matrix-postgres redis
   docker compose -f docker-compose.yml -f docker-compose.prod.yml run --rm migrate
   ```
   If `migrate` exits non-zero, **stop immediately** — Compose's `service_completed_successfully` gate also prevents `api` from starting.
3. **Start application & edge proxy services**:
   ```powershell
   docker compose -f docker-compose.yml -f docker-compose.prod.yml up -d
   ```

## 4. Post-Startup Health Verification

```powershell
docker compose -f docker-compose.yml -f docker-compose.prod.yml ps
# External HTTPS edge check (Caddy + Nginx):
curl.exe -sSI "https://$env:SA_CHAT_DOMAIN/" | Select-String -Pattern "HTTP/|Strict-Transport-Security"
# Internal API health/readiness & Synapse checks (note: /health and /health/ready are internal-only):
docker compose -f docker-compose.yml -f docker-compose.prod.yml exec api python -c "import urllib.request; print(urllib.request.urlopen('http://127.0.0.1:8000/health').read().decode())"
docker compose -f docker-compose.yml -f docker-compose.prod.yml exec api python -c "import urllib.request; print(urllib.request.urlopen('http://127.0.0.1:8000/health/ready').read().decode())"
docker compose -f docker-compose.yml -f docker-compose.prod.yml exec synapse curl -fSs http://localhost:8008/_matrix/client/versions
```

## 5. Failure Recovery

- **Migration failure**: Inspect `docker compose logs migrate`, verify `alembic current`, fix or restore from the `.dump` backup (`pg_restore`), and re-run `migrate` before starting `api`.
- **Startup or healthcheck failure**: Inspect `docker compose logs api web caddy synapse`, roll back to the previous image tag (and restore DB backup or run explicit `alembic downgrade -1` per [database-migrations.md](./database-migrations.md) if schema changed). Never run `docker compose down -v`.
