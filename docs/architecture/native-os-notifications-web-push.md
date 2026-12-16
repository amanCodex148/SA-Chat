# SA Chat Native OS Notifications and Background Web Push Architecture

## Overview

SA Chat delivers primary message alerts through the operating system notification center rather than in-app notification toasts, while preserving Matrix end-to-end encryption (Rust Crypto WASM), per-device identity isolation, and cross-tab coordination.

## Components

1. **Service Worker (`public/sw.js`)**
   - Registered on scope `/` and served by Nginx with `Cache-Control: no-cache, no-store, must-revalidate` and `Service-Worker-Allowed: /` in `nginx.conf`.
   - Handles:
     - `SA_CHAT_SHOW_NOTIFICATION` and `ServiceWorkerRegistration.showNotification()` with deduplication tag `sa-chat-event-<eventId>`.
     - `SA_CHAT_SYNC_PREFS`, `SA_CHAT_CLEAR_PREFS`, and `SA_CHAT_MARK_EVENT_SEEN` (non-secret runtime state only; no tokens, cryptographic keys, or message plaintext).
     - `push` event handling using privacy-preserving `event_id_only` payloads, optional safe client resolution (`SA_CHAT_RESOLVE_PUSH_EVENT`) when a client window is available, muted-room suppression, and generic fallback text (`New encrypted message` / `New encrypted messages (<N> unread)`).
     - `notificationclick` focusing an existing SA Chat window (`SA_CHAT_OPEN_CONVERSATION`) or opening `/?openRoom=<roomId>`.
     - `notificationclose` lifecycle cleanup.

2. **Foreground & Background-Tab Dispatch (`src/matrixNotifications.ts`, `src/App.tsx`)**
   - `dispatchOsNotification` prefers `ServiceWorkerRegistration.showNotification()` and falls back to the browser `Notification` API when a service worker registration is unavailable.
   - `isRoomActivelyFocused` suppresses alerts only when the active conversation matches the incoming `roomId`, `document.visibilityState === 'visible'`, and `document.hasFocus()` is `true`.
   - Own messages, muted rooms, and undecryptable events do not trigger OS alerts.
   - Coordinates with `MatrixTabCoordinator` across tabs and only calls `SA_CHAT_MARK_EVENT_SEEN` ahead of display when intentionally suppressing an event or using the non-SW fallback, preventing self-deduplication of active Service Worker notifications.
   - Default `inAppEnabled` is `false`; the previous `.activity-toast` alert is no longer used as the primary notification mechanism.

3. **Background Web Push Lifecycle & SSRF Guards (`src/webPush.ts`)**
   - `loadPushGatewayConfig` fetches `/push-config/vapid.json` (served read-only from the shared `sygnal_public` volume by Nginx with `try_files $uri =404` and `Cache-Control: no-store`) and rejects SPA HTML fallbacks.
   - `validatePushGatewayUrl` and `validatePushEndpointUrl` enforce HTTPS (except local internal Docker `http://sygnal:5000` notify target) and reject localhost, loopback, link-local, RFC1918 private IPs, ULA IPv6 ranges (`fc*:` / `fd*:`), credentials in URLs, and arbitrary non-push endpoints.
   - `buildMatrixPusherRequest` registers per-device Matrix HTTP pushers (`POST /_matrix/client/v3/pushers/set`) with `format: 'event_id_only'`, `events_only: true`, `only_last_per_room: true`, deterministic per-device `profile_tag`, and device-scoped pushkey.
   - `registerDeviceWebPush` subscribes through `PushManager.subscribe` (with a 10s guard timeout against hung push endpoints).
   - `unregisterDeviceWebPush` and `unregisterPushersForRevokedDevice` remove only the logging-out or revoked device's pusher without removing pushers owned by other active Matrix devices.

4. **Self-Hosted Sygnal + Synapse Configuration (`docker-compose.yml`, `ops/sygnal/entrypoint.sh`, `ops/matrix/homeserver.yaml`, `ops/matrix/entrypoint.sh`)**
   - Isolated `sygnal` service (`matrixdotorg/sygnal:latest`) listening internally on port `5000` (`expose: ["5000"]`, `read_only: true`, `cap_drop: ["ALL"]`).
   - `ops/sygnal/entrypoint.sh` generates `/data/vapid_private.pem` (`0600`) once with `Vapid02`, preserves it in the persistent `sygnal_data` volume across restarts/rebuilds, and writes only `{ enabled, appId, vapidPublicKey, gatewayNotifyUrl }` to `/public/vapid.json`.
   - `ops/sygnal/entrypoint.sh` configures `allowed_endpoints` (`fcm.googleapis.com`, `*.push.apple.com`, `updates.push.services.mozilla.com`, `*.notify.windows.com`) and `ttl: 900`.
   - Synapse sets `push.enabled: true`, `push.include_content: false`, and `push.group_unread_count_by_room: true`, enforces `federation_ip_range_blacklist` across private/internal networks, and explicitly whitelists only the resolved internal `sygnal` `/32` address in `ip_range_whitelist`.

5. **Notification Settings UI (`src/components/NotificationSettingsSection.tsx`)**
   - Displays live permission badge (`[data-notification-permission]`), push status (`[data-push-status]`), and push details (`[data-push-detail]`).
   - Provides explicit `Enable Notifications` (`.notification-enable-btn`) and `Test Notification` (`.notification-test-btn`) actions, plus toggles for Native OS notifications, Background Web Push (Sygnal), Notification sound, and Message previews (off by default for E2EE privacy).

## Privacy & Security Properties

- No plaintext messages, Room/Megolm keys, VAPID private keys, push auth secrets, or Matrix access tokens are sent to Sygnal or browser push services, nor written into Service Worker preferences or Sygnal logs.
- Permission requests happen only on explicit user interaction.

## Local-Only vs. Production Deployment Requirements

- Background/closed-app Web Push depends on browser push services (FCM, Windows WNS, Mozilla Autopush, Apple Web Push) trusting the active site origin and reaching the browser asynchronously.
- While local Edge headless testing on `https://localhost:9443` successfully subscribed to Windows WNS and delivered a push via `Synapse -> Sygnal -> WNS -> /sw.js` while an `about:blank` tab kept Edge running, reliable closed-browser and cross-device Web Push delivery in production requires:
  1. A publicly reachable HTTPS origin with a trusted CA certificate (no self-signed browser override).
  2. Proper DNS and HTTPS routing for the SA Chat domain and configured `SYGNAL_PUBLIC_NOTIFY_URL`.
