# Feature 03 — Remember Me (30-day Session Persistence) QA Report

**Classification:** PASS  
**QA Branch:** `qa/feature-by-feature-validation`  
**Baseline Commits:** `18f47a5` (Feature 01), `85b40a6` (Feature 02)

---

## 1. Actual Persistence Architecture

- **Remember Me unchecked (`rememberMe: false`):**
  - `resolveLoginDeviceId({ reuseRememberedDevice: false })` allocates/reuses a tab-scoped device ID (`sa-chat.tab-device-id` in `sessionStorage`).
  - `saveSession()` writes `MatrixSession` (`userId`, `accessToken`, `refreshToken`, `accessTokenExpiresAt`, `deviceId`, `homeserver`) **only** to `sessionStorage` (`sa-chat.matrix-session`) and calls `clearPersistentRememberedSession()`, removing `sa-chat.remembered-matrix-session` from `localStorage`.
  - Survives same-tab page reload (`sessionStorage`), but clears when the tab/browser closes or a new tab opens.
- **Remember Me checked (`rememberMe: true`):**
  - `resolveLoginDeviceId({ reuseRememberedDevice: true })` reuses the remembered device ID in `localStorage` (`sa-chat.remembered-devices`) for `homeserver|localpart` if not locked by another active tab, preserving the Rust Crypto IndexedDB store (`sa-chat-<userId>-<deviceId>`).
  - `saveSession()` sets `rememberMe: true`, `createdAt`, `lastActiveAt`, and `sessionExpiresAt = createdAt + 30 days` (`REMEMBERED_SESSION_MAX_LIFETIME_MS = 2_592_000_000` ms), persisting to both `sessionStorage` (`sa-chat.matrix-session`) and `localStorage` (`sa-chat.remembered-matrix-session`), plus `sa-chat.remembered-devices`.
  - On page reload, new tab, or browser restart, `loadInitialSession()` hydrates `sessionStorage` from `localStorage` if `sessionExpiresAt > now` and all required fields are valid strings.
  - `connectMatrix()` enforces `sessionExpiresAt > Date.now()`, validates or refreshes the token (`/account/whoami` or `/refresh`), initializes Rust Crypto (`initRustCrypto`), and starts Matrix sync.
- **Multi-tab coordination (`MatrixTabCoordinator`):**
  - Uses Web Locks (`sa-chat:client:<key>`) and `BroadcastChannel` (`sa-chat.session-sync`) so only one `leader` tab runs Matrix sync and Rust Crypto at a time; additional tabs enter `standby` (`"This Matrix device session is active in another browser tab."`), receive `tokens-updated` broadcasts, and automatically promote to `leader` when the leader tab closes or yields.

---

## 2. Checked vs. Unchecked & Browser Restart Evidence

- **Unchecked (`qa_f01_basic`, `Session mode: Session-only`):**
  - Same-tab `page.reload()`: restored via `sessionStorage` and validated with `GET /_matrix/client/v3/account/whoami` (200).
  - New tab after closing first tab: landed on `"Welcome back"` login screen with 0 Matrix session requests.
- **Checked (`qa_f02_user2`, `Session mode: Remembered on this device`, `Remembered until: 1/14/2027, 3:38:26 PM`):**
  - Same-tab `page.reload()`: restored with `Device ID: SAWEB_255f20ef47520c1ac205` preserved, `/account/whoami` (200), `/keys/upload` (200), `/keys/query` (200), `/sync` (200), and encrypted message `"Remember Me check 1"` decrypted and readable.
  - Two simultaneous tabs: Tab 2 entered `standby` with 0 Matrix API calls; closing Tab 1 automatically promoted Tab 2 to `leader` (`/account/whoami` 200, Rust Crypto WASM loaded, `/keys/query` & `/keys/upload` & `/sync` 200, `"Remember Me check 1"` decrypted).
  - Simulated browser process restart (`sessionStorage` wiped, `localStorage` preserved) in `tests/matrixRememberMe.test.mjs`: restored session, preserved `deviceId` and `cryptoDatabasePrefixFor()`.
  - Mobile (`375x812`) and desktop (`1280x800`) viewports: Remember Me checkbox and restored UI rendered cleanly without horizontal overflow.

---

## 3. Token Refresh, Revocation & Security Findings

- **Refresh-token rotation:** Verified against live staging Synapse (`POST /_matrix/client/v3/login` with `refresh_token: true` -> `POST /_matrix/client/v3/refresh` -> 200 with rotated `access_token` and `refresh_token`).
- **Revocation / logout:**
  - `POST /_matrix/client/v3/logout` (200) in browser and integration test invalidated the token on Synapse (`GET /_matrix/client/v3/account/whoami` -> `401 M_UNKNOWN_TOKEN`), cleared `sessionStorage` and `localStorage` (`sa-chat.remembered-matrix-session`, `sa-chat.remembered-devices`), and a subsequent new tab landed on `"Welcome back"`.
  - `connectMatrix()` fails closed with `SessionExpiredError` when `sessionExpiresAt <= now` or `M_UNKNOWN_TOKEN` is returned.
- **No password persistence:** Verified passwords are never stored in `localStorage`, `sessionStorage`, or URLs.

---

## 4. Defects Discovered & Fixes Implemented

1. **P3 — Missing field-type validation in `getSavedSession()` & cleanup of corrupt JSON in storage**
   - **Root cause:** `getSavedSession()` in `src/matrixChat.ts` returned `JSON.parse(value)` without verifying `userId`, `deviceId`, `accessToken`, and `homeserver` were non-empty strings (unlike `loadInitialSession()` in `src/tabCoordinator.ts`), and `loadPersistentRememberedSession()` left corrupt JSON in `localStorage` on `JSON.parse` failure.
   - **Fix:** Added required-field validation and corrupt-entry cleanup in `getSavedSession()` (`src/matrixChat.ts`) and corrupt-JSON removal in `loadPersistentRememberedSession()` (`src/tabCoordinator.ts`).
   - **Regression tests:** Added `tests/matrixRememberMe.test.mjs` covering unchecked vs checked persistence, simulated browser restart, storage corruption, 30-day expiry, revoked token fail-closed behavior, and live Synapse `/whoami` + `/refresh` + `/logout` verification.

---

## 5. Regression Results

- `tests/matrixRememberMe.test.mjs`, `tests/matrixPasswordSignIn.test.mjs`, `tests/matrixRegistration.test.mjs` (live staging): **17/17 passed** (exit code `0`).
- `pnpm test`, `pnpm exec tsc -b`, `pnpm run build`, and `backend/tests/test_auth_and_sessions.py`: executed after final edits (see final report for exact exit codes).

---

## 6. Remaining Limitations

- Live browser testing against `sachat-staging` ran via a local HTTP-to-HTTPS test proxy (`http://localhost:5179` -> `https://localhost:9443`) due to Caddy's `tls internal` self-signed CA.
- True OS-level browser process termination with persistent disk profile was approximated in the browser by closing the active tab after opening a new tab and in unit tests by clearing `sessionStorage` while preserving `localStorage`.
- Minor pre-existing UI polish note: in standby mode, the `"Use in this tab"` button label sits close to its horizontal padding edges.
