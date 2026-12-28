# SA Chat

A privacy-focused, installable Progressive Web App (PWA) for end-to-end encrypted messaging, built on the Matrix protocol with React, TypeScript, Rust Crypto WASM, and Synapse.

![React](https://img.shields.io/badge/React-19-149eca?logo=react&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-5.7-3178c6?logo=typescript&logoColor=white)
![Vite](https://img.shields.io/badge/Vite-6-646cff?logo=vite&logoColor=white)
![Matrix](https://img.shields.io/badge/Matrix-matrix--js--sdk_45.2-0dbd8b?logo=matrix&logoColor=white)
![Synapse](https://img.shields.io/badge/Synapse-v1.166.0-2d3748)
![Docker](https://img.shields.io/badge/Docker-Compose-2496ed?logo=docker&logoColor=white)

[Production App (`sachat.me`)](https://sachat.me) · [Repository](https://github.com/amanCodex148/SA-Chat) · [Issues](https://github.com/amanCodex148/SA-Chat/issues) · [Architecture Docs](docs/architecture/current-system-architecture.md) · [Remediation Report](docs/engineering/NOTIFICATION_AND_VERIFICATION_REMEDIATION_REPORT.md) · [PWA-08 Acceptance Report](docs/SA_CHAT_PWA_08_FINAL_ACCEPTANCE_REPORT.md)

SA Chat encrypts message content and file attachments on the client device before anything reaches the homeserver. It pairs Matrix Megolm room encryption with interactive SAS device verification, cross-signing, encrypted key backup, multi-tab coordination, and read-state-aware notifications.

---

## Overview

- **Matrix & Synapse:** SA Chat uses the open Matrix client-server protocol backed by a self-hosted Synapse homeserver (`v1.166.0`) and PostgreSQL (`17-alpine`). Matrix is the source of truth for accounts, rooms, device keys, and event delivery.
- **Client-Side End-to-End Encryption:** Direct conversations are encrypted with Matrix Megolm using the Rust Crypto WASM engine bundled through `matrix-js-sdk`. Cryptographic keys remain in browser-scoped IndexedDB stores.
- **Device Verification & Cross-Signing:** Encryption alone does not prove identity. SA Chat implements interactive Short Authentication String (SAS) verification, cross-signing trust checks, Secret Storage unlocking, and per-room security summaries so users can verify devices and contacts.
- **Encrypted Attachments:** Images, videos, audio, PDFs, and other supported files are encrypted in the browser before upload. Filenames, MIME types, and decryption keys travel strictly inside the encrypted room event.

---

## Features

### Messaging
- Matrix username/password sign-in and invite-token-gated registration (with optional persistent Remember Me sessions).
- Exact Matrix ID search, private direct-room creation, invitations view, and accept/reject/delete invitation flows.
- Real-time message synchronization, timeline pagination, replies, reactions, message edits, and redactions.
- Text, emoji-only rendering, clipboard image paste previews, in-chat full-screen image viewer, and client-side scheduled messages.
- Supported browser-encrypted attachments (images, audio, video, PDF, documents, and general files within configured size limits).

### End-to-End Encryption
- Matrix Megolm encryption enforced for direct conversations; sending is blocked in unencrypted rooms.
- Rust Crypto WASM (`@matrix-org/matrix-sdk-crypto-wasm`) initialized per account and device.
- Browser-side attachment encryption via `matrix-encrypt-attachment` with integrity verification on download.
- Persistent IndexedDB crypto stores preserved across ordinary logouts and scoped cleanly per `{userId, deviceId}`.

### Device Security
- Interactive SAS (emoji/decimal) device verification for both own-device and contact DM verification.
- Cross-signing identity setup, status checks, Secret Storage unlocking with recovery-key retry handling, and encrypted room-key backup/restore.
- Device management dialog supporting own-device rename, single/bulk revocation via Matrix UIA password challenge, and self-revocation safeguards.
- Authoritative room-level security summaries distinguishing verified, unverified, pending, failed, blocked, and unknown device states.
- Local-only contact device aliases and hidden-device preferences (isolated per viewer account).

### Notifications
- Foreground/background native OS notifications via `ServiceWorkerRegistration.showNotification()` with Notifications API fallback.
- Self-hosted Web Push integration via Sygnal using `event_id_only` payloads (no plaintext or E2EE keys ever leave the browser).
- Account-scoped, bounded, TTL-pruned persistent event deduplication in both the app (`NotificationDeduplicator`) and Service Worker (`Cache API`).
- Read-state-aware suppression (`room.getEventReadUpTo`), live-vs-backfill timeline filtering, and historical event seeding to prevent replaying old notifications after refresh.
- Per-room mute controls, focus-and-visibility checks, notification click navigation, and cross-tab activity broadcasts.

### Reliability and UX
- Multi-tab leadership coordination (`MatrixTabCoordinator`) using Web Locks with an owner-checked storage-lease fallback for single-leader Matrix sync and serialized token refreshes.
- Single-flight, debounced, non-forced event-driven device refresh coordination preventing `POST /_matrix/client/v3/keys/query` request storms and feedback loops.
- Verification transaction lifecycle cleanup (terminal wrapper replacement, immediate verifier listener detachment, and secret-free timing telemetry).
- Responsive desktop, tablet, and mobile layouts (emoji picker trigger hidden cleanly on phone/tablet touch layouts while retained on desktop; clean search bar without redundant shortcut badge).
- Customizable application themes and dynamic loading-screen themes.

### Partially Implemented / Pending Validation
- **Live two-device Matrix SAS testing:** Automated unit/integration coverage is complete, but real-world two-device validation using two independent browser profiles and two separate pilot accounts remains pending final sign-off.
- **Browser-closed Web Push on local-only origins:** Requires a publicly reachable HTTPS domain with trusted TLS and an active browser push service (FCM / Mozilla Autopush / WNS).
- **Legacy FastAPI backend:** Retained in `backend/` for API/test infrastructure, but the custom FastAPI message relay (`MESSAGING_ENABLED=false`) is disabled and unused by the chat UI.

---

## Screenshots and Demonstrations

> Screenshots will be added once final UI captures are approved. No placeholder images are committed to the repository.

| View | Preview |
|---|---|
| Login & Registration | _Placeholder: add screenshot after approval_ |
| Main Chat Interface | _Placeholder: add screenshot after approval_ |
| Conversation View | _Placeholder: add screenshot after approval_ |
| Device Verification (SAS) | _Placeholder: add screenshot after approval_ |
| Security & Device Management | _Placeholder: add screenshot after approval_ |
| Mobile Interface | _Placeholder: add screenshot after approval_ |

---

## Progressive Web App (PWA) Capabilities

SA Chat ships as an installable, standalone-capable Progressive Web App backed by a single root-scoped Service Worker (`public/sw.js`).

- **Web App Manifest & Branding:** `public/site.webmanifest` defines the `SA Chat` application identity, `display: "standalone"`, `start_url: "/"`, `scope: "/"`, theme/background colors, and icons (`192x192`, `512x512`, `512x512` maskable) alongside `apple-touch-icon.png` (`180x180`), `favicon.svg`, and multi-size `favicon.ico`.
- **Installability & Standalone Experience:** Integrates Chromium's `beforeinstallprompt` flow via `src/pwaInstall.ts` and `src/components/InstallAppSection.tsx`, detects active standalone display mode (`display-mode: standalone` and `navigator.standalone`), and hides redundant install prompts once installed. iOS/iPadOS receives manual **Add to Home Screen** guidance.
- **Service Worker Registration & Lifecycle:** Registers one root-scoped Service Worker (`/sw.js`, `Service-Worker-Allowed: /`) served with `Cache-Control: no-cache, no-store, must-revalidate`. New worker versions stay in the `waiting` state instead of automatically calling `skipWaiting()`.
- **User-Controlled Updates:** When a new version is detected (`src/pwaUpdate.ts`, `src/components/PwaUpdateNotice.tsx`), SA Chat displays a non-blocking **New update available** notice with two actions:
  - **Update now:** sends `SA_CHAT_ACTIVATE_UPDATE` (accepted by `public/sw.js` **only** from a same-origin window client), waits for `controllerchange`, and reloads the tab once.
  - **Later:** dismisses the banner while keeping the waiting worker intact so active sessions are never interrupted.
- **Multi-Tab Update Coordination:** Other open tabs do not forcibly reload when another tab approves an update, preventing unexpected reload loops while preserving `MatrixTabCoordinator` single-leader Web Locks protection.
- **Strict Separation from Private Matrix / E2EE Data:** `public/sw.js` registers **no `fetch` handler** and does **not** cache Matrix API responses (`/_matrix/*`), media attachments, encryption keys, decrypted messages, or authenticated session data. Its internal `sa-chat-sw-state-v1` cache stores only notification preferences and bounded event-ID deduplication metadata for Web Push.

---

## Installation

### Validated Desktop Experience (Microsoft Edge on Windows)
As recorded in the [PWA-08 Final Production Acceptance Report](docs/SA_CHAT_PWA_08_FINAL_ACCEPTANCE_REPORT.md), production installation and standalone operation at [https://sachat.me](https://sachat.me) were validated in **Microsoft Edge**:

1. Open [https://sachat.me](https://sachat.me) in Microsoft Edge.
2. Install via Edge's native **Install SA Chat** address-bar prompt or inside SA Chat under **Settings → Install App**.
3. Launch SA Chat from the installed standalone app window (without standard browser tabs/address bar).

### Platform Validation Status
- **Microsoft Edge (Windows):** **Validated** in PWA-08 production acceptance (manifest/icons, installability, standalone launch, active Service Worker, and update prompt behavior).
- **Google Chrome, Android, iOS/iPadOS, and macOS:** **Not independently validated** in the PWA-08 acceptance report. Do not treat platform support beyond the documented Edge acceptance as verified until dedicated testing is completed.

---

## Architecture

SA Chat separates client-side cryptography, Matrix homeserver persistence, push delivery, PWA static delivery, and edge routing:

- **React + TypeScript + Vite (`src/`):** SPA hosting the chat UI, `matrix-js-sdk` client, Rust Crypto WASM engine, PWA install/update controllers (`src/pwaInstall.ts`, `src/pwaUpdate.ts`), Service Worker registration, and multi-tab coordinator.
- **Caddy (`caddy`):** TLS termination and outer reverse proxy routing traffic into the web/Nginx edge.
- **Nginx (`web`):** Serves the compiled Vite static bundle (`dist/`), Web App Manifest (`/site.webmanifest` with `application/manifest+json` and `no-cache`), PWA icons and favicons, root-scoped Service Worker (`public/sw.js` with `no-cache, no-store, must-revalidate` and `Service-Worker-Allowed: /`), immutable hashed assets, security headers, and proxies Matrix client requests to Synapse.
- **Service Worker (`public/sw.js`):** Handles Web Push notifications, bounded event-ID deduplication, and explicit user-approved update activation (`SA_CHAT_ACTIVATE_UPDATE`) with no `fetch` interception or Matrix API caching.
- **Synapse (`synapse`):** Matrix homeserver handling authentication, registration tokens, room state, sync, device keys, and encrypted media storage.
- **PostgreSQL (`matrix-postgres`):** Persistent relational storage for Synapse state.
- **Sygnal (`sygnal`):** Self-hosted Matrix push gateway forwarding `event_id_only` Web Push notifications to browser push services.
- **FastAPI / PostgreSQL / Redis (`backend/`, dev & CI stack):** Optional legacy application API stack; disabled for messaging (`MESSAGING_ENABLED=false`) and not used by the Matrix chat UI.

```mermaid
flowchart LR
    Browser["Browser Client (PWA)<br/>React + TypeScript + Vite<br/>matrix-js-sdk + Rust Crypto WASM<br/>Service Worker + IndexedDB"]
    PushSvc["Browser Push Service<br/>(FCM / Autopush / WNS)"]
    Caddy["Caddy<br/>Reverse Proxy / TLS"]
    Nginx["Nginx (web)<br/>Static Bundle + site.webmanifest<br/>PWA Icons + /sw.js (no-store)<br/>Security Headers + Matrix Proxy"]
    Synapse["Synapse<br/>Matrix Homeserver"]
    MatrixDB[("PostgreSQL<br/>(matrix-postgres)")]
    Sygnal["Sygnal<br/>Push Gateway<br/>(event_id_only)"]

    Browser <-->|"HTTPS / Matrix API"| Caddy
    Caddy <--> Nginx
    Nginx <-->|"/_matrix/*"| Synapse
    Synapse <--> MatrixDB
    Synapse -->|"Push notify"| Sygnal
    Sygnal --> PushSvc
    PushSvc -.->|"Encrypted Web Push"| Browser
```

---

## Technology Stack

Versions are sourced directly from `package.json`, `docker-compose.yml`, and `Dockerfile`.

| Layer | Technology | Version |
|---|---|---|
| Frontend | React | `^19.3.1` |
| Language | TypeScript | `~5.7.2` |
| Styling | Tailwind CSS (`@tailwindcss/vite`) | `^4.3.5` |
| Build System | Vite | `^6.0.5` |
| Package Manager | pnpm | `11.25.0` |
| Matrix Client | `matrix-js-sdk` | `45.2.0` |
| Cryptography | Rust Crypto WASM (bundled via `matrix-js-sdk`), `matrix-encrypt-attachment` | `1.0.3` (attachments) |
| UI Utilities | `lucide-react`, `emoji-picker-react`, `@ui-sdk/core`, `@ui-sdk/react` | `^0.468.0`, `5.1.5`, `0.1.0-beta.13` |
| Homeserver | Matrix Synapse | `v1.166.0` |
| Database | PostgreSQL | `17-alpine` |
| Push Gateway | Sygnal | `matrixdotorg/sygnal:latest` |
| Edge / Reverse Proxy | Caddy, Nginx | `2-alpine`, `1.27-alpine` |
| Cache (optional API stack) | Redis | `7-alpine` |
| Containerization | Docker & Docker Compose | Compose v2+ |
| Testing | Node.js Test Runner (`--experimental-strip-types`), pytest (backend) | Node `22+` (CI) |

---

## Security Model

### What SA Chat Protects
- **Message content & attachments:** Encrypted client-side using Matrix Megolm (text/events) and per-file AES encryption (`matrix-encrypt-attachment`). The homeserver stores only ciphertext and encrypted event envelopes.
- **Identity & device trust:** Interactive SAS verification lets participants compare short emoji or decimal strings out-of-band. Cross-signing and Secret Storage bind trusted devices to the account's master identity.
- **Key backup & recovery:** Optional encrypted room-key backups allow restoring historical keys on new devices after unlocking Secret Storage with the account's recovery key or passphrase.
- **Notification privacy:** Push payloads sent through Sygnal use `event_id_only` format; message previews in OS alerts are disabled by default.
- **Access & transport security:** Registration is invite-token-gated and rate-limited. Reverse-proxy CSP, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, and `Permissions-Policy` headers are enforced.

### Encryption vs. Identity Verification
End-to-end encryption ensures that the homeserver cannot read message plaintext. **It does not by itself prove who owns a remote device.** Users should verify their own devices and contacts via SAS verification and monitor room security summaries for unverified or changed identities.

### Server-Visible Metadata
Synapse and network infrastructure can still observe Matrix user IDs, room membership, event timestamps, message/attachment sizes, device lists, and client network metadata (such as IP addresses).

### Recovery Key Management
Located under **Account / Settings → Encryption & Chat Recovery → Replace / Reset Recovery Key**.

- **Replace recovery key** (requires unlocked Secret Storage, all 3 cross-signing private keys cached locally, and a matching local backup key when a backup exists): rotates the default Secret Storage key while preserving cross-signing identity, device trust, and the existing encrypted backup version. Accounts with PBKDF2 passphrase recovery are warned and require explicit opt-in before rotating with a single random key.
- **Reset Secret Storage access (lost recovery key):** installs a new default Secret Storage key without deleting existing server backups or replacing cross-signing identity. On a **locked** device without cached cross-signing/backup private keys, existing encrypted secrets remain under the previous key ID and SA Chat honestly reports `new_key_installed_old_secrets_preserved` (Secret Storage, cross-signing, and backup remain not ready until recovered with the previous key or a trusted device).
- **Replace encrypted server backup (separate destructive flow):** requires explicit confirmation (`DELETE BACKUP`), the exact active default Secret Storage key unlocked in memory, and an additional cross-signing acknowledgement on locked devices.
  > **Warning:** In `matrix-js-sdk@45.2.0`, `crypto.resetKeyBackup()` calls `deleteAllKeyBackupVersions()` **before** creating a new backup version. All previous server backup versions are permanently deleted and cannot be recovered if replacement fails.
- **Handling & safe storage:** store recovery keys in a password manager. Keys are never sent to SA Chat backend servers or saved to `localStorage`/`sessionStorage`. React state references are cleared on close/unmount, though JavaScript strings cannot be guaranteed zeroed in memory, and OS clipboard history may retain a copied key even with the best-effort 60-second conditional clear.

### Known Limitations
- SA Chat has **not** undergone an independent third-party security audit or formal verification.
- Matrix homeserver account-data writes are non-transactional (no server-side rollback or compare-and-swap). If a recovery operation fails after mutation starts, keep **both** the previous and newly displayed recovery keys and inspect status before retrying.
- Live two-device Matrix SAS verification across independent pilot accounts and browsers is still pending final manual confirmation.
- An upstream `matrix-js-sdk@45.2.0` tie-breaking edge case exists when both devices start SAS simultaneously (`RustSASVerifier.replaceInner`).
- Password-reset and external identity-provider recovery flows are not configured; losing both all verified devices and the recovery key can permanently prevent decrypting historical messages.

---

## Getting Started (Local Development)

### Prerequisites
- Docker Desktop (with Docker Compose and WSL 2 on Windows)
- Node.js `22+`
- pnpm `11.25.0` (matches `packageManager` in `package.json`)

### 1. Clone the repository
```bash
git clone https://github.com/amanCodex148/SA-Chat.git
cd SA-Chat
```

### 2. Configure environment variables
Copy `.env.example` to `.env` and replace placeholder values with strong, unique random secrets:
```bash
cp .env.example .env
```
Keep `MATRIX_SERVER_NAME=localhost` for local development. A Matrix server name becomes part of every account ID and **cannot be changed** after Synapse initializes data.

### 3. Start the local Docker Compose stack
```bash
docker compose -f docker-compose.yml -f docker-compose.dev.yml up -d --build
```
Local endpoints:
- Web (HTTP): `http://localhost:8080`
- Web (HTTPS via local Caddy CA): `https://localhost:8443`

### 4. Bootstrap the first Matrix administrator
```bash
docker compose exec synapse register_new_matrix_user -c /data/homeserver.yaml http://localhost:8008 -a -u saadmin
```
Enter a strong password when prompted. Synapse stores its registration shared secret inside its persistent data volume; it is never exposed to the browser client.

### 5. Create an invite-only registration token
Log in with the administrator account and create a single-use token via Synapse's Admin API (PowerShell example):

```powershell
$secure = Read-Host -AsSecureString "SA Chat admin password"
$ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
try {
  $plain = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr)
  $login = Invoke-RestMethod -Method Post `
    -Uri "http://localhost:8080/_matrix/client/v3/login" `
    -ContentType "application/json" `
    -Body (@{ type = "m.login.password"; identifier = @{ type = "m.id.user"; user = "saadmin" }; password = $plain } | ConvertTo-Json -Depth 4)
} finally {
  [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr)
}
$headers = @{ Authorization = "Bearer $($login.access_token)" }
$invite = Invoke-RestMethod -Method Post `
  -Uri "http://localhost:8080/_synapse/admin/v1/registration_tokens/new" `
  -Headers $headers `
  -ContentType "application/json" `
  -Body '{"uses_allowed":1}'
$invite.token
Remove-Variable plain, login, headers, invite, secure, ptr
```

Enter the returned token once in SA Chat's **Create account** form.

### 6. Frontend development mode (optional)
For rapid UI work against the running local Synapse homeserver:
```bash
pnpm install --frozen-lockfile
pnpm dev
```
Vite proxies Matrix API requests to the local homeserver.

---

## Project Configuration

All variables below are documented from `.env.example`. Never commit real `.env` files or secret values.

| Category | Variable | Purpose |
|---|---|---|
| Core | `ENVIRONMENT` | `development` or `production`. |
| Core | `SA_CHAT_DOMAIN` | Production public domain used by Compose/Caddy. |
| Core | `SA_CHAT_LAN_IP` | Optional LAN address for local Caddy TLS testing (`docker-compose.dev.yml`). |
| Core | `VITE_ALLOWED_HOSTS` | Optional comma-separated dev hostnames for Vite `server.allowedHosts`. |
| Matrix / Synapse | `MATRIX_SERVER_NAME` | Permanent Matrix server name embedded in user IDs (do not change after init). |
| Matrix / Synapse | `MATRIX_PUBLIC_BASEURL` | Public base URL advertised by Synapse. |
| Matrix / Synapse | `SYNAPSE_DB_PASSWORD` | PostgreSQL password for Synapse database (secret). |
| Session & Rate Limits | `SYNAPSE_REFRESHABLE_ACCESS_TOKEN_LIFETIME` | Lifetime for refreshable access tokens (default `5m`). |
| Session & Rate Limits | `SYNAPSE_NONREFRESHABLE_ACCESS_TOKEN_LIFETIME` | Lifetime for non-refreshable tokens (default `24h`). |
| Session & Rate Limits | `SYNAPSE_REFRESH_TOKEN_LIFETIME` | Refresh token lifetime (default `30d`). |
| Session & Rate Limits | `SYNAPSE_SESSION_LIFETIME` | Maximum session lifetime (default `90d`). |
| Session & Rate Limits | `SYNAPSE_RC_LOGIN_BURST` | Login rate-limit burst count (default `5`). |
| Session & Rate Limits | `SYNAPSE_RC_MESSAGE_PER_SECOND` | Message rate-limit per second (default `0.5`). |
| Session & Rate Limits | `SYNAPSE_RC_MESSAGE_BURST` | Message rate-limit burst count (default `20`). |
| Push (Sygnal) | `SYGNAL_SUBNET` | Optional static internal Docker subnet for Sygnal callbacks. |
| Push (Sygnal) | `SYGNAL_STATIC_IP` | Optional static internal IP for Sygnal callbacks. |
| Legacy FastAPI Stack | `DATABASE_URL` | Async PostgreSQL connection string for FastAPI (secret). |
| Legacy FastAPI Stack | `POSTGRES_PASSWORD` | PostgreSQL password for FastAPI database (secret). |
| Legacy FastAPI Stack | `REDIS_URL` | Redis connection URL for FastAPI. |
| Legacy FastAPI Stack | `JWT_SECRET` | Signing secret for FastAPI JWTs (secret). |
| Legacy FastAPI Stack | `ACCESS_TOKEN_MINUTES` | FastAPI access token TTL in minutes. |
| Legacy FastAPI Stack | `REFRESH_TOKEN_DAYS` | FastAPI refresh token TTL in days. |
| Legacy FastAPI Stack | `SESSION_ONLY_REFRESH_HOURS` | Non-persistent FastAPI session TTL in hours. |
| Legacy FastAPI Stack | `MESSAGING_ENABLED` | Keeps the legacy FastAPI message relay disabled (`false`). |
| Legacy FastAPI Stack | `CORS_ORIGINS` | Explicit HTTPS origins allowed for cross-origin FastAPI access. |
| Legacy FastAPI Stack | `UPLOAD_DIR` | Upload directory inside the FastAPI container. |
| Legacy FastAPI Stack | `MAX_UPLOAD_BYTES` | Maximum upload size in bytes (`104857600`). |

---

## Testing and Quality Assurance

| Command | Purpose |
|---|---|
| `pnpm test:verification` | Runs Matrix device verification, SAS lifecycle, room security summary, single-flight refresh coalescing, and feedback-loop tests (`tests/matrixVerification.test.mjs`). |
| `pnpm test:reliability` | Runs messaging reliability tests (`tests/matrixMessagingReliability.test.mjs`). |
| `pnpm test` | Runs the complete frontend/unit/contract test suite (`tests/*.test.mjs`) using Node.js native test runner with `--experimental-strip-types`. |
| `pnpm build` | Runs TypeScript project type-checking (`tsc -b`) and builds the production Vite bundle (`dist/`). |
| `node --check public/sw.js` | Validates Service Worker syntax. |

### Test Coverage Scope
- Matrix verification lifecycle, SAS state transitions, terminal cleanup, and refresh-storm prevention.
- Real-time notification classification, persistent deduplication, read-state suppression, and Service Worker push/click handling.
- Multi-tab session coordination, token refresh serialization, and storage-lease renewal.
- Encryption setup, key backup/recovery, device management, and media attachment validation.
- Conversation management, invitations, clipboard image paste, themes, and responsive UI layout rules.

> **Windows Python note:** One configuration test in `tests/matrixSessionLifecycle.test.mjs` validates the embedded Python policy block in `ops/matrix/entrypoint.sh` and requires a runnable Python interpreter with `PyYAML`. On Windows, you can point it to an isolated virtual environment using `$env:SA_CHAT_TEST_PYTHON`. Invalid explicit overrides fail loudly rather than skipping silently.

> **Dated validation note (2026-12-25):** On branch `fix/matrix-refresh-storm` (`4289828`), `pnpm test:verification` passed `59/59`, `pnpm test` passed `224/224` (`0` failed, `0` skipped with `SA_CHAT_TEST_PYTHON`), and `pnpm build` passed.

---

## Deployment

Production runs as a Docker Compose stack (`docker-compose.prod.yml`) with five core services:

- **`caddy`** — TLS edge and reverse proxy forwarding requests to `web`.
- **`web`** — Non-root Nginx container (`nginx:1.27-alpine` on port `8080`) serving the compiled frontend, Service Worker, security headers, and proxying `/_matrix/*` to Synapse.
- **`synapse`** — Matrix homeserver with persistent PostgreSQL and media volumes.
- **`matrix-postgres`** — PostgreSQL `17-alpine` database storing Synapse state.
- **`sygnal`** — Self-hosted push gateway delivering `event_id_only` Web Push notifications.

### Production Operational Principles
- **Immutable frontend builds:** Build the `web` image from a clean Git checkout of the target release commit (never from a dirty working tree, because `Dockerfile` copies the build context).
- **Scoped updates:** For frontend-only releases, update only the `web` service with `--no-deps --no-build` so database, Synapse, Sygnal, and Caddy containers remain uninterrupted.
- **Persistent data & backups:** Keep dedicated volumes for Synapse PostgreSQL, Synapse media/signing keys, Sygnal data, and Caddy state. Maintain verified off-container backups and retain a tagged rollback image before updating `web`.
- **Health checks & monitoring:** Verify container health checks and public HTTP `200` responses for `/`, `/sw.js`, `/_matrix/client/versions`, and `/healthz` after every release.
- **Registration controls:** Keep registration invite-token-gated and rate-limited in production.

See `docs/operations/` for backup, recovery, staging, and production checklists.

---

## Repository Structure

```text
SA-Chat/
├── .github/workflows/       # CI and security scanning workflows
├── backend/                 # Optional legacy FastAPI API, migrations, and pytest suite
│   ├── app/
│   ├── migrations/
│   └── tests/
├── docs/
│   ├── architecture/        # System architecture, E2EE, notifications, gaps
│   ├── engineering/         # Root-cause audits and remediation reports
│   ├── operations/          # Deployment, backup, staging, incident runbooks
│   └── qa/                  # Feature QA verification records
├── ops/
│   ├── caddy/               # Caddy reverse-proxy configurations
│   ├── cloudflare/          # Proxy configuration snippets
│   ├── matrix/              # Synapse entrypoint and configuration templates
│   ├── nginx/               # Nginx base configuration
│   ├── scripts/             # Backup, verification, retention, and local stack scripts
│   └── sygnal/              # Sygnal push gateway entrypoint
├── public/
│   ├── icons/               # PWA PNG icons (192, 512, maskable, apple-touch) and master SVG
│   ├── favicon.ico          # Multi-size favicon (16/32/48)
│   ├── favicon.svg          # Vector favicon
│   ├── site.webmanifest     # Web App Manifest (standalone identity & icons)
│   └── sw.js                # Service Worker (Web Push, dedupe, safe update activation)
├── src/
│   ├── assets/fonts/        # Bundled fonts
│   ├── components/          # UI dialogs, pickers, themes, PWA install/update UI
│   ├── themes/              # Theme definitions and design tokens
│   ├── App.tsx              # Main application shell and chat UI
│   ├── deviceLock.ts        # Local PIN lock and dual sign-out helpers
│   ├── matrixChat.ts        # Matrix client lifecycle, sync, and messaging
│   ├── matrixDevices.ts     # Own-device rename/revocation helpers
│   ├── matrixInvitations.ts # Invitation derivation and actions
│   ├── matrixKeyBackup.ts   # Encrypted key backup and recovery
│   ├── matrixNotifications.ts # Classification, read-state guards, persistent dedupe
│   ├── matrixSecretStorage.ts # Secret Storage key store and unlock flow
│   ├── matrixSecuritySetup.ts # Cross-signing & security onboarding
│   ├── matrixVerification.ts # SAS verification state machine & single-flight refresh
│   ├── pwaInstall.ts        # Chromium install prompt & standalone state controller
│   ├── pwaUpdate.ts         # User-controlled Service Worker update controller
│   ├── tabCoordinator.ts    # Multi-tab Web Locks / storage-lease coordination
│   └── webPush.ts           # Browser push subscription & Matrix pusher management
├── tests/                   # Node.js unit, integration, and contract tests
├── Dockerfile               # Multi-stage frontend build + non-root Nginx image
├── docker-compose.yml       # Base Compose stack
├── docker-compose.dev.yml   # Local development overrides
├── docker-compose.prod.yml  # Production Compose stack
├── docker-compose.staging.yml # Isolated staging overrides
├── nginx.conf               # Container Nginx server configuration
├── package.json             # Scripts and dependency manifest
├── pnpm-lock.yaml           # Locked dependency graph
├── pnpm-workspace.yaml      # pnpm workspace settings
└── vite.config.ts           # Vite build and dev-proxy configuration
```

---

## Documentation

- [System Architecture](docs/architecture/current-system-architecture.md)
- [Notification & Verification Remediation Report](docs/engineering/NOTIFICATION_AND_VERIFICATION_REMEDIATION_REPORT.md)
- [PWA-02 Manifest & Branding Report](docs/SA_CHAT_PWA_02_MANIFEST_BRANDING_REPORT.md)
- [PWA-03 Installation Experience Report](docs/SA_CHAT_PWA_03_INSTALLATION_EXPERIENCE_REPORT.md)
- [PWA-04 Update Lifecycle Report](docs/SA_CHAT_PWA_04_UPDATE_LIFECYCLE_REPORT.md)
- [PWA-05 Cross-Platform Test Report](docs/SA_CHAT_PWA_05_CROSS_PLATFORM_TEST_REPORT.md)
- [PWA-06 Staging Acceptance Report](docs/SA_CHAT_PWA_06_STAGING_ACCEPTANCE_REPORT.md)
- [PWA-08 Final Production Acceptance Report](docs/SA_CHAT_PWA_08_FINAL_ACCEPTANCE_REPORT.md)

---

## Roadmap

### Completed
- Matrix authentication, invite-token registration, direct rooms, and invitations.
- Rust Crypto WASM Megolm encryption and encrypted file attachments.
- SAS device verification, cross-signing status, Secret Storage, key backup/restore, and room security summaries.
- Device management (own-device rename/revocation, local contact aliases, hiding) and local device lock.
- Native OS notifications, Sygnal Web Push integration, persistent deduplication, and read-state suppression.
- Multi-tab coordination, responsive mobile/tablet/desktop UI polish, and single-flight device refresh storm prevention.
- Progressive Web App (PWA) implementation: Web App Manifest, icons, install experience, user-controlled Service Worker updates, staging validation, and production acceptance on Microsoft Edge ([PWA-08](docs/SA_CHAT_PWA_08_FINAL_ACCEPTANCE_REPORT.md)).
- Automated frontend/verification/reliability/PWA test suites and CI workflows.

### Planned / Remaining
- Complete independent live two-device Matrix SAS verification scenarios pending final sign-off.
- Cross-browser and mobile platform validation (Google Chrome, Android, iOS/iPadOS, and macOS).
- Complete responsive visual browser verification across representative phone, tablet, and desktop viewports and add approved UI screenshots.
- Independent third-party security audit and formal threat-model review.
- Continued hardening of account recovery UX and upstream `matrix-js-sdk` tie-breaking edge cases.

---

## Contributing

1. Create a focused branch (`feat/*`, `fix/*`, or `release/*`) from the appropriate target branch.
2. Keep changes scoped to the task and preserve unrelated work.
3. Run the relevant checks before opening a pull request:
   ```bash
   pnpm test:verification
   pnpm test
   pnpm build
   ```
4. Request careful review for any changes touching cryptography, device verification, session handling, reverse-proxy security headers, or notification privacy.
5. Never commit `.env` files, access tokens, private keys, certificates, backups, or other secrets.

---

## License and Acknowledgements

No `LICENSE` file is currently specified in this repository. All rights remain reserved by the repository owner unless a license is explicitly added.

SA Chat builds on the work of the [Matrix](https://matrix.org/) ecosystem and upstream open-source projects, including [Synapse](https://github.com/element-hq/synapse), [matrix-js-sdk](https://github.com/matrix-org/matrix-js-sdk), [matrix-sdk-crypto-wasm](https://github.com/matrix-org/matrix-rust-sdk), [Sygnal](https://github.com/matrix-org/sygnal), [React](https://react.dev/), [Vite](https://vite.dev/), [Tailwind CSS](https://tailwindcss.com/), [Caddy](https://caddyserver.com/), and [Nginx](https://nginx.org/).
