# Feature 02 — User Registration QA Report

**Classification:** PASS  
**QA Branch:** `qa/feature-by-feature-validation`  
**Baseline Commit:** `18f47a5` (`test(auth): verify and harden Matrix password sign-in`)

---

## 1. Actual Registration Architecture & Supported Method

- **Implemented & Intended Method:** **Invite-only Matrix Registration using Matrix Registration Tokens** (`m.login.registration_token` / `org.matrix.msc3231.login.registration_token` UIA) directly against Synapse (`/_matrix/client/v3/register`).
- **Frontend Flow:**
  - `AuthScreen` in `src/App.tsx` switches to registration mode (`mode="register"`) and collects `displayName`, `username`, `password` (12–128 chars), `inviteToken`, and `rememberMe`.
  - `authenticate()` guards against concurrent submissions (`authSubmittingRef`) and delegates to `registerMatrix()` in `src/matrixChat.ts`.
  - `registerMatrix()` validates inputs, resolves a tab/remembered device ID via `resolveLoginDeviceId()`, drives `matrix-js-sdk` `InteractiveAuth` (`m.login.registration_token` / `org.matrix.msc3231.login.registration_token`), saves the sanitized `MatrixSession` to `sessionStorage`, sets the initial display name, and triggers `connectMatrix()` (`whoami` + `initRustCrypto` + `startMatrixSync`).
- **Synapse Configuration (`ops/matrix/homeserver.yaml` & staging `/data/homeserver.yaml`):**
  - `enable_registration: true`
  - `enable_registration_without_verification: false`
  - `registration_requires_token: true`
  - `registration_shared_secret_path: /data/registration_shared_secret` (supports admin-created accounts via `register_new_matrix_user`).
- **Legacy FastAPI `/api/v1/auth/register` (`backend/app/routes/auth.py`):**
  - Intentionally disabled by default (`legacy_registration_enabled=False`), returning HTTP 403 (`"Account registration is handled through SA Chat Matrix with an invitation token"`). Not used by the SA Chat web client.

---

## 2. Disposable Staging Accounts & Lifecycle

- `qa_f02_admin` (`@qa_f02_admin:localhost`): Disposable Synapse admin created in `sachat-staging-synapse-1` to mint `QA_F02_VALID_TOKEN` (10 uses, 1h TTL) and `QA_F02_EXPIRED_TOKEN` (expired after 2s).
- `qa_f02_user1` (`@qa_f02_user1:localhost`): Registered via browser UI (`QA_F02_VALID_TOKEN`) during baseline testing; verified device init, account info, sign-out, and re-login.
- `qa_f02_user2` (`@qa_f02_user2:localhost`): Registered via browser UI (`QA_F02_VALID_TOKEN`) during post-fix retest; verified E2EE direct room creation and encrypted messaging (`m.room.encrypted`) with `@qa_f01_basic:localhost`, sign-out, and re-login.

---

## 3. Functional & Browser Test Matrix

| # | Scenario | Result | Notes |
|---|----------|--------|-------|
| 1 | Valid registration with valid invite token (`QA_F02_VALID_TOKEN`) | PASS | `POST /_matrix/client/v3/register` UIA -> 200; `qa_f02_user1` & `qa_f02_user2` created |
| 2 | Invalid invite token (`INVALID_TOKEN_999`) | PASS | `HTTP 401` -> `"The invitation token is invalid or expired."` |
| 3 | Expired invite token (`QA_F02_EXPIRED_TOKEN`) | PASS | `HTTP 401` -> `"The invitation token is invalid or expired."` |
| 4 | Missing invite token | PASS | Native `required` + `validateMatrixRegistrationInput()` |
| 5 | Duplicate username (`qa_f01_basic`) | PASS | `HTTP 400 M_USER_IN_USE` -> `"That username is already taken. Choose another username or sign in."` |
| 6 | Invalid username (`@bad:user`, uppercase, spaces) | PASS | Blocked client-side with 0 `/register` requests |
| 7 | Empty username | PASS | Blocked by native `required` + `validateMatrixRegistrationInput()` |
| 8 | Whitespace-only username / display name (`"   "`) | PASS | Blocked client-side with 0 `/register` requests |
| 9 | Empty password | PASS | Blocked by native `required` + `validateMatrixRegistrationInput()` |
| 10 | Password below minimum length (< 12 chars) | PASS | Enforced by `minLength={12}` & `validateMatrixRegistrationInput()` |
| 11 | Invalid homeserver response (missing token/device) | PASS | Unit-tested; rejects without saving partial session |
| 12 | Homeserver unavailable (503) / Network interruption | PASS | Unit-tested via `formatMatrixRegistrationError()` |
| 13 | Repeated / duplicate submission | PASS | Prevented by `authSubmittingRef` + disabled submit button |
| 14 | Registration after earlier failed attempt | PASS | `qa_f02_user2` succeeded after invalid/duplicate/expired failures |
| 15 | Immediate login after registration | PASS | Signed out and signed back in as `qa_f02_user1` and `qa_f02_user2` |
| 16 | Responsive layout (`375x812`, `1280x800`) & Tab order | PASS | No horizontal overflow; 8-control Tab order verified |

