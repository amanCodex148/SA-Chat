# SA Chat — Notification & End-to-End Verification Remediation Report

**Priority:** P0 / Critical Reliability

**Branch:** `qa/feature-by-feature-validation`

**Audit Report:** [NOTIFICATION_AND_VERIFICATION_ROOT_CAUSE_AUDIT.md](./NOTIFICATION_AND_VERIFICATION_ROOT_CAUSE_AUDIT.md)

---

## 1. Original Root Causes

### Issue A — Real-Time Notification Reliability
1. **In-memory-only deduplication (P0):** `NotificationDeduplicator` (`src/matrixNotifications.ts`) and `seenEventIds` (`public/sw.js`) lived only in memory and were cleared on refresh or Service Worker restart.
2. **Historical decryption replay (P0):** `attachEventLifecycle` (`src/App.tsx`) attached `MatrixEvents.Decrypted` listeners to pre-existing timeline events; events decrypting after `initialSyncDoneRef.current = true` triggered `dispatchIncomingActivity`.
3. **Unfiltered `RoomEvent.Timeline` callbacks (P0):** `roomTimelineListener` ignored `toStartOfTimeline`, `removed`, and `data.liveEvent`.
4. **Missing read-state guard (P0):** Neither `dispatchIncomingActivity` nor `SA_CHAT_RESOLVE_PUSH_EVENT` checked `room.getEventReadUpTo`.
5. **Cross-tab broadcast gap (P1):** `dispatchIncomingActivity` never called `coordinator?.broadcastActivityNotification(...)`.
6. **Focus vs. visibility inconsistency (P1):** `recomputeUnreadCounts` and `sendRoomReadReceiptIfVisible` checked `document.visibilityState === 'visible'` without `document.hasFocus()`.
7. **SW contract mismatch (P2):** `SA_CHAT_RESOLVE_PUSH_EVENT` returned `{ suppressed: false }` while `public/sw.js` checked `res.suppress`.

### Issue B — Matrix Device Verification & SAS Authentication
1. **Blocked terminal wrapper update (P0):** `MatrixVerificationService.trackRequest()` refused to replace a stale `VerificationRequest` wrapper while `existing.verifierRunning === true`, even when the incoming wrapper reported `Done` or `Cancelled`.
2. **Deferred verifier listener cleanup (P1):** `detachFlow()` only ran on `dismiss()` or `dispose()`, leaving verifier listeners attached on terminal states.
3. **Redundant idle snapshot publishes (P2):** `syncActiveFlows()` unconditionally published snapshots every 1000 ms even with no active flows.
4. **Diagnostic timing gap (P1):** Phase transitions lacked safe elapsed-time telemetry (`elapsedMs`, `elapsedSinceRequestMs`).
5. **Upstream `matrix-js-sdk@45.2.0` quirk:** `RustSASVerifier.replaceInner` does not re-emit `ShowSas` when `this.callbacks` is already non-null.

---

## 2. Dependency Diagnosis & Repair Summary (Phase 2)

- **Environment:** Node `v26.15.0`, `pnpm` `11.25.0`, `pnpm-lock.yaml` (`lockfileVersion: '9.0'`), `pnpm-workspace.yaml` (`storeDir: .pnpm-store`, `packageImportMethod: copy`).
- **Root cause:** `node_modules` contained WSL/Linux-created reparse-point symlinks (`Archive, ReparsePoint`, empty `LinkType`/`Target` on Windows) for `@types/node`, `@types/react`, `@types/react-dom`, and `matrix-js-sdk`'s `bs58` link. Windows Node.js and TypeScript cannot traverse them.
- **Repair:** `$env:CI = 'true'; pnpm install --frozen-lockfile --offline` (exit `0`, `43.5s`). Reused `108/108` packages from `.pnpm-store` with `0` downloads.
- **Manifest/lockfile integrity:** `git diff -- package.json pnpm-lock.yaml pnpm-workspace.yaml` is empty.

---

## 3. Root Cause & Fix of Remaining Test Failures (Phase 3)

