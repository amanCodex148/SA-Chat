# SA Chat — Staging Acceptance & Release Readiness Report

**Target:** Isolated local staging stack (`sachat-staging`, `https://localhost:9443`)  
**Note:** No external remote staging server was provisioned; all staging tests ran against the isolated `sachat-staging` Docker Compose project (`docker-compose.yml` + `docker-compose.staging.yml`).

## 1. Staging Architecture & Reproducibility (`VERIFIED`)
- Isolated Compose project (`-p sachat-staging`) with separate network (`sachat-staging_default`), separate volumes (`sachat-staging_*`), and `ENVIRONMENT=production`.
- Clean-slate Alembic migration (`0001_initial` -> `0004_remember_me_session_meta`) succeeded before `api` startup.
- All 7 services (`postgres`, `matrix-postgres`, `redis`, `synapse`, `api`, `web`, `caddy`) started and reached `healthy` state.

## 2. Security & Connectivity (`VERIFIED`)
- **HTTP -> HTTPS redirect:** `http://localhost:9080/` returned `308` -> `https://localhost:9443/`.
- **Security headers:** `Strict-Transport-Security`, `Content-Security-Policy`, `X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`, and `Permissions-Policy` verified on `https://localhost:9443/`.
- **Network isolation:** `postgres`, `matrix-postgres`, `redis`, `synapse`, `api`, and `web` expose no host ports in staging.
- **Matrix proxy & auth gating:** `https://localhost:9443/_matrix/client/versions` returned `200`; unauthenticated `/api/v1/auth/sessions` returned `401`.

## 3. Live E2EE Acceptance (`VERIFIED`)
Executed over `https://localhost:9443` using disposable accounts (`stg_alice_1797281271`, `stg_bob_1797281271`):
- Cross-signing, Secret Storage, and server key backup (`version: "1"`) configured on Device A.
- Encrypted text message + `encryptAttachment` file (`m.file`) sent to encrypted room.
- Device B (fresh Rust Crypto store) confirmed decryption failure before recovery, then restored `1` room key via **recovery key** and decrypted both message and attachment (SHA-256 verified).
- Device C (fresh Rust Crypto store) rejected an incorrect passphrase, then restored `1` room key via **encryption recovery passphrase** and decrypted both message and attachment (SHA-256 verified).

## 4. Reliability & Backup Restoration (`VERIFIED` / `FIXED`)
- **Redis outage fail-closed:** Stopping `sachat-staging-redis-1` caused `/health/ready` to return `503`; restarting Redis restored `200` (`checks: {postgres: ok, redis: ok, uploads: ok}`).
- **Service restarts:** Restarting `postgres`, `synapse`, `api`, and `web` recovered cleanly to `200`.
- **Backup & restore drill:** `pg_dump -Fc -f /tmp/...` + `pg_restore` into `sa_chat_restore_drill` succeeded with `alembic_version = 0004_remember_me_session_meta`.
- **Fixed PowerShell binary redirect hazard:** Updated `docs/operations/production-deployment.md` to use in-container `-f` + `docker compose cp` instead of PowerShell `>` redirection (which corrupts binary `-Fc` dumps in Windows PowerShell 5.1).

## 5. Known Limitations & Remaining Blockers (`BLOCKED`)
- External staging/production server provisioning, public DNS `A`/`AAAA` records, ACME TLS issuance, and off-site backup target configuration remain operational tasks on the target host.
- Phase 8/9 commits on `feat/liquid-glass-ui` remain separate from `main` pending PR review and merge.
