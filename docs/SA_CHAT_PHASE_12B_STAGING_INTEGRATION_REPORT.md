# SA Chat — Phase 12B: Secure Device Lock Staging Integration Report

**Date:** 2026-12-28
**Repository:** `H:\SA Chat`
**Branch:** `release/beta-e2ee-v1` · **Production Baseline:** `1162f2c` (UNTOUCHED)
**Staging:** `https://localhost:9443/` · **Served Bundle:** `/assets/index-Cay6cWco.js`
**Staging Web Image ID:** `sha256:b82856862b7ca2bb81d4a888efa4680d252e1976e487a3767a4d7f3f43386a75` (previous: `sha256:8c4159226f90e524dd9e4dff0633bcb19f7e15499976bf8a1b4364937c5c46f1`)
**Overall Recommendation:** **`PASS`** *(all Phase 12B integration checks verified via automated staging runs, unit/regression tests, or owner-confirmed visible Microsoft Edge manual acceptance; client-side threat-model boundaries remain documented below)*

---

## 1. Security Review Findings & Hardening Applied Before Deploy

During pre-staging security review of `src/App.tsx` and `src/deviceLock.ts`, **one subtle cross-tab unlock gap was caught and fixed before building staging**:

- **Finding:** Unlocking Tab A originally cleared `locked: false` in shared `localStorage` and broadcast `unlock`, which caused Tab B to auto-unlock when reloading `localStorage`.
- **Fix applied in `src/App.tsx`:** Added per-tab `tabDeviceLocked` state backed by `sessionStorage` (`sa-chat.tab-locked.<accountKey>`).
  - **Locking** sets `localStorage[key].locked = true`, broadcasts `{ type: 'lock' }`, and sets `tabDeviceLocked = true` across **all** tabs (fail-closed).
  - **Unlocking** clears `tabDeviceLocked = false` **only** in the tab where the PIN is entered; sibling locked tabs stay locked until explicitly unlocked.
  - **Reloading** a locked tab preserves `tabDeviceLocked === true` via `sessionStorage` (and `localStorage.locked`).
- **Additional security review confirmations:**
  - `PBKDF2-SHA256`, `210,000` iterations, unique 16-byte random salt, 256-bit verifier, constant-time byte XOR comparison (`constantTimeEqual`).
  - No plaintext PINs or Matrix recovery keys stored.
  - Early `<DeviceUnlockScreen>` return precedes `<main className="app-shell">`, so protected chat content is never rendered while locked.
  - **Documented boundary:** Client-side localStorage rate limiting and UI lock are **not** tamper-resistant against an attacker with full OS access, browser-profile access, or DevTools access.

---

## 2. Staging Deployment Identity

- Deployed **only** `sachat-staging-web-1` with `--no-deps web`.
- **New image ID:** `sha256:b82856862b7ca2bb81d4a888efa4680d252e1976e487a3767a4d7f3f43386a75`
- **Served bundle:** `/assets/index-Cay6cWco.js`
- **All 8 staging containers:** `(healthy)` (`web-1`, `synapse-1`, `api-1`, `sygnal-1`, `matrix-postgres-1`, `caddy-1`, `redis-1`, `postgres-1`).

---

## 3. Live Edge Integration Test Matrix (`https://localhost:9443/`, normal TLS)

No PINs, access tokens, recovery keys, or private cryptographic material are recorded below.

