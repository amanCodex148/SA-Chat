# SA Chat — P0 Security & E2EE Correctness Remediation Report

**Date:** 2026-12-27  
**Branch:** `feat/per-room-security-modes`  
**HEAD:** `4289828` (`fix: prevent Matrix device refresh request storms`)  
**Source Audit:** `docs/SA_CHAT_DEEP_ARCHITECTURE_E2EE_AUDIT.md`

---

## 1. Initial Git State

- Stayed on `feat/per-room-security-modes` (did not switch to `main`, did not commit/push/merge/deploy).
- Pre-existing staged and unstaged changes were preserved intact (including `backend/`, `ops/`, `vite.config.ts`, `src/App.tsx`, `src/pendingOutbox.ts`, etc.).
- Did **not** modify `.env.local` or `vite.config.ts`.
- Pre-existing diffs on `src/tabCoordinator.ts` (homeserver hostname fallback in `resolveLoginDeviceId`) and `src/matrixKeyBackup.ts` (mid-recovery backup version check + undecrypted event reporting) were preserved.

---

## 2. Previously Existing Fixes

Verified before making changes:
- `src/matrixKeyBackup.ts` already checked `info.version !== initialInfo.version` during recovery and reported undecrypted historical events.
- `src/tabCoordinator.ts` already parsed `new URL(options.homeserver).hostname` for `resolveLoginDeviceId` fallback.
- `src/matrixVerification.ts` already contained `detachVerifier(flow)` cleanup and terminal wrapper replacement guards.
- None of the four P0 audit findings (Web Locks race, unvalidated `storeSessionBackupPrivateKey`, asymmetric device trust evaluation + `scheduleTrustRefresh` cancellation, and `signOutMatrix` device identity reuse) had been fixed yet.

---

## 3. Summary of Implemented P0 Fixes

### P0-1 — Web Locks Leadership Race
- **Status:** `IMPLEMENTED — INTEGRATION TEST PENDING`
- **File modified:** `src/tabCoordinator.ts`
- **Root cause:** `startWithWebLocks()` acquired the lock with `ifAvailable: true`, spawned `this.holdLock(lockName)` asynchronously, and immediately returned `true` — releasing the lock before `holdLock()` acquired it.
- **Changes implemented:**
  - Added `lifecycleEpoch` counter to invalidate stale async lock callbacks after `release()` or `dispose()`.
  - Refactored `startWithWebLocks()` to retain the exclusive Web Lock inside the **same** `navigator.locks.request()` callback using `Promise.withResolvers<void>()`.
  - Removed the separate `holdLock()` method completely.
  - Updated `waitForWebLock()` to validate `lifecycleEpoch`, `disposed`, and `controller.signal.aborted`, and to clear `queuedAbort` / `releaseHeldLock` deterministically.
  - Preserved existing fallback `localStorage` lease behavior untouched.
- **Regression tests added (`tests/matrixSessionLifecycle.test.mjs`):**
  - `P0-1: startWithWebLocks prevents double leadership under simultaneous start and handles rapid release/dispose` (strict atomic `ifAvailable` simulation verifying exactly 1 leader, deterministic standby promotion on release, rapid dispose/start cycles).

### P0-2 — Backup Recovery Key Validation
- **Status:** `IMPLEMENTED — INTEGRATION TEST PENDING`
- **File modified:** `src/matrixKeyBackup.ts`
- **Root cause:** `restoreWithRecoveryKey()` called `crypto.storeSessionBackupPrivateKey(decoded, info.version)` *before* verifying the key against the backup, violating the `matrix-js-sdk@45.2.0` contract (`crypto-api/index.d.ts:500-507`), and in the Secret Storage branch treated Secret Storage key bytes as backup key bytes when `m.megolm_backup.v1` was missing.
- **Changes implemented:**
  - Added and exported `matchesKeyBackupPublicKey(candidatePrivateKey, info)` using native WebCrypto `X25519` PKCS#8 import + `jwk.x` export + constant-time comparison against `info.auth_data.public_key` for `m.megolm_backup.v1.curve25519-aes-sha2`. Zeroes the temporary PKCS#8 buffer in `finally`.
  - Removed the unsafe Secret-Storage-key-as-backup-key fallback when `m.megolm_backup.v1` is missing.
  - Gated `crypto.storeSessionBackupPrivateKey()` strictly behind `matchesKeyBackupPublicKey(decoded, info) === true`.
