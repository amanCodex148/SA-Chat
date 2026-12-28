import type { MatrixClient, Room } from 'matrix-js-sdk'
import { CryptoEvent } from 'matrix-js-sdk/lib/crypto-api/CryptoEvent.js'
import type { CryptoApi, UserVerificationStatus } from 'matrix-js-sdk/lib/crypto-api/index.js'
import {
  VerificationPhase,
  VerificationRequestEvent,
  VerifierEvent,
  type ShowQrCodeCallbacks,
  type ShowSasCallbacks,
  type VerificationRequest,
  type Verifier,
} from 'matrix-js-sdk/lib/crypto-api/verification.js'
import { fetchMatrixDevicesMetadata, inferDevicePlatformLabel, renameMatrixDevice, revokeMatrixDevice, revokeOtherMatrixDevices } from './matrixDevices.ts'
import { getSecretStorageKeyStore, unlockSecretStorageWithRecoveryPrompt, type RecoveryKeyAttemptPrompt } from './matrixSecretStorage.ts'
import type { PasswordPrompt } from './matrixUia.ts'

export type VerificationDirection = 'incoming' | 'outgoing'

export type SasDisplay = {
  emoji?: Array<{ emoji: string; name: string }>
  decimal?: [number, number, number]
}

export type VerificationFlowView = {
  id: string
  requestKey: string
  direction: VerificationDirection
  phase: VerificationPhase
  otherUserId: string
  otherDeviceId?: string
  roomId?: string
  isSelfVerification: boolean
  timeoutMs: number | null
  sas?: SasDisplay
  sasConfirmed: boolean
  completed: boolean
  cancellationCode: string | null
  error?: string
}

export type DeviceTrust = 'verified' | 'unverified' | 'blocked' | 'unknown'

export type DeviceTrustState =
  | 'verified_cross_signed'
  | 'verified_local_only'
  | 'unverified'
  | 'blocked'
  | 'unknown'

export type DeviceVerificationStatusLike = {
  blocked?: boolean
  crossSigningVerified?: boolean
  localVerified?: boolean
}

/**
 * Single centralized device trust evaluation used identically for both current and remote devices.
 * Never upgrades local-only SAS verification to cross-signed trust and never treats incomplete
 * status as verified.
 */
export function evaluateDeviceTrustState(
  status: DeviceVerificationStatusLike | null | undefined,
): DeviceTrustState {
  if (!status) return 'unknown'
  if (status.blocked) return 'blocked'
  if (status.crossSigningVerified) return 'verified_cross_signed'
  if (status.localVerified) return 'verified_local_only'
  return 'unverified'
}

export function deviceTrustFromState(trustState: DeviceTrustState): DeviceTrust {
  switch (trustState) {
    case 'verified_cross_signed':
      return 'verified'
    case 'blocked':
      return 'blocked'
    case 'unknown':
      return 'unknown'
    case 'verified_local_only':
    case 'unverified':
      return 'unverified'
  }
}

export type RoomDeviceTrustStatus = 'verified' | 'verified_local_only' | 'unverified' | 'pending' | 'failed' | 'blocked' | 'unknown'

export type RoomDeviceSummary = {
  userId: string
  deviceId: string
  displayName?: string
  platform?: string
  lastSeenIp?: string
  lastSeenTs?: number
  isCurrent: boolean
  status: RoomDeviceTrustStatus
  trustState?: DeviceTrustState
  trustReason: string
  locallyVerified: boolean
  crossSigningVerified: boolean
  signedByOwner: boolean
}

export type RoomMemberSecurityView = {
  userId: string
  displayName: string
  membership: string
  isSelf: boolean
  trust: UserTrustView | null
  loadState: DeviceLoadState
  error?: string
  devices: RoomDeviceSummary[]
  hasUnverifiedDevices: boolean | null
  hasChangedIdentity: boolean
}

export type RoomSecuritySummary = {
  roomId: string
  displayName: string
  encrypted: boolean
  memberCount: number
  verifiedDeviceCount: number
  crossSignedDeviceCount: number
  localOnlyVerifiedDeviceCount: number
  unverifiedDeviceCount: number
  pendingDeviceCount: number
  failedDeviceCount: number
  blockedDeviceCount: number
  unknownDeviceCount: number
  overallStatus: 'verified' | 'unverified' | 'warning' | 'unknown'
  members: RoomMemberSecurityView[]
}

export type DeviceView = {
  userId: string
  deviceId: string
  displayName?: string
  platform?: string
  lastSeenIp?: string
  lastSeenTs?: number
  isCurrent: boolean
  trust: DeviceTrust
  trustState?: DeviceTrustState
  locallyVerified: boolean
  crossSigningVerified: boolean
  signedByOwner: boolean
}

export type UserTrustView = {
  known: boolean
  verified: boolean
  crossSigningVerified: boolean
  wasCrossSigningVerified: boolean
  needsUserApproval: boolean
}

export type DeviceLoadState = 'idle' | 'loading' | 'loaded' | 'empty' | 'error'

export type UserDevicesView = {
  userId: string
  devices: DeviceView[]
  trust: UserTrustView | null
  loadState?: DeviceLoadState
  error?: string
}

export type MatrixVerificationSnapshot = {
  flows: VerificationFlowView[]
  users: UserDevicesView[]
  crossSigningReady: boolean | null
  secretStorageReady: boolean | null
  identityExists: boolean | null
  secureTransport: boolean
}

type FlowRecord = {
  id: string
  request: VerificationRequest
  direction: VerificationDirection
  requestChange: () => void
  verifier?: Verifier
  verifierHandlers?: {
    showSas: (callbacks: ShowSasCallbacks) => void
    cancel: (error: Error | import('matrix-js-sdk/lib/models/event.js').MatrixEvent) => void
    showQr: (callbacks: ShowQrCodeCallbacks) => void
  }
  verifierRunning: boolean
  sasCallbacks?: ShowSasCallbacks
  sasConfirmed: boolean
  completed: boolean
  lastLoggedPhase?: VerificationPhase
  startedAtMs?: number
  sasShownAtMs?: number
  error?: string
}

export type RefreshDevicesOptions = {
  forceDownload?: boolean
}

export type MatrixVerificationOptions = {
  isSecureContext?: () => boolean
  onSnapshot: (snapshot: MatrixVerificationSnapshot) => void
  requestRecoveryKey?: RecoveryKeyAttemptPrompt
}

const SAS_METHOD = 'm.sas.v1'

function defaultSecureContext() {
  return typeof window !== 'undefined' && window.isSecureContext
}

function errorMessage(error: unknown, fallback: string) {
  return error instanceof Error && error.message ? error.message : fallback
}

function stableRequestHash(value: string): string {
  let hash = 0x811c9dc5
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return `req-${(hash >>> 0).toString(16).padStart(8, '0')}`
}

function diagnosticError(error: unknown) {
  const value = error as { name?: unknown; errcode?: unknown; message?: unknown }
  const raw = typeof value?.message === 'string' ? value.message : ''
  const message = raw
    .replace(/https?:\/\/\S+/gi, '[url]')
    .replace(/@[A-Za-z0-9._=\-/]+:[^\s]+/g, '[user]')
    .replace(/[A-Za-z0-9_-]{32,}/g, '[redacted]')
    .slice(0, 160)
  return {
    errorType: typeof value?.name === 'string' ? value.name.slice(0, 40) : 'UnknownError',
    ...(typeof value?.errcode === 'string' ? { errcode: value.errcode.slice(0, 48) } : {}),
    ...(message ? { message } : {}),
  }
}

function toUserTrust(status: UserVerificationStatus): UserTrustView {
  return {
    known: status.known,
    verified: status.isVerified(),
    crossSigningVerified: status.isCrossSigningVerified(),
    wasCrossSigningVerified: status.wasCrossSigningVerified(),
    needsUserApproval: status.needsUserApproval,
  }
}

/** Matrix verification orchestration for one already-initialized MatrixClient. */
export class MatrixVerificationService {
  private readonly crypto: CryptoApi
  private readonly client: MatrixClient
  private readonly ownUserId: string
  private readonly ownDeviceId: string
  private readonly secureContext: () => boolean
  private readonly onSnapshot: (snapshot: MatrixVerificationSnapshot) => void
  private readonly requestRecoveryKey?: RecoveryKeyAttemptPrompt
  private readonly requests = new Map<string, FlowRecord>()
  private readonly requestIds = new WeakMap<VerificationRequest, string>()
  private readonly dedupeIds = new Map<string, string>()
  private readonly watchedUsers = new Set<string>()
  private readonly observedRoomIds = new Set<string>()
  private users: UserDevicesView[] = []
  private crossSigningReady: boolean | null = null
  private secretStorageReady: boolean | null = null
  private identityExists: boolean | null = null
  private attached = false
  private disposed = false
  private flowCounter = 0
  private refreshGeneration = 0
  private clock?: ReturnType<typeof setInterval>
  private trustRefreshTimer?: ReturnType<typeof setTimeout>
  private eventRefreshTimer?: ReturnType<typeof setTimeout>
  private inFlightRefresh: Promise<void> | null = null
  private queuedRefresh = false
  private queuedForceDownload = false
  private inFlightOwnVerificationRequest = false
  private inFlightVerificationRequests = new Set<string>()
  private readonly inFlightConfirmIds = new Set<string>()
  private readonly inFlightDeviceActions = new Set<string>()

