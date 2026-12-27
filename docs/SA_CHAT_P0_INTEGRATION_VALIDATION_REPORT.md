# SA Chat — P0 Real-World Integration & E2EE Acceptance Report

**Date:** 2026-12-27  
**Branch:** `feat/per-room-security-modes`  
**HEAD:** `4289828` (`fix: prevent Matrix device refresh request storms`)  
**Matrix SDK / Rust Crypto:** `matrix-js-sdk@45.2.0` / `@matrix-org/matrix-sdk-crypto-wasm@18.9.2`  
**Staging Environment:** `https://localhost:9443/` (Synapse `1.166.0`, all 8 `sachat-staging-*` containers healthy)  
**Latest Served Staging Bundle:** **`/assets/index-BfdKfgQJ.js`** (built from current working tree; replaces earlier `index-hfRB6rQv.js` / `index-CqctCeoP.js` / Dec 25 `index-qjBox_V6.js`)  
**Browser:** Microsoft Edge `Edg/159.0.4402.78` (via CDP, zero extra packages installed)

---

## 1. Authoritative P0 & BUG Acceptance Matrix

| ID | Finding | Authoritative Status | Verified Evidence |
|---|---|---|---|
| **P0-1** | Web Locks leadership race (`src/tabCoordinator.ts`) | **`FIXED AND VERIFIED`** | Two real Edge `Edg/159.0.4402.78` tabs via CDP running `MatrixTabCoordinator` against real `navigator.locks`: simultaneous start produced 1 leader + 1 standby (`held: 1 exclusive`, `pending: 1 exclusive`), deterministic promotion on release, clean dispose (`held: []`), clean rejoin. |
| **P0-2** | Backup recovery key validation (`src/matrixKeyBackup.ts`) | **`FIXED AND VERIFIED`** (pre-validation & `OlmMachine` preservation) | Verified directly against **real `@matrix-org/matrix-sdk-crypto-wasm@18.9.2`** (`BackupDecryptionKey` + `OlmMachine`): valid key passes `matchesKeyBackupPublicKey()`, wrong/bad-algo/missing-pubkey fail closed, existing `OlmMachine` backup key preserved. |
| **P0-3** | Unified device trust model & local blocking (`src/matrixVerification.ts`, `src/components/DeviceVerificationDialog.tsx`, `src/App.tsx`) | **`FIXED AND VERIFIED`** | All 8 contract rules + full unit matrix pass (**242/241/0/1**). **Live block/unblock UI flow PASSED** AND **live cross-signing locked → refresh → unlocked PASSED** on `Edg/159.0.4402.78` + Synapse `1.166.0` (`/assets/index-BfdKfgQJ.js`). |
| **P0-4** | Logout & device identity lifecycle (`src/matrixChat.ts`) | **`FIXED AND VERIFIED`** | Live Edge + Synapse `1.166.0` run on disposable account `@p0_accept_d0473026:localhost`: old token returned **`HTTP 401`** from `/whoami`; `sessionStorage`, `remembered-matrix-session`, `remembered-devices`, and `tab-device-id` cleared; old IndexedDB crypto store preserved; `rememberMe` re-login issued fresh `deviceId` with its own isolated IndexedDB crypto DB. |
| **BUG-001** | Peer DM verification `unknown userId` (`src/matrixVerification.ts`) | **`FIXED AND VERIFIED`** | Live two-profile Edge + Synapse `1.166.0` run (`@b1_a_0ff715f9:localhost` ↔ `@b1_b_0ff715f9:localhost`): Scenario A (peer without cross-signing) returned clear actionable toast with no request sent & no raw `unknown userId`; Scenario B (both with cross-signing) completed identical SAS → `Match` → mutual `Cross-signed` trust with real Rust Crypto WASM logs. |
| **Megolm Recovery** | Historical Megolm backup recovery on fresh device (`src/matrixKeyBackup.ts`, `src/matrixSecretStorage.ts`, `src/components/EncryptionRecoveryModal.tsx`) | **`FIXED AND VERIFIED`** | Live two-profile Edge + Synapse `1.166.0` run (`/assets/index-BfdKfgQJ.js`, `@mgrec_a_526fac0a:localhost` ↔ `@mgrec_b_526fac0a:localhost`): 4 bidirectional encrypted messages → backup v1 (`count: 2`, `roomBackupKeysCount: 2`) → explicit logout (`HTTP 401`, peer `HTTP 200`) → fresh device & isolated DB → `0/4` undecryptable → wrong key rejected safely → valid recovery key restored `2/2` keys → **`4/4` exact original messages decrypted** with real Rust Crypto WASM logs. |