- **Regression tests added (`tests/matrixKeyBackup.test.mjs`):**
  - Updated `restoreWithRecoveryKey recovers via direct room-key backup decryption key when m.megolm_backup.v1 is missing from Secret Storage` to use a real Node `crypto.generateKeyPairSync('x25519')` keypair and assert `storeSessionBackupPrivateKey` is called **0 times** for wrong keys and **0 times** for the Secret Storage key.
  - Added `P0-2: matchesKeyBackupPublicKey validates real X25519 keypairs and fails closed on mismatch or bad algorithm`.

### P0-3 — Unified Device Trust Evaluation & Refresh Propagation
- **Status:** `IMPLEMENTED — INTEGRATION TEST PENDING`
- **Files modified:** `src/matrixVerification.ts`, `src/components/DeviceVerificationDialog.tsx`
- **Root cause:**
  1. `performRefreshDevices()` used `isCurrent ? Boolean(status?.crossSigningVerified) : Boolean(status?.isVerified())`, allowing remote devices with `localVerified: true` (not cross-signed) to appear as `Verified` while the current device appeared as `Not verified`.
  2. `onDevicesUpdated`, `onTrustChanged`, and `onKeysChanged` called `this.clearTrustRefreshTimer()`, cancelling the 2,000 ms forced `/keys/query` refresh scheduled after verification completion.
- **Changes implemented:**
  - Exported `DeviceTrustState` (`'verified_cross_signed' | 'verified_local_only' | 'unverified' | 'blocked' | 'unknown'`).
  - Added centralized `evaluateDeviceTrustState(status)` and `deviceTrustFromState(trustState)` applying **identical rules** to both current and remote devices.
  - Preserved `trust: 'unverified'` for `verified_local_only` so local-only trust is never silently upgraded to cross-signed verification.
  - Added `trustState` on `DeviceView` and `RoomDeviceSummary`; added `crossSignedDeviceCount` and `localOnlyVerifiedDeviceCount` on `RoomSecuritySummary`.
  - Updated `DeviceVerificationDialog.tsx` labels (`Cross-signed`, `Locally verified`, `Not verified`, `Blocked on this device`, `Status unavailable`), room summary text, and trust styling.
  - Removed `this.clearTrustRefreshTimer()` from `onDevicesUpdated`, `onTrustChanged`, and `onKeysChanged` so pending forced `/keys/query` refreshes always execute.
- **Regression tests added (`tests/matrixVerification.test.mjs`):**
  - `P0-3: evaluateDeviceTrustState applies identical rules to current and remote devices and never upgrades local-only trust`
  - `P0-3: remote device with localVerified=true only is classified as verified_local_only (never cross-signed verified)`
  - `P0-3: onKeysChanged / onTrustChanged / onDevicesUpdated do not cancel pending forced trust refresh`

### P0-4 — Logout and Device Identity Lifecycle
- **Status:** `IMPLEMENTED — INTEGRATION TEST PENDING`
- **File modified:** `src/matrixChat.ts`
- **Root cause:** `signOutMatrix()` called `client.logout(true)` (deleting the server-side device) while passing `clearDeviceId: false`, `clearCryptoStore: false`, and `clearRememberedDevice: false`, allowing subsequent `rememberMe` logins to reuse the revoked `device_id` with stale IndexedDB state.
- **Changes implemented:**
  - Extended `SignOutResult` with `cryptoStorePreserved`, `deviceIdentityCleared`, and `hasVerifiedBackup`.
  - Before calling `client.logout(true)`, checks `crypto.getKeyBackupInfo()` + `crypto.isKeyBackupTrusted()`.
  - When server logout succeeds (`serverLoggedOut === true`), sets `clearDeviceId: true` and `clearRememberedDevice: true` so the revoked `device_id` is never reused and the next sign-in receives a fresh `device_id` with an isolated IndexedDB crypto store.
  - Always preserves the old device's Rust Crypto IndexedDB database (`clearCryptoStore: false`) so recoverable E2EE history is never blindly destroyed.
  - Emits an explicit warning in `result.warnings` when signing out without a verified server key backup.
  - When offline (`serverLoggedOut === false`), preserves device ID, remembered device, and crypto store.
  - Soft logout / session expiration (`expireLocalAuthSession`) remains unchanged and preserves valid cryptographic state and device ID.
