# SA Chat — Production Backup Content Validation Report

**Date:** 2026-12-28  
**Backup ID:** `20261227T191420Z`  
**Primary:** `H:\SA Chat\backups\sachat-prod\20261227T191420Z`  
**Secondary:** `F:\SA-Chat-Backups\sachat-prod\20261227T191420Z`  
**Mode:** Strictly **read-only** (zero secrets/keys printed, zero container/DB/volume/`.env`/backup edits)  
**Overall Verdict:** **`PASS`**

---

## 1. Check Matrix

| # | Check | Verdict | Evidence |
|---|---|---|---|
| **1** | `pg_restore --list` on `synapse.pgdump` | **`PASS`** | Exit code **`0`** · `entries=826`, `tables=357` (schema + data entries), `table_data=177`, `indexes=222`. |
| **2** | Volume archive readability (`tar -tzf`) | **`PASS`** | All 6 `.tar.gz` archives listed cleanly with exit code `0`. |
| **3** | Small archive investigation | **`PASS`** | All 3 small sizes are structurally expected (see Section 2). |
| **4** | Synapse `media_store/` directory | **`PASS`** | `./media_store/` exists inside `synapse_data.tar.gz` (empty because `sachat-prod` has no uploaded media yet). |
| **5** | Production Synapse signing key backup | **`PASS`** | `./sachat.me.signing.key` exists inside `synapse_data.tar.gz` (contents never printed); `./registration_shared_secret` and `./homeserver.yaml` also present. |
| **6** | Production config snapshot (no secrets) | **`PASS`** | `config_snapshot.tar.gz` contains all 17 non-secret Compose/Nginx/Caddy/Synapse/Sygnal/Alembic files; excludes `.env.prod` and Origin CA private key (Origin CA cert/key remain mounted externally in `ops/caddy/certs/`). |
| **7** | Primary vs `F:\` inventory & SHA-256 parity | **`PASS`** | **8/8 files `match=True`** (7 artifacts + `manifest.json`), identical sizes and SHA-256 digests. |
| **8** | Missing or truncated artifacts | **`PASS`** | Zero missing or truncated files. |

---

## 2. Small Archive Listings & Explanations

- **`synapse_data.tar.gz` (`1,079` bytes):**
  ```text
  ./
  ./registration_shared_secret
  ./sachat.me.signing.key
  ./homeserver.yaml
  ./media_store/
  ```
  *Explanation:* Small because `./media_store/` is currently empty (no uploaded media on `sachat-prod`). All critical Synapse identity/config files are present and intact.
- **`sygnal_data.tar.gz` (`768` bytes):** `./vapid_private.pem`, `./sygnal.yaml`
- **`sygnal_public.tar.gz` (`325` bytes):** `./vapid.json`
- **`caddy_data.tar.gz` (`317` bytes):** `./caddy/last_clean.json`, `./caddy/locks/`, `./caddy/instance.uuid`  
  *Explanation:* Small because TLS uses the externally mounted Cloudflare Origin CA certificate/key (`ops/caddy/certs/sachat.me.{crt,key}`), not ACME-managed certs in `/data`.
- **`caddy_config.tar.gz` (`960` bytes):** `./caddy/autosave.json`

---

## 3. Primary vs Secondary (`F:\`) Parity

| File | Primary Size | Secondary Size | SHA-256 Match |
|---|---:|---:|---|
| `synapse.pgdump` | `546,483` | `546,483` | **`True`** |
| `synapse_data.tar.gz` | `1,079` | `1,079` | **`True`** |
| `sygnal_data.tar.gz` | `768` | `768` | **`True`** |
| `sygnal_public.tar.gz` | `325` | `325` | **`True`** |
| `caddy_data.tar.gz` | `317` | `317` | **`True`** |
| `caddy_config.tar.gz` | `960` | `960` | **`True`** |
| `config_snapshot.tar.gz` | `11,816` | `11,816` | **`True`** |
| `manifest.json` | `2,204` | `2,204` | **`True`** |

---

## 4. Note for Separate Recovery Step

The externally mounted Cloudflare Origin CA cert/key (`ops/caddy/certs/sachat.me.crt` and `sachat.me.key`) are intentionally excluded from `config_snapshot.tar.gz` (no private keys in non-secret snapshots). Keep a separate offline backup of those files alongside `.env.prod`.

**Stopped after content validation.** No production recovery actions performed. Waiting for explicit release-owner authorization for **Phases 2–7**.
