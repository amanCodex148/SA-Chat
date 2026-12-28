import * as sdk from 'matrix-js-sdk'
import { decryptAttachment, encryptAttachment } from 'matrix-encrypt-attachment'
import type { IEncryptedFile } from 'matrix-encrypt-attachment'
import { isPrivateLanHost, isSecureOrTestContext } from './transportSecurity.ts'
import { attachSecretStorageKeyStore, MatrixSecretStorageKeyStore, clearSecretStorageKeyStore } from './matrixSecretStorage.ts'
import { clearScheduledMessages } from './scheduledMessages.ts'
import {
  clearPendingOutbox,
  createTransactionId,
  mapSdkStatusToDeliveryStatus,
  sanitizeSendErrorMessage,
  type MessageDeliveryStatus,
  type PendingAttachmentMeta,
  type PersistedPendingMessage,
} from './pendingOutbox.ts'
import {
  clearDeviceIdentifiers,
  clearPersistentRememberedSession,
  cryptoDatabasePrefixFor,
  forgetRememberedDeviceId,
  loadPersistentRememberedSession,
  rememberDeviceIdForUser,
  REMEMBERED_SESSION_MAX_LIFETIME_MS,
  resolveLoginDeviceId,
  SESSION_STORAGE_KEY,
  savePersistentRememberedSession,
  saveTabDeviceId,
  sessionCoordinationKey,
  type MatrixTabCoordinator,
} from './tabCoordinator.ts'

export { createTransactionId, mapSdkStatusToDeliveryStatus, isRetryableSendError, sanitizeSendErrorMessage } from './pendingOutbox.ts'
export type { MessageDeliveryStatus, PendingAttachmentMeta, PersistedPendingMessage } from './pendingOutbox.ts'

export type MatrixSession = {
  userId: string
  accessToken: string
  refreshToken?: string
  accessTokenExpiresAt?: number
  deviceId: string
  homeserver: string
  rememberMe?: boolean
  sessionExpiresAt?: number
  createdAt?: number
  lastActiveAt?: number
}

export type SignInOptions = {
  rememberMe?: boolean
  initialDeviceName?: string
  createClientFn?: typeof sdk.createClient
}

export type SessionExpiredErrorOptions = {
  softLogout?: boolean
  errcode?: string
  httpStatus?: number
}

export class SessionExpiredError extends Error {
  readonly softLogout: boolean
  readonly errcode?: string
  readonly httpStatus?: number
  readonly data?: { soft_logout?: boolean; errcode?: string }

  constructor(
    message = 'Your SA Chat session expired. Please sign in again. Your conversations remain on the homeserver.',
    options: SessionExpiredErrorOptions = {},
  ) {
    super(message)
    this.name = 'SessionExpiredError'
    this.softLogout = options.softLogout === true
    this.errcode = typeof options.errcode === 'string' ? options.errcode : undefined
    this.httpStatus = typeof options.httpStatus === 'number' ? options.httpStatus : undefined
    this.data = {
      ...(typeof options.softLogout === 'boolean' ? { soft_logout: options.softLogout } : {}),
      ...(typeof options.errcode === 'string' ? { errcode: options.errcode } : {}),
    }
  }
}

export function isSoftLogoutError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  if (error instanceof SessionExpiredError) return error.softLogout === true
  const candidate = error as { softLogout?: unknown; data?: { soft_logout?: unknown } }
  return candidate.softLogout === true || candidate.data?.soft_logout === true
}

export function toSessionExpiredError(error: unknown, fallbackMessage?: string): SessionExpiredError {
  if (error instanceof SessionExpiredError) return error
  const candidate = (error && typeof error === 'object')
    ? error as { errcode?: unknown; httpStatus?: unknown; data?: { errcode?: unknown; soft_logout?: unknown } }
    : undefined
  const errcode = typeof candidate?.errcode === 'string'
    ? candidate.errcode
    : (typeof candidate?.data?.errcode === 'string' ? candidate.data.errcode : undefined)
  const httpStatus = typeof candidate?.httpStatus === 'number' ? candidate.httpStatus : undefined
  const softLogout = typeof candidate?.data?.soft_logout === 'boolean' ? candidate.data.soft_logout : undefined
  return new SessionExpiredError(fallbackMessage, { softLogout, errcode, httpStatus })
}

export function isSessionExpiredError(error: unknown): boolean {
  if (error instanceof SessionExpiredError) return true
  if (!error || typeof error !== 'object') return false
  const candidate = error as { errcode?: string; httpStatus?: number; data?: { errcode?: string } }
  const errcode = candidate.errcode ?? candidate.data?.errcode
  return errcode === 'M_UNKNOWN_TOKEN' || errcode === 'M_USER_DEACTIVATED' || candidate.httpStatus === 401
}

const terminatedClients = new WeakSet<sdk.MatrixClient>()
const latestClientSessions = new WeakMap<sdk.MatrixClient, MatrixSession>()

export type ConnectMatrixOptions = {
  coordinator?: MatrixTabCoordinator
  onTokenRefresh?: (session: MatrixSession) => void
  createClientFn?: typeof sdk.createClient
  scheduler?: sdk.MatrixScheduler
}

export type RefreshSessionOptions = {
  coordinator?: MatrixTabCoordinator
  onTokenRefresh?: (session: MatrixSession) => void
  force?: boolean
}

export type LoggedOutRecoveryResult =
  | { recovered: true; session: MatrixSession }
  | { recovered: false; error: unknown }

export type SyncTransitionState = {
  syncStatus: 'connected' | 'offline' | null
  cryptoReady: boolean | null
  authReady: boolean
  recoveredFromDrop: boolean
  refreshSecurityStatus: boolean
  terminalStop: boolean
}

/**
 * Derive React connection and crypto readiness updates across Matrix `SyncState` transitions,
 * restoring `cryptoReady` cleanly when sync resumes into `SYNCING` after `ERROR` or `RECONNECTING`.
 */
export function deriveSyncTransitionState(
  previousState: sdk.SyncState | string | null,
  nextState: sdk.SyncState | string,
  cryptoAvailable: boolean,
): SyncTransitionState {
  const recoveredFromDrop = (previousState === 'RECONNECTING' || previousState === 'ERROR')
    && (nextState === 'PREPARED' || nextState === 'SYNCING')

  if (nextState === 'PREPARED' || nextState === 'SYNCING') {
    return {
      syncStatus: 'connected',
      cryptoReady: cryptoAvailable,
      authReady: true,
      recoveredFromDrop,
      refreshSecurityStatus: nextState === 'PREPARED' || recoveredFromDrop,
      terminalStop: false,
    }
  }

  if (nextState === 'RECONNECTING' || nextState === 'ERROR' || nextState === 'STOPPED') {
    return {
      syncStatus: 'offline',
      cryptoReady: false,
      authReady: true,
      recoveredFromDrop: false,
      refreshSecurityStatus: false,
      terminalStop: nextState === 'STOPPED',
    }
  }

  return {
    syncStatus: null,
    cryptoReady: null,
    authReady: false,
    recoveredFromDrop: false,
    refreshSecurityStatus: false,
    terminalStop: false,
  }
}

export type SignOutResult = {
  serverLoggedOut: boolean
  storesCleared: boolean
  cryptoStorePreserved: boolean
  deviceIdentityCleared: boolean
  hasVerifiedBackup: boolean
  scheduledClearedCount: number
  warnings: string[]
}

const DEFAULT_REFRESH_INTERVAL_MS = 3 * 60 * 1000
const MIN_REFRESH_INTERVAL_MS = 15 * 1000
const RECONNECT_REFRESH_BUFFER_MS = 120 * 1000
const inFlightRefreshes = new WeakMap<sdk.MatrixClient, Promise<MatrixSession>>()

const MAX_ATTACHMENT_BYTES = 90 * 1024 * 1024
const MAX_ENCRYPTED_DOWNLOAD_BYTES = 95 * 1024 * 1024
const ATTACHMENT_REQUEST_TIMEOUT_MS = 60_000
const activeAttachmentUploadControllers = new Map<string, { controller: AbortController; abortClientUpload?: () => void }>()
const inFlightSendTxns = new WeakMap<sdk.MatrixClient, Set<string>>()
const inFlightDownloads = new WeakMap<sdk.MatrixClient, Map<string, Promise<string>>>()

export type ChatMessage = {
  id: string
  txnId?: string
  sender: string
  timestamp: number
  body: string
  kind: string
  edited?: boolean
  status?: MessageDeliveryStatus
  statusError?: string
  retryable?: boolean
  pendingAttachment?: PendingAttachmentMeta
  attachment?: IEncryptedFile & { url: string; info?: { mimetype?: string; size?: number } }
  replyTo?: { sender: string; body: string }
  reactions?: Array<{ key: string; count: number; mine: boolean }>
  read?: boolean
}

const STORAGE_KEY = SESSION_STORAGE_KEY
export const MatrixEvents = {
  Sync: sdk.ClientEvent.Sync,
  Event: sdk.ClientEvent.Event,
  Room: sdk.ClientEvent.Room,
  AccountData: sdk.ClientEvent.AccountData,
  RoomTimeline: sdk.RoomEvent.Timeline,
  TimelineReset: sdk.RoomEvent.TimelineReset,
  LocalEchoUpdated: sdk.RoomEvent.LocalEchoUpdated,
  Redaction: sdk.RoomEvent.Redaction,
  RedactionCancelled: sdk.RoomEvent.RedactionCancelled,
  Receipt: sdk.RoomEvent.Receipt,
  Decrypted: sdk.MatrixEventEvent.Decrypted,
  Replaced: sdk.MatrixEventEvent.Replaced,
  Typing: sdk.RoomMemberEvent.Typing,
  SessionLoggedOut: sdk.HttpApiEvent.SessionLoggedOut,
}

function requireSecureContext() {
  if (!isSecureOrTestContext()) {
    throw new Error('Use HTTPS for SA Chat. For private LAN testing only, enable the insecure test mode from the sign-in screen.')
  }
}