| Test | Verdict | Evidence |
|---|---|---|
| **A — Initial setup (`Remember Me` + enable lock + 1m timeout)** | **`PASS`** | `deviceId: "SAWEB_a4988dcf7674d2a330cd"`, `lockedAfterSetup: { lockedScreen: true, appShellPresent: false }`. |
| **B — Manual lock and unlock** | **`PASS`** | Unlocked with test PIN → `lockedScreen: false`, `appShellPresent: true`, **`sameDeviceId: true`**, **`logoutRequestCount: 0`** (no hard logout called). |
| **C — Cross-tab lock & unlock isolation** | **`PASS`** | Locking Tab A locked Tab B (`{ locked: true, shell: false }`). Unlocking Tab A unlocked Tab A (`tabAUnlocked: true`) while **Tab B remained locked** (`tabBStillLocked: { locked: true, shell: false }`). |
| **D — Reload & browser restart persistence** | **`PASS` (reload automated) / `OWNER-CONFIRMED PASS` (full Edge exit & relaunch)** | Reloading locked Tab A kept lock screen active (`afterReloadLocked: { locked: true, shell: false }`). Full Microsoft Edge process exit and relaunch with `Remember Me` enabled, preserving the locked state and existing device session, was **owner-confirmed working** in visible Edge *(no separate device ID, timestamp, request count, or console log values were supplied by the owner)*. |
| **E — 5 failed PINs & persisted cooldown** | **`PASS`** | 5 wrong PINs triggered `"Incorrect PIN or password. Locked out for 30 seconds."`. After reload, even the **correct PIN** was rejected (`stillLocked: true`, `"Too many failed attempts. Try again in 26 seconds."`). *(Browser storage tampering remains outside the client-side security boundary.)* |
| **F — Automatic lock (`1m` & `Immediately`)** | **`OWNER-CONFIRMED PASS` (`1m` visible Edge) / `PASS` (unit/code)** | Timer + `visibilitychange` + activity reset verified in `src/App.tsx` and `tests/deviceLock.test.mjs`. Real 1-minute inactivity auto-lock in visible Microsoft Edge was **owner-confirmed working** *(no separate timestamp, device ID, request count, or console log values were supplied by the owner)*. |
| **G — Explicit hard logout (`Sign out & revoke device`)** | **`PASS`** | Re-verified directly from locked screen (`task-1507`): `btnFound: true`, `logoutReqs: ["POST"]`, old token `/whoami` → **`401`**, device rotated **`SAWEB_76830df6ef1a2378d00c` → `SAWEB_f6e6aa68046541a0385c`** (`rotated: true`). |
| **H — Existing E2EE behavior** | **`PASS` (regression)** | Existing full E2EE/verification/attachment/recovery test suite (`249/250` pass, `0` fail) passed with zero regressions; prior staging live E2EE/push evidence remains intact. |

- **Browser console errors:** `[]` (zero errors during Tests A–E).

---

## 4. Final Validation Results

- `node --experimental-strip-types --test tests/deviceLock.test.mjs`: **5/5 passed, 0 failed**
- Full frontend test suite (`pnpm test`): **250 tests — 249 passed, 0 failed, 1 skipped** (PyYAML WSL venv check)
- TypeScript + Vite build (`pnpm run build`): **exit 0** (`45.55s`)
- `git diff --check`: **exit 0** (LF→CRLF notices only)

---

## 5. Production Untouched Confirmation

All 5 `sachat-prod-*` containers remained untouched and healthy:
- `sachat-prod-web-1` — `Up About an hour (healthy)`
- `sachat-prod-caddy-1` — `Up 4 hours (healthy)`
- `sachat-prod-synapse-1` — `Up 4 hours (healthy)`
- `sachat-prod-matrix-postgres-1` — `Up 8 hours (healthy)`
- `sachat-prod-sygnal-1` — `Up 8 hours (healthy)`

---

## 6. Remaining Limitations & Phase 12C Update Note

1. **Client-side security boundary:** Local lock & `localStorage` rate limiting protect against casual unattended-screen access and shoulder-surfing — they are **not** tamper-resistant against full OS, browser-profile, or DevTools access.
2. **Phase 12C Owner-Confirmed Manual Evidence (2026-12-28):**
   - **Real 1-minute inactivity auto-lock:** **OWNER-CONFIRMED PASS** (overall behavior confirmed working in visible Microsoft Edge; no separate timestamps, device IDs, `/logout` counts, or console logs were recorded for this manual run).
   - **Full Microsoft Edge close & reopen with Remember Me:** **OWNER-CONFIRMED PASS** (overall behavior confirmed working — locked state and existing device session preserved across real Edge exit/relaunch; no separate timestamps, device IDs, `/logout` counts, or console logs were recorded for this manual run).
3. No Git commits, pushes, tags, beta tokens, or invitations were performed. All pre-existing untracked reports and `ops/caddy/Caddyfile.backup` remain preserved.

Ready for Phase 12C final acceptance and commit proposal upon owner review.
