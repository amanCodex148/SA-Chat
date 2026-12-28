# SA Chat — Production Recovery Report

**Date:** 2026-12-28  
**Branch:** `release/beta-e2ee-v1` · **Release Commit:** `891f7dc`  
**Project:** `sachat-prod` (`docker-compose.prod.yml`, `https://sachat.me/`)  
**Final Verdict:** **`PASS`** *(All 5 production containers healthy, closed federation verified at origin & public edge, rollback image preserved)*

---

## 1. Phase 1 — Backup Prerequisite & Content Validation

- **Backup ID:** `20261227T191420Z`
- **Primary:** `H:\SA Chat\backups\sachat-prod\20261227T191420Z`
- **Separate-disk copy:** `F:\SA-Chat-Backups\sachat-prod\20261227T191420Z` (`108.65 GB` free, non-Disk-0, restrictive NTFS ACLs: `BUILTIN\Administrators`, `NT AUTHORITY\SYSTEM`, `AMAN\Aman`).
- **Verification:** **7/7 artifacts `[PASS]`** on both primary & `F:\`, **8/8 SHA-256 parity `match=True`**, `pg_restore --list synapse.pgdump` exit `0` (`826` entries, `177` `TABLE DATA`, `222` indexes), `./sachat.me.signing.key` & `./media_store/` verified present inside `synapse_data.tar.gz`.
- **Note:** `F:\` waiver covers this recovery window only; **true off-site backup replication must be configured before inviting beta users**.
- Details: [SA_CHAT_PRODUCTION_BACKUP_EXECUTION_REPORT.md](file:///h:/SA%20Chat/docs/SA_CHAT_PRODUCTION_BACKUP_EXECUTION_REPORT.md) and [SA_CHAT_PRODUCTION_BACKUP_CONTENT_VALIDATION.md](file:///h:/SA%20Chat/docs/SA_CHAT_PRODUCTION_BACKUP_CONTENT_VALIDATION.md).

---

## 2. Phase 2 — Rollback Image Preservation

- **Preserved rollback image:** `sachat-prod-web:ed79422`
  - ID: `sha256:e0023c254daca2b118deb5ebcb5d872e7262c4769153db0f23c7e614fa1d09d9`
  - Created: `2026-12-25T17:29:09.253739429Z`
  - Confirmed still present after Phase 4 rebuild (`ROLLBACK_STILL_EXISTS`).
- **Verified source:** `release/beta-e2ee-v1` at `891f7dc` (zero tracked source modifications).

---

## 3. Phase 3 — Synapse Recovery

- Started existing `sachat-prod-synapse-1` (no recreation, no volume/DB changes).
- **`SYNAPSE_HEALTHY at check=4 (running/healthy)`** (`26s`).
- `pg_isready -U synapse_prod -d synapse_prod` → **`/run/postgresql:5432 - accepting connections`**.
- `http://localhost:8008/health` → **`OK`**.
- No pending background schema updates; pushers started cleanly.

---

## 4. Phase 4 — Production Web Rebuild & Recreation

- Built directly from `release/beta-e2ee-v1` (`891f7dc`):
  - **New image:** `sachat-prod-web:891f7dc` (also tagged `:latest`)
  - **ID:** `sha256:97b813ba897d96714faaaed177eea80f4d5c7396a2f92c79c6e7f29e25693a74`
  - **Served bundle:** `/assets/index-BfdKfgQJ.js` (`2,091` modules, `vite build` exit `0`)
- Recreated **only** `sachat-prod-web-1` (`up -d --no-deps --no-build --force-recreate web`).
- **`WEB_HEALTHY at check=4 (running/healthy restarts=0)`**.
- `nginx -t` → **`syntax is ok` / `test is successful`**.

---

## 5. Phase 5 — Caddy Recovery

- Started existing `sachat-prod-caddy-1` (existing config, Origin CA certs, and volumes preserved).
- **`CADDY_HEALTHY at check=4 (running/healthy restarts=0)`**.

---

## 6. Phase 6 — Final Health, Endpoints, TLS & Push Check

### Container Health Table

| Container | Status | Health | Restarts |
|---|---|---|---:|
| `sachat-prod-matrix-postgres-1` | `running` | **`healthy`** | **`0`** |
| `sachat-prod-sygnal-1` | `running` | **`healthy`** | **`0`** |
| `sachat-prod-synapse-1` | `running` | **`healthy`** | **`0`** |
| `sachat-prod-web-1` | `running` | **`healthy`** | **`0`** |
| `sachat-prod-caddy-1` | `running` | **`healthy`** | **`0`** |

### Endpoint & TLS Verification

| Endpoint | Local Origin (`127.0.0.1:18443`) | Public Edge (`https://sachat.me/`, TLS verified) |
|---|---:|---:|
| `/` (frontend) | **`200`** (`/assets/index-BfdKfgQJ.js`) | **`200`** |
| `/_matrix/client/versions` | **`200`** | **`200`** |
| `/_matrix/client/v3/room_keys/version` (unauth) | **`401`** | *(protected)* |
| `/_matrix/federation/v1/version` | **`404`** | **`404`** |
| `/_matrix/key/v2/server` | **`404`** | **`404`** |
| `/_synapse/admin/v1/server_version` | **`404`** | **`404`** |

- **Sygnal push gateway health:** `GET http://127.0.0.1:5000/health` → **`200`** *(note: end-to-end push delivery to a physical browser subscription was not triggered during this recovery smoke test).*

---

## 7. Phase 7 — Rollback Readiness & Outstanding Items

- **Rollback ready:** `sachat-prod-web:ed79422` (`sha256:e0023c254dac...`) remains cached locally; rolling back `web-1` requires zero volume or DB changes.
- **No exclusions violated:** No release tagging, no push/merge, no beta invitations, no registration tokens issued, no production data deleted, no unrelated changes.
- **Outstanding items before external beta invitations:**
  1. Provision **true off-site** encrypted backup replication (beyond local `F:\`).
  2. Run **P1-3D (Firefox)** on a Firefox-equipped host before inviting Firefox users (**Chromium/Edge only** in the meantime).
  3. Commit the new `docs/SA_CHAT_*` audit/recovery reports when desired.

**Stopped after recovery and verification.** Waiting for further release-owner authorization.