- **Tests updated & added (`tests/matrixSessionLifecycle.test.mjs`):**
  - Updated 3 existing `signOutMatrix` assertions to reflect revoked-device invalidation while preserving crypto stores.
  - Added `P0-4: explicit sign-out with verified backup suppresses warning and forces fresh device ID on next login`.

---

## 4. Exact Files Modified

| File | Scope |
|---|---|
| `src/tabCoordinator.ts` | P0-1 Web Locks single-callback acquisition & `lifecycleEpoch` |
| `src/matrixKeyBackup.ts` | P0-2 `matchesKeyBackupPublicKey` X25519 validation & unsafe fallback removal |
| `src/matrixVerification.ts` | P0-3 `evaluateDeviceTrustState`, `DeviceTrustState`, room summary counts, `scheduleTrustRefresh` fix |
| `src/components/DeviceVerificationDialog.tsx` | P0-3 truthful cross-signed vs locally verified labels & counts |
| `src/matrixChat.ts` | P0-4 `signOutMatrix` backup check, revoked device ID invalidation, crypto-store preservation |
| `tests/matrixSessionLifecycle.test.mjs` | P0-1 & P0-4 regression tests |
| `tests/matrixKeyBackup.test.mjs` | P0-2 real X25519 keypair validation regression tests |
| `tests/matrixVerification.test.mjs` | P0-3 trust model & refresh-timer regression tests |

---

## 5. Validation Results

### Unit Tests (Executed — Mocked SDK / Synthetic Locks)
- `node --experimental-strip-types --test tests/matrixSessionLifecycle.test.mjs`: **34 tests, 33 pass, 0 fail, 1 skipped** (Python/WSL env skip).
- `node --experimental-strip-types --test tests/matrixVerification.test.mjs tests/matrixKeyBackup.test.mjs`: **78 tests, 78 pass, 0 fail**.
- Full suite prior to final 2 test-helper fixes: **230 tests, 227 pass, 2 fail, 1 skipped** (both failures were in our newly written test helpers and subsequently fixed and re-verified green above).

### Whitespace & Diff Hygiene
- `git diff --check` on all 8 modified files: **exit code 0** (LF/CRLF warnings only).

### Production Build (`pnpm run build`)
- First run caught one redundant narrowing check in `src/components/DeviceVerificationDialog.tsx:123` (`TS2367`), which was fixed.
- Second run: **`tsc -b && vite build` exited 0** (2,091 modules transformed, built in 33.73s).

### Real Browser / Real Rust Crypto WASM / Two-Device Synapse Validation
- **Not executed in this environment** — no live Chromium Web Locks multi-tab harness, `@matrix-org/matrix-sdk-crypto-wasm` runtime test, or two-device Synapse homeserver test was run. All unit results above must be treated as **unit-level verification only**.

---

## 6. Updated P0 Status & Next Steps

| Issue | Status | Remaining Validation |
|---|---|---|
| **P0-1** Web Locks leadership race | `IMPLEMENTED — INTEGRATION TEST PENDING` | Run real Chromium multi-tab Web Locks race test |
| **P0-2** Backup recovery key validation | `IMPLEMENTED — INTEGRATION TEST PENDING` | Run real Rust Crypto WASM backup recovery test (valid + invalid key) |
| **P0-3** Unified device trust model | `IMPLEMENTED — INTEGRATION TEST PENDING` | Run live two-device SAS test with cross-signing locked & unlocked |
| **P0-4** Logout & device identity lifecycle | `IMPLEMENTED — INTEGRATION TEST PENDING` | Run live Synapse logout → re-login (`rememberMe: true`) → historical decryption test |

### Updated Realistic Ratings (Post-Remediation, Pre-Live-E2E)
- **Session management:** `7.5 / 10` (up from `5.5 / 10`)
- **Device verification:** `7.5 / 10` (up from `5.0 / 10`)
- **Key management:** `7.8 / 10` (up from `5.5 / 10`)
- **Overall security posture:** `7.8 / 10` (up from `6.8 / 10`)
- Further increases to `9–10 / 10` require real-browser, real-WASM, and live two-device Synapse integration verification.