  constructor(
    client: MatrixClient,
    ownUserId: string,
    ownDeviceId: string,
    options: MatrixVerificationOptions,
  ) {
    const crypto = client.getCrypto()
    if (!crypto) throw new Error('Rust Crypto must be initialized before verification listeners are registered.')
    this.client = client
    this.ownUserId = ownUserId
    this.ownDeviceId = ownDeviceId
    this.crypto = crypto
    this.secureContext = options.isSecureContext ?? defaultSecureContext
    this.onSnapshot = options.onSnapshot
    this.requestRecoveryKey = options.requestRecoveryKey
    this.watchedUsers.add(ownUserId)
    this.logDiagnostic('service-created', {
      cryptoAvailable: true,
      authenticatedUserMatches: client.getUserId() === ownUserId,
      authenticatedDeviceMatches: client.getDeviceId() === ownDeviceId,
      secureContext: this.secureContext(),
    })
  }

  private readonly onVerificationRequest = (request: VerificationRequest) => {
    if (this.disposed) return
    this.logDiagnostic('request-received', this.requestSummary(request))
    this.trackRequest(request, 'incoming')
  }

  private static readonly EVENT_REFRESH_DEBOUNCE_MS = 250

  private readonly onDevicesUpdated = (userIds: string[]) => {
    if (this.disposed || !userIds.some((userId) => this.watchedUsers.has(userId))) return
    // Do NOT cancel a pending forced trust refresh timer; local cache events
    // must not suppress authoritative /keys/query signature propagation.
    this.scheduleEventRefresh()
  }

  private readonly onTrustChanged = (userId: string) => {
    if (this.disposed || !this.watchedUsers.has(userId)) return
    this.logDiagnostic('trust-status-changed', { isOwnUser: userId === this.ownUserId })
    this.scheduleEventRefresh()
  }

  private readonly onKeysChanged = () => {
    if (this.disposed) return
    this.logDiagnostic('keys-changed', { listenerAttached: this.attached })
    this.scheduleEventRefresh()
  }

  start() {
    if (this.disposed) throw new Error('This verification service has been disposed.')
    if (this.attached) return
    if (!this.client.getCrypto()) throw new Error('Rust Crypto must be initialized before verification listeners are registered.')
    this.attached = true
    this.client.on(CryptoEvent.VerificationRequestReceived, this.onVerificationRequest)
    this.client.on(CryptoEvent.DevicesUpdated, this.onDevicesUpdated)
    this.client.on(CryptoEvent.UserTrustStatusChanged, this.onTrustChanged)
    this.client.on(CryptoEvent.KeysChanged, this.onKeysChanged)
    this.clock = setInterval(() => this.syncActiveFlows(), 1000)
    this.reconcileInProgressRequests()
    void this.refreshDevices()
    this.publish()
  }

  dispose() {
    if (this.disposed) return
    this.disposed = true
    this.refreshGeneration += 1
    if (this.clock !== undefined) clearInterval(this.clock)
    this.clock = undefined
    this.clearTrustRefreshTimer()
    this.clearEventRefreshTimer()
    this.queuedRefresh = false
    this.queuedForceDownload = false
    if (this.attached) {
      this.client.removeListener(CryptoEvent.VerificationRequestReceived, this.onVerificationRequest)
      this.client.removeListener(CryptoEvent.DevicesUpdated, this.onDevicesUpdated)
      this.client.removeListener(CryptoEvent.UserTrustStatusChanged, this.onTrustChanged)
      this.client.removeListener(CryptoEvent.KeysChanged, this.onKeysChanged)
      this.attached = false
    }
    for (const flow of this.requests.values()) this.detachFlow(flow)
    this.requests.clear()
    this.dedupeIds.clear()
    this.observedRoomIds.clear()
  }

  setObservedUsers(userIds: Array<string | undefined>) {
    if (this.disposed) return
    const next = new Set([this.ownUserId, ...userIds.filter((userId): userId is string => Boolean(userId))])
    if (next.size === this.watchedUsers.size && [...next].every((userId) => this.watchedUsers.has(userId))) return
    this.watchedUsers.clear()
    next.forEach((userId) => this.watchedUsers.add(userId))
    if (this.inFlightRefresh) {
      const previousByUser = new Map(this.users.map((entry) => [entry.userId, entry]))
      this.users = [...this.watchedUsers].map((userId) => previousByUser.get(userId) ?? {
        userId,
        devices: [],
        trust: null,
        loadState: 'loading',
      })
    }
    this.reconcileInProgressRequests()
    void this.refreshDevices()
  }

  setObservedRooms(roomIds: Array<string | undefined>) {
    if (this.disposed) return
    const next = new Set(roomIds.filter((roomId): roomId is string => Boolean(roomId)))
    if (next.size === this.observedRoomIds.size && [...next].every((roomId) => this.observedRoomIds.has(roomId))) return
    this.observedRoomIds.clear()
    next.forEach((roomId) => this.observedRoomIds.add(roomId))
    this.reconcileInProgressRequests()
  }

  reconcileInProgressRequests(): number {
    if (this.disposed) return 0
    const candidates: VerificationRequest[] = []
    try {
      if (typeof this.crypto.getVerificationRequestsToDeviceInProgress === 'function') {
        const toDevice = this.crypto.getVerificationRequestsToDeviceInProgress(this.ownUserId)
        if (Array.isArray(toDevice)) candidates.push(...toDevice)
      }
      if (typeof this.crypto.findVerificationRequestDMInProgress === 'function' && this.observedRoomIds.size > 0) {
        const peerUsers = [...this.watchedUsers].filter((userId) => userId !== this.ownUserId)
        if (peerUsers.length > 0) {
          for (const roomId of this.observedRoomIds) {
            for (const userId of peerUsers) {
              const dmRequest = this.crypto.findVerificationRequestDMInProgress(roomId, userId)
              if (dmRequest) candidates.push(dmRequest)
            }
          }
        }
      }
    } catch (error) {
      this.logDiagnostic('pending-requests-reconcile-error', diagnosticError(error))
      return 0
    }

    let reconciledCount = 0
    for (let candidateIndex = 0; candidateIndex < candidates.length; candidateIndex += 1) {
      const request = candidates[candidateIndex]
      if (!request) continue
      try {
        const phase = request.phase
        if (phase === VerificationPhase.Cancelled || phase === VerificationPhase.Done) continue
        if (request.timeout === 0) continue
        const dedupeKey = this.buildDedupeKey(request)
        const existingId = this.requestIds.get(request) ?? (dedupeKey ? this.dedupeIds.get(dedupeKey) : undefined)
        if (existingId && this.requests.has(existingId)) {
          // Keep already-tracked flows intact during reconciliation to avoid wrapper churn
          // and listener disruption, especially while a SAS verifier is active.
          continue
        }
        const direction: VerificationDirection = request.initiatedByMe ? 'outgoing' : 'incoming'
        this.trackRequest(request, direction)
        reconciledCount += 1
      } catch (error) {
        this.logDiagnostic('pending-requests-reconcile-error', {
          candidateIndex,
          ...diagnosticError(error),
        })
      }
    }

    if (reconciledCount > 0 || candidates.length > 0) {
      let activeFlowCount = 0
      for (const flow of this.requests.values()) {
        try {
          if (flow.request.pending) activeFlowCount += 1
        } catch {
          activeFlowCount += 1
        }
      }
      this.logDiagnostic('pending-requests-reconciled', {
        candidateCount: candidates.length,
        reconciledCount,
        activeFlowCount,
        listenerAttached: this.attached,
      })
    }
    return reconciledCount
  }

  async refreshDevices(options: RefreshDevicesOptions = {}): Promise<void> {
    if (this.disposed) return
    const forceDownload = options.forceDownload !== false
    if (this.inFlightRefresh) {
      this.queuedRefresh = true
      if (forceDownload) this.queuedForceDownload = true
      return this.inFlightRefresh
    }

    const runLoop = async (): Promise<void> => {
      let nextForce = forceDownload
      try {
        while (!this.disposed) {
          this.queuedRefresh = false
          this.queuedForceDownload = false
          await this.performRefreshDevices(nextForce)
          if (!this.queuedRefresh || this.disposed) break
          nextForce = this.queuedForceDownload
        }
      } finally {
        this.inFlightRefresh = null
        this.queuedRefresh = false
        this.queuedForceDownload = false
      }
    }

    const promise = runLoop()
    this.inFlightRefresh = promise
    return promise
  }

