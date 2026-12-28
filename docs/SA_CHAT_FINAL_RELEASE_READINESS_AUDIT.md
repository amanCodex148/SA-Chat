# SA Chat — Final Security, Architecture & Release Readiness Audit

**Date:** 2026-12-27  
**Branch:** `feat/per-room-security-modes`  
**HEAD:** `4289828` (`fix: prevent Matrix device refresh request storms`)  
**Matrix SDK / Rust Crypto:** `matrix-js-sdk@45.2.0` / `@matrix-org/matrix-sdk-crypto-wasm@18.9.2`  
**Synapse (staging):** `1.166.0` · **Browser verified:** Microsoft Edge `Edg/159.0.4402.78`  
**Staging URL & Bundle:** `https://localhost:9443/` (`/assets/index-BfdKfgQJ.js`)  
**Local Production Build:** `dist/assets/index-CAXbh4mV.js` (`2,091` modules, `tsc -b && vite build` exit `0`)  
**Audit Mode:** Strictly read-only (zero application source files modified)

---

## Executive Summary

### Release Readiness Verdict: **`READY AFTER REQUIRED FIXES`**

SA Chat's **core E2EE, session lifecycle, device verification, local blocking, historical Megolm backup recovery, and staging Docker Compose topology are in strong technical shape**:

- **Zero remaining P0 security or E2EE correctness defects.**
- **Zero production npm dependency vulnerabilities** (`pnpm audit --prod`: 0 info / low / moderate / high / critical across 28 dependencies).
- **Zero unsafe DOM/JS sinks** (`dangerouslySetInnerHTML`, `innerHTML`, `outerHTML`, `document.write`, `eval`, `new Function`, `window.open`) found in `src/`.
- **242 automated tests** (`241 pass`, `0 fail`, `1 skipped`), **production build green**, and **all P0 + BUG-001 + Megolm recovery + Compose subnet scenarios live-verified on staging**.

The application is **not** ready to ship as a controlled beta *directly from this working tree* solely because of **3 P1 engineering/parity/coverage gates** (chiefly reconciling the dirty Git working tree with `AD` staged deletions, closing staging/prod proxy parity, and completing live passphrase/multi-device recovery checks).

---

## 1. Audit Scope & Limitations

