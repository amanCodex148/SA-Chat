import type * as sdk from 'matrix-js-sdk'
import type { IPusher, IPusherRequest } from 'matrix-js-sdk/lib/@types/PushRules'
import { sessionCoordinationKey, type SessionIdentity, type StorageLike } from './tabCoordinator.ts'

export const DEFAULT_PUSH_APP_ID = 'chat.sa.webpush'
export const DEFAULT_INTERNAL_SYGNAL_URL = 'http://sygnal:5000/_matrix/push/v1/notify'
export const WEBPUSH_META_STORAGE_PREFIX = 'sa-chat.webpush.'
export const DEFAULT_SW_READY_TIMEOUT_MS = 10_000

export type ServiceWorkerReadinessResult =
  | { ok: true; registration: ServiceWorkerRegistration }
  | {
    ok: false
    reason: 'unsupported' | 'registration_failed' | 'timeout' | 'missing_active'
    detail: string
  }

/**
 * Format a Service Worker exception into a concise, safe diagnostic string without leaking secrets or URL query params.
 */
export function formatServiceWorkerError(error: unknown): string {
  const errName = error && typeof error === 'object' && 'name' in error && typeof (error as { name?: unknown }).name === 'string'
    ? (error as { name: string }).name.trim()
    : 'Error'
  const rawMessage = error instanceof Error
    ? error.message
    : error && typeof error === 'object' && 'message' in error && typeof (error as { message?: unknown }).message === 'string'
      ? (error as { message: string }).message
      : String(error ?? '')
  const sanitized = rawMessage
    .replace(/https?:\/\/[^\s)'"]+/gi, (match) => {
      try {
        const parsed = new URL(match)
        return `${parsed.origin}${parsed.pathname}`
      } catch {
        return '[redacted-url]'
      }
    })
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200)
  return sanitized ? `${errName}: ${sanitized}` : errName
}

/**
 * Resolve an active ServiceWorkerRegistration with a bounded timeout, distinguishing registration failure from timeout.
 */
export async function awaitServiceWorkerRegistration(params: {
  serviceWorker: Pick<ServiceWorkerContainer, 'ready'> | null | undefined
  cachedRegistration?: ServiceWorkerRegistration | null
  registrationError?: string | null
  timeoutMs?: number
}): Promise<ServiceWorkerReadinessResult> {
  if (!params.serviceWorker) {
    return {
      ok: false,
      reason: 'unsupported',
      detail: 'Service Workers are not supported in this browser.',
    }
  }
  if (params.cachedRegistration?.active) {
    return { ok: true, registration: params.cachedRegistration }
  }
  if (params.registrationError) {
    return {
      ok: false,
      reason: 'registration_failed',
      detail: params.registrationError,
    }
  }

  const timeoutMs = typeof params.timeoutMs === 'number' && params.timeoutMs > 0
    ? params.timeoutMs
    : DEFAULT_SW_READY_TIMEOUT_MS
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const registration = await new Promise<ServiceWorkerRegistration>((resolve, reject) => {
      timer = setTimeout(() => {
        reject(new Error('__SA_CHAT_SW_READY_TIMEOUT__'))
      }, timeoutMs)
      Promise.resolve(params.serviceWorker!.ready).then(
        (reg) => {
          if (timer !== undefined) clearTimeout(timer)
          resolve(reg)
        },
        (err) => {
          if (timer !== undefined) clearTimeout(timer)
          reject(err)
        },
      )
    })
    if (!registration || !registration.active) {
      return {
        ok: false,
        reason: 'missing_active',
        detail: 'Service Worker registered without an active worker. Reload the page and try again.',
      }
    }
    return { ok: true, registration }
  } catch (error) {
    if (error instanceof Error && error.message === '__SA_CHAT_SW_READY_TIMEOUT__') {
      return {
        ok: false,
        reason: 'timeout',
        detail: `Service Worker did not become ready within ${Math.ceil(timeoutMs / 1000)} seconds. Reload the page or check browser TLS/site settings.`,
      }
    }
    return {
      ok: false,
      reason: 'registration_failed',
      detail: `Service Worker registration failed (${formatServiceWorkerError(error)}).`,
    }
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

export const TRUSTED_WEBPUSH_HOST_PATTERNS = [
  'fcm.googleapis.com',
  'updates.push.services.mozilla.com',
  '*.push.apple.com',
  '*.notify.windows.com',
] as const

export type PushGatewayConfig = {
  enabled: boolean
  appId: string
  vapidPublicKey: string
  gatewayNotifyUrl: string
  source: 'runtime-config' | 'env' | 'none'
}

export type PushSubscriptionStatus =
  | 'unsupported'
  | 'gateway_unconfigured'
  | 'permission_required'
  | 'permission_denied'
  | 'not_subscribed'
  | 'subscribing'
  | 'subscribed'
  | 'unavailable'
  | 'error'

export type StoredWebPushMeta = {
  appId: string
  pushkey: string
  endpointHost: string
  deviceId: string
  profileTag: string
  updatedAt: number
}

export type WebPushRegistrationResult = {
  status: PushSubscriptionStatus
  meta: StoredWebPushMeta | null
  detail: string
}

const PRIVATE_OR_LOCAL_IPV4_RE = /^(?:127\.|10\.|192\.168\.|169\.254\.|0\.|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|172\.(?:1[6-9]|2\d|3[01])\.)/

function isPrivateOrLoopbackHost(hostname: string): boolean {
  const lower = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '')
  if (!lower) return true
  if (
    lower === 'localhost'
    || lower.endsWith('.localhost')
    || lower === '::1'
    || lower.startsWith('fe80:')
    || (lower.includes(':') && (lower.startsWith('fc') || lower.startsWith('fd')))
  ) {
    return true
  }
  if (PRIVATE_OR_LOCAL_IPV4_RE.test(lower)) return true
  if (/^\d+$/.test(lower)) return true
  return false
}

