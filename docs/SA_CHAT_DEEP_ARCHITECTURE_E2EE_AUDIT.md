# SA Chat — Deep Architecture, Security & E2EE Audit

**Audit Date:** 2026-12-27  
**Repository:** `h:\SA Chat` (`sa-chat-web@0.1.0`)  
**Matrix SDK:** `matrix-js-sdk@45.2.0` (with `@matrix-org/matrix-sdk-crypto-wasm`)  
**Frontend Stack:** React `^19.3.1`, TypeScript `~5.7.2`, Vite `^6.0.5`, Tailwind CSS `4.3.5`  
**Audit Type:** Read-only deep technical investigation (no application files modified)  
**Test Execution Baseline:** `node --experimental-strip-types --test tests/*.test.mjs` — **224 tests, 223 passed, 0 failed, 1 skipped** (39.94s)

---

## 1. Executive Summary

SA Chat is a serious, security-conscious Matrix web client built on `matrix-js-sdk@45.2.0` with Rust Crypto WASM, implementing encrypted direct messaging, encrypted attachments, cross-signing, Secret Storage, dual recovery key/passphrase backup restoration, SAS device verification, multi-tab coordination, encrypted offline outbox/scheduled messages, and E2EE-safe Web Push (`event_id_only`).

The project’s **design intent and defensive posture are generally strong**: it avoids automatic `resetKeyBackup()`, avoids replacing existing cross-signing identities, redacts diagnostic strings, enforces HTTPS outside explicit dev LAN opt-in, validates Matrix UIA flows safely, validates Web Push endpoints against SSRF, and uses AES-GCM WebCrypto wrapping for locally queued/scheduled messages.

However, deep code tracing and direct verification against the installed `matrix-js-sdk@45.2.0` type definitions revealed **four P0 correctness/security bugs** and several major reliability, architecture, and test-coverage gaps:

1. **Asymmetric Device Trust Evaluation (`src/matrixVerification.ts:422-425`, `src/components/DeviceVerificationDialog.tsx:97-111`)** — Directly explains inconsistent verification states between two devices. The current device requires `crossSigningVerified`, whereas other devices accept `status.isVerified()` (`localVerified || crossSigningVerified`). A peer device verified locally without cross-signing displays as **Verified** while the current device displays as **Not verified**.
2. **Unvalidated `storeSessionBackupPrivateKey` Write (`src/matrixKeyBackup.ts:651-673`)** — Calls `crypto.storeSessionBackupPrivateKey(decoded, info.version)` *before* validating it via `isKeyBackupTrusted(info)`, violating the explicit `matrix-js-sdk@45.2.0` contract (`crypto-api/index.d.ts:500-507`). A wrong key (or a Secret Storage key when `m.megolm_backup.v1` is missing) is written directly into Rust Crypto storage without rollback.
3. **Web Locks Acquisition Race Condition (`src/tabCoordinator.ts:773-795`)** — `startWithWebLocks()` acquires a lock with `ifAvailable: true`, fires `this.holdLock(lockName)` asynchronously, and immediately returns `true`, *releasing the lock* before `holdLock()` acquires it. Concurrent tabs can both become `'leader'` and collide on the same IndexedDB crypto store and single-use refresh tokens.
4. **Sign-Out / Re-Login Device Identity Mismatch (`src/matrixChat.ts:1765-1771`)** — `signOutMatrix()` calls `client.logout(true)` (revoking the device on the homeserver), yet passes `clearDeviceId: false`, `clearCryptoStore: false`, and `clearRememberedDevice: false` to `clearLocalSessionState()`. Signing back in with `rememberMe: true` reuses the revoked `device_id` alongside stale Rust Crypto IndexedDB state.

**Realistic Overall Scores:**
- **Overall Architecture:** `6.5 / 10`
- **Overall Security Posture:** `6.8 / 10`
- **Operational Verification Status:** Unit tests pass (223/224), but **all cryptographic, verification, backup, and multi-tab tests run against synthetic JS fakes**—none verify real `@matrix-org/matrix-sdk-crypto-wasm`, real IndexedDB, real Web Locks interleaving, or live two-device SAS flows.

---

## 2. Project Architecture Overview

SA Chat is primarily a **browser-native Matrix client** (`src/`) that talks directly to a Matrix homeserver (`/_matrix`, `/_synapse`) and a Sygnal push gateway (`/push-config`). A secondary Python/FastAPI backend exists under `backend/app/` (legacy/companion infrastructure) and reverse-proxy/deployment configs reside under `ops/`.

Key architectural layers in the browser app:
- **Transport & Security Guards:** `src/transportSecurity.ts`, `validateMatrixBaseUrl()` in `src/matrixChat.ts`.
- **Session & Multi-Tab Coordination:** `src/tabCoordinator.ts`, `src/matrixChat.ts`.
- **Matrix Client & Messaging Pipeline:** `src/matrixChat.ts`, `src/pendingOutbox.ts`, `src/scheduledMessages.ts`, `src/matrixInvitations.ts`.
- **Cryptographic Identity, Backup & Recovery:** `src/matrixSecretStorage.ts`, `src/matrixSecuritySetup.ts`, `src/matrixKeyBackup.ts`, `src/matrixUia.ts`, `src/matrixDevices.ts`.
- **Verification & Trust State:** `src/matrixVerification.ts`, `src/contactDevicePreferences.ts`.
- **Notifications & Web Push:** `src/matrixNotifications.ts`, `src/webPush.ts`, `public/sw.js`.
- **Presentation & Orchestration Monolith:** `src/App.tsx` (3,435 lines) plus dialogs (`DeviceVerificationDialog.tsx`, `EncryptionRecoveryModal.tsx`, `MatrixSecuritySetupDialog.tsx`, etc.) and a large `liquid-glass` WebGL UI engine (~7,600 lines across `src/components/liquid-glass/`).

---

## 3. Complete File & Module Inventory

### 3.1 Core TypeScript / React Source (`src/`)

