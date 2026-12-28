# SA Chat — PWA-08: Final Production Acceptance Report

- **Production URL:** https://sachat.me
- **Deployment source:** `b29e52a91d2839bad8643abb73a1b6daf0ac94ea` (Merge PR #14)
- **Active production web container:** `sachat-prod-web-1` (`fb0682a6c35666f10817be8bd9b32ebff4229dd93c7f0522e6a52f19b0eec2ac`)
- **Final status:** **PASS**
- **Assessment basis:** PWA-08 deployment evidence, the owner's live Cloudflare purge verification, and the owner's authenticated Microsoft Edge B1–B5 acceptance results.

---

## 1. Executive Summary

PWA-08 is accepted for the tested production environment.

The production web container was deployed from the exact merged PWA commit. The deployment report recorded the web container as healthy with zero restarts, while the four other production containers and all six persistent volumes remained unchanged. The stale Cloudflare cache entry for `/icons/icon-192.png` was subsequently purged and verified as a real PNG response. The owner also completed all authenticated browser acceptance checks B1–B5 successfully.

No further deployment or application configuration change was required to complete this acceptance assessment.

## 2. Deployment Identity and Rollback

| Item | Accepted evidence |
|---|---|
| Source commit | `b29e52a91d2839bad8643abb73a1b6daf0ac94ea` |
| Compose project | `sachat-prod` |
| Target service | `web` only (`--no-deps --force-recreate web`) |
| New image | `sachat-prod-web:latest` / `sachat-prod-web:b29e52a` |
| New image ID | `sha256:e5ee6133429577b7c84b2057858fc26cb4e4210b5d2bf253a4400b97def32815` |
| New web container | `fb0682a6c35666f10817be8bd9b32ebff4229dd93c7f0522e6a52f19b0eec2ac` |
| Web health | `healthy`; zero restarts in deployment report |
| Preserved rollback tag | `sachat-prod-web:pre-pwa08-20261228` |
| Rollback image ID | `sha256:16ab2ba4b1129689d35f711ee4a5f92e696b206d0386644bf32e4b91ea4ef0d3` |

The deployment report records that the isolated detached worktree was used for the exact source commit and then removed. The original `H:\SA Chat` checkout and historical untracked files were preserved.

## 3. Cloudflare Cache Purge — PASS

The single-URL Custom Purge was completed for exactly:

`https://sachat.me/icons/icon-192.png`

The owner supplied the subsequent PowerShell `curl.exe` response:

| Field | Verified result |
|---|---|
| HTTP status | `200 OK` |
| Content-Type | `image/png` |
| Content-Length | `46654` bytes |
| Cloudflare cache status | `MISS` |
| Last-Modified | `Mon, 28 Dec 2026 09:11:39 GMT` |
| Origin path indicator | `via: 1.1 Caddy` |
| Security headers | CSP, HSTS, `nosniff`, `DENY`, `no-referrer`, and Permissions-Policy present |

The prior stale cached `text/html` fallback was no longer served. No whole-zone or global cache purge was performed.

## 4. Live Production Endpoint Acceptance — 10/10 PASS

The earlier PWA-08 production endpoint probes passed nine endpoints; the remaining `/icons/icon-192.png` endpoint subsequently passed after the scoped Cloudflare purge.

| Endpoint | Expected content type | Result |
|---|---|---|
| `/` | `text/html` | PASS — serves the PWA application bundle |
| `/site.webmanifest` | `application/manifest+json` | PASS |
| `/sw.js` | `application/javascript` | PASS — 12,932 bytes; `Service-Worker-Allowed: /`; no-cache/no-store policy |
| `/favicon.ico` | `image/x-icon` | PASS |
| `/favicon.svg` | `image/svg+xml` | PASS |
| `/icons/icon-192.png` | `image/png` | PASS — 46,654 bytes; Cloudflare `MISS` after purge |
| `/icons/icon-512.png` | `image/png` | PASS |
| `/icons/icon-512-maskable.png` | `image/png` | PASS |
| `/icons/apple-touch-icon.png` | `image/png` | PASS |
| `/_matrix/client/versions` | `application/json` | PASS |

Security headers were observed intact in the production endpoint checks, including:

- Content-Security-Policy
- Strict-Transport-Security (`max-age=31536000; includeSubDomains`)
- X-Content-Type-Options (`nosniff`)
- X-Frame-Options (`DENY`)
- Referrer-Policy (`no-referrer`)
- Permissions-Policy

## 5. Authenticated Microsoft Edge Acceptance — PASS

Browser acceptance was performed by the owner using the existing authenticated Edge profile. The results below are owner-reported test outcomes; they are not inferred from HTTP probes.

| Check | Result | Evidence reported by owner |
|---|---|---|
| B1 — Session continuity | PASS | Existing account, session and chats loaded correctly |
| B2 — Matrix and E2EE messaging | PASS | Device A → Device B received and decrypted; Device B → Device A received and decrypted; no unexpected encryption or device-verification errors |
| B3 — Device Lock | PASS | Lock screen appeared; existing unlock method worked; session and chats remained available afterward |
| B4 — Service Worker | PASS | Worker active; scope `/` and script `/sw.js` correct; normal reload succeeded |
| B4b — Update now / Later | PASS | Owner reported both update actions behaved successfully |
| B5 — PWA manifest and icons | PASS | Manifest and icons recognized in Edge |
| B5 — Installability and Settings | PASS | Edge installability recognized; Settings → Install App reported expected state |
| B5 — Standalone launch | PASS | Installed app opened in standalone mode |

No browser data clearing, account sign-out, Service Worker unregistering, device re-verification, or recovery-key reset was part of the reported acceptance sequence.

## 6. Production Isolation — PASS

The PWA-08 deployment report recorded the following backend services as unchanged, healthy, and with zero restarts:

- `sachat-prod-caddy-1`
- `sachat-prod-synapse-1`
- `sachat-prod-matrix-postgres-1`
- `sachat-prod-sygnal-1`

All six production volumes were reported intact:

- `sachat_prod_caddy_config`
- `sachat_prod_caddy_data`
- `sachat_prod_matrix_postgres_data`
- `sachat_prod_sygnal_data`
- `sachat_prod_sygnal_public`
- `sachat_prod_synapse_data`

## 7. Final Acceptance Decision

**FINAL STATUS: PASS**

All previously identified PWA-08 acceptance limitations have been closed:

1. The stale Cloudflare cache entry for `/icons/icon-192.png` was purged and the live response returned `200 image/png` with the expected 46,654-byte content length.
2. The owner reported successful completion of B1–B5 in the existing authenticated Microsoft Edge profile, including two-way E2EE message decryption, Device Lock, Service Worker behavior, update prompt behavior, PWA installability, and standalone launch.
3. The deployment report's production isolation checks passed, with backend containers and persistent volumes unchanged.

The preserved rollback image should remain available under the existing rollback tag in accordance with the project's normal release-retention policy.

**Scope note:** This report accepts the tested PWA-08 production deployment and the owner-reported Edge acceptance results. It does not claim independent testing on Chrome, Android, iOS, or macOS, nor live Web Push delivery immediately after an update; those remain outside the reported acceptance evidence.

---

**Report status:** Final; published in PR #15.
**This PR publishes the final acceptance documentation only. No additional production deployment or configuration changes were performed.**
