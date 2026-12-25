# Feature 05 — Conversation Management QA Report

**Classification:** PASS  
**QA Branch:** `qa/feature-by-feature-validation`  
**Baseline Commits:** `18f47a5` (Feature 01), `85b40a6` (Feature 02), `8c6cf2c` (Feature 03), `4afea8f` (Feature 04)

---

## 1. Conversation Architecture (Matrix SDK vs. Frontend-Only)

- **Matrix SDK / Homeserver Operations:**
  - Room listing & synchronization: `client.getRooms()`, `startMatrixSync()` (`/_matrix/client/v3/sync`).
  - User discovery: `searchMatrixUsers()` -> `client.searchUserDirectory({ term, limit: 10 })` (`POST /_matrix/client/v3/user_directory/search`), filtered strictly to exact case-insensitive Matrix ID match excluding self.
  - Direct-room creation: `createEncryptedDirectRoom()` -> `client.createRoom({ is_direct: true, visibility: Private, preset: TrustedPrivateChat, initial_state: [m.room.encryption: m.megolm.v1.aes-sha2] })`, verified via `client.getStateEvent(roomId, 'm.room.encryption', '')`.
  - Invitations & room removal: `acceptMatrixInvitation()` (`joinRoom`), `rejectMatrixInvitation()` (`leave`), `removeEmptyMatrixRoom()` (`leave` + `forget`), `removeChat()` (`leave` + `forget`).
- **Frontend-Only State & Behavior:**
  - Default empty home state (`activeId = ''`, `activeRoomRef = ''`, no localStorage/sessionStorage persistence of selected room, never auto-selected by `refreshRooms()`).
  - Sidebar sorting (`getLastActiveTimestamp()`), `filter` search (`roomTitle()`), and `mobileView` (`chats` vs `chat`).

---

## 2. Functional Test Matrix

| # | Scenario | Result | Evidence |
|---|----------|--------|----------|
| 1 | Empty conversation landing screen on fresh login | PASS | `qa_f05_user3` -> `"No conversations yet"` |
| 2 | Existing conversations listed after sync | PASS | Verified on `qa_f01_basic`, `qa_f02_user2`, `qa_f05_user3` |
| 3 | Explicit conversation selection | PASS | Selecting room opens header, timeline, and composer |
| 4 | Switching between conversations | PASS | Switched cleanly between `qa_f01_basic` and `QA F02 User Two` |
| 5 | Returning to default home screen (`Back to chats`) | PASS | Verified in `tests/defaultHomeState.test.mjs` & `App.tsx` |
| 6 | Reload without automatic room selection | PASS | `page.reload()` kept both rooms in sidebar, none selected |
| 7 | User discovery by Matrix ID (`@qa_f01_basic:localhost`) | PASS | `POST /user_directory/search` (200) returned exact match |
| 8 | Invalid, whitespace, unknown & self user search | PASS | 0 `/user_directory/search` calls for `"   "`, `"not_an_mxid"`, own ID; unknown -> `"No exact Matrix ID was found..."` |
| 9 | Creating a direct conversation | PASS | `POST /createRoom` (200) with `m.megolm.v1.aes-sha2` |
| 10 | Reopening existing direct conversation (no duplicates) | PASS | 0 second `createRoom` calls; case-insensitive peer match |
| 11 | Multiple conversations with different users | PASS | `qa_f01_basic` + `QA F02 User Two` listed & switchable |
| 12 | Room list updates & membership changes | PASS | Verified in `refreshRooms` + live room creation/removal |
| 13 | Filtering conversations & filtered empty state | PASS | `"qa_f01"` filtered; `"zzz_no_match"` -> `"No matching conversations."` |
| 14 | Invitations & accepting/declining invitations | PASS | Tested in `tests/matrixConversationManagement.test.mjs` & `tests/uiRefinements.test.mjs` |
| 15 | Leaving a room (`Delete chat` -> `Leave and remove chat`) | PASS | `/leave` (200) + `/forget` (200); 0 post-leave `/typing` 403s |
| 16 | Empty-room removal (`Remove from chats`) | PASS | `/leave` (200) + `/forget` (200); toast `"Empty room removed from your chats."` |
| 17 | Room metadata & display-name fallback | PASS | Verified in `tests/roomTitle.test.mjs` & live display names |
| 18 | Account A -> Account B isolation & non-member 403 | PASS | Live Synapse returned `403` for non-member `user2` reading `user3` room |
| 19 | Mobile (`375x812`) & desktop layouts | PASS | Zero horizontal overflow |

---

## 3. Defects Discovered & Fixes Implemented

1. **P2 — Unvalidated `searchMatrixUsers()` sent `/user_directory/search` for whitespace, malformed MXIDs, and own ID**
   - **Root cause:** `searchMatrixUsers()` in `src/matrixChat.ts` only trimmed `term` without validating full Matrix ID syntax or self-ID before calling `client.searchUserDirectory()`, and `createEncryptedDirectRoom()` used case-sensitive `room.getMember(targetUserId)`.
   - **Fix:** Added full Matrix ID (`^@[^:\s]+:[^\s]+$`) and self-ID validation in `searchMatrixUsers()`, and case-insensitive peer matching in `createEncryptedDirectRoom()` (`src/matrixChat.ts`).
2. **P2 — Sidebar filter empty state showed `"No conversations yet."` when `filter` had no matches**
   - **Root cause:** `src/App.tsx` checked only `!joinedRooms.length` without distinguishing `filter.trim()`.
   - **Fix:** Updated `src/App.tsx` to display `"No matching conversations."` when `filter.trim()` is non-empty.
3. **P2 — Trailing `PUT .../typing/...` 403 Forbidden after leaving/removing a room**
   - **Root cause:** React's `activeId` `useEffect` cleanup called `client.sendTyping(roomId, false, 0)` after `leave()` removed the user from the room.
   - **Fix:** Guarded `sendTyping` cleanup in `src/App.tsx` with `client.getRoom(roomId)?.getMyMembership() === 'join'`.

---

## 4. Regression Results

- `pnpm test` (`tests/*.test.mjs`): **109/109 passed** (exit code `0`).
- `pnpm exec tsc -b`: **passed** (exit code `0`).
- `pnpm run build`: **passed** (exit code `0`).
- `backend/.venv/Scripts/python.exe -m pytest backend/tests/test_auth_and_sessions.py -q`: **6/6 passed** (exit code `0`).
- Live Matrix staging tests (`matrixConversationManagement.test.mjs`, `matrixPasswordSignIn.test.mjs`, `matrixRegistration.test.mjs`, `matrixRememberMe.test.mjs`): **21/21 passed** (exit code `0`).
- Live browser retest on rebuilt `sachat-staging-web-1`: **all passed**.

---

## 5. Remaining Limitations

- Live browser testing against `sachat-staging` ran via `http://localhost:5179` -> `https://localhost:9443` due to Caddy's `tls internal` self-signed CA.
- Invitation decline/accept UI flow in `InvitationsView` was verified via existing unit tests (`tests/uiRefinements.test.mjs`) and live Synapse API integration (`tests/matrixConversationManagement.test.mjs`), while live browser QA focused on room creation, duplicate prevention, filtering, reload, empty-room removal, and leave/forget.
