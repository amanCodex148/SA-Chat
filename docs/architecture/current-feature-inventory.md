# SA Chat — Current Feature Inventory & Master Matrix

**Audit Date:** 2026-12-15
**Audited Branch / HEAD:** `fix/default-conversation-home` (`abde353`)
**Baseline Branches:** `main` (`96479bb`), `feat/liquid-glass-ui` (`cb8d173`), `qa/local-release-readiness` (`7f83f5f`), `fix/e2ee-existing-chat-recovery` (`ff208a1`), `fix/recovery-center-runtime` (`bc77c11`)

> **Key Architectural Observation:** SA Chat currently runs **two separate communication stacks** in the same repository:
> 1. **Matrix-direct Frontend (`src/`):** Talks directly to Matrix Synapse (`/_matrix/*`) for authentication, rooms, invitations, E2EE messaging, encrypted attachments, cross-signing, Secret Storage, and key backup.
> 2. **FastAPI Backend (`backend/app/`):** Implements an independent JWT/session/Ed25519-device/encrypted-envelope/file API backed by PostgreSQL and Redis (`messaging_enabled=False`, `legacy_registration_enabled=False` by default) with **no Matrix/Synapse integration**.

---

## 1. Master Feature Matrix

Status Legend:
- `IMPLEMENTED & VERIFIED`: Implemented in source and verified against tests and/or live staging/browser checks.
- `IMPLEMENTED, NOT FULLY VERIFIED`: Implemented in source; only mocked unit tests or partial checks exist.
- `PARTIALLY IMPLEMENTED`: Core exists, but key behaviors or wiring are incomplete.
- `UI ONLY`: Rendered in UI without functional handler/backing logic.
- `BACKEND ONLY`: Implemented in FastAPI backend (`backend/app/`), not wired to the React frontend.
- `DOCUMENTATION ONLY`: Documented in `docs/`, no executable implementation.
- `NOT IMPLEMENTED`: Absent from codebase.

### A. Authentication & Session Management

| Feature | Status | Frontend | Backend | API | Tests | Verification | Limitations | Branch |
|---|---|---|---|---|---|---|---|---|
| Matrix Password Sign-In | IMPLEMENTED & VERIFIED | `src/App.tsx`, `src/matrixChat.ts` (`signInMatrix`) | N/A | Synapse `POST /_matrix/client/v3/login` | `tests/matrixSessionLifecycle.test.mjs`, Edge CDP UI | Live staging Edge login & Matrix sync verified | Login hits Synapse directly, not FastAPI `/api/v1/auth/login` | `main`+ |
| Matrix Invite-Token Registration | IMPLEMENTED, NOT FULLY VERIFIED | `src/App.tsx`, `src/matrixChat.ts` (`registerMatrix`) | N/A | Synapse `/_matrix/client/v3/register` | None (UIA flow tested in staging setup only via CLI) | Not exercised end-to-end in browser UI | Requires Synapse registration token | `main`+ |
| Remember Me & 30-Day Session Persistence | IMPLEMENTED & VERIFIED | `src/tabCoordinator.ts`, `src/matrixChat.ts` | N/A (Matrix tokens); FastAPI has separate `remember_me` | Matrix `refresh_token` | `tests/matrixSessionLifecycle.test.mjs`, Edge CDP reload/reopen | Verified persistent Edge profile reload & reopen | `refresh_token` stored in `localStorage` when Remember Me checked | `main`+ |
| Multi-Tab Session & Crypto Coordination | IMPLEMENTED, NOT FULLY VERIFIED | `src/tabCoordinator.ts` (`MatrixTabCoordinator`) | N/A | Web Locks + `BroadcastChannel` | `tests/matrixSessionLifecycle.test.mjs`, `tests/modernWebGuidance.test.mjs` | Unit-tested with mocked Web Locks/BroadcastChannel | Not stress-tested across live multi-tab browser windows | `main`+ |
| Token Refresh & 401 Session Recovery | IMPLEMENTED, NOT FULLY VERIFIED | `src/matrixChat.ts` (`refreshMatrixSession`, `recoverSessionAfterLoggedOutEvent`) | N/A | Synapse `/_matrix/client/v3/refresh` | `tests/matrixSessionLifecycle.test.mjs`, `tests/matrixMessagingReliability.test.mjs` | Mocked unit tests | Requires live token expiry test | `main`+ |
| Sign Out & Local Crypto Store Cleanup | IMPLEMENTED & VERIFIED | `src/matrixChat.ts` (`signOutMatrix`, `clearLocalSessionState`) | N/A | Synapse `/_matrix/client/v3/logout` | `tests/matrixSessionLifecycle.test.mjs` | Tested in Edge CDP & live staging | Clears IDB outbox/scheduled/crypto stores | `main`+ |
| Transport Security (HTTPS Enforcement & Dev LAN Opt-In) | IMPLEMENTED & VERIFIED | `src/transportSecurity.ts` | `Caddyfile*`, `backend/app/main.py` | N/A | `tests/transportSecurity.test.mjs` | Unit tests + prod/staging Caddy checks | Dev private-LAN HTTP mode uses `sessionStorage` flag | `main`+ |
| FastAPI JWT Auth, Refresh Rotation & Session Manager | BACKEND ONLY | N/A (not wired to `src/`) | `backend/app/routes/auth.py`, `security.py`, `dependencies.py` | `/api/v1/auth/{login,register,refresh,logout,logout-all,sessions,me,privacy}` | `test_auth_and_sessions.py`, `test_postgres_integration.py` | Backend pytest + live Postgres integration passed | Frontend authenticates to Synapse, not FastAPI | `main`+ |

