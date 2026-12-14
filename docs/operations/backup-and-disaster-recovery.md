# SA Chat Backup, Disaster Recovery & Observability Runbook

## 1. Durable Data Ownership

| Volume | Service | Durability | Contents |
| --- | --- | --- | --- |
| `sachat_postgres_data` | `postgres` | **Durable (Critical)** | Users, devices, refresh sessions, conversations, message envelopes, `stored_files` metadata |
| `sachat_matrix_postgres_data` | `matrix-postgres` | **Durable (Critical)** | Synapse rooms, E2EE device keys, cross-signing keys, events, media metadata |
| `sachat_synapse_data` | `synapse` | **Durable (Critical)** | `media_store/`, `sa-chat.signing.key`, `registration_shared_secret`, `homeserver.yaml` |
| `sachat_sa_files` | `api` | **Durable (Critical)** | Encrypted attachment blobs (`/app/var/uploads`) |
| `sachat_redis_data` | `redis` | Recoverable (AOF) | Sliding-window rate-limit counters and ephemeral Pub/Sub state |
| `sachat_caddy_data` / `sachat_caddy_config` | `caddy` | Operational | ACME TLS certificates / internal CA & runtime config |

## 2. Synapse Database & Media Store Consistency

- `synapse.pgdump` (PostgreSQL) and `synapse_data.tar.gz` (`media_store/`) are tightly coupled:
  - If `synapse.pgdump` is newer than `synapse_data`, DB rows can reference media files not yet in the archive.
  - If `synapse_data` is newer, unreferenced media files exist on disk.
- `ops/scripts/backup-sachat.ps1` captures `synapse.pgdump` and `sachat_synapse_data` back-to-back in the same backup window and records a shared `manifest.json`. For zero-skew production snapshots, pause `synapse` writes (`docker compose stop synapse`) during the snapshot window.
- **Security**: `synapse_data.tar.gz` includes `/data/homeserver.yaml` (which holds the Synapse DB password) and signing keys. Store backups with restrictive permissions and encrypt before off-site transfer. `.env` is explicitly excluded from `config_snapshot.tar.gz`.

## 3. Running Backups, Retention & Verification

```powershell
# Create a verified backup (with optional off-host replication and GFS retention):
powershell -ExecutionPolicy Bypass -File ops\scripts\backup-sachat.ps1 -BackupRoot .\backups -OffsiteDestination \\backup-nas\sa-chat -ApplyRetention

# Preview retention pruning without deleting anything:
powershell -ExecutionPolicy Bypass -File ops\scripts\retention-sachat.ps1 -BackupRoot .\backups -KeepDaily 7 -KeepWeekly 4 -KeepMonthly 6 -DryRun

# Verify manifest SHA-256 checksums + run a disposable PostgreSQL restore drill:
powershell -ExecutionPolicy Bypass -File ops\scripts\verify-backup.ps1 -BackupDir .\backups\<BACKUP_ID> -RestoreDrill
```

- **Accidental deletion safeguards**: `retention-sachat.ps1` always protects the newest valid backup, protects any backup younger than `MinAgeHours` (`24h` default), and only touches timestamped directories containing `manifest.json`.
- **Off-host note**: Local backups on the same host protect against logical errors/accidental deletes, **not** host/disk loss. Always configure `-OffsiteDestination` (or external encrypted sync) for true disaster recovery.

## 4. Disaster Recovery Restore Sequence

1. Stop `api`, `synapse`, `web`, and `caddy` (`docker compose stop api synapse web caddy`). Never run `docker compose down -v` unless intentionally recreating volumes from backup.
2. Verify the target backup with `verify-backup.ps1 -BackupDir <dir>`.
3. Restore `sa_chat` (`pg_restore -U sa_chat -d sa_chat --clean --if-exists`) and `synapse` (`pg_restore -U synapse -d synapse --clean --if-exists`).
4. Restore `sachat_synapse_data` and `sachat_sa_files` from `synapse_data.tar.gz` and `sa_files.tar.gz`.
5. Run `docker compose run --rm migrate` and bring up `api`, `synapse`, `web`, and `caddy`.
6. Validate `/health`, `/health/ready`, and `/_matrix/client/versions`.

## 5. Observability

- `GET /health`: Liveness + PostgreSQL `SELECT 1` (`200` or `503`).
- `GET /health/ready`: Readiness across PostgreSQL, Redis `PING`, and `UPLOAD_DIR` (`200` or `503` with per-dependency `checks`).
- Structured HTTP access logs (`sa_chat.access`): logs `method`, `path`, `status`, `duration_ms`, and `request_id` (`X-Request-ID`), never logging tokens, cookies, passwords, or ciphertext.
