# SA Chat — Notification & End-to-End Verification Root-Cause Audit

**Priority:** P0 / Critical Reliability

**Branch:** `qa/feature-by-feature-validation`

**Matrix SDK:** `matrix-js-sdk@45.2.0` (Rust Crypto WASM)

**Scope:** Real-time notifications, unread-state synchronization, Web Push / Service Worker lifecycle, Matrix device verification, SAS authentication, and cross-device verification lifecycle.

---

## 1. Executive Summary

Two major reliability problems were investigated directly in the SA Chat source code and the installed `matrix-js-sdk@45.2.0` runtime:

1. **Issue A — Real-time notification reliability (stale/replayed notifications after refresh, duplicates, and delayed delivery):**
   The notification pipeline relies purely on in-memory deduplication (`NotificationDeduplicator` in `src/matrixNotifications.ts` and `seenEventIds` in `public/sw.js`), ignores timeline direction/live flags (`toStartOfTimeline` / `data.liveEvent`), attaches `Decrypted` listeners to **all historical events** already in the timeline during initialization, and never checks whether an incoming/decrypted event is already covered by the user's Matrix read receipt (`room.getEventReadUpTo`). After a page refresh or service worker restart, historical or already-read encrypted messages finishing decryption trigger replayed notifications.

2. **Issue B — Matrix device verification and SAS authentication (stuck flows, listener lifecycle, and transaction wrapper drift):**
   Inspection of `src/matrixVerification.ts` alongside `node_modules/matrix-js-sdk/lib/rust-crypto/verification.js` confirms several state-machine defects: terminal wrapper updates are blocked while `existing.verifierRunning` is true (preventing transitions to `Done`/`Cancelled` on newer SDK wrappers), verifier listeners are not detached when a flow reaches a terminal state (only on `dismiss()`/`dispose()`), `syncActiveFlows()` unconditionally triggers React snapshot publishes every second even when unchanged, and `SA_CHAT_RESOLVE_PUSH_EVENT` / verification diagnostics lack full phase/lifecycle visibility. Meanwhile, the previously observed two-device symptom (`sendToDevice` HTTP 200 without Device B emitting `ShowSas`) can be caused by missing/stale to-device sync processing or blocked Rust Crypto WASM state transitions — that specific symptom requires real two-device runtime confirmation and is classified as a *suspected external/runtime factor* rather than a proven local defect.

---

## 2. Architecture Map

### 2.1 Notification & Unread Pipeline

```text
Matrix Homeserver (/sync & Web Push -> Sygnal)
  ├── Foreground /sync path:
  │     startMatrixSync (src/matrixChat.ts)
  │       -> RoomEvent.Timeline / MatrixEventEvent.Decrypted (src/App.tsx)
  │       -> attachEventLifecycle / roomTimelineListener
  │       -> updateRoom -> recomputeUnreadCounts (computeRoomUnreadCount)
  │       -> dispatchIncomingActivity
  │            -> classifyMatrixNotificationEvent (src/matrixNotifications.ts)
  │            -> NotificationDeduplicator (IN-MEMORY ONLY)
  │            -> dispatchOsNotification -> SW message SA_CHAT_SHOW_NOTIFICATION
  │                 -> public/sw.js showNotification (seenEventIds IN-MEMORY ONLY)
  │
  └── Background Web Push path:
        Sygnal (/ _matrix/push/v1/notify, format: event_id_only)
          -> public/sw.js 'push' handler
          -> askOpenClientsToResolvePush (SA_CHAT_RESOLVE_PUSH_EVENT)
          -> App.tsx onSwMessage resolves event & returns title/body or suppress
          -> public/sw.js showNotification
```

### 2.2 Device Verification & SAS Pipeline

