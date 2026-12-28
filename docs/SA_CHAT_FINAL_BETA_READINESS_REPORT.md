# SA Chat — Final Beta Release Readiness Report

**Date:** 2026-12-28  
**Branch:** `release/beta-e2ee-v1`  
**HEAD:** `a6faf8c` (`test(e2ee): verify passphrase recovery and multi-device isolation`)  
**Scope:** Strictly read-only review (zero source, config, env, volume, or DB modifications)

---

## Executive Recommendation: **`READY AFTER ACTIONS`** *(Chromium / Edge-scoped controlled beta)*

All **P0 E2EE, session lifecycle, device verification/blocking, Megolm recovery, P1-1 Git reconciliation, P1-2 closed-federation parity, and P1-3 Chromium/Edge live recovery gates are `PASS`**.

The release is **not** tagged/launched directly from this state because of **3 concise outstanding release-owner actions** (one documentation/config commit decision, one fresh restore drill with the updated `3868454` backup scripts, and keeping Firefox gated until live-tested).

---

## 1. Branch, Ancestry & Working-Tree Verification

- **Current branch:** `release/beta-e2ee-v1` (verified via `git branch --show-current`)
- **HEAD:** `a6faf8c`
- **Commit chain above `4289828`:**
  - `a6faf8c` — `test(e2ee): verify passphrase recovery and multi-device isolation`
  - `d5f5080` — `fix(security): close staging Matrix federation and key endpoints`
  - `7207548` — `docs: add E2EE audit, P0 remediation/validation, release readiness, and reconciliation reports`
  - `3868454` — `chore(infra): isolate staging push_net and harden prod compose, proxy, and backup scripts`
  - `b2e27a3` — `fix(e2ee): complete P0 session, backup, trust, blocking and BUG-001 fixes`
  - `4289828` — `fix: prevent Matrix device refresh request storms`
- **Working-tree status:**
  ```text
   M vite.config.ts
  ?? docs/SA_CHAT_BETA_RELEASE_CHECKLIST.md
  ?? ops/caddy/Caddyfile.backup
  ```
- **`ops/caddy/Caddyfile.backup`:** Confirmed **untracked** (`git ls-files` returned empty) and **excluded from all release commits**.

---

## 2. Exact `vite.config.ts` Diff & Impact Analysis

```diff
diff --git a/vite.config.ts b/vite.config.ts
index f188f4b..ca8e5e5 100644
--- a/vite.config.ts
+++ b/vite.config.ts
@@ -35,9 +35,9 @@ export default defineConfig({
         secure: false,
       },
     },
-    allowedHosts: [
-      'classifieds-two-perfume-aquarium.z1.trycloudflare.com',
-      'recommendation-beaches-polls-lying.trycloudflare.com',
-    ],
+    allowedHosts: (process.env.VITE_ALLOWED_HOSTS ?? '')
+      .split(',')
+      .map((host) => host.trim())
+      .filter(Boolean),
   },
 })
```

- **Impact:** Applies strictly to Vite's **local development server** (`server.allowedHosts`). **Zero impact on `vite build` or production Docker images.**
- **Assessment:** Positive security/hygiene improvement (removes two stale hardcoded ephemeral `trycloudflare.com` tunnel hostnames and reads `VITE_ALLOWED_HOSTS` from environment). Left unstaged and unmodified per constraint.

---

## 3. Readiness Status Matrix

| Gate | Status | Evidence |
|---|---|---|
| **Branch & commit lineage (`a6faf8c`)** | **`PASS`** | Linear 5-commit chain above `4289828`; `feat/per-room-security-modes` untouched. |
| **Targeted E2EE/session tests (`task-857`)** | **`PASS`** | `50` tests: **`49` pass, `0` fail, `1` skipped** (`tests/matrixSessionLifecycle.test.mjs:718`, Windows Python/PyYAML skip). |
| **Full regression baseline** | **`PASS`** | `242` tests: **`241` pass, `0` fail, `1` skipped**; `pnpm run build` exit `0` (`dist/assets/index-CAXbh4mV.js`, 2,091 modules). |
| **P0-1..P0-4, BUG-001, Megolm recovery** | **`PASS`** | All live-verified on `Edg/159.0.4402.78` + Synapse `1.166.0` + Rust Crypto WASM `18.9.2` (`/assets/index-BfdKfgQJ.js`). |
| **P1-1 Git reconciliation** | **`PASS`** | Zero `AD` / `MM` entries; withdrawn unencrypted-room-tokens feature excluded and archived externally. |
| **P1-2 Closed-federation parity** | **`PASS`** | `d5f5080`; staging proxy returns `404` on `/_matrix/federation/` and `/_matrix/key/`; Synapse listener is `[client]` only. |
| **P1-3A/B/C Live recovery & 3-device** | **`PASS`** | Passphrase recovery (`4/4`), wrong passphrase rejected, interrupted restore + retry (`4/4`), 3 distinct `SAWEB_*` devices + Web Locks + logout isolation (`task-835`). |
| **`ops/caddy/Caddyfile.backup` exclusion** | **`PASS`** | Untracked and absent from all release commits. |
| **`SA_CHAT_BETA_RELEASE_CHECKLIST.md` consistency** | **`PASS`** | Matches committed evidence across P0/P1 gates, closed federation, P2s, and Firefox limitation (currently untracked). |
| **P1-3D Firefox compatibility** | **`BLOCKED`** | Firefox is not installed on this Windows host (`FIREFOX_NOT_FOUND`). Scope beta to **Chromium/Edge only** until tested. |
| **Disposable Postgres + Synapse media restore drill (post-`3868454`)** | **`PENDING`** | Earlier DB-only drills passed (`docs/qa/feature-10-infrastructure-operations.md`: `synapse_restore_drill` `41` users, `sa_chat_restore_drill` `0004`), but a **full DB + Synapse media-volume restore drill using the updated `3868454` backup scripts has NOT been run yet**. |
| **`vite.config.ts` decision** | **`PENDING`** | Benign dev-only `VITE_ALLOWED_HOSTS` cleanup currently unstaged; commit separately or leave excluded before tagging. |

---

## 4. Exact Outstanding Actions & Required Evidence

| # | Action | Required Evidence to Close |
|---|---|---|
| **1** | Decide on `vite.config.ts` and commit `docs/SA_CHAT_BETA_RELEASE_CHECKLIST.md` + `docs/SA_CHAT_FINAL_BETA_READINESS_REPORT.md` on `release/beta-e2ee-v1`. | Clean `git status --short` (aside from intentionally untracked `ops/caddy/Caddyfile.backup`) and verified commit hash. |
| **2** | Execute one **disposable Postgres + Synapse media-volume restore drill** using the updated `3868454` scripts (`backup-sachat.ps1` + `verify-backup.ps1 -RestoreDrill` or `backup-and-monitor.sh`). | SHA-256 manifest verification, `pg_restore` exit `0` + user/table count, and readable media archive (`tar -tzf`) restored into a disposable volume/DB and cleaned up. |
| **3** | Keep beta invite scope strictly **Chromium/Edge only**; before inviting Firefox users, run **P1-3D** on a Firefox-equipped host. | Pass result for login, Web Locks fallback, DM E2EE, backup, recovery-key restoration, and logout on a recorded Firefox version. |
| **4** | Release-owner explicit approval before tagging or deploying to production. | Approved tag name and deployment window (no production changes performed by this review). |