---

## 2. Automated Baseline & Build Results

- **Full regression suite:** `node --experimental-strip-types --test tests/*.test.mjs` — **242 tests, 241 pass, 0 fail, 1 skipped** (`91.60s`; skipped Python/PyYAML WSL entrypoint test).
- **Local production build:** `pnpm run build` (`tsc -b && vite build`) — **exit code 0** (`dist/assets/index-CAXbh4mV.js`, 2,091 modules).
- **Docker staging web build:** `docker --context desktop-linux build -t sachat-staging-web:latest "h:\SA Chat"` — **exit code 0** (served bundle **`/assets/index-BfdKfgQJ.js`**).
- **Diff hygiene:** `git diff --check` on all modified files — **exit code 0**.

---

## 3. Detailed Live Acceptance Evidence

### 3.1 P0-1 — Real Microsoft Edge Web Locks (`Edg/159.0.4402.78`)
```json
{
  "status": "PASS",
  "simultaneousStart": {
    "tab1": { "role": "standby", "currentRole": "standby" },
    "tab2": { "role": "leader", "currentRole": "leader" }
  },
  "locksAfterStart": {
    "held": [{ "name": "sa-chat:client:https___chat_example_test|_p0_localhost|SAWEB_EDGE_P01", "mode": "exclusive" }],
    "pending": [{ "name": "sa-chat:client:https___chat_example_test|_p0_localhost|SAWEB_EDGE_P01", "mode": "exclusive" }]
  },
  "locksAfterPromotion": { "promotedRole": "leader", "heldCount": 1, "pendingCount": 0 },
  "locksAfterDispose": { "held": [], "pending": [], "role": null },
  "rejoinRole": "leader"
}
```

### 3.2 P0-2 — Real Rust Crypto WASM Backup Pre-Validation (`@matrix-org/matrix-sdk-crypto-wasm@18.9.2`)
```json
{
  "status": "PASS",
  "matrixJsSdkVersion": "45.2.0",
  "rustCryptoWasmVersion": "18.9.2",
  "algorithm": "m.megolm_backup.v1.curve25519-aes-sha2",
  "validResult": true,
  "wrongResult": false,
  "badAlgoResult": false,
  "missingPubResult": false,
  "blockedWrongWrite": true,
  "preservedExistingOlmMachineKey": true
}
```

### 3.3 P0-3 — Live Device Block / Unblock (`Edg/159.0.4402.78`, `/assets/index-BfdKfgQJ.js`)
- **SDK Contract (`matrix-js-sdk@45.2.0`, `lib/rust-crypto/rust-crypto.js:506-515`):** `setDeviceBlocked(userId, deviceId, blocked = true)` sets `LocalTrust.BlackListed` (or `Unset`) locally in `olmMachine` without emitting `UserTrustStatusChanged` or `DevicesUpdated`. SA Chat explicitly calls `refreshDevices({ forceDownload: false })` immediately afterwards.
- **Disposable Accounts:** `@p03_a_9ce63365:localhost` (`SAWEB_b65d95a74691632e08fb`) & `@p03_b_9ce63365:localhost` (`SAWEB_551908c196716b6d5fb7`).
- **Observed Results:**
  ```json
  {
    "status": "PASS",
    "browser": "Edg/159.0.4402.78",
    "bundleServed": "/assets/index-BfdKfgQJ.js",
    "scenarioA_beforeBlock": { "aShowsCrossSigned": true, "bShowsCrossSigned": true },
    "scenarioB_afterBlock": {
      "confirmText": "Block SA Chat Web (SAWEB_551908c196716b6d5fb7) on this device? Blocked devices do not receive future room keys sent from this browser. This only updates local trust on this device; it does not revoke or delete the device on the homeserver.",
      "aShowsBlocked": true,
      "aSummaryHasBlocked": true,
      "bWhoamiHttpStatus": "200",
      "bStillCrossSigned": true
    },
    "scenarioC_afterUnblock": {
      "blockedClearedOnA": true,
      "aShowsCrossSignedAfterUnblock": true,
      "aShowsNotVerifiedAfterUnblock": false
    }
  }
  ```