export function validateMatrixBaseUrl(url: string, options: { requireHttps?: boolean } = {}): string {
  const trimmed = url.trim().replace(/\/$/, '')
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error('Matrix homeserver URL is invalid.')
  }
  if (parsed.protocol === 'https:') return trimmed
  const requireHttps = options.requireHttps ?? Boolean(typeof window !== 'undefined' && window.isSecureContext)
  if (parsed.protocol === 'http:') {
    if (!requireHttps || isPrivateLanHost(parsed.hostname)) return trimmed
    throw new Error('Insecure HTTP Matrix homeserver URLs are blocked outside private LAN/localhost development.')
  }
  throw new Error('Matrix homeserver URL must use HTTPS.')
}

export function matrixBaseUrl() {
  const raw = (import.meta.env?.VITE_MATRIX_BASE_URL || window.location.origin).replace(/\/$/, '')
  return validateMatrixBaseUrl(raw)
}

function sanitizeSessionForStorage(session: MatrixSession, now = Date.now()): MatrixSession {
  const clean: MatrixSession = {
    userId: session.userId,
    accessToken: session.accessToken,
    deviceId: session.deviceId,
    homeserver: session.homeserver,
    ...(session.refreshToken ? { refreshToken: session.refreshToken } : {}),
    ...(typeof session.accessTokenExpiresAt === 'number' && Number.isFinite(session.accessTokenExpiresAt)
      ? { accessTokenExpiresAt: session.accessTokenExpiresAt }
      : {}),
  }
  if (session.rememberMe) {
    const createdAt = typeof session.createdAt === 'number' && Number.isFinite(session.createdAt) ? session.createdAt : now
    const maxExpiry = createdAt + REMEMBERED_SESSION_MAX_LIFETIME_MS
    const sessionExpiresAt = typeof session.sessionExpiresAt === 'number' && Number.isFinite(session.sessionExpiresAt)
      ? Math.min(session.sessionExpiresAt, maxExpiry)
      : maxExpiry
    clean.rememberMe = true
    clean.createdAt = createdAt
    clean.lastActiveAt = typeof session.lastActiveAt === 'number' && Number.isFinite(session.lastActiveAt) ? session.lastActiveAt : now
    clean.sessionExpiresAt = sessionExpiresAt
  }
  return clean
}

export function getSavedSession(): MatrixSession | null {
  const now = Date.now()
  try {
    const value = sessionStorage.getItem(STORAGE_KEY)
    if (value) {
      const parsed = JSON.parse(value) as Partial<MatrixSession>
      if (parsed.rememberMe && typeof parsed.sessionExpiresAt === 'number' && parsed.sessionExpiresAt <= now) {
        clearSavedSession({ clearPersistent: true })
        return null
      }
      if (
        typeof parsed.userId === 'string' && parsed.userId
        && typeof parsed.deviceId === 'string' && parsed.deviceId
        && typeof parsed.accessToken === 'string' && parsed.accessToken
        && typeof parsed.homeserver === 'string' && parsed.homeserver
      ) {
        return parsed as MatrixSession
      }
      sessionStorage.removeItem(STORAGE_KEY)
    }
  } catch {
    try { sessionStorage.removeItem(STORAGE_KEY) } catch { /* ignore storage cleanup errors */ }
  }

  const remembered = loadPersistentRememberedSession(undefined, now)
  if (remembered) {
    const hydrated = sanitizeSessionForStorage(remembered, now)
    try {
      sessionStorage.setItem(STORAGE_KEY, JSON.stringify(hydrated))
      saveTabDeviceId(hydrated.deviceId)
    } catch {
      // Ignore restricted sessionStorage errors.
    }
    return hydrated
  }
  return null
}

export function saveSession(session: MatrixSession) {
  const clean = sanitizeSessionForStorage(session)
  sessionStorage.setItem(STORAGE_KEY, JSON.stringify(clean))
  saveTabDeviceId(clean.deviceId)
  if (clean.rememberMe) {
    savePersistentRememberedSession(clean)
    rememberDeviceIdForUser(clean.homeserver, clean.userId, clean.deviceId)
  } else {
    clearPersistentRememberedSession()
  }
}

export function clearSavedSession(options: { clearPersistent?: boolean } = {}) {
  sessionStorage.removeItem(STORAGE_KEY)
  if (options.clearPersistent !== false) {
    clearPersistentRememberedSession()
  }
}

export function getCryptoDatabasePrefix(session: Pick<MatrixSession, 'userId' | 'deviceId'>): string {
  return cryptoDatabasePrefixFor(session)
}

export function computeNextRefreshDelayMs(session: Pick<MatrixSession, 'accessTokenExpiresAt'>, now = Date.now()): number {
  if (typeof session.accessTokenExpiresAt !== 'number' || !Number.isFinite(session.accessTokenExpiresAt)) {
    return DEFAULT_REFRESH_INTERVAL_MS
  }
  const remaining = session.accessTokenExpiresAt - now
  if (remaining <= 10_000) return 1_000
  if (remaining <= 60_000) return Math.max(2_000, Math.floor(remaining * 0.5))
  return Math.min(DEFAULT_REFRESH_INTERVAL_MS, Math.max(MIN_REFRESH_INTERVAL_MS, Math.floor(remaining * 0.65)))
}

export function shouldRefreshOnReconnect(session: Pick<MatrixSession, 'refreshToken' | 'accessTokenExpiresAt'>, now = Date.now()): boolean {
  if (!session.refreshToken) return false
  if (typeof session.accessTokenExpiresAt !== 'number' || !Number.isFinite(session.accessTokenExpiresAt)) return true
  return session.accessTokenExpiresAt - now <= RECONNECT_REFRESH_BUFFER_MS
}

function expiresAtFromLifetimeMs(expiresInMs?: number, now = Date.now()): number | undefined {
  if (typeof expiresInMs === 'number' && Number.isFinite(expiresInMs) && expiresInMs > 0) {
    return now + expiresInMs
  }
  return undefined
}

export async function connectMatrix(session: MatrixSession, options: ConnectMatrixOptions = {}) {
  requireSecureContext()
  if (session.rememberMe && typeof session.sessionExpiresAt === 'number' && session.sessionExpiresAt <= Date.now()) {
    throw new SessionExpiredError('Your remembered SA Chat session reached its maximum lifetime. Please sign in again.')
  }
  let activeSession = session
  const secretStorageKeyStore = new MatrixSecretStorageKeyStore()
  const makeClient = options.createClientFn ?? sdk.createClient
  const client = makeClient({
    baseUrl: validateMatrixBaseUrl(session.homeserver || matrixBaseUrl()),
    accessToken: session.accessToken,
    refreshToken: session.refreshToken,
    onTokenRefresh: (tokens) => {
      if (terminatedClients.has(client)) return
      const saved = getSavedSession()
      const matchingSaved = saved && saved.userId === session.userId && saved.deviceId === session.deviceId ? saved : null
      const base = latestClientSessions.get(client) ?? matchingSaved ?? activeSession
      const updated: MatrixSession = {
        ...base,
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken ?? base.refreshToken,
        ...(tokens.expiry ? { accessTokenExpiresAt: tokens.expiry.getTime() } : {}),
        lastActiveAt: Date.now(),
      }
      activeSession = updated
      latestClientSessions.set(client, updated)
      saveSession(updated)
      options.onTokenRefresh?.(updated)
      options.coordinator?.broadcastTokensUpdated(updated)
    },
    userId: session.userId,
    deviceId: session.deviceId,
    verificationMethods: ['m.sas.v1'],
    cryptoCallbacks: secretStorageKeyStore.callbacks,
    scheduler: options.scheduler ?? new sdk.MatrixScheduler(),
    localTimeoutMs: 60_000,
  })
  latestClientSessions.set(client, activeSession)
  attachSecretStorageKeyStore(client, secretStorageKeyStore)
  try {
    if (activeSession.refreshToken) {
      const nearExpiry = typeof activeSession.accessTokenExpiresAt !== 'number'
        || activeSession.accessTokenExpiresAt - Date.now() <= 60_000
      if (nearExpiry) {
        activeSession = await refreshMatrixSession(client, activeSession, {
          coordinator: options.coordinator,
          onTokenRefresh: options.onTokenRefresh,
        })
      } else {
        try {
          await client.whoami()
        } catch (error) {
          if (isSessionExpiredError(error)) {
            activeSession = await refreshMatrixSession(client, activeSession, {
              coordinator: options.coordinator,
              onTokenRefresh: options.onTokenRefresh,
              force: true,
            })
          } else {
            throw error
          }
        }
      }
    } else {
      try {
        await client.whoami()
      } catch (error) {
        if (isSessionExpiredError(error)) {
          throw toSessionExpiredError(error)
        }
        throw error
      }
    }
    await client.initRustCrypto({ cryptoDatabasePrefix: getCryptoDatabasePrefix(activeSession) })
  } catch (error) {
    try { client.stopClient() } catch { /* ignore teardown failures */ }
    clearSecretStorageKeyStore(client)
    throw error
  }
  return client
}

