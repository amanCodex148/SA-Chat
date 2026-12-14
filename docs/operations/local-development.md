# SA Chat — Local-First Development & Operations Guide

SA Chat is operated locally using Docker Compose with isolated `dev` (`sachat`) and `staging` (`sachat-staging`) stacks. Public DNS, external servers, and public deployment are deferred.

## 1. Local Stacks

| Mode | Compose Project | Env File | Local HTTPS URL | Internal DB/Redis/Synapse Ports |
| --- | --- | --- | --- | --- |
| `dev` | `sachat` | `.env` | `https://localhost:8443` | `postgres` / `redis` internal; `api`/`web`/`synapse` bound to `127.0.0.1` |
| `staging` | `sachat-staging` | `.env.staging` | `https://localhost:9443` | All internal services unexposed (`ports: !reset []`) |

## 2. Predictable Lifecycle (`ops/scripts/local-stack.ps1`)

```powershell
# Start dev stack (validates Compose, runs Alembic migrations, checks health/Matrix/HTTPS):
powershell -ExecutionPolicy Bypass -File ops\scripts\local-stack.ps1 -Mode dev -Action up

# Check health, readiness, Matrix Synapse, and Caddy HTTPS edge:
powershell -ExecutionPolicy Bypass -File ops\scripts\local-stack.ps1 -Mode dev -Action health

# Safely restart app services:
powershell -ExecutionPolicy Bypass -File ops\scripts\local-stack.ps1 -Mode dev -Action restart

# Stop stack cleanly (preserves all volumes; never runs docker compose down -v):
powershell -ExecutionPolicy Bypass -File ops\scripts\local-stack.ps1 -Mode dev -Action stop

# Export Caddy local root CA for browser HTTPS trust:
powershell -ExecutionPolicy Bypass -File ops\scripts\local-stack.ps1 -Mode dev -Action trust-ca

# Run local backup (dev) or isolated restore drill (staging):
powershell -ExecutionPolicy Bypass -File ops\scripts\local-stack.ps1 -Mode dev -Action backup
powershell -ExecutionPolicy Bypass -File ops\scripts\local-stack.ps1 -Mode staging -Action health
```

## 3. Security & Data Preservation Rules
- Keep separate credentials in `.env` (`dev`) and `.env.staging` (`staging`). Never commit either file.
- Never run `docker compose down -v` or delete `postgres_data`, `matrix_postgres_data`, `synapse_data`, or `sa_files`.
- Continue using feature branches and Pull Requests into protected `main` with passing CI (`ci.yml`) and Security (`security.yml`) checks.