- **Rust Crypto / SA Chat Logs:**
  - Profile A emitted `verification-phase-done`, `verification-completed`, `trust-status-changed`, `device-blocked-local`, and `device-unblocked-local`.
  - Both profiles logged `INFO matrix_sdk_crypto::verification: The interactive verification process verified the remote device` and `verified the identity of the remote user`.
  - **SDK behavior note on unblock:** Setting `LocalTrust.Unset` removes `BlackListed`. Because the peer's server-side cross-signing signature remained intact, `crossSigningVerified` returned `true` (`Cross-signed`). A locally-verified-only device returns to `unverified` when unblocked (covered in unit tests).

#### P0-3 — Live Cross-Signing Locked → Refresh → Unlocked (`Edg/159.0.4402.78`, `/assets/index-BfdKfgQJ.js`)
- **Disposable Accounts:** `@p03lk_a_4acbecd4:localhost` ↔ `@p03lk_b_4acbecd4:localhost` (DM room `!Pd1385Ox_lErHk6UYSpemH52jNsZpqYilxj8ZdqHCIg`).
- **Method:** Established cross-signing and mutual DM SAS (`ready` → `accept` → `key` → `mac` → `done`). Locked Secret Storage genuinely via `Page.reload` (no IndexedDB or state tampering), refreshed `My devices` & `Contact`, then unlocked Secret Storage via the supported Recovery Key UI tab and refreshed again.
- **Observed Results:**
  ```json
  {
    "status": "PASS",
    "browser": "Edg/159.0.4402.78",
    "bundleServed": "/assets/index-BfdKfgQJ.js",
    "userA": "@p03lk_a_4acbecd4:localhost",
    "userB": "@p03lk_b_4acbecd4:localhost",
    "baselineUnlocked": {
      "contactShowsCrossSigned": true,
      "secretStorageUnlocked": true,
      "secretStorageLocked": false
    },
    "whileLockedAfterReloadAndRefresh": {
      "secretStorageLocked": true,
      "ownDeviceShowsCrossSigned": true,
      "remoteDeviceShowsCrossSigned": true
    },
    "afterUnlockAndRefresh": {
      "secretStorageUnlocked": true,
      "ownDeviceShowsCrossSigned": true,
      "remoteDeviceShowsCrossSigned": true
    }
  }
  ```
- **Observed Logs:**
  - `FetchHttpApi: <-- PUT https://localhost:9443/_matrix/client/v3/rooms/!Pd1385Ox_lErHk6UYSpemH52jNsZpqYilxj8ZdqHCIg/send/m.key.verification.done/15c2aec1923749e8abfccfc772589d5a [4199ms 200]`
  - `[SA Chat verification] trust-status-changed Object`
  - `[SA Chat verification] service-created Object` (after reload)
  - `Incoming verification event $C6KJ-iZo3XFsBjAM3QslWguPSSc7EdQ1d4yiaTkqONo type m.key.verification.ready from @p03lk_b_4acbecd4:localhost`
  - `Incoming verification event $gIY7wXZ01ZwQ3nscSKHsZ_brZQJjh0W02Kr7FjZDOf0 type m.key.verification.accept from @p03lk_b_4acbecd4:localhost`
  - `Incoming verification event $GXoL292JmRn5iPFGIDhlFsk4knlxV2ERhza03e5e1dQ type m.key.verification.key from @p03lk_b_4acbecd4:localhost`
  - `Incoming verification event $fraWx-z1cADRw86MGYwH_HFH8l7OK2iS93CdQV2mksc type m.key.verification.mac from @p03lk_b_4acbecd4:localhost`
  - `Incoming verification event $nJVcEBqbnhdkrwIrOmmRO3lWTL-ysXCHwvhUBpNUY9A type m.key.verification.done from @p03lk_b_4acbecd4:localhost`

