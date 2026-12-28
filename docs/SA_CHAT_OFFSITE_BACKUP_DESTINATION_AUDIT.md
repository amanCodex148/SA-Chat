# SA Chat — Off-Site Backup Destination Configuration Audit

**Date:** 2026-12-28  
**Branch:** `release/beta-e2ee-v1` · **HEAD:** `891f7dc`  
**Mode:** Strictly **read-only** (zero `.env.prod` values printed, zero config/container/volume/DB edits, zero backups uploaded, zero software installed)

---

## Executive Summary

**No truly off-site backup destination (NAS, SMB share, or encrypted remote target) is currently configured on this host.**

- `SA_CHAT_OFFSITE_BACKUP_DIR` in `.env.prod` is **blank**.
- `net use` / `Get-SmbMapping` show **zero mapped network shares**.
- `F:\` (**`Aman Backup`**, `108.65 GB` free, separate from Disk 0 `Foxin 256GB SATA`) is the best available **interim separate-disk destination**, but it is **NOT truly off-site** (same physical host).
- `C:\Users\Aman\OneDrive` exists on Disk 0, but **must NOT** be used for raw unencrypted backups because `synapse_data.tar.gz` contains the Synapse signing key and `synapse.pgdump` contains account metadata.

---

## 1. Script Expectation (`ops/scripts/backup-sachat.ps1`)

Lines 169–179 of `ops/scripts/backup-sachat.ps1`:
- Reads `SA_CHAT_OFFSITE_BACKUP_DIR` (or `-OffsiteDestination`).
- Creates `<OffsiteDestination>\<backup_id>` (refuses to overwrite existing folders).
- Copies all artifacts (`synapse.pgdump`, `synapse_data.tar.gz`, `sygnal_*`, `caddy_*`, `config_snapshot.tar.gz`, `manifest.json`) via `Copy-Item`.
- Expects a **mounted filesystem path or SMB UNC share**. It does **not** perform client-side encryption or remote S3/R2 upload natively.

---

## 2. Verified Host Storage Inventory

| Drive | Label | Free GB | Used GB | Physical Disk | Suitability |
|---|---|---:|---:|---|---|
| `C:\` | *(OS)* | `25.71` | `130.73` | Disk 0 (`Foxin 256GB SATA`) | **Unsuitable** — OS disk, same disk as `H:\` |
| `D:\` | *(small)* | `0.33` | `0.02` | — | **Unsuitable** — insufficient space |
| `E:\` | `Aman` | `43.72` | `5.11` | Non-Disk-0 (not listed by `Get-Partition`) | Secondary local disk (not off-site) |
| **`F:\`** | **`Aman Backup`** | **`108.65`** | `92.53` | **Non-Disk-0** (not listed by `Get-Partition`) | **Best interim secondary local disk** (not off-site) |
| `G:\` | `Vijay Singh` | `69.19` | `611.98` | Non-Disk-0 | Personal data drive — avoid mixing |
| `H:\` | `Projects` | `7.83` | `2.17` | Disk 0 (`Foxin 256GB SATA`) | **Unsuitable** — repo drive, low space |
| `I:\` | `Server Storage` | `39.86` | `0.14` | Disk 0 (`Foxin 256GB SATA`) | **Same physical SSD as `C:\` & `H:\`** (not fault-isolated) |
| **SMB / NAS** | *(none)* | — | — | `net use` empty | **Not configured** |
| `C:\Users\Aman\OneDrive` | Cloud sync | `25.71` (C:\) | — | Synced cloud | **UNSAFE for raw unencrypted backups** (contains signing keys & DB dumps) |

---

## 3. Risks & Limitations

- **Same-host risk (`F:\`):** Protects against accidental deletion or Disk 0 (`Foxin 256GB`) SSD failure, **not** against host loss, theft, fire, or ransomware.
- **Unencrypted archives:** `backup-sachat.ps1` produces unencrypted `.pgdump` and `.tar.gz` archives. Any destination outside restrictive local NTFS ACLs must receive **encrypted** archives only.
- **ACL hardening:** `backup-sachat.ps1` applies `icacls` restrictive permissions on the primary backup directory; verify equivalent ACLs on any secondary folder.

---

## 4. Recommended Destination & Required Config Change (NOT Applied)

### Option A — True Off-Site (Recommended for Production / External Beta)
Provision a dedicated SMB/NAS share (with authentication + restrictive ACLs) or an encrypted remote object-storage workflow (`age`/`gpg` + R2/B2/S3/remote host). Example for SMB/NAS:
```ini
SA_CHAT_OFFSITE_BACKUP_DIR=\\<nas-host>\<approved-share>\sachat-prod
```

### Option B — Interim Separate-Disk Recovery Target (Requires Explicit Owner Waiver)
To unblock **Phase 1 production recovery** immediately while true off-site replication is provisioned separately:
```ini
SA_CHAT_OFFSITE_BACKUP_DIR=F:\SA-Chat-Backups\sachat-prod
```
*(After you approve and apply this line to `.env.prod` — or explicitly waive the off-site requirement for this recovery window — recovery can resume at Phase 1.)*

---

## Status

Stopped after read-only audit. **No changes made** to `.env.prod`, containers, images, volumes, databases, or Git branch. Waiting for release-owner approval.
