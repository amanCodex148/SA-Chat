# SA Chat — Production Deployment Preflight Audit Report

**Date:** 2026-12-28  
**Branch:** `release/beta-e2ee-v1` · **HEAD:** `891f7dc`  
**Audit Mode:** Strictly **read-only** (zero secrets printed, zero containers restarted, zero DB/volume/`.env` edits)  
**Target Stack:** `sachat-prod` (`docker-compose.prod.yml`, `sachat.me`)

---

## Executive Recommendation: **`NOT READY`** *(until exited/crash-looping `sachat-prod` containers, image rebuild from `891f7dc`, and production backup schedule are resolved)*

The **static configuration** of `sachat-prod` is strongly hardened and valid (`PROD_COMPOSE_CONFIG_OK`), and all 6 isolated volumes plus `.env.prod` and Origin CA certs are present on disk. However, the **live `sachat-prod` runtime state is currently degraded**: `sachat-prod-synapse-1` is exited (`137`), `sachat-prod-caddy-1` is exited (`0`), and `sachat-prod-web-1` is crash-looping (`456` restarts). Additionally, `sachat-prod-web` must be rebuilt from `release/beta-e2ee-v1` (`891f7dc`) under explicit release-owner authorization, and an off-site production backup schedule must be verified before inviting beta users.

---

## 1. Preflight Audit Matrix

