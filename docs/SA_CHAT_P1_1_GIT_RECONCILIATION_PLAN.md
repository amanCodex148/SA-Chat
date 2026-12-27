# SA Chat — P1-1 Git Integrity Forensic Audit & Reconciliation Plan

**Date:** 2026-12-27  
**Repository:** `H:\SA Chat`  
**Branch:** `feat/per-room-security-modes`  
**HEAD:** `428982885ee37825d7e1637ed7a1aba35d5d761b` (`fix: prevent Matrix device refresh request storms`)  
**Mode:** Strictly **READ-ONLY** forensic audit (no files modified, no index changes, no commits, no branch switches)

---

## Executive Summary

The working tree **already contains the exact clean, verified beta codebase** (`26` modified tracked files vs `HEAD`, `+2,213 / -234`), with **all P0 fixes, BUG-001, device blocking, Megolm recovery, and `sachat-staging_push_net` intact**.

The chaotic `AD` / `MM` state is caused **100% by a single stale Git index** left over from a **2026-12-26 21:41** snapshot of the withdrawn **per-room unencrypted-room-tokens** feature (`p036-feature-staged.patch`, 298 KB):

- **7 `AD` files:** Staged additions belonging *exclusively* to the withdrawn unencrypted-room-tokens feature, intentionally deleted from the working tree (zero active references remain in `src/`, `backend/app/`, or `tests/`).
- **6 `MM` files with zero net diff from `HEAD`:** `HEAD === working tree`. Only the stale index still holds the unencrypted-room changes.
- **4 `MM` files with net P0 changes from `HEAD`:** Only the stale index holds the withdrawn feature; the working tree holds the clean, live-verified P0 code.
- **No verified P0 or E2EE code would be lost** by resetting the *index only* (`git reset`) once the user approves — and `p036-feature-staged.patch` + `p036-preexisting-unstaged.patch` preserve a complete backup of both snapshots.

---

## 1. Current Baseline & Recent Commits

- **Branch:** `feat/per-room-security-modes`
- **HEAD:** `428982885ee37825d7e1637ed7a1aba35d5d761b`
- **Recent history:**
  - `4289828` `fix: prevent Matrix device refresh request storms`
  - `195ab3a` `fix: harden notifications and Matrix verification lifecycle`
  - `89fe322` `feat: add room-level Matrix security summary`
  - `109969d` `feat: harden Matrix security and expand app customization`
  - `7f9b2ca` `fix(e2ee): stabilize cross-device verification lifecycle`
- **Patch artifacts (created `2026-12-26 21:41`):**
  | File | Size | Purpose |
  |---|---:|---|
  | `p036-feature-staged.patch` | 298,590 B | Full backup of the staged unencrypted-room-tokens feature (`17` files, `+2,133 / -66`) |
  | `p036-preexisting-unstaged.patch` | 224,870 B | Snapshot of pre-existing unstaged infra/docs/E2EE edits before later P0 remediation |
  | `p036-status.txt` | 3,228 B | `git status --short` from `2026-12-26 21:41` (note: untracked `tests/matrixPeerVerification.test.mjs` listed there is no longer on disk) |

---

## 2. Full `AD` File Inventory (All 7 Staged Additions Deleted on Disk)

All 7 files exist in the Git index (`stage 0`) and in `p036-feature-staged.patch`, have **zero active references** in `src/`, `backend/app/`, or `tests/`, and are **stale `.pyc` bytecode only** in `backend/app/**/__pycache__/`.

| File | Index Lines | Index Blob | Purpose | Classification | Recovery Option |
|---|---:|---|---|---|---|
| `backend/app/matrix_auth.py` | 94 | `df608420` | Matrix token auth helper for unencrypted-room routes | **DISCARD CANDIDATE** (withdrawn feature) | Preserved in `p036-feature-staged.patch` |
| `backend/app/routes/unencrypted_rooms.py` | 376 | `abf54072` | FastAPI endpoints for unencrypted room tokens | **DISCARD CANDIDATE** (withdrawn feature) | Preserved in `p036-feature-staged.patch` |
| `backend/migrations/versions/0005_unencrypted_room_tokens.py` | 47 | `86cb85d8` | Alembic migration for unencrypted room tokens | **DISCARD CANDIDATE** (withdrawn feature) | Preserved in `p036-feature-staged.patch` |
| `backend/tests/test_unencrypted_room_tokens.py` | 241 | `8770634d` | Backend tests for unencrypted room tokens | **DISCARD CANDIDATE** (withdrawn feature) | Preserved in `p036-feature-staged.patch` |
| `src/roomSecurity.ts` | 98 | `6c92b181` | Per-room unencrypted/E2EE security mode helper (unrelated to `roomSecuritySummary` in `matrixVerification.ts`) | **DISCARD CANDIDATE** (withdrawn feature) | Preserved in `p036-feature-staged.patch` |
| `src/unencryptedRoomAuth.ts` | 164 | `864ce178` | Client API wrapper for unencrypted room tokens | **DISCARD CANDIDATE** (withdrawn feature) | Preserved in `p036-feature-staged.patch` |
| `tests/roomSecurityModes.test.mjs` | 473 | `07b2e59c` | Tests for withdrawn room-security-modes feature | **DISCARD CANDIDATE** (withdrawn feature) | Preserved in `p036-feature-staged.patch` |

