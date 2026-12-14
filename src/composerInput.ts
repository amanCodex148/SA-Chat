export type ComposerKeyDownEventLike = {
  key: string
  shiftKey: boolean
  isComposing?: boolean
  keyCode?: number
  nativeEvent?: {
    isComposing?: boolean
    keyCode?: number
  }
  preventDefault: () => void
  currentTarget: {
    form?: {
      requestSubmit: () => void
    } | null
  }
}

/**
 * Handle Enter submission in the chat composer while protecting IME character conversion
 * (including Safari WebKit's out-of-order keydown where keyCode === 229).
 */
export function handleComposerKeyDown(event: ComposerKeyDownEventLike, sendOnEnter: boolean): boolean {
  if (event.key !== 'Enter' || !sendOnEnter || event.shiftKey) return false
  if (event.isComposing || event.nativeEvent?.isComposing || event.keyCode === 229 || event.nativeEvent?.keyCode === 229) {
    return false
  }
  event.preventDefault()
  event.currentTarget.form?.requestSubmit()
  return true
}
