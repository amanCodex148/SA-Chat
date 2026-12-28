# SA Chat — PWA-04: Service Worker & Safe Application Update Lifecycle Report

- **Repository:** `H:\SA Chat`
- **Branch:** `integrate/beta-e2ee-v1-into-main`
- **Baseline commit:** `332b6d5d21aa22280d8ab78c1d578960dcef9a98`
- **State:** Local, uncommitted (no commit, push, merge, PR change, or deployment performed)
- **Production (`https://sachat.me`):** Untouched (running `sachat-prod-web:4a607e5`)
- **Staging (`https://localhost:9443/`):** Untouched (running Phase 12B build)
- **Verdict:** **PWA-04 PASS**

---

## 1. Objective

Implement a user-controlled, safe Progressive Web App (PWA) update lifecycle for SA Chat so newly deployed Service Workers enter `waiting` instead of forcibly replacing active sessions, display a subtle update notification (**New update available** with **Update now** / **Later**), activate only on an explicit same-origin window message (`SA_CHAT_ACTIVATE_UPDATE`), wait for `controllerchange`, and reload exactly once — without introducing offline or Matrix API caching and without regressing Web Push, E2EE, Device Lock, or PWA-02/PWA-03.

## 2. Pre-Existing Service Worker Audit

- Root-scoped Service Worker: `public/sw.js` (single SW registered from `src/App.tsx` via `navigator.serviceWorker.register('/sw.js', { scope: '/' })`).
- Previously called `self.skipWaiting()` automatically inside the `install` event handler, which could prematurely replace an active worker mid-session.
- Previously handled an unvalidated `SA_CHAT_SKIP_WAITING` message (zero callers found anywhere else in the codebase).
- Zero `fetch` handler existed; cache `sa-chat-sw-state-v1` is used exclusively for notification preferences and event ID deduplication.

## 3. Summary of Changes

### Modified Files
- **`public/sw.js`** (`+18 / -2` lines; `12,508` B in `dist/sw.js`):
  - Removed automatic `self.skipWaiting()` from the `install` listener. First-time installs still activate automatically per the Service Worker spec; subsequent updates remain in `waiting`.
  - Replaced `SA_CHAT_SKIP_WAITING` with `SA_CHAT_ACTIVATE_UPDATE`.
  - Enforced strict same-origin window-client validation (`event.source.type === 'window'` and `new URL(event.source.url).origin === self.location.origin`). Rejects cross-origin, non-window, or null sources with `{ ok: false, reason: 'unauthorized_source' }`.
  - Zero `fetch` handler added. All existing push, notification click, deduplication, and `sa-chat-sw-state-v1` handlers remain unchanged.
- **`src/App.tsx`**:
  - Imported `PwaUpdateNotice` and `createPwaUpdateController`.
  - Added `pwaUpdateState` and `pwaUpdateControllerRef`.
  - Attached the update controller inside the existing `navigator.serviceWorker.register('/sw.js', { scope: '/' }).then((reg) => ...)` callback (no duplicate SW registration).
  - Disposed the controller on unmount.
  - Rendered `PwaUpdateNotice` across `AuthScreen`, `DeviceUnlockScreen`, and the main `app-shell`.
- **`src/device-verification.css`**:
  - Appended minimal `.pwa-update-*` styles with responsive mobile positioning (`bottom: 72px`).
- **`tests/webPushNotifications.test.mjs`** (line 645):
  - Expanded `appSource.slice(regIdx, regIdx + 700)` → `+ 1200` so the existing assertion continues to inspect `.catch(... formatServiceWorkerError(error) ...)` after the `pwaUpdateControllerRef` lines inside `.then()`. No assertion weakened.

### New Files
- **`src/pwaUpdate.ts`**:
  - Dependency-free `createPwaUpdateController(env)` accepting an existing `ServiceWorkerRegistration` (never calls `navigator.serviceWorker.register()`).
  - Detects an already-waiting worker on attach and listens for `updatefound` → `statechange` (`installed`).
  - Requires an existing controller before showing the update prompt or reloading (never prompts or reloads on initial installation).
  - Performs single-flight `checkForUpdate()` on init, `visibilitychange` (`visible`), and `online`.
  - Exposes `activateUpdate()` sending `SA_CHAT_ACTIVATE_UPDATE` with single-flight guard and a 15-second recoverable error timeout (never auto-reloads on timeout).
  - Exposes `dismissUpdate()`, `retryUpdate()`, single-reload `controllerchange` guard, and full `dispose()` cleanup.
