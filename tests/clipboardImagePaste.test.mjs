import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  SUPPORTED_CLIPBOARD_IMAGE_MIME_TYPES,
  extractClipboardImageFiles,
  revokePendingPastedImages,
} from '../src/clipboardImagePaste.ts'
import {
  IMAGE_VIEWER_MAX_ZOOM,
  IMAGE_VIEWER_MIN_ZOOM,
  clampViewerPan,
  clampViewerZoom,
  computeFitDimensions,
  computeTouchDistance,
} from '../src/imageViewer.ts'

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function makeClipboard({ items = [], files = [], types = [] }) {
  return {
    items,
    files,
    types,
  }
}

test('extractClipboardImageFiles extracts PNG screenshot with generated safe filename', () => {
  const pngFile = new File([new Uint8Array([137, 80, 78, 71])], 'image.png', { type: 'image/png' })
  const clipboard = makeClipboard({
    types: ['Files'],
    items: [
      {
        kind: 'file',
        type: 'image/png',
        getAsFile: () => pngFile,
      },
    ],
  })

  const result = extractClipboardImageFiles(clipboard, { now: 1734200000000 })
  assert.equal(result.files.length, 1)
  assert.equal(result.files[0].type, 'image/png')
  assert.equal(result.files[0].name, 'screenshot-1734200000000.png')
  assert.deepEqual(result.unsupportedTypes, [])
  assert.equal(result.hasText, false)
})

test('extractClipboardImageFiles supports JPEG and WebP and preserves real filenames', () => {
  const jpeg = new File([new Uint8Array([1, 2, 3])], 'photo.jpg', { type: 'image/jpeg' })
  const webp = new File([new Uint8Array([4, 5, 6])], 'graphic.webp', { type: 'image/webp' })
  const clipboard = makeClipboard({
    types: ['Files'],
    items: [
      { kind: 'file', type: 'image/jpeg', getAsFile: () => jpeg },
      { kind: 'file', type: 'image/webp', getAsFile: () => webp },
    ],
  })

  const result = extractClipboardImageFiles(clipboard, { now: 1734200000123 })
  assert.equal(result.files.length, 2)
  assert.equal(result.files[0].name, 'photo.jpg')
  assert.equal(result.files[1].name, 'graphic.webp')
})

test('extractClipboardImageFiles ignores plain text paste', () => {
  const clipboard = makeClipboard({
    types: ['text/plain'],
    items: [
      { kind: 'string', type: 'text/plain', getAsFile: () => null },
    ],
  })

  const result = extractClipboardImageFiles(clipboard)
  assert.equal(result.files.length, 0)
  assert.equal(result.hasText, true)
  assert.deepEqual(result.unsupportedTypes, [])
})

test('extractClipboardImageFiles handles text + image paste together', () => {
  const png = new File([new Uint8Array([1, 2])], 'clip.png', { type: 'image/png' })
  const clipboard = makeClipboard({
    types: ['text/plain', 'Files'],
    items: [
      { kind: 'string', type: 'text/plain', getAsFile: () => null },
      { kind: 'file', type: 'image/png', getAsFile: () => png },
    ],
  })

  const result = extractClipboardImageFiles(clipboard, { now: 12345 })
  assert.equal(result.hasText, true)
  assert.equal(result.files.length, 1)
  assert.equal(result.files[0].name, 'clip.png')
})

test('extractClipboardImageFiles handles empty or null clipboard safely', () => {
  assert.deepEqual(extractClipboardImageFiles(null), { files: [], unsupportedTypes: [], hasText: false })
  assert.deepEqual(extractClipboardImageFiles(makeClipboard({})), { files: [], unsupportedTypes: [], hasText: false })
})

test('extractClipboardImageFiles rejects unsupported image formats', () => {
  const svg = new File(['<svg/>'], 'icon.svg', { type: 'image/svg+xml' })
  const clipboard = makeClipboard({
    types: ['Files'],
    items: [
      { kind: 'file', type: 'image/svg+xml', getAsFile: () => svg },
    ],
  })

  const result = extractClipboardImageFiles(clipboard)
  assert.equal(result.files.length, 0)
  assert.deepEqual(result.unsupportedTypes, ['image/svg+xml'])
  assert.equal(SUPPORTED_CLIPBOARD_IMAGE_MIME_TYPES.has('image/svg+xml'), false)
})