| # | Area | Status | Config / Evidence | Required Remediation |
|---|---|---|---|---|
| **1** | **Production Docker Compose** | **`PASS`** | `docker-compose.prod.yml` (`name: sachat-prod`) validated cleanly via `compose config --quiet` → **`PROD_COMPOSE_CONFIG_OK`**. Loopback-only ports (`127.0.0.1:18081:8080`, `127.0.0.1:18443:8443`). `read_only: true`, `cap_drop: ["ALL"]`, `no-new-privileges:true`, memory/CPU/PID limits set on all services. | None. |
| **2** | **Production Nginx & Caddy** | **`PASS`** | `ops/nginx/prod.conf` blocks `/_matrix/federation/`, `/_matrix/key/`, `/_synapse/`, `/api/`, `/ws`; trusts only `172.30.252.10`; `client_max_body_size 100m`; hardcodes `https://sachat.me` in `/.well-known/matrix/client`. `ops/caddy/Caddyfile.prod` enforces HSTS, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, CSP, and `trusted_proxies static 172.30.252.1`. | None. |
| **3** | **Synapse production config** | **`PASS`** | `ops/matrix/homeserver.prod.yaml` enables only `[client]` listener resource, disables URL previews & 3PID lookup, sets strict `federation_ip_range_blacklist`, `rc_login`/`rc_message`/`rc_registration` rate limits, `push.include_content: false`, `trusted_key_servers: []`, and `max_upload_size: 98M`. | None. |
| **4** | **Domain & TLS config** | **`PASS`** | `ops/caddy/certs/sachat.me.crt` (`1,670` B) and `ops/caddy/certs/sachat.me.key` (`1,728` B) exist on disk (contents never printed); mounted `:ro` in `docker-compose.prod.yml`. Cloudflare Origin CA expected with `noTLSVerify: false`. | Confirm certificate expiration date & active Cloudflare Tunnel (`cloudflared`) health during approved deploy window. |
| **5** | **Env vars & secret handling** | **`PASS`** | `.env.prod` exists (`2,483` B, git-ignored). `.env.prod.example` contains only placeholders (`REPLACE_WITH_...`). Zero secrets committed. | Confirm no placeholders remain in `.env.prod` and `chmod 600` equivalent ACLs are applied (operator check, never print values). |
| **6** | **Registration-token enforcement** | **`PASS`** | `ops/matrix/homeserver.prod.yaml`: `enable_registration: true`, `enable_registration_without_verification: false`, `registration_requires_token: true`, `rc_registration: 0.1/s burst 5`. | Provision invite-only tokens for beta testers. |
| **7** | **Postgres & Synapse media persistence** | **`PASS`** | All 6 isolated volumes exist: `sachat_prod_caddy_config`, `sachat_prod_caddy_data`, `sachat_prod_matrix_postgres_data`, `sachat_prod_sygnal_data`, `sachat_prod_sygnal_public`, `sachat_prod_synapse_data`. | None. |
| **8** | **Backup scheduling & off-site** | **`BLOCKED`** | `.env.prod.example` leaves `SA_CHAT_OFFSITE_BACKUP_DIR=` empty. Staging restore drill passed (`docs/SA_CHAT_BACKUP_RESTORE_DRILL_REPORT.md`), but **no scheduled `sachat-prod` backup + off-site copy + prod restore drill is recorded yet**. | Configure `SA_CHAT_OFFSITE_BACKUP_DIR` and schedule `backup-sachat.ps1 -Prod -ProjectName sachat-prod` + `verify-backup.ps1 -Prod -RestoreDrill`. |
| **9** | **Restore & rollback procedures** | **`PASS`** | Documented in `docs/operations/backup-and-disaster-recovery.md` and `docs/SA_CHAT_BETA_RELEASE_CHECKLIST.md` (re-pin previous image without touching volumes). | Record pre-deploy snapshot ID before first beta start. |
| **10** | **Live container health & network exposure** | **`FAIL`** | Read-only `docker ps` / `inspect`: `sachat-prod-matrix-postgres-1` (`healthy`), `sachat-prod-sygnal-1` (`healthy`), **`sachat-prod-synapse-1` (`exited`, code `137`, `oom=false`, 5h ago)**, **`sachat-prod-caddy-1` (`exited`, code `0`, 5h ago)**, **`sachat-prod-web-1` (`restarting`, `restarts=456`, exit `1`)**. Networks `sachat_prod_internal` (`172.30.252.0/24`) and `sachat_prod_push_net` (`internal=true`, `172.30.251.0/28`) are intact. | Under authorized deploy window: inspect `synapse-1` exit reason, rebuild `sachat-prod-web` from `891f7dc`, and bring up `synapse` → `web` → `caddy` cleanly; verify all 5 containers `(healthy)`. |
| **11** | **Push notifications & WebSocket routing** | **`NOT VERIFIED`** | `sachat-prod-sygnal-1` is `(healthy)` on `sachat_prod_push_net` (`172.30.251.10`); `ops/nginx/prod.conf` intentionally blocks `/ws` (`404`, dormant legacy FastAPI route). Live production push delivery cannot be verified while `synapse-1` and `caddy-1` are exited. | Verify Sygnal `/health` and end-to-end push notification registration after authorized startup. |
| **12** | **Image tags & reproducibility** | **`PASS (NOTE)`** | `postgres`, `synapse`, `caddy`, and `sygnal` are pinned by immutable **SHA-256 digest** in `docker-compose.prod.yml`. Note: `sygnal` still uses `:latest@sha256:...` (documented in Compose comment to move to explicit version tag on next bump). `sachat-prod-web` is built locally (`build: .`). | Rebuild `sachat-prod-web` from tagged commit (`891f7dc`) during authorized deploy window and record image digest. |

---

## 2. Exact Working-Tree State

- **Branch:** `release/beta-e2ee-v1` · **HEAD:** `891f7dc`
- **Status:** `?? ops/caddy/Caddyfile.backup` (untracked legacy dev Caddyfile backup — intentionally excluded).

---

## 3. Required Actions Before Controlled Beta Deployment

1. **Authorize runtime recovery & rebuild of `sachat-prod`:** Inspect `sachat-prod-synapse-1` logs for the `exit=137` reason, rebuild `sachat-prod-web` from `891f7dc`, and start `synapse`, `web`, and `caddy` cleanly until all 5 `sachat-prod-*` containers report `(healthy)` and `web-1` restarts stabilize at `0`.
2. **Verify production TLS / Cloudflare Tunnel (`cloudflared`)** and confirm `https://sachat.me/` responds with closed federation (`404` on `/_matrix/federation/`, `/_matrix/key/`, `/_synapse/`).
3. **Verify `SA_CHAT_OFFSITE_BACKUP_DIR` & scheduled `sachat-prod` backup + restore drill** prior to inviting external beta testers.
4. **Enforce Chromium/Edge-only beta scope** until **P1-3D (Firefox)** is live-verified on a Firefox-equipped host.

Stopped here per audit constraints. Waiting for explicit release-owner authorization before any production change, tag, or deployment.