| File | Lines | Responsibility |
|---|---:|---|
| `src/components/liquid-glass/engine.ts` | 3,499 | WebGL liquid-glass visual effect engine (unrelated to E2EE) |
| `src/App.tsx` | 3,435 | Main UI, auth, Matrix lifecycle, sync listeners, outbox, scheduling, push, verification/backup wiring |
| `src/matrixChat.ts` | 1,784 | MatrixClient creation, auth/register, token refresh, sync transitions, timeline mapping, encrypted media, room key JSON export/import, logout/cleanup |
| `src/components/liquid-glass/glass-popup.tsx` | 1,669 | Liquid-glass popup UI |
| `src/matrixVerification.ts` | 1,571 | `MatrixVerificationService`: verification flows, SAS lifecycle, device trust evaluation, room security summary |
| `src/components/liquid-glass/glass-layer.tsx` | 1,272 | Liquid-glass layer component |
| `src/components/DeviceVerificationDialog.tsx` | 1,101 | Verification requests, contact security overview, device rename/revoke/hide/alias UI |
| `src/matrixKeyBackup.ts` | 1,009 | `MatrixKeyBackupService`: backup state machine, startup checks, setup/upload polling, recovery key & passphrase restoration |
| `src/tabCoordinator.ts` | 964 | `MatrixTabCoordinator`, Web Locks / storage lease, `BroadcastChannel`, session/device storage helpers |
| `src/components/liquid-glass/dom-snapshot.ts` | 952 | DOM snapshot utility for liquid-glass |
| `src/matrixNotifications.ts` | 785 | Event classification, persistent deduplication, unread math, typing indicators, OS notification dispatch |
| `src/components/EncryptionRecoveryModal.tsx` | 750 | Key backup metrics, recovery key/passphrase restore, dual-recovery passphrase migration, file export/import |
| `src/webPush.ts` | 618 | VAPID config loading, SSRF-hardened push endpoint/gateway URL validation, Matrix pusher CRUD |
| `src/matrixSecretStorage.ts` | 454 | `MatrixSecretStorageKeyStore` (in-memory only), recovery key/passphrase unlock, dual-key passphrase migration, diagnostic redaction |
| `src/pendingOutbox.ts` | 298 | AES-GCM encrypted IndexedDB outbox for offline/retryable messages |
| `src/contactDevicePreferences.ts` | 281 | Account-scoped `localStorage` aliases and hidden-device lists for contacts |
| `src/matrixSecuritySetup.ts` | 229 | `MatrixSecuritySetup`: cross-signing status check, safe bootstrap, Secret Storage creation |
| `src/components/MatrixSecuritySetupDialog.tsx` | 216 | UI for cross-signing setup, recovery key acknowledgment, UIA password prompt |
| `src/matrixInvitations.ts` | 210 | Pending invite derivation, accept/reject/delete, empty-room removal |
| `src/matrixDevices.ts` | 201 | Homeserver `/devices` metadata fetch, UIA-protected rename, single/bulk revoke |
| `src/scheduledMessages.ts` | 143 | AES-GCM encrypted IndexedDB store for scheduled messages |
| `src/matrixUia.ts` | 133 | `executeWithPasswordUia` and `createPasswordUiAuthCallback` |
| `src/transportSecurity.ts` | 38 | Secure context enforcement & dev-only private LAN test mode |
| `src/main.tsx` | 24 | React 19 entry point and synchronous theme application |
| `public/sw.js` | 408 | Service worker: Cache API prefs & seen-event dedupe, E2EE push resolution, notification click routing |

### 3.2 Configuration & Dependencies (`package.json`, `vite.config.ts`, `tsconfig.app.json`)

- **`matrix-js-sdk`: `45.2.0`** (pinned exact version)
- **`matrix-encrypt-attachment`: `1.0.3`** (pinned exact version)
- **`@matrix-org/matrix-sdk-crypto-wasm`** excluded from Vite `optimizeDeps` and aliased to `index.mjs` in `vite.config.ts:10-21` so WASM loads cleanly in browser builds.
- **TypeScript:** `strict: true`, `lib: ["ES2024", "DOM", "DOM.Iterable"]`, `noUnusedLocals: true`, `noUnusedParameters: true`.
- **Vite dev proxy (`vite.config.ts:24-35`):** proxies `/api` and `/ws` to `localhost:8000`, `/_matrix` and `/_synapse` to `localhost:8008`, and `/push-config` to `https://127.0.0.1:8443` with `secure: false` (dev only).

---

## 4. System Dependency Map

```mermaid
flowchart TD
    UI["App.tsx (3,435 lines)"]
    UI --> CHAT["matrixChat.ts"]
    UI --> TAB["tabCoordinator.ts"]
    UI --> VER["matrixVerification.ts"]
    UI --> SEC["matrixSecuritySetup.ts"]
    UI --> BKP["matrixKeyBackup.ts"]
    UI --> OUT["pendingOutbox.ts"]
    UI --> SCH["scheduledMessages.ts"]
    UI --> NOTIF["matrixNotifications.ts"]
    UI --> PUSH["webPush.ts"]
    UI --> INV["matrixInvitations.ts"]

    CHAT --> TAB
    CHAT --> SS["matrixSecretStorage.ts"]
    CHAT --> OUT
    CHAT --> SCH
    CHAT --> TS["transportSecurity.ts"]
    CHAT --> SDK["matrix-js-sdk@45.2.0 + Rust Crypto WASM"]

    SEC --> SS
    SEC --> UIA["matrixUia.ts"]
    SEC --> SDK

    BKP --> SS
    BKP --> SDK

    VER --> DEV["matrixDevices.ts"]
    VER --> SS
    VER --> SDK

    DEV --> UIA
    DEV --> SDK

    PUSH --> TAB
    PUSH --> SW["public/sw.js"]
    NOTIF --> SW

    DLG_V["DeviceVerificationDialog.tsx"] --> PREF["contactDevicePreferences.ts"]
    DLG_V --> VER
    DLG_R["EncryptionRecoveryModal.tsx"] --> BKP
    DLG_S["MatrixSecuritySetupDialog.tsx"] --> SEC
```

**Circular Dependencies:** None detected at module import level.  
**State Ownership Overlap:**
- `App.tsx`, `MatrixSecuritySetup`, `MatrixKeyBackupService`, and `MatrixVerificationService` all independently fetch and cache overlapping slices of account security state (`crossSigningReady`, `secretStorageReady`, `identityExists`, `backupInfo`, device lists).
- `session` state is duplicated across `sessionRef.current`, React `session` state, `latestClientSessions` WeakMap (`matrixChat.ts:107`), `sessionStorage`, and `localStorage`.

---

## 5. Caching Architecture Analysis

### 5.1 Complete Browser Storage Inventory

