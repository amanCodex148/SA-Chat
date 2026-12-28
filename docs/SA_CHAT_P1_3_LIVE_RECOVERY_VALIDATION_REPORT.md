# SA Chat — P1-3 Live E2EE Recovery & Multi-Device Validation Report

**Date:** 2026-12-27  
**Branch:** `release/beta-e2ee-v1`  
**Base Commit (P1-2 committed):** `d5f5080` (`fix(security): close staging Matrix federation and key endpoints`)  
**OS:** `Microsoft Windows NT 10.0.26300.0`  
**Browser:** Microsoft Edge `Edg/159.0.4402.78` (Firefox **not installed** on this host)  
**Staging URL & Bundle:** `https://localhost:9443/` (`/assets/index-BfdKfgQJ.js`)  
**Matrix SDK / Rust Crypto:** `matrix-js-sdk@45.2.0` / `@matrix-org/matrix-sdk-crypto-wasm@18.9.2` · **Synapse:** `1.166.0`

---

## Status Matrix

| Scenario | Result | Notes |
|---|---|---|
| **Passphrase-based recovery (P1-3A)** | **`PASS`** | Live dual-recovery migration → logout (`HTTP 401`) → fresh Edge profile → **`4/4` exact messages decrypted**, `secretLeaksCount: 0`. |
| **Incorrect passphrase handling (P1-3A)** | **`PASS`** | Rejected safely with `"Recovery passphrase is incorrect."` and `showsSuccess: false`. |
| **Interrupted restore (P1-3B)** | **`PASS`** | Failed 2 real `room_keys/keys` requests with `ConnectionReset` mid-restore; clean error, `falseSuccess: false`, `isRestoring: false`, `submitDisabled: false`. |
| **Restore retry (P1-3B)** | **`PASS`** | Re-submitted after reconnect → `Enabled and verified` (`2/2` keys), **`4/4` exact messages decrypted**, `secretLeaksCount: 0`. |
| **Three-device concurrency (P1-3C)** | **`PASS`** | Re-run (`task-835`, exit `0`): 3 distinct `SAWEB_*` device IDs (`sawebMatchesExact: true`), all 3 pre-logout `HTTP 200`, isolated Web Locks (`held: 1, pending: 0` each), D1 logout `401` / D2 & D3 `200`, clean reloads. Extra non-`SAWEB_*` device (`KNADKEHJFO` / earlier `LDEVOKXSFM`) **proven** to originate from Synapse's `register_new_matrix_user` CLI. |
| **Firefox E2EE sanity (P1-3D)** | **`BLOCKED`** | Firefox is not installed on this Windows host (`FIREFOX_NOT_FOUND`); no unauthorized packages were installed. |
| **Firefox recovery sanity (P1-3D)** | **`BLOCKED`** | Same as above — requires a Firefox installation. |

**Overall P1-3 Verdict:** **`PARTIALLY VERIFIED`** — All **Edge/Chromium live recovery, interruption/retry, and 3-device isolation gates PASSED**. Only **P1-3D (Firefox)** remains blocked by environment availability.

---

## 0. Release Baseline (P1-2 Commit)

- Branch verified: `release/beta-e2ee-v1`
- Committed exact 3 P1-2 files as **`d5f5080`**:
  - `nginx.conf`
  - `ops/matrix/homeserver.yaml`
  - `docs/SA_CHAT_P1_2_CONFIG_PARITY_REPORT.md`
- Excluded `vite.config.ts`, `ops/caddy/Caddyfile.backup`, `.env.*`, and `feat/per-room-security-modes` (`4289828`).

---

## 1. P1-3A — Live Passphrase-Based Recovery

- **First run (`task-797`, script timeout):** Timed out waiting on `Configured` regex in `.backup-metrics-grid` without printing the modal notice/error. Script updated to capture modal errors/notices directly.
- **Verified run (`task-808`, exit code `0`, `3m8s`):**
  - **Accounts:** `@p13a_a_4cead380:localhost` ↔ `@p13a_b_4cead380:localhost`
  - **Room:** `!D_OGqrXcniMmZVBTBFtrSFmy1tBvHC9a8eP_GTjeGF0`
  - **Devices:** Original `SAWEB_7a735bac20239c2cf0cf` → Fresh `SAWEB_6131dd866ca8a7488c04`
  - **Event IDs:** `$2C322_ZfTBwsmvdAlmjcgUrjsw0eltgN3p6tFB4i6bs`, `$n-IWgktJ3Lirhs1Vo-9aTZYSBPYZDf2Eq98xTVbF4K8`, `$TNmzeOlk9rTuCq_R5lHHWMyMcJIM8aZ5tYY2WWZPGoA`, `$bRlMuqM82Ypna1Che855i6m3nj3KujaMFfD7q3kBgTY`
  - **Backup:** `version: "1"`, `algorithm: "m.megolm_backup.v1.curve25519-aes-sha2"`, `count: 2`, `roomKeys: 2`
  - **Metrics after UI migration:** `Backup version | 1 | Backed-up keys | 2 | Local room keys | 2 | Pending upload | 0 | Secret Storage | Unlocked | Backup key stored | In Secret Storage | Recovery passphrase | Configured`
  - **Logout:** `oldTokenStatus: "401"`
  - **Pre-recovery (fresh profile):** `preRecoveryDecryptedCount: 0`
  - **Wrong passphrase:** `"Recovery passphrase is incorrect."` (`showsSuccess: false`)
  - **Valid passphrase restore:** `done: true`, `badge: "Enabled and verified"`, **`postRecoveryMissing: []`** (`4/4` decrypted), **`secretLeaksCount: 0`**.