export async function refreshMatrixSession(
  client: sdk.MatrixClient,
  session: MatrixSession,
  options: RefreshSessionOptions = {},
): Promise<MatrixSession> {
  const existing = inFlightRefreshes.get(client)
  if (existing) return await existing

  const execute = async (): Promise<MatrixSession> => {
    if (terminatedClients.has(client)) {
      throw new SessionExpiredError('Your SA Chat session was signed out.')
    }
    const saved = getSavedSession()
    const matchingSaved = saved && saved.userId === session.userId && saved.deviceId === session.deviceId ? saved : null
    const baseSession = latestClientSessions.get(client) ?? matchingSaved ?? session
    if (
      !options.force
      && matchingSaved?.refreshToken
      && matchingSaved.refreshToken !== session.refreshToken
      && typeof matchingSaved.accessTokenExpiresAt === 'number'
      && matchingSaved.accessTokenExpiresAt - Date.now() > 60_000
    ) {
      if (terminatedClients.has(client)) {
        throw new SessionExpiredError('Your SA Chat session was signed out.')
      }
      client.setAccessToken(matchingSaved.accessToken)
      if (client.http?.opts) client.http.opts.refreshToken = matchingSaved.refreshToken
      latestClientSessions.set(client, matchingSaved)
      options.onTokenRefresh?.(matchingSaved)
      return matchingSaved
    }

    const activeRefreshToken = matchingSaved?.refreshToken || client.getRefreshToken() || baseSession.refreshToken
    if (!activeRefreshToken) {
      try {
        await client.whoami()
        return matchingSaved ?? baseSession
      } catch (error) {
        if (isSessionExpiredError(error)) {
          throw toSessionExpiredError(error)
        }
        throw error
      }
    }

    try {
      const refreshed = await client.refreshToken(activeRefreshToken)
      if (terminatedClients.has(client)) {
        throw new SessionExpiredError('Your SA Chat session was signed out.')
      }
      const now = Date.now()
      const accessTokenExpiresAt = expiresAtFromLifetimeMs(refreshed.expires_in_ms, now)
      const nextRefreshToken = refreshed.refresh_token ?? activeRefreshToken
      const latestBase = latestClientSessions.get(client) ?? matchingSaved ?? baseSession
      const next: MatrixSession = {
        ...latestBase,
        accessToken: refreshed.access_token,
        refreshToken: nextRefreshToken,
        lastActiveAt: now,
        ...(accessTokenExpiresAt !== undefined ? { accessTokenExpiresAt } : {}),
      }
      client.setAccessToken(refreshed.access_token)
      if (client.http?.opts) client.http.opts.refreshToken = nextRefreshToken
      latestClientSessions.set(client, next)
      saveSession(next)
      options.onTokenRefresh?.(next)
      options.coordinator?.broadcastTokensUpdated(next)
      return next
    } catch (error) {
      if (isSessionExpiredError(error)) {
        throw toSessionExpiredError(error)
      }
      throw error
    }
  }

  const runPromise = (options.coordinator ? options.coordinator.withRefreshLock(execute) : execute())
    .finally(() => {
      if (inFlightRefreshes.get(client) === runPromise) {
        inFlightRefreshes.delete(client)
      }
    })
  inFlightRefreshes.set(client, runPromise)
  return await runPromise
}

/**
 * Attempt single-flight refresh recovery when `HttpApiEvent.SessionLoggedOut` fires for a session
 * with a refresh token, distinguishing recoverable access-token expiry from terminal revocation.
 */
export async function recoverSessionAfterLoggedOutEvent(
  client: sdk.MatrixClient,
  session: MatrixSession | null,
  options: RefreshSessionOptions = {},
): Promise<LoggedOutRecoveryResult> {
  if (!session?.refreshToken && !client.getRefreshToken()) {
    return { recovered: false, error: new SessionExpiredError() }
  }
  try {
    const effective = session ?? {
      userId: client.getUserId() ?? '',
      deviceId: client.getDeviceId() ?? '',
      accessToken: client.getAccessToken() ?? '',
      refreshToken: client.getRefreshToken() ?? undefined,
      homeserver: matrixBaseUrl(),
    }
    const next = await refreshMatrixSession(client, effective, { ...options, force: true })
    return { recovered: true, session: next }
  } catch (error) {
    return { recovered: false, error }
  }
}

const MATRIX_USER_ID_PATTERN = /^@[^:\s]+:[^\s:]+(?::\d{1,5})?$/

/**
 * Validate username/Matrix ID and password before sending a Matrix password sign-in request.
 */
export function validateMatrixLoginInput(username: string, password: string): { username: string; password: string } {
  const trimmedUsername = username.trim()
  if (!trimmedUsername) {
    throw new Error('Enter your username or Matrix ID.')
  }
  if (trimmedUsername.startsWith('@')) {
    if (!MATRIX_USER_ID_PATTERN.test(trimmedUsername)) {
      throw new Error('Enter a valid Matrix ID (for example @alex:chat.example.com) or your username.')
    }
  } else if (/[\s:@]/.test(trimmedUsername)) {
    throw new Error('Enter a valid username or full Matrix ID (for example @alex:chat.example.com).')
  }
  if (password.length === 0) {
    throw new Error('Enter your password.')
  }
  return { username: trimmedUsername, password }
}

/**
 * Map Matrix login errors and transport failures to safe, user-facing messages
 * without exposing homeserver URLs or internal protocol details.
 */
export function formatMatrixAuthError(error: unknown): string {
  if (!error || typeof error !== 'object') {
    return 'Unable to sign in right now. Please try again.'
  }
  const candidate = error as {
    name?: string
    message?: string
    errcode?: string
    httpStatus?: number
    data?: { errcode?: string; error?: string }
  }
  const errcode = candidate.errcode ?? candidate.data?.errcode
  const httpStatus = candidate.httpStatus
  const rawMessage = typeof candidate.message === 'string' ? candidate.message : ''

  if (errcode === 'M_USER_DEACTIVATED') {
    return 'This account has been deactivated.'
  }
  if (errcode === 'M_FORBIDDEN' || httpStatus === 401 || httpStatus === 403) {
    return 'Incorrect username or password.'
  }
  if (errcode === 'M_LIMIT_EXCEEDED' || httpStatus === 429) {
    return 'Too many sign-in attempts. Please wait a moment and try again.'
  }
  if (errcode === 'M_UNKNOWN' || errcode === 'M_BAD_JSON' || errcode === 'M_NOT_JSON' || httpStatus === 400) {
    return 'Please enter a valid username or Matrix ID and password.'
  }
  if (typeof httpStatus === 'number' && httpStatus >= 500) {
    return 'The Matrix homeserver is currently unavailable. Please try again.'
  }
  if (
    candidate.name === 'ConnectionError'
    || candidate.name === 'AbortError'
    || /failed to fetch|networkerror|load failed|fetch failed|econnrefused|enotfound|etimedout|network/i.test(rawMessage)
  ) {
    return 'Cannot reach the Matrix homeserver. Check your connection and try again.'
  }
  if (rawMessage && !/MatrixError:|https?:\/\//i.test(rawMessage)) {
    return rawMessage
  }
  return 'Unable to sign in right now. Please try again.'
}

export async function signInMatrix(username: string, password: string, options: SignInOptions = {}): Promise<MatrixSession> {
  requireSecureContext()
  const validated = validateMatrixLoginInput(username, password)
  const baseUrl = matrixBaseUrl()
  const rememberMe = Boolean(options.rememberMe)
  const deviceId = await resolveLoginDeviceId({
    homeserver: baseUrl,
    usernameOrUserId: validated.username,
    reuseRememberedDevice: rememberMe,
  })
  const makeClient = options.createClientFn ?? sdk.createClient
  const client = makeClient({ baseUrl })
  let result: sdk.LoginResponse & { refresh_token?: string; expires_in_ms?: number }
  try {
    result = await client.loginRequest({
      type: 'm.login.password',
      identifier: { type: 'm.id.user', user: validated.username },
      password: validated.password,
      device_id: deviceId,
      initial_device_display_name: options.initialDeviceName?.trim() || 'SA Chat Web',
      refresh_token: true,
    }) as sdk.LoginResponse & { refresh_token?: string; expires_in_ms?: number }
  } catch (error) {
    throw new Error(formatMatrixAuthError(error))
  }
  if (!result?.user_id || !result?.access_token || !result?.device_id) {
    throw new Error('The homeserver returned an incomplete sign-in response.')
  }
  const now = Date.now()
  const accessTokenExpiresAt = expiresAtFromLifetimeMs(result.expires_in_ms, now)
  const session: MatrixSession = {
    userId: result.user_id,
    accessToken: result.access_token,
    refreshToken: result.refresh_token,
    ...(accessTokenExpiresAt !== undefined ? { accessTokenExpiresAt } : {}),
    deviceId: result.device_id,
    homeserver: baseUrl,
    ...(rememberMe
      ? {
          rememberMe: true,
          createdAt: now,
          lastActiveAt: now,
          sessionExpiresAt: now + REMEMBERED_SESSION_MAX_LIFETIME_MS,
        }
      : {}),
  }
  saveSession(session)
  return session
}

const MATRIX_REGISTER_USERNAME_PATTERN = /^[a-z0-9._=\-/+]+$/

/**
 * Validate display name, localpart username, password, and invitation token before
 * sending a Matrix registration request.
 */
export function validateMatrixRegistrationInput(
  username: string,
  password: string,
  displayName: string,
  registrationToken: string,
): { username: string; password: string; displayName: string; registrationToken: string } {
  const trimmedDisplayName = displayName.trim()
  if (!trimmedDisplayName || trimmedDisplayName.length > 80) {
    throw new Error('Enter a display name (1 to 80 characters).')
  }
  const trimmedUsername = username.trim()
  if (!trimmedUsername) {
    throw new Error('Enter a username.')
  }
  if (!MATRIX_REGISTER_USERNAME_PATTERN.test(trimmedUsername)) {
    throw new Error("Username can only use lowercase letters, numbers, and '._=-/+' characters (without @ or :domain).")
  }
  if (password.length < 12) {
    throw new Error('Password must be at least 12 characters.')
  }
  if (password.length > 128) {
    throw new Error('Password must be 128 characters or fewer.')
  }
  const trimmedToken = registrationToken.trim()
  if (!trimmedToken) {
    throw new Error('Enter the invitation token from your SA Chat admin.')
  }
  return {
    username: trimmedUsername,
    password,
    displayName: trimmedDisplayName,
    registrationToken: trimmedToken,
  }
}

/**
 * Map Matrix registration and UIA errors to safe, user-facing messages
 * without exposing homeserver URLs or internal protocol details.
 */
