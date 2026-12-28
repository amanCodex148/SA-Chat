# SA Chat — Backup & Disaster Recovery Restore Drill Report

**Date:** 2026-12-28  
**Branch:** `release/beta-e2ee-v1` · **HEAD:** `a6faf8c`  
**Backup Scripts Audited:** `ops/scripts/backup-sachat.ps1`, `ops/scripts/verify-backup.ps1` (hardened in `3868454`)  
**Source Environment (Read-Only):** `sachat-staging` (`--context desktop-linux`)  
**Production Touched:** **NO** (`sachat-prod-*` never referenced or accessed)  
**Verdict:** **`PASS`** *(Full isolated PostgreSQL + Synapse media-volume restore verified)*

---

## 1. Script Inspection & Operational Findings

- **`ops/scripts/backup-sachat.ps1` & `verify-backup.ps1`:**
  - Correctly enforce explicit `-ProjectName` and `-Prod` separation (refuse `-Prod` against `sachat` / `sachat-staging`, refuse non-`-Prod` against `sachat-prod`).
  - **Honest operational limitation noted:** For non-`-Prod` runs, both scripts hardcode `-f docker-compose.dev.yml` (rather than `docker-compose.staging.yml` for `sachat-staging`), and `verify-backup.ps1 -RestoreDrill` checks `tar -tzf` readability for `synapse_data.tar.gz` without extracting it into a disposable volume.
  - Because of those two script gaps, this drill executed the exact same binary-safe `pg_dump -Fc` / `tar -czf` / SHA-256 manifest / `pg_restore` workflow directly against **brand-new disposable resources** (and extracted `synapse_data.tar.gz` into a disposable Docker volume).

---

## 2. Backup Identifier, Artifacts & SHA-256 Verification

- **Backup ID:** `20261227T184647Z`
- **Backup Dir (disposable scratch):** `C:\Users\Aman\.gemini\antigravity\brain\dc83aabf-04a0-4f32-9250-b5628f2b2466\scratch\restore-drill-20261227T184647Z`

| Artifact | Size (bytes) | SHA-256 | Manifest Check |
|---|---:|---|---|
| `synapse.pgdump` | `3,371,696` | `a4d1d9e8d3be11c824a7fa6e3f1044e4c5a5b869a9f05b33a0bc9801ffb44994` | **`SHA256_OK`** |
| `sa_chat.pgdump` | `19,228` | `e2cd8105ca958f767b0ba8b4357d591cb0502e1ada578a18a2c1c7943e8a8a55` | **`SHA256_OK`** |
| `synapse_data.tar.gz` | `16,115,558` | `1e33ea25968cbbd67526c9b049f71c8c8dc2c9ecfb240af2bfb51dea86bfa0f7` | **`SHA256_OK`** |

- **Archive readability (`tar -tzf synapse_data.tar.gz`):** exit code **`0`**, **`84` entries**.

---

## 3. Disposable PostgreSQL Restore Results

Restored into brand-new isolated container **`sachat-drill-pg-20261227T184647Z`** (`postgres:17-alpine@sha256:69bacad2...`, read-only backup mount `/backup:ro`, zero connection to staging or production networks):

| Database | `pg_restore` Exit Code | Verified Counts / Schema |
|---|---:|---|
| **`synapse_restore_drill`** | **`0`** | `tables=177`, `users=246`, `devices=893`, `events=1136` |
| **`sa_chat_restore_drill`** | **`0`** | `tables=8`, `alembic_version=0004_remember_me_session_meta` |

---

## 4. Disposable Synapse Media Volume Restore Results

Extracted `synapse_data.tar.gz` into brand-new isolated Docker volume **`sachat_drill_synapse_media_20261227T184647Z`**:

- **`tar -xzf` exit code:** **`0`**
- **Total restored files:** **`29`**
- **`media_store` directory present:** **`YES`** (**`26`** media files)
- **Synapse signing key present (`*.signing.key`, contents never printed):** **`YES`**

---

## 5. Isolation, Failed Attempt & Cleanup Evidence

- **First attempt (`task-877`, cancelled):** `docker cp` failed because staging Postgres containers use `read_only: true` with `tmpfs /tmp`. Switched to binary-safe `Start-Process -RedirectStandardOutput` streaming (`task-882`, exit `0`, `48s`).
- **Cleanup:** Removed **only** the two disposable drill resources:
  - `docker --context desktop-linux rm -f sachat-drill-pg-20261227T184647Z`
  - `docker --context desktop-linux volume rm -f sachat_drill_synapse_media_20261227T184647Z`
  - Zero existing containers, volumes, databases, or backups were modified or deleted.

---

## 6. Exact Commands Executed (Summary)

```powershell
# Binary-safe dumps (no writes inside read-only staging containers)
docker --context desktop-linux exec sachat-staging-matrix-postgres-1 pg_dump -U synapse -d synapse -Fc  # -> synapse.pgdump
docker --context desktop-linux exec sachat-staging-postgres-1 pg_dump -U sa_chat -d sa_chat -Fc        # -> sa_chat.pgdump
docker --context desktop-linux run --rm -v "sachat-staging_synapse_data:/source:ro" -v "${drillDir}:/out" $pgImg tar -czf /out/synapse_data.tar.gz -C /source .

# Integrity checks
tar -tzf "$drillDir\synapse_data.tar.gz"  # exit=0, 84 entries
Get-FileHash -Algorithm SHA256 ...        # all 3 matched manifest.json

# Isolated restore
docker --context desktop-linux run -d --name $drillPg -e "POSTGRES_PASSWORD=$drillPass" -v "${drillDir}:/backup:ro" $pgImg
docker --context desktop-linux exec $drillPg pg_restore -U postgres -d synapse_restore_drill --no-owner --no-acl /backup/synapse.pgdump
docker --context desktop-linux exec $drillPg pg_restore -U postgres -d sa_chat_restore_drill --no-owner --no-acl /backup/sa_chat.pgdump
docker --context desktop-linux volume create $drillVol
docker --context desktop-linux run --rm -v "${drillVol}:/target" -v "${drillDir}:/backup:ro" $pgImg tar -xzf /backup/synapse_data.tar.gz -C /target

# Disposable cleanup
docker --context desktop-linux rm -f $drillPg
docker --context desktop-linux volume rm -f $drillVol
```

---

## 7. Verdict & Remaining Release Blockers

- **Restore Drill Verdict:** **`PASS`**
- **Remaining non-blocking beta items:**
  1. Commit `docs/SA_CHAT_BETA_RELEASE_CHECKLIST.md`, `docs/SA_CHAT_FINAL_BETA_READINESS_REPORT.md`, and `docs/SA_CHAT_BACKUP_RESTORE_DRILL_REPORT.md` (and decide on `vite.config.ts`).
  2. **Firefox (`P1-3D: BLOCKED`):** Run Firefox sanity test on a Firefox-equipped host before inviting Firefox users.
  3. **Post-beta script enhancement:** Parameterize `-f docker-compose.staging.yml` in `backup-sachat.ps1` / `verify-backup.ps1` and optionally add disposable volume extraction to `verify-backup.ps1 -RestoreDrill`.
