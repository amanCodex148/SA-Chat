# SA Chat — Phase 1: Isolated Production Infrastructure Scaffold (`sachat-prod` / `sachat.me`)

> **Status:** Scaffold & static validation only. Production Synapse has **not** been initialized and legacy `sachat` (`localhost`) remains completely untouched.

## 1. Architecture Decisions

- **Hosting (temporary):** WSL2 Ubuntu + existing named Cloudflare Tunnel `sachat-wsl`.
- **Production Matrix identity:** `sachat.me` (`https://sachat.me/`), **immutable** once `sachat-prod` initializes its PostgreSQL database.
- **Compose project name:** `sachat-prod` (standalone [docker-compose.prod.yml](../../docker-compose.prod.yml) — never combined with `docker-compose.yml` or `docker-compose.dev.yml`).
- **Federation policy:** **Closed initially**.
- **Migration scope:** Fresh production accounts and rooms; legacy `localhost` preserved read-only for historical reference.

## 2. Closed Federation vs. Disabled Client Access

| Path | Behavior in `sachat-prod` | Purpose |
|---|---|---|
| `/.well-known/matrix/client` | `200` JSON `{"m.homeserver":{"base_url":"https://sachat.me"}}` | Client-Server discovery for SA Chat & Matrix clients |
| `/_matrix/client/*` & `/_matrix/media/*` | Proxied to `synapse:8008` | **Enabled** — authenticated client login, sync, E2EE, messaging, media |
| `/.well-known/matrix/server` | `404` | **Closed federation** — no external homeserver delegation |
| `/_matrix/federation/*` | `404` (and Synapse listener `resources: [client]` only) | **Closed federation** — defense-in-depth at both Nginx and Synapse |
| `/_synapse/*` | `404` | **Private admin API** — host-local `docker compose exec` only |
| `/api/*` & `/ws` | `404` | Dormant legacy FastAPI backend not deployed in `sachat-prod` |

Closed federation blocks **server-to-server traffic** from other Matrix homeservers while leaving normal **client-to-server API traffic** (`/_matrix/client/*`) fully functional for users on `sachat.me`.

## 3. Future Cloudflare Tunnel + Caddy Edge Routing

```text
Internet
  -> Cloudflare DNS (sachat.me)
  -> Named Tunnel `sachat-wsl`
  -> localhost Caddy (`127.0.0.1:18443`, `sachat.me`)
  -> sachat-prod Nginx (`web:8080`, ops/nginx/prod.conf)
  -> sachat-prod Synapse (`synapse:8008`, sachat_prod_internal)
     \-> sachat-prod Sygnal (`172.30.251.10:5000`, sachat_prod_push_net)
```

- **Tunnel target:** Target only the hardened localhost Caddy edge (`127.0.0.1:18443` with Cloudflare Origin CA cert + `originServerName: sachat.me` and `noTLSVerify: false`). Never disable TLS verification. Do **not** point Cloudflare Tunnel directly at Synapse (`8008`), PostgreSQL (`5432`), or legacy `sachat` ports (`8080`/`8443`).
- **Trusted client-IP header chain:**
  `Cloudflare (sets CF-Connecting-IP)` → `cloudflared` → `Caddy (172.30.252.10; trusted_proxies static 172.30.252.1; client_ip_headers CF-Connecting-IP; overwrites X-Real-IP & X-Forwarded-For)` → `Nginx (set_real_ip_from 172.30.252.10 ONLY)` → `Synapse (x_forwarded: true)`.
  No broad RFC1918 trust ranges are configured in production Caddy or Nginx.
- **No public DB/admin ports:** `matrix-postgres`, `synapse`, `sygnal`, and `web` expose **zero** host ports.
- **Cloudflare 100 MB upload limitation:** Client enforces **90 MB** plaintext (`src/matrixChat.ts`), Synapse enforces **98M** (`homeserver.prod.yaml`), and Nginx enforces **100m** (`ops/nginx/prod.conf`) so encrypted payloads stay below Cloudflare Free/Pro's hard 100 MB edge ceiling.

## 4. Network & Volume Isolation

