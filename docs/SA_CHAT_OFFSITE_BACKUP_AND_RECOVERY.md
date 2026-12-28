# SA Chat — Off-Site Encrypted Backup & Recovery Architecture

**Date:** 2026-12-28  
**Branch:** `release/beta-e2ee-v1` · **Release Commit:** `891f7dc`  
**Production Stack:** `sachat-prod` (`https://sachat.me`)  
**Status:** **`DESIGNED — AWAITING OFF-SITE STORAGE ACTIVATION (PHASE 8A)`**

---

## 1. Architecture & Target Provider

- **Primary local backup (active):** `H:\SA Chat\backups\sachat-prod\<backup_id>`
- **Separate-disk local copy (active, interim):** `F:\SA-Chat-Backups\sachat-prod\<backup_id>` (`108.65 GB` free, non-Disk-0, restrictive NTFS ACLs)
- **Target off-site provider (recommended):** **Cloudflare R2** private bucket (e.g. `sachat-prod-backups-enc`) on the connected Cloudflare account (`29ec655aea779ca3572b8f670994122c`).
  - *Current status:* **Not yet enabled** (`HTTP 403` / code `10042`: `"Please enable R2 through the Cloudflare Dashboard."`).
  - *Zero egress fees*, S3-compatible API, Object Lock / bucket retention support, independent from the Windows host.

```text
sachat-prod (Docker)
  └─> backup-sachat.ps1 -Prod
        ├─> Primary local: H:\SA Chat\backups\sachat-prod\<backup_id>\
        ├─> Secondary disk: F:\SA-Chat-Backups\sachat-prod\<backup_id>\
        └─> age encryption (public recipient key ONLY on host)
              ├─> synapse.pgdump.age
              ├─> synapse_data.tar.gz.age  (contains sachat.me.signing.key + media_store/)
              ├─> sygnal_data.tar.gz.age   (contains vapid_private.pem)
              ├─> sygnal_public.tar.gz.age
              ├─> caddy_data.tar.gz.age
              ├─> caddy_config.tar.gz.age
              ├─> prod_secrets_bundle.tar.gz.age (.env.prod + ops/caddy/certs/sachat.me.{crt,key})
              └─> manifest.json.age + SHA256SUMS.txt
                    └─> HTTPS upload (scoped write/read-only token) -> Cloudflare R2 (private bucket)
```

---

## 2. Encryption Method & Key Ownership

- **Tool:** **`age`** (already installed at `C:\Users\Aman\AppData\Local\Microsoft\WinGet\Links\age.exe`).
- **Mode:** Asymmetric recipient encryption (`age -r <age1_public_key>`).
  - **On the production host:** Store **ONLY** the public recipient string (`age1...`). Never store the `AGE-SECRET-KEY-...` private key on the production host or in the backup bucket.
  - **Key ownership:** Release owner generates the keypair locally using `age-keygen` and stores the private key in **two separate offline locations** (e.g., password manager + offline encrypted USB/paper copy).
  - **Zero plaintext off-site:** Every sensitive artifact — including `synapse.pgdump`, `sachat.me.signing.key`, `vapid_private.pem`, `.env.prod`, and Origin CA key — is encrypted client-side **before** leaving the host.

---

## 3. Credential Storage & Least-Privilege Access

- **R2 API Token scope:** Dedicated token scoped **exclusively** to the single backup bucket (`Object Read & Write`), never Account Admin.
- **Upload client:** `rclone` (not yet installed) or S3-compatible uploader configured with credentials stored outside Git (never committed, never echoed in logs).
- **Restore verification:** Uses a separate download-only step into a disposable directory; decrypts with the owner's offline `age` identity key.

---

## 4. Replication, Integrity & Failure Handling

1. Run local backup: `ops\scripts\backup-sachat.ps1 -Prod -ProjectName sachat-prod`.
2. Verify local manifest SHA-256 (`verify-backup.ps1 -Prod -ProjectName sachat-prod -BackupDir <dir>`).
3. Bundle & encrypt every artifact (plus `.env.prod` & Origin CA certs in an encrypted `prod_secrets_bundle.tar.gz.age`) with `age -r <PUBLIC_KEY>`.
4. Compute `SHA256SUMS.enc.txt` over all `.age` files.
5. Upload to `r2:<bucket>/sachat-prod/<backup_id>/` (refuse to overwrite existing generation).
6. Download/head-check remote object list, sizes, and hashes; mark `remote_verified: true` **only after** every object matches.
7. On any failure: abort without deleting the previous known-good local or remote generation, write `UPLOAD_INCOMPLETE.txt` locally, and exit non-zero for alerting.

---

## 5. Retention Policy, RPO & RTO

- **Proposed Retention:** `7` daily, `4` weekly, `6` monthly generations (mirroring `backup-sachat.ps1` defaults). Enable bucket **Object Lock / retention** for the most recent 7 days once the first remote restore drill passes.
- **Never delete** the last known-good recoverable generation.
- **Target RPO:** `≤ 24 hours` (daily scheduled backup; optional `6h` once beta traffic grows).
- **Target RTO:** `≤ 1 hour` (download + `age -d` + `pg_restore` + extract `synapse_data` / `sygnal_data` + `docker compose up -d`).

---

## 6. Remote Restore Procedure (Disposable or DR)

1. Download target generation `<backup_id>` from R2 into an isolated directory.
2. Verify `SHA256SUMS.enc.txt` matches every downloaded `.age` file.
3. Decrypt using offline owner key: `age -d -i <owner-identity.txt> -o <artifact> <artifact>.age`.
4. Verify `manifest.json` SHA-256 checksums for every decrypted artifact.
5. Inspect `pg_restore --list synapse.pgdump` (expect exit `0`).
6. Restore `synapse.pgdump` into a disposable PostgreSQL container (`synapse_restore_drill`) and verify table/user/device/event counts.
7. Extract `synapse_data.tar.gz`, `sygnal_data.tar.gz`, `caddy_data.tar.gz`, and `caddy_config.tar.gz` into disposable volumes and verify presence of `sachat.me.signing.key`, `media_store/`, and `vapid_private.pem` (**never print secret contents**).
8. Remove disposable drill resources only.

---

## 7. Current Backup Status Snapshot

| Field | Status |
|---|---|
| Latest local backup generation | `20261227T191420Z` |
| Local primary + `F:\` verification | **`PASS`** (`7/7` artifacts, `8/8` SHA-256 parity) |
| Client-side encryption tool (`age`) | **`INSTALLED`** (`age.exe`, `age-keygen.exe`) |
| `age` recipient/identity keypair | **`PENDING`** (release owner to generate & store private key offline) |
| Remote off-site destination (R2) | **`BLOCKED`** (enable R2 in Cloudflare Dashboard + scoped token) |
| Remote upload & integrity check | **`NOT STARTED`** (blocked on R2 activation) |
| Last remote encrypted restore drill | **`NOT STARTED`** (blocked on R2 activation) |
| Retention / Object Lock | **`NOT ENABLED`** (enable only after remote restore drill passes) |

---

## 8. Monitoring, Alerting & DR Checklist

- Alert on any non-zero exit code from the scheduled backup/upload job or backup age > `26h`.
- Run a quarterly disposable remote restore drill and record date, generation ID, `pg_restore` exit code, and counts.
- Keep offline copies of: (1) `age` private key, (2) `.env.prod`, (3) Cloudflare Origin CA cert/key.