export function formatMatrixRegistrationError(error: unknown): string {
  if (!error || typeof error !== 'object') {
    return 'Unable to create your account right now. Please try again.'
  }
  const candidate = error as {
    name?: string
    message?: string
    errcode?: string
    httpStatus?: number
    data?: { errcode?: string; error?: string }
  }
  const errcode = candidate.errcode ?? candidate.data?.errcode
  const httpStatus = candidate.httpStatus
  const rawMessage = typeof candidate.message === 'string' ? candidate.message : ''

  if (errcode === 'M_USER_IN_USE') {
    return 'That username is already taken. Choose another username or sign in.'
  }
  if (errcode === 'M_INVALID_USERNAME') {
    return "Username can only use lowercase letters, numbers, and '._=-/+' characters."
  }
  if (errcode === 'M_WEAK_PASSWORD') {
    return 'Choose a stronger password (at least 12 characters).'
  }
  if (errcode === 'M_EXCLUSIVE') {
    return 'That username is reserved by the homeserver.'
  }
  if (errcode === 'M_UNAUTHORIZED' || errcode === 'M_FORBIDDEN' || httpStatus === 401 || httpStatus === 403 || /invalid registration token/i.test(rawMessage)) {
    return 'The invitation token is invalid or expired.'
  }
  if (errcode === 'M_LIMIT_EXCEEDED' || httpStatus === 429) {
    return 'Too many registration attempts. Please wait a moment and try again.'
  }
  if (errcode === 'M_INVALID_PARAM' || errcode === 'M_BAD_JSON' || errcode === 'M_NOT_JSON' || errcode === 'M_UNKNOWN' || httpStatus === 400) {
    return 'Please check your registration details and try again.'
  }
  if (typeof httpStatus === 'number' && httpStatus >= 500) {
    return 'The Matrix homeserver is currently unavailable. Please try again.'
  }
  if (
    candidate.name === 'ConnectionError'
    || candidate.name === 'AbortError'
    || /failed to fetch|networkerror|load failed|fetch failed|econnrefused|enotfound|etimedout|network/i.test(rawMessage)
  ) {
    return 'Cannot reach the Matrix homeserver. Check your connection and try again.'
  }
  if (rawMessage && !/MatrixError:|https?:\/\//i.test(rawMessage)) {
    return rawMessage
  }
  return 'Unable to create your account right now. Please try again.'
}

export async function registerMatrix(
  username: string,
  password: string,
  displayName: string,
  registrationToken: string,
  options: SignInOptions = {},
): Promise<MatrixSession> {
  requireSecureContext()
  const validated = validateMatrixRegistrationInput(username, password, displayName, registrationToken)
  const baseUrl = matrixBaseUrl()
  const rememberMe = Boolean(options.rememberMe)
  const deviceId = await resolveLoginDeviceId({
    homeserver: baseUrl,
    usernameOrUserId: validated.username,
    reuseRememberedDevice: rememberMe,
  })
  const makeClient = options.createClientFn ?? sdk.createClient
  const client = makeClient({ baseUrl })
  const request = {
    username: validated.username,
    password: validated.password,
    device_id: deviceId,
    initial_device_display_name: options.initialDeviceName?.trim() || 'SA Chat Web',
    refresh_token: true,
  }
  const token = validated.registrationToken
  let interactiveAuth!: sdk.InteractiveAuth<Awaited<ReturnType<typeof client.registerRequest>>>
  interactiveAuth = new sdk.InteractiveAuth({
    matrixClient: client,
    inputs: { registrationToken: token },
    supportedStages: ['m.login.registration_token', 'org.matrix.msc3231.login.registration_token', 'm.login.dummy'],
    doRequest: (auth) => client.registerRequest(auth ? { ...request, auth } : request),
    stateUpdated: (stage, status) => {
      if (status.errcode || status.error) {
        throw new Error(formatMatrixRegistrationError(status))
      }
      if (stage === 'm.login.registration_token' || stage === 'org.matrix.msc3231.login.registration_token') {
        void interactiveAuth.submitAuthDict({ type: stage, token })
        return
      }
      throw new Error(`The homeserver requested an unsupported registration step: ${stage}`)
    },
    requestEmailToken: async () => { throw new Error('Email verification is not configured for SA Chat.') },
  })
  let result: Awaited<ReturnType<typeof client.registerRequest>> & { refresh_token?: string; expires_in_ms?: number }
  try {
    result = await interactiveAuth.attemptAuth() as Awaited<ReturnType<typeof client.registerRequest>> & { refresh_token?: string; expires_in_ms?: number }
  } catch (error) {
    throw new Error(formatMatrixRegistrationError(error))
  }
  if (!result?.user_id || !result?.access_token || !result?.device_id) {
    throw new Error('The homeserver registered the account but did not return a usable device session.')
  }
  const now = Date.now()
  const accessTokenExpiresAt = expiresAtFromLifetimeMs(result.expires_in_ms, now)
  const session: MatrixSession = {
    userId: result.user_id,
    accessToken: result.access_token,
    refreshToken: result.refresh_token,
    ...(accessTokenExpiresAt !== undefined ? { accessTokenExpiresAt } : {}),
    deviceId: result.device_id,
    homeserver: baseUrl,
    ...(rememberMe
      ? {
          rememberMe: true,
          createdAt: now,
          lastActiveAt: now,
          sessionExpiresAt: now + REMEMBERED_SESSION_MAX_LIFETIME_MS,
        }
      : {}),
  }
  saveSession(session)
  const authenticated = makeClient({ baseUrl: session.homeserver, accessToken: session.accessToken, userId: session.userId, deviceId: session.deviceId })
  try {
    await authenticated.setDisplayName(validated.displayName)
  } catch {
    // Non-fatal: the account and session are already registered; display name can be updated later.
  } finally {
    authenticated.stopClient()
    authenticated.removeAllListeners?.()
  }
  return session
}

export async function startMatrixSync(client: sdk.MatrixClient) {
  await client.startClient({
    initialSyncLimit: 40,
    pendingEventOrdering: sdk.PendingEventOrdering.Detached,
  })
}

export function getDirectRooms(client: sdk.MatrixClient) {
  return client.getRooms().filter((room) => room.getMyMembership() === 'join')
}

export function roomTitle(room: sdk.Room, me: string) {
  const members = typeof room.getMembers === 'function' ? room.getMembers() : room.getJoinedMembers()
  const peer = members.find(
    (item) => item.userId !== me && (item.membership === 'join' || item.membership === 'invite'),
  )
  if (peer) return peer.name || peer.userId
  if (room.name && room.name !== 'Empty Room') return room.name
  return 'Direct conversation'
}

function messageFromEvent(event: sdk.MatrixEvent, outboxMatch?: PersistedPendingMessage): ChatMessage | null {
  const eventType = event.getType()
  if (eventType !== sdk.EventType.RoomMessage && !outboxMatch) return null
  const content = event.getContent()
  const body = typeof content?.body === 'string'
    ? content.body
    : outboxMatch?.body
  if (typeof body !== 'string') return null
  const relation = content?.['m.relates_to']
  if (relation?.rel_type === sdk.RelationType.Replace || eventType === sdk.EventType.Reaction) return null
  const attachment = content?.file && typeof content.file === 'object' && typeof content.file.url === 'string'
    ? { ...content.file, info: content.info } as ChatMessage['attachment']
    : undefined
  const txnId = (typeof event.getTxnId === 'function' ? event.getTxnId() : undefined)
    ?? (typeof event.getUnsigned === 'function' ? event.getUnsigned()?.transaction_id : undefined)
    ?? outboxMatch?.txnId
  const sdkStatus = event.status ? mapSdkStatusToDeliveryStatus(event.status) : 'sent'
  const status = outboxMatch && !event.status ? outboxMatch.status : sdkStatus
  const statusError = status === 'failed'
    ? (event.error ? sanitizeSendErrorMessage(event.error) : outboxMatch?.errorMessage)
    : undefined
  return {
    id: event.getId() ?? txnId ?? `${event.getSender() ?? ''}-${event.getDate()?.getTime() ?? Date.now()}`,
    ...(txnId ? { txnId } : {}),
    sender: event.getSender() || outboxMatch?.sender || '',
    timestamp: event.getDate()?.getTime() ?? outboxMatch?.createdAt ?? Date.now(),
    body,
    kind: content?.msgtype ?? outboxMatch?.msgtype ?? 'm.text',
    edited: Boolean(event.replacingEventId?.()),
    status,
    ...(statusError ? { statusError } : {}),
    ...(outboxMatch?.pendingAttachment ? { pendingAttachment: outboxMatch.pendingAttachment } : {}),
    ...(outboxMatch?.retryable !== undefined ? { retryable: outboxMatch.retryable } : {}),
    attachment,
  }
}

function getSafePendingEvents(room: sdk.Room): sdk.MatrixEvent[] {
  if (typeof room.getPendingEvents !== 'function') return []
  try {
    return room.getPendingEvents()
  } catch {
    return []
  }
}

export function hasConfirmedEventForTxn(room: sdk.Room, txnId: string, sentEventId?: string): sdk.MatrixEvent | undefined {
  const timelineEvents = room.getLiveTimeline().getEvents()
  for (const event of timelineEvents) {
    const unsignedTxn = event.getUnsigned?.()?.transaction_id
    if (txnId && unsignedTxn === txnId) return event
    if (sentEventId && event.getId() === sentEventId) return event
  }
  if (sentEventId && typeof room.findEventById === 'function') {
    const existing = room.findEventById(sentEventId)
    if (existing && !room.hasPendingEvent?.(sentEventId)) return existing
  }
  return undefined
}

