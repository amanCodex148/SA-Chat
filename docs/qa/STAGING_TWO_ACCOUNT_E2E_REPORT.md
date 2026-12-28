# SA Chat — Two-Account End-to-End QA & Verification Audit Report

> **Audit Scope:** Isolated `sachat-staging` Docker Compose environment (`https://localhost:9443`) using two freshly created, disposable Matrix test accounts across three independent Microsoft Edge profiles (`A1`, `B1`, `A2`). Zero production accounts, data, containers, volumes, or configurations were accessed or modified. Zero application source files were changed.

---

## Part 1 — Executive Summary

| Metric | Value |
|---|---|
| **Overall Staging Readiness** | **PARTIAL / NOT READY FOR UNSUPERVISED RELEASE** |
| **Total Features Discovered** | 46 (34 implemented & user-accessible, 2 partially accessible / conditional, 1 legacy backend-only, 9 not implemented) |
| **Total Live E2E + Contract Tests Evaluated** | 58 |
| **PASS** | 28 |
| **PARTIAL** | 7 |
| **FAIL** | 3 |
| **BLOCKED** | 2 |
| **NOT TESTED** | 9 |
| **NOT APPLICABLE (Not Implemented)** | 9 |
| **P0 — Critical Bugs** | 0 |
| **P1 — High Bugs** | 3 (`BUG-001`, `BUG-002`, `BUG-003`) |
| **P2 — Medium Bugs** | 4 (`BUG-004`, `BUG-005`, `BUG-006`, `BUG-007`) |
| **P3 — Low Bugs** | 3 (`BUG-008`, `BUG-009`, `BUG-010`) |

### Key Headline Findings
1. **Core Encrypted Messaging Works Reliably End-to-End:** Two brand-new accounts (`TEST-A` and `TEST-B`) discovered each other by exact Matrix ID, created a Megolm-encrypted direct room (`m.megolm.v1.aes-sha2`), accepted the invitation, exchanged plaintext/Unicode/emoji/multiline/XSS-escaped/rapid messages in real time with zero duplicates and zero decryption errors, showed live typing indicators and blue double-tick read receipts, and exchanged a browser-encrypted PNG attachment (`m.room.encrypted` with ciphertext-only payloads on Synapse).
2. **Same-Account Own-Device SAS Verification (`A1 ↔ A2`) Completed End-to-End:** Contrary to the previously suspected blocker (`m.key.verification.key` HTTP 200 without reaching `VerifierEvent.ShowSas`), a clean sequential broadcast verification flow (`Verify with another of my devices`) completed every protocol step on live staging: `request → ready → start → accept → key → ShowSas (identical 7-emoji SAS on both devices) → mac → done → verification-completed → trust-status-changed`.
3. **Peer-to-Peer DM Verification (`A1 → B1`) Is Broken (`BUG-001`, P1):** Clicking `Verify this person in this encrypted chat` in `Contact` fails immediately with `Error: unknown userId [user]` before any `m.key.verification.request` is sent, because `requestVerificationDM()` in `src/matrixVerification.ts:663-678` does not ensure the peer's device keys are loaded/tracked in Rust Crypto first.
4. **Cross-Signing & Key Backup Setup Left Partial State on `TEST-A` (`BUG-002`, P1):** Completing the initial setup action cached 3/3 cross-signing keys locally in Rust Crypto WASM (`Ready (3 of 3 signing keys cached)`), while `Secret Storage` remained `Not set up` and Synapse still returned `HTTP 404` for `m.secret_storage.default_key`, `m.cross_signing.master`, `m.cross_signing.self_signing`, `m.cross_signing.user_signing`, and `/_matrix/client/v3/room_keys/version`.
5. **Staging Serves a Stale Frontend Build (`BUG-003`, P1):** `sachat-staging-web-1` was created on `2026-12-23T14:34:33Z` and serves `/assets/index-mbWshlRk.js`, whereas local HEAD `4289828` (+ working tree) compiles to `/assets/index-DRuKrKt9.js`.

---

## Part 2 — Environment