```text
Matrix Client (Rust Crypto WASM, matrix-js-sdk@45.2.0)
  -> CryptoEvent.VerificationRequestReceived
  -> MatrixVerificationService (src/matrixVerification.ts)
       -> trackRequest / dedupeIds (roomId|otherUserId|transactionId)
       -> request.on(VerificationRequestEvent.Change)
       -> acceptRequest() -> request.accept()
       -> startSas() -> request.startVerification('m.sas.v1')
       -> startVerifier() -> attaches ShowSas / Cancel / ShowReciprocateQr
            -> verifier.verify() -> sends accept/start, awaits completionDeferred
       -> confirmSas() -> optional Secret Storage unlock -> callbacks.confirm()
       -> mismatchSas() -> callbacks.mismatch()
       -> cancel() -> verifier.cancel() / request.cancel()
       -> DeviceVerificationDialog.tsx renders VerificationSnapshot
```

---

## 3. Root-Cause Analysis

### Issue A: Real-Time Notification Reliability

| ID | File & Function | Current Behaviour | Identified Defect | Reproduction | Evidence | Severity | Recommended Correction |
|---|---|---|---|---|---|---|---|
| A-1 | `src/matrixNotifications.ts` (`NotificationDeduplicator`) | Stores seen `eventId`s only in an in-memory `Set<string>` (`maxEntries = 500`). | **Confirmed:** Deduplication is completely lost on every page refresh, tab reload, or client restart. | Receive or read message, refresh page, observe replayed notification when event decrypts or syncs. | `NotificationDeduplicator` constructor has no storage backing. | **P0** | Add persistent, bounded, account-scoped deduplication store (`localStorage` / pluggable `StorageLike`) with TTL + max-entry pruning and migration-safe API. |
| A-2 | `src/App.tsx` (`attachRoomTimeline`, `attachEventLifecycle`, `dispatchIncomingActivity`) | `attachEventLifecycle` attaches `MatrixEvents.Decrypted` to **every** existing event in `room.getLiveTimeline().getEvents()`. When decryption finishes after `initialSyncDoneRef.current = true`, it calls `dispatchIncomingActivity(event, room)`. | **Confirmed:** Historical/already-read encrypted events that finish decrypting after initial sync trigger new-message notifications after page refresh. | Refresh page with encrypted rooms; old messages decrypt after initial sync completes. | Lines 1277–1284 of `src/App.tsx`. | **P0** | Track pre-existing timeline event IDs before live sync and mark them as non-notifiable; never call `dispatchIncomingActivity` for events already present prior to live sync or older than the user's read receipt. |
| A-3 | `src/App.tsx` (`roomTimelineListener`) | Signature is `(event, room)`. Ignores `toStartOfTimeline`, `removed`, and `data?.liveEvent` arguments from `RoomEvent.Timeline`. | **Confirmed:** Backfilled, paginated, or removed timeline events are passed to `dispatchIncomingActivity`. | Scroll up to paginate history or reconnect after gap. | Lines 1285–1292 of `src/App.tsx`. | **P0** | Accept `(event, room, toStartOfTimeline, removed, data)` and skip `dispatchIncomingActivity` when `toStartOfTimeline === true`, `removed === true`, or `data?.liveEvent === false`. |
| A-4 | `src/App.tsx` (`dispatchIncomingActivity`, `SA_CHAT_RESOLVE_PUSH_EVENT`) | Neither path checks whether `event` is already read using `room.getEventReadUpTo(userId)` or whether it has already been acknowledged. | **Confirmed:** Already-read messages can trigger notifications if seen again on refresh, sync replay, or push arrival. | Read message on Device B or before refresh; reload Device A or receive delayed push. | Lines 520–591 and 1227–1270 of `src/App.tsx`. | **P0** | Add a pure helper `isEventAlreadyRead(room, currentUserId, eventId)` that checks timeline position against `room.getEventReadUpTo(currentUserId)` and use it in both foreground and push-resolution paths. |
| A-5 | `public/sw.js` (`seenEventIds`, `rememberSeenEventId`) | Service worker deduplication uses an in-memory `Set()`. | **Confirmed:** Browsers terminate idle service workers frequently, wiping `seenEventIds` and permitting duplicate notifications for the same push/event. | Idle SW terminates, push or `SA_CHAT_SHOW_NOTIFICATION` arrives again for same `eventId`. | Lines 3–22 of `public/sw.js`. | **P1** | Persist bounded seen event IDs in Cache API (`sa-chat-sw-state-v1`) alongside SW prefs, with fallback to in-memory set. |
| A-6 | `src/App.tsx` (`dispatchIncomingActivity`) | Never calls `coordinator?.broadcastActivityNotification(...)` even though `onActivityNotification` listener exists at line 1466. | **Confirmed:** Standby tabs never receive seen-event notifications from the leader tab. | Multi-tab session during failover or push resolution. | Line 1227–1270 vs line 1466 of `src/App.tsx`. | **P1** | Broadcast `activity-notification` from leader tab when an event is processed/notified so standby tabs immediately mark it seen. |
| A-7 | `src/App.tsx` (`SA_CHAT_RESOLVE_PUSH_EVENT`) | Returns `{ suppressed: false, title, body, silent }` instead of `suppress: false`. | **Confirmed (minor contract mismatch):** `sw.js` checks `res.suppress`, so `suppressed` is ignored. | Inspect SW message contract. | Line 581 of `src/App.tsx` vs line 127 of `public/sw.js`. | **P2** | Align response property name to `suppress: false`. |
| A-8 | `src/App.tsx` (`recomputeUnreadCounts`, `sendRoomReadReceiptIfVisible`) | Checks `document.visibilityState === 'visible'` but ignores `document.hasFocus()`. | **Confirmed:** An open room in an unfocused browser window can be auto-marked read and clear unread badges while the user is working in another app. | Put browser on second monitor, focus another app, receive message. | Lines 807 & 1221 of `src/App.tsx`. | **P1** | Reuse `isRoomActivelyFocused` consistently across unread computation and read-receipt sending. |
| A-9 | `src/App.tsx` (`attachEventLifecycle`) | Attaches `Decrypted` listener without detaching after decryption or guarding against already-decrypted non-encrypted events. | **Confirmed:** Unnecessary listeners linger on historical decrypted events for the lifetime of the room. | Long-running session with many messages. | Lines 1277–1284 of `src/App.tsx`. | **P2** | Only attach `Decrypted` listener when `event.isEncrypted?.() || event.getType?.() === 'm.room.encrypted'`, and detach once decrypted. |

