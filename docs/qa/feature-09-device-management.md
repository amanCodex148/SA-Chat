# Feature 09 QA Report — Device Management

- **Feature:** Device Management (own-device listing, renaming, SAS verification, UIA revocation, remote contact device aliases/hiding, multi-device & multi-tab isolation)
- **Branch:** `qa/feature-by-feature-validation`
- **Baseline:** `c00eab7` (includes Features 01–08: `18f47a5`, `85b40a6`, `8c6cf2c`, `4afea8f`, `6814806`, `698cd69`, `0f715b8`, `c00eab7`)
- **Classification:** **PASS** (with QR verification explicitly unsupported as documented below)

---

## 1. Device Architecture

### Key Components
- **`src/matrixDevices.ts`**:
  - `inferDevicePlatformLabel(displayName, isCurrent)`: derives platform label for own devices.
  - `normalizeDeviceDisplayName(displayName)`: trims whitespace, rejects empty/whitespace-only names, rejects names > 128 characters, and preserves Unicode characters.
  - `fetchMatrixDevicesMetadata(client)`: fetches `client.getDevices()` metadata (`display_name`, `last_seen_ip`, `last_seen_ts`).
  - `assertOwnDeviceActionAllowed(ownUserId, targetUserId)`: enforces strict ownership check so Matrix server rename/revocation APIs cannot target another user's devices.
  - `guardCurrentDeviceRevocation(targetDeviceId, currentDeviceId, allowCurrentDevice)`: blocks accidental self-revocation unless `allowCurrentDevice: true` is explicitly passed after user acknowledgment.
  - `renameMatrixDevice` & `revokeMatrixDevice` & `revokeOtherMatrixDevices`: execute `PUT /_matrix/client/v3/devices/{deviceId}` / `DELETE /_matrix/client/v3/devices/{deviceId}` via `executeWithPasswordUia`.
- **`src/matrixUia.ts`**:
  - `executeWithPasswordUia`: handles Matrix User-Interactive Authentication (`m.login.dummy` and `m.login.password`) with up to 5 retry attempts without storing or logging passwords.
- **`src/matrixVerification.ts`**:
  - `MatrixVerificationService`: combines `crypto.getUserDeviceInfo(userIds, true)` and `fetchMatrixDevicesMetadata` for device listing, enforces single-flight `inFlightDeviceActions` locking per `rename:` / `revoke:` key, manages SAS (`m.sas.v1`) verification lifecycle, and explicitly rejects QR verification (`ShowReciprocateQr`).
- **`src/contactDevicePreferences.ts`**:
  - Client-only `localStorage` aliases and hidden-device flags scoped strictly by `[viewerUserId, contactUserId, deviceId]` (`isOwnMatrixDevice`, `buildContactDevicePreferenceKey`). Does not alter Matrix server names or cross-signing trust.
- **`src/components/DeviceVerificationDialog.tsx`**:
  - Renders `Sessions & devices` dialog: current session persistence mode, current Matrix device, device list with trust badges, inline rename form (`.verification-device-rename`), revocation confirmation + self-revocation acknowledgment checkbox, UIA password prompt (`Matrix account password`), SAS emoji/decimal comparison, and three-dot menu for remote contact aliases/hiding.
- **`backend/app/routes/devices.py`**:
  - Legacy FastAPI `/api/v1/devices/*` endpoints; verified unused by the active Matrix frontend (`backend/tests/test_devices_and_uploads.py` passes 2/2).

### Matrix Device vs. Browser Tab Distinction
- **Matrix Device:** Created per login session (`SAWEB_<hex>`), registered on Synapse with its own `access_token`, `device_id`, and isolated IndexedDB Rust Crypto store (`cryptoDatabasePrefixFor`). Revoking a Matrix device invalidates its token on Synapse (`401 M_UNKNOWN_TOKEN` on `/whoami`, `/refresh`, `/sync`) without affecting other active Matrix devices.
- **Browser Tab (`MatrixTabCoordinator`):** Multiple tabs in the same browser profile share one Matrix `device_id` and coordinate crypto/sync leadership via `Promise.withResolvers()` lock handoff without spawning duplicate Matrix devices.

---

## 2. Functional, UIA & Multi-Device Test Matrix