| Storage | Key / Database | Module | Data Stored | Encrypted at Rest? | Cleared on Logout? |
|---|---|---|---|---|---|
| `sessionStorage` | `sa-chat.matrix-session` | `matrixChat.ts`, `tabCoordinator.ts` | `userId`, `deviceId`, `accessToken`, `refreshToken`, expiry metadata | No (plaintext JSON) | Yes |
| `sessionStorage` | `sa-chat.tab-device-id` | `tabCoordinator.ts` | Tab-scoped Matrix device ID | No | **No** on `signOutMatrix` (Yes on expire/revoke) |
| `sessionStorage` | `sa-chat.insecure-lan-test-mode` | `transportSecurity.ts` | Dev-only LAN opt-in flag | No | Yes |
| `localStorage` | `sa-chat.remembered-matrix-session` | `tabCoordinator.ts` | Persistent session incl. `accessToken` & `refreshToken` (max 30 days) | No (plaintext JSON) | Yes |
| `localStorage` | `sa-chat.remembered-devices` | `tabCoordinator.ts` | `{ homeserver\|localpart -> deviceId, userId, updatedAt }` | No | **No** on `signOutMatrix` |
| `localStorage` | `sa-chat.device-id` (legacy) | `tabCoordinator.ts` | Legacy shared device ID (cleanup only) | No | Partial |
| `localStorage` | `sa-chat.tab-lease.<key>` | `tabCoordinator.ts` | Fallback leader lease `{ tabId, expiresAt }` | No | Released on dispose |
| `localStorage` | `sa-chat:refresh:<key>` | `tabCoordinator.ts` | Fallback refresh lock `{ tabId, expiresAt }` | No | Released on unlock |
| `localStorage` | `sa-chat.contact-device-aliases.v1` | `contactDevicePreferences.ts` | Viewer-scoped remote device aliases | No | No |
| `localStorage` | `sa-chat.contact-hidden-devices.v1` | `contactDevicePreferences.ts` | Viewer-scoped hidden remote devices | No | No |
| `localStorage` | `sa-chat.webpush.*` | `webPush.ts` | Push metadata (`appId`, `pushkey`, `deviceId`, `profileTag`) | No | On unregister |
| `localStorage` | `sa-chat.typing-enabled`, `send-on-enter`, `read-receipts`, `quick-reaction-emojis`, `recent-reaction-emojis` | `App.tsx` | UI preferences | No | No |
| `localStorage` | Notification prefs & dedupe store | `matrixNotifications.ts` | Account-scoped prefs, muted room IDs, seen event IDs | No | No (bounded TTL) |
| `IndexedDB` | `sa-chat-<userId>-<deviceId>*` | `matrix-js-sdk` Rust Crypto | Olm/Megolm sessions, cross-signing keys, device keys, backup key | Managed by SDK (no `storageKey` passed) | **No** on `signOutMatrix` (Yes on revoke/wipe) |
| `IndexedDB` | `sa-chat-pending-outbox` | `pendingOutbox.ts` | Pending encrypted messages + non-extractable AES-GCM `CryptoKey` | Yes (AES-GCM 256) | Yes (scoped; clears key if empty) |
| `IndexedDB` | `sa-chat-scheduled-messages` | `scheduledMessages.ts` | Scheduled messages + non-extractable AES-GCM `CryptoKey` | Yes (AES-GCM 256) | Yes (scoped; clears key if empty) |
| Cache API | `sa-chat-sw-state-v1` | `public/sw.js` | `/_sa_chat_sw_internal/prefs.json` & `seen-events.json` (max 500, 7d TTL) | No | Yes (`SA_CHAT_CLEAR_PREFS`) |
| In-Memory | `MatrixSecretStorageKeyStore` (`WeakMap<MatrixClient, ...>`) | `matrixSecretStorage.ts` | Decoded Secret Storage key bytes (`Uint8Array`), zeroed on `clear()` | Memory only | Yes |
| In-Memory | `downloads` / `downloadUrls` | `App.tsx` | Decrypted attachment `Blob:` object URLs | Memory only | Revoked on room/workspace reset |

### 5.2 Evaluation of Caching Architecture

- **Strengths:**
  - `MatrixSecretStorageKeyStore` strictly keeps raw Secret Storage key bytes in memory inside a `WeakMap<MatrixClient, ...>` and explicitly zeroes them (`fill(0)`) on `clear()`.
  - `pendingOutbox.ts` and `scheduledMessages.ts` both use non-extractable WebCrypto AES-GCM-256 keys stored in IndexedDB (`extractable: false`), handle `db.onversionchange`, and purge the wrapping key when no entries remain.
  - `public/sw.js` now persists bounded seen-event IDs (500 entries, 7-day TTL) in Cache API and deletes stale `sa-chat-*` caches on activation.
- **Weaknesses:**
  - `pendingOutbox.ts` and `scheduledMessages.ts` duplicate nearly identical IndexedDB lifecycle, key generation, and AES-GCM wrapping code (~90% identical).
  - Decrypted attachment `Blob:` URLs (`downloads` in `App.tsx`) are held in memory for the entire session and never evicted per-room or on LRU basis (only on workspace reset/unmount).
  - `matrix-js-sdk`'s `initRustCrypto()` is called **without** a `storageKey` (`matrixChat.ts:435`), meaning the IndexedDB crypto store relies solely on browser origin isolation rather than an extra encrypted storage key layer (common for web clients, worth documenting).
  - `contactDevicePreferences.ts` stores contact Matrix IDs, device IDs, and custom aliases in plaintext `localStorage` indefinitely across logout.

---

## 6. Session Management Analysis

### 6.1 Execution Path: Login → Restore → Refresh → Logout

1. **Entry point:** `App.tsx:authenticate()` → `signInMatrix()` / `registerMatrix()` (`src/matrixChat.ts:627`, `778`).
2. **Device ID selection:** `resolveLoginDeviceId()` (`src/tabCoordinator.ts:442-477`) reuses `sa-chat.remembered-devices` when `rememberMe` is `true` *and* `isDeviceLockActiveInAnotherTab()` returns `false`; otherwise allocates a tab-scoped `SAWEB_<20 hex>` ID in `sessionStorage`.
3. **Persistence:** `saveSession()` writes `sa-chat.matrix-session` to `sessionStorage`, and if `rememberMe: true`, writes `sa-chat.remembered-matrix-session` (capped at `30 days`) + `sa-chat.remembered-devices` to `localStorage`.
4. **Restoration on reload:** `loadInitialSession()` (`src/tabCoordinator.ts:352-395`) reads `sessionStorage` first, falling back to `localStorage` remembered session and hydrating `sessionStorage` with the **exact same `deviceId`**.
5. **Tab coordination:** `App.tsx` instantiates `MatrixTabCoordinator`, calls `coordinator.start()`, and only calls `matrixApi.connectMatrix()` when `role === 'leader'`.
6. **Client connection:** `connectMatrix()` (`src/matrixChat.ts:364-441`) creates `MatrixClient` with `refreshToken` and `onTokenRefresh` callback, validates/refreshes tokens via `whoami()` or `refreshMatrixSession()`, then calls `client.initRustCrypto({ cryptoDatabasePrefix })`.
7. **Token refresh:** Scheduled by `computeNextRefreshDelayMs()` (capped at 3 min, min 15s, 65% of remaining lifetime). Serialized per-client via `inFlightRefreshes` WeakMap and cross-tab via `coordinator.withRefreshLock()`.
8. **Session expiry (`HttpApiEvent.SessionLoggedOut`):** `recoverSessionAfterLoggedOutEvent()` attempts a single forced refresh if a refresh token exists, with up to 3 exponential-backoff retries on transient errors.
9. **Logout:** `logout()` (`App.tsx`) → `signOutMatrix()` (`src/matrixChat.ts:1750-1784`) calls `client.logout(true)` then `clearLocalSessionState(...)` and broadcasts `session-terminated`.