function hostMatchesPattern(hostname: string, pattern: string): boolean {
  const cleanHost = hostname.trim().toLowerCase()
  const cleanPattern = pattern.trim().toLowerCase()
  if (!cleanHost || !cleanPattern) return false
  if (cleanPattern.startsWith('*.')) {
    const suffix = cleanPattern.slice(1) // '.notify.windows.com'
    return cleanHost.endsWith(suffix) && cleanHost.length > suffix.length
  }
  return cleanHost === cleanPattern
}

/**
 * Validate browser PushSubscription endpoints against SSRF:
 * enforces strict HTTPS, forbids credentials/custom ports/private IPs, and requires an allowlisted push service host.
 */
export function validatePushEndpointUrl(
  endpoint: string,
  allowedHostPatterns: readonly string[] = TRUSTED_WEBPUSH_HOST_PATTERNS,
): URL {
  let parsed: URL
  try {
    parsed = new URL(endpoint)
  } catch {
    throw new Error('Invalid push subscription endpoint URL.')
  }
  if (parsed.protocol !== 'https:') {
    throw new Error('Push subscription endpoint must use HTTPS.')
  }
  if (parsed.username || parsed.password) {
    throw new Error('Push subscription endpoint must not contain credentials.')
  }
  if (parsed.port && parsed.port !== '443') {
    throw new Error('Push subscription endpoint must not use a non-standard port.')
  }
  if (isPrivateOrLoopbackHost(parsed.hostname)) {
    throw new Error('Push subscription endpoint cannot point to a private or loopback host.')
  }
  const allowed = allowedHostPatterns.some((pattern) => hostMatchesPattern(parsed.hostname, pattern))
  if (!allowed) {
    throw new Error(`Push endpoint host '${parsed.hostname}' is not in the trusted browser push allowlist.`)
  }
  return parsed
}

/**
 * Validate the Matrix Push Gateway URL registered on the homeserver.
 * Allows either HTTPS public gateways ending in /_matrix/push/v1/notify
 * or the isolated internal Docker Sygnal endpoint http://sygnal:5000/_matrix/push/v1/notify.
 */
export function validatePushGatewayUrl(gatewayUrl: string): URL {
  let parsed: URL
  try {
    parsed = new URL(gatewayUrl)
  } catch {
    throw new Error('Invalid Matrix push gateway URL.')
  }
  if (parsed.username || parsed.password) {
    throw new Error('Push gateway URL must not embed credentials.')
  }
  if (parsed.pathname !== '/_matrix/push/v1/notify') {
    throw new Error("Push gateway URL path must be '/_matrix/push/v1/notify'.")
  }
  const isInternalSygnal =
    parsed.protocol === 'http:'
    && parsed.hostname.toLowerCase() === 'sygnal'
    && (parsed.port === '5000' || parsed.port === '')
  if (parsed.protocol === 'https:') {
    if (isPrivateOrLoopbackHost(parsed.hostname)) {
      throw new Error('Public HTTPS push gateway URL cannot target a private or loopback address.')
    }
    return parsed
  }
  if (isInternalSygnal) {
    return parsed
  }
  throw new Error('Push gateway URL must use HTTPS (or internal Docker sygnal:5000).')
}