### Failure 1: `tests/matrixSessionLifecycle.test.mjs:608`
- **Test:** `Synapse entrypoint config-update logic adds session policy defaults safely while preserving secrets`
- **Root cause:** `backend/.venv/pyvenv.cfg` targets `home = /usr/bin` (WSL-created venv). On Windows, `fs.existsSync('backend/.venv/Scripts/python.exe')` returned `true`, so the test executed the launcher stub, which tried to invoke `/usr/bin\python.exe` and failed with exit status `103`. System `python` / `py -3` on this Windows host also lack `PyYAML`.
- **Fix:** Added cross-platform candidate probing (`process.env.PYTHON`, `backend/.venv/Scripts/python.exe` on Windows, `python3`, `python`, `py -3`) checking `import yaml` before running the embedded script. On Linux/WSL, missing Python+`PyYAML` still fails loudly. On Windows, if no runnable Python with `PyYAML` exists, the test reports an explicit `t.skip(...)` rather than crashing or silently passing without assertions.

### Failure 2: `tests/matrixSessionLifecycle.test.mjs:1533` (`P3.1-2`)
- **Test:** `P3.1-2: storage-lease refresh lock renews during slow operations longer than TTL and never overwrites another tab lease`
- **Root cause:** In `src/tabCoordinator.ts`, `withRefreshLock` renewed storage leases using `Math.max(50, Math.floor(this.leaseTtlMs / 3))` (60 ms for a 180 ms TTL), giving only 3 renewal chances before expiry. Under heavy parallel `node --test` CPU load, a single delayed tick past `leaseTtlMs` allowed Tab B's poll to observe an expired lease and enter before Tab A completed.
- **Fix:** Tightened the renewal interval in `src/tabCoordinator.ts` to `Math.max(15, Math.floor(this.leaseTtlMs / 4))` (45 ms for a 180 ms TTL; 1500 ms for the production 6000 ms default). Did **not** modify, weaken, skip, or extend timeouts in the `P3.1-2` test assertions. Stale-owner non-overwrite and ownership-checked release remain strictly enforced.

---

## 4. Files Modified (Across All Phases)

Pre-existing user working-tree modifications were preserved untouched.

- `src/matrixNotifications.ts` — persistent `NotificationDeduplicator`, `notificationDedupeStorageKey`, `isEventAlreadyRead`, `shouldNotifyForTimelineEvent`.
- `public/sw.js` — Cache API persistence for `seenEventIds` (`sa-chat-sw-state-v1`), TTL pruning, clear on logout.
- `src/App.tsx` — persistent dedupe wiring, `historicalEventIdsRef` seeding, `roomTimelineListener` live/backfill filtering, `isEventAlreadyRead` in foreground & push resolution, `suppress: false`, `broadcastActivityNotification`, `Decrypted` listener cleanup, focus+visibility check.
- `src/matrixVerification.ts` — terminal wrapper replacement while `verifierRunning`, `detachVerifier(flow)` on terminal paths, idle `syncActiveFlows()` guard, secret-free timing logs (`elapsedMs`, `elapsedSinceRequestMs`).
- `src/tabCoordinator.ts` — tighter `withRefreshLock` storage-lease renewal interval (`Math.max(15, Math.floor(this.leaseTtlMs / 4))`).
- `tests/matrixNotifications.test.mjs` — 3 new regression tests for persistent dedupe, read/backfill guards, and contract checks.
- `tests/matrixSessionLifecycle.test.mjs` — cross-platform Python + `PyYAML` probe for the Synapse entrypoint config-update test.
- `docs/engineering/NOTIFICATION_AND_VERIFICATION_ROOT_CAUSE_AUDIT.md` (new)
- `docs/engineering/NOTIFICATION_AND_VERIFICATION_REMEDIATION_REPORT.md` (updated)

---

## 5. Exact Automated Validation Results

| Check | Command | Exit Code | Result |
|---|---|---|---|
| Service Worker syntax check | `node --check public/sw.js` | `0` | **PASS** |
| Targeted Python entrypoint test | `node --experimental-strip-types --test --test-name-pattern="Synapse entrypoint" tests/matrixSessionLifecycle.test.mjs` | `0` | **SKIP (honest env skip)** — `0 pass, 0 fail, 1 skipped` (no runnable Windows Python with `PyYAML`; `backend/.venv` targets `/usr/bin`) |
| Targeted storage-lease test (`P3.1-2`) | `node --experimental-strip-types --test --test-name-pattern="P3.1-2" tests/matrixSessionLifecycle.test.mjs` | `0` | **PASS** — `1/1 pass, 0 fail` (`479.43 ms`) |
| Verification suite | `pnpm test:verification` | `0` | **PASS** — `56/56 pass, 0 fail, 0 skipped` (`1546.02 ms`) |
| Full test suite — Run 1 | `pnpm test` | `0` | **PASS** — `219/220 pass, 0 fail, 0 cancelled, 1 skipped` (`20824.00 ms`) |
| Full test suite — Run 2 | `pnpm test` | `0` | **PASS** — `219/220 pass, 0 fail, 0 cancelled, 1 skipped` (`19902.93 ms`) |
| Production build | `pnpm build` (`tsc -b && vite build`) | `0` | **PASS** — `2091` modules transformed, built in `27.94s` (`dist/` generated) |
| Manifest/lockfile diff | `git diff -- package.json pnpm-lock.yaml pnpm-workspace.yaml` | `0` | **EMPTY** (unchanged) |

