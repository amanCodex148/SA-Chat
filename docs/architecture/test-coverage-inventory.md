# SA Chat — Test & Verification Coverage Inventory

**Audit Date:** 2026-12-15
**Audited HEAD:** `abde353` (`fix/default-conversation-home`)

---

## 1. Latest Observed Verification Runs

| Suite / Command | Environment | Result | Notes |
|---|---|---|---|
| `pnpm test` (`node --experimental-strip-types --test tests/*.test.mjs`) | Host Node v26.15.0 | **90 passed, 0 failed, 0 skipped** | Executed on `abde353`; uses mocked/fake Matrix & IDB objects |
| `pnpm exec tsc -b` | Host TypeScript ~5.7.2 | **Exit 0** | Executed on `abde353` |
| `pnpm run build` (`tsc -b && vite build`) | Host Vite 6.4.6 | **Passed** | Executed on `abde353` (prior to adding `docs/architecture/*`) |
| `backend\.venv\Scripts\python.exe -m pytest backend/tests` | Host Python venv | **26 passed, 5 skipped** | 5 Postgres/Redis integration tests skipped when `TEST_POSTGRES_URL` / `TEST_REDIS_URL` unset |
| Live Postgres & Redis integration (`pytest tests/test_postgres_integration.py tests/test_redis_integration.py -v`) | Docker `sachat-api:latest` on `sachat_default` | **5 passed, 0 failed** | Executed against `sa_chat_test` & Redis DB 15 on `bc77c11` (backend unchanged in `abde353`) |
| Live Staging Matrix E2EE Recovery (`verify_existing_account_recovery.mjs`) | `sachat-staging` (`https://localhost:9443`, Synapse v1.166.0 + Rust Crypto WASM) | **Passed (exit 0)** | Executed on `bc77c11`; verified recovery key, passphrase, SHA-256 attachment, missing `m.megolm_backup.v1` |
| Headless Edge UI Recovery Acceptance (`ui_recovery_e2e_cdp.mjs`) | Rebuilt `sachat-staging-web` (`https://localhost:9443`) | **Passed (exit 0, 0 console errors)** | Executed on `bc77c11`; real button clicks for recovery key & passphrase |
| Headless Edge Default-Home Reload/Reopen (`verify_default_home_cdp.mjs`) | Rebuilt `sachat-staging-web` (`https://localhost:9443`) | **Passed (exit 0)** | Executed on `abde353`; fresh login, sync wait, click chat, `Page.reload`, browser close & reopen |
| Docker Compose Validation (`dev`, `prod`, `staging`) & `git diff --check` | Host Docker Compose | **Exit 0** | Validated on `bc77c11` / `abde353` |

---

## 2. Frontend Test Files (`tests/*.test.mjs`)

| Test File | What It Verifies | Mocks vs Real Infra | Untested Paths |
|---|---|---|---|
| `tests/contactDeviceManagement.test.mjs` | Own vs remote device detection, per-viewer aliases/hidden state, UIA rename/revoke/revoke-others, self-revocation guard | Fake `MatrixClient`/`CryptoApi`, memory storage, `fs` regex | Real Synapse UIA flow in browser |
| `tests/defaultHomeState.test.mjs` | Static source checks on `App.tsx` for empty `activeId`, no auto-select in `refreshRooms`, no storage persistence, back-button reset | Static `fs` regex inspection | Paired with `verify_default_home_cdp.mjs` in Edge |
| `tests/matrixDeviceAndRecovery.test.mjs` | Device metadata, rename validation, UIA retry/cancel, SAS confirmation unlocking Secret Storage | Fake `MatrixClient`/`CryptoApi`/`SecretStorage`, `encodeRecoveryKey` | Live 2-device SAS UI click-through |
| `tests/matrixKeyBackup.test.mjs` | Backup state machine, `setupAndUploadHistoricalBackup` error recovery, recovery key/passphrase restore, direct backup key fallback | Fake `MatrixClient`/`CryptoApi`/`SecretStorage`, `node:crypto`, `deriveRecoveryKeyFromPassphrase` | Real `rust-crypto` WASM (covered separately in staging script) |
| `tests/matrixMessagingReliability.test.mjs` | Encrypted IDB outbox, txn IDs, retry/cancel, `roomMessages` deduplication/reactions/replies/receipts, attachment encrypt/timeout/401 | Fake IDB, memory storage, fake `MatrixClient`/`Room`, `webcrypto` | Live browser offline-reload-reconnect UI |
| `tests/matrixSecuritySetup.test.mjs` | Refusal to replace existing cross-signing identity, key acknowledgment gate, UIA retry/failure, Secret Storage restore | Fake `MatrixClient`/`CryptoApi`/`SecretStorage`, `encodeRecoveryKey` | Live `MatrixSecuritySetupDialog` UI click-through |
| `tests/matrixSessionLifecycle.test.mjs` | Per-tab device IDs, 30-day Remember Me, Web Locks + BroadcastChannel + lease fallback, token refresh sync, logout cleanup | Fake `MatrixClient`, fake Web Locks, fake `BroadcastChannel`, fake IDB | Real multi-tab browser contention |
| `tests/matrixVerification.test.mjs` | Non-auto-accept incoming SAS, own/peer verification flows, SAS start/confirm/mismatch/cancel/timeout, QR reject | `FakeClient`, `FakeRequest`, `FakeVerifier` | Live 2-browser SAS verification |
| `tests/modernWebGuidance.test.mjs` | IME/Safari `229` Enter guard, non-mutating array helpers, `Promise.withResolvers()` lock handoff | Synthetic events, fake Web Locks | Real IME composition in browser |
| `tests/roomTitle.test.mjs` | `roomTitle` peer resolution for joined and invited rooms | Fake `Room` | Multi-member group rooms |
| `tests/transportSecurity.test.mjs` | Prod HTTPS enforcement and dev private-LAN opt-in | Global `window` / `sessionStorage` mocks | N/A |
| `tests/uiRefinements.test.mjs` | Popover positioning, invitation lifecycle, empty-room removal, CSS grid/GlassLayer/emoji picker regex checks | Fake client, `fs` regex | Real WebGL2 shader rendering & React DOM |

