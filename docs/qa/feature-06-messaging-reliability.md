# Feature 06 — Messaging and Reliability QA Report

**Classification:** PASS  
**QA Branch:** `qa/feature-by-feature-validation`  
**Baseline Commits:** `18f47a5` (F01), `85b40a6` (F02), `8c6cf2c` (F03), `4afea8f` (F04), `6814806` (F05)

---

## 1. Messaging Architecture

```text
Composer (src/App.tsx)
  └─> Validate non-empty trimmed body (1–10,000 chars), create UUID txnId
        └─> Encrypted IndexedDB Outbox (src/pendingOutbox.ts, AES-GCM-256)
              ├─ If offline: persist status='queued', render in timeline, flush on sync reconnect
              └─ If online: sendEncryptedText() (src/matrixChat.ts, single-flight per txnId)
                    └─> matrix-js-sdk + Rust Crypto (m.megolm.v1.aes-sha2 -> m.room.encrypted)
                          └─> Synapse (/rooms/{roomId}/send/m.room.encrypted/{txnId})
                                └─> Recipient /sync -> Rust Crypto Megolm decrypt -> roomMessages()
```

- **Active vs. Legacy Backend Paths:** All SA Chat messaging uses Matrix (`matrix-js-sdk` + Synapse). FastAPI `/api/v1/messages/*` and `/ws` (`backend/app/routes/messages.py`) are unused legacy paths (`MESSAGING_ENABLED=false` in staging).
- **Delivery Guarantees:**
  - `txnId` idempotency (`createTransactionId()` + `runSingleFlightTxn()` + Synapse `PUT .../send/.../{txnId}`) prevents duplicate sends on retry/reconnect.
  - Pending messages are encrypted at rest in IndexedDB (`sa-chat-pending-outbox`) using a non-extractable AES-GCM-256 `CryptoKey` — never stored as plaintext in `localStorage` or `sessionStorage`.
  - A `✓` / `event_id` confirms **homeserver acceptance**, not recipient device decryption or read receipt (which is tracked separately via `m.read`).

---

## 2. Matrix Event Semantics

| Feature | Event / Relation | Status | Evidence |
|---------|------------------|--------|----------|
| Encrypted text | `m.room.message` (`m.text`) inside `m.room.encrypted` (Megolm) | Implemented & Tested | Browser & unit tests (`PUT .../send/m.room.encrypted/<txnId>` 200) |
| Replies | `m.relates_to.m.in_reply_to` | Implemented & Tested | Browser (`F06 reply 1` quote live-updated on edit) & unit tests |
| Edits | `m.replace` (`m.new_content`) | Implemented & Tested | Browser (`F06 basic 1 (edited)` + `edited` badge) & unit tests |
| Reactions | `m.reaction` (`m.annotation`) + redact toggle | Implemented & Tested | Browser (`👍 1` chip) & unit tests |
| Redactions | `client.redactEvent()` | Implemented & Tested | Browser (`"F06 rapid C"` removed) & unit tests |
| Read receipts | `m.read` (`sendReadReceipt`) | Implemented & Tested | Browser & live Synapse `POST .../receipt/m.read/...` (200) |
| Typing indicators | `m.typing` (`sendTyping`) | Implemented & Tested | Live Synapse `PUT .../typing/...` (200) |
| Scrollback pagination | `paginateEventTimeline` (`/messages?dir=b`) | Implemented & Tested | Live Synapse `/messages?dir=b&limit=5` (200) & `Load earlier messages` |

---

## 3. Outbox Behavior & Failure Matrix

- **Persistence across reload:** Encrypted IndexedDB outbox restores queued/failed items per `sessionScopeKey` and clears on logout (`tests/matrixMessagingReliability.test.mjs`).
- **Network loss / 5xx / HTTP 429:** `isRetryableSendError()` classifies 408, 429, 5xx, and `ConnectionError` as retryable (`flushPendingOutbox()` retries in `createdAt` order on reconnect). Permanent 4xx (`M_FORBIDDEN`, `M_TOO_LARGE`, `M_INVALID_PARAM`) are marked non-retryable.
- **401 Token expiry during send:** `sendEncryptedFile` / `decryptRoomAttachment` and `MatrixClient` refresh-token handling recover via `refreshMatrixSession()`.
- **Duplicate prevention:** `hasConfirmedEventForTxn()` and `runSingleFlightTxn()` deduplicate confirmed timeline events and in-flight `txnId`s.