  private async performRefreshDevices(forceDownload: boolean): Promise<void> {
    if (this.disposed) return
    const generation = ++this.refreshGeneration
    const userIds = [...this.watchedUsers]
    // Immediately expose loading state while preserving any previously loaded devices
    // so refreshes do not flash an empty state.
    const previousByUser = new Map(this.users.map((entry) => [entry.userId, entry]))
    this.users = userIds.map((userId) => {
      const prev = previousByUser.get(userId)
      return {
        userId,
        devices: prev?.devices ?? [],
        trust: prev?.trust ?? null,
        loadState: 'loading',
      }
    })
    this.publish()
    try {
      const hasServerIdentity = typeof this.crypto.userHasCrossSigningKeys === 'function'
        ? await this.crypto.userHasCrossSigningKeys(this.ownUserId, forceDownload).catch(() => false)
        : false
      let deviceMapError: string | undefined
      const [deviceMap, crossSigningReady, secretStorageReady, ownKeys, ownServerDevices] = await Promise.all([
        this.crypto.getUserDeviceInfo(userIds, forceDownload).catch(() => {
          deviceMapError = 'Could not load device list from the homeserver.'
          return new Map<string, Map<string, { deviceId: string; displayName?: string }>>()
        }),
        this.crypto.isCrossSigningReady().catch(() => false),
        typeof this.crypto.isSecretStorageReady === 'function'
          ? this.crypto.isSecretStorageReady().catch(() => false)
          : Promise.resolve(false),
        typeof this.crypto.getUserCrossSigningKeys === 'function'
          ? this.crypto.getUserCrossSigningKeys(this.ownUserId).catch(() => null)
          : Promise.resolve(null),
        typeof this.client.getDevices === 'function'
          ? fetchMatrixDevicesMetadata(this.client).catch(() => new Map())
          : Promise.resolve(new Map()),
      ])
      const users = await Promise.all(userIds.map(async (userId): Promise<UserDevicesView> => {
        let trust: UserTrustView | null = null
        let error: string | undefined
        try { trust = toUserTrust(await this.crypto.getUserVerificationStatus(userId)) }
        catch { error = 'Could not read this user’s verification status.' }

        let userDevices: Array<{ deviceId: string; displayName?: string }> = [...(deviceMap.get(userId)?.values() ?? [])]
        let loadFailed = Boolean(deviceMapError && userDevices.length === 0)

        // For tracked users whose local device cache is still empty (or when getUserDeviceInfo
        // returned nothing), explicitly fetch device keys via Matrix Client-Server /keys/query.
        // Only perform this fallback on forced downloads so event-driven refreshes never loop.
        if (forceDownload && userDevices.length === 0 && typeof this.client.downloadKeysForUsers === 'function') {
          try {
            const downloaded = await this.client.downloadKeysForUsers([userId])
            const serverKeys = downloaded?.device_keys?.[userId]
            if (serverKeys && typeof serverKeys === 'object') {
              userDevices = Object.entries(serverKeys).map(([deviceId, info]) => {
                const rawName = (info as { unsigned?: { device_display_name?: unknown } })?.unsigned?.device_display_name
                return {
                  deviceId,
                  ...(typeof rawName === 'string' && rawName.trim() ? { displayName: rawName.trim() } : {}),
                }
              })
              loadFailed = false
            }
          } catch {
            loadFailed = true
            if (!error) error = 'Could not load device information. Please try again.'
          }
        }
        if (loadFailed && !error) error = deviceMapError ?? 'Could not load device information.'

        const deviceViews = await Promise.all(userDevices.map(async (device): Promise<DeviceView> => {
          const meta = userId === this.ownUserId ? ownServerDevices.get(device.deviceId) : undefined
          const displayName = device.displayName ?? meta?.displayName
          const lastSeenIp = meta?.lastSeenIp
          const lastSeenTs = meta?.lastSeenTs
          const isCurrent = userId === this.ownUserId && device.deviceId === this.ownDeviceId
          const platform = userId === this.ownUserId ? inferDevicePlatformLabel(displayName, isCurrent) : undefined
          try {
            const status = await this.crypto.getDeviceVerificationStatus(userId, device.deviceId)
            const trustState = evaluateDeviceTrustState(status)
            return {
              userId,
              deviceId: device.deviceId,
              ...(displayName ? { displayName } : {}),
              ...(platform ? { platform } : {}),
              ...(lastSeenIp ? { lastSeenIp } : {}),
              ...(typeof lastSeenTs === 'number' ? { lastSeenTs } : {}),
              isCurrent,
              trust: deviceTrustFromState(trustState),
              trustState,
              locallyVerified: Boolean(status?.localVerified),
              crossSigningVerified: Boolean(status?.crossSigningVerified),
              signedByOwner: Boolean(status?.signedByOwner),
            }
          } catch {
            return {
              userId,
              deviceId: device.deviceId,
              ...(displayName ? { displayName } : {}),
              ...(platform ? { platform } : {}),
              ...(lastSeenIp ? { lastSeenIp } : {}),
              ...(typeof lastSeenTs === 'number' ? { lastSeenTs } : {}),
              isCurrent,
              trust: 'unknown',
              trustState: 'unknown',
              locallyVerified: false,
              crossSigningVerified: false,
              signedByOwner: false,
            }
          }
        }))
        const loadState: DeviceLoadState = loadFailed ? 'error' : deviceViews.length > 0 ? 'loaded' : 'empty'
        return { userId, devices: deviceViews, trust, loadState, ...(error ? { error } : {}) }
      }))
      if (this.disposed || generation !== this.refreshGeneration) return
      this.users = users
      this.crossSigningReady = crossSigningReady
      this.secretStorageReady = secretStorageReady
      this.identityExists = Boolean(hasServerIdentity || (ownKeys && Object.values(ownKeys).some(Boolean)))
      this.publish()
    } catch {
      if (this.disposed || generation !== this.refreshGeneration) return
      this.users = userIds.map((userId) => ({
        userId,
        devices: [],
        trust: null,
        loadState: 'error',
        error: 'Could not load device verification information.',
      }))
      this.crossSigningReady = false
      this.secretStorageReady = false
      this.identityExists = null
      this.publish()
    }
  }

  async requestOwnUserVerification() {
    this.requireSecureTransport()
    if (this.inFlightOwnVerificationRequest) {
      this.logDiagnostic('own-device-request-blocked-duplicate', {
        reason: 'in-flight',
        listenerAttached: this.attached,
      })
      throw new Error('A device verification request is already in progress. Finish or cancel it before starting another.')
    }
    this.inFlightOwnVerificationRequest = true
    try {
      this.reconcileInProgressRequests()
      const activeOwnFlow = [...this.requests.values()].find(
        (flow) => flow.request.isSelfVerification && flow.request.pending && flow.request.timeout !== 0,
      )
      if (activeOwnFlow) {
        this.logDiagnostic('own-device-request-blocked-duplicate', {
          ...this.flowSummary(activeOwnFlow),
          listenerAttached: this.attached,
        })
        throw new Error('A device verification request is already in progress. Finish or cancel it before starting another.')
      }
      const devices = await this.crypto.getUserDeviceInfo([this.ownUserId], true)
      const ownDevices = devices.get(this.ownUserId)
      const others = [...(ownDevices?.values() ?? [])].filter((device) => device.deviceId !== this.ownDeviceId)
      this.logDiagnostic('own-device-request-attempt', {
        currentDeviceListed: Boolean(ownDevices?.has(this.ownDeviceId)),
        otherActiveDeviceCount: others.length,
        authenticatedDeviceMatches: this.client.getDeviceId() === this.ownDeviceId,
      })
      if (!others.length) {
        this.logDiagnostic('own-device-request-error', { reason: 'no-other-active-device', currentDeviceListed: Boolean(ownDevices?.has(this.ownDeviceId)) })
        throw new Error('No other active SA Chat device was found for this account.')
      }
      const request = await this.crypto.requestOwnUserVerification()
      this.logDiagnostic('own-device-request-sent', this.requestSummary(request))
      return this.createOutgoing(request)
    } catch (error) {
      if (!(error instanceof Error && /already in progress|no other active/i.test(error.message))) {
        this.logDiagnostic('own-device-request-error', diagnosticError(error))
      }
      if (error instanceof Error && /no existing cross-signing key/i.test(error.message)) {
        throw new Error('This Matrix account has no cross-signing identity yet. Set up cross-signing in a trusted Matrix client before verifying this device.')
      }
      throw error
    } finally {
      this.inFlightOwnVerificationRequest = false
    }
  }

  async requestDeviceVerification(userId: string, deviceId: string) {
    this.requireSecureTransport()
    const normalizedDeviceId = deviceId.trim()
    if (userId !== this.ownUserId) throw new Error('Specific-device verification is only enabled for your own devices in this phase.')
    if (normalizedDeviceId === this.ownDeviceId.trim()) throw new Error('This device cannot verify itself.')
    const reqKey = `device:${userId}:${normalizedDeviceId}`
    if (this.inFlightVerificationRequests.has(reqKey)) {
      throw new Error('A verification request to this device is already in progress.')
    }
    this.inFlightVerificationRequests.add(reqKey)
    try {
      if (!await this.crypto.isCrossSigningReady()) throw new Error('Set up and verify cross-signing on this device before requesting specific-device verification.')
      const devices = await this.crypto.getUserDeviceInfo([userId], true)
      if (!devices.get(userId)?.has(normalizedDeviceId)) throw new Error('That device is no longer active on this account.')
      return this.createOutgoing(await this.crypto.requestDeviceVerification(userId, normalizedDeviceId))
    } finally {
      this.inFlightVerificationRequests.delete(reqKey)
    }
  }