### 6.2 Confirmed Session Defects

- **BUG-S1 (P0) — `startWithWebLocks()` Race Condition (`src/tabCoordinator.ts:773-795`):**
  ```ts
  const acquired = await this.locks!.request(lockName, { mode: 'exclusive', ifAvailable: true }, (lock) => {
    if (!lock || this.disposed) return false
    this.holdLock(lockName) // Queues a NEW lock request asynchronously!
    return true             // Releases the first lock immediately!
  })
  ```
  Two tabs starting at the same time can both receive `lock !== null`, return `true`, and both transition to `'leader'`.
  **Fix:** Hold the lock inside the *same* `navigator.locks.request` callback using `Promise.withResolvers<void>()` instead of releasing and re-requesting in `holdLock()`.

- **BUG-S2 (P0) — `signOutMatrix()` Revokes Server Device But Preserves Local Device ID & Crypto Store (`src/matrixChat.ts:1765-1771`):**
  `client.logout(true)` permanently deletes the device on Synapse, yet `clearLocalSessionState` is called with `clearDeviceId: false`, `clearCryptoStore: false`, `clearRememberedDevice: false`. Re-login with `rememberMe: true` reuses the old `device_id` and stale IndexedDB Olm/cross-signing store.
  **Contrast:** `onRevokeDevice` for the current device (`App.tsx`) clears device ID and crypto store properly.

- **BUG-S3 (P1) — `tryAcquireStorageLease()` Fails Open (`src/tabCoordinator.ts:849`):**
  When `localStorage` throws (quota/security/corruption), `catch { return true }` grants leadership blindly, risking split-brain if two tabs do the same.

- **BUG-S4 (P1) — Takeover Oscillation Window (`src/App.tsx` `onTakeoverRequested`):**
  On `request-takeover`, the leader calls `coordinator?.release()` and schedules `coordinator?.start()` only **60 ms** later. If the requesting tab is backgrounded or slow, the old leader immediately steals the lock back.

- **BUG-S5 (P1) — `pagehide` Teardown Without `pageshow` Recovery (`src/App.tsx`):**
  `onPageHide` tears down the Matrix client and releases the lock on bfcache navigation without a matching `pageshow` handler to re-initialize.

---

## 7. Encryption & E2EE Analysis

- **Initialization:** `client.initRustCrypto({ cryptoDatabasePrefix: getCryptoDatabasePrefix(session) })` (`src/matrixChat.ts:435`). Prefix sanitizes `${userId}-${deviceId}` to `sa-chat-<safe>`.
- **Room encryption enforcement:** `createEncryptedDirectRoom()` (`src/matrixChat.ts:1098-1122`) sets `initial_state: [{ type: 'm.room.encryption', content: { algorithm: 'm.megolm.v1.aes-sha2' } }]` and explicitly confirms via `client.getStateEvent()`. All send/edit/redact/react/upload helpers reject rooms where `!room.hasEncryptionStateEvent()`.
- **Encrypted attachments:** `sendEncryptedFile()` encrypts the full `ArrayBuffer` client-side via `matrix-encrypt-attachment` (`AES-256-CTR` + `SHA-256`), uploads as `application/octet-stream` without filename (`includeFilename: false`), and sends the `file` descriptor in the encrypted room event. `decryptRoomAttachment()` validates metadata, enforces `MAX_ENCRYPTED_DOWNLOAD_BYTES` (95 MB), streams with abort/timeout, deduplicates concurrent downloads, verifies SHA-256 integrity, and returns a Blob URL.
- **Confirmed Defect — `matrixChat.ts:1545`:** Error message says `"105 MB download limit"` while `MAX_ENCRYPTED_DOWNLOAD_BYTES` is `95 * 1024 * 1024` (95 MB).
- **Risk — `matrixChat.ts:1551-1554`:** Checks `ciphertext.byteLength !== declaredSize` against unauthenticated `attachment.info.size` (plaintext size metadata). Works for AES-256-CTR, but could falsely reject valid files from clients that omit/misreport `info.size`.

---

## 8. Chat Verification Analysis

- Room security summary is computed by `MatrixVerificationService.getRoomSecuritySummary(roomId)` (`src/matrixVerification.ts:942-1097`).
- Correctly handles:
  - `overallStatus: 'warning'` on changed identity (`needsUserApproval`), blocked device, or failed active/latest verification flow.
  - `overallStatus: 'unknown'` on unencrypted rooms, incomplete device load (`loadState !== 'loaded'`), zero devices, or unknown device status.
  - Ordinary user cancellation, timeout, and SAS mismatch map to `'unverified'` rather than `'failed'`.
- **Weakness:** In `getRoomSecuritySummary()`, a peer device with `localVerified: true` and `crossSigningVerified: false` is classified as `status: 'verified'` and added to `verifiedDeviceCount`, masking the difference between local-only trust and cryptographic cross-signing trust.

---

## 9. Device Verification Analysis

### 9.1 Root Cause of Two-Device Inconsistent Verification States

**Confirmed Code Root Causes (verified against `src/matrixVerification.ts` and `matrix-js-sdk@45.2.0`):**

1. **Asymmetric Trust Rule (`src/matrixVerification.ts:422-425`):**
   ```ts
   // Rust Crypto always sets localVerified=true for the current device itself,
   // so require crossSigningVerified before marking the current device verified.
   const verified = isCurrent ? Boolean(status?.crossSigningVerified) : Boolean(status?.isVerified())
   ```
   Per `node_modules/matrix-js-sdk/lib/crypto-api/index.d.ts:860-868`, `DeviceVerificationStatus.isVerified()` returns `true` if **either** `localVerified` **or** `crossSigningVerified` (with `trustCrossSignedDevices`).
   - Result: If Device A completes SAS with Device B *without* cross-signing private keys unlocked/available (or before SSK signatures sync), Device A sees Device B as **Verified** (`localVerified = true`), while Device A sees *itself* as **Not verified** (`crossSigningVerified = false`).
   - `DeviceVerificationDialog.tsx:97-111` displays the same **"Verified"** label and green shield icon for both local-only and cross-signed peer devices.

