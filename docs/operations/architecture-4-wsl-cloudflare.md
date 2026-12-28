# SA Chat — Architecture 4 Deployment Guide (Single-Origin WSL2 + Named Cloudflare Tunnel)

> **Important:** Architecture 4 is intended for **initial self-hosted deployment and private beta/staging on existing WSL2 hardware**. It is **not** a highly available production architecture (it remains subject to host computer power, ISP uptime, Windows Update reboots, and single-disk failure). For 24/7 production, follow the migration path to **Architecture 5 (Dedicated Ubuntu VPS)** at the end of this document.

## 1. Topology

```mermaid
flowchart LR
  User["Browser (React 19 + Matrix Rust Crypto WASM)"] -->|HTTPS :443| CF["Named Cloudflare Tunnel (chat.<domain>)"]
  CF -->|HTTP :8080 (local)| Web["Nginx web (:8080)"]
  Web -->|SPA & /sw.js| Dist["Built Vite dist/"]
  Web -->|/push-config/vapid.json| SygPub[("sygnal_public volume")]
  Web -->|/_matrix/*| Synapse["Synapse v1.166.0 (:8008)"]
  Web -.->|"/_synapse/* -> 404 (blocked)"| Blocked["Internal Admin Only"]
  Synapse --> MatrixPG[("matrix-postgres (PostgreSQL 17)")]
  Synapse -->|push_net static IP 172.30.250.10:5000| Sygnal["Sygnal Web Push Gateway"]
  Sygnal -->|HTTPS outbound| Push["FCM / Apple / Mozilla / WNS"]
```

### Active vs. Dormant Services
- **Active:** `matrix-postgres`, `synapse`, `sygnal`, `web` (Nginx), `caddy` (for local LAN HTTPS), plus `cloudflared` (named tunnel connector).
- **Dormant / Legacy (untouched):** `api` (FastAPI), `postgres` (`sa_chat`), `redis`, and `migrate`. The React frontend does **not** call `/api/` or `/ws`. They remain untouched in `docker-compose.yml` for backwards compatibility and historical audit continuity.

## 2. Domain & DNS Prerequisite (Do Not Initialize Yet)

No permanent domain or registrar configuration exists in the repository (only placeholders like `chat.example.com` and previously hardcoded ephemeral `trycloudflare.com` hostnames, which have now been removed from `ops/caddy/Caddyfile` and `vite.config.ts`).

- **Current `.env`:** `MATRIX_SERVER_NAME=localhost`, `MATRIX_PUBLIC_BASEURL=http://localhost:8008/`
- **Before creating real users:** Purchase/approve a permanent domain managed in Cloudflare DNS, then set:
  - `MATRIX_SERVER_NAME=<approved-domain>` (**immutable** after first Synapse initialization)
  - `MATRIX_PUBLIC_BASEURL=https://chat.<approved-domain>/`
  - `SA_CHAT_DOMAIN=chat.<approved-domain>`
- Point the named Cloudflare Tunnel hostname `chat.<approved-domain>` to `http://127.0.0.1:8080` (the `web` container in single-origin mode) so SPA, `/_matrix/*`, and `/push-config/vapid.json` share **one origin** (no CORS complexity, no split-origin IndexedDB crypto-store mismatch).

## 3. Security Fixes Applied (P0)

1. **`/_synapse/` blocked publicly (`nginx.conf`):** Returns `404` for all `/_synapse/*` paths (including Synapse Admin API). Admin tasks (such as creating registration tokens) must run locally inside the host via `docker compose exec synapse` or `127.0.0.1:8008` in dev mode.
2. **Sygnal push IP drift fixed (`docker-compose.yml` + `ops/matrix/entrypoint.sh`):** Added an isolated internal bridge network `push_net` (`${SYGNAL_SUBNET:-172.30.250.0/28}`) assigning Sygnal static IP `${SYGNAL_STATIC_IP:-172.30.250.10}`, and configured Synapse's `ip_range_whitelist` via `SYGNAL_WHITELIST_IP` so restarting `sygnal` never invalidates push callbacks.
3. **Ephemeral `trycloudflare.com` hostnames removed:** Cleaned `ops/caddy/Caddyfile` and replaced hardcoded hosts in `vite.config.ts` with comma-separated `VITE_ALLOWED_HOSTS`.

## 4. Cloudflare 100 MB Upload Limit Constraint