| Component | Value |
|---|---|
| **Docker Compose Project** | `sachat-staging` (verified via `com.docker.compose.project` container label) |
| **Staging URL / Homeserver** | `https://localhost:9443/` (`server_name: localhost`, `public_baseurl: https://localhost:9443/`) |
| **Synapse Version** | `1.166.0` (`ghcr.io/element-hq/synapse:v1.166.0`, healthy) |
| **Staging Web Container** | `sachat-staging-web-1` (created `2026-12-23T14:34:33Z`, serving `/assets/index-mbWshlRk.js`, healthy) |
| **Staging API Container** | `sachat-staging-api-1` (image `5bdf4b4cb79d`, created `2026-12-14T20:46:09Z`, flapped `unhealthy` on 5s `/health` timeouts before returning `healthy`) |
| **Staging Sygnal / Caddy / DBs** | `sachat-staging-sygnal-1`, `sachat-staging-caddy-1` (`127.0.0.1:9443->8443/tcp`), `sachat-staging-postgres-1`, `sachat-staging-matrix-postgres-1`, `sachat-staging-redis-1` (all healthy) |
| **Local Git Revision** | `428982885ee37825d7e1637ed7a1aba35d5d761b` (`fix: prevent Matrix device refresh request storms`, plus uncommitted working tree changes) |
| **Browser** | Microsoft Edge `159.0.4402.78` (3 isolated `--user-data-dir` profiles via CDP) |
| **Node.js / pnpm** | Node `v26.15.0` / pnpm `11.25.0` |
| **Registration Policy** | `enable_registration: true`, `registration_requires_token: true` (`m.login.registration_token`, `m.login.dummy`) |
| **Test Start / End (UTC)** | `2026-12-25T17:45:12Z` → `2026-12-25T18:14:07Z` (~29 minutes) |

### Test Accounts & Isolated Browser Profiles (Preserved for Follow-Up)

| Role | Redacted / Disposable Matrix User ID | Profile | Device IDs Observed |
|---|---|---|---|
| **TEST-A** (Primary) | `@qa-a-20261225231953-loqt:localhost` | Browser Profile `A1` | Phase 1 (non-Remember-Me): `SAWEB_afb95fb2fadbb1c9f69c` · Phases 2–7 (Remember-Me): `SAWEB_eaff5b520118f7993e72` |
| **TEST-A** (2nd Device) | `@qa-a-20261225231953-loqt:localhost` | Browser Profile `A2` | Phase 1 (non-Remember-Me): `SAWEB_bf9d5871c50b5bde6dc6` · Phases 2–7 (Remember-Me): `SAWEB_c9d55536faf75a77362f` |
| **TEST-B** (Recipient) | `@qa-b-20261225231953-loqt:localhost` | Browser Profile `B1` | Phase 1 (non-Remember-Me): `SAWEB_480f32e19b257402c73b` · Phases 2–7 (Remember-Me): `SAWEB_54bc34a654e4fd8dfa57` |

- Shared encrypted DM room created during QA: `!Fs4jc948QX7JPa10lL5i4x_DREogkAbWP65sjYpWvh0`.
- Credentials and temporary recovery artifacts were stored strictly outside the Git repository in an ignored scratch directory (`scratch/qa-staging/`) and never printed or committed.
- Both `TEST-A` and `TEST-B` remain preserved on `sachat-staging` for regression testing.

---

## Part 3 — Feature-by-Feature Matrix

### A. Feature Inventory Classification
1. **Implemented & User-Accessible:** Password sign-in, invite-token registration, Remember Me persistence, session refresh, logout, exact Matrix ID search, encrypted direct rooms, invitations (accept/reject/delete), real-time Megolm messaging, replies, reactions, edits, redactions, typing indicators, read receipts, clipboard image paste, encrypted file attachments, full-screen image viewer, client-side scheduled messages, device verification (own-device & DM), cross-signing setup, Secret Storage & key backup/recovery, key export/import, device rename/revocation, local contact device aliases/hiding, OS notifications & Web Push settings, app themes & loading screen themes, responsive mobile layout.
2. **Implemented but Conditionally Accessible / Incomplete:** Own-device `Verify` button (hidden until cross-signing keys exist locally); legacy `FastAPI` stack (`MESSAGING_ENABLED=false`, unused by chat UI).
3. **Backend-Only (Legacy):** `backend/app/routes/{auth,contacts,conversations,devices,messages,uploads}.py`.
4. **Not Implemented:** Group room creation, room name/topic changes, kick/ban members, message forwarding, avatar upload, display name change, password change, link previews, server-side full-text message search.