2. **Forced Trust Refresh Gets Cancelled (`src/matrixVerification.ts:242-261`, `1216-1231`):**
   - On `VerificationPhase.Done` and `verifier.verify()` completion, `scheduleTrustRefresh()` schedules a 2,000 ms timer calling `refreshDevices()` (`forceDownload: true`).
   - However, `onDevicesUpdated`, `onTrustChanged`, and `onKeysChanged` all call `this.clearTrustRefreshTimer()` and schedule `scheduleEventRefresh()` with **`forceDownload: false`** (local cache only!).
   - If any of those SDK events fires within 2 seconds of completion, the forced `/keys/query` download is cancelled, leaving newly uploaded cross-signing signatures unrefetched.

3. **Silent Local-Only Fallback in `confirmSas()` (`src/matrixVerification.ts:799-823`):**
   - `ensureCrossSigningUnlockedIfNeeded()` returns early if `!status?.privateKeysInSecretStorage`. When Secret Storage does not hold cross-signing private keys, `confirmSas()` proceeds anyway and completes verification as **local-only** trust without signing the device with the self-signing key.

4. **Upstream Tie-Break Limitation (`matrix-js-sdk@45.2.0`):**
   - As documented in `docs/engineering/NOTIFICATION_AND_VERIFICATION_ROOT_CAUSE_AUDIT.md`, `RustSASVerifier.replaceInner` in `node_modules/matrix-js-sdk/lib/rust-crypto/verification.js` does not re-emit `ShowSas` after a simultaneous-start tie-break if callbacks were cleared. Live two-device testing remains **unverified** in this audit.

### 9.2 Verification Service Strengths
- Deduplication via `transactionId` (`roomId|otherUserId|transactionId`) and `WeakMap<VerificationRequest, string>`.
- Terminal wrapper replacement allowed even while `verifierRunning === true` (`matrixVerification.ts:1278`).
- `detachVerifier(flow)` cleanly removes `ShowSas`, `Cancel`, and `ShowReciprocateQr` listeners on terminal transitions (`Done`, `Cancelled`, timeout, error).
- `syncActiveFlows()` only calls `this.publish()` when a flow actually changed or is active.

---

## 10. Cross-Signing Analysis

- `MatrixSecuritySetup` (`src/matrixSecuritySetup.ts`) checks `userHasCrossSigningKeys(userId, true)` and `getUserDeviceInfo([userId], true)` before deciding whether setup is safe.
- **Strong safeguard:** Refuses to pass `setupNewCrossSigning: true` whenever `identityExists || publicKeysOnDevice`, preventing accidental identity resets that break trust for all contacts.
- **UIA handling:** `src/matrixUia.ts` cleanly supports `m.login.dummy` and `m.login.password` retries, clearing `password = ''` and `auth.password = ''` in `finally`.
- **Weakness:** `performRefreshDevices()` and `securitySetup.getStatus()` both run `userHasCrossSigningKeys(userId, true)` + `getUserDeviceInfo([userId], true)` independently, duplicating network calls whenever account data changes.

---

## 11. Key Management & Recovery Analysis

- **Backup Service (`src/matrixKeyBackup.ts`):** Uses `CryptoApi` backup APIs cleanly, listens to `CryptoEvent.KeyBackupStatus`, `KeyBackupSessionsRemaining`, `KeyBackupFailed`, and `KeyBackupDecryptionKeyCached`, never calls `resetKeyBackup()` when any server backup exists, and checks backup version stability before and after unlocking.
- **Dual-recovery passphrase migration (`src/matrixSecretStorage.ts:320-445`):** Correctly validates the existing recovery key, decrypts all 3 cross-signing secrets + `m.megolm_backup.v1`, derives the new PBKDF2 passphrase key, self-verifies with `checkKey()`, and re-encrypts secrets under `[defaultKeyId, added.keyId]`. Zeroes key buffers in `finally`.
- **CONFIRMED BUG — `restoreWithRecoveryKey()` (`src/matrixKeyBackup.ts:651-673`):**
  Calls `crypto.storeSessionBackupPrivateKey(decoded, info.version)` **before** checking `crypto.isKeyBackupTrusted(info).matchesDecryptionKey`.
  - In the `matchedSecretStorage` branch (lines 651-658), if `m.megolm_backup.v1` is absent, it stores the **Secret Storage key bytes** as the backup key!
  - In the direct-backup-key branch (lines 663-673), an invalid key is persisted into the Rust Crypto store before throwing an error.
  - **Fix:** Validate the candidate curve25519 public key against `info.auth_data.public_key` locally (or restore the previously saved backup key in `catch`/`finally` if `matchesDecryptionKey` is `false`). Never call `storeSessionBackupPrivateKey()` on an unverified key.

---

## 12. Matrix SDK Integration Analysis (`matrix-js-sdk@45.2.0`)

Verified directly against `node_modules/matrix-js-sdk/lib/client.d.ts` and `lib/crypto-api/index.d.ts`:

| API / Method | Classification | Audit Finding |
|---|---|---|
| `client.initRustCrypto({ cryptoDatabasePrefix })` | Supported public API | Valid signature (`client.d.ts:1200`). Used correctly. |
| `client.clearStores({ cryptoDatabasePrefix })` | Supported public API | Valid signature (`client.d.ts:993`). Skipped on `signOutMatrix()` (BUG-S2). |
| `client.logout(stopClient)` | Supported public API | Valid (`client.d.ts:2775`). Called with `true`. |
| `client.refreshToken(refreshToken)` | Supported public API | Valid (`client.d.ts:2700`). |
| `client.setDeviceDetails(deviceId, body)` | Supported public API | Valid (`client.d.ts:3187`). Casts `auth` onto body via `as { display_name: string }` in `matrixDevices.ts:105` (minor typing workaround). |
| `client.deleteDevice` / `deleteMultipleDevices` | Supported public API | Valid (`client.d.ts:3198, 3207`). |
| `client.downloadKeysForUsers(userIds)` | Supported public API | Valid (`client.d.ts:3309`). Used as fallback in `matrixVerification.ts:497`, but results aren't in Rust Crypto store so status becomes `'unknown'`. |
| `crypto.storeSessionBackupPrivateKey(key, version)` | Supported public API | Valid (`crypto-api/index.d.ts:507`), **misused** without pre-validation (violates documented caller contract). |
| `crypto.isKeyBackupTrusted(info)` | Supported public API | Valid. Relied upon *after* writing the key. |
| `crypto.getDeviceVerificationStatus(u, d)` | Supported public API | Valid (`crypto-api/index.d.ts:244`). `isVerified()` includes `localVerified` (`index.d.ts:860-868`). |
| `client.http.opts.refreshToken = ...` | **Internal SDK detail** | Direct mutation of `client.http.opts` in `matrixChat.ts:465, 504` and `App.tsx` `onTokensSynced` bypasses public SDK token state setters. |