export function urlBase64ToUint8Array(base64Url: string): Uint8Array<ArrayBuffer> {
  const cleaned = base64Url.trim()
  if (!cleaned) {
    throw new Error('Missing VAPID public key.')
  }
  const padding = '='.repeat((4 - (cleaned.length % 4)) % 4)
  const base64 = (cleaned + padding).replace(/-/g, '+').replace(/_/g, '/')
  let raw: string
  if (typeof atob === 'function') {
    raw = atob(base64)
  } else {
    raw = Buffer.from(base64, 'base64').toString('binary')
  }
  const buffer = new ArrayBuffer(raw.length)
  const out = new Uint8Array(buffer)
  for (let i = 0; i < raw.length; i += 1) {
    out[i] = raw.charCodeAt(i)
  }
  return out
}

export function uint8ArrayToUrlBase64(input: ArrayBuffer | Uint8Array): string {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input)
  let binary = ''
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!)
  }
  const base64 = typeof btoa === 'function'
    ? btoa(binary)
    : Buffer.from(bytes).toString('base64')
  return base64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

export function deviceProfileTag(deviceId: string): string {
  const input = deviceId.trim() || 'default'
  let h1 = 0x811c9dc5
  let h2 = 0x811c9dc5
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i)
    h1 ^= code
    h1 = Math.imul(h1, 0x01000193)
    h2 ^= code + i
    h2 = Math.imul(h2, 0x01000193)
  }
  return `sa_${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`
}

export function isLocalOnlyOrigin(locationLike: { hostname?: string } | null = typeof window !== 'undefined' ? window.location : null): boolean {
  const host = (locationLike?.hostname ?? '').trim().toLowerCase()
  if (!host) return true
  return isPrivateOrLoopbackHost(host)
}

export function buildMatrixPusherRequest(params: {
  appId?: string
  deviceId: string
  deviceDisplayName: string
  subscriptionJson: { endpoint?: string; keys?: { p256dh?: string; auth?: string } }
  gatewayNotifyUrl: string
  lang?: string
  allowedHostPatterns?: readonly string[]
}): IPusherRequest {
  const endpointRaw = params.subscriptionJson?.endpoint?.trim() ?? ''
  const p256dh = params.subscriptionJson?.keys?.p256dh?.trim() ?? ''
  const auth = params.subscriptionJson?.keys?.auth?.trim() ?? ''
  if (!endpointRaw || !p256dh || !auth) {
    throw new Error('Incomplete browser PushSubscription credentials.')
  }
  validatePushEndpointUrl(endpointRaw, params.allowedHostPatterns)
  validatePushGatewayUrl(params.gatewayNotifyUrl)

  const appId = (params.appId || DEFAULT_PUSH_APP_ID).trim() || DEFAULT_PUSH_APP_ID
  const tag = deviceProfileTag(params.deviceId)

  return {
    app_display_name: 'SA Chat',
    app_id: appId,
    device_display_name: params.deviceDisplayName.trim() || 'SA Chat Web',
    kind: 'http',
    lang: (params.lang || 'en').slice(0, 16),
    profile_tag: tag,
    pushkey: p256dh,
    append: true,
    data: {
      url: params.gatewayNotifyUrl,
      format: 'event_id_only',
      endpoint: endpointRaw,
      auth,
      events_only: true,
      only_last_per_room: true,
      device_id: params.deviceId,
    } as IPusherRequest['data'],
  }
}

export function pusherBelongsToDevice(pusher: Partial<IPusher> | null | undefined, deviceId: string, appId = DEFAULT_PUSH_APP_ID): boolean {
  if (!pusher || !deviceId) return false
  if (pusher.app_id && pusher.app_id !== appId) return false
  const tag = deviceProfileTag(deviceId)
  const data = (pusher.data ?? {}) as Record<string, unknown>
  return (
    pusher.device_id === deviceId
    || pusher['org.matrix.msc3881.device_id'] === deviceId
    || pusher.profile_tag === tag
    || data.device_id === deviceId
  )
}

function pushMetaKey(session: SessionIdentity): string {
  return `${WEBPUSH_META_STORAGE_PREFIX}${sessionCoordinationKey(session)}`
}