export function roomMessages(room: sdk.Room, outboxItems: PersistedPendingMessage[] = []) {
  const rawEvents = room.getLiveTimeline().getEvents()
  const dedupedEvents: sdk.MatrixEvent[] = []
  const seenEventIds = new Set<string>()
  const confirmedTxnIds = new Set<string>()
  for (const event of rawEvents) {
    const id = event.getId()
    if (id) {
      if (seenEventIds.has(id)) continue
      seenEventIds.add(id)
    }
    const unsignedTxn = event.getUnsigned?.()?.transaction_id
    if (typeof unsignedTxn === 'string' && unsignedTxn) {
      confirmedTxnIds.add(unsignedTxn)
    }
    dedupedEvents.push(event)
  }

  const byId = new Map<string, sdk.MatrixEvent>()
  const reactions = new Map<string, Map<string, { count: number; mine: boolean }>>()
  const seenReactionIds = new Set<string>()
  const sdkPending = getSafePendingEvents(room)

  const collectReactionsAndIndex = (events: sdk.MatrixEvent[], includeInIndex: boolean) => {
    for (const event of events) {
      const id = event.getId()
      if (includeInIndex && id) byId.set(id, event)
      if (event.isRedacted?.() || event.status === sdk.EventStatus.CANCELLED) continue
      const relation = event.getContent()?.['m.relates_to']
      if (event.getType() !== sdk.EventType.Reaction || relation?.rel_type !== 'm.annotation' || typeof relation.event_id !== 'string' || typeof relation.key !== 'string') continue
      const dedupKey = id || event.getTxnId?.()
      if (dedupKey) {
        if (seenReactionIds.has(dedupKey)) continue
        seenReactionIds.add(dedupKey)
      }
      const groups = reactions.get(relation.event_id) ?? new Map<string, { count: number; mine: boolean }>()
      const current = groups.get(relation.key) ?? { count: 0, mine: false }
      current.count += 1
      current.mine ||= event.getSender() === room.myUserId
      groups.set(relation.key, current)
      reactions.set(relation.event_id, groups)
    }
  }

  collectReactionsAndIndex(dedupedEvents, true)
  collectReactionsAndIndex(sdkPending, false)

  const peerIds = room.getJoinedMembers().filter((member) => member.userId !== room.myUserId).map((member) => member.userId)
  const readEventIds = peerIds
    .map((peerId) => (typeof room.getEventReadUpTo === 'function' ? room.getEventReadUpTo(peerId) : null))
    .filter((id): id is string => typeof id === 'string' && id.length > 0)
  let readThroughIndex = -1
  for (const readId of readEventIds) {
    const idx = dedupedEvents.findIndex((event) => event.getId() === readId)
    if (idx > readThroughIndex) readThroughIndex = idx
  }
  const timelineSet = typeof room.getUnfilteredTimelineSet === 'function' ? room.getUnfilteredTimelineSet() : null

  const outboxByTxn = new Map<string, PersistedPendingMessage>()
  for (const item of outboxItems) {
    if (item.roomId === room.roomId) outboxByTxn.set(item.txnId, item)
  }

  const confirmedMessages = dedupedEvents.map((event, index) => {
    const message = messageFromEvent(event)
    if (!message) return null
    const replyId = event.getContent()?.['m.relates_to']?.['m.in_reply_to']?.event_id
    const original = typeof replyId === 'string' ? byId.get(replyId) : undefined
    if (original) {
      message.replyTo = {
        sender: original.getSender() ?? '',
        body: original.isRedacted?.() ? 'Deleted message' : (original.getContent()?.body ?? ''),
      }
    }
    const messageReactions = reactions.get(message.id)
    if (messageReactions) message.reactions = [...messageReactions].map(([key, value]) => ({ key, ...value }))
    if (message.sender === room.myUserId) {
      let isRead = readThroughIndex >= index
      if (!isRead && timelineSet && readEventIds.length > 0) {
        const msgId = event.getId()
        if (msgId) {
          isRead = readEventIds.some((readId) => {
            const cmp = timelineSet.compareEventOrdering(msgId, readId)
            return typeof cmp === 'number' && cmp <= 0
          })
        }
      }
      if (isRead) message.read = true
    }
    return message
  }).filter((item): item is ChatMessage => item !== null)

  const pendingMessages: ChatMessage[] = []
  const seenPendingTxns = new Set<string>()
  const seenPendingIds = new Set<string>()

  for (const event of sdkPending) {
    const eventId = event.getId()
    const txnId = event.getTxnId?.() ?? event.getUnsigned?.()?.transaction_id
    if (eventId && seenEventIds.has(eventId)) continue
    if (txnId && confirmedTxnIds.has(txnId)) continue
    const outboxMatch = txnId ? outboxByTxn.get(txnId) : undefined
    if (txnId && outboxMatch?.sentEventId && seenEventIds.has(outboxMatch.sentEventId)) continue
    const pendingMsg = messageFromEvent(event, outboxMatch)
    if (!pendingMsg) continue
    const replyId = event.getContent()?.['m.relates_to']?.['m.in_reply_to']?.event_id ?? outboxMatch?.replyToEventId
    const original = typeof replyId === 'string' ? byId.get(replyId) : undefined
    if (original) {
      pendingMsg.replyTo = {
        sender: original.getSender() ?? '',
        body: original.isRedacted?.() ? 'Deleted message' : (original.getContent()?.body ?? ''),
      }
    }
    if (txnId) seenPendingTxns.add(txnId)
    if (eventId) seenPendingIds.add(eventId)
    pendingMessages.push(pendingMsg)
  }

  for (const item of outboxItems) {
    if (item.roomId !== room.roomId) continue
    if (confirmedTxnIds.has(item.txnId)) continue
    if (item.sentEventId && seenEventIds.has(item.sentEventId)) continue
    if (seenPendingTxns.has(item.txnId)) continue
    seenPendingTxns.add(item.txnId)
    const original = item.replyToEventId ? byId.get(item.replyToEventId) : undefined
    pendingMessages.push({
      id: item.txnId,
      txnId: item.txnId,
      sender: item.sender || room.myUserId,
      timestamp: item.createdAt,
      body: item.body,
      kind: item.msgtype || 'm.text',
      status: item.status,
      ...(item.errorMessage ? { statusError: item.errorMessage } : {}),
      retryable: item.retryable,
      ...(item.pendingAttachment ? { pendingAttachment: item.pendingAttachment } : {}),
      ...(original ? { replyTo: { sender: original.getSender() ?? '', body: original.isRedacted?.() ? 'Deleted message' : (original.getContent()?.body ?? '') } } : {}),
    })
  }

  pendingMessages.sort((left, right) => left.timestamp - right.timestamp)
  return [...confirmedMessages, ...pendingMessages]
}

export async function searchMatrixUsers(client: sdk.MatrixClient, term: string) {
  requireSecureContext()
  const trimmed = term.trim()
  if (!/^@[^:\s]+:[^\s]+$/.test(trimmed)) {
    throw new Error('Enter a full Matrix ID, such as @alex:chat.example.com.')
  }
  const ownUserId = client.getUserId()?.toLowerCase()
  if (ownUserId && trimmed.toLowerCase() === ownUserId) {
    throw new Error('You cannot start a direct chat with your own account.')
  }
  const result = await client.searchUserDirectory({ term: trimmed, limit: 10 })
  return result.results.filter((user) => user.user_id.toLowerCase() === trimmed.toLowerCase() && user.user_id.toLowerCase() !== ownUserId)
}

export async function createEncryptedDirectRoom(client: sdk.MatrixClient, targetUserId: string, _title?: string) {
  requireSecureContext()
  const normalizedTarget = targetUserId.trim()
  if (!/^@[^:\s]+:[^\s]+$/.test(normalizedTarget)) throw new Error('Enter a full Matrix ID, such as @alex:chat.example.com.')
  if (normalizedTarget.toLowerCase() === client.getUserId()?.toLowerCase()) throw new Error('You cannot start a direct chat with your own account.')
  const existingRoom = client.getRooms().find((room) => {
    const peerMember = room.getMembers().find((member) => member.userId.toLowerCase() === normalizedTarget.toLowerCase())
    const peerMembership = peerMember?.membership
    const participants = room.getMembers().filter((member) => member.membership === 'join' || member.membership === 'invite')
    return room.hasEncryptionStateEvent() && participants.length === 2 && ['join', 'invite'].includes(room.getMyMembership()) && ['join', 'invite'].includes(peerMembership ?? '')
  })
  if (existingRoom) return existingRoom.roomId
  const result = await client.createRoom({
    invite: [normalizedTarget],
    is_direct: true,
    visibility: sdk.Visibility.Private,
    preset: sdk.Preset.TrustedPrivateChat,
    initial_state: [{ type: sdk.EventType.RoomEncryption, state_key: '', content: { algorithm: 'm.megolm.v1.aes-sha2' } }],
  })
  const encryption = await client.getStateEvent(result.room_id, sdk.EventType.RoomEncryption, '') as { algorithm?: string }
  if (encryption?.algorithm !== 'm.megolm.v1.aes-sha2') throw new Error('The homeserver did not confirm encryption for this room; no message was sent.')
  return result.room_id
}

function runSingleFlightTxn<T>(client: sdk.MatrixClient, txnId: string, fn: () => Promise<T>): Promise<T> {
  let active = inFlightSendTxns.get(client)
  if (!active) {
    active = new Set<string>()
    inFlightSendTxns.set(client, active)
  }
  if (active.has(txnId)) {
    return Promise.reject(new Error('This message is already being sent.'))
  }
  active.add(txnId)
  return fn().finally(() => {
    active?.delete(txnId)
  })
}

export async function sendEncryptedText(client: sdk.MatrixClient, room: sdk.Room, body: string, replyToEventId?: string, transactionId?: string) {
  requireSecureContext()
  if (!room.hasEncryptionStateEvent()) throw new Error('Sending is blocked because this conversation is not encrypted.')
  if (!body.trim() || body.length > 10_000) throw new Error('Messages must contain 1–10,000 characters.')
  const txnId = transactionId || createTransactionId()
  if (replyToEventId) {
    return runSingleFlightTxn(client, txnId, () =>
      client.sendMessage(room.roomId, { msgtype: sdk.MsgType.Text, body, 'm.relates_to': { 'm.in_reply_to': { event_id: replyToEventId } } } as never, txnId),
    )
  }
  return runSingleFlightTxn(client, txnId, () => client.sendTextMessage(room.roomId, body, txnId))
}

