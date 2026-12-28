export const PWA_ACTIVATE_UPDATE_MESSAGE = 'SA_CHAT_ACTIVATE_UPDATE'

export type PwaUpdateStatus =
  | 'idle'
  | 'update_available'
  | 'dismissed'
  | 'updating'
  | 'error'

export type PwaUpdateState = {
  status: PwaUpdateStatus
  hasWaitingWorker: boolean
  isUpdating: boolean
  errorMessage: string
}

export type ServiceWorkerLike = {
  state?: string
  postMessage: (message: unknown) => void
  addEventListener?: (type: string, listener: EventListenerOrEventListenerObject) => void
  removeEventListener?: (type: string, listener: EventListenerOrEventListenerObject) => void
}

export type ServiceWorkerRegistrationLike = {
  waiting?: ServiceWorkerLike | null
  installing?: ServiceWorkerLike | null
  active?: ServiceWorkerLike | null
  update?: () => Promise<void>
  addEventListener?: (type: string, listener: EventListenerOrEventListenerObject) => void
  removeEventListener?: (type: string, listener: EventListenerOrEventListenerObject) => void
}

export type ServiceWorkerContainerLike = {
  controller?: ServiceWorkerLike | null
  addEventListener?: (type: string, listener: EventListenerOrEventListenerObject) => void
  removeEventListener?: (type: string, listener: EventListenerOrEventListenerObject) => void
}

export type PwaUpdateEnv = {
  registration: ServiceWorkerRegistrationLike
  serviceWorker?: ServiceWorkerContainerLike | null
  window?: Pick<Window, 'addEventListener' | 'removeEventListener'> | null
  document?: Pick<Document, 'visibilityState' | 'addEventListener' | 'removeEventListener'> | null
  reload?: () => void
  /**
   * Safety check window to report a recoverable error if `controllerchange` does not fire
   * after sending `SA_CHAT_ACTIVATE_UPDATE`. Never auto-reloads on timeout.
   */
  activationTimeoutMs?: number
}

export type PwaUpdateController = {
  getState: () => PwaUpdateState
  subscribe: (listener: (state: PwaUpdateState) => void) => () => void
  checkForUpdate: () => Promise<void>
  activateUpdate: () => boolean
  dismissUpdate: () => void
  retryUpdate: () => boolean
  dispose: () => void
}

