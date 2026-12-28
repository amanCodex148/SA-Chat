# SA Chat — PWA-06: Controlled Staging Deployment & Final PWA Acceptance Report

- **Repository:** `H:\SA Chat`
- **Branch:** `integrate/beta-e2ee-v1-into-main`
- **HEAD:** `332b6d5d21aa22280d8ab78c1d578960dcef9a98`
- **Staging URL:** `https://localhost:9443/`
- **Production URL:** `https://sachat.me` (**UNTOUCHED**)
- **Verdict:** **`PWA-06 PASS WITH LIMITATIONS`**

---

## A. Executive Summary

- **Final Verdict:** **`PWA-06 PASS WITH LIMITATIONS`**
- **Deployment Status:** Deployed to staging **`web` container ONLY** (`--no-deps web`) with zero disruption to the other 7 staging containers.
- **Deployed Image Tag & ID:** `sachat-staging-web:latest` (`sha256:4efab7d064b54ca026438543fc3fed6f2596f8fa3be7c31fcdda302bcdc97aef`)
- **Active Bundle:** `/assets/index-Dyr7EHOw.js` (`977.90 kB`), `/assets/index-C2AkSrkG.css` (`143.56 kB`), `/sw.js` (`12,508` B)
- **Staging Web Deployment Timestamp:** `2026-12-28T08:25:18.635949012Z`
- **Production Status:** **COMPLETELY UNTOUCHED** — all 5 `sachat-prod-*` containers remained running and healthy (`Up About an hour (healthy)`).

## B. Git and Working Tree

- **Branch:** `integrate/beta-e2ee-v1-into-main`
- **HEAD:** `332b6d5d21aa22280d8ab78c1d578960dcef9a98`
- **Tracked Modifications (7 pre-existing PWA-02/03/04 files):** `index.html`, `nginx.conf`, `ops/nginx/prod.conf`, `public/sw.js`, `src/App.tsx`, `src/device-verification.css`, `tests/webPushNotifications.test.mjs`
- **Historical Untracked Files:** All 11 pre-existing files (including `ops/caddy/Caddyfile.backup` and Phase 10B–13B / device verification reports) preserved untouched.
- **PWA Reports Preserved:** `PWA_02`, `PWA_03`, `PWA_04`, `PWA_05`, plus this `PWA_06` report.
- **Commit/Push/PR:** None performed. All changes remain local and uncommitted.

## C. Deployment Evidence

- **Docker Context:** `desktop-linux`
- **Compose Project:** `sachat-staging`
- **Compose Files:** `docker-compose.yml`, `docker-compose.staging.yml` (validated with `config --quiet`)
- **Environment File:** `.env.staging` (values not printed)
- **Rollback Tag Created Before Deploy:** `sachat-staging-web:pre-pwa06` → `sha256:b82856862b7ca2bb81d4a888efa4680d252e1976e487a3767a4d7f3f43386a75`
- **Rollback Command (if ever needed):**
  ```powershell
  docker --context desktop-linux tag sachat-staging-web:pre-pwa06 sachat-staging-web:latest
  docker --context desktop-linux compose -p sachat-staging --env-file .env.staging -f docker-compose.yml -f docker-compose.staging.yml up -d --no-deps web
  ```

### Before vs After Staging Containers

| Container | Before ID | After ID | Started Timestamp | Health / Restarts |
|---|---|---|---|---|
| `sachat-staging-web-1` | `b026f91c6977...` | **`81a6d8737b4d...`** | `2026-12-28T08:25:18.635949012Z` | `healthy` / `0` |
| `sachat-staging-synapse-1` | `2a46c3ff0db5...` | `2a46c3ff0db5...` (unchanged) | `2026-12-28T07:22:12.322374475Z` | `healthy` / `0` |
| `sachat-staging-api-1` | `e0020c8c5515...` | `e0020c8c5515...` (unchanged) | `2026-12-28T07:22:12.224265775Z` | `healthy` / `0` |
| `sachat-staging-sygnal-1` | `575f807e739f...` | `575f807e739f...` (unchanged) | `2026-12-28T07:22:12.696053975Z` | `healthy` / `0` |
| `sachat-staging-matrix-postgres-1` | `4573f6a9f2a5...` | `4573f6a9f2a5...` (unchanged) | `2026-12-28T07:22:12.524539475Z` | `healthy` / `0` |
| `sachat-staging-caddy-1` | `ecd7d8165184...` | `ecd7d8165184...` (unchanged) | `2026-12-28T07:22:12.380927475Z` | `healthy` / `0` |
| `sachat-staging-redis-1` | `8d2cef7d5803...` | `8d2cef7d5803...` (unchanged) | `2026-12-28T07:22:12.391731875Z` | `healthy` / `0` |
| `sachat-staging-postgres-1` | `0096959c1a0a...` | `0096959c1a0a...` (unchanged) | `2026-12-28T07:22:12.674416475Z` | `healthy` / `0` |