---

## 13. Security Findings

| ID | Severity | Location | Finding & Impact | Recommended Fix |
|---|---|---|---|---|
| SEC-01 | **High** | `src/matrixVerification.ts:422-425`, `DeviceVerificationDialog.tsx:97-111` | Remote devices show as **Verified** on `localVerified` alone while current device requires `crossSigningVerified`. Creates false trust parity and confusing two-device state. | Explicitly distinguish `Cross-signed` vs `Locally verified` in both `DeviceView` and UI badges/counts. |
| SEC-02 | **High** | `src/matrixKeyBackup.ts:651-673` | Unvalidated key written via `storeSessionBackupPrivateKey()` before checking `matchesDecryptionKey`. Corrupts local backup decryption key state on wrong input or missing `m.megolm_backup.v1`. | Verify key matches `info.auth_data.public_key` before calling `storeSessionBackupPrivateKey()`, or save/restore prior key on mismatch. |
| SEC-03 | **High** | `src/tabCoordinator.ts:773-795` | Web Locks race allows two concurrent tabs to act as `'leader'` on the same Olm/Megolm store and single-use refresh tokens. | Hold the Web Lock inside one `navigator.locks.request` callback via `Promise.withResolvers()`. |
| SEC-04 | **Medium** | `src/matrixChat.ts:1765-1771` | Explicit logout (`client.logout(true)`) preserves local `deviceId`, `remembered-devices`, and Rust Crypto IndexedDB store, risking device ID reuse with stale cryptographic state. | On explicit logout, clear device ID, remembered device mapping, and crypto store (or verify explicit product requirement for preserving store and prevent reusing revoked `device_id`). |
| SEC-05 | **Medium** | `src/matrixChat.ts:319, 331`, `src/tabCoordinator.ts:300` | Plaintext `accessToken` and `refreshToken` persisted in `sessionStorage` and `localStorage` (`rememberMe`). Any XSS achieves full session hijacking for up to 30 days. | Standard SPA trade-off; enforce strict CSP headers in deployment (`nginx.conf`, Caddyfile) and keep token lifetimes short. |
| SEC-06 | **Medium** | `src/tabCoordinator.ts:849` | Fallback storage lease `catch` block fails open (`return true`), allowing split-brain leaders on storage errors. | Fail closed (`return false` / stay `'standby'`) or surface an explicit storage-error state. |
| SEC-07 | **Low** | `src/contactDevicePreferences.ts`, `src/App.tsx` | Contact user IDs, device IDs, and custom aliases persist in plaintext `localStorage` across logout (scoped by viewer userId). | Offer clear-local-data on logout / shared-device mode. |
| SEC-08 | **Low** | `src/matrixChat.ts:1551-1554` | Download truncation check trusts unauthenticated `info.size` metadata rather than solely relying on AES-CTR/SHA-256 integrity. | Treat `info.size` as hint only when SHA-256 hash matches. |
| SEC-09 | **Info** | `src/matrixChat.ts:435` | `initRustCrypto()` does not pass an explicit `storageKey`. | Acceptable for browser origin isolation; document as residual local-device risk. |

---

## 14. Logic Issues & Root Causes

1. **Two-device verification mismatch:** `isCurrent ? crossSigningVerified : isVerified()` (`matrixVerification.ts:424`) + `scheduleTrustRefresh()` cancellation (`matrixVerification.ts:242-261`).
2. **Stale backup key overwrite:** `storeSessionBackupPrivateKey` called before `isKeyBackupTrusted` (`matrixKeyBackup.ts:652, 666`).
3. **Double-lock Web Locks gap:** `startWithWebLocks()` returns after scheduling `holdLock()` (`tabCoordinator.ts:773-795`).
4. **Revoked-device reuse on re-login:** `signOutMatrix()` leaves `sa-chat.remembered-devices` and crypto store intact (`matrixChat.ts:1765-1771`).
5. **60 ms takeover race:** `onTakeoverRequested` in `App.tsx` releases leadership and re-requests it after 60 ms.
6. **`pagehide` without `pageshow`:** Returning from bfcache leaves `MatrixClient` stopped and `tabCoordinator` disposed.
7. **Toast timer race:** `notify()` in `App.tsx` does not clear previous `setTimeout`, truncating newer toasts.
8. **Error string mismatch:** `matrixChat.ts:1545` reports `"105 MB"` while `MAX_ENCRYPTED_DOWNLOAD_BYTES` is `95 MB`.
9. **Merge/indentation artifact:** `src/App.tsx` inside the `!sessionScopeKey` branch resets invitation/room states with broken indentation.

---

## 15. Performance Bottlenecks

- **Redundant network fetches on account data events (`App.tsx`):** `accountDataListener` triggers `securitySetup.getStatus()`, `keyBackupService.refreshStatus()`, and `verificationService.refreshDevices()` concurrently on every `m.secret_storage.*`/`m.cross_signing.*`/`m.megolm_backup.*` event, issuing duplicate `/keys/query` and `/devices` requests.
- **Unscoped forced key downloads (`matrixVerification.ts:377-380`):** `refreshDevices()` defaults to `forceDownload: true`, calling `getUserDeviceInfo(allWatchedUsers, true)` and `getDevices()` on every user-selection or manual refresh.
- **Unbounded in-memory Blob URL cache (`App.tsx`):** Decrypted image Blob URLs accumulate in `downloads` for the entire session without LRU eviction.
- **`App.tsx` render surface (3,435 lines):** High state density in a single root component causes broad re-renders on sync/typing/verification ticks (e.g., `activeVerificationCount` recomputed every render).
- **Large unrelated UI engine:** `src/components/liquid-glass/` (~7,600 lines) dominates source size and bundle footprint.

---

## 16. Architectural Weaknesses

- **God component:** `src/App.tsx` (3,435 lines) mixes auth, session lifecycle, Matrix event listeners, outbox flushing, scheduled messages, push registration, verification orchestration, and full UI rendering.
- **Duplicated IndexedDB encryption layer:** `pendingOutbox.ts` and `scheduledMessages.ts` repeat nearly identical IDB open/versionchange/AES-GCM key-wrapping code.
- **Overlapping security status ownership:** `App.tsx`, `MatrixSecuritySetup`, `MatrixKeyBackupService`, and `MatrixVerificationService` each maintain separate slices of security state.
- **Direct mutation of SDK internals:** `client.http.opts.refreshToken = ...` in `matrixChat.ts` and `App.tsx`.