export function createPwaUpdateController(env: PwaUpdateEnv): PwaUpdateController {
  const reg = env.registration
  const swContainer = env.serviceWorker === undefined
    ? (typeof navigator !== 'undefined' && 'serviceWorker' in navigator ? navigator.serviceWorker : null)
    : env.serviceWorker
  const win = env.window === undefined ? (typeof window !== 'undefined' ? window : null) : env.window
  const doc = env.document === undefined ? (typeof document !== 'undefined' ? document : null) : env.document
  const reload = env.reload ?? (() => {
    if (typeof window !== 'undefined' && typeof window.location?.reload === 'function') {
      window.location.reload()
    }
  })
  const activationTimeoutMs = typeof env.activationTimeoutMs === 'number' && env.activationTimeoutMs > 0
    ? env.activationTimeoutMs
    : 15_000

  const listeners = new Set<(state: PwaUpdateState) => void>()
  const trackedInstalling = new Map<ServiceWorkerLike, EventListener>()
  let waitingWorker: ServiceWorkerLike | null = reg.waiting ?? null
  let userApprovedActivation = false
  let hasReloaded = false
  let checkInFlight = false
  let disposed = false
  let activationTimer: ReturnType<typeof setTimeout> | null = null

  const hadInitialController = Boolean(swContainer?.controller)

  let state: PwaUpdateState = {
    status: waitingWorker && hadInitialController ? 'update_available' : 'idle',
    hasWaitingWorker: Boolean(waitingWorker && hadInitialController),
    isUpdating: false,
    errorMessage: '',
  }

  function clearActivationTimer() {
    if (activationTimer !== null) {
      clearTimeout(activationTimer)
      activationTimer = null
    }
  }

  function emit(next: PwaUpdateState) {
    state = next
    for (const listener of listeners) {
      listener(state)
    }
  }

  function markUpdateAvailable(worker: ServiceWorkerLike) {
    if (disposed) return
    // Never surface an update prompt for the initial installation (no active controller yet).
    if (!swContainer?.controller && !hadInitialController) return
    if (waitingWorker === worker && (state.status === 'update_available' || state.status === 'dismissed' || state.status === 'updating')) {
      return
    }
    waitingWorker = worker
    if (state.status !== 'updating') {
      emit({
        status: 'update_available',
        hasWaitingWorker: true,
        isUpdating: false,
        errorMessage: '',
      })
    }
  }

  function detachInstalling(worker: ServiceWorkerLike) {
    const handler = trackedInstalling.get(worker)
    if (handler && typeof worker.removeEventListener === 'function') {
      worker.removeEventListener('statechange', handler)
    }
    trackedInstalling.delete(worker)
  }

  function observeInstalling(worker: ServiceWorkerLike | null | undefined) {
    if (!worker || disposed || trackedInstalling.has(worker)) return
    const onStateChange: EventListener = () => {
      if (disposed) return
      if (worker.state === 'installed') {
        if (swContainer?.controller) {
          markUpdateAvailable(reg.waiting ?? worker)
        }
        detachInstalling(worker)
      } else if (worker.state === 'redundant' || worker.state === 'activated') {
        detachInstalling(worker)
      }
    }
    trackedInstalling.set(worker, onStateChange)
    worker.addEventListener?.('statechange', onStateChange)
  }

  const onUpdateFound: EventListener = () => {
    if (disposed) return
    observeInstalling(reg.installing)
  }

  const onControllerChange: EventListener = () => {
    if (disposed || hasReloaded) return
    clearActivationTimer()
    // Only reload when replacing an existing controller after explicit user approval.
    if (!hadInitialController || !userApprovedActivation) return
    hasReloaded = true
    waitingWorker = null
    reload()
  }

  const onVisibilityChange = () => {
    if (disposed || !doc) return
    if (doc.visibilityState === 'visible') {
      void checkForUpdate()
    }
  }

  const onOnline = () => {
    if (disposed) return
    void checkForUpdate()
  }

  async function checkForUpdate(): Promise<void> {
    if (disposed || checkInFlight || typeof reg.update !== 'function') return
    checkInFlight = true
    try {
      await reg.update()
      if (!disposed && reg.waiting && swContainer?.controller) {
        markUpdateAvailable(reg.waiting)
      }
    } catch {
      // Offline / transient network errors during update checks stay silent.
    } finally {
      checkInFlight = false
    }
  }

  function activateUpdate(): boolean {
    if (disposed || state.isUpdating || hasReloaded) return false
    const target = reg.waiting ?? waitingWorker
    if (!target) {
      emit({
        status: 'error',
        hasWaitingWorker: false,
        isUpdating: false,
        errorMessage: 'No waiting update is available. Reload the page to check again.',
      })
      return false
    }

    userApprovedActivation = true
    waitingWorker = target
    emit({
      status: 'updating',
      hasWaitingWorker: true,
      isUpdating: true,
      errorMessage: '',
    })

    try {
      target.postMessage({ type: PWA_ACTIVATE_UPDATE_MESSAGE })
    } catch {
      userApprovedActivation = false
      emit({
        status: 'error',
        hasWaitingWorker: true,
        isUpdating: false,
        errorMessage: 'Update could not be completed. Please try again.',
      })
      return false
    }

    clearActivationTimer()
    activationTimer = setTimeout(() => {
      if (disposed || hasReloaded) return
      userApprovedActivation = false
      emit({
        status: 'error',
        hasWaitingWorker: Boolean(reg.waiting ?? waitingWorker),
        isUpdating: false,
        errorMessage: 'Update could not be completed because the new version did not take control. You can retry.',
      })
    }, activationTimeoutMs)
    return true
  }

  function dismissUpdate() {
    if (disposed || state.isUpdating) return
    if (state.status !== 'update_available' && state.status !== 'error') return
    emit({
      status: 'dismissed',
      hasWaitingWorker: Boolean(reg.waiting ?? waitingWorker),
      isUpdating: false,
      errorMessage: '',
    })
  }

  function retryUpdate(): boolean {
    return activateUpdate()
  }

  function dispose() {
    if (disposed) return
    disposed = true
    clearActivationTimer()
    listeners.clear()
    for (const worker of [...trackedInstalling.keys()]) {
      detachInstalling(worker)
    }
    reg.removeEventListener?.('updatefound', onUpdateFound)
    swContainer?.removeEventListener?.('controllerchange', onControllerChange)
    doc?.removeEventListener?.('visibilitychange', onVisibilityChange)
    win?.removeEventListener?.('online', onOnline)
  }

  // Attach listeners once
  reg.addEventListener?.('updatefound', onUpdateFound)
  swContainer?.addEventListener?.('controllerchange', onControllerChange)
  doc?.addEventListener?.('visibilitychange', onVisibilityChange)
  win?.addEventListener?.('online', onOnline)

  if (reg.installing) {
    observeInstalling(reg.installing)
  }
  // Run initial restrained update check
  void checkForUpdate()

  return {
    getState: () => state,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    checkForUpdate,
    activateUpdate,
    dismissUpdate,
    retryUpdate,
    dispose,
  }
}
