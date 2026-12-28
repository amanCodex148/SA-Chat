# SA Chat — Phase 10A Controlled Beta Launch Preparation

**Date:** 2026-12-28  
**Branch:** `release/beta-e2ee-v1` · **Release Baseline:** `891f7dc`  
**Production URL:** `https://sachat.me/` · **Status:** **`PREPARED — AWAITING OWNER APPROVAL`**

---

## 1. Git Hygiene Findings & Proposed Commit File List

- **Current branch:** `release/beta-e2ee-v1` · **HEAD:** `891f7dc`
- **Tracked modifications:** **0** (clean tracked working tree).
- **Secret scan:** Checked all 12 untracked files; **0 actual secrets/keys/tokens found** (3 hits on `AGE-SECRET-KEY-...` are prose placeholders only).
- **Explicitly excluded (keep untracked & untouched):** `ops/caddy/Caddyfile.backup`.

### Proposed Commit (NOT staged or committed yet — awaiting owner approval)

1. `ops/scripts/encrypt-backup-age.ps1`
2. `docs/SA_CHAT_PRODUCTION_PREFLIGHT_REPORT.md`
3. `docs/SA_CHAT_PRODUCTION_RUNTIME_DIAGNOSTIC.md`
4. `docs/SA_CHAT_OFFSITE_BACKUP_DESTINATION_AUDIT.md`
5. `docs/SA_CHAT_PRODUCTION_BACKUP_EXECUTION_REPORT.md`
6. `docs/SA_CHAT_PRODUCTION_BACKUP_CONTENT_VALIDATION.md`
7. `docs/SA_CHAT_PRODUCTION_RECOVERY_REPORT.md`
8. `docs/SA_CHAT_LOCAL_ENCRYPTED_BACKUP.md`
9. `docs/SA_CHAT_OFFSITE_BACKUP_AND_RECOVERY.md`
10. `docs/SA_CHAT_PHASE_8_ACCEPTANCE_REPORT.md`
11. `docs/SA_CHAT_PHASE_8C_RESTORE_DRILL_REPORT.md`
12. `docs/SA_CHAT_PHASE_9_BETA_READINESS_AUDIT.md`
13. `docs/SA_CHAT_PHASE_10A_BETA_LAUNCH_PREPARATION.md`

---

## 2. External Uptime Monitoring Configuration *(Template — Not Registered)*

| Setting | Recommended Value |
|---|---|
| **Endpoint** | `https://sachat.me/_matrix/client/versions` |
| **Method** | `GET` (unauthenticated, zero credentials) |
| **TLS Validation** | Enabled (verify valid certificate & expiry alert ≤ `14` days) |
| **Expected Status** | `HTTP 200` (optional JSON keyword check: `"versions"`) |
| **Interval** | `5 minutes` (`300s`) |
| **Timeout** | `10 seconds` |
| **Alert Threshold** | `2` consecutive failures (avoid transient flaps) |
| **Alert Channel** | Release owner email / private alert channel |
| **Secondary Check (optional)** | `https://sachat.me/` → `HTTP 200` |
| **Do NOT monitor publicly** | `/_synapse/*`, `/_matrix/federation/*`, `/_matrix/key/*` (intentionally `404`) |

---

## 3. Beta Tester Onboarding Instructions

- **Supported browsers:** **Google Chrome / Chromium / Microsoft Edge** (desktop). Do **not** onboard Firefox or Safari/iOS WebKit testers until live-verified (`P1-3D: BLOCKED`).
- **First login checklist:**
  1. Open `https://sachat.me/` in Chrome or Edge.
  2. Register with your single-use invite token and choose a unique strong password.
  3. Open **Devices & Verification → My devices → Set up or restore cross-signing**.
  4. **Save your Matrix Recovery Key** immediately in a password manager (or offline copy). *(Optional: also add a 12+ character dual-recovery passphrase under **Encryption & chat recovery → Recovery Passphrase**.)*
  5. When starting a DM with another tester, compare the **SAS emojis** on both screens and select **Match** only when identical.
- **Bug reporting rules:**
  - **NEVER share** your password, Matrix Recovery Key, recovery passphrase, or access tokens.
  - Include: browser name & version, approximate UTC time, exact error text, and non-secret **Server Key Backup** metrics (version, backed-up key count, Secret Storage locked/unlocked).
- **Known limitations:**
  - No federation (SA Chat accounts only).
  - Firefox not yet supported (`P1-3D: BLOCKED`).
  - Minor UX note: fresh unlocked devices may briefly show the static `Backup untrusted` banner alongside a wrong-key error until valid recovery completes.
  - Local encrypted backups (`I:\` & `F:\`) exist, but **true off-site cloud replication is not active yet** — advise testers not to rely on SA Chat as their sole store for irreplaceable data during closed beta.

---

## 4. First Cohort Plan (3–5 Testers)

| Phase | Action | Success Criterion |
|---|---|---|
| **1. Token Allocation** | Issue 1 single-use Synapse registration token per tester (`uses_allowed: 1`, expiry `7d`) manually by release owner. | `3–5` accounts created; zero open signup. |
| **2. Onboarding** | Testers complete Chrome/Edge login, cross-signing setup, and save Recovery Key. | `100%` testers report `Enabled and verified` backup. |
| **3. E2EE Validation** | Bidirectional encrypted DMs, mutual peer SAS verification, encrypted attachment send/receive, explicit logout + fresh-device recovery test (at least 1 tester with recovery key, 1 with passphrase). | All messages decrypt; mutual `Cross-signed` trust. |
| **4. Live Push Delivery Test** | At least 2 testers enable OS notifications, close/background their tab, and receive a test DM. | Confirms **actual end-to-end browser notification delivery** (currently `NOT TESTED`), with zero plaintext in push payload. |
| **5. Feedback & Triage** | Collect structured feedback after 48–72 hours; review container health & Synapse logs (sanitized). | Zero P0/P1 regressions; `5/5` prod containers healthy. |

### Rollback & Incident Criteria
- **Immediate rollback (`sachat-prod-web:ed79422`):** Any widespread login loop, broken E2EE decryption, or Web crash loop affecting multiple testers.
- **Pause new invites:** Any failed backup job, container restart spike, or unexpected `5xx` rate.
- **Data safety:** Never delete Postgres or Synapse volumes during rollback.

---

## 5. Operational Risks & Required Owner Approvals

### Operational Risks
- **No true off-site backup yet:** Host loss/ransomware could affect both `I:\` and `F:\` (mitigated partially by offline USB key `J:\` and manual copy).
- **Single-host deployment:** Windows host sleep/reboot interrupts `sachat.me` availability.
- **Untested live push delivery:** End-to-end browser push receipt still requires the Cohort Step 4 test.

### Owner Approvals Required Before Proceeding
1. Approve committing the **13 proposed files** listed in Section 1 on `release/beta-e2ee-v1`.
2. Approve configuring an external uptime monitor on `https://sachat.me/_matrix/client/versions`.
3. Explicitly authorize generating **`3–5` single-use registration tokens** and sending beta invitations.

**Stopped here.** No code modifications, commits, pushes, merges, production changes, registration tokens, or invitations were performed.
