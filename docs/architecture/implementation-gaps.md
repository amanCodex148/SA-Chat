# SA Chat — Implementation Gaps, Technical Debt & Risk Register

**Audit Date:** 2026-12-15
**Audited HEAD:** `abde353` (`fix/default-conversation-home`)

---

## 1. Architectural Divergence (Dual-Stack Split)
- **Frontend vs. FastAPI Backend Split:** The React frontend (`src/`) authenticates, creates rooms, exchanges encrypted messages/attachments, and manages devices directly against **Matrix Synapse** (`/_matrix/*`). Meanwhile, `backend/app/` implements a complete custom JWT/PostgreSQL/Redis messaging, session-manager, Ed25519-device, and `/api/v1/files` backend (`messaging_enabled=False`, `legacy_registration_enabled=False`) that is **not called by the React frontend**.
  - **Impact:** FastAPI's `/api/v1/auth/sessions` UI and `/api/v1/devices` Ed25519 PoP endpoints have no frontend integration; conversely, frontend Remember Me relies on `localStorage` Matrix tokens rather than FastAPI's HttpOnly `sa_refresh` cookie rotation.

---

## 2. Branch Divergence (Unmerged Work Across Branches)
- `main` (`96479bb`) is behind `feat/liquid-glass-ui` (`cb8d173`, PR #1 awaiting independent approval) by 9 CI/ops/staging commits.
- `qa/local-release-readiness` (`7f83f5f`), `fix/e2ee-existing-chat-recovery` (`ff208a1`), `fix/recovery-center-runtime` (`bc77c11`), and `fix/default-conversation-home` (`abde353`) contain critical E2EE recovery fixes, cross-signing status fixes, Recovery Center state-machine/error-mapping repairs, and the default empty-state home screen that are **not yet merged into `feat/liquid-glass-ui` or `main`**.

---

## 3. UI-Only, Incomplete & Buggy Frontend Items
1. **UI-Only `⌘ K` Shortcut Badge (`src/App.tsx:1842`):** Renders `<kbd>⌘ K</kbd>` in the sidebar search box, but no `keydown` listener exists anywhere in `src/`.
2. **Duplicate `keyImportInput` Ref (`src/App.tsx:198` vs `src/components/EncryptionRecoveryModal.tsx:101`):** `App.tsx` resets `keyImportInput.current.value = ''`, while `EncryptionRecoveryModal` owns the actual `<input ref={keyImportInput}>`, preventing re-selection of the same `.json` key file after a failed import.
3. **Hardcoded Device Label (`src/App.tsx:1953, 2039`):** Calls `inferDevicePlatformLabel()` with no arguments, always displaying `'Matrix Client'` instead of a browser/platform label.
4. **Local-Only Scheduled Messages (`src/scheduledMessages.ts`, `src/App.tsx`):** Polled every 15s in the browser; messages do not send if the tab is closed.
5. **Stale Beta Warning Copy (`src/App.tsx:1872`, `src/App.tsx:2253`):** Still states `"two-device security testing is incomplete. Do not use this build for sensitive messages."`
6. **Dead Code & Unused CSS:**
   - Unused export `getDirectRooms` (`src/matrixChat.ts:599`).
   - Duplicate `roomTitle` helper in `src/App.tsx:82` and `src/matrixChat.ts:603`.
   - Unused prototype CSS classes in `src/index.css` (`.details-panel`, `.details-scrim`, `.staged-files`, `.staged-chip`, `.attach-menu`, `.emoji-menu`, `.day-divider`, `.secure-composer`, `.online-pill`).
7. **Intentional Design Exclusions / Unimplemented Features:**
   - QR code verification (`matrixVerification.ts:741-747` rejects QR, `m.sas.v1` only).
   - WebRTC voice/video calls (`m.call.*`) and in-browser audio/video recording.
   - Browser Web Notifications / Push Notifications and per-room unread message count badges.

---

## 4. Backend Bugs, Validation & Security Gaps (`backend/app/`)
1. **Pagination Bug on `GET /api/v1/messages/inbox` (`app/routes/messages.py:68-75`) & `conversation_messages` (`app/routes/conversations.py:96`):** `inbox` queries `order_by(created_at.asc()).limit(100)` without filtering `delivered_at IS NULL` or accepting a cursor—once >100 messages exist, newer messages are unreachable.
2. **Trusted Proxy Header Spoofing (`app/rate_limit.py:23-42`):** `get_client_ip` trusts `X-Forwarded-For` / `X-Real-IP` from any private or loopback peer IP, allowing IP rate-limit bypass if an untrusted internal container/LAN host reaches the API directly.
3. **Open WebSocket Not Terminated on Revocation (`app/routes/messages.py:117-278`):** `authenticate_access_token` runs only at handshake; `logout-all` or session/device revocation does not close an already-connected WebSocket.
4. **WS Timestamp Mismatch (`app/routes/messages.py:264`):** Emits `datetime.now(timezone.utc)` instead of `row.created_at`.
5. **File Delete Ordering (`app/routes/uploads.py:209-211`):** Commits `StoredFile` deletion before `path.unlink(missing_ok=True)`, risking orphan files on disk if unlink fails.
6. **Minor Schema/Rate-Limit Gaps:** `POST /api/v1/auth/privacy` uses a query param instead of JSON body and lacks rate limiting; `GET /api/v1/auth/me` and `POST /api/v1/auth/logout-all` lack rate limiting; endpoints omit Pydantic `response_model`; `Settings.jwt_algorithm` is an unconstrained `str`; `RefreshSession.last_active_at` only updates on login/refresh; `alembic.ini:4` has a default dev URL string (overridden by `migrations/env.py`).

---

## 5. Infrastructure, Legal & Operational Gaps
1. **Missing License & Attribution Files:** No `LICENSE`, `THIRD_PARTY_LICENSES`, or MIT header in `src/components/liquid-glass/*`; `ci.yml`'s `"Verify preserved fonts and Liquid Glass attribution"` step only checks file existence (`test -f`), not license text. Apple font assets (`iOS18.4.ttf`, `SF-Compact-Rounded-Thin.otf`) also lack redistribution documentation.
2. **Backup Script Issues (`ops/scripts/backup-sachat.ps1`, `verify-backup.ps1`):** `backup-sachat.ps1` uses `Start-Process -RedirectStandardOutput` for binary `pg_dump -Fc` and `tar -czf -` (contrary to `docs/operations/production-deployment.md`), hardcodes `sachat_*` container/volume names (incompatible with `sachat-staging`), and omits staging files from `config_snapshot.tar.gz`.
3. **Manual Full Disaster Recovery:** Only `sa_chat.pgdump` has an automated restore drill (`verify-backup.ps1 -RestoreDrill`, `backup-and-monitor.sh`); full Postgres + Synapse DB + volume restore is documentation-only (`docs/operations/backup-and-disaster-recovery.md`).
4. **CI Ops Script Gaps:** `ops/scripts/linux/*.sh` and PowerShell scripts are not linted (`shellcheck` / `PSScriptAnalyzer`) in CI, and the retention PowerShell test skips on Linux CI runners.
5. **Minor `.gitignore` Duplication:** Lines 8-11 and 15-19 duplicate `.env*` ignore rules.
