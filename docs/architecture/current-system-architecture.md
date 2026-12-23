# SA Chat — Current System Architecture

**Audit Date:** 2026-12-15
**Audited HEAD:** `abde353` (`fix/default-conversation-home`)

---

## 1. High-Level Topology (Dual-Stack Reality)

SA Chat deploys **eight containerized services** behind Caddy HTTPS (`ops/caddy/`). In the current implementation, the React SPA (`src/`) communicates directly with **Matrix Synapse** (`/_matrix/*`) via Nginx reverse proxy for all active chat, auth, E2EE, and attachment workflows, while the **FastAPI Backend** (`backend/app/`) provides an independent PostgreSQL/Redis-backed API (`/api/v1/*`) whose messaging routes (`MESSAGING_ENABLED=false`) and legacy registration (`LEGACY_REGISTRATION_ENABLED=false`) are disabled by default.

```mermaid
flowchart LR
  Browser["Browser (React 19 + Matrix Rust Crypto WASM)"] -->|HTTPS :8443/:9443| Caddy["Caddy 2 (TLS + Security Headers)"]
  Caddy -->|HTTP :8080| Web["Nginx + Vite Dist (sa-chat-web)"]
  Web -->|/_matrix/* & /_synapse/*| Synapse["Matrix Synapse v1.166.0"]
  Web -->|/api/* & /ws| API["FastAPI API (sa-chat-api)"]
  Synapse --> MatrixPG[("PostgreSQL (synapse)")]
  API --> AppPG[("PostgreSQL (sa_chat)")]
  API --> Redis[("Redis 7 (Rate Limit, PoP, Pub/Sub)")]
```

---

## 2. Frontend Architecture (`src/`)

- **Application Shell (`src/App.tsx`):** Single-page coordinator managing auth session state, `MatrixTabCoordinator`, room list (`refreshRooms` without auto-selection since `abde353`), active room timeline (`messages`), outbox flushing, 15-second scheduled-message polling, and modal dialogs (`EncryptionRecoveryModal`, `MatrixSecuritySetupDialog`, `DeviceVerificationDialog`, `InvitationsView`).
- **Matrix Domain Layer:**
  - `src/matrixChat.ts`: Client lifecycle (`connectMatrix`, `startMatrixSync`, `refreshMatrixSession`), room/timeline normalization (`roomMessages`), encrypted messaging (`sendEncryptedText`, `editEncryptedText`, `redactOwnMessage`, `toggleMessageReaction`), encrypted media (`sendEncryptedFile`, `decryptRoomAttachment`), and local `.json` key export/import.
  - `src/matrixSecretStorage.ts`: In-memory `MatrixSecretStorageKeyStore` (`CryptoCallbacks`), multi-key recovery unlock (`tryUnlockSecretStorageWithRecoveryKey`), PBKDF2 passphrase derivation/unlock, and dual-recovery migration.
  - `src/matrixSecuritySetup.ts`: Independent status inspection (`MatrixSecuritySetup.getStatus`) and identity-preserving bootstrap.
  - `src/matrixKeyBackup.ts`: Event-driven `MatrixKeyBackupService` state machine with `statusGeneration` stale-response guard, `mapRecoveryError()`, `setupAndUploadHistoricalBackup()`, `restoreWithRecoveryKey()` (Secret Storage + direct backup key fallback), and `restoreWithPassphrase()`.
  - `src/matrixVerification.ts` & `src/matrixDevices.ts` & `src/matrixUia.ts`: `m.sas.v1` verification, UIA password-challenged device rename/revocation, and `src/contactDevicePreferences.ts` for local-only contact device aliases/hiding.
  - `src/matrixInvitations.ts`: Pending invitation derivation, server-confirmed accept/reject/delete, and empty-room leave+forget.
- **Browser Persistence & Coordination:**
  - `src/tabCoordinator.ts`: Web Locks + `BroadcastChannel` + `localStorage` lease fallback for single-leader `MatrixClient` ownership and token-refresh serialization.
  - `src/pendingOutbox.ts` & `src/scheduledMessages.ts`: AES-GCM encrypted IndexedDB stores (`sa-chat-pending-outbox`, `sa-chat-scheduled-messages`).
- **UI & Visual System:**
  - `src/components/liquid-glass/`: WebGL2 refraction engine (`engine.ts`, `dom-snapshot.ts`, `glass-layer.tsx`) with CSS fallback; `src/components/AnchoredEmojiPicker.tsx` wrapping `emoji-picker-react`; AMOLED theme (`src/amoled.css`); custom fonts (`SF-Compact-Rounded-Thin.otf`, `iOS18.4.ttf`).

---

## 3. Backend Architecture (`backend/app/`)

- **Entrypoint & Middleware (`app/main.py`):**
  - `RequestHardeningMiddleware`: Enforces `max_json_body_bytes` (except `/api/v1/files`), normalizes `X-Request-ID`, sets `nosniff`/`DENY`/`no-referrer`/`no-store` headers, and logs `http_request` to `sa_chat.access`.
  - `CORSMiddleware`: Explicit origin allowlist, `allow_credentials=True`, methods `GET, POST, DELETE`.
  - Health endpoints: `GET /health` (DB `SELECT 1`), `GET /health/ready` (Postgres + Redis `PING` + writable upload directory).
