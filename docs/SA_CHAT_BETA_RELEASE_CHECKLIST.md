# SA Chat — Controlled Beta Release Checklist

**Release Branch:** `release/beta-e2ee-v1`  
**Supported Browsers (Beta Scope):** **Chromium / Microsoft Edge** (verified on Edge `Edg/159.0.4402.78`). **Firefox** is not yet live-verified (`P1-3D: BLOCKED` — not installed on staging host).  
**Matrix SDK / Rust Crypto:** `matrix-js-sdk@45.2.0` / `@matrix-org/matrix-sdk-crypto-wasm@18.9.2` · **Synapse:** `1.166.0`

---

## 1. Release Baseline & Evidence Present on `release/beta-e2ee-v1`

- [x] **P0 remediation + tests:** `b2e27a3` (`fix(e2ee): complete P0 session, backup, trust, blocking and BUG-001 fixes`)
- [x] **Infrastructure & Compose staging isolation (`push_net 172.30.253.0/28`):** `3868454` (`chore(infra): isolate staging push_net and harden prod compose, proxy, and backup scripts`)
- [x] **Audit, remediation, validation & P1-1 reconciliation docs:** `7207548`
- [x] **P1-2 closed-federation parity fix:** `d5f5080` (`fix(security): close staging Matrix federation and key endpoints`)
- [x] **P1-3 live recovery & multi-device evidence:** `test(e2ee): verify passphrase recovery and multi-device isolation` (`docs/SA_CHAT_P1_3_LIVE_RECOVERY_VALIDATION_REPORT.md`)
- [ ] **Excluded / held for separate review:** `vite.config.ts` (pre-existing unstaged edit), `ops/caddy/Caddyfile.backup` (legacy dev Caddyfile backup).

---

## 2. E2EE, Device Trust & Recovery Gates

- [x] **P0-1 Web Locks leadership:** Single exclusive leader, deterministic standby promotion, clean dispose & rejoin (verified live on Edge CDP `navigator.locks.query()`).
- [x] **P0-2 Backup key pre-validation:** X25519 PKCS#8 check against `info.auth_data.public_key` before `storeSessionBackupPrivateKey()` (verified on real Rust Crypto WASM `18.9.2`).
- [x] **P0-3 Unified device trust & local blocking:** Live two-profile `Block on this device` / `Unblock on this device` + live cross-signing locked (`Page.reload`) → refresh → unlocked (`Cross-signed` preserved).
- [x] **P0-4 Logout & device identity lifecycle:** Explicit logout revokes old device (`HTTP 401`), preserves old IndexedDB crypto store, issues fresh `deviceId` & isolated store on `rememberMe` re-login.
- [x] **BUG-001 peer DM SAS verification:** Pre-checks cross-signing identity & device info; clear error when peer lacks cross-signing; live mutual SAS → `Cross-signed`.
- [x] **Historical Megolm backup recovery:** Live recovery-key **and** live dual-recovery passphrase restoration (`4/4` exact messages decrypted, wrong key/passphrase rejected safely, `secretLeaksCount: 0`).
- [x] **Interrupted restore & retry:** Live `ConnectionReset` mid-restore → clean error, no false success, no stuck spinner → retry decrypted `4/4` messages.
- [x] **Three-device concurrency:** 3 distinct `SAWEB_*` device IDs, isolated Web Locks, D1 logout `401` / D2 & D3 `200`, clean reloads.

---

## 3. Closed Federation & Edge Security

- [x] **Production (`ops/nginx/prod.conf`, `ops/matrix/homeserver.prod.yaml`, `ops/caddy/Caddyfile.prod`):** Blocks `/_matrix/federation/`, `/_matrix/key/`, `/_synapse/`, `/api/`, `/ws`; `client` listener only; Cloudflare Origin CA TLS; strict `trusted_proxies`.
- [x] **Staging (`nginx.conf`, `ops/matrix/homeserver.yaml`):** Blocks `/_matrix/federation/` (`404`) and `/_matrix/key/` (`404`); `client` listener only; all 8 containers `(healthy)`.
- [x] **Production npm dependencies:** `pnpm audit --prod` returned **0 vulnerabilities**.
- [x] **DOM/XSS hygiene:** Zero unsafe sinks (`dangerouslySetInnerHTML`, `innerHTML`, `eval`, `new Function`, `window.open`) in `src/`.

---

## 4. Backup & Disaster Recovery

- [x] Backup & verification scripts updated (`ops/scripts/backup-sachat.ps1`, `verify-backup.ps1`, `ops/scripts/linux/backup-and-monitor.sh`).
- [ ] **Pre-launch operational step:** Run one scheduled restore drill against a disposable Postgres + Synapse media volume before promoting beyond controlled beta.

---

## 5. Known Limitations & Non-Blocking P2 Items

- **Firefox (`P1-3D: BLOCKED`):** Invite Chromium/Edge users only until a live Firefox sanity pass is run on a Firefox-equipped machine.
- **Mobile WebKit / Safari:** Not live-tested in this campaign.
- **Fresh-device UX (`P2-3`):** Static `Backup untrusted` alert banner appears alongside wrong-key/wrong-passphrase error until valid recovery completes.
- **Backup upload lag (`P2-2`):** Brief (1–2s) window where `Backed-up keys: 1 | Local room keys: 2 | Pending upload: 0` displays before Rust Crypto finishes uploading the second key.
- **Oversized modules (`P2-1`):** `src/App.tsx` (3,449 lines), `src/matrixChat.ts` (1,815), `src/matrixVerification.ts` (1,738), `src/matrixKeyBackup.ts` (1,063) — refactor post-beta.
- **Skipped test (`P2-7`):** `tests/matrixSessionLifecycle.test.mjs:718` skips when Windows Python + PyYAML is absent (enable in Linux CI).

---

## 6. Beta Onboarding & Incident Response Procedure

1. **Onboarding:** Issue invite-only Synapse registration tokens (`registration_requires_token: true`); advise testers to use **Chrome/Edge** and save their **Matrix Recovery Key** (and optionally add a 12+ char dual-recovery passphrase) immediately after first login.
2. **No sensitive data in bug reports:** Ask testers never to share recovery keys, passphrases, or access tokens. Collect browser version, exact error text, timestamp, and non-secret backup version/key counts.
3. **Incident triage:**
   - Check container health (`docker compose -p sachat-prod ps`) and Synapse `/health`.
   - For account/session issues: have the user sign out only the affected device (never delete browser IndexedDB crypto stores blindly).
   - For E2EE decryption issues: verify backup version & trust status first before recommending recovery-key re-import.
   - For rollback: re-pin the previous known-good immutable image tag without deleting Postgres or Synapse volumes.

---

## 7. Pre-Launch Sign-Off (Controlled Beta — Chromium/Edge)

- [x] Automated tests: `242` tests, `241` pass, `0` fail, `1` skipped.
- [x] Production build: `pnpm run build` exit `0` (`dist/assets/index-CAXbh4mV.js`, 2,091 modules).
- [x] Staging Compose config: `COMPOSE_OK`.
- [ ] Review & decide on `vite.config.ts` before tagging beta.
- [ ] Tag and deploy only after explicit release-owner approval.
