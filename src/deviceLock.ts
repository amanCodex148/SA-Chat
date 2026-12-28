import type { StorageLike } from './tabCoordinator.ts'

export const DEVICE_LOCK_STORAGE_PREFIX = 'sa-chat.device-lock.'
export const DEVICE_LOCK_BROADCAST_CHANNEL = 'sa-chat.device-lock-sync'
export const DEVICE_LOCK_PBKDF2_ITERATIONS = 210_000
export const DEVICE_LOCK_SALT_BYTES = 16
export const DEVICE_LOCK_HASH_BITS = 256
export const DEVICE_LOCK_MIN_LENGTH = 4
export const DEVICE_LOCK_MAX_LENGTH = 128
export const DEVICE_LOCK_LOCKOUT_THRESHOLD = 5
export const DEVICE_LOCK_BASE_COOLDOWN_MS = 30_000
export const DEVICE_LOCK_MAX_COOLDOWN_MS = 300_000

/**
 * Auto-lock inactivity timeout options:
 * - 'immediate': lock immediately whenever tab becomes hidden or app reloads
 * - 1 | 5 | 15 | 30: minutes of inactivity
 * - 0: disabled (manual lock only)
 */
export type AutoLockTimeoutOption = 'immediate' | 1 | 5 | 15 | 30 | 0

export const AUTO_LOCK_OPTIONS: readonly { value: AutoLockTimeoutOption; label: string }[] = [
  { value: 'immediate', label: 'Immediately' },
  { value: 1, label: '1 minute' },
  { value: 5, label: '5 minutes' },
  { value: 15, label: '15 minutes' },
  { value: 30, label: '30 minutes' },
  { value: 0, label: 'Disabled' },
] as const

export type DeviceLockRecord = {
  version: 1
  accountKey: string
  userId: string
  homeserver: string
  enabled: boolean
  kdf: 'PBKDF2-SHA256'
  iterations: number
  saltBase64: string
  verifierBase64: string
  autoLockTimeout: AutoLockTimeoutOption
  locked: boolean
  lockedAt: number | null
  failedAttempts: number
  lockoutUntil: number | null
  updatedAt: number
}

export type UnlockVerificationResult =
  | { ok: true; record: DeviceLockRecord }
  | { ok: false; reason: 'not_configured' | 'invalid_pin' | 'rate_limited' | 'crypto_unavailable'; remainingMs?: number; failedAttempts?: number; detail: string }

export type DeviceLockBroadcastMessage =
  | { type: 'lock'; accountKey: string; fromTabId: string; lockedAt: number }
  | { type: 'unlock'; accountKey: string; fromTabId: string; unlockedAt: number }
  | { type: 'activity'; accountKey: string; fromTabId: string; at: number }
  | { type: 'config-updated'; accountKey: string; fromTabId: string; updatedAt: number }

export function deviceLockAccountKey(homeserver: string, userId: string): string {
  const hs = (homeserver || '').trim().replace(/\/$/, '').toLowerCase()
  const uid = (userId || '').trim().toLowerCase()
  return `${hs}|${uid}`.replace(/[^a-z0-9_|:.-]/g, '_')
}

export function deviceLockStorageKey(homeserver: string, userId: string): string {
  return `${DEVICE_LOCK_STORAGE_PREFIX}${deviceLockAccountKey(homeserver, userId)}`
}

function defaultStorage(): StorageLike | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null
  } catch {
    return null
  }
}

function toBase64(bytes: Uint8Array): string {
  let binary = ''
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!)
  }
  return typeof btoa === 'function' ? btoa(binary) : Buffer.from(bytes).toString('base64')
}

function fromBase64(base64: string): Uint8Array<ArrayBuffer> {
  const binary = typeof atob === 'function' ? atob(base64) : Buffer.from(base64, 'base64').toString('binary')
  const buffer = new ArrayBuffer(binary.length)
  const out = new Uint8Array(buffer)
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i)
  }
  return out
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length || a.length === 0) return false
  let diff = 0
  for (let i = 0; i < a.length; i += 1) {
    diff |= a[i]! ^ b[i]!
  }
  return diff === 0
}

function getSubtleCrypto(): SubtleCrypto | null {
  return globalThis.crypto?.subtle ?? null
}