---

## 3. Backend Test Files (`backend/tests/*.py`)

| Test File | What It Verifies | Mocks vs Real Infra | Untested Paths |
|---|---|---|---|
| `conftest.py` | SQLite (`sqlite+aiosqlite`) + `FakeRedis` / `FakePubSub` test harness | SQLite + `FakeRedis` | N/A |
| `test_auth_and_sessions.py` | Registration gating, login, refresh rotation + reuse detection, logout/logout-all, rate limits, `remember_me`, `/sessions` CRUD | SQLite + `FakeRedis` | Concurrent refresh race on real Postgres (in `test_postgres_integration.py`) |
| `test_devices_and_uploads.py` | Ed25519 PoP challenge/verify, session-device binding, device cap, revocation, upload quota/authz/headers, owner delete | SQLite + `FakeRedis` | Large streaming >100 MB disk-full edge cases |
| `test_health_and_config.py` | `/health`, SQLite isolation, prod CORS default | SQLite + `FakeRedis` | N/A |
| `test_migrations.py` | Non-destructive `0003` & `0004` upgrade/downgrade | SQLite + Alembic | Migrations `0001`/`0002` downgrade |
| `test_observability_and_backup.py` | `/health/ready` healthy/503, `X-Request-ID`, secret redaction in logs, `retention-sachat.ps1` | SQLite + `FakeRedis` + PowerShell | `backup-sachat.ps1` & `verify-backup.ps1` |
| `test_privacy_and_validation.py` | Uniform 404 contact/conversation privacy, rate limits, security headers, 413 body limit | SQLite + `FakeRedis` | N/A |
| `test_production_config.py` | Prod `Settings` validation & `docker-compose*.yml` / `Caddyfile.prod` invariants | In-memory `Settings` + YAML reads | `docker-compose.staging.yml` invariants |
| `test_websocket_and_messages.py` | WS origin/auth/subprotocol, `messaging_enabled=False`, size/ID limits, E2EE delivery/idempotency, rate limits | SQLite + `FakeRedis` | Pagination >100 messages (missing) |
| `test_websocket_cleanup.py` | Shielded `pubsub.aclose()` on cancel/errors, 1013 close on `RedisConnectionError` | SQLite + custom `FakeRedis` | N/A |
| `test_postgres_integration.py` | Alembic `base -> head` on Postgres, schema/FKs/indexes, rollback, concurrency, `remember_me`/rotation/replay | **Real Postgres** (`TEST_POSTGRES_URL`) + `FakeRedis` | Skipped on host when `TEST_POSTGRES_URL` unset |
| `test_redis_integration.py` | Real Redis rate-limit 429, fail-closed 503, recovery, real Pub/Sub WS delivery & `NUMSUB` cleanup | SQLite + **Real Redis** (`TEST_REDIS_URL`) | Skipped on host when `TEST_REDIS_URL` unset |