### B. Conversations & Navigation

| Feature | Status | Frontend | Backend | API | Tests | Verification | Limitations | Branch |
|---|---|---|---|---|---|---|---|---|
| Default Empty-State Home Screen | IMPLEMENTED & VERIFIED | `src/App.tsx` (`refreshRooms`, `mobile-back-btn`, empty-chat) | N/A | N/A | `tests/defaultHomeState.test.mjs`, Edge CDP reload/reopen | Verified on fresh login, sync, reload, reopen | Only on `fix/default-conversation-home` (`abde353`) | `fix/default-conversation-home` |
| Conversation List & Switching | IMPLEMENTED & VERIFIED | `src/App.tsx`, `src/matrixChat.ts` (`roomTitle`) | N/A | Matrix `/sync` | `tests/roomTitle.test.mjs`, Edge CDP | Verified in Edge CDP | No per-room unread count badges | `main`+ |
| User Discovery & New Encrypted DM | IMPLEMENTED & VERIFIED | `src/App.tsx` (`findUser`, `startChat`), `src/matrixChat.ts` | N/A | Synapse `/user_directory/search`, `/profile`, `/createRoom` | Live staging scripts | Verified live room creation & invite | Exact Matrix ID match required in `searchMatrixUsers` | `main`+ |
| Sidebar Conversation Filter & In-Chat Search | IMPLEMENTED, NOT FULLY VERIFIED | `src/App.tsx` (`filter`, `chatSearch`) | N/A | Client-side filtering | None dedicated | Code inspection only | No server-side message search; `⌘ K` badge has no listener | `main`+ |
| `⌘ K` Keyboard Shortcut Badge | UI ONLY | `src/App.tsx:1842` (`<kbd>⌘ K</kbd>`) | N/A | N/A | None | Inspected `src/` — no `keydown` handler | Pressing Cmd/Ctrl+K does nothing | `main`+ |
| Invitations Lifecycle (Accept, Reject, Delete) | IMPLEMENTED, NOT FULLY VERIFIED | `src/components/InvitationsView.tsx`, `src/matrixInvitations.ts`, `src/App.tsx` | N/A | Matrix `/join`, `/leave`, `/forget` | `tests/uiRefinements.test.mjs` | Unit-tested with fake client; live invite join tested via Node | Browser UI click-through of `InvitationsView` not run | `main`+ |
| Empty Room Removal (Leave + Forget) | IMPLEMENTED, NOT FULLY VERIFIED | `src/matrixInvitations.ts`, `src/App.tsx` | N/A | Matrix `/leave`, `/forget` | `tests/uiRefinements.test.mjs` | Unit-tested with fake client | Not global room deletion (per-account only) | `main`+ |
| Read Receipts (`✓` / `✓✓`) | IMPLEMENTED, NOT FULLY VERIFIED | `src/matrixChat.ts` (`roomMessages`), `src/App.tsx` (`sendReadReceipt`) | N/A | Matrix `/receipt/m.read` | `tests/matrixMessagingReliability.test.mjs` | Unit-tested with mocked room | Sent only when `document.visibilityState === 'visible'` | `main`+ |
| Timeline Scrollback (Load Earlier Messages) | IMPLEMENTED, NOT FULLY VERIFIED | `src/App.tsx` (`loadEarlierMessages`) | N/A | Matrix `client.scrollback` | Live staging scripts (`scrollback`) | Verified via Node SDK in staging | Browser UI button not separately clicked | `main`+ |

### C. Messaging & Reliability

