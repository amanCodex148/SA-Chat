# Clipboard Image Paste & Full-Screen Image Viewer

## Overview

SA Chat supports pasting images directly from the clipboard (`Ctrl + V`) into the encrypted message composer, auto-decrypting incoming `m.image` attachments into in-chat thumbnails, and viewing decrypted images in a WhatsApp-style full-screen viewer.

## Architecture

### 1. Clipboard Paste Pipeline (`src/clipboardImagePaste.ts`, `src/App.tsx`)

- **Supported MIME types:** `image/png`, `image/jpeg`, `image/webp` (`SUPPORTED_CLIPBOARD_IMAGE_MIME_TYPES`).
- **Extraction & deduplication:** `extractClipboardImageFiles(clipboardData)` reads `clipboardData.items` and `clipboardData.files`, deduplicates identical files across both collections, ignores plain text paste (`files.length === 0` returns without calling `preventDefault()`), and assigns safe fallback names (`screenshot-<timestamp>.<ext>`) when the clipboard provides generic or missing filenames.
- **Validation & preview:** Each pasted file is validated with `validateEncryptedAttachmentFile` (`MAX_ATTACHMENT_BYTES = 100 * 1024 * 1024`) before creating a temporary `URL.createObjectURL(file)` preview and reading natural dimensions via `readImageDimensions`.
- **Lifecycle & cleanup:** Pending preview Blob URLs are revoked via `URL.revokeObjectURL` / `revokePendingPastedImages` when removed individually, after successful encrypted upload, on room switch, on workspace reset, or on component unmount. Failed uploads remain in the preview strip so the user can retry without losing their image.

### 2. End-to-End Encrypted Transport (`src/matrixChat.ts`, `src/App.tsx`)

- Pasted images are never sent as plaintext or routed through FastAPI.
- Submitting the composer with pending images delegates to `sendFiles` -> `sendEncryptedFile`, encrypting each image client-side with AES-CTR-256 + SHA-256 before uploading ciphertext to Matrix media storage and sending the encrypted `m.image` event.
- If typed text accompanies pasted images, the text is sent through `sendEncryptedText` after the attachment upload loop.

### 3. In-Chat Thumbnails & Full-Screen Viewer (`src/imageViewer.ts`, `src/components/ImageViewerModal.tsx`)

- Incoming `m.image` attachments are automatically decrypted via `decryptRoomAttachment` into tracked `downloads` Blob URLs (with loading/cancel and error/retry states).
- Thumbnails render with `object-fit: cover` (`max-width: 280px; max-height: 280px` desktop, `220px x 240px` mobile).
- Clicking a decrypted thumbnail opens `ImageViewerModal` via `createPortal`:
  - Fit-to-screen initial scale (`computeFitDimensions`).
  - Zoom controls (`+`, `-`, `0` reset, mouse wheel, double-click, touch pinch-to-zoom) clamped between `1x` and `5x` (`clampViewerZoom`).
  - Drag-to-pan when zoomed beyond `1x`, clamped to viewport bounds (`clampViewerPan`).
  - `ArrowLeft` / `ArrowRight` navigation across decrypted images in the active conversation.
  - `Escape` to close, focus trap, focus restoration to the triggering element, body scroll lock, and `prefers-reduced-motion` support.