---

## 4. Security Findings

- **Server-side token enforcement:** Verified against live staging Synapse (`/_matrix/client/v3/register` returns 401 UIA requiring `m.login.registration_token` in every flow; invalid and expired tokens are rejected with 401).
- **No secret/password persistence or leakage:** Verified passwords are not written to `localStorage`, `sessionStorage`, or URLs; error messages no longer expose `MatrixError: [status]` or homeserver URLs.
- **No partial session on failure:** Failed registration or incomplete server payload leaves `sessionStorage` and `localStorage` empty.
- **Legacy backend registration:** Confirmed `/api/v1/auth/register` remains disabled (`403`) via `backend/tests/test_auth_and_sessions.py`.
- **Transport security:** HTTPS / secure-context enforcement preserved.

---

## 5. Defects Discovered & Fixes Implemented

1. **P2 — Raw `MatrixError` and homeserver URL leakage in registration errors**
   - **Root cause:** `registerMatrix()` in `src/matrixChat.ts` did not catch/format `InteractiveAuth` / `MatrixError` exceptions.
   - **Fix:** Added `formatMatrixRegistrationError()` in `src/matrixChat.ts` and wrapped `interactiveAuth.attemptAuth()` and `stateUpdated` errors.
2. **P2 — Missing client-side validation for whitespace-only display name/username, invalid localpart syntax, and password bounds**
   - **Root cause:** HTML5 `required` allowed `"   "`, and `registerMatrix()` sent `@bad:user` and `"   "` to Synapse.
   - **Fix:** Added `validateMatrixRegistrationInput()` in `src/matrixChat.ts` and updated the register-mode field label in `src/App.tsx` to `"Username"`.
3. **P2 — Non-fatal `setDisplayName` failure could abort after `saveSession()`**
   - **Root cause:** `authenticated.setDisplayName()` had `try ... finally` without `catch` after `saveSession(session)` had already persisted the session.
   - **Fix:** Caught transient `setDisplayName` errors in `registerMatrix()` so the newly registered session is returned cleanly.

---

## 6. Matrix Device & E2EE Initialization Results

- New account `@qa_f02_user2:localhost` registered device `SAWEB_...` on Synapse and initialized Rust Crypto (`/keys/upload`, `/keys/query`, `/sync` -> 200).
- Secret Storage and Server Key Backup remained unconfigured (`Not configured`) until explicitly set up by the user; no existing identities were overwritten.
- Created an encrypted direct room (`!XInU7Qi-8Jx31alsXx_YzSoNqDJ4C04V09D3gOuEiZk`) with `@qa_f01_basic:localhost`, waited for peer join, and sent an encrypted message (`PUT .../send/m.room.encrypted/...` -> HTTP 200, visible in timeline).

---

## 7. Regression Verification

- `pnpm test`: **100/100 passed** (exit code `0`).
- `pnpm exec tsc -b`: **passed** (exit code `0`).
- `pnpm run build`: **passed** (exit code `0`).
- `backend/.venv/Scripts/python.exe -m pytest backend/tests/test_auth_and_sessions.py -q`: **6/6 passed** (exit code `0`).
- `$env:SA_CHAT_STAGING_URL='http://localhost:5179'; node --experimental-strip-types --test tests/matrixRegistration.test.mjs tests/matrixPasswordSignIn.test.mjs`: **12/12 passed** (exit code `0`).
- Live browser acceptance tests against rebuilt `sachat-staging-web-1`: **all passed**.

---

## 8. Remaining Limitations

- Live browser testing against `sachat-staging` ran via a local HTTP-to-HTTPS test proxy (`http://localhost:5179` -> `https://localhost:9443`) because Caddy's `tls internal` self-signed CA is not trusted in the sandboxed webview browser.
- HTTP 503 homeserver unavailability, `M_LIMIT_EXCEEDED` rate limiting, and network interruption mid-registration were verified via unit tests in `tests/matrixRegistration.test.mjs` rather than terminating Synapse mid-request.
- Minor pre-existing observation outside Feature 02: during sign-out, an in-flight `PUT .../typing/...` request occasionally races with `/logout` and logs `"Unable to refresh token - no refresh token or OAuth2 client config"` in the browser console.