function randomSaltBytes(length = DEVICE_LOCK_SALT_BYTES): Uint8Array<ArrayBuffer> {
  const buffer = new ArrayBuffer(length)
  const out = new Uint8Array(buffer)
  if (typeof globalThis.crypto?.getRandomValues !== 'function') {
    throw new Error('Secure random generator is unavailable in this runtime.')
  }
  globalThis.crypto.getRandomValues(out)
  return out
}

export function validateDeviceLockPin(pin: string): { valid: boolean; error?: string } {
  const value = typeof pin === 'string' ? pin : ''
  if (value.length < DEVICE_LOCK_MIN_LENGTH) {
    return { valid: false, error: `PIN or password must be at least ${DEVICE_LOCK_MIN_LENGTH} characters.` }
  }
  if (value.length > DEVICE_LOCK_MAX_LENGTH) {
    return { valid: false, error: `PIN or password must be at most ${DEVICE_LOCK_MAX_LENGTH} characters.` }
  }
  if (/^Es[A-Za-z0-9]{20,}/.test(value.replace(/\s+/g, ''))) {
    return { valid: false, error: 'Do not use your Matrix Recovery Key as your local device lock PIN.' }
  }
  return { valid: true }
}

/**
 * Derive a 256-bit PBKDF2-SHA256 verifier from the user's PIN/password and unique random salt.
 * Never persists or returns the plaintext PIN/password.
 */
export async function deriveDeviceLockVerifier(
  pin: string,
  salt: Uint8Array<ArrayBuffer>,
  iterations = DEVICE_LOCK_PBKDF2_ITERATIONS,
): Promise<Uint8Array<ArrayBuffer>> {
  const subtle = getSubtleCrypto()
  if (!subtle) {
    throw new Error('Web Crypto API is unavailable; local PIN lock cannot be verified.')
  }
  const encoded = new TextEncoder().encode(pin)
  const keyMaterial = await subtle.importKey('raw', encoded, { name: 'PBKDF2' }, false, ['deriveBits'])
  const bits = await subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt,
      iterations,
      hash: 'SHA-256',
    },
    keyMaterial,
    DEVICE_LOCK_HASH_BITS,
  )
  return new Uint8Array(bits)
}

export function computeLockoutCooldownMs(failedAttempts: number): number {
  if (failedAttempts < DEVICE_LOCK_LOCKOUT_THRESHOLD) return 0
  const exponent = failedAttempts - DEVICE_LOCK_LOCKOUT_THRESHOLD
  return Math.min(DEVICE_LOCK_BASE_COOLDOWN_MS * (2 ** exponent), DEVICE_LOCK_MAX_COOLDOWN_MS)
}

export function autoLockTimeoutToMs(option: AutoLockTimeoutOption): number | null {
  if (option === 'immediate') return 0
  if (option === 0) return null
  return option * 60_000
}

export function isValidAutoLockTimeout(value: unknown): value is AutoLockTimeoutOption {
  return value === 'immediate' || value === 0 || value === 1 || value === 5 || value === 15 || value === 30
}

export function loadDeviceLockRecord(
  homeserver: string,
  userId: string,
  storage: StorageLike | null = defaultStorage(),
): DeviceLockRecord | null {
  if (!storage || !homeserver || !userId) return null
  try {
    const raw = storage.getItem(deviceLockStorageKey(homeserver, userId))
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<DeviceLockRecord>
    if (
      parsed.version !== 1
      || parsed.kdf !== 'PBKDF2-SHA256'
      || typeof parsed.saltBase64 !== 'string' || !parsed.saltBase64
      || typeof parsed.verifierBase64 !== 'string' || !parsed.verifierBase64
      || typeof parsed.iterations !== 'number' || parsed.iterations < 10_000
      || parsed.accountKey !== deviceLockAccountKey(homeserver, userId)
    ) {
      return null
    }
    return {
      version: 1,
      accountKey: parsed.accountKey,
      userId: typeof parsed.userId === 'string' ? parsed.userId : userId,
      homeserver: typeof parsed.homeserver === 'string' ? parsed.homeserver : homeserver,
      enabled: parsed.enabled !== false,
      kdf: 'PBKDF2-SHA256',
      iterations: parsed.iterations,
      saltBase64: parsed.saltBase64,
      verifierBase64: parsed.verifierBase64,
      autoLockTimeout: isValidAutoLockTimeout(parsed.autoLockTimeout) ? parsed.autoLockTimeout : 15,
      locked: parsed.locked === true,
      lockedAt: typeof parsed.lockedAt === 'number' ? parsed.lockedAt : null,
      failedAttempts: typeof parsed.failedAttempts === 'number' && parsed.failedAttempts >= 0 ? parsed.failedAttempts : 0,
      lockoutUntil: typeof parsed.lockoutUntil === 'number' ? parsed.lockoutUntil : null,
      updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : Date.now(),
    }
  } catch {
    return null
  }
}

