export const SESSION_STORAGE_KEY = 'sa-chat.matrix-session'
export const TAB_DEVICE_KEY = 'sa-chat.tab-device-id'
export const LEGACY_DEVICE_KEY = 'sa-chat.device-id'
export const SESSION_BROADCAST_CHANNEL = 'sa-chat.session-sync'
const CLIENT_LOCK_PREFIX = 'sa-chat:client:'
const REFRESH_LOCK_PREFIX = 'sa-chat:refresh:'
const FALLBACK_LEASE_PREFIX = 'sa-chat.tab-lease.'
const FALLBACK_LEASE_TTL_MS = 6_000
const FALLBACK_HEARTBEAT_MS = 2_000

export type SessionIdentity = {
  homeserver: string
  userId: string
  deviceId: string
}

export type SyncedSessionTokens = SessionIdentity & {
  accessToken: string
  refreshToken?: string
  accessTokenExpiresAt?: number
}

export type TabLeadershipRole = 'leader' | 'standby'

export type LockLike = {
  request<T>(
    name: string,
    options: { mode?: 'exclusive' | 'shared'; ifAvailable?: boolean; signal?: AbortSignal },
    callback: (lock: unknown | null) => Promise<T> | T,
  ): Promise<T>
}

export type BroadcastChannelLike = {
  postMessage(message: unknown): void
  addEventListener?(type: string, listener: (event: MessageEvent) => void): void
  removeEventListener?(type: string, listener: (event: MessageEvent) => void): void
  onmessage: ((event: MessageEvent) => void) | null
  close(): void
}

export type StorageLike = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

type ChannelPayload =
  | { type: 'tokens-updated'; coordinationKey: string; fromTabId: string; session: SyncedSessionTokens }
  | { type: 'session-terminated'; coordinationKey: string; fromTabId: string; reason?: string }
  | { type: 'request-takeover'; coordinationKey: string; fromTabId: string }
  | { type: 'leadership-released'; coordinationKey: string; fromTabId: string }

export type TabCoordinatorEnv = {
  locks?: LockLike | null
  createChannel?: ((name: string) => BroadcastChannelLike) | null
  localStorage?: StorageLike | null
  now?: () => number
  tabId?: string
  leaseTtlMs?: number
  heartbeatMs?: number
}

export type TabCoordinatorCallbacks = {
  onRoleChange?: (role: TabLeadershipRole) => void
  onTokensSynced?: (session: SyncedSessionTokens) => void
  onSessionTerminated?: (reason?: string) => void
  onTakeoverRequested?: () => void
}

function defaultLocks(): LockLike | null {
  if (typeof navigator !== 'undefined' && navigator.locks && typeof navigator.locks.request === 'function') {
    return navigator.locks as unknown as LockLike
  }
  return null
}

function defaultChannelFactory(): ((name: string) => BroadcastChannelLike) | null {
  if (typeof BroadcastChannel === 'function') {
    return (name: string) => new BroadcastChannel(name) as unknown as BroadcastChannelLike
  }
  return null
}

function defaultLocalStorage(): StorageLike | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null
  } catch {
    return null
  }
}

function createRandomHex(byteCount: number): string {
  const bytes = new Uint8Array(byteCount)
  if (typeof globalThis.crypto?.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(bytes)
  } else {
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256)
  }
  return Array.from(bytes, (value) => value.toString(16).padStart(2, '0')).join('')
}

/**
 * Compute the IndexedDB prefix passed to Matrix SDK `initRustCrypto` and `clearStores`.
 */
export function cryptoDatabasePrefixFor(session: Pick<SessionIdentity, 'userId' | 'deviceId'>): string {
  const storageId = `${session.userId}-${session.deviceId}`.replace(/[^a-zA-Z0-9_-]/g, '_')
  return `sa-chat-${storageId}`
}

/**
 * Compute the normalized lock and channel coordination key for a browser device session.
 */
export function sessionCoordinationKey(session: SessionIdentity): string {
  const normalized = `${session.homeserver.replace(/\/$/, '')}|${session.userId}|${session.deviceId}`
  return normalized.replace(/[^a-zA-Z0-9_|-]/g, '_')
}

/**
 * Allocate or reuse a tab-scoped Matrix device identifier.
 * Keeping active login device IDs in `sessionStorage` prevents separate tabs in the same browser
 * profile from colliding on the same Matrix device ID, Olm store, and single-use refresh tokens.
 */