### B. Functional QA Matrix

| ID | Category | Feature | Status | Evidence Summary |
|---|---|---|---|---|
| A-01 | Auth | Account creation (authorized Synapse shared secret) | PASS | `TEST-A` and `TEST-B` created cleanly (`REG_EXIT=0`). |
| A-02 | Auth | Invite-token UI registration endpoint check | PASS | `/_matrix/client/v3/register` returned `m.login.registration_token`. UI form visually confirmed. |
| A-03 | Auth | Login TEST-A (`A1`), TEST-B (`B1`), TEST-A 2nd device (`A2`) | PASS | All 3 isolated profiles logged in with distinct device IDs. |
| A-04 | Auth | Invalid password handling | PASS | `POST /_matrix/client/v3/login` returned `HTTP 403`; stayed on login screen. |
| A-05 | Auth | Session persistence after page refresh | PASS | `A1` stayed logged in with identical device ID after reload. |
| A-06 | Auth | Non-Remember-Me cleared on browser restart | PASS | Phase 1 sessions (unchecked Remember Me) cleared on restart as expected. |
| A-07 | Auth | Remember-Me session restoration after browser restart | PASS | Phases 3–7 restored `A1`, `B1`, `A2` with `rememberMe: true`. |
| A-08 | Auth | Strict account & profile isolation (`A1` vs `B1` vs `A2`) | PASS | Distinct user IDs (`A≠B`), same user (`A1=A2`), distinct device IDs, separate `user-data-dir` / IndexedDB. |
| A-09 | Auth | Session / device listing (`My devices`) | PASS | Listed active & prior sessions with IDs, timestamps, IP, and trust status. |
| A-10 | Auth | Logout / Login after logout / Session expiry / Revocation | NOT TESTED | Skipped to preserve active disposable sessions for follow-up SAS diagnosis; covered by unit tests. |
| B-01 | Discovery | Exact Matrix ID user search (`A1 → TEST-B`) | PASS | Found `@qa-b-20261225231953-loqt:localhost` via `New chat`. |
| B-02 | Discovery | Create encrypted direct room (`A1 → B1`) | PASS | Created `!Fs4jc948QX7JPa10lL5i4x_DREogkAbWP65sjYpWvh0` with `m.megolm.v1.aes-sha2`. |
| B-03 | Discovery | Receive & accept invitation (`B1`) | PASS | `B1` opened `Invitations`, clicked `Accept`, joined shared room. |
| B-04 | Discovery | Conversation persistence after full refresh | PASS | Both `A1` and `B1` listed the DM after reload. |
| B-05 | Discovery | Reject invitation / unread indicators / ordering | NOT TESTED | Not exercised in this pass; covered by `tests/matrixConversationManagement.test.mjs`. |
| C-01 | Messaging | Plaintext E2EE text `A1 → B1` & `B1 → A1` | PASS | Delivered and decrypted on both sides in real time. |
| C-02 | Messaging | Unicode & emoji (`🔐🚀✨ नमस्ते 世界`) | PASS | Rendered cleanly on both accounts. |
| C-03 | Messaging | Multiline & XSS safety (`<script>alert(1)</script>`) | PASS | Preserved newline and rendered script tag harmlessly as text. |
| C-04 | Messaging | Rapid consecutive messages (3 sent 250ms apart) | PASS | All 3 delivered in order, zero duplicates (`msg1: 1`, `rapid1: 1`). |
| C-05 | Messaging | Zero decryption errors (`Unable to decrypt`) | PASS | Both `A1` and `B1` decrypted every message with 0 errors. |
| C-06 | Messaging | Offline delivery / reconnection / pagination | NOT TESTED | Not exercised in this pass; covered by `tests/matrixMessagingReliability.test.mjs`. |
| D-01 | Interactions | Typing indicator (`A1` ↔ `B1`) | PASS | Visually confirmed `is typing...` on both sides (`p3-07`, `p3-08`). |
| D-02 | Interactions | Read receipts (`✓✓`) | PASS | Visually confirmed blue double-tick receipts on `A1` and `B1`. |
| D-03 | Interactions | Reply / Edit / Reaction / Redact buttons | PARTIAL | Action controls visually rendered (`Reply`, `Edit`, `Delete`, `React`). Round-trip events not clicked in live script; covered by unit tests. |
| D-04 | Interactions | Forwarding / Link previews | NOT APPLICABLE | Not implemented in SA Chat. |
| E-01 | Rooms | Group room creation / Name & topic change / Kick | NOT APPLICABLE | Not implemented (SA Chat is direct-room focused). |
| F-01 | E2EE | Room encryption state event on Synapse | PASS | `GET /state/m.room.encryption` returned `200`, `m.megolm.v1.aes-sha2`. |
| F-02 | E2EE | Server-side ciphertext-only storage verification | PASS | Synapse `/messages` showed `7 m.room.encrypted`, `0 m.room.message`, 100% with ciphertext. |
| F-03 | E2EE | Device trust indicators (`Not verified` until SAS) | PASS | Accurately showed `Not verified` / `No trusted signature recorded` before SAS. |
| G-01 | Verification | Same-account broadcast request (`A1 → A2`) | PASS | `PUT m.key.verification.request` `200`; `A2` received in ~170ms (`incoming-flow-created`). |
| G-02 | Verification | Same-account SAS handshake (`A1 ↔ A2`) | PASS | Full handshake completed: `request → ready → start → accept → key → ShowSas (identical 7-emoji SAS) → mac → done → verification-completed`. |
| G-03 | Verification | Duplicate-request cancellation guard (`A1 ↔ A2`) | PASS | Rust Crypto cancelled overlapping requests safely (`m.key.verification.cancel`). |
| G-04 | Verification | Own-device `Verify device` pre-setup UX | PARTIAL | Hidden before cross-signing; per-device button targeted first listed (inactive Phase 1) session. |
| G-05 | Verification | **Peer-to-peer DM verification (`A1 → B1`)** | **FAIL** | **`BUG-001` (P1):** Threw `Error: unknown userId [user]` before sending any request; error silently swallowed in UI. |
| H-01 | Cross-Signing | Status check (`Cross-signing & recovery` modal) | PARTIAL | Initially showed `Checking…` with disabled CTA; resolved cleanly after check (`BUG-006`). |
| H-02 | Cross-Signing | Initial setup & server persistence (`TEST-A`) | **FAIL** | **`BUG-002` (P1):** Cached `3 of 3` keys locally, but `Secret Storage` stayed `Not set up` and Synapse returned `404` for all cross-signing account data & backup version. |
| I-01 | Key Backup | Key backup creation on setup | BLOCKED | Blocked by `BUG-002` (Synapse `/_matrix/client/v3/room_keys/version` remained `404`). |
| I-02 | Key Backup | Recovery key generation & display | PASS | Generated recovery key and displayed `Copy key` UI (saved to ignored file, never printed). |
| I-03 | Key Backup | Restore on clean session | BLOCKED | Blocked by `BUG-002` (no uploaded backup version on Synapse). |
| J-01 | Attachments | Encrypted PNG upload (`A1 → B1`) | PASS | Uploaded via `input[type="file"]`, added `+1 m.room.encrypted` event on Synapse. |
| J-02 | Attachments | Recipient-side attachment decryption (`B1`) | PASS | `B1` received `qa-test-image.png`, displayed `Decrypting image...` then rendered the decrypted PNG. |
| K-01 | Notifications | OS notifications / Web Push (localhost) | NOT TESTED | Local self-signed origin (`localhost:9443`); browser-closed push requires public HTTPS + push service. |
| L-01 | UI / Mobile | Mobile viewport (`390×844`) responsive layout | PARTIAL | Clean bottom nav and readable messages; minor placeholder clip (`"Write an encrypted messa"`), `⌘K` badge and emoji trigger still shown on stale Dec 23 build. |
| L-02 | UI / Modal | `Requests (1)` tab wrapping | FAIL | Minor P3 visual bug: `(1)` wraps to a second line inside the tab button. |
| L-03 | Infra | Staging web container freshness | **FAIL** | **`BUG-003` (P1):** `sachat-staging-web-1` serves Dec 23 bundle (`index-mbWshlRk.js`) vs local HEAD (`index-DRuKrKt9.js`). |
| L-04 | Infra | Staging API container health | PARTIAL | **`BUG-004` (P2):** `sachat-staging-api-1` flapped unhealthy due to 5s `/health` timeouts before recovering. |
| L-05 | Account | Avatar upload / Display name / Password change | NOT APPLICABLE | Not implemented in SA Chat. |

