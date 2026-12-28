export type PwaInstallStatus =
  | 'idle'
  | 'prompt_available'
  | 'prompting'
  | 'accepted'
  | 'dismissed'
  | 'installed'
  | 'error'

export type PwaInstallUiMode =
  | 'installed'
  | 'prompt_available'
  | 'ios_instructions'
  | 'unsupported'

export interface BeforeInstallPromptEventLike extends Event {
  prompt(): Promise<void>
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform?: string }>
}

export type PwaInstallState = {
  isInstalled: boolean
  isStandalone: boolean
  canInstall: boolean
  isIOS: boolean
  showIOSInstructions: boolean
  installStatus: PwaInstallStatus
  errorMessage: string
}

export type PwaInstallEnv = {
  window?: Pick<Window, 'addEventListener' | 'removeEventListener' | 'matchMedia'> | null
  navigator?: (Partial<Navigator> & { standalone?: boolean }) | null
}

/**
 * Detect iOS and iPadOS Safari-class devices, including iPadOS desktop-mode user agents
 * that report "Macintosh" alongside multi-touch hardware, without falsely matching ordinary macOS.
 */
export function detectIOSPlatform(
  nav: (Partial<Navigator> & { standalone?: boolean }) | null | undefined = typeof navigator !== 'undefined' ? navigator : null,
): boolean {
  if (!nav) return false
  const ua = typeof nav.userAgent === 'string' ? nav.userAgent : ''
  const platform = typeof nav.platform === 'string' ? nav.platform : ''
  const maxTouchPoints = typeof nav.maxTouchPoints === 'number' ? nav.maxTouchPoints : 0
  if (/iPhone|iPad|iPod/i.test(ua)) return true
  if ((/Macintosh/i.test(ua) || platform === 'MacIntel') && maxTouchPoints > 1) return true
  return false
}

/**
 * Detect whether SA Chat is currently running as an installed standalone PWA
 * via standard display-mode media query or legacy iOS `navigator.standalone`.
 */
export function detectStandaloneMode(
  win: Pick<Window, 'matchMedia'> | null | undefined = typeof window !== 'undefined' ? window : null,
  nav: (Partial<Navigator> & { standalone?: boolean }) | null | undefined = typeof navigator !== 'undefined' ? navigator : null,
): boolean {
  if (nav?.standalone === true) return true
  if (win && typeof win.matchMedia === 'function') {
    try {
      return Boolean(win.matchMedia('(display-mode: standalone)').matches)
    } catch {
      return false
    }
  }
  return false
}

export function getInstallUiMode(state: PwaInstallState): PwaInstallUiMode {
  if (state.isInstalled || state.isStandalone) return 'installed'
  if (state.canInstall) return 'prompt_available'
  if (state.showIOSInstructions) return 'ios_instructions'
  return 'unsupported'
}

export type PwaInstallController = {
  getState: () => PwaInstallState
  subscribe: (listener: (state: PwaInstallState) => void) => () => void
  install: () => Promise<'accepted' | 'dismissed' | 'unavailable' | 'error'>
  dispose: () => void
}

/**
 * Reusable, side-effect-safe PWA installation controller.
 * - Keeps deferred `beforeinstallprompt` strictly in memory (never localStorage).
 * - Never triggers `prompt()` automatically.
 * - Only marks `isInstalled = true` on `appinstalled` or verified standalone display mode.
 */