---

## 6. Explicit Status Summary

| Area | Status | Evidence / Notes |
|---|---|---|
| **Notification pipeline (Issue A)** | **FIXED AND AUTOMATED-TESTED** | `19/19` notification & Web Push tests pass in full suite; `node --check public/sw.js` passes; `pnpm build` passes. Real-browser multi-tab & Web Push E2E check still recommended. |
| **Matrix SAS verification lifecycle (Issue B)** | **IMPLEMENTED, REAL-DEVICE TEST PENDING** | `pnpm test:verification` passes `56/56`; `pnpm build` passes. Live two-device SAS verification against a real Matrix homeserver has not been run in this session. |
| **Storage-lease refresh lock (`P3.1-2`)** | **FIXED AND AUTOMATED-TESTED** | Passed individually (`479.43 ms`) and in both consecutive full `pnpm test` runs (`219/220 pass, 0 fail`). |
| **Synapse entrypoint Python test (Windows)** | **BLOCKED (host env) / NOT APPLICABLE on Windows without PyYAML** | Cleanly probes Python + `PyYAML` and skips explicitly when the local Windows host has no runnable Python with `PyYAML`. Still executes strictly on Linux/WSL. |
| **Real two-device SAS verification** | **IMPLEMENTED, REAL-DEVICE TEST PENDING** | Requires two independent browser profiles and two different pilot accounts over HTTPS or `localhost`. |

---

## 7. Remaining Risks & Blockers

1. **Real two-device SAS testing not yet executed:** The historical `sendToDevice` HTTP 200 / missing `ShowSas` observation must be verified live against the staging/test Matrix homeserver.
2. **Upstream `matrix-js-sdk@45.2.0` tie-break quirk:** If both sides click **Start SAS** simultaneously, `RustSASVerifier.replaceInner` may not re-emit `ShowSas` if callbacks were already populated.
3. **Time-based storage-lease fallback:** When Web Locks are unavailable, an event-loop stall strictly longer than `leaseTtlMs` (6000 ms in production) can still allow lease failover by design.
4. **Windows Python test coverage:** Run `tests/matrixSessionLifecycle.test.mjs` inside Linux/WSL (with PyYAML) to execute the Synapse entrypoint YAML policy assertions end-to-end.

---

## 8. Two-Device Manual Validation Procedure (Two Independent Profiles & Two Pilot Accounts)

Use **two independent browser profiles** signed into **two different pilot accounts** (do not reuse the same account in both profiles). Open DevTools Console on both and filter by `[SA Chat verification]`.

- **A. Happy path (request → accept → SAS → confirm → complete):**
  1. Device A initiates verification in an encrypted DM with Device B (`outgoing-flow-created`).
  2. Confirm Device B receives the prompt promptly without refreshing (`request-received`, `incoming-flow-created`).
  3. Accept on Device B (`request-accepted`); start SAS on Device A (`sas-start-requested`).
  4. Confirm both devices emit `sas-values-displayed` (record `elapsedSinceRequestMs`) and show matching emojis/decimals.
  5. Confirm **They match** on Device A (verify Device B does NOT yet show verified), then confirm **They match** on Device B.
  6. Confirm both emit `verification-completed` / `verification-phase-done` and show `Verification complete`.
- **B. Cancellation initiated by Device A:** Repeat A1–A3, cancel on Device A, confirm both show `Verification cancelled` and remain **unverified**.
- **C. Cancellation initiated by Device B:** Repeat A1–A3, cancel on Device B, confirm both show `Verification cancelled` and remain **unverified**.
- **D. Deliberate SAS mismatch:** Repeat A1–A4, click **They don't match** on one device, confirm cancellation with `m.mismatched_sas` and neither party becomes verified.
- **E. Cross-signing trust after success:** After A6, refresh both browsers and confirm trust state remains verified only where SDK cross-signing confirms it.
- **F. Repeated attempts & stale-flow cleanup:** Run cancel → retry → complete and verify old cancelled flows never block or corrupt the new flow, and no duplicate verification UI appears.
- **If Device B stalls before `sas-values-displayed`:** Capture redacted `[SA Chat verification]` console logs from both devices and `/sync` to-device HTTP status/timing (never share access tokens, SAS values, or keys).