*Pre-existing `sachat-staging-migrate-1` remained `Exited (0)`.*
*Staging volumes (all 9) remained intact.*

## D. PWA Endpoint & Header Verification (`https://localhost:9443/`)

| Endpoint | HTTP | Content-Type | Size |
|---|---|---|---|
| `/` | `200` | `text/html` | `1,150` B |
| `/site.webmanifest` | `200` | `application/manifest+json` | `725` B |
| `/sw.js` | `200` | `application/javascript` | `12,508` B |
| `/favicon.svg` | `200` | `image/svg+xml` | `1,068` B |
| `/favicon.ico` | `200` | `image/x-icon` | `7,669` B |
| `/icons/icon-192.png` | `200` | `image/png` | `46,654` B |
| `/icons/icon-512.png` | `200` | `image/png` | `266,301` B |
| `/icons/icon-512-maskable.png` | `200` | `image/png` | `265,794` B |
| `/icons/apple-touch-icon.png` | `200` | `image/png` | `39,395` B |
| `/_matrix/client/versions` | `200` | `application/json` | `1,582` B |

- **Manifest headers:** `Cache-Control: no-cache`, `Content-Type: application/manifest+json`, full CSP, HSTS (`max-age=31536000; includeSubDomains`), `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `Permissions-Policy: camera=(), microphone=(), geolocation=()`.
- **Service Worker headers:** `Cache-Control: no-cache, no-store, must-revalidate`, `Service-Worker-Allowed: /`, `Content-Type: application/javascript`, plus all security headers above intact.
- **Pre-deploy comparison:** Previously `/site.webmanifest` fell back to `text/html 564B` and `/sw.js` was `11,867` B.

## E. Native Installation (Edge `159.0.4402.78`)

- **Manifest URL:** `https://localhost:9443/site.webmanifest` (`errors: []`)
- **App ID:** `{ appId: "https://localhost:9443/", recommendedId: "/" }`
- **Installability Errors:** `[]`
- **Icons & Branding:** All 3 manifest PNGs (`192x192`, `512x512`, `512x512 maskable`), SVG/ICO favicons, and Apple touch icon served HTTP `200` with SA Chat branding.
- **Interactive Native Install Dialog / Standalone Launch / Close-Reopen / Taskbar & Start Menu:** **`NOT TESTED`** (requires interactive Windows GUI click by the owner).

## F. Live Staging Update Lifecycle (Two-Tab Old → New Upgrade)

| Check | Result | Observed Evidence |
|---|---|---|
| Existing worker before deploy | **PASS** | Both tabs loaded old bundle `/assets/index-Cay6cWco.js`, controlled by old `/sw.js` (`11,867` B), `updateBanner: false` |
| New worker waiting state after deploy | **PASS** | After reload + `reg.update()`, both tabs loaded `/assets/index-Dyr7EHOw.js`, detected waiting worker (`hasWaiting: true`, `hasActive: true`), displayed **`New update available — A newer version of SA Chat is ready. [Update now] [Later]`** |
| `Later` in Tab 1 | **PASS** | Banner dismissed (`bannerPresent: false`), `hasWaiting: true`, `extraNavs: 0` |
| `Update now` in Tab 2 | **PASS** | Sent `SA_CHAT_ACTIVATE_UPDATE`, new SW activated, `controllerchange` fired, Tab 2 reloaded **exactly once** (`tab2ExtraNavs: 1`), `hasWaiting: false`, `hasController: true`, `bannerPresent: false` |
| Multi-tab / no reload loop | **PASS** | Tab 1 did **not** reload (`tab1ExtraNavs: 0`), `hasWaiting: false`, `hasController: true` |
| Stale-banner check (Tab 1) | **PASS** | Because Tab 1 had already clicked `Later`, its banner stayed hidden (`bannerPresent: false`). *(Note from PWA-05: an un-dismissed background tab may still show `update_available` after another tab activates the waiting worker.)* |
| Console errors / page exceptions | **PASS** | `consoleErrorsTab1: []`, `pageExceptionsTab1: []` |
| Timeout / recovery | **PASS (unit/VM)** | Verified in `tests/pwaUpdate.test.mjs` without breaking live staging SW |