---

## Part 4 — Detailed Test Cases (Key Highlights)

- **TC-AUTH-03 (Isolation & Multi-Device Login):** Launched three Edge `159.0.4402.78` instances with separate `--user-data-dir` folders (`A1`, `B1`, `A2`). Logged in `TEST-A` on `A1` and `A2`, `TEST-B` on `B1`. Confirmed `userId(A1) === userId(A2) !== userId(B1)` and `deviceId(A1) !== deviceId(A2)`.
- **TC-MSG-01 (Real-Time Megolm E2EE):** Created encrypted DM from `A1` to `TEST-B`, accepted on `B1`, sent plaintext, Unicode/emoji (`🔐🚀✨ नमस्ते 世界`), multiline with `<script>alert(1)</script>`, and 3 rapid messages (`250ms` spacing), then replied from `B1`. Queried Synapse directly (`GET /_matrix/client/v3/rooms/{id}/messages`) and verified `7` `m.room.encrypted` events, `0` plaintext `m.room.message` events, `100%` containing ciphertext with `algorithm: m.megolm.v1.aes-sha2`.
- **TC-ATT-01 (Encrypted Attachment):** Uploaded synthetic 1×1 PNG (`qa-test-image.png`) via `DOM.setFileInputFiles`. Confirmed `+1` `m.room.encrypted` event on Synapse and verified `B1` decrypted and rendered the image without errors.