### Issue B: Matrix Device Verification & SAS Authentication

| ID | File & Function | Current Behaviour | Identified Defect | Reproduction | Evidence | Severity | Recommended Correction |
|---|---|---|---|---|---|---|---|
| B-1 | `src/matrixVerification.ts` (`trackRequest`) | Only replaces an existing `VerificationRequest` wrapper when `!existing.verifierRunning`. | **Confirmed:** If a newer SDK wrapper arrives after `verifierRunning` is true and reports a terminal phase (`Done`/`Cancelled`), SA Chat keeps watching the stale wrapper. | Reconcile or replay emits updated terminal request wrapper during active SAS. | Lines 1221–1226 of `src/matrixVerification.ts`. | **P0** | Allow replacing the wrapper when `!existingTerminal && incomingTerminal` even if `verifierRunning` is true, and transition flow state cleanly to terminal. |
| B-2 | `src/matrixVerification.ts` (`onRequestChange`, `startVerifier`, `detachFlow`) | `detachFlow` is only called on `dismiss()` or `dispose()`, not when a flow finishes or is cancelled. | **Confirmed:** Verifier listeners (`ShowSas`, `Cancel`, `ShowReciprocateQr`) remain attached after completion/cancellation. | Complete or cancel multiple verification flows without dismissing them. | Lines 1280–1294, 1340–1370, 1463–1470 of `src/matrixVerification.ts`. | **P1** | Add a `detachVerifier(flow)` helper and call it on terminal states (`Done`, `Cancelled`, timeout, and `verify()` rejection). |
| B-3 | `src/matrixVerification.ts` (`syncActiveFlows`) | Unconditionally calls `this.publish()` every 1000 ms even when no flow changed. | **Confirmed:** Causes unnecessary full verification snapshot publishes and React re-renders every second while connected. | Observe snapshot updates during idle state. | Lines 1161–1170 of `src/matrixVerification.ts`. | **P2** | Publish inside `syncActiveFlows()` only when a flow actually changed (`changed === true`) or when an active flow's countdown meaningfully ticks. |
| B-4 | `src/matrixVerification.ts` (`startVerifier` / `onRequestChange`) | Does not guard `confirmSas` or `startSas` against missing/replaced inner verifier callbacks on SAS tie-breaking; `showSas` is logged but `sas-local-confirm-requested` timing vs `verification-completed` lacks duration metrics. | **Confirmed (diagnostic gap):** Harder to pinpoint where two-device SAS stalls (request -> ready -> start -> key -> ShowSas -> confirm -> mac -> done). | Real two-device SAS hang. | Lines 1300–1370 of `src/matrixVerification.ts`. | **P1** | Record safe phase timestamps and emit structured timing diagnostics (without ever logging SAS emojis/decimals, keys, or tokens). |
| B-5 | Historical 2-device blocker (`sendToDevice` HTTP 200, no `m.key.verification.key` / `ShowSas` on Device B) | Previously observed in live testing. | **Suspected runtime/external factor:** Not directly reproducible in local unit tests without two live Matrix clients and homeserver. Could stem from homeserver to-device delivery lag, stale Rust Crypto WASM state, or tie-breaking inside `RustSASVerifier.replaceInner` (lines 697–712 of `node_modules/matrix-js-sdk/lib/rust-crypto/verification.js`, where `this.callbacks === null` prevents re-emitting `ShowSas` after a tie-break). | Simultaneous `startSas()` or delayed to-device `/sync`. | Confirmed upstream behavior in `matrix-js-sdk@45.2.0` `RustSASVerifier.replaceInner`. | **P1** | Add diagnostic logging on `startVerifier`/`onRequestChange` and handle verifier replacement / recovery polling cleanly. Document live two-device verification as pending real-device test. |