export async function toggleMessageReaction(client: sdk.MatrixClient, room: sdk.Room, targetEventId: string, key: string, transactionId?: string) {
  requireSecureContext()
  if (!room.hasEncryptionStateEvent()) throw new Error('Reactions are blocked because this conversation is not encrypted.')
  const pendingPrevious = getSafePendingEvents(room).find((event) => {
    if (event.status === sdk.EventStatus.CANCELLED) return false
    const relation = event.getContent()?.['m.relates_to']
    return event.getSender() === client.getUserId() && relation?.rel_type === 'm.annotation' && relation?.event_id === targetEventId && relation?.key === key
  })
  if (pendingPrevious) {
    if (pendingPrevious.status && ['queued', 'not_sent', 'encrypting'].includes(pendingPrevious.status)) {
      client.cancelPendingEvent(pendingPrevious)
      return {}
    }
  }
  const previous = room.getLiveTimeline().getEvents().find((event) => {
    if (event.isRedacted?.()) return false
    const relation = event.getContent()?.['m.relates_to']
    return event.getSender() === client.getUserId() && relation?.rel_type === 'm.annotation' && relation?.event_id === targetEventId && relation?.key === key
  })
  const txnId = transactionId || createTransactionId()
  if (previous?.getId()) return client.redactEvent(room.roomId, previous.getId()!, txnId)
  return client.sendEvent(room.roomId, sdk.EventType.Reaction, { 'm.relates_to': { rel_type: 'm.annotation', event_id: targetEventId, key } } as never, txnId)
}

export async function editEncryptedText(client: sdk.MatrixClient, room: sdk.Room, eventId: string, body: string, transactionId?: string) {
  requireSecureContext()
  if (!room.hasEncryptionStateEvent()) throw new Error('Editing is blocked because this conversation is not encrypted.')
  const original = room.getLiveTimeline().getEvents().find((event) => event.getId() === eventId)
  if (!original || original.getSender() !== client.getUserId()) throw new Error('You can edit only your own messages that are loaded in this conversation.')
  if (original.getContent().msgtype !== sdk.MsgType.Text) throw new Error('Only text messages can be edited.')
  const text = body.trim()
  if (!text || text.length > 10000) throw new Error('Messages must contain 1–10,000 characters.')
  const txnId = transactionId || createTransactionId()
  return client.sendEvent(room.roomId, sdk.EventType.RoomMessage, {
    msgtype: sdk.MsgType.Text,
    body: `* ${text}`,
    'm.new_content': { msgtype: sdk.MsgType.Text, body: text },
    'm.relates_to': { rel_type: sdk.RelationType.Replace, event_id: eventId },
  } as never, txnId)
}

export async function redactOwnMessage(client: sdk.MatrixClient, room: sdk.Room, eventId: string, transactionId?: string) {
  requireSecureContext()
  if (!room.hasEncryptionStateEvent()) throw new Error('Deleting messages is blocked because this conversation is not encrypted.')
  const original = room.getLiveTimeline().getEvents().find((event) => event.getId() === eventId)
  if (!original || original.getSender() !== client.getUserId()) throw new Error('You can delete only your own messages that are loaded in this conversation.')
  const txnId = transactionId || createTransactionId()
  return client.redactEvent(room.roomId, eventId, txnId)
}

export async function resendOrSendPendingMessage(
  client: sdk.MatrixClient,
  room: sdk.Room,
  pending: PersistedPendingMessage,
): Promise<{ event_id?: string; alreadyConfirmed?: boolean; alreadyInFlight?: boolean }> {
  requireSecureContext()
  if (!room.hasEncryptionStateEvent()) throw new Error('Sending is blocked because this conversation is not encrypted.')
  const confirmed = hasConfirmedEventForTxn(room, pending.txnId, pending.sentEventId)
  if (confirmed) {
    return { event_id: confirmed.getId(), alreadyConfirmed: true }
  }
  const sdkEvent = getSafePendingEvents(room).find(
    (event) => event.getTxnId?.() === pending.txnId || event.getId() === pending.txnId,
  )
  if (sdkEvent) {
    if (sdkEvent.status === sdk.EventStatus.SENDING || sdkEvent.status === sdk.EventStatus.ENCRYPTING || sdkEvent.status === sdk.EventStatus.QUEUED) {
      return { alreadyInFlight: true }
    }
    if (sdkEvent.status === sdk.EventStatus.SENT) {
      return { event_id: sdkEvent.getId(), alreadyConfirmed: true }
    }
    if (sdkEvent.status === sdk.EventStatus.NOT_SENT) {
      return runSingleFlightTxn(client, pending.txnId, () => client.resendEvent(sdkEvent, room))
    }
  }
  if (pending.uploadedFileContent) {
    return runSingleFlightTxn(client, pending.txnId, () =>
      client.sendEvent(room.roomId, sdk.EventType.RoomMessage, pending.uploadedFileContent as never, pending.txnId),
    )
  }
  return sendEncryptedText(client, room, pending.body, pending.replyToEventId, pending.txnId)
}

export function cancelPendingOrUpload(
  client: sdk.MatrixClient,
  room: sdk.Room | null | undefined,
  txnId: string,
): { cancelled: boolean; reason?: 'not_found' | 'already_sending' } {
  const activeUpload = activeAttachmentUploadControllers.get(txnId)
  if (activeUpload) {
    activeUpload.abortClientUpload?.()
    activeUpload.controller.abort(new DOMException('Upload cancelled by user.', 'AbortError'))
    activeAttachmentUploadControllers.delete(txnId)
    return { cancelled: true }
  }
  if (!room) return { cancelled: true }
  const sdkEvent = getSafePendingEvents(room).find(
    (event) => event.getTxnId?.() === txnId || event.getId() === txnId,
  )
  if (!sdkEvent) return { cancelled: true, reason: 'not_found' }
  if (sdkEvent.status === sdk.EventStatus.SENDING) {
    return { cancelled: false, reason: 'already_sending' }
  }
  if (sdkEvent.status && ['queued', 'not_sent', 'encrypting'].includes(sdkEvent.status)) {
    client.cancelPendingEvent(sdkEvent)
    return { cancelled: true }
  }
  return { cancelled: false }
}

export async function removeDirectConversation(client: sdk.MatrixClient, room: sdk.Room) {
  requireSecureContext()
  if (!['join', 'invite'].includes(room.getMyMembership())) throw new Error('This conversation is no longer active on your account.')
  await client.leave(room.roomId)
  await client.forget(room.roomId)
}

export type SendEncryptedFileOptions = {
  transactionId?: string
  abortSignal?: AbortSignal
  timeoutMs?: number
  onProgress?: (loaded: number, total: number) => void
  onUploaded?: (content: Record<string, unknown>) => void | Promise<void>
  refreshSession?: () => Promise<MatrixSession | null>
}

export type DecryptAttachmentOptions = {
  abortSignal?: AbortSignal
  timeoutMs?: number
  onProgress?: (loaded: number, total?: number) => void
  refreshSession?: () => Promise<MatrixSession | null>
}

async function encryptFileBuffer(file: File) {
  const plaintextBuffer = await file.arrayBuffer()
  return encryptAttachment(plaintextBuffer)
}

function linkAbortSignals(external?: AbortSignal): { controller: AbortController; timedOut: () => boolean; armTimeout: (ms: number) => void; clear: () => void } {
  const controller = new AbortController()
  let timeoutId: ReturnType<typeof setTimeout> | undefined
  let didTimeout = false
  const onExternalAbort = () => {
    controller.abort(external?.reason ?? new DOMException('Aborted', 'AbortError'))
  }
  if (external) {
    if (external.aborted) {
      onExternalAbort()
    } else {
      external.addEventListener('abort', onExternalAbort, { once: true })
    }
  }
  const clear = () => {
    if (timeoutId !== undefined) {
      clearTimeout(timeoutId)
      timeoutId = undefined
    }
    external?.removeEventListener('abort', onExternalAbort)
  }
  const armTimeout = (ms: number) => {
    if (timeoutId !== undefined) clearTimeout(timeoutId)
    if (ms > 0) {
      timeoutId = setTimeout(() => {
        didTimeout = true
        controller.abort(new DOMException('Attachment transfer timed out.', 'TimeoutError'))
      }, ms)
    }
  }
  return { controller, timedOut: () => didTimeout, armTimeout, clear }
}

const SUPPORTED_ATTACHMENT_EXTENSIONS = new Set([
  '.gif', '.pdf', '.txt', '.json', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx',
  '.zip', '.rar', '.7z', '.csv', '.odt', '.ods', '.odp', '.rtf', '.xml', '.yaml', '.yml', '.md', '.bin',
])
const BLOCKED_ATTACHMENT_EXTENSIONS = new Set([
  '.exe', '.dll', '.bat', '.cmd', '.ps1', '.sh', '.msi', '.vbs', '.js', '.mjs', '.cjs', '.html', '.htm', '.svg',
])

/**
 * Validate attachment size and type before encrypting and uploading to Matrix media.
 */
export function validateEncryptedAttachmentFile(file: Pick<File, 'name' | 'size' | 'type'>): void {
  if (file.size <= 0) {
    throw new Error('Empty files cannot be sent.')
  }
  if (file.size > MAX_ATTACHMENT_BYTES) {
    throw new Error('Files must be smaller than 90 MB.')
  }
  const lowerName = file.name.trim().toLowerCase()
  const dotIndex = lowerName.lastIndexOf('.')
  const ext = dotIndex >= 0 ? lowerName.slice(dotIndex) : ''
  const mime = (file.type || '').trim().toLowerCase()
  if (BLOCKED_ATTACHMENT_EXTENSIONS.has(ext) || mime === 'image/svg+xml' || mime === 'text/html' || mime.includes('javascript') || mime === 'application/x-msdownload') {
    throw new Error('Unsupported file type.')
  }
  const safeMediaMime = (mime.startsWith('image/') && mime !== 'image/svg+xml')
    || mime.startsWith('video/')
    || mime.startsWith('audio/')
  if (!safeMediaMime && !SUPPORTED_ATTACHMENT_EXTENSIONS.has(ext)) {
    throw new Error('Unsupported file type.')
  }
}

