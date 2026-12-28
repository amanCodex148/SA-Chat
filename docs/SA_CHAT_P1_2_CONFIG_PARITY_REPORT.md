# SA Chat — P1-2 Staging / Production Proxy & Synapse Parity Report

**Date:** 2026-12-27  
**Branch:** `release/beta-e2ee-v1` (base HEAD `7207548`)  
**Staging URL:** `https://localhost:9443/` · **Bundle:** `/assets/index-BfdKfgQJ.js`  
**Verdict:** **`FIXED AND VERIFIED`**

---

## 1. Deployment Topology Findings

| Environment | Compose Files | Nginx Config | Synapse Config | Caddyfile |
|---|---|---|---|---|
| **Staging** (`sachat-staging`) | `docker-compose.yml` + `docker-compose.staging.yml` | Root `nginx.conf` (baked into `web` image) | `ops/matrix/homeserver.yaml` (mounted `:ro` at `/config/homeserver.yaml`) | `ops/caddy/Caddyfile.staging` |
| **Production** (`sachat-prod`) | `docker-compose.prod.yml` | `ops/nginx/prod.conf` (mounted `:ro`) | `ops/matrix/homeserver.prod.yaml` (mounted `:ro`) | `ops/caddy/Caddyfile.prod` |

Closed federation is the intended architecture for both staging and production:
- Zero references to `_matrix/federation` or `_matrix/key/` exist anywhere in `src/` or `tests/`.
- `ops/nginx/prod.conf` and `ops/matrix/homeserver.prod.yaml` already enforce closed federation.
- Before this fix, staging exposed both `/_matrix/federation/v1/version` (`200`) and `/_matrix/key/v2/server` (`200`).

---

## 2. Files Modified & Exact Changes

1. **`nginx.conf`** — added explicit closed-federation blocks matching `ops/nginx/prod.conf`:
   ```nginx
   # Closed federation default (matches ops/nginx/prod.conf).
   location ^~ /_matrix/federation/ {
     return 404;
   }
   location ^~ /_matrix/key/ {
     return 404;
   }
   ```
2. **`ops/matrix/homeserver.yaml`** — removed `federation` from the HTTP listener resources:
   ```yaml
   resources:
     - names: [client]
       compress: false
   ```

No changes were made to production configs (`ops/nginx/prod.conf`, `ops/matrix/homeserver.prod.yaml`, `ops/caddy/Caddyfile.prod`, `docker-compose.prod.yml`), `.env.*`, `vite.config.ts`, or `feat/per-room-security-modes`.

---

## 3. Before / After Proxy Route Behavior (`https://localhost:9443/`)

| Endpoint | Before | After |
|---|---:|---:|
| `/` (frontend) | `200` | **`200`** |
| `/_matrix/client/versions` | `200` | **`200`** |
| `/_matrix/client/v3/room_keys/version` (unauth) | `401` | **`401`** |
| `/_synapse/admin/v1/server_version` | `404` | **`404`** |
| `/_matrix/federation/v1/version` | `200` ❌ | **`404`** ✅ |
| `/_matrix/key/v2/server` | `200` ❌ | **`404`** ✅ |

---

## 4. Synapse Listener Resource Validation (Independent Internal Check)

Inspected directly inside `sachat-staging-synapse-1`:
- `/data/homeserver.yaml` listener block confirmed:
  ```yaml
  listeners:
  - port: 8008
    tls: false
    type: http
    x_forwarded: true
    bind_addresses:
    - 0.0.0.0
    resources:
    - names:
      - client
  ```
- **Observed Synapse `1.166.0` internal behavior:** Direct `curl` inside the container to `http://localhost:8008/_matrix/federation/v1/version` and `/_matrix/key/v2/server` still returned `200` read-only metadata (`{"server":{"name":"Synapse","version":"1.166.0"}}` and local `verify_keys`) even with `resources: [client]` only. **This confirms that Nginx's explicit `location ^~ /_matrix/federation/ { return 404; }` and `location ^~ /_matrix/key/ { return 404; }` blocks are mandatory defense-in-depth at the proxy layer.**

---

## 5. Compose, Nginx & Diff Validation

- `docker --context desktop-linux compose -p sachat-staging --env-file .env.staging -f docker-compose.yml -f docker-compose.staging.yml config --quiet` → **`COMPOSE_OK`**
- `docker --context desktop-linux compose ... up -d --build --no-deps --force-recreate synapse web` → **exit code `0`**
- `docker --context desktop-linux exec sachat-staging-web-1 nginx -t` → **`syntax is ok` / `test is successful`**
- `git diff --check` → **exit code `0`**
- All **8 `sachat-staging-*` containers** confirmed **`(healthy)`**.

---

## 6. Live Staging Regression (`task-773`)

- **Browser:** `Edg/159.0.4402.78` · **Bundle:** `/assets/index-BfdKfgQJ.js`
- **Accounts:** `@mgrec_a_34997207:localhost` ↔ `@mgrec_b_34997207:localhost` (DM `!w8Ovj0CbGc_f5W_P8PDeox8WVYMU43OOueceJsyRC8g`)
- **Result:** **`PASS`** (`3m24s`, exit code `0`)
  - Login, cross-signing setup, bidirectional encrypted DM messaging (`4/4` decrypted).
  - Key backup v1 created & verified (`count: 2`, `roomBackupKeysCount: 2`).
  - Explicit logout revoked old device (`HTTP 401`); peer unaffected (`HTTP 200`).
  - Fresh device (`SAWEB_35e1d56b0a1a5c026bf8`) with isolated crypto store (`3 → 3 → 4` DBs).
  - Wrong recovery key rejected safely (`showsSuccess: false`).
  - Valid recovery key restored `2/2` keys and decrypted **`4/4` exact original messages** (`MGREC-A1-34997207`, `MGREC-A2-34997207`, `MGREC-B1-34997207`, `MGREC-B2-34997207`).

---

## 7. Remaining Risks / Notes

- **Uncommitted parity changes:** `nginx.conf`, `ops/matrix/homeserver.yaml`, and this report are ready to be committed on `release/beta-e2ee-v1` upon user approval.
- **Root `nginx.conf` `$http_host` reflection:** `/.well-known/matrix/client` still reflects `$sa_forwarded_proto://$http_host` for local multi-port staging flexibility; `ops/nginx/prod.conf` hardcodes `https://sachat.me`.
- **Synapse `1.166.0` internal metadata routes:** Handled cleanly by the Nginx `404` blocks; Synapse port `8008` is never published on the host.

---

## 8. Final Verdict

**`FIXED AND VERIFIED`**
