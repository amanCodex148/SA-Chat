# SA Chat Environment Variables & Infrastructure Requirements

## 1. Infrastructure Requirements

- **Host OS**: Linux or Windows Server / Windows 11 with Docker Engine & Docker Compose v2.
- **Network & Firewall**: Public DNS `A`/`AAAA` records pointing to the host; inbound TCP `80` (ACME HTTP-01 + 308 redirect) and `443` (HTTPS/WSS). Internal services (`postgres`, `matrix-postgres`, `redis`, `synapse`, `api`, `web`) must not expose host ports in production (`docker-compose.prod.yml` resets their `ports`).
- **Compute & Storage**:
  - Minimum 2 vCPU / 4 GB RAM (4 vCPU / 8 GB RAM recommended for Synapse + PostgreSQL + Rust Crypto assets).
  - Persistent SSD storage for Docker volumes: `postgres_data`, `matrix_postgres_data`, `synapse_data`, `sa_files`, `redis_data`, `caddy_data`, `caddy_config`.
  - Off-site backup target (SMB/NAS/object-storage sync) for encrypted disaster recovery.

## 2. Required `.env` Variables (Production)

Never commit `.env` to Git. Generate all secrets directly on the production host.

| Variable | Requirement | Purpose |
| --- | --- | --- |
| `ENVIRONMENT` | `production` | Enables strict production validation in FastAPI |
| `SA_CHAT_DOMAIN` | Public FQDN (e.g. `chat.example.com`) | Caddy TLS certificate & HTTPS host |
| `MATRIX_SERVER_NAME` | Immutable FQDN (matches domain) | Matrix homeserver identity (cannot change after init) |
| `MATRIX_PUBLIC_BASEURL` | `https://<domain>/` | Synapse public base URL |
| `POSTGRES_PASSWORD` | Strong random (`>= 16` chars) | SA Chat PostgreSQL password |
| `DATABASE_URL` | `postgresql+asyncpg://sa_chat:<pw>@postgres:5432/sa_chat` | Async SQLAlchemy connection string |
| `SYNAPSE_DB_PASSWORD` | Strong random (`>= 16` chars) | Synapse PostgreSQL password |
| `JWT_SECRET` | Strong random (`>= 32` chars) | FastAPI access/refresh JWT signing key |
| `REDIS_URL` | `redis://redis:6379/0` | Rate limiting & WebSocket Pub/Sub |

## 3. Session, Upload & Synapse Policy Variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `ACCESS_TOKEN_MINUTES` | `10` | Short-lived FastAPI access JWT lifetime (1–60) |
| `REFRESH_TOKEN_DAYS` | `30` | Remember Me refresh-session lifetime (1–90) |
| `SESSION_ONLY_REFRESH_HOURS` | `12` | Non-remembered refresh-session lifetime (1–72) |
| `MESSAGING_ENABLED` | `false` | Legacy FastAPI messaging gate (Matrix E2EE is primary) |
| `CORS_ORIGINS` | empty | Explicit `https://` origins if cross-origin access is ever needed |
| `UPLOAD_DIR` | `/app/var/uploads` | Encrypted attachment storage path |
| `MAX_UPLOAD_BYTES` | `104857600` | Max single upload size (100 MiB) |
| `SYNAPSE_REFRESHABLE_ACCESS_TOKEN_LIFETIME` | `5m` | Synapse refreshable access token TTL |
| `SYNAPSE_NONREFRESHABLE_ACCESS_TOKEN_LIFETIME` | `24h` | Synapse non-refreshable token TTL |
| `SYNAPSE_REFRESH_TOKEN_LIFETIME` | `30d` | Synapse refresh token TTL |
| `SYNAPSE_SESSION_LIFETIME` | `90d` | Synapse maximum session lifetime |