export function getOrCreateTabDeviceId(
  tabStorage: StorageLike | null | undefined = typeof sessionStorage !== 'undefined' ? sessionStorage : null,
): string {
  try {
    const existingSession = tabStorage?.getItem(SESSION_STORAGE_KEY)
    if (existingSession) {
      const parsed = JSON.parse(existingSession) as Partial<SessionIdentity>
      if (typeof parsed.deviceId === 'string' && parsed.deviceId.trim()) {
        tabStorage?.setItem(TAB_DEVICE_KEY, parsed.deviceId)
        return parsed.deviceId
      }
    }
    const saved = tabStorage?.getItem(TAB_DEVICE_KEY)
    if (saved && saved.trim()) return saved.trim()
  } catch {
    // Ignore storage parse/access errors and fall through to generating a fresh ID.
  }

  const created = `SAWEB_${createRandomHex(10)}`
  try {
    tabStorage?.setItem(TAB_DEVICE_KEY, created)
  } catch {
    // Ignore restricted sessionStorage environments.
  }
  return created
}

/**
 * Persist the tab's device ID in `sessionStorage` and clear legacy shared device IDs on explicit cleanup.
 */
export function saveTabDeviceId(
  deviceId: string,
  tabStorage: StorageLike | null | undefined = typeof sessionStorage !== 'undefined' ? sessionStorage : null,
): void {
  try {
    tabStorage?.setItem(TAB_DEVICE_KEY, deviceId)
  } catch {
    // Ignore restricted storage environments.
  }
}

/**
 * Clear tab and stale legacy device identifiers on logout or unrecoverable session termination.
 */
export function clearDeviceIdentifiers(
  tabStorage: StorageLike | null | undefined = typeof sessionStorage !== 'undefined' ? sessionStorage : null,
  sharedStorage: StorageLike | null | undefined = defaultLocalStorage(),
  expectedDeviceId?: string,
): void {
  try {
    tabStorage?.removeItem(TAB_DEVICE_KEY)
  } catch {
    // Ignore storage removal failures.
  }
  try {
    const legacy = sharedStorage?.getItem(LEGACY_DEVICE_KEY)
    if (legacy && (!expectedDeviceId || legacy === expectedDeviceId)) {
      sharedStorage?.removeItem(LEGACY_DEVICE_KEY)
    } else if (legacy && !expectedDeviceId) {
      sharedStorage?.removeItem(LEGACY_DEVICE_KEY)
    }
  } catch {
    // Ignore storage removal failures.
  }
}

/**
 * Coordinates single-leader `MatrixClient` ownership, token rotation propagation, takeover handoffs,
 * and cross-tab session termination when multiple tabs share the same `{ userId, deviceId }`.
 */
export class MatrixTabCoordinator {
  private readonly coordinationKey: string
  private readonly locks: LockLike | null
  private readonly channel: BroadcastChannelLike | null
  private readonly sharedStorage: StorageLike | null
  private readonly now: () => number
  private readonly tabId: string
  private readonly leaseTtlMs: number
  private readonly heartbeatMs: number
  private readonly callbacks: TabCoordinatorCallbacks

  private role: TabLeadershipRole | null = null
  private disposed = false
  private queuedAbort: AbortController | null = null
  private releaseHeldLock: (() => void) | null = null
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null
  private leasePollTimer: ReturnType<typeof setInterval> | null = null
  private inTabRefreshPromise: Promise<unknown> | null = null

  constructor(session: SessionIdentity, callbacks: TabCoordinatorCallbacks = {}, env: TabCoordinatorEnv = {}) {
    this.coordinationKey = sessionCoordinationKey(session)
    this.callbacks = callbacks
    this.locks = env.locks === undefined ? defaultLocks() : env.locks
    const channelFactory = env.createChannel === undefined ? defaultChannelFactory() : env.createChannel
    this.channel = channelFactory ? channelFactory(SESSION_BROADCAST_CHANNEL) : null
    this.sharedStorage = env.localStorage === undefined ? defaultLocalStorage() : env.localStorage
    this.now = env.now ?? (() => Date.now())
    this.tabId = env.tabId ?? `tab_${createRandomHex(8)}`
    this.leaseTtlMs = env.leaseTtlMs ?? FALLBACK_LEASE_TTL_MS
    this.heartbeatMs = env.heartbeatMs ?? FALLBACK_HEARTBEAT_MS

    if (this.channel) {
      this.channel.onmessage = (event) => this.handleChannelMessage(event?.data)
    }
  }