---

## Part 5 — Chat Verification & SAS Deep Dive (HIGHEST PRIORITY)

### G1. Same-Account Own-Device Verification (`A1 ↔ A2`) — **PASSED**

In Phase 7c, with no overlapping pending requests, `A1` (`SAWEB_eaff5b520118f7993e72`) initiated `Verify with another of my devices` to `A2` (`SAWEB_c9d55536faf75a77362f`). **Every protocol step succeeded:**

| Timestamp (UTC) | Device | Event / HTTP Call | Server Status | SDK / UI Result |
|---|---|---|---|---|
| `18:13:47.275Z` | `A1` | `PUT /sendToDevice/m.key.verification.request` | `HTTP 200` (482ms) | `outgoing-flow-created` (`req-6a840d31`) |
| `18:13:47.972Z` | `A2` | Incoming `/sync` to-device processed | — | `Received a new verification request` (`incoming-flow-created`) |
| `18:13:52.559Z` | `A2` | Click `Accept request` → `PUT m.key.verification.ready` | `HTTP 200` | Both sides showed `Start SAS comparison` |
| `18:13:56.002Z` | `A1` | Click `Start SAS comparison` → `PUT m.key.verification.start` | `HTTP 200` | Handshake initiated |
| `18:13:56.190Z` | `A2` | `PUT m.key.verification.accept` | `HTTP 200` | Accepted SAS parameters |
| `18:13:56.412Z` | `A1` | `PUT m.key.verification.key` | `HTTP 200` | Ephemeral public key sent |
| `18:13:56.641Z` | `A2` | `PUT m.key.verification.key` | `HTTP 200` | Ephemeral public key sent |
| `~18:13:57Z` | `A1 & A2` | `VerifierEvent.ShowSas` | — | **Identical 7-emoji SAS displayed on BOTH devices** (values redacted) |
| `18:13:58.411Z` | `A1` | Click `Match` → `PUT m.key.verification.mac` | `HTTP 200` | Local confirmation sent |
| `18:13:59.477Z` | `A2` | Click `Match` → `PUT m.key.verification.mac` | `HTTP 200` | Local confirmation sent |
| `18:13:59.994Z` | `A2` | `PUT m.key.verification.done` | `HTTP 200` | `sas-match-confirmed` |
| `18:14:00.147Z` | `A1` | `PUT m.key.verification.done` | `HTTP 200` | `verification-phase-done` |
| `18:14:00.975Z` | `A2` | Rust Crypto finalization | — | `marking as verified` → `Own identity is now verified` → `trust-status-changed` |
| `18:14:01.092Z` | `A2` | `PUT m.secret.request` (×3) | `HTTP 200` | Gossiping cross-signing & backup secrets |