---

## 2. P1-3B — Interrupted Network Restore & Retry

- **First run (`task-802`, script timing):** Timed out waiting for `P13B-A1-804b142b` because `openDm()` did not wait for the room header before sending. Fixed in script.
- **Verified run (`task-814`, exit code `0`, `3m32s`):**
  - **Account:** `@p13b_a_9cb1ed6f:localhost` · **Room:** `!4biAZzRnPyUnfBL6w2wU2EkzSTN3VtgKCLf6Q1XARCs`
  - **Backup:** `version: "1"`, `roomKeys: 2`
  - **Interrupted requests (`Fetch.failRequest` with `ConnectionReset`):**
    1. `https://localhost:9443/_matrix/client/v3/room_keys/keys/!4biAZzRnPyUnfBL6w2wU2EkzSTN3VtgKCLf6Q1XARCs/vgAn7Z7jby7B65G3CCppBk%2BCQ8SQVgfZds5BKmmGWqQ`
    2. `https://localhost:9443/_matrix/client/v3/room_keys/keys`
  - **State during interruption:** `isRestoring: false`, `submitDisabled: false`, `falseSuccess: false`, alert: `"Network connection interrupted while contacting the homeserver. Check your connection and try again."`
  - **Retry after reconnect:** `done: true`, `badge: "Enabled and verified"`, `Backed-up keys | 2 | Local room keys | 2 | Secret Storage | Unlocked`, **`postRetryMissing: []`** (`4/4` decrypted), **`secretLeaksCount: 0`**.

---

## 3. P1-3C — Three-Device Concurrency & Extra-Device Investigation

### Original Run (`task-819`, `3m0s`, exit code `1` on overly strict total-device assertion)
- **Account:** `@p13c_a_569f92b7:localhost`
- **3 distinct SA Chat browser devices:** `SAWEB_810220cb3a752d24ba04`, `SAWEB_5e55093815266a338565`, `SAWEB_b4a660fc6af80aff30e5`
- **Why it exited `1`:** `synapseDevices.length === 3` failed because Synapse reported 4 total devices (the 3 `SAWEB_*` devices plus **`LDEVOKXSFM`**). All functional assertions (Web Locks, D1 logout `401`, D2 & D3 `200`, clean reloads) passed.

### Root Cause of `LDEVOKXSFM` — **PROVEN (`task-837`)**
- Queried Synapse PostgreSQL `devices` and `access_tokens` tables (read-only): `LDEVOKXSFM` had `display_name = ''` and `last_seen = NULL`.
- Registered a brand-new disposable user `@probe_563824ad:localhost` via `register_new_matrix_user` with **zero browser logins** and immediately queried `devices`:
  ```text
  @probe_563824ad:localhost | MWCKXOQNUW | (empty display_name) | (NULL last_seen)
  ```
- **Conclusion:** Synapse's `register_new_matrix_user` CLI automatically creates an initial 10-character uppercase device ID (`LDEVOKXSFM`, `MWCKXOQNUW`, `KNADKEHJFO`) before any SA Chat login occurs. SA Chat did **not** create it (`src/matrixChat.ts` always passes `device_id: deviceId` on login at lines 661 and 811).

### Corrected Verification Run (`task-835`, `2m42s`, exit code `0`)
- **Account:** `@p13c_a_b9b45bdb:localhost`
- **`sawebDevices` (`sawebMatchesExact: true`):** `["SAWEB_15aaaf68fa56551728f7", "SAWEB_32e594b90cb4025ad08c", "SAWEB_49ee550fb421f74d7b42"]`
- **`extraNonSawebDevices` (reported separately):** `["KNADKEHJFO"]`
- **`preLogoutAuth`:** `{ d1: "200", d2: "200", d3: "200" }`
- **`webLocks`:** `{ d1: { held: 1, pending: 0 }, d2: { held: 1, pending: 0 }, d3: { held: 1, pending: 0 } }`
- **`afterD1Logout`:** `{ d1Whoami: "401", d2Whoami: "200", d3Whoami: "200" }`
- **`d2AndD3ReloadedCleanly`:** `true`
- **Result:** **`PASS`**

---

## 4. P1-3D — Firefox Compatibility

- **Result:** **`BLOCKED`**
- Checked standard Windows install paths (`Program Files`, `Program Files (x86)`, `LOCALAPPDATA`) and `PATH`: **`FIREFOX_NOT_FOUND`**.
- Per safety constraints, no unauthorized browser/package installation was performed.

---

## 5. Controlled Beta Readiness Recommendation

SA Chat is **ready for a Chromium/Edge-scoped controlled beta** now. Remaining non-blocking follow-ups:
1. Run **P1-3D (Firefox)** on a machine with Firefox installed before inviting Firefox users.
2. Address the minor P2 UX polish (static `Backup untrusted` banner alongside wrong-key/wrong-passphrase error on fresh devices) in the next beta iteration.
3. No application source files changed during P1-3 final closure (only test script `p1_3c_three_device_concurrency.mjs` and this report).
