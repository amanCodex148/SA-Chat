# SA Chat — Phase 1 Production Backup Execution Report

**Date:** 2026-12-28  
**Branch:** `release/beta-e2ee-v1` · **HEAD:** `891f7dc`  
**Project:** `sachat-prod` (`docker-compose.prod.yml`)  
**Backup ID:** **`20261227T191420Z`**  
**Created (UTC):** `2026-12-27T19:14:20.3252616Z`  
**Verdict:** **`PASS`** *(Phase 1 complete — stopped before Phase 2 per authorization)*

---

## 1. Destination & Physical Disk Verification

- **Authorized interim path:** `F:\SA-Chat-Backups\sachat-prod` (waiver applies to recovery window only, **not** beta invitations).
- **Free capacity:** **`108.65 GB`**
- **Disk isolation:** `Get-Partition -DriveLetter F` returned non-Disk-0 (`NOT_ON_DISK_0_SEPARATE_BUS`; separate from `C:\`, `H:\`, and `I:\` on Disk 0 `Foxin 256GB SATA`).
- **Write probe:** `F_WRITABLE=TRUE`
- **`.env.prod` update:** Updated only `SA_CHAT_OFFSITE_BACKUP_DIR=F:\SA-Chat-Backups\sachat-prod`; zero other values printed or changed.

---

## 2. Sanitized NTFS ACL Verification

Applied `icacls F:\SA-Chat-Backups\sachat-prod /inheritance:r /grant:r ...`:

```text
F:\SA-Chat-Backups\sachat-prod BUILTIN\Administrators:(OI)(CI)(F)
                               NT AUTHORITY\SYSTEM:(OI)(CI)(F)
                               AMAN\Aman:(OI)(CI)(F)
Successfully processed 1 files; Failed processing 0 files
```

Inheritance disabled; no `Users` or `Everyone` read access.

---

## 3. Backup Artifact Inventory & SHA-256 Results

- **Primary location:** `H:\SA Chat\backups\sachat-prod\20261227T191420Z`
- **Separate-disk copy:** `F:\SA-Chat-Backups\sachat-prod\20261227T191420Z`
- **Manifest status:** `complete` · `environment: production` · `project_name: sachat-prod` · `offsite_destination_configured: true`

| Artifact | Kind | Source | Size (bytes) | SHA-256 | Primary Verify | `F:\` Copy Verify |
|---|---|---|---:|---|---|---|
| `synapse.pgdump` | `postgres_custom_dump` | `matrix-postgres` | `546,483` | `a5a08d5814b1ad3276fe3b274456fb8d1d1058e43af28e76f1dc8d07b3f0e82a` | **`PASS`** | **`PASS`** |
| `synapse_data.tar.gz` | `volume_tar_gz` | `sachat_prod_synapse_data` | `1,079` | `5e1451c900f55ce40f90edc83b13bd400d846f9a934f2bc1a6192970fdfd5476` | **`PASS`** | **`PASS`** |
| `sygnal_data.tar.gz` | `volume_tar_gz` | `sachat_prod_sygnal_data` | `768` | `492091f8f218def1e3f7545c0a75b2b7357245b405d33bcb4fd92149e7beb1eb` | **`PASS`** | **`PASS`** |
| `sygnal_public.tar.gz` | `volume_tar_gz` | `sachat_prod_sygnal_public` | `325` | `261de03613786dd26a933f1e2a61c84e8e5d0e37673988a7f15c094d66791f56` | **`PASS`** | **`PASS`** |
| `caddy_data.tar.gz` | `volume_tar_gz` | `sachat_prod_caddy_data` | `317` | `bc7e495a336e20d68aca66520ba4ec3af21862250004b2f3a4f57765db005b4a` | **`PASS`** | **`PASS`** |
| `caddy_config.tar.gz` | `volume_tar_gz` | `sachat_prod_caddy_config` | `960` | `d4de3380ef3f1828b4585034c8fb11705fc644f6455821ea6b9fb5223ddcea58` | **`PASS`** | **`PASS`** |
| `config_snapshot.tar.gz` | `non_secret_config` | non-secret configs | `11,816` | `6319f8ae4612d8172a981fa913e9b84ce4d9d59f57001adf159e76d5154ad8ca` | **`PASS`** | **`PASS`** |

---

## 4. Verification Commands Executed

- `ops\scripts\backup-sachat.ps1 -Prod -ProjectName sachat-prod -BackupRoot "h:\SA Chat\backups\sachat-prod" -OffsiteDestination "F:\SA-Chat-Backups\sachat-prod"` → **exit code `0`** (`24s`)
- `ops\scripts\verify-backup.ps1 -Prod -ProjectName sachat-prod -BackupDir "h:\SA Chat\backups\sachat-prod\20261227T191420Z"` → **7/7 `[PASS]`**
- `ops\scripts\verify-backup.ps1 -Prod -ProjectName sachat-prod -BackupDir "F:\SA-Chat-Backups\sachat-prod\20261227T191420Z"` → **7/7 `[PASS]`**

---

## 5. Stop Confirmation

Stopped strictly after **Phase 1**.
- **No** production containers were started, stopped, restarted, or recreated.
- **No** images were built or pruned.
- **No** databases or Docker volumes were modified.
- Waiting for explicit release-owner authorization to proceed with **Phases 2–7** (preserve `sachat-prod-web:ed79422`, start `synapse-1`, rebuild `sachat-prod-web:891f7dc` and recreate `web-1`, start `caddy-1`, run acceptance smoke tests).
