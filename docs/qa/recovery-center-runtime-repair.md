# SA Chat — Recovery Center Runtime Repair Report

**Branch:** `fix/recovery-center-runtime` (branched from `fix/e2ee-existing-chat-recovery` at `ff208a1`)
**Date:** 2026-12-15
**Scope:** End-to-end runtime repair of Recovery Center UI, Cross-Signing & Secret Storage status checks, backup setup terminal state transitions, error mapping, and live Docker `web` bundle alignment.

---

## 1. Exact Root Causes Found

1. **Stale running Docker `web` bundles:**
   - Both `sachat-web-1` (dev) and `sachat-staging-web-1` (staging) were running containers built prior to `ff208a1`, serving an older bundle in the browser.
2. **Backup setup stuck indefinitely in `Setting up` (`src/matrixKeyBackup.ts` & `src/App.tsx`):**
   - `MatrixKeyBackupService.setupAndUploadHistoricalBackup()` set `state: 'setting_up'` at start and had **no `catch` block**. Any failure (such as `loadSessionBackupPrivateKeyFromSecretStorage()`, an untrusted backup, or an incomplete upload) left `snapshot.state === 'setting_up'` and `lastSyncedAt: null` (`Pending`) indefinitely.
   - `src/App.tsx` swallowed setup errors with `.catch(() => undefined)`, hiding the failure from the user.
   - An older async `refreshStatus()` call could also overwrite a newer setup or restore state without a generation guard.
3. **Raw `loadSessionBackupPrivateKeyFromSecretStorage` error leakage & non-default/missing `m.megolm_backup.v1` handling:**
   - Checking `secretStorage.isStored('m.megolm_backup.v1')` only confirmed that an entry existed in account data, not that the unlocked Secret Storage key could decrypt it. When `m.megolm_backup.v1` was encrypted under another key ID or missing, `loadSessionBackupPrivateKeyFromSecretStorage()` threw `loadSessionBackupPrivateKeyFromSecretStorage: missing decryption key in secret storage` directly to the UI.
   - `runRestore()` rethrew raw SDK errors directly into `EncryptionRecoveryModal`.
4. **Initial stale `Not configured` modal state on open (`src/components/EncryptionRecoveryModal.tsx`):**
   - Opening `Encryption & Chat Recovery` before initial background startup sync completed showed `Not configured` / `Set up & upload key backup` instead of triggering `onRefreshBackup()`.
5. **Contradictory Cross-signing & Secret Storage status (`src/matrixSecuritySetup.ts` & `src/components/MatrixSecuritySetupDialog.tsx`):**
   - `MatrixSecuritySetup.getStatus()` did not independently expose `cachedPrivateKeysCount`, `crossSigningInSecretStorage`, `secretStorageKeyExists`, `secretStorageUnlocked`, `backupSecretStored`, `backupPrivateKeyAvailable`, `keyBackupTrusted`, and `passphraseMetadataExists`.
   - `MatrixSecuritySetupDialog.tsx` could display `Cross-signing identity: Ready` alongside `Secret Storage: Key exists; setup incomplete` and `Recovery passphrase: Configured` even when `m.megolm_backup.v1` was absent or Secret Storage was locked.

---

## 2. Runtime Call Sequence (Before vs. After)

### Before
1. User clicks **Encryption & Chat Recovery** -> modal opens with stale `Not configured` if startup check is still in flight.
2. `setupAndUploadHistoricalBackup()` sets `state = 'setting_up'` -> calls `loadSessionBackupPrivateKeyFromSecretStorage()` -> throws raw error -> `App.tsx` catches and ignores -> UI stays stuck in `Setting up` / `Last synced: Pending`.
3. User clicks **Restore encrypted chats** -> `isStored('m.megolm_backup.v1')` returns truthy even when undecryptable by the entered key -> `loadSessionBackupPrivateKeyFromSecretStorage()` throws raw `missing decryption key in secret storage` -> raw SDK error shown in modal.

### After
1. Opening `EncryptionRecoveryModal` immediately calls `onRefreshBackup()` when connected, fetching live server backup state (`Backup version`, `Backed-up keys`, `Secret Storage` lock state, `Backup key stored`).
2. `setupAndUploadHistoricalBackup()` checks `m.megolm_backup.v1` and `keyStore.hasCachedKey()` before loading from Secret Storage, wraps the entire flow in `try/catch`, maps errors via `mapRecoveryError()`, and always transitions to a definitive terminal state (`key_unavailable`, `untrusted`, or `sync_error`) guarded by `statusGeneration`.
3. `restoreWithRecoveryKey()` / `restoreWithPassphrase()`:
   - Unlocks Secret Storage (checking default & non-default keys).
   - Verifies `await this.client.secretStorage.get('m.megolm_backup.v1')` actually decrypts before calling `loadSessionBackupPrivateKeyFromSecretStorage()`.
   - Falls back to direct Room-Key Backup Decryption Key import (`storeSessionBackupPrivateKey` + `isKeyBackupTrusted` + best-effort `healBackupSecretInStorage`) or `restoreKeyBackupWithPassphrase` when applicable.
   - Maps all failures through `mapRecoveryError()` so raw SDK errors are never shown as the primary user message, while recording secret-free diagnostics in `diagnostic`.