export function createPwaInstallController(env: PwaInstallEnv = {}): PwaInstallController {
  const win = env.window === undefined ? (typeof window !== 'undefined' ? window : null) : env.window
  const nav = env.navigator === undefined ? (typeof navigator !== 'undefined' ? navigator : null) : env.navigator

  const listeners = new Set<(state: PwaInstallState) => void>()
  let deferredPrompt: BeforeInstallPromptEventLike | null = null
  let promptInFlight = false
  let appInstalledEventSeen = false
  let disposed = false

  const isIOS = detectIOSPlatform(nav)
  let isStandalone = detectStandaloneMode(win, nav)

  let state: PwaInstallState = buildState('idle', '')

  function buildState(baseStatus: PwaInstallStatus, errorMessage: string): PwaInstallState {
    const installed = appInstalledEventSeen || isStandalone
    const canInstall = !installed && deferredPrompt !== null
    const showIOSInstructions = !installed && !canInstall && isIOS
    const installStatus: PwaInstallStatus = installed
      ? 'installed'
      : baseStatus === 'installed'
        ? 'idle'
        : baseStatus
    return {
      isInstalled: installed,
      isStandalone,
      canInstall,
      isIOS,
      showIOSInstructions,
      installStatus,
      errorMessage: installed ? '' : errorMessage,
    }
  }

  function emit(nextStatus: PwaInstallStatus = state.installStatus, nextError = state.errorMessage) {
    state = buildState(nextStatus, nextError)
    for (const listener of listeners) {
      listener(state)
    }
  }

  const onBeforeInstallPrompt = (event: Event) => {
    if (disposed) return
    event.preventDefault()
    deferredPrompt = event as BeforeInstallPromptEventLike
    emit('prompt_available', '')
  }

  const onAppInstalled = () => {
    if (disposed) return
    appInstalledEventSeen = true
    deferredPrompt = null
    isStandalone = detectStandaloneMode(win, nav)
    emit('installed', '')
  }

  const mediaQuery: MediaQueryList | null = win && typeof win.matchMedia === 'function'
    ? (() => {
        try {
          return win.matchMedia('(display-mode: standalone)')
        } catch {
          return null
        }
      })()
    : null

  const onDisplayModeChange = (event: MediaQueryListEvent | { matches: boolean }) => {
    if (disposed) return
    isStandalone = Boolean(event?.matches) || (nav as { standalone?: boolean } | null)?.standalone === true
    if (isStandalone) {
      deferredPrompt = null
      emit('installed', '')
    } else {
      emit(deferredPrompt ? 'prompt_available' : 'idle', '')
    }
  }

  if (win && typeof win.addEventListener === 'function') {
    win.addEventListener('beforeinstallprompt', onBeforeInstallPrompt)
    win.addEventListener('appinstalled', onAppInstalled)
  }
  if (mediaQuery) {
    if (typeof mediaQuery.addEventListener === 'function') {
      mediaQuery.addEventListener('change', onDisplayModeChange)
    } else if (typeof (mediaQuery as { addListener?: (fn: typeof onDisplayModeChange) => void }).addListener === 'function') {
      ;(mediaQuery as { addListener: (fn: typeof onDisplayModeChange) => void }).addListener(onDisplayModeChange)
    }
  }

  async function install(): Promise<'accepted' | 'dismissed' | 'unavailable' | 'error'> {
    if (disposed || promptInFlight || state.isInstalled || !deferredPrompt) {
      return 'unavailable'
    }
    const promptEvent = deferredPrompt
    promptInFlight = true
    deferredPrompt = null
    emit('prompting', '')
    try {
      await promptEvent.prompt()
      const choice = await promptEvent.userChoice
      if (disposed) return choice?.outcome === 'accepted' ? 'accepted' : 'dismissed'
      if (choice?.outcome === 'accepted') {
        // Wait for actual `appinstalled` event before claiming installed.
        emit(appInstalledEventSeen || isStandalone ? 'installed' : 'accepted', '')
        return 'accepted'
      }
      emit('dismissed', '')
      return 'dismissed'
    } catch (error) {
      if (!disposed) {
        const msg = error instanceof Error && error.message
          ? error.message.slice(0, 140)
          : 'The browser could not open the installation prompt.'
        emit('error', msg)
      }
      return 'error'
    } finally {
      promptInFlight = false
    }
  }

  function dispose() {
    if (disposed) return
    disposed = true
    deferredPrompt = null
    listeners.clear()
    if (win && typeof win.removeEventListener === 'function') {
      win.removeEventListener('beforeinstallprompt', onBeforeInstallPrompt)
      win.removeEventListener('appinstalled', onAppInstalled)
    }
    if (mediaQuery) {
      if (typeof mediaQuery.removeEventListener === 'function') {
        mediaQuery.removeEventListener('change', onDisplayModeChange)
      } else if (typeof (mediaQuery as { removeListener?: (fn: typeof onDisplayModeChange) => void }).removeListener === 'function') {
        ;(mediaQuery as { removeListener: (fn: typeof onDisplayModeChange) => void }).removeListener(onDisplayModeChange)
      }
    }
  }

  return {
    getState: () => state,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    install,
    dispose,
  }
}