---

## 4. Race-Condition Analysis

1. **Decryption vs. `initialSyncDoneRef`:** After page refresh, `initialSyncDoneRef.current` flips to `true` as soon as `/sync` returns `PREPARED`/`SYNCING`. Encrypted historical events still decrypting asynchronously emit `MatrixEvents.Decrypted` afterwards, racing straight into `dispatchIncomingActivity` with an empty in-memory deduplicator.
2. **Foreground `/sync` vs. Background Web Push:** `dispatchIncomingActivity` only calls `SA_CHAT_MARK_EVENT_SEEN` inside `.then(...)` after `dispatchOsNotification` resolves. If a push event arrives in that window (or after an SW restart), both channels can display the same notification.
3. **Focus vs. Visibility:** An unfocused window with `visibilityState === 'visible'` currently clears unread state and sends read receipts automatically, causing notifications and unread badges to vanish before the user actually reads the message.
4. **Verification tie-break & terminal wrapper drift:** When both devices start SAS simultaneously or when a newer SDK `VerificationRequest` wrapper reports `Cancelled`/`Done` while `verifierRunning === true`, SA Chat can keep referencing the stale wrapper until timeout or manual reload.

---

## 5. Existing Test Coverage

- `tests/matrixNotifications.test.mjs` — Tests classification, in-memory `NotificationDeduplicator`, unread count math, preferences, and tab broadcast. **Missing:** persistent deduplication across reload, historical/backfill filtering, already-read suppression, focus+visibility consistency.
- `tests/webPushNotifications.test.mjs` — Tests push URL validation, pusher scoping, and `public/sw.js` push/click handling. **Missing:** persistent SW deduplication across restart.
- `tests/matrixVerification.test.mjs` — Currently fails to execute under Node 26 directly due to pnpm strict module resolution (`Cannot find package 'bs58'`). **Missing:** terminal wrapper replacement while `verifierRunning === true`, verifier listener cleanup on terminal state, and no-op idle clock suppression.