  async requestVerificationDM(userId: string, roomId: string) {
    this.requireSecureTransport()
    const normalizedUserId = userId.trim()
    const normalizedRoomId = roomId.trim()
    if (!normalizedUserId || !/^@[^:\s]+:[^\s]+$/.test(normalizedUserId)) {
      throw new Error('Choose a valid Matrix user ID to verify.')
    }
    if (!normalizedRoomId || !normalizedRoomId.startsWith('!')) {
      throw new Error('Choose a valid encrypted room to verify this person.')
    }
    if (normalizedUserId === this.ownUserId) throw new Error('Use own-device verification for another device on your account.')
    const reqKey = `dm:${normalizedUserId}:${normalizedRoomId}`
    if (this.inFlightVerificationRequests.has(reqKey)) {
      throw new Error('A verification request in this conversation is already in progress.')
    }
    this.inFlightVerificationRequests.add(reqKey)
    try {
      this.reconcileInProgressRequests()
      const activePeerFlow = [...this.requests.values()].find(
        (flow) => !flow.request.isSelfVerification && flow.request.otherUserId === normalizedUserId && flow.request.pending && flow.request.timeout !== 0,
      )
      if (activePeerFlow) {
        this.logDiagnostic('peer-request-blocked-duplicate', {
          ...this.flowSummary(activePeerFlow),
          listenerAttached: this.attached,
        })
        throw new Error('A verification request with this person is already in progress. Finish or cancel it before starting another.')
      }
      const room: Room | null = this.client.getRoom(normalizedRoomId)
      if (!room || !room.hasEncryptionStateEvent() || room.getMyMembership() !== 'join' || room.getMember(normalizedUserId)?.membership !== 'join') {
        throw new Error('Verify a person only from an encrypted room that both of you have joined.')
      }

      // Ensure the peer's cross-signing identity and device list are queried/loaded
      // before calling requestVerificationDM(), because matrix-js-sdk@45.2.0 checks
      // olmMachine.getIdentity(userId) and throws "unknown userId" if unavailable.
      let hasIdentity = true
      if (typeof this.crypto.userHasCrossSigningKeys === 'function') {
        try {
          hasIdentity = await this.crypto.userHasCrossSigningKeys(normalizedUserId, true)
        } catch (error) {
          this.logDiagnostic('dm-identity-refresh-error', diagnosticError(error))
          throw new Error('Could not check this person’s cross-signing identity with the homeserver. Check your connection and try again.')
        }
      }

      if (typeof this.crypto.getUserDeviceInfo === 'function') {
        let devices: Map<string, Map<string, { deviceId: string; displayName?: string }>>
        try {
          devices = await this.crypto.getUserDeviceInfo([normalizedUserId], true)
        } catch (error) {
          this.logDiagnostic('dm-device-refresh-error', diagnosticError(error))
          throw new Error('Could not load this person’s active device list from the homeserver. Check your connection and try again.')
        }
        const peerDevices = [...(devices?.get(normalizedUserId)?.values() ?? [])]
        this.logDiagnostic('peer-request-attempt', {
          peerDeviceCount: peerDevices.length,
          hasRoomId: Boolean(normalizedRoomId),
        })
        if (peerDevices.length === 0) {
          this.logDiagnostic('peer-request-error', { reason: 'no-active-peer-device' })
          throw new Error('No active devices were found for this person. Ask them to sign in and try again.')
        }
      }

      if (typeof this.crypto.userHasCrossSigningKeys === 'function' && !hasIdentity) {
        this.logDiagnostic('peer-request-error', { reason: 'peer-identity-missing' })
        throw new Error('This person has not set up Matrix cross-signing yet, so DM identity verification cannot start. Ask them to enable Cross-Signing & Recovery first.')
      }

      const status = await this.crypto.getUserVerificationStatus(normalizedUserId)
      if (status.isCrossSigningVerified() && !status.needsUserApproval) {
        throw new Error('This person’s current cross-signing identity is already verified.')
      }
      if (!status.known) {
        this.logDiagnostic('peer-request-error', { reason: 'peer-identity-missing' })
        throw new Error('This person has not set up cross-signing identity yet, so in-chat identity verification cannot start. Ask them to finish Cross-signing & recovery setup first.')
      }

      try {
        const request = await this.crypto.requestVerificationDM(normalizedUserId, normalizedRoomId)
        this.logDiagnostic('peer-request-sent', this.requestSummary(request))
        return this.createOutgoing(request)
      } catch (error) {
        this.logDiagnostic('peer-request-error', diagnosticError(error))
        if (error instanceof Error && /unknown userid/i.test(error.message)) {
          this.logDiagnostic('dm-request-unknown-user', diagnosticError(error))
          throw new Error('This person’s cross-signing identity is not available on this device yet. Refresh devices or confirm they have enabled Cross-Signing & Recovery, then try again.')
        }
        throw error
      }
    } finally {
      this.inFlightVerificationRequests.delete(reqKey)
    }
  }

  async acceptRequest(id: string) {
    this.requireSecureTransport()
    const flow = this.getFlow(id)
    if (flow.direction !== 'incoming') throw new Error('Only incoming verification requests can be accepted here.')
    if (flow.request.phase !== VerificationPhase.Requested) throw new Error('This request is no longer waiting for acceptance.')
    this.logDiagnostic('request-accept-started', this.flowSummary(flow))
    try { await flow.request.accept(); this.logDiagnostic('request-accepted', this.flowSummary(flow)); this.publish() }
    catch (error) { this.logDiagnostic('request-accept-error', diagnosticError(error)); this.setError(flow, error, 'Could not accept the verification request.') }
  }

  async rejectRequest(id: string) {
    this.requireSecureTransport()
    const flow = this.getFlow(id)
    if (flow.direction !== 'incoming') throw new Error('Only incoming verification requests can be rejected here.')
    this.logDiagnostic('request-decline-started', this.flowSummary(flow))
    try { await flow.request.cancel({ reason: 'Declined in SA Chat' }); this.logDiagnostic('request-declined', this.flowSummary(flow)); this.publish() }
    catch (error) { this.logDiagnostic('request-decline-error', diagnosticError(error)); this.setError(flow, error, 'Could not decline the verification request.') }
  }

  async startSas(id: string) {
    this.requireSecureTransport()
    const flow = this.getFlow(id)
    if (flow.request.phase !== VerificationPhase.Ready) throw new Error('Wait for the other device to accept this request before starting SAS.')
    const supportsSas = typeof flow.request.otherPartySupportsMethod === 'function'
      ? flow.request.otherPartySupportsMethod(SAS_METHOD)
      : flow.request.methods.includes(SAS_METHOD)
    if (!supportsSas) throw new Error('The other device does not support SAS emoji or number comparison.')
    this.logDiagnostic('sas-start-requested', this.flowSummary(flow))
    try {
      const verifier = await flow.request.startVerification(SAS_METHOD)
      this.startVerifier(flow, verifier)
    } catch (error) { this.logDiagnostic('sas-start-error', diagnosticError(error)); this.setError(flow, error, 'Could not start SAS verification.') }
  }

  async renameDevice(
    deviceId: string,
    displayName: string,
    options: { requestPassword?: PasswordPrompt; targetUserId?: string } = {},
  ): Promise<string> {
    this.requireSecureTransport()
    const targetUserId = options.targetUserId ?? this.ownUserId
    const flightKey = `rename:${targetUserId}:${deviceId.trim()}`
    if (this.inFlightDeviceActions.has(flightKey)) {
      throw new Error('A rename request is already in progress for this device.')
    }
    this.inFlightDeviceActions.add(flightKey)
    try {
      const normalizedName = await renameMatrixDevice(this.client, deviceId, displayName, {
        targetUserId,
        authenticatedUserId: this.ownUserId,
        requestPassword: options.requestPassword,
      })
      this.logDiagnostic('device-renamed', { targetIsCurrent: deviceId.trim() === this.ownDeviceId.trim() })
      await this.refreshDevices()
      return normalizedName
    } finally {
      this.inFlightDeviceActions.delete(flightKey)
    }
  }

  async revokeDevice(
    deviceId: string,
    requestPassword: PasswordPrompt,
    options: { targetUserId?: string; allowCurrentDevice?: boolean } = {},
  ): Promise<{ revokedCurrentDevice: boolean }> {
    this.requireSecureTransport()
    const targetUserId = options.targetUserId ?? this.ownUserId
    const flightKey = `revoke:${targetUserId}:${deviceId.trim()}`
    if (this.inFlightDeviceActions.has(flightKey)) {
      throw new Error('A revocation request is already in progress for this device.')
    }
    this.inFlightDeviceActions.add(flightKey)
    try {
      await revokeMatrixDevice(this.client, this.ownUserId, deviceId, requestPassword, {
        targetUserId,
        currentDeviceId: this.ownDeviceId,
        allowCurrentDevice: options.allowCurrentDevice,
      })
      const revokedCurrentDevice = deviceId.trim() === this.ownDeviceId.trim()
      this.logDiagnostic('device-revoked', { targetIsCurrent: revokedCurrentDevice })
      if (!revokedCurrentDevice) {
        await this.refreshDevices()
      }
      return { revokedCurrentDevice }
    } finally {
      this.inFlightDeviceActions.delete(flightKey)
    }
  }

