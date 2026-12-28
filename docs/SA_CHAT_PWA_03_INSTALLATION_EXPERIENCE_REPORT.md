# SA Chat — PWA-03: Native PWA Installation Experience Report

**Date:** 2026-12-28
**Repository:** `H:\SA Chat`
**Branch:** `integrate/beta-e2ee-v1-into-main`
**Baseline Commit:** `332b6d5d21aa22280d8ab78c1d578960dcef9a98`
**Mode:** Local implementation only (no commit, push, merge, PR, staging deploy, or production deploy)
**Final Verdict:** **`PWA-03 PASS`**

---

## 1. Files Created & Modified (PWA-03)

### Created (3)
- `src/pwaInstall.ts` — Reusable, dependency-free PWA installation controller (`createPwaInstallController`, `detectIOSPlatform`, `detectStandaloneMode`, `getInstallUiMode`).
- `src/components/InstallAppSection.tsx` — Compact, accessible **Install SA Chat** settings section.
- `tests/pwaInstall.test.mjs` — Automated lifecycle, platform detection, standalone mode, and wiring tests.

### Modified (2)
- `src/App.tsx` — Imported and mounted `<InstallAppSection />` inside the existing Settings `settingsSlot` right after `<NotificationSettingsSection />` (`+2 / -0`).
- `src/device-verification.css` — Added minimal `.pwa-install-*` and `.pwa-ios-steps` styles matching existing dark/emerald tokens.

### Report Added (1)
- `docs/SA_CHAT_PWA_03_INSTALLATION_EXPERIENCE_REPORT.md`

### Preserved Untouched
- All **PWA-02** files (`public/site.webmanifest`, `public/icons/*`, `public/favicon.{svg,ico}`, `index.html`, `ops/nginx/prod.conf`, `nginx.conf`, `tests/pwaManifest.test.mjs`, `docs/SA_CHAT_PWA_02_MANIFEST_BRANDING_REPORT.md`).
- All **11 pre-existing untracked files** (10 historical reports + `ops/caddy/Caddyfile.backup`).

---

## 2. Installation Lifecycle & Detection Strategy (`src/pwaInstall.ts`)

- **`beforeinstallprompt`:** Calls `preventDefault()`, stores the deferred event strictly **in memory** (never `localStorage`), exposes `canInstall: true`.
- **`install()`:** Invokes `prompt()` only on explicit user click with single-flight protection (`promptInFlight`), reads `userChoice` (`accepted` / `dismissed`), clears the deferred event after the attempt, catches errors safely, and **never** reports `'installed'` until `appinstalled` fires or standalone mode is detected.
- **`appinstalled`:** Updates `isInstalled = true`, clears deferred prompt, re-checks standalone mode, hides the Install button.
- **Standalone detection:** Checks both `window.matchMedia('(display-mode: standalone)')` (with live `change` listener and legacy `addListener` fallback) and `navigator.standalone === true`.
- **iOS / iPadOS detection:** Matches `iPhone|iPad|iPod` plus iPadOS desktop-mode (`Macintosh`/`MacIntel` with `maxTouchPoints > 1`) without falsely classifying ordinary macOS browsers (`maxTouchPoints === 0`).
- **Cleanup:** `dispose()` removes all window and media-query listeners cleanly (safe under React Strict Mode).

---

## 3. UI Placement & Accessibility (`src/components/InstallAppSection.tsx`)

Placed inside the existing Settings `settingsSlot` below **Notifications & Web Push** (zero redesign, zero intrusive banner/popup):
- **`prompt_available`:** Shows **Install SA Chat** button (`Download` icon) calling `controller.install()`.
- **`installed`:** Shows **SA Chat is installed** (`CheckCircle2` icon, `role="status"`) — Install button hidden.
- **`ios_instructions`:** Shows **Add SA Chat to Home Screen** toggle (`aria-expanded`) revealing concise 5-step Safari instructions.
- **`unsupported`:** Explains installation depends on browser support (plus distinct feedback for `accepted` / `dismissed` outcomes), with no fake Install button.
- Errors surface cleanly via `role="alert"`.

---

## 4. Automated Test & Build Results

| Check | Result |
|---|---|
| `tests/pwaInstall.test.mjs` | **`PASS`** — **4/4 passed** |
| `tests/pwaManifest.test.mjs` (PWA-02 regression) | **`PASS`** — **5/5 passed** |
| `tests/webPushNotifications.test.mjs` (Web Push regression) | **`PASS`** — **11/11 passed** |
| Full frontend test suite (`pnpm test`) | **`PASS`** — **295 tests: 294 passed, 0 failed, 1 skipped** (PyYAML WSL venv check) |
| TypeScript + Vite build (`pnpm run build`) | **`PASS`** — **exit 0** (`31.51s`, `2,095` modules, `index-BlPQfveZ.js`) |
| `git diff --check` | **`PASS`** — **exit 0** |
| `dist/` PWA assets check | **`PASS`** — `site.webmanifest`, `favicon.svg`, `favicon.ico`, `sw.js`, and all 5 `icons/*` present |

*Note on typecheck fix:* Added `(nav as { standalone?: boolean } | null)?.standalone === true` in `src/pwaInstall.ts:160` after initial `tsc -b` flagged `Navigator.standalone`, then re-ran `tests/pwaInstall.test.mjs`, `pnpm run build`, and `git diff --check` cleanly.

---

## 5. Preservation Confirmations

- **`public/sw.js`:** Untouched (`11,867` B, push-only, zero `fetch` handler).
- **`src/webPush.ts`:** Untouched (`chat.sa.webpush`, `event_id_only`, VAPID, 10s SW timeout intact).
- **Matrix E2EE, Rust Crypto IndexedDB, Device Lock, Remember Me, sessions, logout:** Untouched.
- **No new dependencies, no second Service Worker, no `vite-plugin-pwa`.**
- **Staging & production:** Untouched. No commits, pushes, merges, PRs, beta tokens, or invitations.

---

## 6. Remaining Limitations (For PWA-05 / PWA-06)

- Real-device visual/interactive install testing on Windows Edge/Chrome, Android Chrome/Edge, and iOS/iPadOS Safari has not yet been performed (scheduled for **PWA-05** / **PWA-06** after staging deployment).
- Ready for owner review and separate authorization before starting **PWA-04**.