  get currentRole(): TabLeadershipRole | null {
    return this.role
  }

  /**
   * Claim exclusive ownership of the device's crypto store or enter standby until released.
   */
  async start(): Promise<TabLeadershipRole> {
    if (this.disposed) return 'standby'
    if (this.locks) {
      return await this.startWithWebLocks()
    }
    if (this.sharedStorage) {
      return this.startWithStorageLease()
    }
    this.setRole('leader')
    return 'leader'
  }

  /**
   * Request the active leader tab (if another tab holds this exact device session) to yield cleanly.
   */
  requestTakeover(): void {
    if (this.disposed || this.role === 'leader') return
    this.postChannel({
      type: 'request-takeover',
      coordinationKey: this.coordinationKey,
      fromTabId: this.tabId,
    })
  }

  /**
   * Broadcast freshly rotated tokens to any standby duplicate tabs for this device session.
   */
  broadcastTokensUpdated(session: SyncedSessionTokens): void {
    if (this.disposed) return
    this.postChannel({
      type: 'tokens-updated',
      coordinationKey: this.coordinationKey,
      fromTabId: this.tabId,
      session,
    })
  }

  /**
   * Broadcast explicit logout or unrecoverable session revocation to all tabs sharing this device.
   */
  broadcastSessionTerminated(reason?: string): void {
    this.postChannel({
      type: 'session-terminated',
      coordinationKey: this.coordinationKey,
      fromTabId: this.tabId,
      ...(reason ? { reason } : {}),
    })
  }

  /**
   * Serialize token refresh execution both inside this tab and across tabs using Web Locks when available.
   */
  async withRefreshLock<T>(operation: () => Promise<T>): Promise<T> {
    const run = async (): Promise<T> => {
      if (this.locks) {
        return await this.locks.request(`${REFRESH_LOCK_PREFIX}${this.coordinationKey}`, { mode: 'exclusive' }, () => operation())
      }
      return await operation()
    }

    const pending = this.inTabRefreshPromise
      ? this.inTabRefreshPromise.then(run, run)
      : run()
    const guarded = pending.finally(() => {
      if (this.inTabRefreshPromise === guarded) {
        this.inTabRefreshPromise = null
      }
    })
    this.inTabRefreshPromise = guarded
    return await guarded
  }

  /**
   * Release any held leader lock without revoking server credentials, allowing standby tabs to take over.
   */
  release(): void {
    this.stopFallbackTimers()
    this.clearOwnStorageLease()

    const abort = this.queuedAbort
    this.queuedAbort = null
    if (abort) abort.abort()

    const unlock = this.releaseHeldLock
    this.releaseHeldLock = null
    if (unlock) unlock()

    if (this.role === 'leader') {
      this.role = null
      this.postChannel({
        type: 'leadership-released',
        coordinationKey: this.coordinationKey,
        fromTabId: this.tabId,
      })
    }
  }