  /**
   * Locally block or unblock a Matrix device in Rust Crypto (`LocalTrust.BlackListed` / `Unset`).
   * Because `matrix-js-sdk@45.2.0` does not emit `UserTrustStatusChanged` or `DevicesUpdated`
   * after `setDeviceBlocked()`, this method explicitly refreshes local trust state afterwards.
   * Local blocking prevents sending future room keys to the device; it does NOT revoke it on the server.
   */
  async setDeviceBlocked(userId: string, deviceId: string, blocked = true): Promise<void> {
    this.requireSecureTransport()
    const normalizedUserId = userId.trim()
    const normalizedDeviceId = deviceId.trim()
    if (!normalizedUserId || !/^@[^:\s]+:[^\s]+$/.test(normalizedUserId)) {
      throw new Error('Choose a valid Matrix user ID.')
    }
    if (!normalizedDeviceId) {
      throw new Error('Choose a valid Matrix device ID.')
    }
    if (blocked && normalizedUserId === this.ownUserId && normalizedDeviceId === this.ownDeviceId.trim()) {
      throw new Error('This active device cannot be blocked locally. Use Sign out or manage it from another device.')
    }
    const flightKey = `block:${normalizedUserId}:${normalizedDeviceId}`
    if (this.inFlightDeviceActions.has(flightKey)) {
      throw new Error('A block/unblock request is already in progress for this device.')
    }
    if (typeof this.crypto.setDeviceBlocked !== 'function') {
      throw new Error('This Matrix SDK build does not support local device blocking.')
    }

    this.inFlightDeviceActions.add(flightKey)
    try {
      await this.crypto.setDeviceBlocked(normalizedUserId, normalizedDeviceId, blocked)
      this.logDiagnostic(blocked ? 'device-blocked-local' : 'device-unblocked-local', {
        targetIsOwnUser: normalizedUserId === this.ownUserId,
      })

      try {
        await this.refreshDevices({ forceDownload: false })
      } catch (refreshError) {
        this.logDiagnostic('device-block-refresh-error', diagnosticError(refreshError))
        throw new Error(
          blocked
            ? 'Device was blocked locally, but refreshing trust status failed. Refresh manually to confirm.'
            : 'Device was unblocked locally, but refreshing trust status failed. Refresh manually to confirm.',
        )
      }
      const userEntry = this.users.find((u) => u.userId === normalizedUserId)
      if (userEntry?.loadState === 'error') {
        throw new Error(
          blocked
            ? 'Device was blocked locally, but refreshing trust status failed. Refresh manually to confirm.'
            : 'Device was unblocked locally, but refreshing trust status failed. Refresh manually to confirm.',
        )
      }
    } finally {
      this.inFlightDeviceActions.delete(flightKey)
    }
  }

  async revokeOtherDevices(
    requestPassword: PasswordPrompt,
  ): Promise<string[]> {
    this.requireSecureTransport()
    const normalizedOwnDeviceId = this.ownDeviceId.trim()
    if (!normalizedOwnDeviceId) {
      throw new Error('Current device ID is unavailable. Refresh devices before revoking other sessions.')
    }
    const flightKey = `revoke-others:${this.ownUserId}`
    if (this.inFlightDeviceActions.has(flightKey)) {
      throw new Error('A request to revoke other devices is already in progress.')
    }
    this.inFlightDeviceActions.add(flightKey)
    try {
      await this.refreshDevices()
      if (this.disposed) {
        throw new Error('Device verification service was closed before revocation could complete.')
      }
      const own = this.users.find((user) => user.userId === this.ownUserId)
      if (!own || own.loadState === 'error') {
        throw new Error(own?.error || 'Unable to load devices from the homeserver. Try refreshing before revoking other sessions.')
      }
      const otherIds = own.devices
        .filter((device) => !device.isCurrent && device.deviceId.trim() !== normalizedOwnDeviceId)
        .map((device) => device.deviceId)
      const revoked = await revokeOtherMatrixDevices(
        this.client,
        this.ownUserId,
        normalizedOwnDeviceId,
        otherIds,
        requestPassword,
      )
      this.logDiagnostic('other-devices-revoked', { count: revoked.length })
      if (!this.disposed) {
        await this.refreshDevices()
      }
      return revoked
    } finally {
      this.inFlightDeviceActions.delete(flightKey)
    }
  }

  async confirmSas(id: string, promptOverride?: RecoveryKeyAttemptPrompt) {
    this.requireSecureTransport()
    if (this.inFlightConfirmIds.has(id)) {
      this.logDiagnostic('sas-confirm-ignored-duplicate', { listenerAttached: this.attached })
      return
    }
    const flow = this.getFlow(id)
    if (!flow.sasCallbacks) throw new Error('There is no SAS comparison waiting for confirmation.')
    const callbacks = flow.sasCallbacks
    const recoveryPrompt = promptOverride ?? this.requestRecoveryKey
    const keyStore = getSecretStorageKeyStore(this.client)

    this.inFlightConfirmIds.add(id)
    try {
      try {
        await this.ensureCrossSigningUnlockedIfNeeded(keyStore, recoveryPrompt)
      } catch (error) {
        this.logDiagnostic('sas-secret-storage-unlock-error', {
          ...this.flowSummary(flow),
          ...diagnosticError(error),
        })
        this.setError(flow, error, 'Could not unlock cross-signing keys from Secret Storage.')
        throw error
      }

      flow.error = undefined
      flow.sasCallbacks = undefined
      flow.sasConfirmed = true
      this.logDiagnostic('sas-local-confirm-requested', {
        ...this.flowSummary(flow),
        localConfirmRequested: true,
      })
      this.publish()
      try {
        if (keyStore && recoveryPrompt) {
          await keyStore.withRecoveryKeyPrompt(
            (requestedKeys, secretName) => this.runRecoveryPrompt(keyStore, requestedKeys, secretName, recoveryPrompt),
            () => callbacks.confirm(),
          )
        } else {
          await callbacks.confirm()
        }
        this.logDiagnostic('sas-match-confirmed', {
          ...this.flowSummary(flow),
          localConfirmSucceeded: true,
          macExchangeCompleted: flow.completed || flow.request.phase === VerificationPhase.Done,
        })
        void this.refreshDevices({ forceDownload: false })
        this.publish()
      } catch (error) {
        // Restore callbacks so the user can retry Match or cancel instead of being stuck.
        if (!flow.completed && flow.request.phase !== VerificationPhase.Done && flow.request.phase !== VerificationPhase.Cancelled) {
          flow.sasCallbacks = callbacks
          flow.sasConfirmed = false
        }
        this.logDiagnostic('sas-confirm-error', {
          ...this.flowSummary(flow),
          localConfirmSucceeded: false,
          ...diagnosticError(error),
        })
        this.setError(flow, error, 'Could not confirm the matching SAS values.')
      }
    } finally {
      this.inFlightConfirmIds.delete(id)
    }
  }

  private async ensureCrossSigningUnlockedIfNeeded(
    keyStore: ReturnType<typeof getSecretStorageKeyStore>,
    recoveryPrompt?: RecoveryKeyAttemptPrompt,
  ) {
    if (!keyStore || !recoveryPrompt || typeof this.crypto.getCrossSigningStatus !== 'function') return
    const status = await this.crypto.getCrossSigningStatus().catch(() => null)
    if (!status?.privateKeysInSecretStorage) return
    const hasAllLocal = status.privateKeysCachedLocally.masterKey
      && status.privateKeysCachedLocally.selfSigningKey
      && status.privateKeysCachedLocally.userSigningKey
    if (hasAllLocal) return
    if (typeof this.crypto.bootstrapCrossSigning !== 'function') return

    await keyStore.withRecoveryKeyPrompt(
      (requestedKeys, secretName) => this.runRecoveryPrompt(keyStore, requestedKeys, secretName, recoveryPrompt),
      async () => {
        const verifiedStatus = await this.crypto.getCrossSigningStatus()
        if (!verifiedStatus.privateKeysInSecretStorage) return
        // Safe restore-only call: privateKeysInSecretStorage === true ensures CrossSigningIdentity
        // imports existing keys from Secret Storage without resetting keys.
        await this.crypto.bootstrapCrossSigning!({})
      },
    )
    await this.refreshDevices()
  }

  private async runRecoveryPrompt(
    keyStore: NonNullable<ReturnType<typeof getSecretStorageKeyStore>>,
    requestedKeys: Parameters<typeof unlockSecretStorageWithRecoveryPrompt>[2],
    secretName: string,
    recoveryPrompt: RecoveryKeyAttemptPrompt,
  ) {
    const unlocked = await unlockSecretStorageWithRecoveryPrompt(
      this.client,
      keyStore,
      requestedKeys,
      secretName,
      recoveryPrompt,
      { maxAttempts: 5 },
    )
    if (!unlocked) {
      throw new Error('Recovery key unlock was cancelled. Enter your recovery key and choose Match again to complete verification.')
    }
    return unlocked
  }

  mismatchSas(id: string) {
    this.requireSecureTransport()
    const flow = this.getFlow(id)
    if (!flow.sasCallbacks) throw new Error('There is no SAS comparison waiting for a match decision.')
    const callbacks = flow.sasCallbacks
    flow.sasCallbacks = undefined
    flow.error = 'The SAS values did not match. Verification was cancelled and the device remains unverified.'
    this.logDiagnostic('sas-mismatch', this.flowSummary(flow))
    this.publish()
    callbacks.mismatch()
  }