export function saveDeviceLockRecord(
  record: DeviceLockRecord,
  storage: StorageLike | null = defaultStorage(),
): void {
  if (!storage) return
  try {
    storage.setItem(deviceLockStorageKey(record.homeserver, record.userId), JSON.stringify(record))
  } catch {
    // Ignore storage quota/access errors.
  }
}

export function clearDeviceLockRecord(
  homeserver: string,
  userId: string,
  storage: StorageLike | null = defaultStorage(),
): void {
  if (!storage || !homeserver || !userId) return
  try {
    storage.removeItem(deviceLockStorageKey(homeserver, userId))
  } catch {
    // Ignore storage cleanup errors.
  }
}

/**
 * Create or replace the account-scoped local device lock verifier.
 * Stores only salt + PBKDF2-SHA256 verifier, never the plaintext PIN/password.
 */
export async function configureDeviceLock(params: {
  homeserver: string
  userId: string
  pin: string
  autoLockTimeout?: AutoLockTimeoutOption
  storage?: StorageLike | null
  iterations?: number
  now?: number
}): Promise<DeviceLockRecord> {
  const validation = validateDeviceLockPin(params.pin)
  if (!validation.valid) {
    throw new Error(validation.error ?? 'Invalid PIN or password.')
  }
  const now = params.now ?? Date.now()
  const iterations = params.iterations ?? DEVICE_LOCK_PBKDF2_ITERATIONS
  const salt = randomSaltBytes()
  const verifier = await deriveDeviceLockVerifier(params.pin, salt, iterations)
  const record: DeviceLockRecord = {
    version: 1,
    accountKey: deviceLockAccountKey(params.homeserver, params.userId),
    userId: params.userId,
    homeserver: params.homeserver,
    enabled: true,
    kdf: 'PBKDF2-SHA256',
    iterations,
    saltBase64: toBase64(salt),
    verifierBase64: toBase64(verifier),
    autoLockTimeout: isValidAutoLockTimeout(params.autoLockTimeout) ? params.autoLockTimeout : 15,
    locked: false,
    lockedAt: null,
    failedAttempts: 0,
    lockoutUntil: null,
    updatedAt: now,
  }
  saveDeviceLockRecord(record, params.storage ?? defaultStorage())
  return record
}

export function setDeviceLockState(params: {
  homeserver: string
  userId: string
  locked: boolean
  storage?: StorageLike | null
  now?: number
}): DeviceLockRecord | null {
  const storage = params.storage ?? defaultStorage()
  const existing = loadDeviceLockRecord(params.homeserver, params.userId, storage)
  if (!existing || !existing.enabled) return null
  const now = params.now ?? Date.now()
  const updated: DeviceLockRecord = {
    ...existing,
    locked: params.locked,
    lockedAt: params.locked ? (existing.locked && existing.lockedAt ? existing.lockedAt : now) : null,
    ...(params.locked ? {} : { failedAttempts: 0, lockoutUntil: null }),
    updatedAt: now,
  }
  saveDeviceLockRecord(updated, storage)
  return updated
}

export function updateDeviceLockTimeout(params: {
  homeserver: string
  userId: string
  autoLockTimeout: AutoLockTimeoutOption
  storage?: StorageLike | null
  now?: number
}): DeviceLockRecord | null {
  const storage = params.storage ?? defaultStorage()
  const existing = loadDeviceLockRecord(params.homeserver, params.userId, storage)
  if (!existing) return null
  const updated: DeviceLockRecord = {
    ...existing,
    autoLockTimeout: params.autoLockTimeout,
    updatedAt: params.now ?? Date.now(),
  }
  saveDeviceLockRecord(updated, storage)
  return updated
}

/**
 * Verify the entered PIN/password against the stored PBKDF2-SHA256 verifier with rate limiting.
 * Never unlocks silently on failure or while rate-limited.
 */