  /**
   * Permanently tear down listeners, timers, channels, and held locks.
   */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.release()
    if (this.channel) {
      this.channel.onmessage = null
      this.channel.close()
    }
  }

  private async startWithWebLocks(): Promise<TabLeadershipRole> {
    const lockName = `${CLIENT_LOCK_PREFIX}${this.coordinationKey}`
    const acquired = await this.locks!.request(lockName, { mode: 'exclusive', ifAvailable: true }, (lock) => {
      if (!lock || this.disposed) return false
      this.holdLock(lockName)
      return true
    })
    if (this.disposed) return 'standby'
    if (acquired) {
      this.setRole('leader')
      return 'leader'
    }

    this.setRole('standby')
    this.waitForWebLock(lockName)
    return 'standby'
  }

  private holdLock(lockName: string): void {
    const controller = new AbortController()
    this.queuedAbort = controller
    void this.locks!.request(lockName, { mode: 'exclusive', signal: controller.signal }, () => {
      if (this.disposed) return undefined
      const { promise, resolve } = Promise.withResolvers<void>()
      this.releaseHeldLock = resolve
      return promise
    }).catch(() => undefined)
  }

  private waitForWebLock(lockName: string): void {
    if (this.queuedAbort) return
    const controller = new AbortController()
    this.queuedAbort = controller
    void this.locks!.request(lockName, { mode: 'exclusive', signal: controller.signal }, () => {
      if (this.disposed) return undefined
      this.setRole('leader')
      const { promise, resolve } = Promise.withResolvers<void>()
      this.releaseHeldLock = resolve
      return promise
    }).catch(() => undefined)
  }

  private startWithStorageLease(): TabLeadershipRole {
    if (this.tryAcquireStorageLease()) {
      this.setRole('leader')
      this.startHeartbeat()
      return 'leader'
    }
    this.setRole('standby')
    this.leasePollTimer = setInterval(() => {
      if (this.disposed || this.role === 'leader') return
      if (this.tryAcquireStorageLease()) {
        this.stopLeasePoll()
        this.setRole('leader')
        this.startHeartbeat()
      }
    }, Math.max(250, Math.floor(this.heartbeatMs / 2)))
    return 'standby'
  }

  private leaseKey(): string {
    return `${FALLBACK_LEASE_PREFIX}${this.coordinationKey}`
  }

  private tryAcquireStorageLease(): boolean {
    if (!this.sharedStorage) return true
    const key = this.leaseKey()
    const now = this.now()
    try {
      const raw = this.sharedStorage.getItem(key)
      if (raw) {
        const parsed = JSON.parse(raw) as { tabId?: string; expiresAt?: number }
        if (parsed.tabId && parsed.tabId !== this.tabId && typeof parsed.expiresAt === 'number' && parsed.expiresAt > now) {
          return false
        }
      }
      this.sharedStorage.setItem(key, JSON.stringify({ tabId: this.tabId, expiresAt: now + this.leaseTtlMs }))
      const confirmed = JSON.parse(this.sharedStorage.getItem(key) ?? '{}') as { tabId?: string }
      return confirmed.tabId === this.tabId
    } catch {
      return true
    }
  }

  private startHeartbeat(): void {
    this.stopFallbackTimers()
    this.heartbeatTimer = setInterval(() => {
      if (this.disposed || this.role !== 'leader' || !this.sharedStorage) return
      try {
        this.sharedStorage.setItem(
          this.leaseKey(),
          JSON.stringify({ tabId: this.tabId, expiresAt: this.now() + this.leaseTtlMs }),
        )
      } catch {
        // Ignore transient storage write errors.
      }
    }, this.heartbeatMs)
  }

  private clearOwnStorageLease(): void {
    if (!this.sharedStorage) return
    try {
      const key = this.leaseKey()
      const raw = this.sharedStorage.getItem(key)
      if (!raw) return
      const parsed = JSON.parse(raw) as { tabId?: string }
      if (parsed.tabId === this.tabId) this.sharedStorage.removeItem(key)
    } catch {
      // Ignore storage cleanup errors.
    }
  }

  private stopLeasePoll(): void {
    if (this.leasePollTimer !== null) {
      clearInterval(this.leasePollTimer)
      this.leasePollTimer = null
    }
  }

  private stopFallbackTimers(): void {
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = null
    }
    this.stopLeasePoll()
  }

  private setRole(next: TabLeadershipRole): void {
    if (this.disposed || this.role === next) return
    this.role = next
    this.callbacks.onRoleChange?.(next)
  }

  private postChannel(payload: ChannelPayload): void {
    try {
      this.channel?.postMessage(payload)
    } catch {
      // Ignore closed channel errors.
    }
  }

  private handleChannelMessage(raw: unknown): void {
    if (this.disposed || !raw || typeof raw !== 'object') return
    const msg = raw as Partial<ChannelPayload>
    if (msg.coordinationKey !== this.coordinationKey || msg.fromTabId === this.tabId) return
    if (msg.type === 'tokens-updated' && msg.session) {
      this.callbacks.onTokensSynced?.(msg.session)
      return
    }
    if (msg.type === 'session-terminated') {
      this.callbacks.onSessionTerminated?.(msg.reason)
      return
    }
    if (msg.type === 'request-takeover' && this.role === 'leader') {
      this.callbacks.onTakeoverRequested?.()
      return
    }
    if (msg.type === 'leadership-released' && this.role === 'standby' && !this.locks && this.sharedStorage) {
      if (this.tryAcquireStorageLease()) {
        this.stopLeasePoll()
        this.setRole('leader')
        this.startHeartbeat()
      }
    }
  }
}