  async cancel(id: string) {
    this.requireSecureTransport()
    const flow = this.getFlow(id)
    flow.sasCallbacks = undefined
    this.logDiagnostic('cancellation-requested', this.flowSummary(flow))
    try {
      if (flow.verifier && flow.request.phase === VerificationPhase.Started) {
        flow.verifier.cancel(new Error('Cancelled by the user in SA Chat.'))
      } else {
        await flow.request.cancel({ reason: 'Cancelled by the user in SA Chat' })
      }
      flow.error = 'Verification cancelled. This device remains unverified.'
      this.logDiagnostic('verification-cancelled', this.flowSummary(flow))
      this.publish()
    } catch (error) { this.logDiagnostic('verification-cancel-error', diagnosticError(error)); this.setError(flow, error, 'Could not cancel verification.') }
  }

  dismiss(id: string) {
    const flow = this.getFlow(id)
    if (flow.request.pending) throw new Error('Cancel or finish verification before dismissing it.')
    this.detachFlow(flow)
    this.requests.delete(id)
    this.dedupeIds.forEach((value, key) => { if (value === id) this.dedupeIds.delete(key) })
    this.publish()
  }

  getSnapshot(): MatrixVerificationSnapshot {
    return {
      flows: [...this.requests.values()].map((flow) => this.toView(flow)),
      users: this.users,
      crossSigningReady: this.crossSigningReady,
      secretStorageReady: this.secretStorageReady,
      identityExists: this.identityExists,
      secureTransport: this.secureContext(),
    }
  }

  /**
   * Derive an authoritative per-room security summary from Matrix room state,
   * cross-signing trust, device verification status, and active verification flows.
   * Never classifies an unknown device as verified.
   */
  getRoomSecuritySummary(roomId: string): RoomSecuritySummary | null {
    const room = this.client.getRoom(roomId)
    if (!room) return null
    const encrypted = room.hasEncryptionStateEvent()
    const joinedMembers = room.getJoinedMembers()
    const flows = [...this.requests.values()]
    const usersById = new Map(this.users.map((u) => [u.userId, u]))

    let verifiedDeviceCount = 0
    let localOnlyVerifiedDeviceCount = 0
    let unverifiedDeviceCount = 0
    let pendingDeviceCount = 0
    let failedDeviceCount = 0
    let blockedDeviceCount = 0
    let unknownDeviceCount = 0
    let anyChangedIdentity = false

    const members: RoomMemberSecurityView[] = joinedMembers.map((member) => {
      const userEntry = usersById.get(member.userId)
      const trust = userEntry?.trust ?? null
      const loadState: DeviceLoadState = userEntry?.loadState ?? 'idle'
      const hasChangedIdentity = Boolean(trust?.needsUserApproval)
      if (hasChangedIdentity) anyChangedIdentity = true

      const devices: RoomDeviceSummary[] = (userEntry?.devices ?? []).map((device) => {
        // Historical-failure policy:
        // - Active (non-completed, non-errored, non-cancelled, non-timed-out) flow wins (`pending`).
        // - Otherwise, inspect flows matching (userId, deviceId) in reverse chronological order
        //   (most recently tracked flow wins) so an old failure never overrides a newer attempt
        //   or a later completed verification.
        // - Ordinary user cancellation, timeout, and SAS mismatch remain `unverified` (not `failed`).
        const deviceFlows = flows.filter(
          (f) =>
            f.request.otherUserId === device.userId
            && (!f.request.otherDeviceId || f.request.otherDeviceId === device.deviceId),
        )
        const activeFlow = [...deviceFlows].reverse().find(
          (f) =>
            !f.completed
            && !f.error
            && f.request.phase !== VerificationPhase.Done
            && f.request.phase !== VerificationPhase.Cancelled
            && f.request.timeout !== 0,
        )
        const exactDeviceFlows = deviceFlows.filter((f) => f.request.otherDeviceId === device.deviceId)
        const latestExactFlow = !activeFlow && exactDeviceFlows.length > 0
          ? exactDeviceFlows[exactDeviceFlows.length - 1]
          : undefined
        const cancelledFlow =
          latestExactFlow?.request.phase === VerificationPhase.Cancelled
            ? latestExactFlow
            : undefined
        const failedFlow =
          latestExactFlow
          && Boolean(latestExactFlow.error)
          && !latestExactFlow.completed
          && latestExactFlow.request.phase !== VerificationPhase.Done
          && latestExactFlow.request.phase !== VerificationPhase.Cancelled
            ? latestExactFlow
            : undefined

        const resolvedTrustState = device.trustState ?? evaluateDeviceTrustState(
          device.trust === 'unknown'
            ? null
            : {
                blocked: device.trust === 'blocked',
                crossSigningVerified: device.crossSigningVerified,
                localVerified: device.locallyVerified,
              },
        )
        let status: RoomDeviceTrustStatus
        let trustReason: string
        if (resolvedTrustState === 'blocked') {
          status = 'blocked'
          trustReason = 'Blocked locally on this device.'
        } else if (resolvedTrustState === 'verified_cross_signed') {
          status = 'verified'
          trustReason = 'Verified through valid Matrix cross-signing signatures.'
        } else if (activeFlow) {
          status = 'pending'
          trustReason = 'Interactive verification is currently in progress.'
        } else if (failedFlow) {
          status = 'failed'
          trustReason = failedFlow.error || 'Verification attempt failed.'
        } else if (resolvedTrustState === 'unknown') {
          status = 'unknown'
          trustReason = 'Verification status could not be determined from Matrix Crypto.'
        } else if (resolvedTrustState === 'verified_local_only') {
          status = 'verified_local_only'
          trustReason = device.isCurrent
            ? 'This session is locally verified only and is not yet cross-signed.'
            : 'Verified locally on this device only; cross-signing signature is not established.'
        } else {
          status = 'unverified'

          if (cancelledFlow) {
            trustReason = this.cancellationMessage(cancelledFlow.request)
          } else if (device.isCurrent && !device.crossSigningVerified) {
            trustReason = 'This current session is not yet verified by your account’s cross-signing key.'
          } else if (device.signedByOwner) {
            trustReason = 'Signed by account owner, but full cross-signing verification is not established.'
          } else {
            trustReason = 'No trusted cross-signing or local verification signature found.'
          }
        }

        if (status === 'verified') verifiedDeviceCount += 1
        else if (status === 'verified_local_only') localOnlyVerifiedDeviceCount += 1
        else if (status === 'unverified') unverifiedDeviceCount += 1
        else if (status === 'pending') pendingDeviceCount += 1
        else if (status === 'failed') failedDeviceCount += 1
        else if (status === 'blocked') blockedDeviceCount += 1
        else unknownDeviceCount += 1

        return {
          userId: device.userId,
          deviceId: device.deviceId,
          ...(device.displayName ? { displayName: device.displayName } : {}),
          ...(device.platform ? { platform: device.platform } : {}),
          ...(device.lastSeenIp ? { lastSeenIp: device.lastSeenIp } : {}),
          ...(typeof device.lastSeenTs === 'number' ? { lastSeenTs: device.lastSeenTs } : {}),
          isCurrent: device.isCurrent,
          status,
          trustState: resolvedTrustState,
          trustReason,
          locallyVerified: device.locallyVerified,
          crossSigningVerified: device.crossSigningVerified,
          signedByOwner: device.signedByOwner,
        }
      })

      return {
        userId: member.userId,
        displayName: member.name || member.userId,

        // getJoinedMembers() guarantees joined membership.
        membership: member.membership ?? 'join',

        isSelf: member.userId === this.ownUserId,
        trust,
        loadState,
        ...(userEntry?.error ? { error: userEntry.error } : {}),
        devices,
        hasUnverifiedDevices:
          loadState === 'loaded'
            ? devices.some((d) => d.status !== 'verified')
            : null,
        hasChangedIdentity,
      }
    })

    const totalDevices =
      verifiedDeviceCount +
      localOnlyVerifiedDeviceCount +
      unverifiedDeviceCount +
      pendingDeviceCount +
      failedDeviceCount +
      blockedDeviceCount +
      unknownDeviceCount

    const hasIncompleteDeviceData = members.some (
      (member) => member.loadState !== 'loaded',
    )

    let overallStatus: RoomSecuritySummary['overallStatus']

    if (anyChangedIdentity || blockedDeviceCount > 0 || failedDeviceCount > 0) {
      overallStatus = 'warning'
    } else if (
      !encrypted ||
      hasIncompleteDeviceData ||
      totalDevices === 0 ||
      unknownDeviceCount > 0
    ) {
      overallStatus = 'unknown'
    } else if (
      localOnlyVerifiedDeviceCount === 0
      && unverifiedDeviceCount === 0
      && pendingDeviceCount === 0
      && verifiedDeviceCount === totalDevices
    ) {
      overallStatus = 'verified'
    } else {
      overallStatus = 'unverified'
    }

    return {
      roomId: room.roomId,
      displayName: room.name || room.roomId,
      encrypted,
      memberCount: joinedMembers.length,
      verifiedDeviceCount,
      crossSignedDeviceCount: verifiedDeviceCount,
      localOnlyVerifiedDeviceCount,
      unverifiedDeviceCount,
      pendingDeviceCount,
      failedDeviceCount,
      blockedDeviceCount,
      unknownDeviceCount,
      overallStatus,
      members,
    }
  }