export function loadStoredWebPushMeta(
  session: SessionIdentity | null | undefined,
  storage: StorageLike | null = typeof localStorage !== 'undefined' ? localStorage : null,
): StoredWebPushMeta | null {
  if (!session || !storage) return null
  try {
    const raw = storage.getItem(pushMetaKey(session))
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<StoredWebPushMeta>
    if (
      typeof parsed.pushkey !== 'string'
      || !parsed.pushkey
      || typeof parsed.appId !== 'string'
      || !parsed.appId
      || typeof parsed.deviceId !== 'string'
      || parsed.deviceId !== session.deviceId
    ) {
      return null
    }
    return {
      appId: parsed.appId,
      pushkey: parsed.pushkey,
      endpointHost: typeof parsed.endpointHost === 'string' ? parsed.endpointHost : '',
      deviceId: parsed.deviceId,
      profileTag: typeof parsed.profileTag === 'string' ? parsed.profileTag : deviceProfileTag(session.deviceId),
      updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : Date.now(),
    }
  } catch {
    return null
  }
}

export function saveStoredWebPushMeta(
  session: SessionIdentity | null | undefined,
  meta: StoredWebPushMeta,
  storage: StorageLike | null = typeof localStorage !== 'undefined' ? localStorage : null,
): void {
  if (!session || !storage) return
  try {
    storage.setItem(pushMetaKey(session), JSON.stringify(meta))
  } catch {
    // Ignore storage quota errors
  }
}

export function clearStoredWebPushMeta(
  session: SessionIdentity | null | undefined,
  storage: StorageLike | null = typeof localStorage !== 'undefined' ? localStorage : null,
): void {
  if (!session || !storage) return
  try {
    storage.removeItem(pushMetaKey(session))
  } catch {
    // Ignore storage removal errors
  }
}

export async function loadPushGatewayConfig(options: {
  fetchImpl?: typeof fetch
  envConfig?: { vapidPublicKey?: string; gatewayNotifyUrl?: string; appId?: string }
} = {}): Promise<PushGatewayConfig> {
  const envVapid = (options.envConfig?.vapidPublicKey ?? (import.meta as { env?: Record<string, string | undefined> }).env?.VITE_WEBPUSH_VAPID_PUBLIC_KEY ?? '').trim()
  const envUrl = (options.envConfig?.gatewayNotifyUrl ?? (import.meta as { env?: Record<string, string | undefined> }).env?.VITE_SYGNAL_NOTIFY_URL ?? DEFAULT_INTERNAL_SYGNAL_URL).trim()
  const envAppId = (options.envConfig?.appId ?? (import.meta as { env?: Record<string, string | undefined> }).env?.VITE_WEBPUSH_APP_ID ?? DEFAULT_PUSH_APP_ID).trim() || DEFAULT_PUSH_APP_ID

  const doFetch = options.fetchImpl ?? (typeof fetch === 'function' ? fetch.bind(globalThis) : null)
  if (doFetch && typeof window !== 'undefined') {
    try {
      const response = await doFetch('/push-config/vapid.json', { cache: 'no-store' })
      const contentType = response.headers.get('content-type') ?? ''
      if (response.ok && contentType.includes('application/json')) {
        const data = (await response.json()) as {
          enabled?: boolean
          vapidPublicKey?: string
          gatewayNotifyUrl?: string
          appId?: string
        }
        const vapidPublicKey = typeof data.vapidPublicKey === 'string' ? data.vapidPublicKey.trim() : ''
        const gatewayNotifyUrl = typeof data.gatewayNotifyUrl === 'string' && data.gatewayNotifyUrl.trim()
          ? data.gatewayNotifyUrl.trim()
          : envUrl
        const appId = typeof data.appId === 'string' && data.appId.trim() ? data.appId.trim() : envAppId
        if (data.enabled !== false && vapidPublicKey) {
          validatePushGatewayUrl(gatewayNotifyUrl)
          return {
            enabled: true,
            appId,
            vapidPublicKey,
            gatewayNotifyUrl,
            source: 'runtime-config',
          }
        }
      }
    } catch {
      // Fall through to env check or unconfigured state
    }
  }

  if (envVapid) {
    try {
      validatePushGatewayUrl(envUrl)
      return {
        enabled: true,
        appId: envAppId,
        vapidPublicKey: envVapid,
        gatewayNotifyUrl: envUrl,
        source: 'env',
      }
    } catch {
      return {
        enabled: false,
        appId: envAppId,
        vapidPublicKey: '',
        gatewayNotifyUrl: '',
        source: 'none',
      }
    }
  }

  return {
    enabled: false,
    appId: envAppId,
    vapidPublicKey: '',
    gatewayNotifyUrl: '',
    source: 'none',
  }
}

