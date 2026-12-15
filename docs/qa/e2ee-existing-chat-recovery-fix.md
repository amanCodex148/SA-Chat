# SA Chat — Existing-Account E2EE Recovery Fix Report

**Branch:** `fix/e2ee-existing-chat-recovery` (branched from `qa/local-release-readiness` at `7f83f5f`)
**Date:** 2026-12-15
**Scope:** Repair of `loadSessionBackupPrivateKeyFromSecretStorage: missing decryption key in secret storage` and Recovery Center existing-account key import/status reporting.

---

## 1. Root Cause Analysis

### Observed Failure
Recovery Center displayed:
- Backup version: `1`, Backed-up room keys: `9`, Local room keys: `0`, Pending upload: `0`
- Recovery passphrase: `Configured`
- Last synced: `Pending`
- Backup status: `Unavailable`
- Error: `loadSessionBackupPrivateKeyFromSecretStorage: missing decryption key in secret storage`

### Exact Dependency Chain & Failure Points
1. **Cryptographic Key Dependency Chain:**
   - **Room-Key Backup Decryption Key** (Curve25519 private key, 32 bytes, base58-encoded with Matrix recovery-key prefix) decrypts Megolm room keys stored in `GET /_matrix/client/v3/room_keys/keys`.
   - **Matrix Secret Storage Key** (AES-HMAC-SHA2 key, optionally derived via PBKDF2 from the **Recovery Passphrase** using `m.secret_storage.key.<keyId>` metadata) encrypts and stores secrets in Matrix account data, including `m.megolm_backup.v1` and cross-signing private keys (`m.cross_signing.master`, `m.cross_signing.self_signing`, `m.cross_signing.user_signing`).
   - **Cross-Signing Private Keys** sign and establish trust for the user's devices and the server key backup version (`isKeyBackupTrusted`).
   - In `node_modules/matrix-js-sdk/lib/rust-crypto/rust-crypto.js`, `loadSessionBackupPrivateKeyFromSecretStorage()` calls `this.secretStorage.get("m.megolm_backup.v1")` and throws `loadSessionBackupPrivateKeyFromSecretStorage: missing decryption key in secret storage` whenever `m.megolm_backup.v1` is absent/empty in account data or encrypted under a non-default Secret Storage key ID.

2. **Specific Defects Identified:**
   - `src/matrixSecretStorage.ts`: `validateAndCacheRecoveryKey()` only checked the default Secret Storage key ID (`client.secretStorage.getKey()`), rejecting valid non-default Secret Storage keys.
   - `src/matrixKeyBackup.ts`:
     - `restoreWithRecoveryKey()` had no fallback when `m.megolm_backup.v1` was missing from Secret Storage and the user supplied the direct **Room-Key Backup Decryption Key** (`decodeRecoveryKey` -> `crypto.storeSessionBackupPrivateKey` -> `isKeyBackupTrusted`), and leaked the raw SDK error instead of actionable guidance.
     - `restoreWithPassphrase()` did not detect missing `m.megolm_backup.v1` in Secret Storage prior to invoking Secret Storage decryption, nor fall back to `crypto.restoreKeyBackupWithPassphrase()` when PBKDF2 `authData` is present on the backup version.
     - `describeKeyBackupState()` did not distinguish between a locked Secret Storage with `m.megolm_backup.v1` present vs. a server backup whose `m.megolm_backup.v1` secret is missing from Secret Storage.
   - `src/components/EncryptionRecoveryModal.tsx`: Did not surface `secretStorageUnlocked`, `backupSecretStored` (`In Secret Storage` vs `Missing`), or `lastRecoveredAt`, nor clearly separate "Add or restore recovery credentials" (and "Verify another device") from backup creation/migration.

---

## 2. Exact Changes Implemented

### `src/matrixSecretStorage.ts`
- Added `collectAllSecretStorageKeys()` and `tryUnlockSecretStorageWithRecoveryKey()` to check all configured `m.secret_storage.key.*` account-data entries (default key first, then non-default keys), zeroing temporary `privateKey` buffers in `finally`.
- Updated `validateAndCacheRecoveryKey()` to use `tryUnlockSecretStorageWithRecoveryKey()`.

### `src/matrixKeyBackup.ts`
- Extended `KeyBackupSnapshot` with `secretStorageUnlocked?: boolean` and `lastRecoveredAt?: number | null`.
- Updated `describeKeyBackupState(state, snapshot)` to distinguish missing `m.megolm_backup.v1` from locked Secret Storage when `state === 'key_unavailable'`.
- Updated `restoreWithRecoveryKey()`:
  - Tries `tryUnlockSecretStorageWithRecoveryKey()` (default and non-default Secret Storage keys), then restores cross-signing and loads `m.megolm_backup.v1` if stored.
  - If `m.megolm_backup.v1` is missing from Secret Storage, supports direct Room-Key Backup Decryption Key import via `decodeRecoveryKey()` -> `crypto.storeSessionBackupPrivateKey(decoded, info.version)` -> `crypto.isKeyBackupTrusted(info)` (checking `matchesDecryptionKey`), and best-effort heals `m.megolm_backup.v1` in Secret Storage if Secret Storage is unlocked.
  - Never calls `resetKeyBackup()` during recovery; rejects mismatched keys with explicit guidance.