---

## 9. Phase 4 — Responsive UI Cleanup & Remaining Issue Review

### UI Changes Implemented
1. **Composer emoji button hidden on phone & tablet (`src/responsive.css`):**
   - Added `@media (max-width: 1024px), (hover: none) and (pointer: coarse)` collapsing `.matrix-composer` to a 4-column grid (`34px minmax(0, 1fr) 34px 40px`, areas `"attach input schedule send"`) and setting `.matrix-composer > .emoji-compose-toggle { display: none; }`.
   - Updated the narrow mobile rule (`@media (max-width: 760px)`) to the same 4-column grid so it never reverts to a 5-column layout or leaves an empty gap.
   - **Desktop/laptop preserved:** On viewports `> 1024px` with hover + fine pointer, the 5-column composer grid, 36×36 liquid-glass emoji button, and `AnchoredEmojiPicker` remain fully intact and functional.
2. **Search-box keyboard shortcut button removed on all devices (`src/App.tsx`):**
   - Removed `<kbd>⌘ K</kbd>` from `.search-box`.
   - Search `<input>`, icon, placeholder (`"Search conversations"`), filtering, and accessibility remain unchanged. Because `.search-box` is a flex row with `input { flex: 1 }`, no reserved blank space remains.

### Responsive Breakpoint Matrix (CSS / Build Validated — Real-Browser Screenshot Check Pending)
| Viewport Width | Device Class | Emoji Button | Search `<kbd>` | Composer Grid |
|---|---|---|---|---|
| 320px / 375px / 430px | Phones | Hidden | Removed | 4 columns (`attach input schedule send`) |
| 768px / 820px | iPad / tablet portrait | Hidden | Removed | 4 columns |
| 1024px | iPad landscape | Hidden | Removed | 4 columns |
| >1024px (coarse/no-hover touch) | Larger tablets | Hidden | Removed | 4 columns |
| 1280px / 1440px (hover + fine) | Desktop / laptop | **Visible & intact** | Removed | 5 columns (`attach emoji input schedule send`) |

*Note: Visual inspection in a live browser across the listed widths was not executed in this session; the matrix above is verified by CSS media queries, JSX inspection, automated contract tests, and Vite production build output.*

### Remaining Issues Review
- **A. Windows Python / PyYAML test:** `backend/.venv` targets `/usr/bin` (WSL venv) and system Python lacks `PyYAML`. The test cleanly skips on Windows with an explicit reason (`t.skip(...)`) rather than silently passing. To run it locally: execute `tests/matrixSessionLifecycle.test.mjs` inside Linux/WSL with PyYAML installed, or install PyYAML in a native Windows venv and set `$env:PYTHON`.
- **B. Matrix SAS real-device validation:** Remains `IMPLEMENTED, REAL-DEVICE TEST PENDING` until two independent browser profiles and two different pilot accounts complete scenarios A–F above.
- **C. Notification reliability:** Remains `FIXED AND AUTOMATED-TESTED` (`19/19` notification & Web Push tests passing inside `pnpm test`).
- **D. Storage-lease renewal (`src/tabCoordinator.ts`):** `Math.max(15, Math.floor(leaseTtlMs / 4))` yields a 1500 ms renewal interval for the 6000 ms default TTL (negligible storage writes) and passed `P3.1-2` in both consecutive full `pnpm test` runs.

### Phase 4 Exact Automated Validation Results
| Check | Command | Exit Code | Result |
|---|---|---|---|
| Service Worker syntax check | `node --check public/sw.js` | `0` | **PASS** |
| UI refinements suite | `node --experimental-strip-types --test tests/uiRefinements.test.mjs` | `0` | **PASS** — `11/11 pass, 0 fail, 0 skipped` (`600.38 ms`) |
| Verification suite | `pnpm test:verification` | `0` | **PASS** — `56/56 pass, 0 fail, 0 skipped` |
| Full test suite — Run 1 | `pnpm test` | `0` | **PASS** — `220/221 pass, 0 fail, 0 cancelled, 1 skipped` (`23630.49 ms`) |
| Full test suite — Run 2 | `pnpm test` | `0` | **PASS** — `220/221 pass, 0 fail, 0 cancelled, 1 skipped` (`21953.69 ms`) |
| Production build | `pnpm build` (`tsc -b && vite build`) | `0` | **PASS** — `2091` modules transformed (`27.06s`, `dist/` generated) |
| Manifest/lockfile diff | `git diff -- package.json pnpm-lock.yaml pnpm-workspace.yaml` | `0` | **EMPTY** (unchanged) |

