# SA Chat — PWA-02: Manifest, Application Icons & Branding Report

**Date:** 2026-12-28
**Repository:** `H:\SA Chat`
**Branch:** `integrate/beta-e2ee-v1-into-main`
**Baseline Commit:** `332b6d5d21aa22280d8ab78c1d578960dcef9a98`
**Mode:** Local implementation only (no commit, push, merge, PR, staging deploy, or production deploy)
**Final Verdict:** **`PWA-02 PASS`**

---

## 1. Files Added or Modified

### Added (9)
- `public/site.webmanifest` (`725` B)
- `public/icons/icon-master.svg` (`1,760` B)
- `public/icons/icon-192.png` (`46,654` B)
- `public/icons/icon-512.png` (`266,301` B)
- `public/icons/icon-512-maskable.png` (`265,794` B)
- `public/icons/apple-touch-icon.png` (`39,395` B)
- `public/favicon.svg` (`1,068` B)
- `public/favicon.ico` (`7,669` B — multi-size `16×16`, `32×32`, `48×48` PNG-in-ICO)
- `tests/pwaManifest.test.mjs`

### Modified (3)
- `index.html`
- `ops/nginx/prod.conf`
- `nginx.conf`

### Report Added (1)
- `docs/SA_CHAT_PWA_02_MANIFEST_BRANDING_REPORT.md`

All 11 pre-existing untracked files (10 historical reports + `ops/caddy/Caddyfile.backup`) remain untouched.

---

## 2. Final `public/site.webmanifest` Properties

```json
{
  "id": "/",
  "name": "SA Chat",
  "short_name": "SA Chat",
  "description": "Private end-to-end encrypted Matrix messaging.",
  "start_url": "/",
  "scope": "/",
  "display": "standalone",
  "orientation": "any",
  "theme_color": "#000000",
  "background_color": "#050705",
  "prefer_related_applications": false,
  "icons": [
    { "src": "/icons/icon-192.png", "sizes": "192x192", "type": "image/png", "purpose": "any" },
    { "src": "/icons/icon-512.png", "sizes": "512x512", "type": "image/png", "purpose": "any" },
    { "src": "/icons/icon-512-maskable.png", "sizes": "512x512", "type": "image/png", "purpose": "maskable" }
  ]
}
```

---

## 3. Icon Dimensions, Formats & Visual Verification

Generated locally with **zero new dependencies** from editable vector master `public/icons/icon-master.svg` (rendered via Microsoft Edge HTML5 `<canvas>` and packed into ICO with Node.js). Every PNG header (`\x89PNG\r\n\x1a\n` + `IHDR`) and exact pixel dimension was binary-verified and visually inspected:

| Asset | Format | Exact Dimensions | Bytes | Purpose / Design |
|---|---|---:|---:|---|
| `public/icons/icon-192.png` | PNG (RGBA) | `192 × 192` | `46,654` | Standard PWA icon (rounded squircle) |
| `public/icons/icon-512.png` | PNG (RGBA) | `512 × 512` | `266,301` | Standard PWA icon (rounded squircle) |
| `public/icons/icon-512-maskable.png` | PNG (opaque) | `512 × 512` | `265,794` | Adaptive Android maskable icon (full-bleed dark square, emblem scaled inside safe zone) |
| `public/icons/apple-touch-icon.png` | PNG (opaque) | `180 × 180` | `39,395` | Apple iOS home-screen icon (full-bleed dark square) |
| `public/favicon.svg` | SVG | `64 × 64` viewBox | `1,068` | Crisp vector favicon with simplified bold stroke |
| `public/favicon.ico` | ICO (PNG-in-ICO) | `16×16, 32×32, 48×48` | `7,669` | Multi-resolution legacy/desktop favicon fallback |
| `public/icons/icon-master.svg` | SVG | `512 × 512` viewBox | `1,760` | Editable vector source master |

---