| Scenario | Verification Method | Result |
| --- | --- | --- |
| List all own E2EE devices & identify current device | Unit (`tests/matrixVerification.test.mjs`) + Two-Edge live UI (`edge-device-qa.mjs`) | PASS |
| Identify genuine second device (Device B in separate browser profile) | Live Edge two-browser test (`SAWEB_1f698c222d64c7d1aa8f`) | PASS |
| Rename current device with Unicode (`QA Edge Laptop 💻`, `QA Device A 💻`) | Live staging integration (`tests/matrixDeviceManagement.test.mjs`) + Live Edge UI (`edge-device-qa.mjs`) | PASS |
| Persist renamed device across page reload | Live Edge UI reload + re-open `Sessions & devices` | PASS |
| Reject empty, whitespace-only, and >128-char device names | Unit (`tests/matrixDeviceManagement.test.mjs`) | PASS |
| Remote contact device local alias & hide/restore (account-isolated) | Unit (`tests/contactDeviceManagement.test.mjs`) | PASS |
| SAS verification lifecycle (start, emoji/decimal match, cancel, mismatch, timeout) | Unit (`tests/matrixVerification.test.mjs`) | PASS |
| Self-revocation guard (`guardCurrentDeviceRevocation` & checkbox ack) | Unit (`tests/matrixDeviceManagement.test.mjs` & `tests/contactDeviceManagement.test.mjs`) | PASS |
| UIA password challenge: wrong password rejected (`401` + `"Incorrect password"` UI feedback) | Live staging (`tests/matrixDeviceManagement.test.mjs`) + Live Edge UI (`edge-device-qa.mjs`) | PASS |
| UIA password retry with correct password revokes Device B (`200`) | Live staging + Live Edge UI (`edge-device-qa.mjs`) | PASS |
| Revoked Device B `/whoami`, `/refresh`, `/sync` return `401`; Device A remains `200` | Live staging (`tests/matrixDeviceManagement.test.mjs` & `edge-device-qa.mjs`) | PASS |
| Revoked Device B removed from UI device list | Live Edge UI (`edge-device-qa.mjs`, `stillThereInUI = false`) | PASS |
| Desktop (`1280×800`) and Mobile (`375×812`) responsive overflow | Live Edge UI (`desktop=0px`, `mobile=0px`) | PASS |

---

## 3. Security Findings

- **Ownership enforcement:** `assertOwnDeviceActionAllowed` prevents calling Matrix server device rename/revocation APIs on another user's devices.
- **UIA enforcement:** Device revocation requires Matrix UIA (`m.login.password` or `m.login.dummy` when allowed) via `executeWithPasswordUia`; wrong credentials return `401` and never revoke devices.
- **No credential persistence:** Passwords are held only in local React/function scope during the UIA call and are never written to `localStorage`, `sessionStorage`, or diagnostic logs.
- **Cross-account isolation:** Remote contact aliases and hidden devices are keyed by `[viewerUserId, contactUserId, deviceId]` and never alter Matrix trust or server device names.
- **Self-revocation safeguard:** `guardCurrentDeviceRevocation` blocks revoking the active device unless explicitly acknowledged (`allowCurrentDevice: true`), which triggers full local session & crypto cleanup on confirmation.

---

## 4. Regression Results

1. **Frontend unit & component tests (`pnpm test`):**
   - `116` passed, `0` failed, `0` skipped — **exit code 0**
2. **TypeScript check & production build (`pnpm exec tsc -b && pnpm run build`):**
   - **exit code 0**
3. **Live staging device management + verification + contact device suite (`$env:SA_CHAT_STAGING_URL='http://localhost:5179'; node --experimental-strip-types --test tests/matrixDeviceManagement.test.mjs tests/matrixVerification.test.mjs tests/contactDeviceManagement.test.mjs`):**
   - `23` passed, `0` failed — **exit code 0**
4. **Backend devices pytest (`.\backend\.venv\Scripts\python.exe -m pytest backend/tests/test_devices_and_uploads.py -q`):**
   - `2` passed, `0` failed — **exit code 0**
5. **Two-browser Edge live staging acceptance (`edge-device-qa.mjs`):**
   - All checks passed (Device B creation, device list visibility, `1280×800` & `375×812` `0px` overflow, Unicode rename + reload persistence, UIA wrong-password feedback, UIA right-password revocation, Synapse `401` on Device B, UI removal) — **exit code 0**

---

## 5. Unsupported Features & Limitations

- **QR Code Verification (`ShowReciprocateQr`):** Explicitly unsupported and rejected in `src/matrixVerification.ts`. Only SAS (`m.sas.v1`) emoji/decimal verification is supported.
- **E2EE Device Visibility:** `MatrixVerificationService` lists devices registered in Rust Crypto (`crypto.getUserDeviceInfo`), so non-E2EE raw API logins without uploaded device keys are not shown as E2EE devices in the dialog.
