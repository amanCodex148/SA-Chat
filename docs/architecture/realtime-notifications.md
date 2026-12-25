# SA Chat — Real-Time Activity, Typing Indicators & Notifications Architecture

**Date:** 2026-12-15
**Branch:** `qa/feature-by-feature-validation`

---

## 1. Event Flow & Matrix-First Transport
All real-time activity, typing indicators, unread counts, and notifications are driven directly by **Matrix Synapse `/sync`** events inside the active leader tab (`MatrixTabCoordinator`), with no parallel WebSocket or FastAPI messaging transport:

```mermaid
flowchart TD
  Sync["Synapse /sync (Leader Tab)"] --> TypingEv["m.typing (RoomMember.typing)"]
  Sync --> TimelineEv["Room.timeline / MatrixEventEvent.Decrypted"]
  TypingEv --> Upsert["upsertTypingParticipant + 18s TTL"]
  Upsert --> UI_Typing["Typing Indicator (1 / 2 / 3+ people)"]
  TimelineEv --> Unread["computeRoomUnreadCount (m.read reconciled)"]
  Unread --> Badges["Sidebar Unread Badges (99+ cap)"]
  Unread --> TabSync["BroadcastChannel -> Standby Tabs"]
  TimelineEv --> Classify["classifyMatrixNotificationEvent"]
  Classify --> Dedupe["NotificationDeduplicator (eventId)"]
  Dedupe --> MuteCheck{"Muted or Active+Visible?"}
  MuteCheck -->|No| InApp["Interactive Activity Toast + Sound + Desktop Alert"]
  InApp --> TabSync
```

---

## 2. Typing Lifecycle
- **Outbound (`src/App.tsx` `updateDraft` / `stopTyping`):**
  - Only the `leader` tab sends `client.sendTyping(...)` when `typingEnabled && syncStatus === 'connected'`.
  - Debounced with `TYPING_DEBOUNCE_MS` (`4,000ms`), auto-stopped after `TYPING_IDLE_STOP_MS` (`5,000ms`) of inactivity, and explicitly cleared (`sendTyping(roomId, false, 0)`) on empty composer, room switch, leave room, or sign out.
- **Inbound (`src/matrixNotifications.ts`):**
  - `upsertTypingParticipant()` excludes the current user, tracks multiple concurrent typers per room with `TYPING_EXPIRY_MS` (`18,000ms`), and `pruneExpiredTypers()` runs every 2s.
  - `formatTypingSummary()` formats: `Alex is typing…`, `Alex and Sam are typing…`, `3 people are typing…`.

---

## 3. Notification Classification & Privacy Model
- **`classifyMatrixNotificationEvent()` (`src/matrixNotifications.ts`):**
  - Ignores own events, `m.typing`, `m.receipt`, and undecrypted/failed `m.room.encrypted` events (never leaks ciphertext).
  - Classifies: plain text, emoji-only (`Alex sent an emoji 😊`), `m.image`, `m.video`, `m.audio`, `m.file` (`PDF`, `document`, or generic attachment), replies (`m.in_reply_to`), edits (`m.replace`), reactions (`m.reaction`), and redactions (`m.room.redaction` dismisses matching toast).
- **Privacy Default:**
  - `NotificationPreferences` are stored per-account in `localStorage` (`sa-chat.notification-prefs.<userId>`), never storing message plaintext or cryptographic keys.
  - `showMessagePreview` defaults to **`false`**: desktop `Notification` alerts display generic text (`New encrypted message from Alex`, `Alex sent an image`) unless the user explicitly enables desktop previews.
- **Browser Permission Behavior:**
  - `Notification.requestPermission()` is invoked **only** when the user explicitly toggles Desktop Notifications on.
  - If permission is `denied` or `unsupported`, the toggle is disabled and an explanation is shown without re-prompting.

---

## 4. Unread Counts & Multi-Tab Deduplication
- **`computeRoomUnreadCount()`:** Counts incoming non-redacted, non-edit message events newer than `room.getEventReadUpTo(currentUserId)` (falling back to `getUnreadNotificationCount('total')` if outside loaded window). Returns `0` when the user is actively viewing the room.
- **`formatUnreadBadge()`:** Caps display at `99+` while preserving exact counts internally.
- **`MatrixTabCoordinator` (`src/tabCoordinator.ts`):** Only the `leader` tab processes Matrix `/sync`, sends `sendTyping`, triggers desktop `Notification`/sound, and broadcasts `unread-updated` and `activity-notification` to `standby` tabs via `BroadcastChannel`.

---

## 5. Background Push Investigation & Limitations (`ops/matrix/homeserver.yaml`)
- **Current Synapse Configuration:** `ops/matrix/homeserver.yaml` does not configure a push gateway (`push`), and the frontend does not register a Service Worker (`sw.js`) or Web Push VAPID pusher (`/_matrix/client/v3/pushers/set`).
- **Behavior by App State:**
  - **Open / Unfocused:** In-app toast + optional desktop `Notification` + optional Web Audio chime while `/sync` is active.
  - **Minimized / Backgrounded:** Works only while the browser keeps the tab's `/sync` loop active; stops if the OS/browser suspends the tab.
  - **Browser Completely Closed:** **Not supported** in this release. Implementing closed-browser push requires deploying a Matrix Push Gateway (e.g. Sygnal), adding a Service Worker with Web Push VAPID subscription, and registering `http` pushers on Synapse.
