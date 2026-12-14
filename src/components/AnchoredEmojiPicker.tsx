import { Suspense, lazy, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { X } from 'lucide-react'
import { computePopoverPosition, type PopoverPlacementResult } from '../emojiPickerPosition.ts'
import { GlassLayer, type GlassOptics } from './liquid-glass/glass-layer'

const EmojiPicker = lazy(() => import('emoji-picker-react'))

const PICKER_GLASS_OPTICS: GlassOptics = {
  tintColor: '#09090b',
  borderColor: '#ffffff',
  borderAlpha: 0.16,
  saturation: 1.45,
  refraction: 1.0,
  fresnel: 0.9,
  reflection: 0.8,
  caustic: 0.45,
  dark: {
    tint: 0.72,
    tintColor: '#09090b',
    borderColor: '#ffffff',
    borderAlpha: 0.16,
  },
}

export type AnchoredEmojiPickerProps = {
  open: boolean
  anchorElement: HTMLElement | null
  recentEmojis: string[]
  title?: string
  preferredSide?: 'top' | 'bottom'
  align?: 'start' | 'end'
  panelHeight?: number
  onSelectEmoji: (emoji: string) => void
  onClose: () => void
}

function toUnifiedEmojiIds(emojis: string[]): string[] {
  return emojis
    .map((emoji) =>
      Array.from(emoji)
        .map((character) => character.codePointAt(0)?.toString(16).toUpperCase())
        .filter(Boolean)
        .join('-'),
    )
    .filter(Boolean)
}

export function AnchoredEmojiPicker({
  open,
  anchorElement,
  recentEmojis,
  title = 'Choose emoji',
  preferredSide = 'top',
  align = 'start',
  panelHeight = 324,
  onSelectEmoji,
  onClose,
}: AnchoredEmojiPickerProps) {
  const panelRef = useRef<HTMLDivElement | null>(null)
  const [placement, setPlacement] = useState<PopoverPlacementResult>({
    left: 16,
    top: 16,
    maxHeight: 328,
    placement: preferredSide,
  })

  const updatePosition = useCallback(() => {
    if (!open || !anchorElement || typeof window === 'undefined') return
    const rect = anchorElement.getBoundingClientRect()
    const viewportWidth = window.innerWidth
    const viewportHeight = window.innerHeight
    const fallbackWidth = Math.min(316, Math.max(240, viewportWidth - 24))
    const panelWidth = panelRef.current?.offsetWidth || fallbackWidth
    const measuredHeight = Math.min(328, panelRef.current?.offsetHeight || panelHeight)
    setPlacement(
      computePopoverPosition({
        anchorRect: rect,
        panelWidth,
        panelHeight: measuredHeight,
        viewportWidth,
        viewportHeight,
        preferredSide,
        align,
        offset: 8,
        shiftUp: 10,
        margin: 12,
      }),
    )
  }, [open, anchorElement, panelHeight, preferredSide, align])

  useLayoutEffect(() => {
    if (!open) return
    updatePosition()
  }, [open, updatePosition])

  useEffect(() => {
    if (!open) return
    const onResizeOrScroll = () => updatePosition()
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        onClose()
      }
    }
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null
      if (!target) return
      if (panelRef.current?.contains(target)) return
      if (anchorElement?.contains(target)) return
      onClose()
    }
    window.addEventListener('resize', onResizeOrScroll)
    window.addEventListener('scroll', onResizeOrScroll, true)
    window.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('mousedown', onPointerDown)
    const panelEl = panelRef.current
    const resizeObserver = typeof ResizeObserver !== 'undefined' && panelEl
      ? new ResizeObserver(() => updatePosition())
      : null
    if (resizeObserver && panelEl) {
      resizeObserver.observe(panelEl)
    }
    return () => {
      resizeObserver?.disconnect()
      window.removeEventListener('resize', onResizeOrScroll)
      window.removeEventListener('scroll', onResizeOrScroll, true)
      window.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('mousedown', onPointerDown)
    }
  }, [open, anchorElement, onClose, updatePosition])

  if (!open || !anchorElement || typeof document === 'undefined') return null

  const pickerInnerHeight = Math.max(200, Math.min(272, placement.maxHeight - 52))
  const suggestedIds = toUnifiedEmojiIds(recentEmojis)

  return createPortal(
    <div
      ref={panelRef}
      data-glass-host=""
      className={`anchored-emoji-popover placement-${placement.placement}`}
      role="dialog"
      aria-label={title}
      style={{
        left: `${placement.left}px`,
        top: `${placement.top}px`,
        maxHeight: `${placement.maxHeight}px`,
      }}
      onMouseDown={(event) => event.stopPropagation()}
      onKeyDown={(event) => {
        if (event.key === 'Enter') {
          event.stopPropagation()
        }
      }}
    >
      <GlassLayer
        material="clear"
        tint={0.72}
        blur={12}
        swell={false}
        pull={false}
        except=".anchored-emoji-popover"
        optics={PICKER_GLASS_OPTICS}
      />
      <div className="emoji-compose-heading">
        <strong>{title}</strong>
        <button type="button" aria-label="Close emoji picker" onClick={onClose}>
          <X size={15} />
        </button>
      </div>
      <div className="anchored-emoji-body">
        <Suspense fallback={<div className="emoji-picker-loading">Loading emoji…</div>}>
          <EmojiPicker
            className="sa-chat-emoji-picker"
            colorScheme="dark"
            emojiStyle="native"
            height={pickerInnerHeight}
            width="100%"
            columns={6}
            previewConfig={{ showPreview: false }}
            lazyLoadEmojis
            suggestedEmojis={suggestedIds}
            onEmojiClick={(data) => onSelectEmoji(data.emoji)}
          />
        </Suspense>
      </div>
    </div>,
    document.body,
  )
}