---

## 4. Browser & Live Staging Evidence

- **Sender (`qa_f02_user2` on `http://localhost:5179`):**
  - Empty, `"   "`, and `"  \n  "` rejected (send button disabled, 0 `/send/` requests).
  - Basic, 3 rapid consecutive, multiline (`Shift+Enter` / `Enter`), Unicode/emoji/non-Latin (`"F06 🌍 مرحبا नमस्ते 日本語"`), and 510-char long messages all returned HTTP 200 with unique UUID `txnId`s, chronological order, and zero duplicates across `page.reload()`.
  - Reply, edit, `👍` reaction, and redaction all succeeded (HTTP 200) with 0 console errors.
  - Mobile (`375x812`) and desktop (`1280x800`) layouts had 0 horizontal overflow.
- **Recipient (`qa_f01_basic` on `http://localhost:5179`):**
  - Confirmed `👍` reaction chip and `"F06 rapid C"` absence; prior messages encrypted before `qa_f01_basic`'s new session-only device logged in (with no server key backup) accurately displayed `DecryptionError` with recovery banner rather than failing silently.
  - Verified multiline fix on `qa_f01_basic`: `"F06 recipient ack"` (`33.5px` height) vs `"Recipient line 1\nRecipient line 2"` (`49px` height, 2 visual lines, `.bubble > span { white-space: pre-wrap; overflow-wrap: anywhere }`).

---

## 5. Defects Discovered & Fixes Implemented

1. **P2 — Multiline messages collapsed visually onto a single line:**
   - **Root cause:** `.bubble > span` lacked `white-space: pre-wrap`.
   - **Fix:** Added `.bubble > span { white-space: pre-wrap; overflow-wrap: anywhere; }` in `src/responsive.css`.
2. **P2 — `sanitizeSendErrorMessage` could leak `MatrixError: [5xx] ... (https://...)` URLs and `sendEncryptedText` lacked the 10,000-char limit:**
   - **Root cause:** `sanitizeSendErrorMessage()` fell back to raw `error.message` for 5xx/unknown errors, and `sendEncryptedText()` did not validate `1–10,000` characters like `editEncryptedText()`.
   - **Fix:** Hardened `sanitizeSendErrorMessage()` in `src/pendingOutbox.ts` (5xx, network errors, URL/MatrixError stripping) and added `1–10,000` char validation in `sendEncryptedText()` (`src/matrixChat.ts`).

---

## 6. Regression Results

- `pnpm test` (`tests/*.test.mjs`): **110/110 passed** (exit code `0`).
- `pnpm exec tsc -b`: **passed** (exit code `0`).
- `pnpm run build`: **passed** (exit code `0`).
- `backend/.venv/Scripts/python.exe -m pytest backend/tests/test_auth_and_sessions.py backend/tests/test_websocket_and_messages.py -q`: **8/8 passed** (exit code `0`).
- Live Matrix staging tests (`tests/matrixMessagingReliability.test.mjs` + Features 01–05): **31/31 passed** (exit code `0`).

---

## 7. Remaining Limitations

- Live browser testing ran via `http://localhost:5179` -> `https://localhost:9443` due to Caddy's `tls internal` self-signed CA.
- Minor pre-existing UI polish notes: on mobile (`375x812`), the `"Write an encrypted message…"` placeholder wraps onto 2 lines inside the `42px` textarea, and the top key-backup alert heading sits close to the top edge.
- Fault injection for 502/503, 429, and network loss during send was verified via unit tests (`tests/matrixMessagingReliability.test.mjs`) rather than terminating Synapse mid-send in the browser.