async function withPushRetry<T>(operation: () => Promise<T>, maxAttempts = 3, baseDelayMs = 350): Promise<T> {
  let lastError: unknown
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await operation()
    } catch (error) {
      lastError = error
      if (attempt >= maxAttempts) break
      const jitter = Math.floor(Math.random() * 120)
      await new Promise((resolve) => setTimeout(resolve, baseDelayMs * attempt + jitter))
    }
  }
  throw lastError
}

export async function registerDeviceWebPush(params: {
  client: Pick<sdk.MatrixClient, 'setPusher' | 'getPushers' | 'removePusher'>
  session: SessionIdentity
  deviceDisplayName: string
  gateway: PushGatewayConfig
  registration?: Pick<ServiceWorkerRegistration, 'pushManager'> | null
  storage?: StorageLike | null
  permission?: NotificationPermission | 'unsupported'
}): Promise<WebPushRegistrationResult> {
  const permission = params.permission ?? (typeof Notification !== 'undefined' ? Notification.permission : 'unsupported')
  if (permission === 'unsupported') {
    return { status: 'unsupported', meta: null, detail: 'Notifications are not supported in this browser.' }
  }
  if (permission === 'denied') {
    return { status: 'permission_denied', meta: null, detail: 'Browser notification permission is denied.' }
  }
  if (permission !== 'granted') {
    return { status: 'permission_required', meta: null, detail: 'Grant notification permission before subscribing to push.' }
  }
  if (!params.gateway.enabled || !params.gateway.vapidPublicKey || !params.gateway.gatewayNotifyUrl) {
    return {
      status: 'gateway_unconfigured',
      meta: null,
      detail: 'Web Push gateway (Sygnal / VAPID) is not configured for this environment.',
    }
  }
  const pushManager = params.registration?.pushManager
  if (!pushManager || typeof pushManager.subscribe !== 'function') {
    return { status: 'unsupported', meta: null, detail: 'PushManager is not available in this browser.' }
  }

  let appServerKeyBytes: Uint8Array<ArrayBuffer>
  try {
    appServerKeyBytes = urlBase64ToUint8Array(params.gateway.vapidPublicKey)
  } catch (error) {
    return {
      status: 'error',
      meta: null,
      detail: error instanceof Error ? error.message : 'Invalid VAPID public key.',
    }
  }

  let subscription: PushSubscription
  try {
    const existing = typeof pushManager.getSubscription === 'function'
      ? await pushManager.getSubscription()
      : null
    const existingKey = existing?.options?.applicationServerKey
      ? uint8ArrayToUrlBase64(existing.options.applicationServerKey)
      : ''
    if (existing && existingKey && existingKey === params.gateway.vapidPublicKey) {
      subscription = existing
    } else {
      if (existing) {
        await existing.unsubscribe().catch(() => undefined)
      }
      subscription = await new Promise<PushSubscription>((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error('Push service timed out (browser push channel unavailable or unreachable)'))
        }, 10_000)
        pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: appServerKeyBytes,
        }).then(
          (sub) => { clearTimeout(timer); resolve(sub) },
          (err) => { clearTimeout(timer); reject(err) },
        )
      })
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return {
      status: 'unavailable',
      meta: null,
      detail: isLocalOnlyOrigin()
        ? `Browser push service could not create a subscription on localhost (${message}). Background-tab and active OS notifications still work; browser-closed push requires a public HTTPS origin and reachable push service.`
        : `Browser push service unavailable (${message}).`,
    }
  }

  let parsedEndpoint: URL
  let pusherRequest: IPusherRequest
  try {
    const subJson = subscription.toJSON()
    parsedEndpoint = validatePushEndpointUrl(subJson.endpoint ?? '')
    pusherRequest = buildMatrixPusherRequest({
      appId: params.gateway.appId,
      deviceId: params.session.deviceId,
      deviceDisplayName: params.deviceDisplayName,
      subscriptionJson: subJson,
      gatewayNotifyUrl: params.gateway.gatewayNotifyUrl,
      lang: typeof navigator !== 'undefined' ? navigator.language || 'en' : 'en',
    })
  } catch (error) {
    await subscription.unsubscribe().catch(() => undefined)
    return {
      status: 'error',
      meta: null,
      detail: error instanceof Error ? error.message : 'Invalid push subscription endpoint.',
    }
  }

  // Replace stale pushers belonging ONLY to this deviceId without affecting other devices
  try {
    if (typeof params.client.getPushers === 'function') {
      const { pushers } = await params.client.getPushers()
      const stale = (pushers ?? []).filter(
        (p) => pusherBelongsToDevice(p, params.session.deviceId, params.gateway.appId) && p.pushkey !== pusherRequest.pushkey,
      )
      for (const oldPusher of stale) {
        await params.client.removePusher(oldPusher.pushkey, oldPusher.app_id).catch(() => undefined)
      }
    }
    await withPushRetry(() => params.client.setPusher(pusherRequest))
  } catch (error) {
    return {
      status: 'error',
      meta: null,
      detail: error instanceof Error ? error.message : 'Failed to register Matrix push gateway subscription.',
    }
  }

  const meta: StoredWebPushMeta = {
    appId: params.gateway.appId,
    pushkey: pusherRequest.pushkey,
    endpointHost: parsedEndpoint.hostname,
    deviceId: params.session.deviceId,
    profileTag: pusherRequest.profile_tag || deviceProfileTag(params.session.deviceId),
    updatedAt: Date.now(),
  }
  saveStoredWebPushMeta(params.session, meta, params.storage)
  return {
    status: 'subscribed',
    meta,
    detail: `Subscribed for device ${params.session.deviceId} (${parsedEndpoint.hostname}) with event-ID-only payloads.`,
  }
}

