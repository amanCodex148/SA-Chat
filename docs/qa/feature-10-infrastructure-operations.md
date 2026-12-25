# Feature 10 QA Report — Infrastructure, Backend and Operational Reliability

- **Feature:** Infrastructure, Backend and Operational Reliability
- **Branch:** `qa/feature-by-feature-validation`
- **Baseline:** `00a1d2f` (includes Features 01–09: `18f47a5`, `85b40a6`, `8c6cf2c`, `4afea8f`, `6814806`, `698cd69`, `0f715b8`, `c00eab7`, `00a1d2f`)
- **Classification:** **CONDITIONAL PASS** (active Matrix/Synapse/Caddy/Postgres/Redis staging infrastructure and backups are operational and verified; 5 known legacy FastAPI defects in `backend/app/` remain reproducible on the inactive FastAPI path with `MESSAGING_ENABLED=false`, and `ops/scripts/backup-sachat.ps1` / `verify-backup.ps1` remain hardcoded to `sachat_*` dev names)

---

## 1. Architecture Diagram

```mermaid
flowchart LR
  Browser["Browser (HTTPS)"] -->|":9443 / :9080->308"| Caddy["caddy (caddy:2-alpine)"]
  Caddy -->|"reverse_proxy web:8080"| Web["web (Nginx + React SPA)"]
  Web -->|"/ _matrix/* & /_synapse/*"| Synapse["synapse (v1.166.0)"]
  Web -->|"/api/* & /ws (legacy, unused by active Matrix UI)"| API["api (FastAPI)"]
  Synapse -->|"psycopg2 :5432"| MatrixPG["matrix-postgres (postgres:17-alpine)"]
  API -->|"asyncpg :5432"| AppPG["postgres (postgres:17-alpine)"]
  API -->|"redis://redis:6379/0"| Redis["redis (redis:7-alpine)"]
  Migrate["migrate (alembic upgrade head)"] -->|"one-shot"| AppPG
```

---

## 2. Service Inventory (`docker-compose.yml` + `docker-compose.staging.yml`)

| Service | Image | Exposed Ports (Staging) | Volumes | Healthcheck | Used by Active Frontend? |
| --- | --- | --- | --- | --- | --- |
| `caddy` | `caddy:2-alpine` | `127.0.0.1:9080:8080`, `127.0.0.1:9443:8443` | `caddy_data`, `caddy_config` | `nc -z 127.0.0.1 8443` | **Yes** (TLS termination, HTTP→HTTPS 308, security headers) |
| `web` | `sachat-staging-web` (`Dockerfile`) | Internal `8080` only | None (read-only rootfs, `tmpfs`) | `wget -q --spider http://127.0.0.1:8080/` | **Yes** (serves SPA + reverse-proxies `/_matrix/*`, `/_synapse/*`, `/api/*`, `/ws`) |
| `synapse` | `ghcr.io/element-hq/synapse:v1.166.0` | Internal `8008` only | `synapse_data` | `curl -fSs http://localhost:8008/health` | **Yes** (active Matrix auth, rooms, E2EE keys, media, sync) |
| `matrix-postgres` | `postgres:17-alpine` | Internal `5432` only | `matrix_postgres_data` | `pg_isready -U synapse -d synapse` | **Yes** (Synapse datastore) |
| `api` | `sachat-staging-api` (`./backend`) | Internal `8000` only | `sa_files` | `GET http://127.0.0.1:8000/health` | **No** (legacy FastAPI stack; `MESSAGING_ENABLED=false`) |
| `postgres` | `postgres:17-alpine` | Internal `5432` only | `postgres_data` | `pg_isready -U sa_chat -d sa_chat` | **No** (legacy FastAPI datastore) |
| `redis` | `redis:7-alpine` | Internal `6379` only | `redis_data` | `redis-cli ping` | **No** (legacy FastAPI rate limits & WS pub/sub) |
| `migrate` | `sachat-staging-migrate` (`./backend`) | None | None | One-shot `Exited (0)` | Runs `alembic upgrade head` against `postgres` |

**Network Isolation:** `sachat-staging` runs on isolated bridge `sachat-staging_default` with `sachat-staging_*` volumes, separate from `sachat_default` and `sachat_*` dev volumes. No database, Redis, Synapse, or FastAPI ports are published on the host in `docker-compose.staging.yml`.

---

## 3. Docker Lifecycle, Dependency Failure & Recovery

- **Redis Outage & Recovery (`sachat-staging-redis-1`):**
  - Initial: `/health` → `200`, `/health/ready` → `200` (`postgres: ok`, `redis: ok`, `uploads: ok`).
  - With `sachat-staging-redis-1` stopped: `/health` → `200`, `/health/ready` → **`503`** (`postgres: ok`, `redis: unavailable`, `uploads: ok`).
  - After `docker start sachat-staging-redis-1`: `/health/ready` recovered to **`200`**.
- **PostgreSQL Outage & Recovery (`sachat-staging-postgres-1`):**
  - With `sachat-staging-postgres-1` stopped: `/health` → **`503`**, `/health/ready` → **`503`** (`postgres: unavailable`, `redis: ok`, `uploads: ok`).
  - After `docker start sachat-staging-postgres-1`: `/health/ready` recovered to **`200`**.