### Inspected
- Git branch, HEAD, `git status --short`, `git diff --stat`, and diff hygiene (`git diff --check`).
- Frontend `src/` security sinks, browser storage usage (`localStorage`/`sessionStorage`), `console.*` hygiene, and core module sizes.
- `package.json` and `pnpm audit --prod --json`.
- Reverse-proxy and homeserver configs: `nginx.conf`, `ops/nginx/prod.conf`, `ops/caddy/Caddyfile.staging`, `ops/caddy/Caddyfile.prod`, `ops/matrix/homeserver.yaml`, `ops/matrix/homeserver.prod.yaml`.
- Compose topology: `docker-compose.yml`, `docker-compose.staging.yml`, `docker-compose.prod.yml`, `.env.staging.example`.
- Full test suite output (`242` tests) and skipped test declaration.
- Previously collected live staging evidence in [SA_CHAT_P0_INTEGRATION_VALIDATION_REPORT.md](file:///h:/SA%20Chat/docs/SA_CHAT_P0_INTEGRATION_VALIDATION_REPORT.md).

### Limitations
- No live penetration test or external TLS/Cloudflare Tunnel probe was executed against `sachat.me` production.
- Backend Python code (`backend/`) was not dynamically audited because `sachat-prod` intentionally disables `/api/` and `/ws` in `ops/nginx/prod.conf`.
- Live staging verification used headless Microsoft Edge `Edg/159.0.4402.78`; Firefox/Safari/mobile-WebKit behavioral parity was not tested live.
- No application code was modified during this audit.

---

## 2. Verified Strengths

| Area | Evidence |
|---|---|
| **P0 E2EE & Session Matrix** | `P0-1` (Web Locks), `P0-2` (backup key X25519 pre-validation), `P0-3` (unified device trust + local block/unblock + locked/unlocked), `P0-4` (logout revocation + fresh device ID + preserved crypto store), `BUG-001` (peer DM verification `unknown userId`), and **Historical Megolm Backup Recovery** (`4/4` exact messages decrypted after logout & fresh-device restore) are all **`FIXED AND VERIFIED`**. |
| **Zero Dependency Vulnerabilities** | `pnpm audit --prod --json` returned `0` advisories across 26 direct + 2 optional production dependencies. |
| **XSS / DOM Safety** | Zero occurrences of `dangerouslySetInnerHTML`, `innerHTML`, `outerHTML`, `document.write`, `eval(`, `new Function`, or `window.open` across `src/`. Only legitimate `worker.postMessage` / `BroadcastChannel.postMessage` calls exist. |
| **Log & Secret Hygiene** | Only **3 `console.*` statements** across the entire `src/` tree (`engine.ts:1697`, `App.tsx:1232`, `matrixVerification.ts:1693`); diagnostics pass through `redactRecoveryDiagnostic()`. |
| **Hardened Production Edge Config** | `ops/nginx/prod.conf` blocks `/_matrix/federation/`, `/_matrix/key/`, `/_synapse/`, `/api/`, and `/ws`, trusts only `172.30.252.10`, sets `client_max_body_size 100m`, and hardcodes `https://sachat.me` in `/.well-known/matrix/client`. `ops/caddy/Caddyfile.prod` enforces Cloudflare Origin CA TLS, HSTS, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, and `trusted_proxies static`. |
| **Hardened Production Synapse** | `ops/matrix/homeserver.prod.yaml` enables only the `client` listener resource, requires registration tokens, disables URL previews & 3PID lookup, sets strict `federation_ip_range_blacklist`, `rc_login`/`rc_message`/`rc_registration` rate limits, `push.include_content: false`, and `trusted_key_servers: []`. |
| **Network Isolation** | `sachat-staging_push_net` (`172.30.253.0/28`), `sachat_push_net` (`172.30.250.0/28`), and `sachat_prod_push_net` (`172.30.251.0/28`) are all `internal: true` with non-overlapping subnets; all 8 staging containers are `(healthy)`. |
| **Browser Storage Discipline** | Active session tokens stay in `sessionStorage` (`matrixChat.ts:297-345`); tab device IDs are isolated in `sessionStorage` (`tabCoordinator.ts:144-175`); `localStorage` holds non-secret preferences, themes, notification prefs, and remembered-device metadata (cleared on explicit logout). |

---

## 3. Findings (Grouped by Severity)

### P0 — Critical Security / E2EE Correctness
**None remaining.** All previously recorded P0 issues are resolved and verified in staging.

---

### P1 — Required Before Controlled Beta

#### P1-1: Dirty / Inconsistent Git Working Tree (`AD`, `MM`, untracked patch files)
- **Evidence:** `git status --short` on `feat/per-room-security-modes` (`4289828`) shows 39 tracked files changed (`+2279 / -2367`), including:
  - **7 staged additions deleted on disk (`AD`):** `backend/app/matrix_auth.py`, `backend/app/routes/unencrypted_rooms.py`, `backend/migrations/versions/0005_unencrypted_room_tokens.py`, `backend/tests/test_unencrypted_room_tokens.py`, `src/roomSecurity.ts`, `src/unencryptedRoomAuth.ts`, `tests/roomSecurityModes.test.mjs`.
  - **Partially staged modifications (`MM`):** `src/App.tsx`, `src/components/DeviceVerificationDialog.tsx`, `src/matrixChat.ts`, `src/pendingOutbox.ts`, `src/real-chat.css`, `backend/app/core/config.py`, `backend/app/main.py`, `backend/app/models.py`, `tests/clipboardImagePaste.test.mjs`, `tests/matrixMessagingReliability.test.mjs`.
  - **Untracked scratch/patch artifacts:** `p036-feature-staged.patch`, `p036-preexisting-unstaged.patch`, `p036-status.txt`.
- **Risk:** Beta builds cannot be reproduced cleanly from a tagged commit; accidental `git add`/`commit` could re-introduce removed unencrypted-room code or drop P0 fixes.
- **Remediation:** Deliberately review and split/commit the intended P0 + infrastructure changes onto a clean release branch, remove obsolete `p036-*` artifacts once archived, and confirm a clean `git status` before tagging beta.

#### P1-2: Staging vs. Production Proxy & Synapse Parity Gap
- **Affected files:** `nginx.conf`, `ops/matrix/homeserver.yaml` (vs. `ops/nginx/prod.conf`, `ops/matrix/homeserver.prod.yaml`).
- **Evidence:**
  - `ops/matrix/homeserver.yaml:13` exposes `resources: [client, federation]` (production exposes `[client]` only).
  - Root `nginx.conf` does **not** return `404` for `/_matrix/federation/` or `/_matrix/key/` (production does).
  - Root `nginx.conf:69` reflects `$sa_forwarded_proto://$http_host` in `/.well-known/matrix/client` (production hardcodes `https://sachat.me`).
- **Risk:** Staging does not faithfully mirror production's closed-federation surface; reusing root `nginx.conf` outside localhost would widen exposure.
- **Remediation:** Align staging `nginx.conf` and `ops/matrix/homeserver.yaml` with `prod.conf` / `homeserver.prod.yaml` (blocking federation/key routes and dropping the `federation` listener resource unless explicitly needed).

#### P1-3: Untested Live Recovery Variants (Passphrase & 3+ Devices)
- **Evidence:** Random recovery key restoration on a fresh device is live-verified (`4/4` messages decrypted). However, **passphrase-based recovery**, **network disconnect mid-restore**, and **3+ concurrent active devices** are currently covered only by mocked unit tests in `tests/matrixKeyBackup.test.mjs`.
- **Risk:** Beta users who opt into dual-recovery passphrases or lose connectivity mid-restore could encounter SDK timing edge cases not exercised by mocks.
- **Remediation:** Run a targeted staging pass covering (a) dual-recovery passphrase migration + fresh-device restore, (b) interrupted restore retry, and (c) cross-browser check (Firefox + Chromium/Edge).

---

### P2 — Reliability, Security Hygiene & Maintainability

#### P2-1: Monolithic Core Modules
- **Evidence:** `src/App.tsx` (**3,449 lines**), `src/matrixChat.ts` (**1,815 lines**), `src/matrixVerification.ts` (**1,738 lines**), `src/matrixKeyBackup.ts` (**1,063 lines**).
- **Risk:** High cognitive load and regression surface during rapid beta bug fixes.
- **Remediation:** Gradually extract focused hooks/services after beta tagging (do not refactor before stabilizing the release commit).

#### P2-2: Brief Backup Upload Status Lag in UI
- **Evidence:** Observed during live `task-614`: 1–2s after receiving a peer's inbound Megolm session, `EncryptionRecoveryModal` briefly showed `Backed-up keys: 1 | Local room keys: 2 | Pending upload: 0` before Rust Crypto finished uploading the second key (subsequent runs `task-623` and `task-665` settled cleanly at `2/2`).
- **Remediation:** Derive an explicit "syncing" indicator or trigger a delayed status re-poll when `localSessionCount > serverSessionCount` and `remainingToUpload === 0`.

#### P2-3: Static `Backup untrusted` Banner Coexists With Wrong-Key Error
- **Evidence:** Observed in live `task-623` and `task-665`: on a fresh device before unlocking Secret Storage, submitting an invalid recovery key renders both the static `SA Chat will not trust or replace an untrusted server backup automatically…` alert and `"Recovery key is invalid…"`.
- **Remediation:** Clarify copy on fresh devices when `secretStorageUnlocked === false` (e.g., distinguish *"locked until you enter your recovery key"* from *"signature untrusted after unlock"*).

#### P2-4: `style-src 'self' 'unsafe-inline'` in CSP
- **Affected files:** `nginx.conf:8-9`, `ops/nginx/prod.conf:12-13`, `ops/caddy/Caddyfile.staging:28`, `ops/caddy/Caddyfile.prod:39`.
- **Risk:** Reduces defense-in-depth against style-based injection (low practical risk given React's escaping and zero unsafe HTML sinks).
- **Remediation:** Evaluate removing `'unsafe-inline'` via CSS-only states/custom properties in a future hardening pass.

#### P2-5: Transient `PerSessionKeyBackupDownloader` 404 Log
- **Evidence:** Observed in `task-665` (`aLogsTail`): `[PerSessionKeyBackupDownloader] No luck requesting key backup for session ... M_UNRECOGNIZED: MatrixError: [404] Unrecognized request`. Decryption still succeeded (`4/4` messages recovered on retry).
- **Remediation:** Monitor during controlled beta; inspect the exact truncated URL in `matrix-js-sdk@45.2.0` if users report slow decryption of older messages.

#### P2-6: Mixed Dynamic/Static Import Warning & Chunk Size
- **Evidence:** Vite build reports `src/tabCoordinator.ts` is both dynamically and statically imported by `src/App.tsx`, and warns on chunks > 500 kB (`index-*.js`: `891 kB` / `276 kB` gzip; `browser-index-*.js`: `985 kB` / `276 kB` gzip).
- **Remediation:** Remove the redundant dynamic import in `App.tsx` and consider `manualChunks` splitting for `emoji-picker-react` / `matrix-js-sdk`.

#### P2-7: Skipped Windows Python/PyYAML Test
- **Evidence:** `tests/matrixSessionLifecycle.test.mjs:718` calls `t.skip('No runnable Windows Python executable with PyYAML found...')`.
- **Remediation:** Run that test in CI (Linux container with PyYAML) so Synapse entrypoint config generation is always exercised.

---

### P3 — Long-Term Architecture & Beta Operations

- **P3-1 — Privacy-preserving beta diagnostics:** No crash/telemetry service is configured (good for privacy). Add a user-triggered, redacted diagnostic JSON download (reusing `redactRecoveryDiagnostic()`) so beta testers can report issues without leaking tokens, room IDs, or recovery keys.
- **P3-2 — Scheduled backup/restore drill:** Execute and document a live restore drill using `ops/scripts/backup-sachat.ps1`, `verify-backup.ps1`, and `ops/scripts/linux/backup-and-monitor.sh` against disposable Postgres + Synapse media volumes.
- **P3-3 — Line-ending normalization (`.gitattributes`):** Add `* text=auto eol=lf` to eliminate the 29 LF→CRLF warnings printed on every `git diff --check`.
- **P3-4 — Cross-browser matrix & accessibility audit:** Run automated Playwright/Edge + Firefox checks plus keyboard/screen-reader audit of modals (`DeviceVerificationDialog`, `EncryptionRecoveryModal`, `MatrixSecuritySetupDialog`).

---

## 4. Test Coverage Summary

- **Current suite:** `node --experimental-strip-types --test tests/*.test.mjs` → **242 tests, 241 pass, 0 fail, 1 skipped** (`26.6s`).
- **Live E2EE integration tests completed:**
  - `P0-1`: Real Edge `navigator.locks.query()` concurrency & promotion.
  - `P0-2`: Real `@matrix-org/matrix-sdk-crypto-wasm@18.9.2` X25519 backup key pre-validation & `OlmMachine` preservation.
  - `P0-3`: Live two-profile device block/unblock + cross-signing locked → refresh → unlocked.
  - `P0-4`: Live logout revocation (`HTTP 401`), fresh `deviceId`, and isolated IndexedDB crypto store.
  - `BUG-001`: Live two-profile DM SAS verification (both with and without peer cross-signing).
  - **Megolm recovery:** Live bidirectional encrypted messaging → backup v1 (`count: 2`) → logout → fresh device → wrong key rejected → valid key restore → `4/4` exact original messages decrypted.
- **Notable gaps:**
  - Live passphrase-based recovery on fresh device.
  - Live network-cut/retry during `restoreKeyBackup()`.
  - Firefox & mobile Safari/iOS WebKit verification + Web Locks fallback testing.
  - Large-room timeline virtualization/performance benchmarks (e.g., 1,000+ encrypted events).
  - Automated CI execution of the skipped PyYAML entrypoint test.

---

## 5. Release Readiness Scorecard

| Dimension | Rating | Notes |
|---|---:|---|
| Security Posture | **8.5 / 10** | Zero P0s, zero prod npm vulns, zero unsafe DOM sinks, hardened prod Nginx/Caddy/Synapse. Minor staging parity & CSP polish remain. |
| E2EE Reliability | **8.5 / 10** | Live-verified across verification, blocking, locked/unlocked, logout isolation, and Megolm recovery. Passphrase & 3+ device live tests still pending. |
| Functional Completeness | **8.5 / 10** | Full Matrix DM, encrypted attachments, verification, backup, recovery, push scaffolding, and themes implemented. |
| Operational & Deployment Readiness | **6.5 / 10** | Staging Compose network conflict resolved and healthy, but dirty working tree (`AD`/`MM`), missing DR drill, and no CI/diagnostic export block a clean tag. |
| Code Maintainability | **6.0 / 10** | Clean logic and strong unit coverage, but oversized `App.tsx` (3,449 lines) and core services. |
| Test Coverage | **8.0 / 10** | 241 passing unit/contract tests + strong live Edge/Synapse E2EE matrix; lacks Firefox/WebKit and large-room perf tests. |

---

## 6. Recommended Path to Controlled Beta

1. **Clean up Git state (`P1-1`)**: Reconcile `AD` / `MM` entries and archive/remove `p036-*` patch files so the beta can be built from a single clean, reproducible commit.
2. **Align staging/prod config (`P1-2`)**: Close federation/key routes in root `nginx.conf` (or use `ops/nginx/prod.conf`-style rules) and remove `federation` listener resource from `ops/matrix/homeserver.yaml` if closed federation is intended.
3. **Run live passphrase & retry recovery checks (`P1-3`)**: Verify dual-recovery passphrase + interrupted-restore retry on staging, plus one Firefox sanity pass.
4. **Tag & launch controlled beta**, then tackle `P2-1`–`P2-7` and `P3-1`–`P3-4` iteratively based on real beta feedback.
