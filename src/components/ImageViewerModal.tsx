import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { ChevronLeft, ChevronRight, Download, RotateCcw, X, ZoomIn, ZoomOut } from 'lucide-react'
import {
  IMAGE_VIEWER_MAX_ZOOM,
  IMAGE_VIEWER_MIN_ZOOM,
  IMAGE_VIEWER_ZOOM_STEP,
  clampViewerPan,
  clampViewerZoom,
  computeFitDimensions,
  computeTouchDistance,
} from '../imageViewer'

export type ViewerImageItem = {
  id: string
  url: string
  filename: string
  senderName?: string
  timestamp?: number
}

type ImageViewerModalProps = {
  images: readonly ViewerImageItem[]
  activeIndex: number
  onChangeIndex: (nextIndex: number) => void
  onClose: () => void
}

export function ImageViewerModal({ images, activeIndex, onChangeIndex, onClose }: ImageViewerModalProps) {
  const activeImage = images[activeIndex] ?? null
  const dialogRef = useRef<HTMLDivElement | null>(null)
  const closeButtonRef = useRef<HTMLButtonElement | null>(null)
  const previousFocusRef = useRef<HTMLElement | null>(null)

  const [scale, setScale] = useState(IMAGE_VIEWER_MIN_ZOOM)
  const [pan, setPan] = useState({ x: 0, y: 0 })
  const [naturalSize, setNaturalSize] = useState({ width: 0, height: 0 })
  const [viewportSize, setViewportSize] = useState(() => ({
    width: typeof window !== 'undefined' ? window.innerWidth : 1280,
    height: typeof window !== 'undefined' ? window.innerHeight : 800,
  }))
  const [dragging, setDragging] = useState(false)
  const dragOriginRef = useRef<{ clientX: number; clientY: number; panX: number; panY: number } | null>(null)
  const pinchOriginRef = useRef<{ distance: number; scale: number } | null>(null)

  useEffect(() => {
    previousFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    closeButtonRef.current?.focus()

    return () => {
      document.body.style.overflow = previousOverflow
      previousFocusRef.current?.focus?.()
    }
  }, [])

  useEffect(() => {
    const onResize = () => {
      setViewportSize({ width: window.innerWidth, height: window.innerHeight })
    }
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])

  useEffect(() => {
    setScale(IMAGE_VIEWER_MIN_ZOOM)
    setPan({ x: 0, y: 0 })
    setNaturalSize({ width: 0, height: 0 })
  }, [activeImage?.id])

  const fittedSize = useMemo(
    () =>
      computeFitDimensions(
        naturalSize.width || 800,
        naturalSize.height || 600,
        viewportSize.width,
        Math.max(240, viewportSize.height - 112),
      ),
    [naturalSize.height, naturalSize.width, viewportSize.height, viewportSize.width],
  )

  const applyZoomAndClamp = useCallback(
    (nextScaleRaw: number, nextPanRaw = pan) => {
      const nextScale = clampViewerZoom(nextScaleRaw)
      setScale(nextScale)
      if (nextScale <= IMAGE_VIEWER_MIN_ZOOM) {
        setPan({ x: 0, y: 0 })
        return
      }
      setPan(
        clampViewerPan(
          nextPanRaw.x,
          nextPanRaw.y,
          nextScale,
          fittedSize.width,
          fittedSize.height,
          viewportSize.width,
          viewportSize.height,
        ),
      )
    },
    [fittedSize.height, fittedSize.width, pan, viewportSize.height, viewportSize.width],
  )

  const zoomIn = useCallback(() => {
    applyZoomAndClamp(scale + IMAGE_VIEWER_ZOOM_STEP)
  }, [applyZoomAndClamp, scale])

  const zoomOut = useCallback(() => {
    applyZoomAndClamp(scale - IMAGE_VIEWER_ZOOM_STEP)
  }, [applyZoomAndClamp, scale])

  const resetZoom = useCallback(() => {
    setScale(IMAGE_VIEWER_MIN_ZOOM)
    setPan({ x: 0, y: 0 })
  }, [])

  const hasPrev = activeIndex > 0
  const hasNext = activeIndex < images.length - 1

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        onClose()
        return
      }
      if (event.key === 'ArrowLeft' && hasPrev) {
        event.preventDefault()
        onChangeIndex(activeIndex - 1)
        return
      }
      if (event.key === 'ArrowRight' && hasNext) {
        event.preventDefault()
        onChangeIndex(activeIndex + 1)
        return
      }
      if (event.key === '+' || event.key === '=') {
        event.preventDefault()
        zoomIn()
        return
      }
      if (event.key === '-') {
        event.preventDefault()
        zoomOut()
        return
      }
      if (event.key === '0') {
        event.preventDefault()
        resetZoom()
        return
      }
      if (event.key === 'Tab' && dialogRef.current) {
        const focusables = Array.from(
          dialogRef.current.querySelectorAll<HTMLElement>(
            'button:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])',
          ),
        )
        if (focusables.length === 0) return
        const first = focusables[0]
        const last = focusables[focusables.length - 1]
        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault()
          last.focus()
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault()
          first.focus()
        }
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [activeIndex, hasNext, hasPrev, onChangeIndex, onClose, resetZoom, zoomIn, zoomOut])

  if (!activeImage) return null

  const canPan = scale > IMAGE_VIEWER_MIN_ZOOM
  const zoomPercent = Math.round(scale * 100)

  return createPortal(
    <div
      ref={dialogRef}
      className="image-viewer-overlay"
      role="dialog"
      aria-modal="true"
      aria-label={`Image viewer: ${activeImage.filename}`}
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          onClose()
        }
      }}
    >
      <div className="image-viewer-topbar">
        <div className="image-viewer-meta">
          <span className="image-viewer-filename">{activeImage.filename}</span>
          {(activeImage.senderName || images.length > 1) && (
            <span className="image-viewer-submeta">
              {activeImage.senderName ? activeImage.senderName : ''}
              {activeImage.senderName && images.length > 1 ? ' · ' : ''}
              {images.length > 1 ? `${activeIndex + 1} of ${images.length}` : ''}
            </span>
          )}
        </div>
        <div className="image-viewer-controls" role="toolbar" aria-label="Image viewer controls">
          <button
            type="button"
            className="image-viewer-btn"
            onClick={zoomOut}
            disabled={scale <= IMAGE_VIEWER_MIN_ZOOM}
            aria-label="Zoom out"
            title="Zoom out (-)"
          >
            <ZoomOut size={18} />
          </button>
          <span className="image-viewer-zoom-readout" aria-live="polite">
            {zoomPercent}%
          </span>
          <button
            type="button"
            className="image-viewer-btn"
            onClick={zoomIn}
            disabled={scale >= IMAGE_VIEWER_MAX_ZOOM}
            aria-label="Zoom in"
            title="Zoom in (+)"
          >
            <ZoomIn size={18} />
          </button>
          <button
            type="button"
            className="image-viewer-btn"
            onClick={resetZoom}
            disabled={scale === IMAGE_VIEWER_MIN_ZOOM && pan.x === 0 && pan.y === 0}
            aria-label="Reset zoom"
            title="Reset zoom (0)"
          >
            <RotateCcw size={18} />
          </button>
          <a
            className="image-viewer-btn"
            href={activeImage.url}
            download={activeImage.filename}
            aria-label={`Download ${activeImage.filename}`}
            title="Download image"
          >
            <Download size={18} />
          </a>
          <button
            ref={closeButtonRef}
            type="button"
            className="image-viewer-btn image-viewer-close"
            onClick={onClose}
            aria-label="Close image viewer"
            title="Close (Escape)"
          >
            <X size={18} />
          </button>
        </div>
      </div>

      <div
        className={`image-viewer-stage${canPan ? ' zoomable' : ''}${dragging ? ' dragging' : ''}`}
        onWheel={(event) => {
          event.preventDefault()
          const delta = event.deltaY < 0 ? IMAGE_VIEWER_ZOOM_STEP * 0.5 : -IMAGE_VIEWER_ZOOM_STEP * 0.5
          applyZoomAndClamp(scale + delta)
        }}
        onPointerDown={(event) => {
          if (!canPan || event.button !== 0) return
          event.currentTarget.setPointerCapture(event.pointerId)
          setDragging(true)
          dragOriginRef.current = {
            clientX: event.clientX,
            clientY: event.clientY,
            panX: pan.x,
            panY: pan.y,
          }
        }}
        onPointerMove={(event) => {
          if (!dragging || !dragOriginRef.current) return
          const nextX = dragOriginRef.current.panX + (event.clientX - dragOriginRef.current.clientX)
          const nextY = dragOriginRef.current.panY + (event.clientY - dragOriginRef.current.clientY)
          setPan(
            clampViewerPan(
              nextX,
              nextY,
              scale,
              fittedSize.width,
              fittedSize.height,
              viewportSize.width,
              viewportSize.height,
            ),
          )
        }}
        onPointerUp={(event) => {
          if (dragging) {
            event.currentTarget.releasePointerCapture(event.pointerId)
          }
          setDragging(false)
          dragOriginRef.current = null
        }}
        onPointerCancel={() => {
          setDragging(false)
          dragOriginRef.current = null
        }}
        onTouchStart={(event) => {
          if (event.touches.length === 2) {
            pinchOriginRef.current = {
              distance: computeTouchDistance(event.touches[0], event.touches[1]),
              scale,
            }
          }
        }}
        onTouchMove={(event) => {
          if (event.touches.length === 2 && pinchOriginRef.current && pinchOriginRef.current.distance > 0) {
            event.preventDefault()
            const currentDistance = computeTouchDistance(event.touches[0], event.touches[1])
            const ratio = currentDistance / pinchOriginRef.current.distance
            applyZoomAndClamp(pinchOriginRef.current.scale * ratio)
          }
        }}
        onTouchEnd={(event) => {
          if (event.touches.length < 2) {
            pinchOriginRef.current = null
          }
        }}
        onClick={(event) => {
          if (event.target === event.currentTarget && !canPan) {
            onClose()
          }
        }}
      >
        {hasPrev && (
          <button
            type="button"
            className="image-viewer-nav image-viewer-prev"
            onClick={(event) => {
              event.stopPropagation()
              onChangeIndex(activeIndex - 1)
            }}
            aria-label="Previous image"
          >
            <ChevronLeft size={24} />
          </button>
        )}

        <img
          src={activeImage.url}
          alt={activeImage.filename}
          className="image-viewer-img"
          draggable={false}
          style={{
            width: `${fittedSize.width}px`,
            height: `${fittedSize.height}px`,
            transform: `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${scale})`,
          }}
          onLoad={(event) => {
            const target = event.currentTarget
            if (target.naturalWidth > 0 && target.naturalHeight > 0) {
              setNaturalSize({ width: target.naturalWidth, height: target.naturalHeight })
            }
          }}
          onDoubleClick={(event) => {
            event.stopPropagation()
            if (scale > IMAGE_VIEWER_MIN_ZOOM) {
              resetZoom()
            } else {
              applyZoomAndClamp(2)
            }
          }}
        />

        {hasNext && (
          <button
            type="button"
            className="image-viewer-nav image-viewer-next"
            onClick={(event) => {
              event.stopPropagation()
              onChangeIndex(activeIndex + 1)
            }}
            aria-label="Next image"
          >
            <ChevronRight size={24} />
          </button>
        )}
      </div>
    </div>,
    document.body,
  )
}