- **`src/components/PwaUpdateNotice.tsx`**:
  - Accessible corner notification (`role="status"` / `role="alert"`, `aria-live="polite"`, `data-pwa-update-status`).
  - Displays:
    - **New update available** with `Update now` and `Later`
    - **Updating SA Chat...** during activation
    - **Update could not be completed.** with `Retry` and `Later` on recoverable timeout/error
- **`tests/pwaUpdate.test.mjs`**:
  - 5 automated test suites verifying:
    1. Initial install (no controller) neither prompts nor reloads.
    2. Existing waiting worker detection, `updatefound` deduplication, `visibilitychange`/`online` update checks, and listener cleanup on `dispose()`.
    3. `Later` dismissal vs explicit `Update now` activation with single-reload `controllerchange` guard.
    4. Activation timeout recoverable error state and `Retry` behavior (no auto-reload on timeout).
    5. `public/sw.js` VM execution test confirming no auto-`skipWaiting()`, no `fetch` handler, rejection of unauthorized/cross-origin/non-window messages, and acceptance of same-origin window `SA_CHAT_ACTIVATE_UPDATE`.

### Explicitly Untouched
- `src/webPush.ts`
- Matrix E2EE, cross-signing, Secret Storage, key backup, and verification modules
- Device Lock (`src/deviceLock.ts`, `src/components/DeviceLockUI.tsx`) and Remember Me / session / logout flows
- All PWA-02 (`public/site.webmanifest`, icons, favicons, `index.html`, nginx configs) and PWA-03 (`src/pwaInstall.ts`, `src/components/InstallAppSection.tsx`) assets and modules
- All 11 pre-existing untracked files (including `ops/caddy/Caddyfile.backup` and Phase 10B–13B / device verification reports)

## 4. Security & Privacy Posture

- **Message origin verification:** `SA_CHAT_ACTIVATE_UPDATE` only invokes `self.skipWaiting()` when sent by a same-origin `window` client.
- **No stale/mixed-bundle forced reload:** Active tabs are never forcibly reloaded when a new worker installs.
- **No E2EE / Matrix API caching:** No `fetch` listener was added to `public/sw.js`; encrypted Matrix traffic, auth tokens, and device keys are never cached by the Service Worker.
- **Single-reload & timeout safety:** Reload happens at most once after `controllerchange`; stalled activations surface a recoverable error with `Retry` rather than looping or silently reloading.

## 5. Verification Results

All automated checks completed with exit code `0`:

| Check | Result |
| --- | --- |
| Focused suites (`tests/pwaUpdate.test.mjs`, `tests/pwaInstall.test.mjs`, `tests/pwaManifest.test.mjs`, `tests/webPushNotifications.test.mjs`) | **25/25 passed** |
| Full test suite (`pnpm test`) | **300 tests — 299 passed, 0 failed, 1 skipped** (PyYAML WSL venv check) |
| TypeScript + production build (`pnpm run build` / `tsc -b && vite build`) | **Exit 0** (`44.05s`, `2,097` modules, `dist/index.html` `1.15 kB`, `dist/assets/index-C_J6Wg51.js` `977.90 kB`) |
| Whitespace / patch check (`git diff --check`) | **Exit 0** (LF→CRLF notices only on `index.html` and `public/sw.js`) |
| `dist/` output check | Single `sw.js` (`12,508` B), `site.webmanifest` (`725` B), `favicon.ico` (`7,669` B), `favicon.svg` (`1,068` B), and all 4 PNG icons (`icon-192.png`, `icon-512.png`, `icon-512-maskable.png`, `apple-touch-icon.png`) |

## 6. Diff Stat (PWA-04 Modified Tracked Files)

```text
 public/sw.js                        |  20 ++++++-
 src/App.tsx                         |  57 +++++++++++++++---
 src/device-verification.css         | 116 ++++++++++++++++++++++++++++++++++++
 tests/webPushNotifications.test.mjs |   2 +-
 4 files changed, 183 insertions(+), 12 deletions(-)
```

## 7. Known Limitations & Remaining Validation

- **Not yet tested in live multi-tab browser deployment:** Automated unit and VM tests validate the controller state machine and `public/sw.js` message gating. Live multi-tab update propagation, `Update now` reload across real deployed versions, and Web Push continuity after an update remain scheduled for **PWA-05 / PWA-06** staging validation.
- **No commit/push/deploy performed:** All PWA-02, PWA-03, and PWA-04 changes remain local and uncommitted awaiting owner review and authorization.

## 8. Final Status

**Verdict: `PWA-04 PASS`**

Ready for owner review before proceeding to **PWA-05**.
