# SA Chat — Phase 12A: Secure Device Lock & Sign-out UX Report

**Date:** 2026-12-28
**Repository:** `H:\SA Chat`
**Branch:** `release/beta-e2ee-v1` · **Baseline / Production Commit:** `1162f2c`
**Production (`https://sachat.me`) & Staging:** **UNTOUCHED**
**Git Status:** Local, uncommitted — zero commits, pushes, tags, or deployments performed.

---

## 1. Architecture Findings

- **Problem solved:** Clicking `Sign out` calls Matrix hard logout (`POST /_matrix/client/v3/logout`), which permanently revokes the device identity on Synapse and forces a new `SAWEB_*` device ID + fresh SAS verification on the next login.
- **Matrix soft logout:** Not assumed or relied upon. Instead, **Lock this device** is implemented as a local, cross-tab synchronized session lock that keeps the existing `deviceId`, Rust Crypto IndexedDB store, and device verification state intact without calling `POST /_matrix/client/v3/logout`.
- **Two distinct actions:**
  - **Lock this device (`Recommended`):** Hides 100% of protected chat content behind `<DeviceUnlockScreen>`, keeps the Matrix device & crypto store alive, does **not** revoke the device, and resumes seamlessly on valid PIN/password unlock.
  - **Sign out & revoke device:** Preserves the exact existing P0-4 hard-logout implementation (`signOutMatrix()`), revoking the server token, clearing the remembered-device mapping, clearing the local lock record, and requiring fresh verification on the next login.

---

## 2. Security Model & PIN Protection Design (`src/deviceLock.ts`)

- **Key derivation:** Web Crypto `PBKDF2-SHA256`, **`210,000` iterations**, **unique 16-byte random salt** (`crypto.getRandomValues`), **256-bit derived verifier**.
- **Comparison:** Constant-time byte-by-byte XOR comparison (`constantTimeEqual`).
- **Storage:** Account-scoped key (`sa-chat.device-lock.<homeserver|userId>`). Only `{ version, accountKey, userId, homeserver, enabled, kdf, iterations, saltBase64, verifierBase64, autoLockTimeout, locked, lockedAt, failedAttempts, lockoutUntil, updatedAt }` is stored — **never** the plaintext PIN/password.
- **Policy:** Minimum 4 chars, max 128 chars; explicitly rejects Matrix Recovery Key format (`/^Es[A-Za-z0-9]{20,}/`).
- **Brute-force rate limiting:** Persisted exponential backoff after 5 consecutive failures (`30s` → `60s` → `120s` → `300s` cap). Even the correct PIN is rejected while `lockoutUntil > now`. Reloading the tab does not bypass cooldown.
- **Never silently unlocks:** Failed attempts keep `locked: true`.
- **Forgotten PIN recovery:** Directs the user to **Sign out & revoke device** (hard logout), clearing the local lock record and requiring fresh login & device verification (never silently trusting or verifying a device).

### Honest Security Limitations & WebAuthn Assessment
- **Client-side UI/session lock boundary:** Protects against casual unattended-screen access and shoulder-surfing. It does **NOT** protect against an attacker with full OS access, browser-profile access, or DevTools access to `sessionStorage` / `localStorage` / IndexedDB (because Matrix session tokens remain available for seamless resume). This limitation is explicitly disclosed in `DeviceLockSettingsSection`.
- **WebAuthn platform authenticator:** `isPlatformWebAuthnAvailable()` helper is included for capability assessment only. PBKDF2-SHA256 PIN/password remains the primary universal lock; WebAuthn user-verification can be layered on as an optional future enhancement.

---

## 3. Cross-Tab Behavior & Automatic Locking

- **Cross-tab sync:** `BroadcastChannel('sa-chat.device-lock-sync')` + `window.addEventListener('storage', ...)` scoped strictly by `accountKey` (`homeserver|userId`).
- **Lock propagation:** Locking in one tab immediately sets `locked: true` in storage and broadcasts `{ type: 'lock' }`, locking all sibling tabs for the same account.
- **Activity handling:** `pointerdown`, `keydown`, `focus` reset the inactivity timer and broadcast throttled `activity` messages (never unlocking an already-locked tab).
- **Configurable timeouts:** `Immediately`, `1 minute`, `5 minutes`, `15 minutes`, `30 minutes`, `Disabled`.
  - When set to `Immediately`, `visibilitychange === 'hidden'` locks all tabs immediately.
- **Account switching:** Records are strictly isolated per `homeserver|userId`; switching accounts never leaks lock state or timeout settings.

---

## 4. Files Changed (Local, Uncommitted)

- **`src/deviceLock.ts`** *(new)* — PBKDF2-SHA256 verifier, rate limiting, storage isolation, auto-lock helpers, `BroadcastChannel` sync, WebAuthn availability check.
- **`src/components/DeviceLockUI.tsx`** *(new)* — `DeviceUnlockScreen`, `DeviceLockSetupModal`, `LeaveDeviceModal`, and `DeviceLockSettingsSection`.
- **`src/App.tsx`** *(modified)* — Top-level lock state/sync hooks, early `<DeviceUnlockScreen>` return before `<main className="app-shell">`, dual Account modal actions (`Lock this device` / `Sign out & revoke device`), Settings integration, and `handleHardLogoutClearingLock()`.
- **`src/device-verification.css`** *(modified)* — Minimal Liquid-Glass-consistent `.device-lock-*` and `.leave-device-*` styles.
- **`tests/deviceLock.test.mjs`** *(new)* — Unit & structural regression tests.

---

## 5. Validation Results

| Check | Result | Details |
|---|---|---|
| `node --experimental-strip-types --test tests/deviceLock.test.mjs` | **`PASS`** | **5/5 passed, 0 failed** (covers PBKDF2/no-plaintext/unique salt/recovery-key rejection, lock preserves device ID/crypto prefix/reload, persisted exponential rate limiting, account isolation/hard-logout clear, `App.tsx` guard/cross-tab/P0-4 invariants) |
| Full frontend test suite (`pnpm test`) | **`PASS`** | **250 tests — 249 passed, 0 failed, 1 skipped** (includes all existing P0-4 hard-logout & device verification tests) |
| TypeScript + Vite build (`pnpm run build`) | **`PASS`** | **exit 0** (`29.56s`, `2,093` modules, `index-BXyz5CiG.js`) |
| `git diff --check` | **`PASS`** | **exit 0** (LF→CRLF notices only) |

---

## 6. Recommended Staging Validation (Before Committing/Deploying)

1. Deploy only to staging (`https://localhost:9443/`) after owner approval.
2. Enable Local Device Lock with a test PIN and `1 minute` timeout.
3. Verify **Lock this device** hides chat immediately across two open tabs, preserves the exact same `SAWEB_*` device ID on unlock, and survives tab reload when `Remember Me` is enabled.
4. Confirm 5 incorrect PIN attempts trigger the 30-second cooldown across reload.
5. Confirm **Forgot PIN? → Sign out & revoke device** performs hard logout (`401` on old token) and clears the local lock record.

---

## 7. Known Limitations

- Local lock is a UI/unattended-device lock, not OS-level disk encryption or DevTools-proof token encryption.
- Not yet built/deployed to staging or production.
- No commits, pushes, tags, beta tokens, or invitations were performed. All pre-existing untracked reports and `ops/caddy/Caddyfile.backup` remain preserved untouched.

Stopping here and awaiting owner review and approval.
