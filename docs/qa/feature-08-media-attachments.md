# Feature 08 — Media and Attachments QA Report

**Classification:** PASS  
**QA Branch:** `qa/feature-by-feature-validation`  
**Baseline Commits:** `18f47a5` (F01), `85b40a6` (F02), `8c6cf2c` (F03), `4afea8f` (F04), `6814806` (F05), `698cd69` (F06), `0f715b8` (F07)

---

## 1. Media Architecture & Data Flow

1. **Client-Side Selection & Validation (`src/App.tsx` `sendFiles()` & `src/matrixChat.ts` `validateEncryptedAttachmentFile()`):**
   - File picker `<input type="file" multiple accept="image/*,video/*,audio/*,.gif,.pdf,.txt,.json,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.zip,.rar,.7z,.csv,.odt,.ods,.odp,.rtf,.xml,.yaml,.yml,.md">`.
   - Enforces `0 < file.size <= 100 MB` (`MAX_ATTACHMENT_BYTES = 104_857_600`) and validates safe media MIME types / extensions (blocking empty files and executables/active-web types like `.exe`, `.html`, `.svg`, `.js`).
2. **Encryption & Upload (`sendEncryptedFile()` in `src/matrixChat.ts`):**
   - Encrypts plaintext bytes in memory using `matrix-encrypt-attachment` (`AES-CTR-256` + `SHA-256` ciphertext hash, Matrix `v2` encrypted-file format).
   - Uploads **only ciphertext** as `application/octet-stream` with `includeFilename: false` to `/_matrix/media/v3/upload` (no plaintext filename or MIME type sent in the media upload request; no unencrypted thumbnails generated).
   - Synapse staging config: `max_upload_size: 110M` (`/data/homeserver.yaml`).
   - Sends `m.room.message` (`m.image`, `m.video`, `m.audio`, or `m.file`) inside `m.room.encrypted` (Megolm) containing `body: file.name`, `info: { size, mimetype }`, and `file: { url: mxc://..., key, iv, hashes: { sha256 }, v: 'v2' }`.
   - `onUploaded` checkpoints `uploadedFileContent` in the encrypted IndexedDB outbox so send-failure retry does not re-upload ciphertext.
3. **Download & Decryption (`decryptRoomAttachment()` in `src/matrixChat.ts`):**
   - Validates complete `file` metadata (`url`, `key.k`, `iv`, `hashes.sha256`, `v` in `['v1', 'v2']`, `0 <= size <= 105 MB`).
   - Fetches ciphertext from `/_matrix/client/v1/media/download/...` with `Authorization: Bearer ...`, 401 refresh-token retry, 60s inactivity timeout, and streaming 105 MB cap (`MAX_ENCRYPTED_DOWNLOAD_BYTES`).
   - Verifies exact byte length (`declaredSize`) and `SHA-256` integrity via `decryptAttachment()`, creating an in-memory `blob:` URL (revoked on reset/unmount).
4. **Unused Backend Path:** FastAPI `/api/v1/files` (`backend/app/routes/uploads.py`) is unused by the Matrix frontend and remains covered by `backend/tests/test_devices_and_uploads.py`.

---

## 2. Test Matrix, Hash Verification & Security Findings

| Scenario | Result | Evidence |
|----------|--------|----------|
| Supported types (`.txt`, `.pdf`, `.png`, `.mp3`, `.mp4`, `.bin`, Unicode/spaces) | PASS | `tests/matrixMediaAttachments.test.mjs` |
| Empty file (`0` bytes) & `> 100 MB` rejection | PASS | `validateEncryptedAttachmentFile` + `sendEncryptedFile` (0 uploads) |
| Unsupported / dangerous types (`.exe`, `.html`, `.svg`, `.js`) | PASS | `validateEncryptedAttachmentFile` + `sendEncryptedFile` (0 uploads) |
| Live Synapse encrypted upload/download + SHA-256 equality | PASS | Ciphertext does not contain plaintext; decrypted SHA-256 matches original |
| Unauthenticated media download blocked | PASS | Live Synapse `/_matrix/client/v1/media/download/...` returned `401` |
| Tampered ciphertext & truncated download | PASS | Rejected with `SHA-256 mismatch` and `truncated or incomplete` |
| Corrupt/incomplete metadata & unsupported format `v99` | PASS | Rejected before network fetch |
| Wrong / malformed AES-CTR key | PASS | Malformed key rejected; wrong key never recovers plaintext |
| Upload cancel, timeout, 401 refresh retry, & no-reupload recovery | PASS | `tests/matrixMessagingReliability.test.mjs` |
| HTTP 404 / 500 / 401 download errors | PASS | `tests/matrixMediaAttachments.test.mjs` |

---

## 3. Defects Discovered & Fixes Implemented

1. **P2 — Empty (0-byte) files were not rejected before encryption/upload**
   - **Root cause:** `sendFiles()` (`src/App.tsx`) and `sendEncryptedFile()` (`src/matrixChat.ts`) checked only `file.size > 100 MB`.
   - **Fix:** Added `validateEncryptedAttachmentFile()` in `src/matrixChat.ts` rejecting `file.size <= 0` (`"Empty files cannot be sent."`) and wired it into both `sendEncryptedFile()` and `sendFiles()` (`src/App.tsx`).
2. **P2 — Unsupported/dangerous file types were only hinted via HTML `<input accept>`**
   - **Root cause:** No JS validation checked MIME types or extensions on `File` objects.
   - **Fix:** `validateEncryptedAttachmentFile()` enforces safe media MIMEs (`image/*` excluding `image/svg+xml`, `video/*`, `audio/*`) and the supported document/archive/binary extensions, rejecting `.exe`, `.html`, `.svg`, `.js`, etc. with `"Unsupported file type."`.

---

## 4. Regression Results

- `pnpm test` (`tests/*.test.mjs`): **113/113 passed** (exit code `0`).
- `pnpm exec tsc -b`: **passed** (exit code `0`).
- `pnpm run build`: **passed** (exit code `0`).
- `backend/.venv/Scripts/python.exe -m pytest backend/tests/test_devices_and_uploads.py -q`: **2/2 passed** (exit code `0`).
- Live Matrix staging media test (`SA_CHAT_STAGING_URL=http://localhost:5179 node --experimental-strip-types --test tests/matrixMediaAttachments.test.mjs`): **4/4 passed** (exit code `0`).

---

## 5. Remaining Limitations

- In the headless Edge CDP script, `DOM.setFileInputFiles` on the hidden `<input type="file">` did not complete the full multi-file UI upload/preview click-through within the timeout, and the built-in `webview_browser` runner became unresponsive on `http://localhost:5179`; end-to-end encrypted media upload, `401` auth guard, download, and `SHA-256` decryption were verified directly against live staging Synapse (`tests/matrixMediaAttachments.test.mjs`) and `matrix-js-sdk` (`tests/matrixMessagingReliability.test.mjs`).
- Drag-and-drop file upload is not implemented in `App.tsx` (attachments use the `+` / paperclip attachment menu).
