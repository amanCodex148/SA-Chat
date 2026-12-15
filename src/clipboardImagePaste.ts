export const SUPPORTED_CLIPBOARD_IMAGE_MIME_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
])

const MIME_TO_EXT: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
}

export type PendingPastedImage = {
  id: string
  file: File
  previewUrl: string
  width: number | null
  height: number | null
}

export type ClipboardImageExtractionResult = {
  files: File[]
  unsupportedTypes: string[]
  hasText: boolean
}

function normalizeClipboardImageFilename(rawName: string | undefined, mimeType: string, timestamp: number, index: number): string {
  const ext = MIME_TO_EXT[mimeType] ?? 'png'
  const trimmed = (rawName ?? '').trim()
  if (trimmed && !/^image\.(png|jpe?g|webp)$/i.test(trimmed)) {
    return trimmed.replace(/[^a-zA-Z0-9._-]/g, '_')
  }
  const suffix = index > 0 ? `-${index + 1}` : ''
  return `screenshot-${timestamp}${suffix}.${ext}`
}

function createNamedImageFile(blob: File | Blob, mimeType: string, timestamp: number, index: number): File {
  const rawName = blob instanceof File ? blob.name : ''
  const safeName = normalizeClipboardImageFilename(rawName, mimeType, timestamp, index)
  if (blob instanceof File && blob.name === safeName && blob.type === mimeType) {
    return blob
  }
  return new File([blob], safeName, {
    type: mimeType,
    lastModified: blob instanceof File && blob.lastModified ? blob.lastModified : timestamp,
  })
}

export function extractClipboardImageFiles(
  clipboardData: Pick<DataTransfer, 'items' | 'files' | 'types'> | null | undefined,
  options: { now?: number } = {},
): ClipboardImageExtractionResult {
  if (!clipboardData) {
    return { files: [], unsupportedTypes: [], hasText: false }
  }

  const now = options.now ?? Date.now()
  const types = Array.from(clipboardData.types ?? [])
  const hasText = types.some((t) => t === 'text/plain' || t === 'text/html')

  const candidates: Array<{ file: File; mimeType: string }> = []
  const unsupportedTypes: string[] = []
  const seenKeys = new Set<string>()

  const items = Array.from(clipboardData.items ?? [])
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]!
    if (item.kind !== 'file') continue
    const mimeType = (item.type || '').toLowerCase()
    const blob = item.getAsFile?.()
    if (!blob) continue
    const effectiveMime = (blob.type || mimeType).toLowerCase()
    if (!SUPPORTED_CLIPBOARD_IMAGE_MIME_TYPES.has(effectiveMime)) {
      if (effectiveMime.startsWith('image/')) unsupportedTypes.push(effectiveMime)
      continue
    }
    const dedupeKey = `${blob.name || 'clipboard'}:${blob.size}:${effectiveMime}:${i}`
    if (seenKeys.has(dedupeKey)) continue
    seenKeys.add(dedupeKey)
    candidates.push({ file: blob, mimeType: effectiveMime })
  }

  // Fallback to clipboardData.files only when items yielded no image candidates (avoids duplicate paste)
  if (candidates.length === 0 && unsupportedTypes.length === 0) {
    const rawFiles = Array.from(clipboardData.files ?? [])
    for (let i = 0; i < rawFiles.length; i += 1) {
      const file = rawFiles[i]!
      const effectiveMime = (file.type || '').toLowerCase()
      if (!SUPPORTED_CLIPBOARD_IMAGE_MIME_TYPES.has(effectiveMime)) {
        if (effectiveMime.startsWith('image/')) unsupportedTypes.push(effectiveMime)
        continue
      }
      const dedupeKey = `${file.name || 'clipboard'}:${file.size}:${effectiveMime}`
      if (seenKeys.has(dedupeKey)) continue
      seenKeys.add(dedupeKey)
      candidates.push({ file, mimeType: effectiveMime })
    }
  }

  const files = candidates.map((entry, idx) =>
    createNamedImageFile(entry.file, entry.mimeType, now, idx),
  )

  return { files, unsupportedTypes, hasText }
}

export function readImageDimensions(url: string): Promise<{ width: number; height: number } | null> {
  if (typeof Image === 'undefined') return Promise.resolve(null)
  return new Promise((resolve) => {
    const img = new Image()
    img.onload = () => {
      if (img.naturalWidth > 0 && img.naturalHeight > 0) {
        resolve({ width: img.naturalWidth, height: img.naturalHeight })
      } else {
        resolve(null)
      }
    }
    img.onerror = () => resolve(null)
    img.src = url
  })
}

export function revokePendingPastedImages(items: readonly PendingPastedImage[]): void {
  for (const item of items) {
    try {
      URL.revokeObjectURL(item.previewUrl)
    } catch {
      // Ignore revoke errors
    }
  }
}
