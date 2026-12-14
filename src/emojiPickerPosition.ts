export type PopoverRectLike = {
  left: number
  top: number
  right: number
  bottom: number
  width: number
  height: number
}

export type PopoverPlacementOptions = {
  anchorRect: PopoverRectLike
  panelWidth: number
  panelHeight: number
  viewportWidth: number
  viewportHeight: number
  preferredSide?: 'top' | 'bottom'
  align?: 'start' | 'end'
  offset?: number
  shiftUp?: number
  margin?: number
}

export type PopoverPlacementResult = {
  left: number
  top: number
  maxHeight: number
  placement: 'top' | 'bottom'
}

/**
 * Compute viewport-clamped fixed coordinates anchored to a trigger element's bounding rect,
 * flipping vertically when the preferred side lacks space.
 */
export function computePopoverPosition({
  anchorRect,
  panelWidth,
  panelHeight,
  viewportWidth,
  viewportHeight,
  preferredSide = 'top',
  align = 'start',
  offset = 8,
  shiftUp = 0,
  margin = 12,
}: PopoverPlacementOptions): PopoverPlacementResult {
  const safeWidth = Math.max(200, Math.min(panelWidth, viewportWidth - margin * 2))
  const maxHeight = Math.max(180, viewportHeight - margin * 2)
  const effectiveHeight = Math.min(panelHeight, maxHeight)

  const topOffset = offset + Math.max(0, shiftUp)
  const spaceAbove = anchorRect.top - margin - topOffset
  const spaceBelow = viewportHeight - anchorRect.bottom - margin - offset

  let placement: 'top' | 'bottom' = preferredSide
  if (preferredSide === 'top' && spaceAbove < effectiveHeight && spaceBelow > spaceAbove) {
    placement = 'bottom'
  } else if (preferredSide === 'bottom' && spaceBelow < effectiveHeight && spaceAbove > spaceBelow) {
    placement = 'top'
  }

  const rawTop = placement === 'top'
    ? anchorRect.top - topOffset - effectiveHeight
    : anchorRect.bottom + offset

  const rawLeft = align === 'end'
    ? anchorRect.right - safeWidth
    : anchorRect.left

  const left = Math.max(margin, Math.min(rawLeft, viewportWidth - safeWidth - margin))
  const top = Math.max(margin, Math.min(rawTop, viewportHeight - effectiveHeight - margin))

  return {
    left: Math.round(left),
    top: Math.round(top),
    maxHeight: Math.round(maxHeight),
    placement,
  }
}