export async function sendEncryptedFile(
  client: sdk.MatrixClient,
  room: sdk.Room,
  file: File,
  onProgressOrOptions?: ((loaded: number, total: number) => void) | SendEncryptedFileOptions,
) {
  const options: SendEncryptedFileOptions = typeof onProgressOrOptions === 'function'
    ? { onProgress: onProgressOrOptions }
    : (onProgressOrOptions ?? {})
  requireSecureContext()
  if (!globalThis.crypto?.subtle) throw new Error('Encrypted file attachments require HTTPS. Text testing mode does not enable insecure file encryption.')
  if (!room.hasEncryptionStateEvent()) throw new Error('Sending is blocked because this conversation is not encrypted.')
  validateEncryptedAttachmentFile(file)

  const txnId = options.transactionId || createTransactionId()
  if (activeAttachmentUploadControllers.has(txnId)) {
    throw new Error('This file is already being uploaded.')
  }

  return runSingleFlightTxn(client, txnId, async () => {
    const encrypted = await encryptFileBuffer(file)
    if (options.abortSignal?.aborted) {
      throw options.abortSignal.reason ?? new DOMException('Upload cancelled.', 'AbortError')
    }
    const encryptedInfo = encrypted.info
    const encryptedBlob = new Blob([encrypted.data], { type: 'application/octet-stream' })
    const timeoutMs = options.timeoutMs ?? ATTACHMENT_REQUEST_TIMEOUT_MS

    const executeUpload = async (): Promise<{ content_uri: string }> => {
      const { controller, timedOut, armTimeout, clear } = linkAbortSignals(options.abortSignal)
      armTimeout(timeoutMs)
      const uploadPromise = client.uploadContent(encryptedBlob, {
        type: 'application/octet-stream',
        includeFilename: false,
        abortController: controller,
        progressHandler: ({ loaded, total }) => {
          armTimeout(timeoutMs)
          if (total) options.onProgress?.(loaded, total)
        },
      })
      activeAttachmentUploadControllers.set(txnId, {
        controller,
        abortClientUpload: () => {
          try { client.cancelUpload?.(uploadPromise) } catch { /* ignore cancel errors */ }
        },
      })
      try {
        return await uploadPromise
      } catch (error) {
        if (timedOut()) {
          throw new Error('File upload timed out due to network inactivity. You can retry sending it.')
        }
        throw error
      } finally {
        clear()
        activeAttachmentUploadControllers.delete(txnId)
      }
    }

    let upload: { content_uri: string }
    try {
      upload = await executeUpload()
    } catch (error) {
      if (isSessionExpiredError(error) && options.refreshSession) {
        const refreshed = await options.refreshSession()
        if (!refreshed) throw error
        upload = await executeUpload()
      } else {
        throw error
      }
    }

    const msgtype = file.type.startsWith('image/')
      ? sdk.MsgType.Image
      : file.type.startsWith('video/')
        ? sdk.MsgType.Video
        : file.type.startsWith('audio/')
          ? sdk.MsgType.Audio
          : sdk.MsgType.File
    const content: Record<string, unknown> = {
      msgtype,
      body: file.name,
      file: { ...encryptedInfo, url: upload.content_uri },
      info: { size: file.size, mimetype: file.type || 'application/octet-stream' },
    }
    await options.onUploaded?.(content)
    return client.sendEvent(room.roomId, sdk.EventType.RoomMessage, content as never, txnId)
  })
}

async function readResponseCiphertext(
  response: Response,
  expectedSize: number | undefined,
  onChunkProgress: ((loaded: number, total?: number) => void) | undefined,
  armTimeout: () => void,
): Promise<ArrayBuffer> {
  const headerLengthRaw = response.headers?.get?.('content-length')
  const headerLength = headerLengthRaw ? Number.parseInt(headerLengthRaw, 10) : NaN
  if (Number.isFinite(headerLength) && headerLength > MAX_ENCRYPTED_DOWNLOAD_BYTES) {
    throw new Error('Encrypted attachment exceeds the 105 MB download limit.')
  }
  if (!response.body || typeof response.body.getReader !== 'function') {
    const buffer = await response.arrayBuffer()
    if (buffer.byteLength > MAX_ENCRYPTED_DOWNLOAD_BYTES) {
      throw new Error('Encrypted attachment exceeds the 105 MB download limit.')
    }
    return buffer
  }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let received = 0
  const totalHint = Number.isFinite(headerLength) && headerLength > 0 ? headerLength : expectedSize
  try {
    while (true) {
      armTimeout()
      const { done, value } = await reader.read()
      if (done) break
      if (value) {
        received += value.byteLength
        if (received > MAX_ENCRYPTED_DOWNLOAD_BYTES) {
          await reader.cancel().catch(() => undefined)
          throw new Error('Encrypted attachment exceeds the 105 MB download limit.')
        }
        chunks.push(value)
        onChunkProgress?.(received, totalHint)
      }
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined)
    throw error
  }
  const merged = new Uint8Array(received)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return merged.buffer
}

export async function decryptRoomAttachment(
  client: sdk.MatrixClient,
  session: MatrixSession,
  attachment: NonNullable<ChatMessage['attachment']>,
  options: DecryptAttachmentOptions = {},
) {
  if (!globalThis.crypto?.subtle) throw new Error('Encrypted file attachments can only be decrypted over HTTPS.')
  if (!attachment || !attachment.url || !attachment.key?.k || !attachment.iv || !attachment.hashes?.sha256) {
    throw new Error('Encrypted attachment metadata is incomplete.')
  }
  if (attachment.v && attachment.v !== 'v1' && attachment.v !== 'v2') {
    throw new Error(`Unsupported encrypted attachment format (${attachment.v}).`)
  }
  const declaredSize = attachment.info?.size
  if (typeof declaredSize === 'number' && (!Number.isFinite(declaredSize) || declaredSize < 0 || declaredSize > MAX_ENCRYPTED_DOWNLOAD_BYTES)) {
    throw new Error('Encrypted attachment size metadata is invalid.')
  }
  const mediaUrl = client.mxcUrlToHttp(attachment.url, undefined, undefined, undefined, false, false, true)
  if (!mediaUrl) throw new Error('Attachment URL is invalid.')

  const dedupKey = `${attachment.url}|${attachment.hashes.sha256}`
  let clientDownloads = inFlightDownloads.get(client)
  if (!clientDownloads) {
    clientDownloads = new Map<string, Promise<string>>()
    inFlightDownloads.set(client, clientDownloads)
  }
  const existing = !options.abortSignal ? clientDownloads.get(dedupKey) : undefined
  if (existing) return existing

  const runDownload = async (): Promise<string> => {
    const timeoutMs = options.timeoutMs ?? ATTACHMENT_REQUEST_TIMEOUT_MS
    const fetchWithAuth = async (canRetryAuth: boolean): Promise<ArrayBuffer> => {
      const { controller, timedOut, armTimeout, clear } = linkAbortSignals(options.abortSignal)
      armTimeout(timeoutMs)
      try {
        const accessToken = client.getAccessToken() || session.accessToken
        const response = await fetch(mediaUrl, {
          headers: { Authorization: `Bearer ${accessToken}` },
          signal: controller.signal,
        })
        if (response.status === 401 && canRetryAuth && options.refreshSession) {
          clear()
          const refreshed = await options.refreshSession()
          if (!refreshed) throw new SessionExpiredError()
          return fetchWithAuth(false)
        }
        if (response.status === 401) throw new SessionExpiredError()
        if (response.status === 404) throw new Error('Encrypted attachment is no longer available on the server.')
        if (!response.ok) throw new Error(`Could not download the encrypted attachment (HTTP ${response.status}).`)
        return await readResponseCiphertext(response, declaredSize, options.onProgress, () => armTimeout(timeoutMs))
      } catch (error) {
        if (timedOut()) {
          throw new Error('Attachment download timed out due to network inactivity. You can retry downloading it.')
        }
        throw error
      } finally {
        clear()
      }
    }

    const ciphertext = await fetchWithAuth(true)
    if (typeof declaredSize === 'number' && declaredSize > 0 && ciphertext.byteLength !== declaredSize) {
      throw new Error('Attachment download appears truncated or incomplete.')
    }
    let plaintext: ArrayBuffer
    try {
      plaintext = await decryptAttachment(ciphertext, attachment)
    } catch (error) {
      if (error instanceof Error && /sha-?256/i.test(error.message)) {
        throw new Error('Attachment failed integrity verification (SHA-256 mismatch).')
      }
      throw error
    }
    return URL.createObjectURL(new Blob([plaintext], { type: attachment.info?.mimetype || 'application/octet-stream' }))
  }

  const promise = runDownload().finally(() => {
    if (!options.abortSignal) clientDownloads?.delete(dedupKey)
  })
  if (!options.abortSignal) clientDownloads.set(dedupKey, promise)
  return promise
}

const KEY_EXPORT_FORMAT = 'sa-chat-encrypted-room-keys-v1'
const KEY_EXPORT_ITERATIONS = 310_000

function encodeBase64(bytes: Uint8Array) {
  let binary = ''
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000))
  }
  return btoa(binary)
}

function decodeBase64(value: string) {
  return Uint8Array.from(atob(value), (character) => character.charCodeAt(0))
}