- **Security & Auth (`app/security.py`, `app/dependencies.py`, `app/routes/auth.py`):**
  - Argon2id password hashing (`pwdlib`), JWT access tokens bound to `user.token_version`, `RefreshSession.family_id`, and `device_id`.
  - Refresh-token rotation under `SELECT ... FOR UPDATE` with replay detection that revokes all user sessions and increments `token_version`.
  - Session metadata endpoints: `GET /api/v1/auth/sessions`, `POST /api/v1/auth/sessions/revoke-others`, `DELETE /api/v1/auth/sessions/{session_id}`.
- **Redis Rate Limiting & Pub/Sub (`app/rate_limit.py`, `app/routes/devices.py`, `app/routes/messages.py`):**
  - Fail-closed fixed-window rate limiter (`sa:rl:{scope}:{sha256[:24]}`).
  - Ed25519 device PoP challenges (`sa:devpop:{user_id}:{challenge_id}`, `GETDEL`).
  - WebSocket `/api/v1/ws` subscribing to Redis Pub/Sub channel `user:{user_id}` with shielded cleanup (`anyio.CancelScope(shield=True)`).
- **PostgreSQL & Alembic (`app/models.py`, `migrations/versions/`):**
  - Tables: `users`, `refresh_sessions`, `devices`, `stored_files`, `conversations`, `conversation_members`, `message_envelopes` (migrations `0001` through `0004`).

---

## 4. Core Lifecycles

### Authentication & Session Persistence
```mermaid
sequenceDiagram
  participant UI as AuthScreen (App.tsx)
  participant Tab as MatrixTabCoordinator
  participant Synapse as Matrix Synapse
  UI->>Tab: resolveLoginDeviceId(userId)
  UI->>Synapse: POST /_matrix/client/v3/login (refresh_token: true)
  Synapse-->>UI: access_token, refresh_token, device_id
  UI->>Tab: save sessionStorage (+ localStorage if Remember Me)
  UI->>Synapse: connectMatrix() -> initRustCrypto() -> startClient()
  Synapse-->>UI: sync PREPARED -> refreshRooms() (activeId stays '')
```

### Encrypted Message & Outbox Lifecycle
```mermaid
flowchart TD
  Compose["User submits text"] --> Txn["createTransactionId()"]
  Txn --> Echo["Matrix local echo + savePendingOutboxMessage (AES-GCM IDB)"]
  Echo --> Send["client.sendEvent (m.room.encrypted via Rust Crypto Megolm)"]
  Send -->|200 OK| Confirmed["hasConfirmedEventForTxn -> removePendingOutboxMessage"]
  Send -->|Network/5xx| Retry["isRetryableSendError -> mark failed; auto-flush on reconnect"]
  Send -->|User cancels| Cancel["cancelPendingOrUpload -> remove from IDB"]
```

### Encrypted Attachment Lifecycle
```mermaid
flowchart LR
  File["Selected File (<=100MB)"] --> Enc["matrix-encrypt-attachment (AES-CTR + SHA-256)"]
  Enc --> Up["client.uploadContent (AbortController, 60s timeout, 401 refresh retry)"]
  Up --> Ev["Send m.image/m.video/m.audio/m.file with file.url & hashes.sha256"]
  Ev --> Dl["Recipient fetch /_matrix/client/v1/media/download/... (Bearer)"]
  Dl --> Dec["decryptAttachment (verifies SHA-256) -> Blob URL preview"]
```

### Key Backup & Dual Recovery Lifecycle
```mermaid
flowchart TD
  Open["Open EncryptionRecoveryModal"] --> Refresh["onRefreshBackup() -> getKeyBackupInfo + isKeyBackupTrusted + isStored(m.megolm_backup.v1)"]
  Refresh --> Choice{"Recovery Method"}
  Choice -->|Recovery Key| TrySS["tryUnlockSecretStorageWithRecoveryKey (default & non-default keys)"]
  TrySS -->|Matched & m.megolm_backup.v1 decrypts| LoadSS["loadSessionBackupPrivateKeyFromSecretStorage()"]
  TrySS -->|m.megolm_backup.v1 missing or wrong SS key| Direct["decodeRecoveryKey -> storeSessionBackupPrivateKey -> isKeyBackupTrusted"]
  Direct -->|matchesDecryptionKey| Heal["healBackupSecretInStorage (best-effort)"]
  Choice -->|Passphrase| TryPass["findPassphraseSecretStorageKey -> PBKDF2 unlockSecretStorageWithPassphrase"]
  TryPass -->|m.megolm_backup.v1 decrypts| LoadSS
  TryPass -->|Missing secret & auth_data salt| FallbackPass["crypto.restoreKeyBackupWithPassphrase()"]
  LoadSS --> Restore["crypto.restoreKeyBackup() -> room.decryptAllEvents()"]
  Heal --> Restore
  FallbackPass --> Restore
```