*Visual evidence captured outside repository:*
- `scratch\evidence\staging-pwa-update-banner.png`
- `scratch\evidence\staging-pwa-after-update.png`

## G. Matrix Session, E2EE & Device Lock Observations

- Existing authenticated staging session loaded seamlessly across both tabs during the live upgrade test with zero forced logout or new device creation.
- **P0-1 Web Locks single-leader protection** confirmed intact in post-update screenshot (`This Matrix device session is active in another open browser tab. To protect your encrypted store and refresh tokens, syncing is paused here.`).
- No crypto, cross-signing, Secret Storage, key backup, Device Lock, or logout modules were modified.
- Automated `tests/deviceLock.test.mjs` (**5/5**) and full E2EE regression suites passed (`pnpm test`: 299/300).

## H. Web Push Continuity

- `src/webPush.ts` unmodified (`DEFAULT_PUSH_APP_ID = 'chat.sa.webpush'`, `format: 'event_id_only'`).
- `public/sw.js` retains all push, notification click, deduplication, and `sa-chat-sw-state-v1` handlers.
- Staging `sachat-staging-sygnal-1` remained untouched and healthy (`started=2026-12-28T07:22:12.696053975Z`).
- `tests/webPushNotifications.test.mjs`: **11/11 passed**.
- **Live post-update push notification delivery:** **`NOT TESTED`** (no unapproved test message sent to an existing staging account).

## I. Automated Validation & Security Checks

- Focused suites (`pwaManifest`, `pwaInstall`, `pwaUpdate`, `webPushNotifications`, `deviceLock`): **30/30 passed** (verified in PWA-05; zero source changes since)
- Full suite (`pnpm test`): **300 tests — 299 passed, 0 failed, 1 skipped**
- Production build (`pnpm run build` + Docker build): **exit 0** (`2,097` modules)
- `git diff --check`: **exit 0**
- **PWA security checks:** Single root-scoped `/sw.js`, no `vite-plugin-pwa`, no auto-`skipWaiting()`, same-origin window-only `SA_CHAT_ACTIVATE_UPDATE`, zero `fetch` handlers, zero caching of `/_matrix/*`, `/_synapse/*`, `/push-config/*`, media, or decrypted content.

## J. Remaining Limitations

| Item | Status |
|---|---|
| Staging web-only deployment (`sachat-staging-web-1`) | **PASS** |
| Endpoint MIME types, cache & security headers | **PASS** |
| Edge `159.0.4402.78` installability (`0` errors) | **PASS** |
| Live two-tab old → new SW update lifecycle (`Later` + `Update now` + 1 reload) | **PASS** |
| Web Locks single-leader continuity across SW update | **PASS** |
| Production untouched (`sachat-prod-*`) | **PASS** |
| Interactive Edge native Install dialog, Start menu/taskbar & standalone relaunch | **NOT TESTED** (`PENDING OWNER ACTION`) |
| Live staging Web Push test delivery & click-through post-update | **NOT TESTED** (`PENDING OWNER ACTION`) |
| Chrome / Android / iOS physical device testing | **NOT TESTED** (unavailable on host) |
| Low-priority PWA-05 note (un-dismissed tab stale `update_available` banner) | **Documented** (no fix applied in acceptance phase) |

## K. Final Verdict

**`PWA-06 PASS WITH LIMITATIONS`**

The updated SA Chat PWA is live and healthy on staging (`https://localhost:9443/`) with zero impact on production (`https://sachat.me`) or any other staging service. Ready for your interactive Edge install/relaunch check and optional staging Web Push test before any commit, PR update, or production deployment decision.