| Feature | Status | Frontend | Backend | API | Tests | Verification | Limitations | Branch |
|---|---|---|---|---|---|---|---|---|
| E2EE Text Messaging (Megolm) | IMPLEMENTED & VERIFIED | `src/matrixChat.ts` (`sendEncryptedText`), `src/App.tsx` | N/A | Matrix `m.room.encrypted` | `tests/matrixMessagingReliability.test.mjs`, live staging | Verified live encryption & decryption | Unencrypted rooms blocked from sending | `main`+ |
| Message Editing (`m.replace`) | IMPLEMENTED, NOT FULLY VERIFIED | `src/matrixChat.ts` (`editEncryptedText`), `src/App.tsx` | N/A | Matrix `m.replace` | `tests/matrixMessagingReliability.test.mjs` | Unit-tested in `roomMessages` | Edit send path not live-tested in browser | `main`+ |
| Message Redaction / Deletion | IMPLEMENTED, NOT FULLY VERIFIED | `src/matrixChat.ts` (`redactOwnMessage`), `src/App.tsx` | N/A | Matrix `/redact` | `tests/matrixMessagingReliability.test.mjs` | Unit-tested in `roomMessages` | Does not delete already-uploaded encrypted media blobs | `main`+ |
| Emoji Reactions (`m.annotation`) | IMPLEMENTED, NOT FULLY VERIFIED | `src/matrixChat.ts` (`toggleMessageReaction`), `src/App.tsx` | N/A | Matrix `m.reaction` | `tests/matrixMessagingReliability.test.mjs` | Unit-tested in `roomMessages` | Live reaction send not run in browser | `main`+ |
| Message Replies (`m.in_reply_to`) | IMPLEMENTED, NOT FULLY VERIFIED | `src/matrixChat.ts` (`sendEncryptedText`), `src/App.tsx` | N/A | Matrix `m.relates_to` | `tests/matrixMessagingReliability.test.mjs` | Unit-tested | No dedicated thread view (`m.thread`) | `main`+ |
| Typing Indicators (Multi-User + Expiry) | IMPLEMENTED & VERIFIED | `src/matrixNotifications.ts`, `src/App.tsx` (`updateDraft`, `stopTyping`, `attachRoomTyping`) | N/A | Matrix `/typing` | `tests/matrixNotifications.test.mjs`, Edge CDP | Verified live start/stop in Edge + unit tests | Leader-tab only; auto-expires after 18s | `qa/feature-by-feature-validation` |
| Real-Time Incoming Notifications & Desktop Privacy | IMPLEMENTED & VERIFIED | `src/matrixNotifications.ts`, `src/App.tsx` (`dispatchIncomingActivity`, `activityToast`) | N/A | Matrix `/sync`, `Notification` API | `tests/matrixNotifications.test.mjs`, Edge CDP | Verified text, emoji, image, PDF, mute, account switch in Edge | Closed-browser Web Push not implemented (no Sygnal/SW) | `qa/feature-by-feature-validation` |
| Unread Counts (`99+` Cap) & Conversation Mute | IMPLEMENTED & VERIFIED | `src/matrixNotifications.ts` (`computeRoomUnreadCount`), `src/App.tsx` | N/A | Matrix `m.read` receipts | `tests/matrixNotifications.test.mjs`, Edge CDP | Verified unread increment, clear on open, mute suppression in Edge | Counts based on live timeline + read receipts | `qa/feature-by-feature-validation` |
| Persistent Encrypted Outbox, Retry & Cancel | IMPLEMENTED, NOT FULLY VERIFIED | `src/pendingOutbox.ts`, `src/matrixChat.ts`, `src/App.tsx` | N/A | IndexedDB (`sa-chat-pending-outbox`) | `tests/matrixMessagingReliability.test.mjs` | Unit-tested with fake IDB & WebCrypto | Browser offline-reload-reconnect not run in Edge | `main`+ |
| Scheduled Messages (Local) | PARTIALLY IMPLEMENTED | `src/scheduledMessages.ts`, `src/App.tsx` (15s timer) | N/A | IndexedDB (`sa-chat-scheduled-messages`) | None dedicated | Code inspection only | Client-side only; requires browser tab open & connected | `main`+ |
| IME-Safe Composer Input | IMPLEMENTED, NOT FULLY VERIFIED | `src/composerInput.ts` (`handleComposerKeyDown`) | N/A | N/A | `tests/modernWebGuidance.test.mjs` | Unit-tested | Handles `isComposing` & `keyCode === 229` | `main`+ |
| FastAPI Encrypted Envelope Messaging & WS Pub/Sub | BACKEND ONLY | N/A | `backend/app/routes/{messages,conversations,contacts}.py` | `/api/v1/conversations*`, `/api/v1/messages/inbox`, `WS /api/v1/ws` | `test_websocket_and_messages.py`, `test_websocket_cleanup.py`, `test_redis_integration.py` | Backend pytest + live Redis Pub/Sub passed | `messaging_enabled=False` by default; no frontend consumer | `main`+ |