*Skipped test in both full runs:* `Synapse entrypoint config-update logic adds session policy defaults safely while preserving secrets` (`# No runnable Windows Python executable with PyYAML found (backend/.venv targets /usr/bin).`).

---

## 10. Phase 5 — Windows Python + PyYAML Test Skip Resolution

### Environment & Isolated Test Venv
- **Base Windows Python discovered:** `C:\Users\Aman\AppData\Local\Python\pythoncore-3.15-64\python.exe` (`Python 3.15.2`, via `py -0p`). Neither `python` nor `py -3` had `PyYAML` installed.
- **Isolated venv created (outside repository):** `C:\Users\Aman\AppData\Local\sa-chat-test-venv\Scripts\python.exe`
- **PyYAML version:** `6.0.5` (`pyyaml-6.0.5-cp315-cp315-win_amd64.whl`)
- **Install source:** Network (PyPI) — `pip cache list` reported `No locally built wheels cached.`
- **WSL venv untouched:** `backend/.venv` was not modified or used.

### Test Interpreter Discovery Hardening (`tests/matrixSessionLifecycle.test.mjs`)
- Added `SA_CHAT_TEST_PYTHON` as the preferred explicit interpreter override (falling back to `PYTHON`, then automatic discovery).
- Validated every candidate by executing `import sys, yaml; print(sys.executable); print(yaml.__version__)`.
- On Windows, explicitly rejects WSL/Linux paths (`^\/(usr|bin|mnt)\/`) and virtual environments whose `pyvenv.cfg` targets a POSIX `home = /...` path.
- Explicit overrides (`SA_CHAT_TEST_PYTHON` / `PYTHON`) **fail loudly** via `assert.fail(...)` instead of silently skipping when invalid.
- Automatic fallback retains clear per-candidate rejection diagnostics and preserves Linux/WSL behavior.

### Phase 5 Exact Validation Results (`SA_CHAT_TEST_PYTHON` set)
| Check | Command | Exit Code | Result |
|---|---|---|---|
| Service Worker syntax check | `node --check public/sw.js` | `0` | **PASS** |
| Targeted Synapse entrypoint Python test | `node --experimental-strip-types --test --test-name-pattern="Synapse entrypoint" tests/matrixSessionLifecycle.test.mjs` | `0` | **PASS** — `1/1 pass, 0 fail, 0 skipped` (`10566.20 ms`) |
| Full `tests/matrixSessionLifecycle.test.mjs` | `node --experimental-strip-types --test tests/matrixSessionLifecycle.test.mjs` | `0` | **PASS** — `32/32 pass, 0 fail, 0 skipped` (`9112.78 ms`) |
| Verification suite | `pnpm test:verification` | `0` | **PASS** — `56/56 pass, 0 fail, 0 skipped` (`1544.36 ms`) |
| Full test suite — Run 1 | `pnpm test` | `0` | **PASS** — `221/221 pass, 0 fail, 0 cancelled, 0 skipped` (`24238.40 ms`) |
| Full test suite — Run 2 | `pnpm test` | `0` | **PASS** — `221/221 pass, 0 fail, 0 cancelled, 0 skipped` (`24671.80 ms`) |
| Production build | `pnpm build` (`tsc -b && vite build`) | `0` | **PASS** — `2091` modules transformed (`28.51s`, `dist/` generated) |
| Manifest/lockfile check | `git diff -- package.json pnpm-lock.yaml pnpm-workspace.yaml backend/requirements.txt backend/pyproject.toml` | `0` | **EMPTY** (unchanged) |

- **Status of Synapse entrypoint Python test:** **FIXED AND AUTOMATED-TESTED** (`221/221` passing, `0` skipped in both consecutive full `pnpm test` runs).
- **Remaining non-automated item:** Live two-device Matrix SAS validation (scenarios A–F above) remains **IMPLEMENTED, REAL-DEVICE TEST PENDING**.