---

## 6. Remediation Plan (Dependency Order)

1. **Notification core (`src/matrixNotifications.ts`):**
   - Enhance `NotificationDeduplicator` with optional persistent storage (`localStorage` / `StorageLike`), TTL pruning, and bounded size (preserving backward compatibility with existing constructor signature).
   - Add `isEventAlreadyRead(room, currentUserId, eventId)` helper.
   - Add `shouldNotifyForTimelineEvent(...)` pure guard covering `toStartOfTimeline`, `removed`, `liveEvent`, historical decryption, and read state.
2. **Service Worker (`public/sw.js`):**
   - Persist bounded `seenEventIds` in Cache API (`sa-chat-sw-state-v1`) so SW restarts do not replay notifications.
   - Clear persisted seen IDs cleanly on `SA_CHAT_CLEAR_PREFS` (logout).
3. **Application wiring (`src/App.tsx`):**
   - Use persistent account-scoped `NotificationDeduplicator`.
   - Seed pre-existing timeline event IDs as non-notifiable on initial sync so late decryption of old messages never triggers notifications.
   - Pass `(event, room, toStartOfTimeline, removed, data)` through `roomTimelineListener`.
   - Guard both `dispatchIncomingActivity` and `SA_CHAT_RESOLVE_PUSH_EVENT` with `isEventAlreadyRead`.
   - Mark event seen synchronously *before* async OS dispatch, and broadcast `activity-notification` to standby tabs.
   - Align `suppress: false` in `SA_CHAT_RESOLVE_PUSH_EVENT`.
   - Require `isRoomActivelyFocused` (visibility + focus) for unread suppression and automatic read receipts.
   - Detach `Decrypted` listener once decrypted.
4. **Verification lifecycle (`src/matrixVerification.ts`):**
   - Allow terminal incoming request wrapper updates even when `existing.verifierRunning === true`.
   - Add `detachVerifier(flow)` and invoke it on terminal transitions (`Done`, `Cancelled`, timeout, rejection).
   - Guard `syncActiveFlows()` against unconditional idle publishes while preserving active flow updates.
   - Add structured, secret-free phase timing diagnostics.
5. **Regression tests & build checks:**
   - Extend `tests/matrixNotifications.test.mjs`, `tests/webPushNotifications.test.mjs`, and `tests/matrixVerification.test.mjs`.
   - Run all runnable tests + `tsc -b && vite build`.
6. **Final verification report:**
   - Write `docs/engineering/NOTIFICATION_AND_VERIFICATION_REMEDIATION_REPORT.md`.

---

## 7. Acceptance Criteria

- **Notifications:**
  - Refreshing SA Chat never replays notifications for previously notified or already-read messages.
  - Backfilled/paginated historical events and late decryption of pre-existing events never trigger notifications.
  - Duplicate `/sync` events, repeated pushes (even after SW restart), and multi-tab sessions produce at most one notification per `eventId`.
  - Genuinely new unread messages continue to notify immediately.
  - Unread counts and read receipts respect both visibility and window focus.
- **Verification:**
  - Terminal request wrapper updates are never dropped while a verifier is running.
  - Verifier listeners are detached cleanly on completion, cancellation, or error.
  - Failed/cancelled/mismatched verification never marks a device as verified.
  - Idle timer ticks do not spam redundant snapshot publishes.
  - Production TypeScript build (`tsc -b && vite build`) passes cleanly.