| Layer | Configured Limit | Behavior |
|---|---|---|
| Frontend (`src/matrixChat.ts`) | `100 MB` plaintext | Client-side validation rejects >100 MB before encrypting |
| Matrix attachment encryption overhead | +IV/padding/HTTP framing | Slightly exceeds 100 MB on the wire for a 100 MB file |
| `ops/cloudflare/matrix-proxy.conf` (untracked) | `100m` | Rejects bodies >100 MB with HTTP `413` |
| `nginx.conf` (`web`) | `120m` | Accepts encrypted 100 MB attachments |
| Synapse (`homeserver.yaml`) | `110M` | Accepts encrypted 100 MB attachments |
| **Cloudflare Free/Pro Edge** | **100 MB hard HTTP body limit** | **Rejects payloads >100 MB at the edge with HTTP `413`** |

**Practical truth:** Behind Cloudflare Free/Pro Tunnel, **100 MB plaintext attachments cannot be guaranteed** because encrypted payloads slightly exceed 100 MB. Alternatives:
1. Lower the client/UX advertised limit to **90–95 MB** while behind Cloudflare Free/Pro.
2. Migrate to **Architecture 5 (dedicated VPS with direct Caddy TLS)** so uploads bypass Cloudflare's 100 MB cap.
3. In the future, implement direct-to-object-storage (S3/R2) presigned uploads if large media is required.

## 5. Backup & Real Restore Drill Procedure

Both `ops/scripts/backup-sachat.ps1` and `ops/scripts/linux/backup-and-monitor.sh` now back up:
- `synapse.pgdump` (active Matrix PostgreSQL DB)
- `synapse_data.tar.gz` (homeserver signing key, registration secret, encrypted media)
- `sygnal_data.tar.gz` (VAPID private key — **critical** for Web Push continuity)
- `caddy_data.tar.gz` (TLS certs / local CA)
- `sa_chat.pgdump` & `sa_files.tar.gz` (legacy dormant FastAPI data)
- `config_snapshot.tar.gz` (non-secret operational configs; excludes `.env`)

### Windows PowerShell Backup + Restore Drill
```powershell
powershell -ExecutionPolicy Bypass -File ops\scripts\backup-sachat.ps1 -BackupRoot .\backups -ApplyRetention
# Replace <BACKUP_ID> with the timestamp folder printed by backup-sachat.ps1:
powershell -ExecutionPolicy Bypass -File ops\scripts\verify-backup.ps1 -BackupDir .\backups\<BACKUP_ID> -RestoreDrill
```

### Linux / WSL2 Backup + Restore Drill
```bash
bash ops/scripts/linux/backup-and-monitor.sh ./backups
```
Both restore drills restore `synapse.pgdump` into a disposable `synapse_restore_drill` database, verify `SELECT count(*) FROM users;`, verify tar archive readability (`tar -tzf`), and drop the disposable DB cleanly.

## 6. Start / Stop Commands (WSL2 Local / Dev)

```bash
# Start stack (do NOT pass -v to down!)
docker compose -f docker-compose.yml -f docker-compose.dev.yml up -d --build

# Check health
docker compose -f docker-compose.yml -f docker-compose.dev.yml ps

# Verify /_synapse/ is blocked through Nginx (expect HTTP 404)
curl -i http://127.0.0.1:8080/_synapse/admin/v1/server_version

# Verify Matrix Client-Server API still works through Nginx (expect HTTP 200)
curl -sS http://127.0.0.1:8080/_matrix/client/versions

# Stop stack cleanly (preserves all named volumes)
docker compose -f docker-compose.yml -f docker-compose.dev.yml down
```

## 7. Migration Path to Architecture 5 (Dedicated Ubuntu VPS)

1. Provision Ubuntu 24.04 LTS VPS (4–8 GB RAM, 40–100 GB NVMe SSD, UFW allowing only `22`, `80`, `443`).
2. Take a final consistent backup on WSL2 (`backup-sachat.ps1` or `backup-and-monitor.sh`) with Synapse stopped for zero DB/media skew.
3. Transfer backup archives securely (`scp`/`rsync`) to the VPS.
4. Initialize Docker volumes on the VPS and restore `synapse.pgdump`, `synapse_data.tar.gz`, `sygnal_data.tar.gz`, and `caddy_data.tar.gz`.
5. Configure `.env` with the same `MATRIX_SERVER_NAME`, `ENVIRONMENT=production`, and `SA_CHAT_DOMAIN`.
6. Update DNS `A`/`AAAA` record from Cloudflare Tunnel to the VPS IP (or keep DNS-only / grey cloud to bypass Cloudflare's 100 MB cap).
7. Start with `docker compose -f docker-compose.yml -f docker-compose.prod.yml up -d` and verify `/_matrix/client/versions`, `/_synapse/` returning `404`, and Web Push delivery.