---

## 3. Changed Files
- `src/matrixKeyBackup.ts`: `statusGeneration` stale-response guard, `mapRecoveryError()`, `setupAndUploadHistoricalBackup` `try/catch` terminal state transitions, `secretStorage.get('m.megolm_backup.v1')` verification before `loadSessionBackupPrivateKeyFromSecretStorage()`, and `diagnostic` field.
- `src/matrixSecretStorage.ts`: (from `ff208a1`, preserved) multi-key Secret Storage unlock and buffer zeroing.
- `src/matrixSecuritySetup.ts`: Independent cryptographic status checks (`cachedPrivateKeysCount`, `crossSigningInSecretStorage`, `secretStorageKeyExists`, `secretStorageUnlocked`, `backupSecretStored`, `backupPrivateKeyAvailable`, `keyBackupTrusted`, `passphraseMetadataExists`).
- `src/components/MatrixSecuritySetupDialog.tsx`: Independent status rendering matching real cryptographic state.
- `src/components/EncryptionRecoveryModal.tsx`: Automatic `onRefreshBackup()` on open, passphrase metadata vs usable backup key status, `Recovery needs attention` label, and collapsible `Developer diagnostics` (no secrets).
- `src/App.tsx`: Surface `setupAndUploadHistoricalBackup` failures via `notify(humanError(...))` instead of swallowing them silently.
- `tests/matrixKeyBackup.test.mjs`: Added regression test verifying `setupAndUploadHistoricalBackup` never remains stuck in `setting_up` and never exposes raw `loadSessionBackupPrivateKeyFromSecretStorage` errors.

---

## 4. Verification Evidence

### Browser UI Acceptance (Headless Microsoft Edge CDP against `https://localhost:9443`)
Executed against the rebuilt `sachat-staging-web` container with real button clicks and fresh browser profiles:
- **Recovery Key flow (`mode=recovery_key`):**
  - Opened `Encryption & Chat Recovery` -> verified `Backup version: 1`, `Backup key stored: In Secret Storage`, and NOT stuck in `Setting up`.
  - Entered invalid recovery key -> clicked `Restore encrypted chats` -> clean human-readable error displayed (`loadSessionBackupPrivateKeyFromSecretStorage` absent).
  - Entered valid recovery key -> clicked `Restore encrypted chats` -> `Recovery completed`, `Server Key Backup: Enabled and verified`, closed modal -> historical encrypted message (`UI-QA-E2EE-History-ddc4376e-957c-4288-b865-0889a975bed9`) decrypted and rendered in DOM (`consoleErrors=0`).
- **Recovery Passphrase flow (`mode=passphrase`):**
  - Opened `Encryption & Chat Recovery` -> switched to `Recovery Passphrase` tab -> entered wrong passphrase -> clicked `Unlock & restore chats` -> clean error displayed.
  - Entered valid passphrase -> clicked `Unlock & restore chats` -> `Recovery completed`, closed modal -> historical encrypted message decrypted and rendered in DOM (`consoleErrors=0`).

### Live Staging Matrix E2EE Recovery (`https://localhost:9443`, Synapse v1.166.0 + Rust Crypto WASM)
- Verified `verify_existing_account_recovery.mjs` (exit code 0):
  - Backup `v1` preserved across wrong-credential attempts, recovery key restoration, passphrase restoration, repeated idempotent recovery, encrypted attachment decryption + **SHA-256** verification, and missing `m.megolm_backup.v1` direct backup-key recovery (`Charlie cRestore: Restored 1 of 1 room keys across 1 room(s)`).

### Automated Regression Suite
- `pnpm test`: **87 passed, 0 failed, 0 skipped**.
- `pnpm exec tsc -b`: **exit 0**.
- `pnpm run build`: **passed** (`dist/` built cleanly).
- `backend\.venv\Scripts\python.exe -m pytest backend/tests`: **26 passed, 5 skipped** (host suite; live DB/Redis tests skipped without test URLs).
- Live PostgreSQL & Redis integration (`tests/test_postgres_integration.py`, `tests/test_redis_integration.py` on `sachat_default` with `sa_chat_test` and Redis DB 15): **5 passed, 0 failed**.
- Docker Compose validation (`dev`, `prod` with `.env.example` + placeholder domain env, `staging` with `.env.staging.example`) & `git diff --check`: **exit 0**.
- Dev container `sachat-web-1` rebuilt and updated (`docker compose build web && docker compose up -d --no-deps web`); `sachat-staging` stopped cleanly (`local-stack.ps1 -Mode staging -Action stop`, volumes preserved).

---

## 5. Remaining Limitations
- Built-in webview browser (`https://localhost:9443`) rejected Caddy's internal self-signed CA (`net::ERR_CERT_AUTHORITY_INVALID`); full UI acceptance was executed in headless Microsoft Edge with `--ignore-certificate-errors`.
- If `m.megolm_backup.v1` is absent from Secret Storage and the user has neither another trusted device nor the original Room-Key Backup Decryption Key, server-backed room keys cannot be decrypted.