### 3.4 P0-4 — Live Logout, Revocation & Fresh Device ID (`Edg/159.0.4402.78`, Synapse `1.166.0`)
- Disposable account: `@p0_accept_d0473026:localhost`
- `device1Id`: `SAWEB_0224a9cd96181c157f90` → `oldTokenWhoamiHttpStatus: "401"`
- `stateAfterLogout`: `sessionCleared: true`, `rememberedSessionCleared: true`, `rememberedDevicesCleared: true`, `tabDeviceCleared: true`, `preservedCryptoDbs: ["sa-chat-_p0_accept_d0473026_localhost-SAWEB_0224a9cd96181c157f90::matrix-sdk-crypto"]`
- `device2Id`: `SAWEB_3a7a1415258176946687` (`freshDeviceIdIssued: true`, isolated IndexedDB store created, old store preserved)

### 3.5 BUG-001 — Live Peer-to-Peer DM Verification (`Edg/159.0.4402.78`, `/assets/index-hfRB6rQv.js`)
- Disposable accounts: `@b1_a_0ff715f9:localhost` ↔ `@b1_b_0ff715f9:localhost`, room `!nOaBvaEb0XNjuxBM4ARKIlVZVcE-hj4VjEtZ4yUwsNY`.
- **Scenario A (peer without cross-signing):** Displayed `"This person has not set up Matrix cross-signing yet, so DM identity verification cannot start. Ask them to enable Cross-Signing & Recovery first."`; `requestSentToB: false`; `noRawUnknownUserId: true`.
- **Scenario B (both peers with cross-signing):** `sasDisplayedOnBoth: true`, `sasIdentical: true`, `completedOnBoth: true`, `aShowsCrossSigned: true`, `bShowsCrossSigned: true`.

---

### 3.6 Historical Megolm Backup Recovery (`Edg/159.0.4402.78`, Synapse `1.166.0`, `/assets/index-BfdKfgQJ.js`)
- **Disposable Accounts:** `@mgrec_a_526fac0a:localhost` ↔ `@mgrec_b_526fac0a:localhost`, DM room `!bb3TL9YU075Nzzc_XxY-QsDLfReU__HC44k63eEsLRg`.
- **Recorded Encrypted Event IDs:**
  - `$8kELxjM29N_ZnlkNhpz0sLWnJ_7NhJGWHu_Iayv74LY`
  - `$TiZZyz2v9FiMKUr6A67UlBf-BrjeqqrsJjsNE2Q4RtI`
  - `$xdcHxjMDA94p2xTrUNYQ1OZV0iDR1pymgGLZz93H-eo`
  - `$hbU-fx5Lb6A7YnvWDgNOr0QvpAjZLOcNa2Nvy_W5raw`
- **Stage-by-Stage Verification:**
  | Stage | Status | Evidence |
  |---|---|---|
  | Backup creation | **PASS** | `version: "1"`, `algorithm: "m.megolm_backup.v1.curve25519-aes-sha2"`, `count: 2`, `roomBackupKeysCount: 2`, UI `Enabled and verified` (`Backed-up keys: 2`, `Local room keys: 2`, `Pending upload: 0`). |
  | Backup trust verification | **PASS** | `Enabled and verified` on original device; safely held as `Backup untrusted` on fresh device until recovery key unlocked Secret Storage & restored cross-signing trust; returned to `Enabled and verified` post-restore. |
  | Logout & store isolation | **PASS** | `device1Id`: `SAWEB_feb9d36601f3085acc48` (`HTTP 401`), peer B (`HTTP 200`), `device2Id`: `SAWEB_67d5d3f72548691ead96` (`freshDeviceIdIssued: true`), IndexedDB `3 → 3 → 4` (`oldCryptoDbsPreservedAfterLogout: true`, `oldCryptoDbsPreservedOnFresh: true`, `isolatedNewCryptoDbCreated: true`, `oldCryptoDbsStillPreserved: true`). |
  | Pre-recovery state | **PASS** | `decryptedCount: 0`, `showsUnableToDecryptBefore: true`. |
  | Recovery-key validation (negative) | **PASS** | Incorrect key submitted via `Restore encrypted chats` rejected with `"Recovery key is invalid. Check that you entered the complete Matrix recovery key."` and `showsSuccess: false`. |
  | Historical key download | **PASS** | `[PerSessionKeyBackupDownloader] Got key from backup for sessionId:x9VDMb3MAkSqOBDEggFqnApqlrn8Xi2nLFgMz7D1kf0`. |
  | Historical key import | **PASS** | `INFO matrix_sdk_crypto::store: Received a new megolm room key`; UI updated to `Backed-up keys | 2 | Local room keys | 2 | Secret Storage | Unlocked | Last recovered | 11:02 pm`. |
  | Actual historical decryption | **PASS** | `Decrypted event on retry` for all 4 recorded event IDs; **`4/4` exact messages recovered** (`MGREC-A1-526fac0a`, `MGREC-A2-526fac0a`, `MGREC-B1-526fac0a`, `MGREC-B2-526fac0a`), `missingMessages: []`. |