test('extractClipboardImageFiles deduplicates identical image present in both items and files', () => {
  const bytes = new Uint8Array([10, 20, 30, 40])
  const f1 = new File([bytes], 'image.png', { type: 'image/png', lastModified: 999 })
  const f2 = new File([bytes], 'image.png', { type: 'image/png', lastModified: 999 })
  const clipboard = makeClipboard({
    types: ['Files'],
    items: [{ kind: 'file', type: 'image/png', getAsFile: () => f1 }],
    files: [f2],
  })

  const result = extractClipboardImageFiles(clipboard, { now: 555 })
  assert.equal(result.files.length, 1)
})

test('revokePendingPastedImages revokes every preview Blob URL', () => {
  const revoked = []
  const originalRevoke = URL.revokeObjectURL
  URL.revokeObjectURL = (url) => {
    revoked.push(url)
  }
  try {
    revokePendingPastedImages([
      {
        id: '1',
        file: new File([new Uint8Array([1])], 'a.png', { type: 'image/png' }),
        previewUrl: 'blob:https://localhost/1',
        width: 100,
        height: 100,
      },
      {
        id: '2',
        file: new File([new Uint8Array([2])], 'b.webp', { type: 'image/webp' }),
        previewUrl: 'blob:https://localhost/2',
        width: 200,
        height: 150,
      },
    ])
    assert.deepEqual(revoked, ['blob:https://localhost/1', 'blob:https://localhost/2'])
  } finally {
    URL.revokeObjectURL = originalRevoke
  }
})

test('imageViewer helpers clamp zoom, compute fit dimensions, clamp pan, and measure pinch distance', () => {
  assert.equal(clampViewerZoom(0.2), IMAGE_VIEWER_MIN_ZOOM)
  assert.equal(clampViewerZoom(99), IMAGE_VIEWER_MAX_ZOOM)
  assert.equal(clampViewerZoom(2.25), 2.25)

  const fit = computeFitDimensions(2000, 1000, 1000, 800, 40)
  assert.equal(fit.width, 960)
  assert.equal(fit.height, 480)

  const unzoomedPan = clampViewerPan(150, -200, 1, 800, 600, 1000, 800)
  assert.deepEqual(unzoomedPan, { x: 0, y: 0 })

  const zoomedPan = clampViewerPan(5000, -5000, 3, 800, 600, 1000, 800)
  assert.deepEqual(zoomedPan, { x: 724, y: -524 })

  assert.equal(computeTouchDistance({ clientX: 0, clientY: 0 }, { clientX: 3, clientY: 4 }), 5)
})

test('App.tsx and ImageViewerModal.tsx wire encrypted clipboard paste and accessible viewer controls', () => {
  const appSource = fs.readFileSync(path.join(rootDir, 'src/App.tsx'), 'utf8')
  const viewerSource = fs.readFileSync(path.join(rootDir, 'src/components/ImageViewerModal.tsx'), 'utf8')

  assert.match(appSource, /onPaste=\{\(event\) => void handleComposerPaste\(event\)\}/)
  assert.match(appSource, /composer-image-previews/)
  assert.match(appSource, /validateEncryptedAttachmentFile/)
  assert.match(appSource, /sendEncryptedFile/)
  assert.match(appSource, /decryptRoomAttachment/)
  assert.match(appSource, /chat-image-thumb/)
  assert.match(appSource, /<ImageViewerModal/)

  assert.match(viewerSource, /role="dialog"/)
  assert.match(viewerSource, /aria-modal="true"/)
  assert.match(viewerSource, /event\.key === 'Escape'/)
  assert.match(viewerSource, /onWheel=/)
  assert.match(viewerSource, /onTouchMove=/)
  assert.match(viewerSource, /onDoubleClick=/)
})