async function deriveRoomKeyFileKey(passphrase: string, salt: Uint8Array) {
  const material = await crypto.subtle.importKey('raw', new TextEncoder().encode(passphrase), 'PBKDF2', false, ['deriveKey'])
  return crypto.subtle.deriveKey({ name: 'PBKDF2', salt, iterations: KEY_EXPORT_ITERATIONS, hash: 'SHA-256' }, material, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
}

export async function exportEncryptedRoomKeys(client: sdk.MatrixClient, passphrase: string) {
  requireSecureContext()
  if (!crypto.subtle) throw new Error('Encryption key export requires HTTPS.')
  if (passphrase.trim().length < 12) throw new Error('Choose a recovery passphrase with at least 12 characters.')
  const cryptoApi = client.getCrypto()
  if (!cryptoApi) throw new Error('This device’s encryption store is not ready.')
  const roomKeys = await cryptoApi.exportRoomKeysAsJson()
  const salt = crypto.getRandomValues(new Uint8Array(16))
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const key = await deriveRoomKeyFileKey(passphrase, salt)
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(roomKeys))
  return JSON.stringify({ format: KEY_EXPORT_FORMAT, iterations: KEY_EXPORT_ITERATIONS, salt: encodeBase64(salt), iv: encodeBase64(iv), ciphertext: encodeBase64(new Uint8Array(ciphertext)) }, null, 2)
}

export async function importEncryptedRoomKeys(client: sdk.MatrixClient, fileContents: string, passphrase: string) {
  requireSecureContext()
  if (!crypto.subtle) throw new Error('Encryption key import requires HTTPS.')
  if (passphrase.trim().length < 12) throw new Error('Enter the recovery passphrase used when exporting these keys.')
  let envelope: { format?: string; iterations?: number; salt?: string; iv?: string; ciphertext?: string }
  try { envelope = JSON.parse(fileContents) as typeof envelope }
  catch { throw new Error('This is not a valid SA Chat key export file.') }
  if (envelope.format !== KEY_EXPORT_FORMAT || envelope.iterations !== KEY_EXPORT_ITERATIONS || !envelope.salt || !envelope.iv || !envelope.ciphertext) {
    throw new Error('This is not a supported SA Chat key export file.')
  }
  if (fileContents.length > 20 * 1024 * 1024) throw new Error('The key export file is unexpectedly large.')
  let keyJson: string
  try {
    const key = await deriveRoomKeyFileKey(passphrase, decodeBase64(envelope.salt))
    const plaintext = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: decodeBase64(envelope.iv) }, key, decodeBase64(envelope.ciphertext))
    keyJson = new TextDecoder().decode(plaintext)
  } catch { throw new Error('Could not unlock this key file. Check the passphrase and try again.') }
  let keyCount = 0
  try {
    const keys = JSON.parse(keyJson)
    if (!Array.isArray(keys)) throw new Error()
    keyCount = keys.length
  } catch { throw new Error('The unlocked key file is damaged or invalid.') }
  const cryptoApi = client.getCrypto()
  if (!cryptoApi) throw new Error('This device’s encryption store is not ready.')
  await cryptoApi.importRoomKeysAsJson(keyJson)
  await Promise.all(client.getRooms().map((room) => room.decryptAllEvents().catch(() => undefined)))
  return keyCount
}

export async function clearLocalSessionState(
  client: sdk.MatrixClient | null,
  session?: (Pick<MatrixSession, 'userId' | 'deviceId'> & Partial<Pick<MatrixSession, 'homeserver'>>) | null,
  options: {
    clearScheduledMessages?: boolean
    clearPendingOutbox?: boolean
    clearDeviceId?: boolean
    clearCryptoStore?: boolean
    clearRememberedDevice?: boolean
  } = {},
): Promise<{ storesCleared: boolean; scheduledClearedCount: number; warnings: string[] }> {
  const warnings: string[] = []
  let storesCleared = false
  let scheduledClearedCount = 0
  const shouldClearCryptoStore = options.clearCryptoStore !== false
  const shouldClearRememberedDevice = options.clearRememberedDevice ?? (options.clearDeviceId !== false)

  const effectiveUserId = session?.userId || client?.getUserId() || ''
  const effectiveDeviceId = session?.deviceId || client?.getDeviceId() || ''
  const clientWithUrl = client as { getHomeserverUrl?: () => string; baseUrl?: string } | null
  const effectiveHomeserver = session?.homeserver || clientWithUrl?.getHomeserverUrl?.() || clientWithUrl?.baseUrl || matrixBaseUrl()

  for (const [txnId, active] of activeAttachmentUploadControllers.entries()) {
    active.abortClientUpload?.()
    active.controller.abort(new DOMException('Session closed.', 'AbortError'))
    activeAttachmentUploadControllers.delete(txnId)
  }

  if (client) {
    terminatedClients.add(client)
    latestClientSessions.delete(client)
    try { client.stopClient() } catch { /* ignore stopClient error */ }
    try { client.removeAllListeners?.() } catch { /* ignore listener teardown error */ }
    clearSecretStorageKeyStore(client)
    if (shouldClearCryptoStore && typeof client.clearStores === 'function') {
      try {
        const prefix = effectiveUserId && effectiveDeviceId
          ? getCryptoDatabasePrefix({ userId: effectiveUserId, deviceId: effectiveDeviceId })
          : undefined
        await client.clearStores(prefix ? { cryptoDatabasePrefix: prefix } : undefined)
        storesCleared = true
      } catch (error) {
        warnings.push(error instanceof Error ? error.message : 'Local encrypted device store could not be cleared completely.')
      }
    }
  }

  clearSavedSession({ clearPersistent: true })
  if (options.clearDeviceId !== false) {
    clearDeviceIdentifiers(undefined, undefined, effectiveDeviceId || undefined)
  }
  if (shouldClearRememberedDevice && effectiveHomeserver && effectiveUserId) {
    forgetRememberedDeviceId(effectiveHomeserver, effectiveUserId, effectiveDeviceId || undefined)
  }

  if (options.clearPendingOutbox !== false && effectiveHomeserver && effectiveUserId && effectiveDeviceId) {
    try {
      await clearPendingOutbox(sessionCoordinationKey({
        homeserver: effectiveHomeserver,
        userId: effectiveUserId,
        deviceId: effectiveDeviceId,
      }))
    } catch (error) {
      warnings.push(error instanceof Error ? error.message : 'Pending outbox messages on this device could not be cleared.')
    }
  }

  if (options.clearScheduledMessages !== false && effectiveUserId) {
    try {
      scheduledClearedCount = await clearScheduledMessages(effectiveUserId)
    } catch (error) {
      warnings.push(error instanceof Error ? error.message : 'Scheduled messages on this device could not be cleared.')
    }
  }

  return { storesCleared, scheduledClearedCount, warnings }
}

/**
 * Terminate only authentication state after a natural session expiration while preserving
 * the device's Rust Crypto store and remembered device mapping for safe re-login.
 */
export async function expireLocalAuthSession(
  client: sdk.MatrixClient | null,
  session?: (Pick<MatrixSession, 'userId' | 'deviceId'> & Partial<Pick<MatrixSession, 'homeserver'>>) | null,
): Promise<void> {
  await clearLocalSessionState(client, session, {
    clearScheduledMessages: false,
    clearPendingOutbox: false,
    clearDeviceId: true,
    clearCryptoStore: false,
    clearRememberedDevice: false,
  })
}

export async function signOutMatrix(
  client: sdk.MatrixClient,
  session?: MatrixSession | null,
  options: { skipServerLogout?: boolean; clearScheduledMessages?: boolean; coordinator?: MatrixTabCoordinator; reason?: string } = {},
): Promise<SignOutResult> {
  const warnings: string[] = []
  let serverLoggedOut = false
  let hasVerifiedBackup = false

  // Inspect backup trust BEFORE revoking the device token so we can accurately
  // report recoverability while never blindly deleting local encrypted history.
  const crypto = client.getCrypto?.()
  if (crypto && typeof crypto.getKeyBackupInfo === 'function' && typeof crypto.isKeyBackupTrusted === 'function') {
    try {
      const backupInfo = await crypto.getKeyBackupInfo()
      if (backupInfo?.version) {
        const trust = await crypto.isKeyBackupTrusted(backupInfo)
        hasVerifiedBackup = Boolean(trust?.trusted && trust?.matchesDecryptionKey)
      }
    } catch {
      hasVerifiedBackup = false
    }
  }

  if (!options.skipServerLogout) {
    try {
      await client.logout(true)
      serverLoggedOut = true
    } catch (error) {
      if (!isSessionExpiredError(error)) {
        warnings.push('Could not reach the homeserver to revoke the session remotely; local session data was cleared while encrypted device storage was preserved.')
      }
    }
  }

  // After server-side revocation succeeds, invalidate the revoked device ID and its
  // remembered-device mapping so the next sign-in always obtains a fresh device identity
  // with an isolated Rust Crypto store. Keep the old device's IndexedDB crypto store
  // preserved (never blindly delete it) so local history is not silently destroyed.
  const deviceIdentityCleared = serverLoggedOut
  if (serverLoggedOut && !hasVerifiedBackup) {
    warnings.push('No verified encrypted key backup was confirmed before signing out. The revoked device’s local encrypted store was preserved, and your next sign-in will create a fresh device identity.')
  }

  const cleanup = await clearLocalSessionState(client, session, {
    clearScheduledMessages: options.clearScheduledMessages !== false,
    clearDeviceId: deviceIdentityCleared,
    clearCryptoStore: false,
    clearRememberedDevice: deviceIdentityCleared,
  })
  warnings.push(...cleanup.warnings)

  options.coordinator?.broadcastSessionTerminated(options.reason, { preserveCryptoStore: true })
  options.coordinator?.dispose()

  return {
    serverLoggedOut,
    storesCleared: cleanup.storesCleared,
    cryptoStorePreserved: !cleanup.storesCleared,
    deviceIdentityCleared,
    hasVerifiedBackup,
    scheduledClearedCount: cleanup.scheduledClearedCount,
    warnings,
  }
}