| Resource | Legacy (`sachat`) | Staging (`sachat-staging`) | Production (`sachat-prod`) |
|---|---|---|---|
| Default/Internal Network | `sachat_default` (`172.18.0.0/16`) | `sachat-staging_default` (`172.19.0.0/16`) | `sachat_prod_internal` (Docker bridge) |
| Push Network | `sachat_push_net` (`172.30.250.0/28`) | — | `sachat_prod_push_net` (`172.30.251.0/28`, `internal: true`) |
| Sygnal Static IP | `172.30.250.10` | — | `172.30.251.10` |
| Synapse Push IP | `172.30.250.2` | — | `172.30.251.2` |
| Host Edge Ports | `8080`, `8443`, `8008`, `8000` | `9080`, `9443` | `127.0.0.1:18081`, `127.0.0.1:18443` |
| Synapse DB Volume | `sachat_matrix_postgres_data` | `sachat-staging_matrix_postgres_data` | `sachat_prod_matrix_postgres_data` |
| Synapse Data Volume | `sachat_synapse_data` | `sachat-staging_synapse_data` | `sachat_prod_synapse_data` |
| Signing Key Path | `/data/sa-chat.signing.key` | — | `/data/sachat.me.signing.key` |
| Sygnal Data Volume | `sachat_sygnal_data` | `sachat-staging_sygnal_data` | `sachat_prod_sygnal_data` |
| Sygnal Public Volume | `sachat_sygnal_public` | `sachat-staging_sygnal_public` | `sachat_prod_sygnal_public` |
| Caddy Data/Config | `sachat_caddy_data` / `_config` | `sachat-staging_caddy_data` / `_config` | `sachat_prod_caddy_data` / `_config` |

## 5. Secret Generation (Run Later During Approved Phase 2)

Copy `.env.prod.example` to `.env.prod` (outside git, `chmod 600`) and generate fresh secrets:

```bash
cp .env.prod.example .env.prod
chmod 600 .env.prod
# Generate fresh random password for SYNAPSE_DB_PASSWORD:
openssl rand -hex 32
```

Synapse generates `/data/sachat.me.signing.key` and `/data/registration_shared_secret` on first startup inside `sachat_prod_synapse_data`. Sygnal generates `/data/vapid_private.pem` on first startup inside `sachat_prod_sygnal_data`. Store an encrypted backup of `.env.prod` separately from backup tarballs.

## 6. Backup, Verification & Isolated Restore Commands

All scripts require **explicit** project selection (`sachat` vs `sachat-prod`) and refuse mismatched combinations.

### Legacy (`sachat`) Backup & Verification (PowerShell)
```powershell
powershell -ExecutionPolicy Bypass -File ops\scripts\backup-sachat.ps1 -ProjectName sachat -BackupRoot .\backups\sachat
powershell -ExecutionPolicy Bypass -File ops\scripts\verify-backup.ps1 -ProjectName sachat -BackupDir .\backups\sachat\<BACKUP_ID> -RestoreDrill
```

### Production (`sachat-prod`) Backup & Verification (PowerShell)
```powershell
powershell -ExecutionPolicy Bypass -File ops\scripts\backup-sachat.ps1 -Prod -ProjectName sachat-prod -BackupRoot .\backups\sachat-prod
powershell -ExecutionPolicy Bypass -File ops\scripts\verify-backup.ps1 -Prod -ProjectName sachat-prod -BackupDir .\backups\sachat-prod\<BACKUP_ID> -RestoreDrill
```

### Production (`sachat-prod`) Backup & Verification (Linux / WSL2)
```bash
PROJECT_NAME=sachat-prod bash ops/scripts/linux/backup-and-monitor.sh ./backups/sachat-prod [offsite_dest]
```

### Production Restore into Isolated Resources (High-Level)
1. Stop `sachat-prod` writers (`docker compose -p sachat-prod --env-file .env.prod -f docker-compose.prod.yml stop synapse web`).
2. Restore `synapse_data.tar.gz` into `sachat_prod_synapse_data`, `sygnal_data.tar.gz` into `sachat_prod_sygnal_data`, and `caddy_data.tar.gz` into `sachat_prod_caddy_data` using a disposable container.
3. Restore `synapse.pgdump` into `synapse_prod` (`pg_restore --clean --if-exists --no-owner --no-acl -U synapse_prod -d synapse_prod`).
4. Start `sachat-prod` and run health, `/_matrix/client/versions`, `/_synapse/` → `404`, and `/.well-known/matrix/client` checks.