### D. Media & Encrypted Attachments

| Feature | Status | Frontend | Backend | API | Tests | Verification | Limitations | Branch |
|---|---|---|---|---|---|---|---|---|
| Encrypted File Upload (Images, Video, Audio, Files) | IMPLEMENTED & VERIFIED | `src/matrixChat.ts` (`sendEncryptedFile`), `matrix-encrypt-attachment` | N/A | Matrix `/_matrix/media/v3/upload` | `tests/matrixMessagingReliability.test.mjs`, live staging | Verified live encrypted upload + 401/abort unit tests | 100 MB client cap; audio/video file-only (no live recording/calls) | `main`+ |
| Encrypted Attachment Download, Decrypt & SHA-256 Check | IMPLEMENTED & VERIFIED | `src/matrixChat.ts` (`decryptRoomAttachment`) | N/A | Synapse `/_matrix/client/v1/media/download/...` | `tests/matrixMessagingReliability.test.mjs`, live staging | Verified live SHA-256 integrity after key recovery | 105 MB download cap; blob URLs held until revoke/signout | `main`+ |
| FastAPI Encrypted File Storage & Quota API | BACKEND ONLY | N/A | `backend/app/routes/uploads.py` | `/api/v1/files*` | `test_devices_and_uploads.py` | Backend pytest passed | Frontend uploads to Matrix Synapse, not `/api/v1/files` | `main`+ |

### E. Encryption, Recovery & Device Security

| Feature | Status | Frontend | Backend | API | Tests | Verification | Limitations | Branch |
|---|---|---|---|---|---|---|---|---|
| Matrix Rust Crypto WASM Initialization | IMPLEMENTED & VERIFIED | `src/matrixChat.ts` (`initRustCrypto`) | N/A | WASM + IndexedDB | Live staging + Edge CDP | Verified in live staging & Edge | Uses `cryptoDatabasePrefixFor` per user+device | `main`+ |
| Cross-Signing & Secret Storage Setup | IMPLEMENTED & VERIFIED | `src/matrixSecuritySetup.ts`, `src/components/MatrixSecuritySetupDialog.tsx` | N/A | Matrix `/keys/device_signing/upload`, account data | `tests/matrixSecuritySetup.test.mjs`, live staging | Live staging + unit tests; independent status fixed on `bc77c11` | Refuses to replace existing cross-signing identity | `fix/recovery-center-runtime` |
| Server Key Backup Setup & Historical Upload | IMPLEMENTED & VERIFIED | `src/matrixKeyBackup.ts` (`setupAndUploadHistoricalBackup`) | N/A | Matrix `/room_keys/version*`, `/room_keys/keys` | `tests/matrixKeyBackup.test.mjs`, live staging | Fixed stuck `setting_up` bug on `bc77c11` | Requires unlocked Secret Storage if key not cached | `fix/recovery-center-runtime` |
| Recovery Key Restoration (Secret Storage + Direct Backup Key) | IMPLEMENTED & VERIFIED | `src/matrixKeyBackup.ts`, `src/matrixSecretStorage.ts`, `EncryptionRecoveryModal.tsx` | N/A | Matrix `/room_keys/keys`, account data | `tests/matrixKeyBackup.test.mjs`, live staging, Edge CDP | Verified in Edge UI & live staging (incl. missing `m.megolm_backup.v1`) | On `fix/e2ee-existing-chat-recovery` + `fix/recovery-center-runtime` | `fix/recovery-center-runtime` |
| Recovery Passphrase Restoration & Dual-Recovery Migration | IMPLEMENTED & VERIFIED | `src/matrixKeyBackup.ts`, `src/matrixSecretStorage.ts`, `EncryptionRecoveryModal.tsx` | N/A | PBKDF2 `m.secret_storage.key.*` | `tests/matrixKeyBackup.test.mjs`, live staging, Edge CDP | Verified in Edge UI & live staging | If `m.megolm_backup.v1` is absent, passphrase alone cannot decrypt backup | `fix/recovery-center-runtime` |
| Encrypted `.json` Key File Export/Import | IMPLEMENTED, NOT FULLY VERIFIED | `src/matrixChat.ts`, `EncryptionRecoveryModal.tsx` | N/A | PBKDF2 (310k) + AES-GCM local file | None dedicated | Code inspection | `App.tsx:198` `keyImportInput` ref mismatch prevents re-selecting same file | `main`+ |
| SAS (`m.sas.v1`) Device & Contact Verification | IMPLEMENTED, NOT FULLY VERIFIED | `src/matrixVerification.ts`, `DeviceVerificationDialog.tsx` | N/A | Matrix to-device SAS | `tests/matrixVerification.test.mjs`, `tests/matrixDeviceAndRecovery.test.mjs` | Unit-tested with fake verifier | QR verification intentionally disabled; live 2-browser SAS not re-run here | `main`+ |
| Own-Device Rename & UIA Revocation | IMPLEMENTED, NOT FULLY VERIFIED | `src/matrixDevices.ts`, `src/matrixUia.ts`, `DeviceVerificationDialog.tsx` | N/A | Matrix `PUT/DELETE /devices/*` | `tests/contactDeviceManagement.test.mjs`, `tests/matrixDeviceAndRecovery.test.mjs` | Unit-tested with fake client | Separate from FastAPI `/api/v1/devices` | `main`+ |
| Contact Device Local Alias & Hide/Restore | IMPLEMENTED, NOT FULLY VERIFIED | `src/contactDevicePreferences.ts`, `DeviceVerificationDialog.tsx` | N/A | `localStorage` per viewer account | `tests/contactDeviceManagement.test.mjs` | Unit-tested | Local-only UI organization | `main`+ |
| FastAPI Ed25519 Device PoP API | BACKEND ONLY | N/A | `backend/app/routes/devices.py` | `/api/v1/devices*` | `test_devices_and_uploads.py` | Backend pytest passed | Not used by React frontend | `main`+ |

