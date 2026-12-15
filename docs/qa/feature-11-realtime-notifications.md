# SA Chat — Feature 11: Real-Time Activity, Typing Indicators & Notifications QA Report

**Date:** 2026-12-15
**Branch:** `qa/feature-by-feature-validation`

---

## 1. Implemented Capabilities
- **Live Typing Indicators (`src/matrixNotifications.ts`, `src/App.tsx`):**
  - Multi-user typing tracking (`Alex is typing…`, `Alex and Sam are typing…`, `3 people are typing…`), 18s auto-expiry, own-user exclusion, debounced `sendTyping` (leader-only), and cleanup on empty input, room switch, leave, and sign out.
- **Real-Time Incoming Notifications (`src/matrixNotifications.ts`, `src/App.tsx`):**
  - Post-initial-sync classification for text, emoji-only, image, PDF, document, audio, video, generic attachment, reply, edit, reaction, and redaction.
  - Event-ID deduplication (`NotificationDeduplicator`), historical sync suppression (`initialSyncDoneRef`), active-visible room suppression, and interactive `activity-toast` with `Open` and `Dismiss`.
- **Unread Counts & Mute Controls (`src/App.tsx`, `src/device-verification.css`):**
  - Matrix read-receipt reconciled unread counts, sidebar badges (`99+` cap), clearing on explicit room open (`openRoom`), and per-conversation mute/unmute in the chat header + sidebar muted icon.
- **Notification Preferences (`src/App.tsx`):**
  - Account-scoped settings for in-app alerts, opt-in desktop notifications (explicit permission request only), Web Audio chime, desktop message preview privacy (`false` by default), and muted conversation management.
- **Multi-Tab Deduplication (`src/tabCoordinator.ts`):**
  - `broadcastUnreadCounts` and `broadcastActivityNotification` from leader to standby tabs.

---

## 2. Test Evidence

### Live Two-User Browser Acceptance (`verify_realtime_notifications_cdp.mjs` against `https://localhost:9443`)
Executed against rebuilt `sachat-staging-web` + Synapse v1.166.0 + Rust Crypto WASM (`consoleErrors=0`):
1. **Typing start & stop:** Alice sent typing start/stop via Matrix; Bob's Edge browser displayed `.typing-indicator` (`is typing…`) and cleared it on stop.
2. **Text notification + unread badge:** Alice sent encrypted text while Bob was on the default home screen -> Bob displayed `.activity-toast` (`Hey Bob, are you available?`) and unread badge `1`.
3. **Emoji-only notification:** Alice sent `😊` -> Bob displayed `sent an emoji 😊`.
4. **Encrypted image & PDF notifications:** Alice uploaded & sent encrypted `m.image` and `application/pdf` `m.file` -> Bob displayed `sent an image` and `sent a PDF` (with unread badge `4`).
5. **Open conversation clears unread count:** Bob clicked the conversation -> unread badge cleared.
6. **Mute conversation:** Bob muted the conversation, reloaded to home -> Alice sent a new message -> no `.activity-toast` appeared.
7. **Account switching:** Bob signed out and Charlie signed in -> zero leaked toasts, unread badges, or mute icons.

### Regression Suite
- `pnpm test`: **122 passed, 0 failed, 0 skipped** (including `tests/matrixNotifications.test.mjs`).
- `pnpm exec tsc -b`: **exit 0**.
- `pnpm run build`: **passed**.
- `backend\.venv\Scripts\python.exe -m pytest backend/tests`: **26 passed, 5 skipped** (host suite).
- `git diff --check`: **exit 0**.

---

## 3. Remaining Limitations
- **Closed-browser Web Push:** Not implemented (no Sygnal push gateway or Service Worker VAPID pusher).
- **2-tab live browser contention:** `MatrixTabCoordinator` leader/standby broadcast was verified by unit tests (`tests/matrixNotifications.test.mjs`), not separately with two simultaneous Edge windows.
