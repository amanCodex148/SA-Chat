# QA Verification — Clipboard Image Paste & Image Viewer

## Scope

Verified clipboard image paste (`Ctrl + V`), encrypted Matrix attachment upload, recipient auto-decryption, in-chat thumbnail rendering, and the full-screen WhatsApp-style `ImageViewerModal` on branch `qa/feature-by-feature-validation`.

## Automated Unit & Regression Checks

- **Frontend tests:** `pnpm test` (`node --experimental-strip-types --test tests/*.test.mjs`) — **134 passed, 0 failed**.
  - Includes `tests/clipboardImagePaste.test.mjs` covering PNG/JPEG/WebP paste, fallback filename generation, plain-text pass-through, text+image paste, empty clipboard, unsupported MIME rejection, `items`/`files` deduplication, Blob URL revocation, `computeFitDimensions`, `clampViewerZoom`, `clampViewerPan`, `computeTouchDistance`, and `App.tsx`/`ImageViewerModal.tsx` integration wiring.
- **TypeScript:** `pnpm exec tsc -b` — **passed (0 errors)**.
- **Production build:** `pnpm run build` — **passed**.
- **Whitespace / patch hygiene:** `git diff --check` — **passed (0 issues)**.
- **Backend pytest:** `backend\.venv\Scripts\python.exe -m pytest` — **26 passed, 5 skipped** (live PostgreSQL/Redis integration tests skipped in host-only run).

## Live Two-Profile Staging E2EE Browser Verification

Executed against isolated `sachat-staging` (`https://localhost:9443`) using two separate headless Microsoft Edge profiles and two disposable Matrix accounts (`@imgsender_1797353723655:localhost` and `@imgrecip_1797353723655:localhost`):

1. **Clipboard Paste & Preview (Sender):** Dispatched a `ClipboardEvent('paste')` containing a `120x80` PNG image into the composer `<textarea>`; verified `defaultPrevented === true` and `.composer-image-preview-card` displayed `screenshot-1797353789658.png 120×80 · 1 KB`.
2. **Encrypted Send:** Submitted the form without text; verified encrypted upload completed and the preview strip cleared.
3. **Auto-Decryption & Thumbnail (Recipient):** Verified Profile B automatically decrypted the `m.image` attachment into a `blob:https` URL and rendered `.chat-image-thumb` at `120x80`.
4. **Full-Screen Viewer Controls:** Opened `ImageViewerModal` (`role="dialog"`), verified `100%` initial zoom, zoomed in twice to `200%`, captured screenshot evidence, reset zoom to `100%`, and closed with `Escape`.

## Status

- **VERIFIED** locally (unit tests, TypeScript, production build, backend pytest, and live two-profile staging E2EE browser test).
- `sachat-staging` was stopped cleanly after verification without modifying or deleting any Docker volumes.