- Updated `restoreWithPassphrase()` to check `m.megolm_backup.v1` presence and support `crypto.restoreKeyBackupWithPassphrase()` when backup `auth_data.private_key_salt` is present.
- Updated `runRestore()` to avoid redundant `loadSessionBackupPrivateKeyFromSecretStorage()` when `trust.matchesDecryptionKey` is already true, and record `lastRecoveredAt`.

### `src/components/EncryptionRecoveryModal.tsx`
- Added `Secret Storage`, `Backup key stored` (`In Secret Storage` / `Missing`), and `Last recovered` fields to the Recovery Center status grid.
- Added the `Add or restore recovery credentials` section heading and `Verify another device` action button.
- Added an explicit warning when `passphraseConfigured && !backupSecretStored` explaining that the recovery passphrase unlocks Secret Storage, while `m.megolm_backup.v1` is missing from Secret Storage and requires importing the backup recovery key directly or verifying from another trusted device.

### `tests/matrixKeyBackup.test.mjs`
- Added unit tests for:
  - Direct Room-Key Backup Decryption Key recovery when `m.megolm_backup.v1` is missing from Secret Storage (including wrong-key rejection, Secret-Storage-only key actionable error, no `resetKeyBackup()` calls, and `m.megolm_backup.v1` healing).
  - `describeKeyBackupState('key_unavailable', snapshot)` distinguishing `backupSecretStored: false` vs `true`.

---

## 3. Verification & Test Evidence

### Unit & Build Checks
- `pnpm test` (`node --experimental-strip-types --test tests/*.test.mjs`): **86 passed, 0 failed, 0 skipped**.
- `pnpm exec tsc -b`: **exit 0**.
- `pnpm run build` (`tsc -b && vite build`): **passed** (`dist/` built cleanly).

### Live Staging E2EE Recovery Verification (`sachat-staging`, `https://localhost:9443`)
Executed against live Synapse v1.166.0 + Rust Crypto WASM using disposable test accounts (`qa_rec_a_*`, `qa_rec_b_*`, `qa_rec_c_*`):
1. **Existing account + backup v1 + historical message & encrypted attachment (Alice):**
   - Established cross-signing, Secret Storage (with passphrase + recovery key), and server backup v1.
   - Sent historical encrypted text and encrypted attachment (`m.file` with SHA-256 recorded).
2. **Fresh Device 2 (0 local room keys) — Recovery Key & Wrong-Credential Rejection:**
   - Wrong recovery key and wrong passphrase rejected without modifying server backup v1.
   - Correct recovery key restored room keys, decrypted historical text, downloaded encrypted attachment via `/_matrix/client/v1/media/download/...`, decrypted it, and verified **SHA-256 match**.
   - Repeated recovery run succeeded idempotently without duplicating messages or resetting backup v1.
3. **Fresh Device 3 (0 local room keys) — Recovery Passphrase:**
   - Correct recovery passphrase restored room keys and decrypted historical text.
4. **Missing `m.megolm_backup.v1` in Secret Storage (Charlie):**
   - Simulated account with cross-signing, Secret Storage, and backed-up encrypted room key in backup v1, but empty `m.megolm_backup.v1` in Secret Storage.
   - Fresh Device 2 reported `backupSecretStored: false` (server backup v1 visible, not marked absent).
   - Secret Storage key alone failed with explicit actionable error (`decryption key (m.megolm_backup.v1) is missing from Secret Storage`) without calling `resetKeyBackup()`.
   - Direct Room-Key Backup Decryption Key succeeded via `storeSessionBackupPrivateKey` + `restoreKeyBackup`, restored keys, and decrypted the historical message.

### Backend, Database, Redis & Infrastructure Regression
- `backend\.venv\Scripts\python.exe -m pytest backend/tests`: **26 passed, 5 skipped** (host unit/security/config tests; DB/Redis integration skipped without live test URLs).
- Live Docker PostgreSQL & Redis integration (`tests/test_postgres_integration.py`, `tests/test_redis_integration.py` against `sa_chat_test` and Redis DB 15 on `sachat_default`): **5 passed, 0 failed**.
- Docker Compose config validation (`dev`, `prod` with `.env.example` + dummy prod domain vars, `staging` with `.env.staging.example`): **exit 0**.
- `git diff --check`: **exit 0**.
- `sachat-staging` stopped cleanly via `ops\scripts\local-stack.ps1 -Mode staging -Action stop` (volumes preserved).

---

## 4. Remaining Limitations
- If `m.megolm_backup.v1` is absent from Secret Storage AND the user no longer possesses either another trusted device or the original Room-Key Backup Decryption Key, existing server-backed room keys cannot be decrypted cryptographically (by design of Matrix E2EE).
- Full browser-UI click-through of `EncryptionRecoveryModal.tsx` was not separately repeated in this session; component TypeScript compilation, props, and underlying `MatrixKeyBackupService` / `MatrixSecretStorage` flows were verified by `tsc -b`, `vite build`, 86 unit tests, and live Synapse integration.
