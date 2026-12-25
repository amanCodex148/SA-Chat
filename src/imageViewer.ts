export const IMAGE_VIEWER_MIN_ZOOM = 1
export const IMAGE_VIEWER_MAX_ZOOM = 5
export const IMAGE_VIEWER_ZOOM_STEP = 0.5

export function clampViewerZoom(scale: number): number {
  if (!Number.isFinite(scale)) return IMAGE_VIEWER_MIN_ZOOM
  return Math.min(IMAGE_VIEWER_MAX_ZOOM, Math.max(IMAGE_VIEWER_MIN_ZOOM, Math.round(scale * 100) / 100))
}

export function computeFitDimensions(
  naturalWidth: number,
  naturalHeight: number,
  viewportWidth: number,
  viewportHeight: number,
  padding = 48,
): { width: number; height: number } {
  const availW = Math.max(120, viewportWidth - padding)
  const availH = Math.max(120, viewportHeight - padding)
  if (naturalWidth <= 0 || naturalHeight <= 0) {
    return { width: availW, height: availH }
  }
  const ratio = Math.min(availW / naturalWidth, availH / naturalHeight, 1)
  return {
    width: Math.round(naturalWidth * ratio),
    height: Math.round(naturalHeight * ratio),
  }
}

export function clampViewerPan(
  panX: number,
  panY: number,
  scale: number,
  fittedWidth: number,
  fittedHeight: number,
  viewportWidth: number,
  viewportHeight: number,
): { x: number; y: number } {
  if (scale <= 1) return { x: 0, y: 0 }
  const maxX = Math.max(0, (fittedWidth * scale - viewportWidth) / 2 + 24)
  const maxY = Math.max(0, (fittedHeight * scale - viewportHeight) / 2 + 24)
  return {
    x: Math.min(maxX, Math.max(-maxX, panX)),
    y: Math.min(maxY, Math.max(-maxY, panY)),
  }
}

export function computeTouchDistance(
  p1: { clientX: number; clientY: number },
  p2: { clientX: number; clientY: number },
): number {
  return Math.hypot(p2.clientX - p1.clientX, p2.clientY - p1.clientY)
}