> **Security Warning:** Do **NOT** restore these `AD` files onto the beta release branch. Restoring them would re-introduce withdrawn unencrypted-room token functionality that violates the E2EE-only beta scope.

---

## 3. Full `MM` File Inventory (All 10 Staged + Unstaged Files)

| File | `HEAD → index` (Staged) | `HEAD → worktree` (Net) | Classification |
|---|---|---|---|
| `backend/app/core/config.py` | `+24` (unencrypted room settings) | **0 diff (identical to HEAD)** | **DISCARD STAGED / KEEP HEAD** |
| `backend/app/main.py` | `+5 / -?` (registers unencrypted router) | **0 diff (identical to HEAD)** | **DISCARD STAGED / KEEP HEAD** |
| `backend/app/models.py` | `+25` (unencrypted token ORM model) | **0 diff (identical to HEAD)** | **DISCARD STAGED / KEEP HEAD** |
| `src/pendingOutbox.ts` | `2` lines (room mode check) | **0 diff (identical to HEAD)** | **DISCARD STAGED / KEEP HEAD** |
| `src/real-chat.css` | `+1` line (room mode style) | **0 diff (identical to HEAD)** | **DISCARD STAGED / KEEP HEAD** |
| `tests/clipboardImagePaste.test.mjs` | `2` lines (room mode fixture) | **0 diff (identical to HEAD)** | **DISCARD STAGED / KEEP HEAD** |
| `src/App.tsx` | `+174 / -?` (unencrypted room UI) | **`+16` (P0-3 device block/unblock wiring)** | **DISCARD STAGED / KEEP WORKTREE** |
| `src/components/DeviceVerificationDialog.tsx` | `8` lines (room mode badge) | **`+103` (P0-3 trust labels + Block/Unblock UI)** | **DISCARD STAGED / KEEP WORKTREE** |
| `src/matrixChat.ts` | `+298 / -?` (unencrypted room flow) | **`+41` (P0-4 logout revocation & fresh deviceId)** | **DISCARD STAGED / KEEP WORKTREE** |
| `tests/matrixMessagingReliability.test.mjs` | `2` lines | **`+6` (reliability assertions)** | **DISCARD STAGED / KEEP WORKTREE** |

---

## 4. Remaining Modified Tracked Files (`.M`, Cleanly Unstaged — All **`KEEP`**)

| File | `HEAD → worktree` | Role / Verified Fix | Classification |
|---|---:|---|---|
| `src/tabCoordinator.ts` | `+98 / -?` | **P0-1** Web Locks lifecycle fix | **KEEP** |
| `src/matrixKeyBackup.ts` | `+132 / -?` | **P0-2** X25519 backup key pre-validation & Megolm recovery | **KEEP** |
| `src/matrixVerification.ts` | `+215 / -?` | **P0-3** unified trust model, local blocking & **BUG-001** | **KEEP** |
| `src/matrixDevices.ts` | `+17 / -?` | Device management support | **KEEP** |
| `tests/matrixKeyBackup.test.mjs` | `+123 / -?` | P0-2 & Megolm recovery regression suite | **KEEP** |
| `tests/matrixSessionLifecycle.test.mjs` | `+134 / -?` | P0-4 session/logout regression suite | **KEEP** |
| `tests/matrixVerification.test.mjs` | `+508 / -?` | P0-3, BUG-001 & block/unblock regression suite | **KEEP** |
| `tests/matrixDeviceManagement.test.mjs` | `+23` | Device management tests | **KEEP** |
| `tests/matrixMediaAttachments.test.mjs` | `+4 / -?` | Media attachment test tweak | **KEEP** |
| `.env.example`, `.env.staging.example`, `.gitignore` | small | Subnet defaults, staging `172.30.253.0/28`, ignore rules | **KEEP** |
| `docker-compose.yml`, `docker-compose.prod.yml` | `+17`, `+217` | Staging push_net parameterization & prod stack scaffold | **KEEP** |
| `nginx.conf`, `ops/caddy/Caddyfile.prod`, `ops/matrix/entrypoint.sh` | `+26`, `+30`, `+35` | Security headers & Synapse runtime hardening | **KEEP** |
| `ops/scripts/backup-sachat.ps1`, `verify-backup.ps1`, `linux/backup-and-monitor.sh` | `+72`, `+100`, `+106` | Backup & verification tooling | **KEEP** |
| `README.md` | `+402 / -?` | Updated setup/operations documentation | **KEEP** |
| `vite.config.ts` | `+8 / -?` | Pre-existing user modification (do not touch without approval) | **KEEP (REVIEW BEFORE COMMIT)** |

