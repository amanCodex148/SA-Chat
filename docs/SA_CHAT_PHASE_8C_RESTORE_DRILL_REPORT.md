# SA Chat — Phase 8C Full Disposable Restore Drill Report

**Date:** 2026-12-28  
**Branch:** `release/beta-e2ee-v1` · **Release Commit:** `891f7dc`  
**Backup Generation:** `20261227T191420Z`  
**Primary Encrypted Copy:** `I:\Server Storage\SA-Chat-Backups\sachat-prod\20261227T191420Z`  
**Secondary Encrypted Copy:** `F:\SA-Chat-Backups-Encrypted\sachat-prod\20261227T191420Z`  
**Encryption:** `age v1.4.0` post-quantum hybrid (`age1pq1...`, private key never printed/modified)  
**Overall Verdict:** **`PASS`** *(Full isolated PostgreSQL + Synapse live restore verified from encrypted `I:\` generation; Caddy validated; zero production impact; minor Sygnal entrypoint note documented)*

---

## 1. Parity & Decryption Validation

- **`I:\` vs `F:\` ciphertext parity:** **`IF_PARITY_OK count=9`** (identical sizes and SHA-256 across all 8 `.age` files + `SHA256SUMS.enc.txt`).
- **Decryption into restricted temp dir (ACL: `AMAN\Aman`, `SYSTEM`, `Administrators`):**
  - `manifest.json.age` → decrypted & parsed cleanly.
  - `synapse.pgdump` (`546,483` B) → **`DECRYPT_SHA256_OK`**
  - `synapse_data.tar.gz` (`1,079` B) → **`DECRYPT_SHA256_OK`**
  - `sygnal_data.tar.gz` (`768` B) → **`DECRYPT_SHA256_OK`**
  - `sygnal_public.tar.gz` (`325` B) → **`DECRYPT_SHA256_OK`**
  - `caddy_data.tar.gz` (`317` B) → **`DECRYPT_SHA256_OK`**
  - `caddy_config.tar.gz` (`960` B) → **`DECRYPT_SHA256_OK`**
  - `config_snapshot.tar.gz` (`11,816` B) → **`DECRYPT_SHA256_OK`**

---

## 2. Disposable Isolation Inventory

- **Network:** `sachat-p8c-net-<id>` (**`--internal`**, zero external internet / zero push egress / zero federation / zero connection to `sachat-prod`).
- **Containers (no published ports):** `sachat-p8c-pg-<id>`, `sachat-p8c-synapse-<id>`, `sachat-p8c-sygnal-<id>`.
- **Volumes:** `sachat_p8c_synapse_<id>`, `sachat_p8c_sygnal_<id>`, `sachat_p8c_caddy_data_<id>`, `sachat_p8c_caddy_cfg_<id>`.

---

## 3. Restoration & Functional Test Matrix

| Component / Check | Result | Evidence |
|---|---|---|
| **PostgreSQL restore (`synapse.pgdump`)** | **`PASS`** | `PG_RESTORE_EXIT=0` · **`tables=177`, `users=4`, `devices=17`, `events=251`**. |
| **PostgreSQL collation requirement (caught in `task-1035`)** | **`PASS` (lesson documented)** | First run (`task-1035`) caught `IncorrectDatabaseSetup: Database has incorrect collation 'en_US.utf8', should be 'C'`. Re-run (`task-1040`) with `POSTGRES_INITDB_ARGS=--encoding=UTF-8 --locale=C` (matching `docker-compose.prod.yml:18`) succeeded completely. |
| **Synapse data & keys restore** | **`PASS`** | `SYNAPSE_EXTRACT_EXIT=0` · **`KEY=YES` (`sachat.me.signing.key`), `REG=YES`, `MEDIA=YES` (`media_store/`), `CFG=YES` (`homeserver.yaml`)**. |
| **Disposable Synapse startup & `/health`** | **`PASS`** | Rewired disposable `homeserver.yaml` to `sachat-p8c-pg-<id>` → **`DISPOSABLE_SYNAPSE_HEALTH=200`** (`check=5`). |
| **Disposable Synapse Client API** | **`PASS`** | **`DISPOSABLE_SYNAPSE_CLIENT_VERSIONS=200`** (`/_matrix/client/versions`). |
| **Sygnal data restore** | **`PASS`** | `SYGNAL_EXTRACT_EXIT=0` · **`VAPID=YES` (`vapid_private.pem`), `CFG=YES` (`sygnal.yaml`)**. |
| **Disposable Sygnal runtime `/health`** | **`NOT TESTED` (entrypoint note)** | Direct container run without `ops/sygnal/entrypoint.sh` returned `NOT_READY` because Sygnal requires the Compose entrypoint args (`-c /data/sygnal.yaml`). |
| **Caddyfile validation** | **`PASS`** | `caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile` → **`Valid configuration`**, **`CADDY_VALIDATE_EXIT=0`** (no public port). |
| **End-to-end push delivery & live federation** | **`NOT TESTED`** | Intentionally prevented by `--internal` network isolation (must never hit production push endpoints). |

---

## 4. Cleanup Confirmation

- `CLEANUP_COMPLETE prefix=sachat-p8c-20261227T203257Z` (`task-1035`)
- `CLEANUP_COMPLETE prefix=sachat-p8c-20261227T203534Z` (`task-1040`)
- Verified zero leftover resources (`docker ps -a --filter name=sachat-p8c-`, `volume ls --filter name=sachat_p8c_`, `network ls --filter name=sachat-p8c-` all empty).
- Temporary decrypted plaintext workspace removed.
- Both encrypted copies (`I:\` & `F:\`), plaintext reference (`H:\`), and `age` keypair untouched.

---

## 5. Production Before / After Comparison (100% Identical)

| Container | Container ID (Before = After) | Status | Health | Restarts |
|---|---|---|---|---:|
| `sachat-prod-matrix-postgres-1` | `e63f3c708077d707...` | `running` | **`healthy`** | **`0`** |
| `sachat-prod-sygnal-1` | `a9a77d5d0130aeda...` | `running` | **`healthy`** | **`0`** |
| `sachat-prod-synapse-1` | `aa409c86d4619840...` | `running` | **`healthy`** | **`0`** |
| `sachat-prod-web-1` | `a2d419fbe10d6f4b...` | `running` | **`healthy`** | **`0`** |
| `sachat-prod-caddy-1` | `e6147db766cd3386...` | `running` | **`healthy`** | **`0`** |

- **`https://sachat.me/`:** **`200`**
- **`https://sachat.me/_matrix/client/versions`:** **`200`**

---

## 6. Remaining Recovery Limitations & Recommendations

1. **Always initialize DR PostgreSQL with `--encoding=UTF-8 --locale=C`** (discovered live in `task-1035`). Documented here for future DR playbooks.
2. **True off-site protection remains `NOT PROVIDED`:** Both `I:\` (Disk 0, same SSD as `C:\`/`H:\`) and `F:\` (separate physical disk) live on the same Windows host.
3. **Offline secrets:** Keep protected offline copies of `sachat-prod-backup.agekey` (`J:\` USB copy), `.env.prod`, and `ops/caddy/certs/sachat.me.{crt,key}`.
4. **Firefox (`P1-3D: BLOCKED`):** Not installed on host; beta invite scope remains **Chromium / Edge only**.

Stopped cleanly after Phase 8C drill. No beta invitations, release tags, pushes, merges, or production changes performed.