- **Independent Service Restarts:** Restarted `sachat-staging-synapse-1`, `sachat-staging-web-1`, `sachat-staging-caddy-1`, and `sachat-staging-api-1`; all 7 running staging containers returned to `(healthy)`.
- **Resource Consumption (`docker stats --no-stream`):** All staging containers operate well below their memory/PID caps (e.g., `synapse` `110.4MiB / 1GiB`, `api` `75.28MiB / 512MiB`, `matrix-postgres` `63.62MiB / 512MiB`, `web` `8.88MiB / 256MiB`, `caddy` `9.47MiB / 256MiB`, `redis` `3.84MiB / 256MiB`).

---

## 4. Database, Migrations & Known Backend Audit

- **Migrations:** `alembic current` in `sachat-staging-api-1` confirmed `0004_remember_me_session_meta (head)`. Synapse PostgreSQL confirmed live connectivity (`63` users in `sachat-staging-matrix-postgres-1`).
- **Known Legacy FastAPI Backend Issues Audited (from `docs/architecture/implementation-gaps.md`):**
  1. `GET /api/v1/messages/inbox` (`backend/app/routes/messages.py:68-75`) queries `order_by(created_at.asc()).limit(100)` without `delivered_at IS NULL` or cursor — **Reproducible** (inactive path: `MESSAGING_ENABLED=false`).
  2. `get_client_ip` (`backend/app/rate_limit.py:23-42`) trusts `X-Forwarded-For` / `X-Real-IP` from any private or loopback peer IP — **Reproducible** (accepted limitation on internal Docker bridge; Nginx sets `X-Forwarded-For $remote_addr`).
  3. Open WebSocket (`backend/app/routes/messages.py:117-278`) authenticates only at handshake and is not terminated on revocation/`logout-all` — **Reproducible** (inactive path).
  4. WebSocket `created_at` (`backend/app/routes/messages.py:264`) emits `datetime.now(timezone.utc).isoformat()` instead of `row.created_at` — **Reproducible** (inactive path).
  5. `delete_ciphertext` (`backend/app/routes/uploads.py:209-211`) commits DB deletion before `path.unlink(missing_ok=True)` — **Reproducible** (inactive path).

---

## 5. TLS, Reverse Proxy & Security

- **HTTP → HTTPS Redirect:** `GET http://localhost:9080/health` returned `308` → `https://localhost:9443/health`.
- **Verified HTTPS & Headers:** Validated `https://localhost:9443/_matrix/client/versions` (`200`) using `sachat-staging-caddy-1`'s internal root CA (`/data/caddy/pki/authorities/local/root.crt`) without bypassing TLS verification; confirmed `Strict-Transport-Security: max-age=31536000; includeSubDomains`, `Content-Security-Policy`, `X-Frame-Options: DENY`, and `X-Content-Type-Options: nosniff`.
- **Note:** `ops/caddy/sa-chat-local-root.crt` in the repository does not match `sachat-staging`'s separate `sachat-staging_caddy_data` internal CA (`UNABLE_TO_GET_ISSUER_CERT_LOCALLY` if used against port `9443`).
- **Logs:** Inspected `sachat-staging-api-1` logs; structured `http_request` access logs and `/health` logs contain no passwords, tokens, recovery keys, or private keys.

---

## 6. Backup & Disaster Recovery

- Executed `ops/scripts/backup-sachat.ps1` into a disposable scratch directory and ran `ops/scripts/verify-backup.ps1 -RestoreDrill`:
  - `synapse.pgdump`: `1,430,722` bytes, SHA-256 verified, `pg_restore --list` passed, and **disposable restore drill** into `synapse_restore_drill` succeeded (`pg_restore exit=0`, restored `41` users, database dropped afterward).
  - `synapse_data.tar.gz`: `3,477,305` bytes, SHA-256 verified, `tar -tzf` verified (`./registration_shared_secret`, `./sa-chat.signing.key`, `./homeserver.yaml`, `./media_store/...`).
  - `sa_chat.pgdump`: `19,576` bytes, SHA-256 verified, `verify-backup.ps1 -RestoreDrill` succeeded into `sa_chat_restore_drill` (`alembic_version=0004_remember_me_session_meta`).
  - `sa_files.tar.gz`: `91` bytes, SHA-256 verified.
  - `config_snapshot.tar.gz`: `5,012` bytes, SHA-256 verified (excludes `.env`).
- **Operational Limitations:**
  - `ops/scripts/backup-sachat.ps1` and `verify-backup.ps1` hardcode `sachat_*` container/volume names (targeting the dev `sachat` stack rather than `sachat-staging`) and omit `docker-compose.staging.yml` / `ops/caddy/Caddyfile.staging` from `config_snapshot.tar.gz`.
  - `verify-backup.ps1 -RestoreDrill` automates only `sa_chat.pgdump`; Synapse DB/media restore remains manual/scripted outside `verify-backup.ps1`.

---

## 7. Regression Results

- `pnpm test`: **116 passed, 0 failed, 0 skipped** (exit code `0`)
- `pnpm exec tsc -b && pnpm run build`: **passed** (exit code `0`)
- `.\backend\.venv\Scripts\python.exe -m pytest backend/tests -q`: **26 passed, 5 skipped** (`test_postgres_integration.py` and `test_redis_integration.py` skipped because host `TEST_POSTGRES_URL`/`TEST_REDIS_URL` are unset and staging DB/Redis ports are intentionally unexposed) (exit code `0`)
- `ops/scripts/backup-sachat.ps1` + `ops/scripts/verify-backup.ps1 -RestoreDrill` + disposable `synapse.pgdump` restore drill: **passed** (exit code `0`)