---

## 5. Untracked Files Classification

| Path | Classification | Notes |
|---|---|---|
| `.env.prod.example` | **KEEP** | Template for isolated `sachat-prod` stack (no secrets) |
| `ops/matrix/homeserver.prod.yaml` | **KEEP** | Hardened closed-federation Synapse config template |
| `ops/nginx/prod.conf` | **KEEP** | Hardened production Nginx config |
| `ops/cloudflare/matrix-proxy.conf` | **KEEP** | Cloudflare proxy helper config |
| `ops/caddy/Caddyfile.backup` | **INVESTIGATE** | Confirm whether still needed before committing |
| `docs/SA_CHAT_DEEP_ARCHITECTURE_E2EE_AUDIT.md` | **KEEP** | Audit record |
| `docs/SA_CHAT_P0_REMEDIATION_REPORT.md` | **KEEP** | Remediation record |
| `docs/SA_CHAT_P0_INTEGRATION_VALIDATION_REPORT.md` | **KEEP** | Live acceptance record |
| `docs/SA_CHAT_FINAL_RELEASE_READINESS_AUDIT.md` | **KEEP** | Release readiness audit |
| `docs/SA_CHAT_P1_1_GIT_RECONCILIATION_PLAN.md` | **KEEP** | This plan |
| `docs/operations/*.md` | **KEEP** | Phase 1 / Phase 2C / Architecture 4 docs |
| `docs/qa/STAGING_TWO_ACCOUNT_E2E_REPORT.md`, `*.csv` | **KEEP** | QA evidence |
| `p036-feature-staged.patch`, `p036-preexisting-unstaged.patch`, `p036-status.txt` | **ARCHIVE** | Move outside repo (or to an untracked archive folder) once reconciled; **never commit** |

---

## 6. Proposed Clean Release Branch & Ordered Reconciliation Steps

> **DO NOT EXECUTE** until explicitly approved by the user.

### Step 1 — Safety Backup (Non-destructive)
Create an external snapshot outside the repo (or tag/patch) of `git diff --cached` and `git diff HEAD`, keeping `p036-*.patch` intact.

### Step 2 — Unstage the Stale Index Only (Zero Working-Tree Changes)
Run **`git reset --mixed HEAD`** (does **not** touch any file on disk!).
- Immediately clears all **7 `AD`** entries and all **6 zero-net-diff `MM`** entries.
- Leaves all **26 verified working-tree files** (`P0-1`..`P0-4`, `BUG-001`, device blocking, Megolm recovery, Compose fixes) **100% untouched**.

### Step 3 — Branch & Group Clean Commits
Create a clean beta branch (e.g., `release/beta-e2ee-v1`) from `4289828` (leaving `feat/per-room-security-modes` or patch backups available if the unencrypted-room experiment is ever revisited):
1. Commit 1: **P0 E2EE, verification, blocking & session lifecycle fixes + tests** (`src/tabCoordinator.ts`, `src/matrixKeyBackup.ts`, `src/matrixVerification.ts`, `src/matrixDevices.ts`, `src/matrixChat.ts`, `src/components/DeviceVerificationDialog.tsx`, `src/App.tsx`, `tests/*`).
2. Commit 2: **Production/staging infrastructure & backup hardening** (`docker-compose*.yml`, `.env*.example`, `.gitignore`, `nginx.conf`, `ops/*`, `README.md`, `vite.config.ts` if approved).
3. Commit 3: **Audit & QA documentation** (`docs/*`).
4. Move `p036-*.patch` and `p036-status.txt` out of the repo root to an archive location.

### Step 4 — Post-Reconciliation Verification Commands
```powershell
git status --short
git diff --cached --stat
node --experimental-strip-types --test tests/*.test.mjs
pnpm run build
git diff --check
docker --context desktop-linux compose -p sachat-staging --env-file .env.staging -f docker-compose.yml -f docker-compose.staging.yml config --quiet
```

---

## 7. Items Requiring Explicit User Approval

1. Confirm the **7 `AD` unencrypted-room-tokens files** should remain discarded from the beta branch (preserved in `p036-feature-staged.patch`).
2. Confirm running **`git reset --mixed HEAD`** to clear the stale index without modifying the working tree.
3. Confirm whether **`vite.config.ts`** and **`ops/caddy/Caddyfile.backup`** should be included in the release branch commit.
4. Confirm whether to **archive/move** `p036-feature-staged.patch`, `p036-preexisting-unstaged.patch`, and `p036-status.txt` outside `H:\SA Chat`.
5. Confirm whether to create a new branch (e.g., `release/beta-e2ee-v1`) for the clean beta commits.