  reportActionError(error: unknown) {
    this.logDiagnostic('ui-action-error', diagnosticError(error))
  }

  reportConnectionLoss(state: string) {
    this.logDiagnostic('matrix-connection-lost', { state: state.slice(0, 32), pendingFlowCount: [...this.requests.values()].filter((flow) => flow.request.pending).length })
  }

  private requireSecureTransport() {
    if (!this.secureContext()) throw new Error('Device verification requires HTTPS or another secure browser context. Insecure LAN test mode cannot verify devices.')
    if (this.disposed || !this.attached) throw new Error('The Matrix verification service is not connected.')
    if (this.client.getCrypto() !== this.crypto) throw new Error('The Matrix CryptoApi is not available on the active client.')
    if (this.client.getUserId() !== this.ownUserId || this.client.getDeviceId() !== this.ownDeviceId) {
      this.logDiagnostic('authenticated-session-mismatch', {
        authenticatedUserMatches: this.client.getUserId() === this.ownUserId,
        authenticatedDeviceMatches: this.client.getDeviceId() === this.ownDeviceId,
      })
      throw new Error('The active Matrix session does not match this device verification session. Sign in again before verifying devices.')
    }
  }

  private async createOutgoing(request: VerificationRequest) {
    const flow = this.trackRequest(request, 'outgoing')
    return flow.id
  }

  private buildDedupeKey(request: VerificationRequest) {
    return request.transactionId
      ? `${request.roomId ?? ''}|${request.otherUserId}|${request.transactionId}`
      : ''
  }

  private clearEventRefreshTimer() {
    if (this.eventRefreshTimer !== undefined) {
      clearTimeout(this.eventRefreshTimer)
      this.eventRefreshTimer = undefined
    }
  }

  private scheduleEventRefresh(delayMs = MatrixVerificationService.EVENT_REFRESH_DEBOUNCE_MS) {
    if (this.disposed) return
    if (this.eventRefreshTimer !== undefined) return
    this.eventRefreshTimer = setTimeout(() => {
      this.eventRefreshTimer = undefined
      if (!this.disposed) void this.refreshDevices({ forceDownload: false })
    }, delayMs)
  }

  private clearTrustRefreshTimer() {
    if (this.trustRefreshTimer !== undefined) {
      clearTimeout(this.trustRefreshTimer)
      this.trustRefreshTimer = undefined
    }
  }

  private scheduleTrustRefresh(delayMs = 2000) {
    this.clearTrustRefreshTimer()
    this.trustRefreshTimer = setTimeout(() => {
      this.trustRefreshTimer = undefined
      if (!this.disposed) void this.refreshDevices()
    }, delayMs)
  }

  private hasObservableFlowChange(flow: FlowRecord, nextRequest: VerificationRequest = flow.request) {
    const isCompleted = flow.completed || nextRequest.phase === VerificationPhase.Done
    const phaseChanged = flow.lastLoggedPhase !== nextRequest.phase
    const missedVerifier = nextRequest.phase === VerificationPhase.Started && Boolean(nextRequest.verifier) && !flow.verifierRunning
    const missedSas = Boolean(
      !isCompleted
      && !flow.sasConfirmed
      && !flow.sasCallbacks
      && flow.verifier
      && typeof flow.verifier.getShowSasCallbacks === 'function'
      && flow.verifier.getShowSasCallbacks(),
    )
    const missedDone = nextRequest.phase === VerificationPhase.Done && !flow.completed
    const missedCancel = nextRequest.phase === VerificationPhase.Cancelled && !flow.error
    const missedTimeout = !isCompleted && nextRequest.timeout === 0 && !flow.error
    return phaseChanged || missedVerifier || missedSas || missedDone || missedCancel || missedTimeout
  }

  private syncActiveFlows() {
    if (this.disposed) return
    let changed = false
    for (const flow of this.requests.values()) {
      if (this.hasObservableFlowChange(flow)) {
        this.onRequestChange(flow.id)
        changed = true
      }
    }
    if (changed) return
    const hasActiveFlow = [...this.requests.values()].some(
      (flow) => !flow.completed && flow.request.phase !== VerificationPhase.Done && flow.request.phase !== VerificationPhase.Cancelled,
    )
    if (hasActiveFlow) this.publish()
  }

  private trackRequest(request: VerificationRequest, direction: VerificationDirection) {
    const existingId = this.requestIds.get(request)
    if (existingId) {
      const existing = this.requests.get(existingId)
      if (existing) {
        if (this.hasObservableFlowChange(existing, request)) {
          this.onRequestChange(existingId)
        }
        return existing
      }
      // A dismissed request may be emitted again by the SDK during replay. Do not
      // let its WeakMap entry point at a removed flow and produce an undefined flow.
      this.requestIds.delete(request)
    }
    const dedupeKey = this.buildDedupeKey(request)
    const duplicateId = dedupeKey ? this.dedupeIds.get(dedupeKey) : undefined
    if (duplicateId && this.requests.has(duplicateId)) {
      const existing = this.requests.get(duplicateId)!
      this.requestIds.set(request, duplicateId)
      let replacedWrapper = false
      const existingTerminal = existing.completed || existing.request.phase === VerificationPhase.Done || existing.request.phase === VerificationPhase.Cancelled
      const incomingTerminal = request.phase === VerificationPhase.Done || request.phase === VerificationPhase.Cancelled
      const stateChanged = (
        existing.request.phase !== request.phase
        || existing.request.otherDeviceId !== request.otherDeviceId
        || existing.request.cancellationCode !== request.cancellationCode
        || (!existingTerminal && request.timeout === 0 && !existing.error)
      )
      // Never swap the active request wrapper while a SAS verifier is running,
      // UNLESS the incoming wrapper reports a terminal transition (Done/Cancelled).
      if (
        existing.request !== request
        && ((!existing.verifierRunning && (!existingTerminal || incomingTerminal)) || (!existingTerminal && incomingTerminal))
      ) {
        existing.request.removeListener(VerificationRequestEvent.Change, existing.requestChange)
        existing.request = request
        request.on(VerificationRequestEvent.Change, existing.requestChange)
        replacedWrapper = true
      }
      this.logDiagnostic('flow-deduped', {
        direction: existing.direction,
        phase: VerificationPhase[existing.request.phase] ?? String(existing.request.phase),
        hasTransactionId: Boolean(request.transactionId),
        hasOtherDeviceId: Boolean(request.otherDeviceId),
        replacedWrapper,
      })
      if (replacedWrapper || stateChanged || this.hasObservableFlowChange(existing)) {
        this.onRequestChange(duplicateId)
      }
      return existing
    }
    if (duplicateId) this.dedupeIds.delete(dedupeKey)
    const id = `verification-${++this.flowCounter}`
    const flow: FlowRecord = {
      id,
      request,
      direction,
      requestChange: () => this.onRequestChange(id),
      verifierRunning: false,
      sasConfirmed: false,
      completed: false,
      startedAtMs: Date.now(),
    }
    this.requests.set(id, flow)
    this.requestIds.set(request, id)
    if (dedupeKey) this.dedupeIds.set(dedupeKey, id)
    request.on(VerificationRequestEvent.Change, flow.requestChange)
    this.logDiagnostic(direction === 'incoming' ? 'incoming-flow-created' : 'outgoing-flow-created', this.flowSummary(flow))
    this.onRequestChange(id)
    this.publish()
    return flow
  }

  private onRequestChange(id: string) {
    const flow = this.requests.get(id)
    if (!flow || this.disposed) return
    if (flow.lastLoggedPhase !== flow.request.phase) {
      flow.lastLoggedPhase = flow.request.phase
      this.logDiagnostic('request-phase-changed', this.flowSummary(flow))
    }
    const verifier = flow.request.verifier
    if (flow.request.phase === VerificationPhase.Started && verifier && !flow.verifierRunning) {
      if (flow.request.chosenMethod && flow.request.chosenMethod !== SAS_METHOD) {
        flow.error = 'This SA Chat build supports SAS verification only. Cancel this request and restart with emoji or number comparison.'
        try { verifier.cancel(new Error('Unsupported verification method.')) } catch { /* SDK may already have ended the flow */ }
      } else this.startVerifier(flow, verifier)
    } else if (
      !flow.completed
      && flow.request.phase !== VerificationPhase.Done
      && flow.request.phase !== VerificationPhase.Cancelled
      && !flow.sasConfirmed
      && !flow.sasCallbacks
      && flow.verifier
      && typeof flow.verifier.getShowSasCallbacks === 'function'
    ) {
      const recoveredSas = flow.verifier.getShowSasCallbacks()
      if (recoveredSas) {
        flow.sasCallbacks = recoveredSas
        this.logDiagnostic('sas-values-recovered', {
          ...this.flowSummary(flow),
          display: recoveredSas.sas.emoji?.length ? 'emoji' : recoveredSas.sas.decimal ? 'decimal' : 'unsupported',
        })
      }
    }
    if (flow.request.phase === VerificationPhase.Done && !flow.completed) {
      flow.completed = true
      flow.error = undefined
      flow.sasCallbacks = undefined
      this.detachVerifier(flow)
      this.logDiagnostic('verification-phase-done', {
        ...this.flowSummary(flow),
        remoteConfirmObserved: true,
        macExchangeCompleted: true,
        elapsedMs: flow.startedAtMs ? Math.max(0, Date.now() - flow.startedAtMs) : undefined,
      })
      void this.refreshDevices({ forceDownload: false })
      this.scheduleTrustRefresh()
    } else if (flow.request.phase === VerificationPhase.Cancelled) {
      flow.sasCallbacks = undefined
      this.detachVerifier(flow)
      if (!flow.error) flow.error = this.cancellationMessage(flow.request)
    } else if (!flow.completed && flow.request.phase !== VerificationPhase.Done && flow.request.timeout === 0) {
      flow.sasCallbacks = undefined
      this.detachVerifier(flow)
      if (!flow.error) flow.error = this.cancellationMessage(flow.request)
    }
    this.publish()
  }

