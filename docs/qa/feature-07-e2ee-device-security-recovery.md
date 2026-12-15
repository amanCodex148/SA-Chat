# Feature 07 — E2EE, Device Security and Recovery QA Report

**Classification:** CONDITIONAL PASS *(QR device verification is explicitly not implemented; all implemented SAS, Cross-Signing, Secret Storage, Key Backup, Device Management, and Recovery Center flows pass)*  
**QA Branch:** `qa/feature-by-feature-validation`  
**Baseline Commits:** `18f47a5` (F01), `85b40a6` (F02), `8c6cf2c` (F03), `4afea8f` (F04), `6814806` (F05), `698cd69` (F06)

---

## 1. E2EE Architecture & Mechanism Separation

- **Account Authentication:** Synapse Matrix Client-Server API (`m.login.password` / `m.login.registration_token`) issues an `access_token`, optional `refresh_token`, and `device_id`.
- **Device Identity:** Each browser session has a `deviceId` (`SAWEB_...`) stored in `sessionStorage` (and `sa-chat.remembered-devices` when `rememberMe: true`). `initRustCrypto({ cryptoDatabasePrefix: 'sa-chat-<userId>-<deviceId>' })` initializes Olm/Megolm keys per `{ userId, deviceId }`.
- **Cross-Signing (`MatrixSecuritySetup`):** Generates/caches `master`, `self_signing`, and `user_signing` keys; signs own devices (`Verified through cross-signing`) and trusted contacts.
- **Secret Storage (`MatrixSecretStorageKeyStore`):** Encrypts `m.cross_signing.*` and `m.megolm_backup.v1` in Matrix account data using a Curve25519/AES-HMAC-SHA2 key (optionally derived via PBKDF2 from a recovery passphrase). Supports default and non-default `m.secret_storage.key.*` IDs and zeroes temporary key buffers in `finally`.
- **Room-Key Backup (`MatrixKeyBackupService`):** Encrypts Megolm inbound room keys to Synapse (`/_matrix/client/v3/room_keys/*`). Never replaces or resets an existing untrusted backup during recovery.
- **Device Verification (`MatrixVerificationService`):** Supports interactive SAS (`m.sas.v1` emoji/decimal) verification; QR verification (`ShowReciprocateQr`) is explicitly rejected/unimplemented.
- **Recovery (`EncryptionRecoveryModal`):** Restores cross-signing and room keys from Secret Storage (via recovery key or passphrase), or via direct Room-Key Backup Decryption Key when `m.megolm_backup.v1` is missing from Secret Storage.

---

## 2. Device & E2EE Test Evidence (`qa_f07_e2ee_a`, `qa_f07_e2ee_b` on `sachat-staging`)

1. **Device 1 (`SAWEB_85b50b61039630862668`, `Remember me` unchecked):**
   - Listed own device with `Not verified` / `This session is not cross-signed yet` before setup.
   - Renamed device to `"QA Staging Laptop"` (`Updated server device name for SAWEB_85b50b61039630862668.`).
   - Completed Cross-Signing & Secret Storage setup with passphrase mode (`Cross-signing identity: Ready (3 of 3 signing keys cached)`, `Secret Storage: Unlocked and ready`, `Encrypted key backup: Synced (v1)`).
   - Created encrypted room `!5Lhh1tygFC2p3zpe8XrRvjFZfAq5i1MlrgVh-fWeZm8` (`m.megolm.v1.aes-sha2`), `qa_f07_e2ee_b` joined, sent `"F07 Historical Secret Message"` (`PUT .../send/m.room.encrypted/...` 200), verified `Backed-up keys: 1`, and signed out (`POST /logout` 200).
2. **Device 2 (`SAWEB_5c056fb6d02da5d6dece`, fresh login, 0 local room keys):**
   - Initially displayed `Server Key Backup: Backup untrusted` and `DecryptionError` (never silently trusted).
   - Rejected wrong recovery passphrase (`"Recovery passphrase is incorrect."`) and invalid recovery key (`"Recovery key is invalid. Check that you entered the complete Matrix recovery key."`) while preserving `Backup version: 1` (`Backed-up keys: 1`).
   - Valid passphrase unlocked Secret Storage, restored `1 / 1 keys across 1 room(s)`, transitioned to `Enabled and verified`, and decrypted `"F07 Historical Secret Message"` in the timeline.
   - Confirmed `Sessions & devices` showed `Verified through cross-signing` and enforced the current-device revocation guard (`Revoke this active browser session?` + required acknowledgment checkbox).
   - Signed out cleanly (`POST /logout` 200).

---

## 3. Verification Capabilities & Gaps

- **Supported:** SAS (`m.sas.v1`) emoji & decimal verification, mismatch cancellation, timeout/listener cleanup, and UIA password-protected device revocation (`tests/matrixVerification.test.mjs`).
- **Not Implemented (Explicitly Rejected):** QR code device verification (`ShowReciprocateQr` in `src/matrixVerification.ts` sets `QR verification is not enabled in this phase. Cancel and restart using SAS emoji or number comparison.`).

---

## 4. Logout & Local Crypto Cleanup Investigation

- `signOutMatrix()` calls `client.logout(true)` (revoking the Matrix `deviceId` on Synapse) and `clearLocalSessionState()`, which calls `client.clearStores({ cryptoDatabasePrefix: 'sa-chat-<userId>-<deviceId>' })`.
- **Safety & Scope:** Clearing is strictly scoped to the revoked `{ userId, deviceId }` IndexedDB prefix (`sa-chat-<userId>-<deviceId>`), never touches Account B's stores, and never deletes server-side cross-signing or key backups. `MatrixTabCoordinator` arbitrates single-leader access so standby tabs do not collide during cleanup. Soft-expiry (`expireLocalAuthSession`) preserves `clearCryptoStore: false`.
- **Intentionality:** Because `/logout` permanently invalidates that device on Synapse, removing its local store is intentional and safe; a subsequent login recovers encrypted history via server key backup + recovery credentials.

---

## 5. Regression Results

- `pnpm test`: **110/110 passed** (exit code `0`).
- `pnpm exec tsc -b`: **passed** (exit code `0`).
- `pnpm run build`: **passed** (exit code `0`).
- `backend/.venv/Scripts/python.exe -m pytest backend/tests/test_auth_and_sessions.py backend/tests/test_devices_and_uploads.py backend/tests/test_websocket_and_messages.py -q`: **10/10 passed** (exit code `0`).
- Live Matrix E2EE & auth staging tests (`SA_CHAT_STAGING_URL=http://localhost:5179`): **67/67 passed** (exit code `0`).
- Live browser Recovery Center & device security acceptance tests: **all passed**.
