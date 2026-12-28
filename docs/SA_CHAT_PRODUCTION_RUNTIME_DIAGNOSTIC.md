# SA Chat — Production Runtime Diagnostic Report (Read-Only)

**Date:** 2026-12-28  
**Branch:** `release/beta-e2ee-v1` · **HEAD:** `891f7dc`  
**Project:** `sachat-prod` (`docker-compose.prod.yml`)  
**Mode:** Strictly **read-only** (zero containers restarted/stopped/started/removed, zero images rebuilt, zero volumes/DBs/`.env` modified)

---

## Executive Summary

**There is NO application crash, NO OOM kill, and NO PostgreSQL corruption in `sachat-prod`.**

The degraded state is the exact consequence of:
1. A **coordinated external stop** at **`2026-12-27T14:23:28–33Z`** (`caddy-1` received `SIGTERM` → exit `0`; `synapse-1` received `SIGKILL` after stop timeout → exit `137`, `oom=false`). Under `restart: unless-stopped`, Docker kept both stopped.
2. **`sachat-prod-web-1` crash-looping (`459` restarts)** solely because Nginx fails at startup with **`[emerg] host not found in upstream "synapse" in /etc/nginx/conf.d/default.conf:75`** while `synapse-1` is exited.
3. **`sachat-prod-web` image is outdated** (`sachat-prod-web:ed79422`, built `2026-12-25T17:29:09Z`) — **does NOT include** the P0-1..P0-4, BUG-001, device blocking, and Megolm recovery fixes on `release/beta-e2ee-v1` (`891f7dc`).

---

## 1. Container State, Image IDs & Resource Limits

| Container | Status | Exit | OOM | Restarts | Policy | Started (UTC) | Finished (UTC) | Image ID | Mem / CPU |
|---|---|---:|---|---:|---|---|---|---|---|
| `sachat-prod-synapse-1` | `exited` | `137` | `false` | `0` | `unless-stopped` | `2026-12-27T13:52:37Z` | `2026-12-27T14:23:33Z` | `sha256:2cdc84f1de46...` | `1024m` / `1.5` |
| `sachat-prod-caddy-1` | `exited` | `0` | `false` | `0` | `unless-stopped` | `2026-12-27T13:52:39Z` | `2026-12-27T14:23:29Z` | `sha256:003a97808e78...` | `256m` / `0.5` |
| `sachat-prod-web-1` | `running` *(looping)* | `0` *(prev `1`)* | `false` | **`459`** | `unless-stopped` | `2026-12-27T19:05:52Z` | `2026-12-27T19:04:51Z` | `sha256:e0023c254dac...` | `256m` / `0.5` |
| `sachat-prod-matrix-postgres-1` | `running` (`healthy`) | `0` | `false` | `0` | `unless-stopped` | `2026-12-27T15:30:58Z` | `2026-12-27T15:30:10Z` | `sha256:69bacad2d537...` | `512m` / `1.0` |
| `sachat-prod-sygnal-1` | `running` (`healthy`) | `0` | `false` | `0` | `unless-stopped` | `2026-12-27T15:31:00Z` | `2026-12-27T15:30:10Z` | `sha256:141f5e72fdf9...` | `256m` / `0.5` |

---

## 2. Per-Container Root-Cause Analysis & Sanitized Log Excerpts

### 2.1 `sachat-prod-synapse-1` — Root Cause: **External Stop (`SIGKILL` after grace timeout; `oom=false`)**
- Served normal `200` `/_matrix/client/v3/sync` requests right up until **`14:22:48Z`**, with zero Python tracebacks or DB errors.
- Stopped at `14:23:33.6Z` — **4 seconds after `caddy-1` received `SIGTERM` at `14:23:28.9Z`**.
- `OOMKilled: false`, `restarts: 0`, `error: ""`.
- **PostgreSQL check (read-only):** `pg_isready -U synapse_prod -d synapse_prod` → **`/run/postgresql:5432 - accepting connections`**.

### 2.2 `sachat-prod-caddy-1` — Root Cause: **External `SIGTERM` (clean shutdown)**
- Sanitized log tail:
  ```json
  {"level":"info","ts":1798381408.9131722,"msg":"shutting down apps, then terminating","signal":"SIGTERM"}
  {"level":"info","ts":1798381408.9143653,"msg":"shutdown complete","signal":"SIGTERM","exit_code":0}
  ```
- Note: `1798381408.913` = `2026-12-27T14:23:28.913Z`.
- Cloudflare Origin CA certificate loaded cleanly beforehand (`serving initial configuration`); no crash or TLS error.

### 2.3 `sachat-prod-web-1` — Root Cause: **Missing upstream DNS `synapse` + Outdated Image**
- Exact crash-loop log line:
  ```text
  nginx: [emerg] host not found in upstream "synapse" in /etc/nginx/conf.d/default.conf:75
  ```
- **Image provenance:**
  - `sha256:e0023c254daca2b118deb5ebcb5d872e7262c4769153db0f23c7e614fa1d09d9`
  - Tags: `["sachat-prod-web:ed79422", "sachat-prod-web:latest"]`
  - Created: **`2026-12-25T17:29:09Z`** (**OUTDATED** — predates `release/beta-e2ee-v1` / `891f7dc`).

---

## 3. Infrastructure & Dependency Findings

- **Networks:** `sachat_prod_internal` (`172.30.252.0/24`) contains `matrix-postgres-1` (`172.30.252.2`) and `sygnal-1` (`172.30.252.4`); `sachat_prod_push_net` (`internal=true`, `172.30.251.0/28`) contains `sygnal-1` (`172.30.251.10`).
- **Docker disk usage:** Images `4.692 GB` (`45%` reclaimable), Volumes `692.9 MB` (`36%` reclaimable), Build Cache `24.83 GB` (`21.47 GB` reclaimable — healthy, not disk-full).
- **Dependency ordering weakness:** `ops/nginx/prod.conf:75` uses static `proxy_pass http://synapse:8008/_matrix/;`, which crashes Nginx at startup whenever `synapse` is stopped (instead of returning `502` gracefully via a resolver variable).

---

## 4. Recommended Recovery Sequence *(Requires Explicit Release-Owner Authorization)*

1. **Take a pre-recovery snapshot** of `sachat-prod` (`backup-sachat.ps1 -Prod -ProjectName sachat-prod`) before changing anything.
2. **Start `sachat-prod-synapse-1`** first and wait until `/health` reports **`healthy`**.
3. **Rebuild `sachat-prod-web`** from **`release/beta-e2ee-v1` (`891f7dc`)** (tag with commit hash, e.g. `sachat-prod-web:891f7dc` and `:latest`), then recreate `sachat-prod-web-1`.
4. **Start `sachat-prod-caddy-1`** and verify all **5 `sachat-prod-*` containers** report `(healthy)` with `web-1` restart count stable at `0`.
5. **Smoke-test `https://sachat.me/`:** verify frontend `200`, `/_matrix/client/versions` `200`, and closed-federation `404` on `/_matrix/federation/`, `/_matrix/key/`, and `/_synapse/`.

---

## 5. Risks & Rollback Plan

- **Risk:** Rebuilding `sachat-prod-web` updates the frontend bundle from `ed79422` to `891f7dc`. Existing Postgres and Synapse media volumes are **not** migrated or altered.
- **Rollback:** Previous image **`sachat-prod-web:ed79422`** (`sha256:e0023c254dac...`) remains cached locally; re-tag/recreate `web-1` to `ed79422` without touching any volume.
- **Remediation performed by this diagnostic:** **NONE** (stopped after producing this report).