---

## 17. Redundant and Unnecessary Implementations

1. Duplicate IndexedDB AES-GCM wrapper logic across `src/pendingOutbox.ts` and `src/scheduledMessages.ts`.
2. Duplicate `userHasCrossSigningKeys(userId, true)` + `getUserDeviceInfo([userId], true)` calls between `MatrixSecuritySetup.getStatus()` and `MatrixVerificationService.performRefreshDevices()`.
3. `syncActiveFlows()` diagnostic `console.info` always active in production (`matrixVerification.ts:1518-1522`).
4. `src/App.tsx` duplicate reset block in `!sessionScopeKey` branch.

---

## 18. Optimization Recommendations

| Optimization | Current Implementation | Proposed Architecture | Expected Benefit | Complexity | Regression Risk |
|---|---|---|---|---|---|
| Coalesce security status refreshes | 3 separate services call `/keys/query` & `/devices` on account data events | Single debounced coordinator fetching device/cross-signing/backup status once | 50–70% fewer redundant crypto network calls | Medium | Low |
| Shared encrypted IDB utility | Duplicated in `pendingOutbox.ts` & `scheduledMessages.ts` | Extract `src/encryptedIdb.ts` helper | Less code, single security audit surface | Low | Low |
| LRU eviction for decrypted attachment Blobs | Unbounded `downloads` map in `App.tsx` | Cap to e.g. 50 active image URLs, revoking oldest | Lower tab memory usage | Low | Low |
| Lazy/non-forced `refreshDevices` | `forceDownload: true` default on `setObservedUsers` | Pass `forceDownload: false` for passive UI updates; force only on explicit refresh or verification completion | Faster tab/room switching | Low | Medium (must still force post-verification) |
| Decompose `App.tsx` | 3,435-line monolith | Extract hooks: `useMatrixSession`, `useEncryptedOutbox`, `useVerificationService`, `usePushNotifications` | Fewer re-renders, easier testing | High | Medium |

---

## 19. Missing Test Coverage

All 223 passing tests run against **in-memory JS mocks** (`FakeVerifier`, `FakeRequest`, `FakeClient`, `createFakeSecretStorageClient`, `createFakeWebLocks`). Critical gaps:

- **Real Rust Crypto WASM tests:** No automated tests load `@matrix-org/matrix-sdk-crypto-wasm` with real IndexedDB.
- **Real Web Locks concurrency tests:** `createFakeWebLocks()` masked BUG-S1 (`startWithWebLocks` race).
- **Live two-device SAS verification E2E:** No automated Playwright/two-browser test exercising actual homeserver to-device delivery, simultaneous-start tie-breaking, and cross-signing signature propagation.
- **Negative backup-key recovery test:** Missing test verifying `storeSessionBackupPrivateKey` is NOT called with an invalid recovery key.
- **Logout + re-login with `rememberMe: true`:** Missing test verifying whether a revoked device ID is reused or rotated cleanly.
- **`pageshow` / bfcache recovery test:** Missing.

---

## 20. Category-wise Ratings

| Category | Rating | Reasoning |
|---|---:|---|
| Caching architecture | **7.0 / 10** | Strong in-memory Secret Storage zeroing and AES-GCM IDB stores, SW Cache API dedupe; docked for duplicated IDB code, unbounded Blob URLs, and plaintext metadata persistence. |
| Session management | **5.5 / 10** | Good token-refresh serialization and soft-logout handling, but **P0 Web Locks race** (BUG-S1), **P0 logout/re-login device-ID mismatch** (BUG-S2), fail-open storage lease, 60ms takeover race, and missing `pageshow` recovery. |
| Authentication lifecycle | **7.0 / 10** | Clean validation, UIA retry with password zeroing, HTTPS guards, safe error mapping; docked for BUG-S2 and plaintext tokens in `localStorage` (inherent SPA trade-off). |
| Encryption architecture | **8.0 / 10** | Proper Rust Crypto WASM setup, Megolm room enforcement, client-side AES-CTR+SHA-256 attachments, non-extractable IDB keys; minor `info.size` coupling and no `storageKey`. |
| E2EE implementation | **7.5 / 10** | Solid guards against unencrypted sends and accidental backup/identity resets; docked for unverified live WASM runtime behavior and BUG-S2. |
| Device verification | **5.0 / 10** | Good dedupe, listener cleanup, and UI states, but **P0 asymmetric trust rule** (`localVerified` vs `crossSigningVerified`), forced-refresh cancellation bug, and unverified live two-device SAS tie-break behavior. |
| Cross-signing implementation | **7.5 / 10** | Strong refusal to overwrite existing identities and clean status checking; docked for early return in `confirmSas` when Secret Storage lacks keys and duplicated network refreshes. |
| Key management | **5.5 / 10** | Good dual-key migration and diagnostic redaction, but **P0 unvalidated `storeSessionBackupPrivateKey` write** in `matrixKeyBackup.ts:651-673` violates the SDK contract. |
| Recovery mechanisms | **7.0 / 10** | Rich recovery key/passphrase/file flows with clear stage progress and version checks; docked for BUG-K1 (`storeSessionBackupPrivateKey`) and lack of real-WASM recovery tests. |
| Multi-device synchronization | **5.5 / 10** | Good intent with `BroadcastChannel` and device metadata, but Web Locks race, `scheduleTrustRefresh` cancellation, and unverified two-device SAS propagation reduce confidence. |
| Matrix SDK integration | **7.0 / 10** | Uses supported `matrix-js-sdk@45.2.0` public APIs for most flows; docked for `storeSessionBackupPrivateKey` contract violation and `client.http.opts.refreshToken` internal mutation. |
| Error handling | **7.5 / 10** | Consistent diagnostic redaction, safe user-facing messages, retries on transient errors; minor 95 MB vs 105 MB mismatch and toast timer overwrite. |
| Performance | **6.0 / 10** | Redundant account-data network fetches, forced key downloads for all watched users, unbounded Blob URLs, and 3,435-line `App.tsx`. |
| Code maintainability | **5.5 / 10** | Clean domain modules (`matrixUia`, `matrixDevices`, `matrixSecretStorage`), dragged down by `App.tsx` (3,435 lines), duplicated IDB code, and `liquid-glass` bulk. |
| Test coverage and reliability | **5.5 / 10** | 223/224 unit tests pass, impressive breadth, **but 100% mocked**—misses real WASM, real Web Locks, and real two-device behavior. |
| Overall architecture | **6.5 / 10** | Well-modularized security primitives around an overgrown `App.tsx` shell with overlapping status ownership. |
| Overall security posture | **6.8 / 10** | Strong defensive instincts (no silent resets, UIA clearing, SSRF guards, redaction) undermined by trust-parity mismatch, unvalidated backup key write, and Web Locks race. |