  private cancellationMessage(request: VerificationRequest) {
    if (request.cancellationCode === 'm.timeout' || request.timeout === 0) {
      return 'Verification request expired before it was completed.'
    }
    if (request.cancellationCode === 'm.mismatched_sas') {
      return 'The SAS values did not match. Verification was cancelled and the device remains unverified.'
    }
    return 'Verification was cancelled. This device remains unverified.'
  }

  private startVerifier(flow: FlowRecord, verifier: Verifier) {
    if (flow.verifierRunning || this.disposed) return
    flow.verifier = verifier
    flow.verifierRunning = true
    const showSas = (callbacks: ShowSasCallbacks) => {
      if (this.disposed || !this.requests.has(flow.id)) return
      flow.sasCallbacks = callbacks
      flow.sasConfirmed = false
      flow.sasShownAtMs = Date.now()
      this.logDiagnostic('sas-values-displayed', {
        ...this.flowSummary(flow),
        display: callbacks.sas.emoji?.length ? 'emoji' : callbacks.sas.decimal ? 'decimal' : 'unsupported',
        elapsedSinceRequestMs: flow.startedAtMs ? Math.max(0, flow.sasShownAtMs - flow.startedAtMs) : undefined,
      })
      this.publish()
    }
    const cancel = (error: Error | import('matrix-js-sdk/lib/models/event.js').MatrixEvent) => {
      if (this.disposed || !this.requests.has(flow.id)) return
      flow.sasCallbacks = undefined
      if (!flow.error) flow.error = error instanceof Error ? error.message : 'The other device cancelled verification.'
      this.logDiagnostic('verifier-cancelled', {
        ...this.flowSummary(flow),
        ...diagnosticError(error),
      })
      this.publish()
    }
    const showQr = (callbacks: ShowQrCodeCallbacks) => {
      if (this.disposed || !this.requests.has(flow.id)) return
      flow.error = 'QR verification is not enabled in this phase. Cancel and restart using SAS emoji or number comparison.'
      flow.sasCallbacks = undefined
      callbacks.cancel()
      this.publish()
    }
    flow.verifierHandlers = { showSas, cancel, showQr }
    verifier.on(VerifierEvent.ShowSas, showSas)
    verifier.on(VerifierEvent.Cancel, cancel)
    verifier.on(VerifierEvent.ShowReciprocateQr, showQr)
    const existingSas = typeof verifier.getShowSasCallbacks === 'function' ? verifier.getShowSasCallbacks() : null
    if (existingSas) showSas(existingSas)
    this.publish()
    void verifier.verify().then(() => {
      if (this.disposed || !this.requests.has(flow.id)) return
      const alreadyCompleted = flow.completed
      flow.completed = true
      flow.error = undefined
      flow.sasCallbacks = undefined
      this.detachVerifier(flow)
      this.logDiagnostic('verification-completed', {
        ...this.flowSummary(flow),
        completionResolved: true,
        remoteConfirmObserved: true,
        macExchangeCompleted: true,
        elapsedMs: flow.startedAtMs ? Math.max(0, Date.now() - flow.startedAtMs) : undefined,
      })
      this.publish()
      if (!alreadyCompleted) {
        void this.refreshDevices({ forceDownload: false })
        this.scheduleTrustRefresh()
      }
    }).catch((error: unknown) => {
      if (this.disposed || !this.requests.has(flow.id)) return
      if (flow.request.phase !== VerificationPhase.Cancelled) flow.error = errorMessage(error, 'Verification failed.')
      else if (!flow.error) flow.error = this.cancellationMessage(flow.request)
      this.detachVerifier(flow)
      this.logDiagnostic('verification-error', {
        ...this.flowSummary(flow),
        completionRejected: true,
        elapsedMs: flow.startedAtMs ? Math.max(0, Date.now() - flow.startedAtMs) : undefined,
        ...diagnosticError(error),
      })
      flow.sasCallbacks = undefined
      this.publish()
    })
  }

  private getFlow(id: string) {
    const flow = this.requests.get(id)
    if (!flow) throw new Error('This verification request is no longer available.')
    if (this.disposed) throw new Error('The Matrix verification service is disconnected.')
    return flow
  }

  private setError(flow: FlowRecord, error: unknown, fallback: string) {
    flow.error = errorMessage(error, fallback)
    this.publish()
  }

  private requestSummary(request: VerificationRequest) {
    return {
      phase: VerificationPhase[request.phase] ?? String(request.phase),
      selfVerification: request.isSelfVerification,
      hasTransactionId: Boolean(request.transactionId),
      hasOtherDeviceId: Boolean(request.otherDeviceId),
      hasRoomId: Boolean(request.roomId),
      initiatedByMe: request.initiatedByMe,
      listenerAttached: this.attached,
      timeoutMs: request.timeout,
      expired: request.cancellationCode === 'm.timeout',
      ...(request.cancellationCode ? { cancellationCode: request.cancellationCode } : {}),
    }
  }

  private flowSummary(flow: FlowRecord) {
    const dedupeKey = this.buildDedupeKey(flow.request)
    const correlationId = dedupeKey ? stableRequestHash(dedupeKey) : flow.id
    return {
      correlationId,
      direction: flow.direction,
      phase: VerificationPhase[flow.request.phase] ?? String(flow.request.phase),
      selfVerification: flow.request.isSelfVerification,
      hasTransactionId: Boolean(flow.request.transactionId),
      hasOtherDeviceId: Boolean(flow.request.otherDeviceId),
      hasRoomId: Boolean(flow.request.roomId),
      sasVisible: Boolean(flow.sasCallbacks),
      sasConfirmed: flow.sasConfirmed,
      completed: flow.completed || flow.request.phase === VerificationPhase.Done,
      listenerAttached: this.attached,
      timeoutMs: flow.request.timeout,
      expired: flow.request.cancellationCode === 'm.timeout',
      ...(flow.request.cancellationCode ? { cancellationCode: flow.request.cancellationCode } : {}),
    }
  }

  private logDiagnostic(event: string, details: Record<string, unknown>) {
    // Deliberately omit Matrix IDs, access tokens, room IDs, SAS values and key material.
    console.info('[SA Chat verification]', event, details)
  }

  private toView(flow: FlowRecord): VerificationFlowView {
    const sas = flow.sasCallbacks?.sas
    const dedupeKey = this.buildDedupeKey(flow.request)
    const requestKey = dedupeKey ? stableRequestHash(dedupeKey) : flow.id
    return {
      id: flow.id,
      requestKey,
      direction: flow.direction,
      phase: flow.request.phase,
      otherUserId: flow.request.otherUserId,
      ...(flow.request.otherDeviceId ? { otherDeviceId: flow.request.otherDeviceId } : {}),
      ...(flow.request.roomId ? { roomId: flow.request.roomId } : {}),
      isSelfVerification: flow.request.isSelfVerification,
      timeoutMs: flow.request.timeout,
      ...(sas ? { sas: {
        ...(sas.emoji ? { emoji: sas.emoji.map(([emoji, name]) => ({ emoji, name })) } : {}),
        ...(sas.decimal ? { decimal: [...sas.decimal] as [number, number, number] } : {}),
      } } : {}),
      sasConfirmed: flow.sasConfirmed,
      completed: flow.completed || flow.request.phase === VerificationPhase.Done,
      cancellationCode: flow.request.cancellationCode,
      ...(flow.error ? { error: flow.error } : {}),
    }
  }

  private detachVerifier(flow: FlowRecord) {
    if (flow.verifier && flow.verifierHandlers) {
      flow.verifier.removeListener(VerifierEvent.ShowSas, flow.verifierHandlers.showSas)
      flow.verifier.removeListener(VerifierEvent.Cancel, flow.verifierHandlers.cancel)
      flow.verifier.removeListener(VerifierEvent.ShowReciprocateQr, flow.verifierHandlers.showQr)
      flow.verifierHandlers = undefined
    }
  }

  private detachFlow(flow: FlowRecord) {
    flow.request.removeListener(VerificationRequestEvent.Change, flow.requestChange)
    this.detachVerifier(flow)
  }

  private publish() {
    if (!this.disposed) this.onSnapshot(this.getSnapshot())
  }
}
