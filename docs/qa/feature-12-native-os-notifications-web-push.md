# QA Verification Report — Feature 12: Native OS Notifications & Background Web Push

**Branch:** `qa/feature-by-feature-validation`
**Target Stack:** `sachat-staging` (`https://localhost:9443`, all 8 containers healthy)

## 1. Automated Unit, TypeScript, Build, Backend & Compose Checks

Executed after final repository edit (`docker-compose.yml` Sygnal healthcheck hardening):

| Check | Command | Outcome |
| --- | --- | --- |
| Development Compose | `docker compose -f docker-compose.yml -f docker-compose.dev.yml config -q` | Passed (`DEV_COMPOSE_OK`) |
| Production Compose | `SA_CHAT_DOMAIN=chat.example.com docker compose -f docker-compose.yml -f docker-compose.prod.yml config -q` | Passed (`PROD_COMPOSE_OK`) |
| Staging Compose | `docker compose --project-name sachat-staging -f docker-compose.yml -f docker-compose.staging.yml config -q` | Passed (`STAGING_COMPOSE_OK`) |
| Backend Pytest | `.\backend\.venv\Scripts\python.exe -m pytest -rs backend\tests` | 26 passed, 5 skipped (3 PG + 2 Redis live integration tests gated on `TEST_POSTGRES_URL` / `TEST_REDIS_URL`) |
| Frontend Unit Tests | `pnpm test` | 141 passed, 0 failed, 0 skipped (`16.30s`) |
| TypeScript Check | `pnpm exec tsc -b` | Passed (0 errors) |
| Production Build | `pnpm run build` | Passed (`vite v6.4.6`, built in `24.84s`; both font assets preserved in `dist/assets/`) |
| Diff Hygiene | `git diff --check` | Passed (0 whitespace/conflict issues) |
| Staging Health | `ops\scripts\local-stack.ps1 -Mode staging -Action health` | All 8 staging containers `healthy` (`api`, `caddy`, `matrix-postgres`, `postgres`, `redis`, `sygnal`, `synapse`, `web`), `EDGE_STATUS=200 MATRIX_PROXY_STATUS=200` |

### Notification & Web Push Unit Coverage (`tests/matrixNotifications.test.mjs`, `tests/webPushNotifications.test.mjs`)

- `isRoomActivelyFocused` suppression strictly requires matching `roomId`, visible tab, and focused window.
- `dispatchOsNotification` uses `ServiceWorkerRegistration.showNotification` primary path, builds dedupe tags (`sa-chat-event-...`), and falls back cleanly to `Notification`.
- `validatePushEndpointUrl` & `validatePushGatewayUrl` reject loopback, RFC1918, ULA IPv6, credentialed URLs, and arbitrary endpoints while allowing valid FCM / Mozilla / Apple / WNS endpoints.
- `webPush` enforces `format: 'event_id_only'`, multi-device isolation, and device-scoped pusher cleanup on logout or device revocation.
- `registerDeviceWebPush` handles localhost push service failures without blocking session flow.
- `loadPushGatewayConfig` rejects SPA HTML fallback responses.
- `public/sw.js` handles E2EE push events, muted rooms, tag deduplication, and `notificationclick` room navigation.

## 2. Live Browser & Matrix/Sygnal Acceptance Run (`sachat-staging`)

Executed via headless Microsoft Edge CDP script (`verify_native_os_notifications_cdp.mjs`) against `https://localhost:9443` with two disposable Matrix users (`@notif_a_*` and `@notif_b_*`):

- **A. Native OS notifications:** Verified `/sw.js` active on `https://localhost:9443/sw.js`, `/push-config/vapid.json` returns public key JSON with zero private key exposure (`hasPrivateLeak: false`), explicit Enable Notifications flow, `Test Notification` rendering via Service Worker, active-focused room suppression, unfocused-window emoji notification delivery, own-message suppression, muted-room suppression, and `.activity-toast` absent as primary notification. Visual layout verified in `native_notifications_settings_verified.png`.
- **B. Background-tab & multi-tab notifications:** Verified 2 open SA Chat tabs in the same browser profile produce exactly `1` deduplicated Service Worker notification, and simulated `SA_CHAT_OPEN_CONVERSATION` navigates into the conversation.
- **C. Background Web Push (zero SA Chat tabs open):** Enabled `Background Web Push (Sygnal)` in Account -> Notifications; `PushManager.subscribe` registered a live Windows WNS endpoint (`wns2-pn1p.notify.windows.com`) for device `SAWEB_708b4e33f4dbff5191cc`. Closed all SA Chat tabs (keeping Edge alive with `about:blank`), sent encrypted message from User A, and confirmed `/sw.js` received and displayed a generic `New encrypted message` OS notification (`source: 'push'`) with zero plaintext leakage.
- **D. Matrix/Sygnal integration & per-device logout:** Verified second independent device (`DEV_OTHER`) registered its own Matrix pusher (`pushers/set` returned `200`, total `2` pushers), and logging out Device B1 removed only Device B1's WNS pusher while preserving `DEV_OTHER`'s pusher (`1` remaining).
- **E. E2EE Privacy:** Confirmed OS alerts with default settings never display plaintext content and `sachat-staging-sygnal-1` container logs contain `POST /_matrix/push/v1/notify` hits with zero message plaintext and zero `BEGIN PRIVATE KEY` strings.

## 3. Observed Limitations & Scope Boundaries

- Zero-tab WNS delivery was verified with Edge kept alive via `about:blank` and `--ignore-certificate-errors` on `https://localhost:9443`. True closed-browser (0 browser processes running) and cross-device WAN Web Push require a publicly reachable HTTPS domain with a trusted CA certificate and an active browser push service.
- 5 backend integration tests in `backend/tests` skipped because `TEST_POSTGRES_URL` and `TEST_REDIS_URL` were not supplied in this run.