*To reach 10/10 across categories:* fix all four P0 bugs, unify trust terminology (`cross-signed` vs `local`), add real-WASM + Playwright two-device E2E verification, extract `App.tsx` hooks, and enforce strict CSP headers in production configs.

---

## 21. Prioritized Improvement Roadmap

### P0 — Critical Security & Correctness Issues

1. **Fix Web Locks race in `MatrixTabCoordinator.startWithWebLocks()`**
   - **Affected files:** `src/tabCoordinator.ts:773-795`
   - **Root cause:** Acquires lock with `ifAvailable: true`, calls `holdLock()` async, returns immediately (releasing lock).
   - **Proposed solution:** Hold the lock inside the single `locks.request` callback using `Promise.withResolvers<void>()`.
   - **Dependencies:** None. **Complexity:** Low. **Regression risk:** Low.
   - **Validation:** Real Chromium multi-tab launch test confirming exactly 1 leader.

2. **Validate backup decryption key before calling `storeSessionBackupPrivateKey()`**
   - **Affected files:** `src/matrixKeyBackup.ts:651-673`
   - **Root cause:** Calls `storeSessionBackupPrivateKey(decoded, info.version)` before verifying `isKeyBackupTrusted(info).matchesDecryptionKey`.
   - **Proposed solution:** Save existing key before trial (or validate public key locally against `info.auth_data.public_key`) and never overwrite with an unverified key; remove the Secret-Storage-key-as-backup-key fallback on line 652 unless explicitly validated.
   - **Dependencies:** None. **Complexity:** Medium. **Regression risk:** Low.
   - **Validation:** Unit + WASM test passing wrong key and verifying existing backup key remains untouched.

3. **Unify device trust evaluation & UI badges (`crossSigningVerified` vs `localVerified`)**
   - **Affected files:** `src/matrixVerification.ts:422-425, 1003-1009`, `src/components/DeviceVerificationDialog.tsx:97-111`
   - **Root cause:** Current device requires `crossSigningVerified`, remote devices accept `isVerified()` (`localVerified || crossSigningVerified`).
   - **Proposed solution:** Expose distinct trust levels (`verified_cross_signed`, `verified_local_only`, `unverified`, `blocked`, `unknown`) and label them explicitly in the UI.
   - **Dependencies:** None. **Complexity:** Medium. **Regression risk:** Medium (updates UI/test assertions).
   - **Validation:** Two-device test with and without cross-signing unlocked showing consistent, truthful badges on both sides.

4. **Resolve `signOutMatrix()` revoked-device / stale-crypto-store mismatch**
   - **Affected files:** `src/matrixChat.ts:1765-1771`, `src/tabCoordinator.ts`
   - **Root cause:** `client.logout(true)` deletes the device server-side, but `clearDeviceId`, `clearCryptoStore`, and `clearRememberedDevice` are all `false`.
   - **Proposed solution:** On explicit sign-out, clear `remembered-devices`, `tab-device-id`, and the revoked device's IndexedDB crypto store (matching `onRevokeDevice` behavior). Keep preservation strictly for soft-logout/expiry (`expireLocalAuthSession`).
   - **Dependencies:** Confirm product expectation for post-logout history recovery (via key backup). **Complexity:** Low. **Regression risk:** Medium.
   - **Validation:** Sign out → sign in with `rememberMe: true` → confirm fresh `device_id` and clean Rust Crypto init.

### P1 — Major Reliability & Architecture Issues

5. **Stop `onDevicesUpdated`/`onTrustChanged`/`onKeysChanged` from cancelling forced trust refresh** (`src/matrixVerification.ts:242-261`).
6. **Fail closed in `tryAcquireStorageLease()` `catch` block** (`src/tabCoordinator.ts:849`).
7. **Fix `onTakeoverRequested` 60ms race** (`src/App.tsx`): wait for explicit handoff or longer backoff.
8. **Add `pageshow` recovery handler** to pair with `onPageHide` (`src/App.tsx`).
9. **Coalesce `accountDataListener` security refreshes** (`src/App.tsx`) to eliminate duplicate network requests.
10. **Add real two-device Playwright/Synapse E2E verification suite** covering SAS tie-break, cross-signing propagation, and backup recovery.

### P2 — Performance & Maintainability Improvements

11. Extract shared AES-GCM IndexedDB helper from `src/pendingOutbox.ts` and `src/scheduledMessages.ts`.
12. Add LRU eviction for decrypted attachment Blob URLs in `src/App.tsx`.
13. Fix `"105 MB"` vs `95 MB` error message (`src/matrixChat.ts:1545`).
14. Fix `notify()` toast timeout cancellation and clean up `!sessionScopeKey` indentation (`src/App.tsx`).
15. Add option to clear plaintext `contactDevicePreferences` on logout.
16. Gate `console.info('[SA Chat verification]', ...)` behind dev/debug flag (`src/matrixVerification.ts:1518`).

### P3 — Long-Term Architectural Enhancements

17. Decompose `src/App.tsx` (3,435 lines) into focused domain hooks.
18. Verify and harden production CSP headers in `nginx.conf` / Caddyfile to mitigate XSS risk against `localStorage` tokens.
19. Evaluate isolating/lazy-loading `src/components/liquid-glass/` to reduce main bundle size.

---

## 22. Final Engineering Assessment

SA Chat has a **well-engineered cryptographic foundation** that respects Matrix’s core security invariants far better than typical custom web clients: it refuses to silently overwrite cross-signing identities or server backups, protects offline queues with non-extractable WebCrypto keys, guards push endpoints against SSRF, and redacts sensitive diagnostics.

It is **not yet ready for high-assurance production E2EE use** solely because of:
1. The four confirmed **P0 correctness/concurrency defects** (asymmetric trust parity, unvalidated backup key write, Web Locks double-leader race, and logout/re-login revoked-device reuse).
2. The complete absence of **real Rust Crypto WASM and live two-device automated tests** (all 223 passing unit tests rely on mocks).

Fixing the P0 items and completing a real two-device verification/recovery test run will immediately elevate SA Chat from a **6.5–6.8 / 10** prototype-hardened client to a genuinely reliable production Matrix web client.
