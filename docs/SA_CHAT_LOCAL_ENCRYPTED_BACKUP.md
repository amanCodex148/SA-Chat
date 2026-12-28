# SA Chat — Local Encrypted Backup Architecture (`I:\Server Storage`)

**Date:** 2026-12-28  
**Branch:** `release/beta-e2ee-v1` · **Release Commit:** `891f7dc`  
**Target Destination:** `I:\Server Storage\SA-Chat-Backups\sachat-prod`  
**Status:** **`AWAITING OWNER age1... PUBLIC RECIPIENT KEY`**

---

## 1. Verified Physical Disk & Failure-Domain Mapping

Verified via `Get-Volume`, `Get-Partition`, and `Get-Disk`:

| Drive | Volume Label | FS | Size (GB) | Free (GB) | Physical Disk | Failure Domain |
|---|---|---|---:|---:|---|---|
| `C:\` | *(OS)* | NTFS | `156.44` | `25.71` | **Disk 0** (`Foxin 256GB SATA`, Partition 3) | **Host + Disk 0** |
| `H:\` | `Projects` | NTFS | `10.00` | `7.83` | **Disk 0** (`Foxin 256GB SATA`, Partition 5) | **Host + Disk 0** (primary backup) |
| **`I:\`** | **`Server Storage`** | **NTFS** | **`40.00`** | **`39.86`** | **Disk 0** (`Foxin 256GB SATA`, Partition 6) | **Host + Disk 0** (**NOT** physically separate from `C:` / `H:`!) |
| **`F:\`** | **`Aman Backup`** | NTFS | `201.18` | `108.65` | **Non-Disk-0** (separate physical drive) | **Host** (separate disk from Disk 0; **NOT** off-site) |

> **Important Failure-Domain Reality:**
> - **Disk 0 failure** simultaneously loses `C:\`, `H:\`, **and `I:\`** — only `F:\` survives Disk 0 failure.
> - **Host loss / theft / fire / ransomware** can lose `C:\`, `H:\`, `I:\`, **and `F:\`** — true off-site protection is **NOT PROVIDED** by `I:\` or `F:\`.

---

## 2. Encryption Configuration & Key Ownership

- **Tool:** `age` (`C:\Users\Aman\AppData\Local\Microsoft\WinGet\Links\age.exe`, already installed).
- **Script:** [encrypt-backup-age.ps1](file:///h:/SA%20Chat/ops/scripts/encrypt-backup-age.ps1) (encrypts every artifact + `manifest.json` using **asymmetric `age -r <age1_public_key>`**, verifies plaintext & encrypted SHA-256 checksums, stages atomically, never overwrites completed generations, never accepts private keys).
- **Key ownership:** The release owner generates their keypair **offline** (`age-keygen -o <offline-key.txt>`), keeps the `AGE-SECRET-KEY-...` private key in **two protected offline locations**, and provides **only** the public recipient string (`age1...`).

---

## 3. Repeatable Workflow (Once Owner Provides `age1...` Public Key)

```powershell
# Encrypt and verify backup generation 20261227T191420Z into I:\Server Storage\SA-Chat-Backups\sachat-prod
.\ops\scripts\encrypt-backup-age.ps1 `
  -SourceBackupDir "H:\SA Chat\backups\sachat-prod\20261227T191420Z" `
  -AgeRecipient "age1<your-public-recipient-key>" `
  -TargetRoot "I:\Server Storage\SA-Chat-Backups\sachat-prod"
```

### Offline Decrypt & Disposable Restore Procedure
1. Read `.age` files from `I:\Server Storage\SA-Chat-Backups\sachat-prod\<backup_id>\`.
2. Verify SHA-256 hashes against `encrypted_manifest.json`.
3. Decrypt to a disposable folder using the owner's offline identity key:
   ```powershell
   age -d -i <offline-age-key.txt> -o <artifact> <artifact>.age
   ```
4. Run `pg_restore --list synapse.pgdump` and restore into a disposable PostgreSQL container.
5. Extract `synapse_data.tar.gz` into a disposable volume and confirm `sachat.me.signing.key` and `media_store/` exist (never print key contents).
6. Clean up disposable drill resources only.

---

## 4. Target RPO / RTO

- **RPO:** `≤ 24h` (daily backup cadence).
- **RTO:** `≤ 1h` (local decrypt + `pg_restore` + volume extract + compose start).
