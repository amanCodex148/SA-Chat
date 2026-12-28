export const SESSION_STORAGE_KEY = 'sa-chat.matrix-session'
export const REMEMBERED_SESSION_STORAGE_KEY = 'sa-chat.remembered-matrix-session'
export const REMEMBERED_DEVICES_STORAGE_KEY = 'sa-chat.remembered-devices'
export const REMEMBERED_SESSION_MAX_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000
export const TAB_DEVICE_KEY = 'sa-chat.tab-device-id'
export const LEGACY_DEVICE_KEY = 'sa-chat.device-id'
export const SESSION_BROADCAST_CHANNEL = 'sa-chat.session-sync'
const CLIENT_LOCK_PREFIX = 'sa-chat:client:'
const REFRESH_LOCK_PREFIX = 'sa-chat:refresh:'
const RECOVERY_LOCK_PREFIX = 'sa-chat:recovery:'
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
  rememberMe?: boolean
  sessionExpiresAt?: number
  createdAt?: number
  lastActiveAt?: number
}

export type PersistedRememberedSession = SyncedSessionTokens & {
  rememberMe: true
  sessionExpiresAt: number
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

export type TabActivityNotification = {
  eventId: string
  roomId: string
  title: string
  body: string
  kind: 'message' | 'reaction' | 'edit'
}

type ChannelPayload =
  | { type: 'tokens-updated'; coordinationKey: string; fromTabId: string; session: SyncedSessionTokens }
  | { type: 'session-terminated'; coordinationKey: string; fromTabId: string; reason?: string; preserveCryptoStore?: boolean }
  | { type: 'request-takeover'; coordinationKey: string; fromTabId: string }
  | { type: 'leadership-released'; coordinationKey: string; fromTabId: string }
  | { type: 'unread-updated'; coordinationKey: string; fromTabId: string; unreadByRoom: Record<string, number> }
  | { type: 'activity-notification'; coordinationKey: string; fromTabId: string; notification: TabActivityNotification }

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
  onSessionTerminated?: (reason?: string, details?: { preserveCryptoStore?: boolean }) => void
  onTakeoverRequested?: () => void
  onUnreadSynced?: (unreadByRoom: Record<string, number>) => void
  onActivityNotification?: (notification: TabActivityNotification) => void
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

export function normalizeRememberedUserKey(homeserver: string, userIdOrLocalpart: string): string {
  const base = homeserver.replace(/\/$/, '').toLowerCase()
  const trimmed = userIdOrLocalpart.trim().toLowerCase()
  const localpart = trimmed.startsWith('@')
    ? trimmed.slice(1).split(':')[0] ?? trimmed
    : trimmed
  return `${base}|${localpart}`
}

/**
 * Persist only non-secret device ID mapping for an account that opted into Remember Me
 * or explicitly kept its browser identity, so ordinary restarts or session expiry
 * do not needlessly rotate the Matrix device ID and orphan the Rust Crypto store.
 */
export function rememberDeviceIdForUser(
  homeserver: string,
  userIdOrLocalpart: string,
  deviceId: string,
  sharedStorage: StorageLike | null | undefined = defaultLocalStorage(),
  now = Date.now(),
): void {
  const cleaned = deviceId.trim()
  const rawUser = userIdOrLocalpart.trim()
  if (!cleaned || !sharedStorage) return
  const key = normalizeRememberedUserKey(homeserver, rawUser)
  try {
    const raw = sharedStorage.getItem(REMEMBERED_DEVICES_STORAGE_KEY)
    const map = raw ? (JSON.parse(raw) as Record<string, { deviceId: string; userId?: string; updatedAt: number }>) : {}
    map[key] = {
      deviceId: cleaned,
      ...(rawUser.startsWith('@') ? { userId: rawUser } : map[key]?.userId ? { userId: map[key].userId } : {}),
      updatedAt: now,
    }
    sharedStorage.setItem(REMEMBERED_DEVICES_STORAGE_KEY, JSON.stringify(map))
  } catch {
    // Ignore storage write failures.
  }
}

export function getRememberedDeviceInfoForUser(
  homeserver: string,
  userIdOrLocalpart: string,
  sharedStorage: StorageLike | null | undefined = defaultLocalStorage(),
): { deviceId: string; userId?: string } | null {
  if (!sharedStorage || !userIdOrLocalpart.trim()) return null
  const key = normalizeRememberedUserKey(homeserver, userIdOrLocalpart)
  try {
    const raw = sharedStorage.getItem(REMEMBERED_DEVICES_STORAGE_KEY)
    if (!raw) return null
    const map = JSON.parse(raw) as Record<string, { deviceId?: string; userId?: string }>
    const entry = map?.[key]
    const deviceId = entry?.deviceId
    if (typeof deviceId !== 'string' || !deviceId.trim()) return null
    return {
      deviceId: deviceId.trim(),
      ...(typeof entry?.userId === 'string' && entry.userId.trim() ? { userId: entry.userId.trim() } : {}),
    }
  } catch {
    return null
  }
}

export function getRememberedDeviceIdForUser(
  homeserver: string,
  userIdOrLocalpart: string,
  sharedStorage: StorageLike | null | undefined = defaultLocalStorage(),
): string | null {
  return getRememberedDeviceInfoForUser(homeserver, userIdOrLocalpart, sharedStorage)?.deviceId ?? null
}

export function forgetRememberedDeviceId(
  homeserver: string,
  userIdOrLocalpart: string,
  expectedDeviceId?: string,
  sharedStorage: StorageLike | null | undefined = defaultLocalStorage(),
): void {
  if (!sharedStorage) return
  try {
    const raw = sharedStorage.getItem(REMEMBERED_DEVICES_STORAGE_KEY)
    if (!raw) return
    const map = JSON.parse(raw) as Record<string, { deviceId?: string }>
    const key = normalizeRememberedUserKey(homeserver, userIdOrLocalpart)
    if (map[key] && (!expectedDeviceId || map[key].deviceId === expectedDeviceId)) {
      delete map[key]
      sharedStorage.setItem(REMEMBERED_DEVICES_STORAGE_KEY, JSON.stringify(map))
    }
  } catch {
    // Ignore storage cleanup failures.
  }
}

/**
 * Persist an allow-listed Matrix session into shared storage only when `rememberMe` is true.
 * Never persists account passwords, raw recovery keys, or encryption passphrases.
 */
export function savePersistentRememberedSession(
  session: SyncedSessionTokens,
  sharedStorage: StorageLike | null | undefined = defaultLocalStorage(),
  now = Date.now(),
): void {
  if (!sharedStorage) return
  if (!session.rememberMe) {
    try { sharedStorage.removeItem(REMEMBERED_SESSION_STORAGE_KEY) } catch { /* ignore */ }
    return
  }
  const maxAllowedExpiry = (session.createdAt ?? now) + REMEMBERED_SESSION_MAX_LIFETIME_MS
  const boundedExpiry = typeof session.sessionExpiresAt === 'number' && Number.isFinite(session.sessionExpiresAt)
    ? Math.min(session.sessionExpiresAt, maxAllowedExpiry)
    : maxAllowedExpiry
  const safePayload: PersistedRememberedSession = {
    homeserver: session.homeserver,
    userId: session.userId,
    deviceId: session.deviceId,
    accessToken: session.accessToken,
    ...(session.refreshToken ? { refreshToken: session.refreshToken } : {}),
    ...(typeof session.accessTokenExpiresAt === 'number' ? { accessTokenExpiresAt: session.accessTokenExpiresAt } : {}),
    rememberMe: true,
    createdAt: session.createdAt ?? now,
    lastActiveAt: session.lastActiveAt ?? now,
    sessionExpiresAt: boundedExpiry,
  }
  try {
    sharedStorage.setItem(REMEMBERED_SESSION_STORAGE_KEY, JSON.stringify(safePayload))
  } catch {
    // Ignore storage quota/access failures.
  }
}

export function loadPersistentRememberedSession(
  sharedStorage: StorageLike | null | undefined = defaultLocalStorage(),
  now = Date.now(),
): PersistedRememberedSession | null {
  if (!sharedStorage) return null
  try {
    const raw = sharedStorage.getItem(REMEMBERED_SESSION_STORAGE_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<PersistedRememberedSession>
    if (
      parsed.rememberMe !== true
      || typeof parsed.userId !== 'string' || !parsed.userId
      || typeof parsed.deviceId !== 'string' || !parsed.deviceId
      || typeof parsed.accessToken !== 'string' || !parsed.accessToken
      || typeof parsed.homeserver !== 'string' || !parsed.homeserver
      || typeof parsed.sessionExpiresAt !== 'number'
      || parsed.sessionExpiresAt <= now
    ) {
      sharedStorage.removeItem(REMEMBERED_SESSION_STORAGE_KEY)
      return null
    }
    return {
      homeserver: parsed.homeserver,
      userId: parsed.userId,
      deviceId: parsed.deviceId,
      accessToken: parsed.accessToken,
      ...(typeof parsed.refreshToken === 'string' && parsed.refreshToken ? { refreshToken: parsed.refreshToken } : {}),
      ...(typeof parsed.accessTokenExpiresAt === 'number' ? { accessTokenExpiresAt: parsed.accessTokenExpiresAt } : {}),
      rememberMe: true,
      ...(typeof parsed.createdAt === 'number' ? { createdAt: parsed.createdAt } : {}),
      ...(typeof parsed.lastActiveAt === 'number' ? { lastActiveAt: parsed.lastActiveAt } : {}),
      sessionExpiresAt: parsed.sessionExpiresAt,
    }
  } catch {
    try { sharedStorage.removeItem(REMEMBERED_SESSION_STORAGE_KEY) } catch { /* ignore */ }
    return null
  }
}

export function clearPersistentRememberedSession(
  sharedStorage: StorageLike | null | undefined = defaultLocalStorage(),
): void {
  try {
    sharedStorage?.removeItem(REMEMBERED_SESSION_STORAGE_KEY)
  } catch {
    // Ignore storage removal failures.
  }
}

export function loadInitialSession(
  storage: { sessionStorage?: StorageLike | null; localStorage?: StorageLike | null } = {},
  now = Date.now(),
): SyncedSessionTokens | null {
  const tabStore = storage.sessionStorage !== undefined
    ? storage.sessionStorage
    : (() => { try { return typeof sessionStorage !== 'undefined' ? sessionStorage : null } catch { return null } })()
  const sharedStore = storage.localStorage !== undefined ? storage.localStorage : defaultLocalStorage()

  if (tabStore) {
    try {
      const value = tabStore.getItem(SESSION_STORAGE_KEY)
      if (value) {
        const parsed = JSON.parse(value) as Partial<SyncedSessionTokens>
        if (parsed.rememberMe && typeof parsed.sessionExpiresAt === 'number' && parsed.sessionExpiresAt <= now) {
          tabStore.removeItem(SESSION_STORAGE_KEY)
          clearPersistentRememberedSession(sharedStore)
          return null
        }
        if (
          typeof parsed.userId === 'string' && parsed.userId
          && typeof parsed.deviceId === 'string' && parsed.deviceId
          && typeof parsed.accessToken === 'string' && parsed.accessToken
          && typeof parsed.homeserver === 'string' && parsed.homeserver
        ) {
          return parsed as SyncedSessionTokens
        }
      }
    } catch {
      // Fall through to persistent remembered session lookup.
    }
  }

  const remembered = loadPersistentRememberedSession(sharedStore, now)
  if (!remembered) return null
  if (tabStore) {
    try {
      tabStore.setItem(SESSION_STORAGE_KEY, JSON.stringify(remembered))
    } catch {
      // Ignore restricted sessionStorage errors.
    }
    saveTabDeviceId(remembered.deviceId, tabStore)
  }
  return remembered
}

export async function isDeviceLockActiveInAnotherTab(
  session: SessionIdentity,
  locks: LockLike | null | undefined = defaultLocks(),
  sharedStorage: StorageLike | null | undefined = defaultLocalStorage(),
  now = Date.now(),
): Promise<boolean> {
  const key = sessionCoordinationKey(session)
  if (locks) {
    try {
      return await locks.request(`${CLIENT_LOCK_PREFIX}${key}`, { mode: 'exclusive', ifAvailable: true }, (lock) => lock === null)
    } catch {
      return false
    }
  }
  if (sharedStorage) {
    try {
      const raw = sharedStorage.getItem(`${FALLBACK_LEASE_PREFIX}${key}`)
      if (!raw) return false
      const parsed = JSON.parse(raw) as { expiresAt?: number }
      return typeof parsed.expiresAt === 'number' && parsed.expiresAt > now
    } catch {
      return false
    }
  }
  return false
}

/**
 * Choose a Matrix device ID for login/registration:
 * - Reuse the account's remembered device ID when `reuseRememberedDevice` is true AND no other tab
 *   currently owns that device's active Matrix client lock (preserving crypto store across restarts/expiry).
 * - Otherwise allocate/reuse this tab's isolated `sessionStorage` device ID so active tabs never collide.
 */
export async function resolveLoginDeviceId(options: {
  homeserver: string
  usernameOrUserId: string
  reuseRememberedDevice?: boolean
  tabStorage?: StorageLike | null
  sharedStorage?: StorageLike | null
  locks?: LockLike | null
}): Promise<string> {
  const tabStorage = options.tabStorage === undefined
    ? (typeof sessionStorage !== 'undefined' ? sessionStorage : null)
    : options.tabStorage
  const sharedStorage = options.sharedStorage === undefined ? defaultLocalStorage() : options.sharedStorage
  if (options.reuseRememberedDevice) {
    const rememberedInfo = getRememberedDeviceInfoForUser(options.homeserver, options.usernameOrUserId, sharedStorage)
    if (rememberedInfo) {
      let fallbackServerName = 'localhost'
      try {
        fallbackServerName = new URL(options.homeserver).hostname || 'localhost'
      } catch {
        // Keep localhost fallback only when homeserver URL cannot be parsed.
      }
      const normalizedUser = options.usernameOrUserId.trim().startsWith('@')
        ? options.usernameOrUserId.trim()
        : rememberedInfo.userId ?? `@${options.usernameOrUserId.trim()}:${fallbackServerName}`
      const inUseElsewhere = await isDeviceLockActiveInAnotherTab(
        { homeserver: options.homeserver, userId: normalizedUser, deviceId: rememberedInfo.deviceId },
        options.locks,
        sharedStorage,
      )
      if (!inUseElsewhere) {
        saveTabDeviceId(rememberedInfo.deviceId, tabStorage)
        return rememberedInfo.deviceId
      }
    }
  }
  return getOrCreateTabDeviceId(tabStorage)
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
  private lifecycleEpoch = 0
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
  broadcastSessionTerminated(reason?: string, options?: { preserveCryptoStore?: boolean }): void {
    this.postChannel({
      type: 'session-terminated',
      coordinationKey: this.coordinationKey,
      fromTabId: this.tabId,
      ...(reason ? { reason } : {}),
      ...(options?.preserveCryptoStore ? { preserveCryptoStore: true } : {}),
    })
  }

  broadcastUnreadCounts(unreadByRoom: Record<string, number>): void {
    if (this.disposed) return
    this.postChannel({
      type: 'unread-updated',
      coordinationKey: this.coordinationKey,
      fromTabId: this.tabId,
      unreadByRoom,
    })
  }

  broadcastActivityNotification(notification: TabActivityNotification): void {
    if (this.disposed) return
    this.postChannel({
      type: 'activity-notification',
      coordinationKey: this.coordinationKey,
      fromTabId: this.tabId,
      notification,
    })
  }

  /**
   * Serialize token refresh execution both inside this tab and across tabs using Web Locks when available,
   * falling back to an owner-checked storage lease with bounded retry when Web Locks are unavailable.
   */
  async withRefreshLock<T>(operation: () => Promise<T>): Promise<T> {
    const run = async (): Promise<T> => {
      if (this.locks) {
        return await this.locks.request(`${REFRESH_LOCK_PREFIX}${this.coordinationKey}`, { mode: 'exclusive' }, () => operation())
      }
      if (!this.sharedStorage) {
        return await operation()
      }
      const key = `${REFRESH_LOCK_PREFIX}${this.coordinationKey}`
      const acquired = await this.acquireStorageLockWithRetry(key)
      let renewTimer: ReturnType<typeof setInterval> | null = null
      const stopRenewal = () => {
        if (renewTimer !== null) {
          clearInterval(renewTimer)
          renewTimer = null
        }
      }
      if (acquired) {
        const renewIntervalMs = Math.max(15, Math.floor(this.leaseTtlMs / 4))
        renewTimer = setInterval(() => {
          if (this.disposed || !this.renewOwnStorageLock(key)) {
            stopRenewal()
          }
        }, renewIntervalMs)
      }
      try {
        return await operation()
      } finally {
        stopRenewal()
        if (acquired) {
          this.releaseOwnStorageLock(key)
        }
      }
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

  private async acquireStorageLockWithRetry(key: string, timeoutMs = 5_000, pollMs = 50): Promise<boolean> {
    if (!this.sharedStorage) return false
    const deadline = this.now() + timeoutMs
    while (this.now() <= deadline) {
      if (this.tryAcquireNamedStorageLease(key)) return true
      await new Promise((resolve) => setTimeout(resolve, pollMs))
    }
    throw new Error('Timed out waiting for cross-tab token refresh lock.')
  }

  private tryAcquireNamedStorageLease(key: string): boolean {
    if (!this.sharedStorage) return true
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
      return false
    }
  }

  private renewOwnStorageLock(key: string): boolean {
    if (!this.sharedStorage) return false
    const now = this.now()
    try {
      const raw = this.sharedStorage.getItem(key)
      if (!raw) return false
      const parsed = JSON.parse(raw) as { tabId?: string; expiresAt?: number }
      if (parsed.tabId !== this.tabId) return false
      this.sharedStorage.setItem(key, JSON.stringify({ tabId: this.tabId, expiresAt: now + this.leaseTtlMs }))
      const confirmed = JSON.parse(this.sharedStorage.getItem(key) ?? '{}') as { tabId?: string }
      return confirmed.tabId === this.tabId
    } catch {
      return false
    }
  }

  private releaseOwnStorageLock(key: string): void {
    if (!this.sharedStorage) return
    try {
      const raw = this.sharedStorage.getItem(key)
      if (!raw) return
      const parsed = JSON.parse(raw) as { tabId?: string }
      if (parsed.tabId === this.tabId) this.sharedStorage.removeItem(key)
    } catch {
      // Ignore storage cleanup errors.
    }
  }

  /**
   * Release any held leader lock without revoking server credentials, allowing standby tabs to take over.
   */
  release(): void {
    this.lifecycleEpoch += 1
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
    if (this.role === 'leader' && this.releaseHeldLock) {
      return 'leader'
    }
    const lockName = `${CLIENT_LOCK_PREFIX}${this.coordinationKey}`
    const epoch = ++this.lifecycleEpoch
    const { promise: resultPromise, resolve: resolveResult } = Promise.withResolvers<TabLeadershipRole>()
    let settled = false
    const finish = (role: TabLeadershipRole) => {
      if (!settled) {
        settled = true
        resolveResult(role)
      }
    }

    // Acquire and retain the exclusive lock within the SAME navigator.locks.request()
    // callback so there is zero gap where another tab can also acquire leadership.
    const lockPromise = this.locks!.request(lockName, { mode: 'exclusive', ifAvailable: true }, (lock) => {
      if (!lock || this.disposed || this.lifecycleEpoch !== epoch) {
        finish('standby')
        return undefined
      }
      const { promise: holdPromise, resolve: releaseHold } = Promise.withResolvers<void>()
      this.releaseHeldLock = releaseHold
      this.setRole('leader')
      finish('leader')
      return holdPromise.finally(() => {
        if (this.releaseHeldLock === releaseHold) {
          this.releaseHeldLock = null
        }
      })
    })
    void lockPromise.catch(() => {
      finish('standby')
    })

    const role = await resultPromise
    if (this.disposed || this.lifecycleEpoch !== epoch) {
      return 'standby'
    }
    if (role === 'leader') {
      return 'leader'
    }

    this.setRole('standby')
    this.waitForWebLock(lockName, epoch)
    return 'standby'
  }

  private waitForWebLock(lockName: string, epoch: number): void {
    if (this.queuedAbort || this.disposed || this.lifecycleEpoch !== epoch) return
    const controller = new AbortController()
    this.queuedAbort = controller
    const lockPromise = this.locks!.request(lockName, { mode: 'exclusive', signal: controller.signal }, () => {
      if (this.queuedAbort === controller) {
        this.queuedAbort = null
      }
      if (this.disposed || this.lifecycleEpoch !== epoch || controller.signal.aborted) {
        return undefined
      }
      const { promise: holdPromise, resolve: releaseHold } = Promise.withResolvers<void>()
      this.releaseHeldLock = releaseHold
      this.setRole('leader')
      return holdPromise.finally(() => {
        if (this.releaseHeldLock === releaseHold) {
          this.releaseHeldLock = null
        }
      })
    })
    void lockPromise.catch(() => {
      if (this.queuedAbort === controller) {
        this.queuedAbort = null
      }
    })
  }

  private startWithStorageLease(): TabLeadershipRole {
    if (this.tryAcquireStorageLease()) {
      this.setRole('leader')
      this.startHeartbeat()
      return 'leader'
    }
    this.setRole('standby')
    this.startLeasePoll()
    return 'standby'
  }

  private startLeasePoll(): void {
    this.stopLeasePoll()
    this.leasePollTimer = setInterval(() => {
      if (this.disposed || this.role === 'leader') return
      if (this.tryAcquireStorageLease()) {
        this.stopLeasePoll()
        this.setRole('leader')
        this.startHeartbeat()
      }
    }, Math.max(250, Math.floor(this.heartbeatMs / 2)))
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

  private stopHeartbeat(): void {
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = null
    }
  }

  private startHeartbeat(): void {
    this.stopFallbackTimers()
    this.heartbeatTimer = setInterval(() => {
      if (this.disposed || this.role !== 'leader' || !this.sharedStorage) return
      try {
        const key = this.leaseKey()
        const now = this.now()
        const raw = this.sharedStorage.getItem(key)
        if (raw) {
          const parsed = JSON.parse(raw) as { tabId?: string; expiresAt?: number }
          if (parsed.tabId && parsed.tabId !== this.tabId && typeof parsed.expiresAt === 'number' && parsed.expiresAt > now) {
            // Another tab holds an active lease: stop obsolete heartbeat, demote to standby, and resume election polling.
            this.stopHeartbeat()
            this.setRole('standby')
            this.startLeasePoll()
            return
          }
        }
        this.sharedStorage.setItem(
          key,
          JSON.stringify({ tabId: this.tabId, expiresAt: now + this.leaseTtlMs }),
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
    this.stopHeartbeat()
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
      this.callbacks.onSessionTerminated?.(
        msg.reason,
        msg.preserveCryptoStore === true ? { preserveCryptoStore: true } : undefined,
      )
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
      return
    }
    if (msg.type === 'unread-updated' && msg.unreadByRoom) {
      this.callbacks.onUnreadSynced?.(msg.unreadByRoom)
      return
    }
    if (msg.type === 'activity-notification' && msg.notification) {
      this.callbacks.onActivityNotification?.(msg.notification)
    }
  }
}

export type AccountRecoveryLockIdentity = {
  homeserver: string
  userId: string
}

export type AccountRecoveryLockOptions = {
  locks?: LockLike | null
  localStorage?: StorageLike | null
  tabId?: string
  leaseTtlMs?: number
  now?: () => number
}

function accountRecoveryLockKey(identity: AccountRecoveryLockIdentity): string {
  const normalized = `${identity.homeserver.replace(/\/$/, '').toLowerCase()}|${identity.userId.toLowerCase()}`
  return `${RECOVERY_LOCK_PREFIX}${normalized.replace(/[^a-zA-Z0-9_|-]/g, '_')}`
}

/**
 * Acquire an exclusive, fail-fast per-account browser lock for Secret Storage recovery
 * key replacement/reset operations. Uses Web Locks (`ifAvailable: true`) when available,
 * falling back to an owner-checked localStorage lease with periodic renewal.
 *
 * IMPORTANT: A browser lease coordinates tabs in the same browser profile only. It does
 * NOT provide a transactional or compare-and-swap guarantee across Matrix homeserver writes
 * or across separate devices.
 */
export async function withAccountRecoveryLock<T>(
  identity: AccountRecoveryLockIdentity,
  operation: (assertLeaseHeld: () => void) => Promise<T>,
  options: AccountRecoveryLockOptions = {},
): Promise<T> {
  const locks = options.locks !== undefined ? options.locks : defaultLocks()
  const storage = options.localStorage !== undefined ? options.localStorage : defaultLocalStorage()
  const tabId = options.tabId ?? createRandomHex(8)
  const leaseTtlMs = options.leaseTtlMs ?? 30_000
  const now = options.now ?? (() => Date.now())
  const lockKey = accountRecoveryLockKey(identity)

  if (locks) {
    return await locks.request(
      lockKey,
      { mode: 'exclusive', ifAvailable: true },
      async (lock) => {
        if (!lock) {
          throw new Error('Another browser tab is already managing recovery keys for this account. Wait for it to finish and refresh before retrying.')
        }
        return await operation(() => undefined)
      },
    )
  }

  if (!storage) {
    return await operation(() => undefined)
  }

  const readOwner = (): { tabId?: string; expiresAt?: number } | null => {
    try {
      const raw = storage.getItem(lockKey)
      if (!raw) return null
      return JSON.parse(raw) as { tabId?: string; expiresAt?: number }
    } catch {
      return null
    }
  }

  const current = readOwner()
  const currentTime = now()
  if (current?.tabId && current.tabId !== tabId && typeof current.expiresAt === 'number' && current.expiresAt > currentTime) {
    throw new Error('Another browser tab is already managing recovery keys for this account. Wait for it to finish and refresh before retrying.')
  }

  storage.setItem(lockKey, JSON.stringify({ tabId, expiresAt: currentTime + leaseTtlMs }))
  const confirmed = readOwner()
  if (confirmed?.tabId !== tabId) {
    throw new Error('Could not acquire the exclusive recovery lock because another tab claimed it.')
  }

  const renewIntervalMs = Math.max(15, Math.floor(leaseTtlMs / 4))
  let leaseLost = false
  let renewTimer: ReturnType<typeof setInterval> | null = setInterval(() => {
    const owner = readOwner()
    if (!owner || owner.tabId !== tabId) {
      leaseLost = true
      if (renewTimer !== null) {
        clearInterval(renewTimer)
        renewTimer = null
      }
      return
    }
    try {
      storage.setItem(lockKey, JSON.stringify({ tabId, expiresAt: now() + leaseTtlMs }))
      if (readOwner()?.tabId !== tabId) {
        leaseLost = true
        if (renewTimer !== null) {
          clearInterval(renewTimer)
          renewTimer = null
        }
      }
    } catch {
      leaseLost = true
    }
  }, renewIntervalMs)

  /**
   * Synchronously verify this tab still owns the fallback storage lease before starting
   * another server mutation. Note: already-dispatched SDK network requests cannot be
   * cancelled by a browser lease.
   */
  const assertLeaseHeld = (): void => {
    const owner = readOwner()
    if (leaseLost || !owner || owner.tabId !== tabId) {
      leaseLost = true
      if (renewTimer !== null) {
        clearInterval(renewTimer)
        renewTimer = null
      }
      throw new Error('Lost the exclusive recovery lock. Aborting before the next server mutation; refresh and verify account status before retrying.')
    }
  }

  try {
    assertLeaseHeld()
    return await operation(assertLeaseHeld)
  } finally {
    if (renewTimer !== null) {
      clearInterval(renewTimer)
      renewTimer = null
    }
    const owner = readOwner()
    if (owner?.tabId === tabId) {
      try {
        storage.removeItem(lockKey)
      } catch {
        // Ignore storage cleanup errors.
      }
    }
  }
}