## 4. Branding & Color Choices (Derived from `src/themes/themeTokens.css`)

- **Default theme (`amoled-black`):**
  - `--t-bg-primary: #000000` (`theme_color`)
  - Deep emerald-tinted dark launch base: `#050705` (`background_color`)
  - Radial subtle glow: `#1d2f1e` → `#0b100a` → `#050705`
  - Monogram accent gradient: `#c3d7bb` → `#96bb8b` (`--t-success`) → `#6e8c66` (matching `--t-accent: #91a985`)
  - Hairline rim border: `#415d40` / `#223121`
- Minimal geometric `S` monogram — no clipart, no tiny text, no third-party lookalike branding.

---

## 5. `index.html` & Nginx Configuration

### `index.html`
- Updated viewport: `width=device-width, initial-scale=1.0, viewport-fit=cover`.
- Added `<link rel="manifest" href="/site.webmanifest" />`.
- Added `<link rel="icon" type="image/svg+xml" href="/favicon.svg" />` and `<link rel="icon" type="image/x-icon" href="/favicon.ico" sizes="16x16 32x32 48x48" />`.
- Added `<link rel="apple-touch-icon" sizes="180x180" href="/icons/apple-touch-icon.png" />`.
- Added `mobile-web-app-capable`, `apple-mobile-web-app-capable`, `apple-mobile-web-app-title` (`SA Chat`), and `apple-mobile-web-app-status-bar-style` (`black-translucent`).

### `ops/nginx/prod.conf` & `nginx.conf`
Added exact-match `location = /site.webmanifest`:
- `try_files $uri =404;` (never silently serves `index.html`)
- `default_type application/manifest+json;`
- `Cache-Control "no-cache" always;`
- Preserves all security headers (`X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY`, `Permissions-Policy: camera=(), microphone=(), geolocation=()`, `Content-Security-Policy $sa_csp_policy`).

---

## 6. Validation Results

| Check | Result |
|---|---|
| `node --experimental-strip-types --test tests/pwaManifest.test.mjs` | **`PASS`** — **5/5 passed, 0 failed** |
| Full frontend test suite (`pnpm test`) | **`PASS`** — **291 tests: 290 passed, 0 failed, 1 skipped** (PyYAML WSL venv check) |
| TypeScript + Vite build (`pnpm run build`) | **`PASS`** — **exit 0** (`35.44s`, `2,093` modules, `dist/index.html` `1.15 kB`) |
| `git diff --check` | **`PASS`** — **exit 0** |
| `dist/` PWA asset check | **`PASS`** — `site.webmanifest`, `favicon.svg`, `favicon.ico`, `sw.js`, and all 5 `icons/*` files copied cleanly by Vite |
| `docker compose` prod config validation | **`PASS`** — exit `0` |
| `docker compose` staging config validation | **`PASS`** — exit `0` |

---

## 7. Security & Preservation Confirmations

- **`public/sw.js`:** **Untouched** (`11,867` B, zero `fetch` handler, push-only).
- **`src/webPush.ts` / Matrix E2EE / Device Lock:** **Untouched**.
- **No new packages / no `vite-plugin-pwa` / no second Service Worker.**
- **Production (`https://sachat.me`) & staging (`https://localhost:9443/`):** **Untouched**.
- **No commits, pushes, merges, PRs, beta tokens, or invitations.**

---

## 8. Outstanding Items (Next Phases)

- **PWA-03:** In-app `beforeinstallprompt` / `appinstalled` / `display-mode: standalone` detection + Install SA Chat button + iOS Add-to-Home-Screen instructions.
- **PWA-04:** Optional Service Worker update UX / static offline navigation fallback (keeping `/_matrix/*` strictly uncached).
- **PWA-05 / PWA-06:** Cross-platform install & staging acceptance testing.

**Verdict: `PWA-02 PASS`** — Ready for owner review and separate authorization before starting PWA-03.