/**
 * Unregister the Matrix pusher and browser PushSubscription for ONLY the current device.
 */
export async function unregisterDeviceWebPush(params: {
  client?: Pick<sdk.MatrixClient, 'getPushers' | 'removePusher'> | null
  session?: SessionIdentity | null
  appId?: string
  registration?: Pick<ServiceWorkerRegistration, 'pushManager'> | null
  storage?: StorageLike | null
}): Promise<number> {
  const appId = params.appId || DEFAULT_PUSH_APP_ID
  let removed = 0
  const meta = loadStoredWebPushMeta(params.session, params.storage)

  if (params.client && params.session) {
    try {
      if (typeof params.client.getPushers === 'function') {
        const { pushers } = await params.client.getPushers()
        const matching = (pushers ?? []).filter((p) => pusherBelongsToDevice(p, params.session!.deviceId, appId))
        for (const item of matching) {
          try {
            await params.client.removePusher(item.pushkey, item.app_id)
            removed += 1
          } catch {
            // Do not increment removed when remote pusher removal fails.
          }
        }
      }
    } catch {
      // Fallback to stored pushkey removal below if getPushers fails
    }
    if (removed === 0 && meta) {
      await params.client.removePusher(meta.pushkey, meta.appId).then(() => {
        removed += 1
      }).catch(() => undefined)
    }
  }

  try {
    const pushManager = params.registration?.pushManager
    if (pushManager && typeof pushManager.getSubscription === 'function') {
      const sub = await pushManager.getSubscription()
      if (sub) {
        const subKey = sub.toJSON()?.keys?.p256dh
        if (!meta || !subKey || subKey === meta.pushkey) {
          await sub.unsubscribe().catch(() => undefined)
        }
      }
    }
  } catch {
    // Ignore browser PushManager errors during cleanup
  }

  clearStoredWebPushMeta(params.session, params.storage)
  return removed
}

/**
 * Remove pushers registered for a specific revoked Matrix device without disturbing other devices.
 */
export async function unregisterPushersForRevokedDevice(
  client: Pick<sdk.MatrixClient, 'getPushers' | 'removePusher'> | null | undefined,
  targetDeviceId: string,
  appId = DEFAULT_PUSH_APP_ID,
): Promise<number> {
  if (!client || !targetDeviceId.trim() || typeof client.getPushers !== 'function') return 0
  try {
    const { pushers } = await client.getPushers()
    const targets = (pushers ?? []).filter((p) => pusherBelongsToDevice(p, targetDeviceId.trim(), appId))
    let removed = 0
    for (const pusher of targets) {
      await client.removePusher(pusher.pushkey, pusher.app_id)
      removed += 1
    }
    return removed
  } catch {
    return 0
  }
}