export async function verifyAndUnlockDeviceLock(params: {
  homeserver: string
  userId: string
  pin: string
  storage?: StorageLike | null
  now?: number
}): Promise<UnlockVerificationResult> {
  const storage = params.storage ?? defaultStorage()
  const now = params.now ?? Date.now()
  const record = loadDeviceLockRecord(params.homeserver, params.userId, storage)
  if (!record || !record.enabled) {
    return { ok: false, reason: 'not_configured', detail: 'Local device lock is not configured for this account.' }
  }
  if (record.lockoutUntil && record.lockoutUntil > now) {
    const remainingMs = record.lockoutUntil - now
    const seconds = Math.max(1, Math.ceil(remainingMs / 1000))
    return {
      ok: false,
      reason: 'rate_limited',
      remainingMs,
      failedAttempts: record.failedAttempts,
      detail: `Too many failed attempts. Try again in ${seconds} second${seconds === 1 ? '' : 's'}.`,
    }
  }
  if (!getSubtleCrypto()) {
    return {
      ok: false,
      reason: 'crypto_unavailable',
      detail: 'Web Crypto API is unavailable; cannot verify local PIN safely.',
    }
  }

  let matched = false
  try {
    const salt = fromBase64(record.saltBase64)
    const expected = fromBase64(record.verifierBase64)
    const actual = await deriveDeviceLockVerifier(params.pin, salt, record.iterations)
    matched = constantTimeEqual(actual, expected)
  } catch {
    matched = false
  }

  if (!matched) {
    const failedAttempts = record.failedAttempts + 1
    const cooldownMs = computeLockoutCooldownMs(failedAttempts)
    const lockoutUntil = cooldownMs > 0 ? now + cooldownMs : null
    const updated: DeviceLockRecord = {
      ...record,
      locked: true,
      failedAttempts,
      lockoutUntil,
      updatedAt: now,
    }
    saveDeviceLockRecord(updated, storage)
    if (cooldownMs > 0) {
      const seconds = Math.ceil(cooldownMs / 1000)
      return {
        ok: false,
        reason: 'rate_limited',
        remainingMs: cooldownMs,
        failedAttempts,
        detail: `Incorrect PIN or password. Locked out for ${seconds} seconds.`,
      }
    }
    const left = Math.max(0, DEVICE_LOCK_LOCKOUT_THRESHOLD - failedAttempts)
    return {
      ok: false,
      reason: 'invalid_pin',
      failedAttempts,
      detail: `Incorrect PIN or password. ${left} attempt${left === 1 ? '' : 's'} remaining before temporary cooldown.`,
    }
  }

  const unlocked: DeviceLockRecord = {
    ...record,
    locked: false,
    lockedAt: null,
    failedAttempts: 0,
    lockoutUntil: null,
    updatedAt: now,
  }
  saveDeviceLockRecord(unlocked, storage)
  return { ok: true, record: unlocked }
}

/**
 * Assess whether WebAuthn platform authenticators are potentially available in this browser
 * (informational only; PBKDF2 PIN/password remains the primary universal lock).
 */
export async function isPlatformWebAuthnAvailable(): Promise<boolean> {
  try {
    if (typeof window === 'undefined' || !window.PublicKeyCredential) return false
    if (typeof PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable !== 'function') return false
    return await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable()
  } catch {
    return false
  }
}

export function createDeviceLockChannel(
  onMessage: (message: DeviceLockBroadcastMessage) => void,
): { post: (message: DeviceLockBroadcastMessage) => void; close: () => void } {
  let channel: BroadcastChannel | null = null
  try {
    if (typeof BroadcastChannel === 'function') {
      channel = new BroadcastChannel(DEVICE_LOCK_BROADCAST_CHANNEL)
      channel.onmessage = (event: MessageEvent) => {
        const data = event.data as Partial<DeviceLockBroadcastMessage> | null
        if (!data || typeof data.type !== 'string' || typeof data.accountKey !== 'string' || typeof data.fromTabId !== 'string') {
          return
        }
        onMessage(data as DeviceLockBroadcastMessage)
      }
    }
  } catch {
    channel = null
  }
  return {
    post: (message) => {
      try { channel?.postMessage(message) } catch { /* ignore closed channel */ }
    },
    close: () => {
      try { channel?.close() } catch { /* ignore close error */ }
    },
  }
}