### F. UI, Visual System & Infrastructure

| Feature | Status | Frontend | Backend | API | Tests | Verification | Limitations | Branch |
|---|---|---|---|---|---|---|---|---|
| AMOLED Black Theme & Apple Fonts | IMPLEMENTED & VERIFIED | `src/amoled.css`, `src/typography.css`, `src/assets/fonts/*` | N/A | N/A | `ci.yml` file check, Edge CDP | Verified in Edge CDP screenshots | Font license/redistribution docs absent | `main`+ |
| WebGL2 Liquid Glass & CSS Fallback | IMPLEMENTED, NOT FULLY VERIFIED | `src/components/liquid-glass/*`, `AnchoredEmojiPicker.tsx` | N/A | N/A | `tests/uiRefinements.test.mjs` | Unit test checks wiring & fallback | MIT attribution/LICENSE file missing | `main`+ |
| Anchored Emoji Picker | IMPLEMENTED, NOT FULLY VERIFIED | `src/components/AnchoredEmojiPicker.tsx`, `src/emojiPickerPosition.ts` | N/A | N/A | `tests/uiRefinements.test.mjs` | Unit-tested positioning + CSS | Not live-clicked in Edge CDP here | `main`+ |
| Responsive Desktop / Tablet / Mobile Nav | IMPLEMENTED, NOT FULLY VERIFIED | `src/responsive.css`, `src/App.tsx` | N/A | N/A | `tests/uiRefinements.test.mjs` (CSS grid) | Desktop Edge verified; mobile prior QA | Not re-tested across viewports after `abde353` | `main`+ |
| Docker Compose (Dev / Staging / Prod), Caddy, Postgres, Redis, Synapse | IMPLEMENTED & VERIFIED | `Dockerfile`, `nginx.conf`, `ops/nginx/nginx.conf` | `backend/Dockerfile`, `entrypoint.sh`, `migrations/` | `/health`, `/health/ready`, `/_matrix/*` | `test_production_config.py`, `ci.yml`, `local-stack.ps1` | Staging & dev stacks live-verified; Compose config validated | Prod ACME & public deploy deferred (local-first) | `feat/liquid-glass-ui`+ |
| Backup & Disaster Recovery Scripts | PARTIALLY IMPLEMENTED | N/A | N/A | `ops/scripts/*.ps1`, `ops/scripts/linux/*.sh` | `test_observability_and_backup.py` (`retention-sachat.ps1`) | Retention script tested; `backup-sachat.ps1` has binary-redirect & hardcoded-name bugs | Full DB + volume restore is documentation-only | `feat/liquid-glass-ui`+ |
| Voice/Video Calls, Voice Recording, Closed-Browser Push | NOT IMPLEMENTED | N/A | N/A | N/A | N/A | Confirmed absent in `src/`, `backend/`, `homeserver.yaml` | Audio/video file upload & in-app/desktop open-tab alerts exist; closed-browser Web Push requires Sygnal + SW | N/A |