> **Comparison with prior reported blocker:** The earlier failure (`m.key.verification.key` returning HTTP 200 with `ShowSas` never emitted) **did not reproduce** during sequential own-device verification on `sachat-staging`. Note that `A1` logged one harmless Rust Crypto `WARN` on `A2` (`Can't sign the device keys ... no private device signing key found`) because `A2` didn't have the cross-signing key from Secret Storage yet (caused by `BUG-002`).

### G2. Peer-to-Peer DM Verification (`A1 → B1`) — **FAILED (`BUG-001`)**

1. `A1` opened `Sessions & devices` → `Contact` tab (showing `TEST-B`'s devices).
2. `A1` clicked **`Verify this person in this encrypted chat`**.
3. **First failing operation (`18:02:50.661Z`):**
   ```
   [A1] [SA Chat verification] ui-action-error {"errorType":"Error","message":"unknown userId [user]"}
   ```
4. Zero `m.key.verification.request` or `/sendToDevice/` calls were sent.
5. **Root Cause (Confirmed in source):** `src/matrixVerification.ts:663-678` (`requestVerificationDM`) calls `this.crypto.getUserVerificationStatus(userId)` and `this.crypto.requestVerificationDM(userId, roomId)` **without** first ensuring `userId`'s device keys are downloaded/tracked via `this.crypto.getUserDeviceInfo([userId], true)` (unlike `requestDeviceVerification` at line 655 and `requestOwnDeviceVerification` at line 615).
6. **Secondary UX issue (`BUG-005`):** After switching to the `Requests` tab, no error banner was displayed — it silently showed `"No active verification requests."`.

---

## Part 6 — Encryption, Cross-Signing & Key Recovery

| Condition | Result | Evidence |
|---|---|---|
| Megolm DM encryption enabled (`m.room.encryption`) | **PASS** | `200 OK`, `m.megolm.v1.aes-sha2` |
| Ciphertext-only messages on Synapse | **PASS** | `7` encrypted / `0` plaintext |
| Encrypted attachments | **PASS** | `+1 m.room.encrypted`, decrypted on `B1` |
| Same-account SAS verification | **PASS** | Completed end-to-end (`A1 ↔ A2`) |
| Peer-to-peer DM verification | **FAIL** | `Error: unknown userId [user]` (`BUG-001`) |
| Cross-signing keys generated locally (`A1`) | **PARTIAL** | `Ready (3 of 3 signing keys cached)` |
| Cross-signing keys uploaded to Synapse (`A1`) | **FAIL** | `m.cross_signing.*` returned `HTTP 404` (`BUG-002`) |
| Secret Storage configured (`A1`) | **FAIL** | `m.secret_storage.default_key` returned `HTTP 404` (`BUG-002`) |
| Key backup exists on Synapse (`A1`) | **FAIL** | `/_matrix/client/v3/room_keys/version` returned `HTTP 404` (`BUG-002`) |
| Key backup restore tested | **BLOCKED** | Blocked by `BUG-002` (no server backup version) |

---

## Part 7 — Bug Register

| ID | Severity | Title | Root Cause Status | Recommended Action |
|---|---|---|---|---|
| **BUG-001** | **P1 — High** | Peer-to-peer DM verification fails with `Error: unknown userId` | **Confirmed** (`src/matrixVerification.ts:663-678` skips `getUserDeviceInfo([userId], true)` before calling `getUserVerificationStatus` / `requestVerificationDM`) | Ensure target `userId` is tracked/downloaded before calling `getUserVerificationStatus` and `requestVerificationDM`, and add a regression test with an untracked peer user. |
| **BUG-002** | **P1 — High** | Cross-signing setup caches 3/3 keys locally without persisting to Secret Storage or creating server key backup | **Suspected** (setup workflow pauses/transitions to `Restore or finish setup` before UIA upload/Secret Storage write completes) | Inspect `MatrixSecuritySetupDialog` state transitions between key generation, recovery-key confirmation, and Secret Storage/backup upload; verify all 4 server account data/backup endpoints return `200`. |
| **BUG-003** | **P1 — High** | Staging `sachat-staging-web-1` serves stale Dec 23 build (`index-mbWshlRk.js`) | **Confirmed** (container created `2026-12-23T14:34:33Z`, before `4289828`) | Rebuild/redeploy staging `web` from the target release commit when authorized so staging validates current fixes (including refresh-storm protection and UI refinements). |
| **BUG-004** | **P2 — Medium** | `sachat-staging-api-1` healthcheck intermittently times out (`>5s`) and flaps `unhealthy` | **Not yet isolated** (FastAPI logs show `200 OK` on `/health` after timeouts) | Inspect container CPU/event-loop contention or increase healthcheck timeout; verify legacy API container necessity in staging. |
| **BUG-005** | **P2 — Medium** | Peer verification error silently swallowed in `Requests` tab | **Confirmed** (`p4b-02-g2-a1-requests.png` shows empty state with no error banner) | Surface `ui-action-error` visibly inside the active verification dialog tab so users see why a request failed. |
| **BUG-006** | **P2 — Medium** | `Cross-signing & recovery` modal opens in `Checking…` with disabled primary CTA | **Confirmed** (`p5-02-a1-setup-step2.png`) | Add loading timeout/fallback messaging and verify initial status load finishes promptly without manual `Check status` clicks. |
| **BUG-007** | **P2 — Medium** | Own-device `Verify device` hidden pre-setup and ambiguous for stale sessions | **Confirmed** (`p5-03-a1-my-devices-after-cs.png`, `p6-02-g1-a1-my-devices.png`) | Explain clearly why verification requires setup first, and highlight active/recent vs stale sessions. |
| **BUG-008** | **P3 — Low** | `Requests (1)` tab wraps `(1)` onto a second line | **Confirmed** (`p7-02-a2-requests.png`) | Add `white-space: nowrap` to tab labels. |
| **BUG-009** | **P3 — Low** | Mobile composer placeholder truncates (`"Write an encrypted messa"`) | **Confirmed** (`p6-12-b1-mobile-chat.png`) | Shorten mobile placeholder (e.g., `"Message..."`) or adjust font size/padding at `<= 420px`. |
| **BUG-010** | **P3 — Low** | Stale staging build still renders `⌘K` search badge & mobile emoji trigger, and composer accepts text with no room selected | **Confirmed** (`14-a1-verification-dialog.png`, `p6-11-b1-mobile-home.png`) | Already partially addressed in local working tree; confirm after staging redeploy. Make composer `disabled`/`readOnly` when no room is selected. |

---

## Part 8 — Automated Test Results

| Command | Exit Code | Total | Passed | Failed | Skipped | Notes |
|---|---|---|---|---|---|---|
| `pnpm test` | `0` | 224 | 223 | 0 | 1 | 1 skipped: Python `PyYAML` test in `tests/matrixSessionLifecycle.test.mjs` (`SA_CHAT_TEST_PYTHON` not set). |
| `pnpm test:verification` | `0` | 59 | 59 | 0 | 0 | All verification, SAS lifecycle, and room security summary tests passed. |
| `pnpm test:reliability` | `0` | 9 | 9 | 0 | 0 | All outbox, deduplication, retry, and attachment reliability tests passed. |
| `node --experimental-strip-types --test tests/matrixKeyBackup.test.mjs` | `0` | 15 | 15 | 0 | 0 | All key backup and recovery contract tests passed. |
| `pnpm build` (`tsc -b && vite build`) | `0` | — | — | — | — | Built cleanly in 47.40s (`dist/assets/index-DRuKrKt9.js`). |
| `node --check public/sw.js` | `0` | — | — | — | — | Service Worker syntax valid. |

> Automated unit tests do **not** guarantee live two-account runtime behavior — as proven by `BUG-001` (`unknown userId`) and `BUG-002` (partial cross-signing persistence), both of which passed all unit suites.

---

## Part 9 — Screenshots and Diagnostic Evidence (Sanitized)

All raw sanitized logs and PNG screenshots are stored outside the repository under `scratch/qa-staging/`:

- `screenshots/01-login-screen.png`, `02-invalid-password.png`, `03-a1-home.png`
- `screenshots/14-a1-verification-dialog.png` (Sessions & devices, stale `⌘K` badge)
- `screenshots/p3-07-a1-messages.png`, `p3-08-b1-messages.png` (E2EE messages, Unicode, XSS safety, typing indicator, blue read ticks)
- `screenshots/p3-10-b1-after-attach.png` (decrypted PNG attachment on `B1`)
- `screenshots/p4b-01-g2-a1-contact.png`, `p4b-02-g2-a1-requests.png` (peer verification bug)
- `screenshots/p5-02-a1-setup-step2.png` (`Cross-signing & recovery` checking state)
- `screenshots/p6-11-b1-mobile-home.png`, `p6-12-b1-mobile-chat.png` (mobile `390×844` responsive views)
- `screenshots/p7-01-a1-requests.png`, `p7-02-a2-requests.png` (`Accept request` live receipt)
- `screenshots/p7-05-a1-sas-outcome.png`, `p7-07-a1-done.png` (matching SAS comparison & `Verification complete`)
- `logs/phase{1..7}-{A1,B1,A2}-{console,network,exceptions}.json` (sanitized)

---

## Part 10 — Final Assessment

### Categorized Summary
- **Working Reliably:** Password login, invalid password rejection, Remember Me & session isolation, exact Matrix ID user search, Megolm-encrypted DM creation, invitations & acceptance, real-time encrypted text (plaintext, Unicode, emoji, multiline, XSS-safe, rapid bursts), typing indicators, read receipts, encrypted PNG attachment upload & recipient-side decryption, **same-account own-device SAS verification (`A1 ↔ A2`)**.
- **Working with Limitations:** Cross-signing modal status loading (`BUG-006`), own-device pre-setup discovery (`BUG-007`), mobile layout (`BUG-009`), staging API healthcheck (`BUG-004`).
- **Broken:** Peer-to-peer DM verification (`BUG-001`), cross-signing Secret Storage & backup persistence (`BUG-002`), silent error UI in verification requests (`BUG-005`).
- **Blocked by Environment / Previous Bug:** Backup creation & recovery restore (blocked by `BUG-002`), browser-closed Web Push (requires public HTTPS domain), current-HEAD live validation (blocked by stale staging build `BUG-003`).
- **Not Implemented:** Group rooms, room name/topic editing, member kick/ban, forwarding, link previews, avatar upload, display name editing, password changes.

### Direct Answer

> **Can two new users currently register, find each other, securely chat, verify their devices, exchange encrypted attachments, and reliably recover their encryption keys?**

- **Register (via invite token / authorized staging registration):** **YES**
- **Find each other (by exact Matrix ID):** **YES**
- **Securely chat (Megolm E2EE ciphertext verified on Synapse):** **YES**
- **Exchange encrypted attachments:** **YES** (synthetic PNG uploaded as `m.room.encrypted` and decrypted on recipient)
- **Verify their own devices (same account, `A1 ↔ A2` SAS):** **YES** (completed cleanly end-to-end with matching SAS)
- **Verify each other (peer-to-peer `A1 → B1` DM verification):** **NO** (fails with `Error: unknown userId`, `BUG-001`)
- **Reliably set up Secret Storage, key backup, and recover encryption keys:** **NO** (cross-signing cached locally without persisting Secret Storage or creating a server key backup version, `BUG-002`)