- **Minor UX notes observed:**
  - Briefly (1–2s) after receiving a peer's inbound encrypted session, `backupUiBeforeLogout` can display `Backed-up keys | 1 | Local room keys | 2 | Pending upload | 0` before Rust Crypto finishes uploading the second key (which completed cleanly when given a short wait).
  - On a fresh device before unlocking Secret Storage, the static `untrusted` banner remains visible alongside a wrong-key error alert until valid recovery completes.
- **Additional failure modes verified in unit tests (`tests/matrixKeyBackup.test.mjs`):** untrusted backup, backup version change mid-recovery, missing `m.megolm_backup.v1` secret, Secret Storage key bytes never written as backup key, single-flight concurrent restore deduplication, and undecrypted events warning even when keys are imported.

---

### 3.7 Docker Compose `sachat-staging_push_net` Subnet Conflict Resolution
- **Root Cause:** `sachat-staging` runs with `docker-compose.yml` + `docker-compose.staging.yml` + `.env.staging`. Because `.env.staging` did not define `SYGNAL_SUBNET` / `SYGNAL_STATIC_IP`, Compose fell back to `docker-compose.yml` defaults (`172.30.250.0/28` / `172.30.250.10`), colliding directly with legacy `sachat`'s existing `sachat_push_net` (`172.30.250.0/28`).
- **Configuration Changed:** Added to `.env.staging` and `.env.staging.example` (zero edits to `docker-compose.yml`, `docker-compose.prod.yml`, `docker-compose.staging.yml`, or any legacy/prod network):
  - `SYGNAL_SUBNET=172.30.253.0/28`
  - `SYGNAL_STATIC_IP=172.30.253.10`
- **Verified Network Topology:**
  | Network | Internal | Subnet | Attached Containers |
  |---|---|---|---|
  | `sachat_push_net` (legacy, unchanged) | `true` | `172.30.250.0/28` | `sachat-synapse-1` (`172.30.250.2`), `sachat-sygnal-1` (`172.30.250.10`) |
  | `sachat_prod_push_net` (prod, unchanged) | `true` | `172.30.251.0/28` | `sachat-prod-sygnal-1` (`172.30.251.10`) |
  | `sachat_prod_internal` (prod, unchanged) | `false` | `172.30.252.0/24` | `sachat-prod-*` |
  | `sachat-staging_push_net` (new, isolated) | `true` | **`172.30.253.0/28`** | `sachat-staging-synapse-1` (`172.30.253.2`), `sachat-staging-sygnal-1` (`172.30.253.10`) |
- **Validation Evidence:**
  - `docker --context desktop-linux compose -p sachat-staging --env-file .env.staging -f docker-compose.yml -f docker-compose.staging.yml config --quiet` → **`CONFIG_OK`**
  - `docker --context desktop-linux compose -p sachat-staging --env-file .env.staging -f docker-compose.yml -f docker-compose.staging.yml up -d --build web` → **exit code `0`** (after removing the one old manually-created `sachat-staging-web-1` container to resolve name conflict; zero volumes removed)
  - All 8 `sachat-staging-*` containers **`(healthy)`**
  - Endpoints: `https://localhost:9443/` → `200` (`/assets/index-BfdKfgQJ.js`), `/_matrix/client/versions` → `200`, `/_matrix/client/v3/room_keys/version` → `401`
  - Post-fix live encrypted messaging & Megolm recovery E2E (`task-665`, `@mgrec_a_0a0298d2:localhost` ↔ `@mgrec_b_0a0298d2:localhost`): **`PASS`** (`4/4` messages decrypted after logout & fresh-device recovery)
  - Automated regression: `242` tests, `241` pass, `0` fail, `1` skipped (`26.6s`); `pnpm run build` exit code `0`; `git diff --check` exit code `0`.

---

## 4. Remaining Blockers

None. All P0 findings, BUG-001, live historical Megolm backup recovery, and the `sachat-staging_push_net` Compose network conflict are resolved and verified on staging.
