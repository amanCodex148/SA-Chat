import type { MatrixClient } from 'matrix-js-sdk'
import { CryptoEvent } from 'matrix-js-sdk/lib/crypto-api/CryptoEvent.js'
import {
  ImportRoomKeyStage,
  type CryptoApi,
  type ImportRoomKeyProgressData,
  type KeyBackupInfo,
} from 'matrix-js-sdk/lib/crypto-api/index.js'
import { decodeRecoveryKey } from 'matrix-js-sdk/lib/crypto-api/recovery-key.js'
import {
  addPassphraseToExistingSecretStorage,
  findPassphraseSecretStorageKey,
  getSecretStorageKeyStore,
  inspectSecretStorageState,
  redactRecoveryDiagnostic,
  tryUnlockSecretStorageWithRecoveryKey,
  unlockSecretStorageWithPassphrase,
  unlockSecretStorageWithRecoveryPrompt,
  type MatrixSecretStorageKeyStore,
  type PassphraseMigrationResult,
} from './matrixSecretStorage.ts'

export type BackupSecretState = 'under_default_key' | 'orphaned_old_key' | 'absent'

const X25519_PKCS8_PREFIX = new Uint8Array([
  0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06,
  0x03, 0x2b, 0x65, 0x6e, 0x04, 0x22, 0x04, 0x20,
])

function normalizeBase64Unpadded(value: string): string {
  return value.trim().replace(/-/g, '+').replace(/_/g, '/').replace(/=+$/g, '')
}

function constantTimeStringEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  }
  return diff === 0
}

/**
 * Validate a raw 32-byte X25519 Megolm backup decryption key against `info.auth_data.public_key`
 * BEFORE calling `crypto.storeSessionBackupPrivateKey()`, upholding the `matrix-js-sdk@45.2.0` contract.
 * Never persists unverified key material into Rust Crypto storage.
 */
export async function matchesKeyBackupPublicKey(
  candidatePrivateKey: Uint8Array,
  info: Pick<KeyBackupInfo, 'algorithm' | 'auth_data'>,
): Promise<boolean> {
  if (info.algorithm !== 'm.megolm_backup.v1.curve25519-aes-sha2') return false
  const expectedRaw = (info.auth_data as { public_key?: unknown } | undefined)?.public_key
  if (typeof expectedRaw !== 'string' || !expectedRaw.trim()) return false
  if (candidatePrivateKey.byteLength !== 32) return false
  if (!globalThis.crypto?.subtle) return false

  const pkcs8 = new Uint8Array(48)
  try {
    pkcs8.set(X25519_PKCS8_PREFIX, 0)
    pkcs8.set(candidatePrivateKey, 16)
    const key = await globalThis.crypto.subtle.importKey(
      'pkcs8',
      pkcs8,
      { name: 'X25519' },
      true,
      ['deriveBits'],
    )
    const jwk = await globalThis.crypto.subtle.exportKey('jwk', key)
    if (typeof jwk.x !== 'string' || !jwk.x) return false
    return constantTimeStringEqual(
      normalizeBase64Unpadded(jwk.x),
      normalizeBase64Unpadded(expectedRaw),
    )
  } catch {
    return false
  } finally {
    pkcs8.fill(0)
  }
}

export type KeyBackupState =
  | 'not_configured'
  | 'setting_up'
  | 'uploading_keys'
  | 'enabled_verified'
  | 'key_unavailable'
  | 'untrusted'
  | 'sync_error'

export type KeyBackupSnapshot = {
  state: KeyBackupState
  version: string | null
  trusted: boolean | null
  matchesDecryptionKey: boolean
  autoBackupEnabled: boolean
  serverSessionCount: number | null
  localSessionCount: number | null
  remainingToUpload: number | null
  secretStorageReady: boolean
  secretStorageUnlocked?: boolean
  backupSecretStored: boolean
  backupSecretState?: BackupSecretState
  backupSecretKeyIds?: string[]
  defaultSecretStorageKeyId?: string | null
  passphraseConfigured: boolean
  lastSyncedAt: number | null
  lastRecoveredAt?: number | null
  error?: string
  diagnostic?: string
}

export type RecoveryProgressStage =
  | 'idle'
  | 'checking'
  | 'validating'
  | 'unlocking'
  | 'downloading'
  | 'restoring'
  | 'finalizing'
  | 'done'
  | 'error'

export type RecoveryProgress = {
  active: boolean
  stage: RecoveryProgressStage
  method?: 'recovery_key' | 'passphrase'
  totalKeys?: number
  importedKeys?: number
  failedKeys?: number
  decryptedRoomsCount?: number
  undecryptedEventsCount?: number
  failedDecryptionRoomsCount?: number
  completedAt?: number
  message?: string
  error?: string
  diagnostic?: string
}

export type BackupSetupResult = {
  snapshot: KeyBackupSnapshot
  uploadedVerified: boolean
  version: string
  serverSessionCount: number
}

const DEFAULT_UPLOAD_WAIT_TIMEOUT_MS = 25_000
const DEFAULT_UPLOAD_POLL_MS = 800

function safeErrorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback
}

export { redactRecoveryDiagnostic }

function mapRecoveryError(error: unknown, fallback = 'Could not restore encrypted room keys.'): {
  message: string
  diagnostic?: string
} {
  const raw = safeErrorMessage(error, fallback)
  const sanitizedRaw = redactRecoveryDiagnostic(raw)
  const diagnostic = error instanceof Error
    ? redactRecoveryDiagnostic(`${error.name || 'Error'}: ${raw}`)
    : sanitizedRaw

  if (/loadSessionBackupPrivateKeyFromSecretStorage|missing decryption key in secret storage/i.test(raw)) {
    return {
      message: 'Backup decryption key is missing from Secret Storage. Import your backup recovery key directly or verify from another trusted device.',
      diagnostic,
    }
  }
  if (/Invalid Matrix recovery key|Invalid recovery key|decodeRecoveryKey/i.test(raw)) {
    return {
      message: 'Recovery key is invalid. Check that you entered the complete Matrix recovery key.',
      diagnostic,
    }
  }
  if (/passphrase.*(does not match|incorrect)|incorrect.*passphrase/i.test(raw) || (/does not match/i.test(raw) && /passphrase/i.test(raw))) {
    return {
      message: 'Recovery passphrase is incorrect.',
      diagnostic,
    }
  }
  if (/does not match/i.test(raw)) {
    return {
      message: 'Recovery key does not match this account’s Secret Storage or server key backup.',
      diagnostic,
    }
  }
  if (/Secret Storage is locked/i.test(raw)) {
    return {
      message: 'Secret Storage is locked. Enter your recovery key or recovery passphrase to unlock it.',
      diagnostic,
    }
  }
  if (/not signed by a trusted|not trusted|verification failed/i.test(raw)) {
    return {
      message: 'Backup verification failed: the server backup is not signed by a trusted cross-signing identity.',
      diagnostic,
    }
  }
  if (/No encrypted message-key backup|No backup/i.test(raw)) {
    return {
      message: 'Existing server backup is unavailable on the homeserver.',
      diagnostic,
    }
  }
  if (/network|failed to fetch|fetch|timeout|ECONNREFUSED|ENOTFOUND/i.test(raw)) {
    return {
      message: 'Network connection interrupted while contacting the homeserver. Check your connection and try again.',
      diagnostic,
    }
  }
  if (/abort|cancel|interrupted/i.test(raw)) {
    return {
      message: 'Recovery was interrupted before completion. You can safely retry.',
      diagnostic,
    }
  }
  return { message: sanitizedRaw || fallback, diagnostic }
}

function backupStatusMessage(state: KeyBackupState): string {
  switch (state) {
    case 'not_configured':
      return 'No server-side encrypted key backup is set up for this account yet.'
    case 'setting_up':
      return 'Setting up encrypted key backup and storing its decryption key in Secret Storage…'
    case 'uploading_keys':
      return 'Uploading room encryption keys to your encrypted server backup…'
    case 'enabled_verified':
      return 'Encrypted key backup is enabled, trusted, and synchronized.'
    case 'key_unavailable':
      return 'A trusted backup exists on the homeserver, but this device does not have the backup decryption key unlocked yet.'
    case 'untrusted':
      return 'A key backup exists on the homeserver, but it is not trusted by your verified cross-signing identity.'
    case 'sync_error':
      return 'Could not synchronize encrypted key backup with the homeserver.'
  }
}

export function describeKeyBackupState(state: KeyBackupState, snapshot?: KeyBackupSnapshot | null): string {
  if ((state === 'key_unavailable' || state === 'untrusted') && snapshot) {
    if (snapshot.backupSecretState === 'orphaned_old_key') {
      const versionLabel = snapshot.version ? ` v${snapshot.version}` : ''
      if (state === 'untrusted') {
        return `Encrypted message backup${versionLabel} is present on the homeserver (not yet trusted on this device), and its decryption secret is encrypted under a non-default (previous) Secret Storage key. Recover it using that previous recovery key or another trusted device; backup decryptability is not yet verified.`
      }
      return `Encrypted message backup${versionLabel} is present on the homeserver, and its decryption secret is encrypted under a non-default (previous) Secret Storage key. Recover it using that previous recovery key or another trusted device.`
    }
    if (state === 'key_unavailable') {
      if (!snapshot.backupSecretStored) {
        return `Server key backup${snapshot.version ? ` v${snapshot.version}` : ''} exists, but its decryption key (m.megolm_backup.v1) is missing from Secret Storage. Import your backup recovery key or verify from another trusted device.`
      }
      return `Server key backup${snapshot.version ? ` v${snapshot.version}` : ''} is available, and Secret Storage is locked. Enter your recovery key or encryption recovery passphrase to unlock and restore it.`
    }
  }
  return backupStatusMessage(state)
}

export function labelForKeyBackupState(state: KeyBackupState): string {
  switch (state) {
    case 'not_configured':
      return 'Not configured'
    case 'setting_up':
      return 'Setting up'
    case 'uploading_keys':
      return 'Uploading keys'
    case 'enabled_verified':
      return 'Enabled and verified'
    case 'key_unavailable':
      return 'Backup key unavailable'
    case 'untrusted':
      return 'Backup untrusted'
    case 'sync_error':
      return 'Synchronization error'
  }
}

/**
 * Coordinates automatic backup checking, verified historical key upload, and recovery-key
 * / passphrase restoration using matrix-js-sdk@45.2.0 CryptoApi + SecretStorage.
 */
export class MatrixKeyBackupService {
  private readonly client: MatrixClient
  private readonly userId: string
  private readonly keyStore: MatrixSecretStorageKeyStore
  private readonly onBackupSnapshot?: (snapshot: KeyBackupSnapshot) => void
  private readonly onRecoveryProgress?: (progress: RecoveryProgress) => void
  private readonly uploadWaitTimeoutMs: number
  private readonly uploadPollIntervalMs: number
  private statusGeneration = 0

  private snapshot: KeyBackupSnapshot = {
    state: 'not_configured',
    version: null,
    trusted: null,
    matchesDecryptionKey: false,
    autoBackupEnabled: false,
    serverSessionCount: null,
    localSessionCount: null,
    remainingToUpload: null,
    secretStorageReady: false,
    backupSecretStored: false,
    passphraseConfigured: false,
    lastSyncedAt: null,
  }
  private recoveryProgress: RecoveryProgress = { active: false, stage: 'idle' }
  private attached = false
  private disposed = false
  private inFlightSetup: Promise<BackupSetupResult> | null = null
  private inFlightRestore: Promise<RecoveryProgress> | null = null

  constructor(
    client: MatrixClient,
    userId: string,
    options: {
      keyStore?: MatrixSecretStorageKeyStore
      onBackupSnapshot?: (snapshot: KeyBackupSnapshot) => void
      onRecoveryProgress?: (progress: RecoveryProgress) => void
      uploadWaitTimeoutMs?: number
      uploadPollIntervalMs?: number
    } = {},
  ) {
    this.client = client
    this.userId = userId
    const resolvedStore = options.keyStore ?? getSecretStorageKeyStore(client)
    if (!resolvedStore) {
      throw new Error('Secret Storage key store is unavailable for this Matrix session.')
    }
    this.keyStore = resolvedStore
    this.onBackupSnapshot = options.onBackupSnapshot
    this.onRecoveryProgress = options.onRecoveryProgress
    this.uploadWaitTimeoutMs = options.uploadWaitTimeoutMs ?? DEFAULT_UPLOAD_WAIT_TIMEOUT_MS
    this.uploadPollIntervalMs = options.uploadPollIntervalMs ?? DEFAULT_UPLOAD_POLL_MS
  }

  private readonly handleBackupStatus = (enabled: boolean) => {
    if (this.disposed) return
    this.snapshot = {
      ...this.snapshot,
      autoBackupEnabled: enabled,
      ...(enabled ? { error: undefined } : {}),
    }
    this.emitBackupSnapshot()
    void this.refreshStatus()
  }

  private readonly handleBackupRemaining = (remaining: number) => {
    if (this.disposed) return
    const nextState: KeyBackupState = remaining > 0
      ? 'uploading_keys'
      : this.snapshot.trusted && this.snapshot.matchesDecryptionKey
        ? 'enabled_verified'
        : this.snapshot.state
    this.snapshot = {
      ...this.snapshot,
      remainingToUpload: remaining,
      state: nextState,
      ...(remaining === 0 && this.snapshot.trusted && this.snapshot.matchesDecryptionKey
        ? { lastSyncedAt: Date.now(), error: undefined }
        : {}),
    }
    this.emitBackupSnapshot()
    if (remaining === 0) {
      void this.refreshStatus({ forceServerCheck: true })
    }
  }

  private readonly handleBackupFailed = (errCode: string) => {
    if (this.disposed) return
    this.snapshot = {
      ...this.snapshot,
      state: 'sync_error',
      error: `Key backup synchronization error (${errCode || 'upload failed'}).`,
    }
    this.emitBackupSnapshot()
  }

  private readonly handleBackupKeyCached = () => {
    if (this.disposed) return
    void this.refreshStatus({ forceServerCheck: true })
  }

  start(): void {
    if (this.disposed || this.attached) return
    this.attached = true
    this.client.on(CryptoEvent.KeyBackupStatus, this.handleBackupStatus)
    this.client.on(CryptoEvent.KeyBackupSessionsRemaining, this.handleBackupRemaining)
    this.client.on(CryptoEvent.KeyBackupFailed, this.handleBackupFailed)
    this.client.on(CryptoEvent.KeyBackupDecryptionKeyCached, this.handleBackupKeyCached)
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    if (this.attached) {
      this.client.removeListener(CryptoEvent.KeyBackupStatus, this.handleBackupStatus)
      this.client.removeListener(CryptoEvent.KeyBackupSessionsRemaining, this.handleBackupRemaining)
      this.client.removeListener(CryptoEvent.KeyBackupFailed, this.handleBackupFailed)
      this.client.removeListener(CryptoEvent.KeyBackupDecryptionKeyCached, this.handleBackupKeyCached)
      this.attached = false
    }
  }

  getBackupSnapshot(): KeyBackupSnapshot {
    return this.snapshot
  }

  getRecoveryProgress(): RecoveryProgress {
    return this.recoveryProgress
  }

  private requireCrypto(): CryptoApi {
    const crypto = this.client.getCrypto()
    if (!crypto) throw new Error('Rust Crypto is not initialized for this Matrix session.')
    return crypto
  }

  private emitBackupSnapshot(): void {
    if (!this.disposed) {
      this.onBackupSnapshot?.({ ...this.snapshot })
    }
  }

  private updateRecovery(next: RecoveryProgress): void {
    this.recoveryProgress = next
    if (!this.disposed) {
      this.onRecoveryProgress?.({ ...next })
    }
  }

  private async countLocalRoomKeys(crypto: CryptoApi): Promise<number | null> {
    if (typeof crypto.exportRoomKeys !== 'function') return null
    try {
      const exported = await crypto.exportRoomKeys()
      return Array.isArray(exported) ? exported.length : null
    } catch {
      return null
    }
  }

  async refreshStatus(options: { forceServerCheck?: boolean; silentCacheUnlock?: boolean } = {}): Promise<KeyBackupSnapshot> {
    const generation = ++this.statusGeneration
    const crypto = this.client.getCrypto()
    if (!crypto) {
      this.snapshot = {
        ...this.snapshot,
        state: 'not_configured',
        error: 'Encryption store is not ready.',
      }
      this.emitBackupSnapshot()
      return this.snapshot
    }

    try {
      let backupInfo: KeyBackupInfo | null = null
      let trusted: boolean | null = null
      let matchesDecryptionKey = false

      if (options.forceServerCheck && typeof crypto.checkKeyBackupAndEnable === 'function') {
        const checked = await crypto.checkKeyBackupAndEnable()
        if (checked) {
          backupInfo = checked.backupInfo
          trusted = checked.trustInfo.trusted
          matchesDecryptionKey = checked.trustInfo.matchesDecryptionKey
        }
      } else {
        backupInfo = await crypto.getKeyBackupInfo()
        if (backupInfo) {
          const trust = await crypto.isKeyBackupTrusted(backupInfo)
          trusted = trust.trusted
          matchesDecryptionKey = trust.matchesDecryptionKey
        }
      }

      if (
        options.silentCacheUnlock
        && backupInfo
        && trusted
        && !matchesDecryptionKey
        && this.keyStore.hasCachedKey()
        && typeof crypto.loadSessionBackupPrivateKeyFromSecretStorage === 'function'
      ) {
        try {
          await crypto.loadSessionBackupPrivateKeyFromSecretStorage()
          const rechecked = typeof crypto.checkKeyBackupAndEnable === 'function'
            ? await crypto.checkKeyBackupAndEnable()
            : null
          if (rechecked) {
            backupInfo = rechecked.backupInfo
            trusted = rechecked.trustInfo.trusted
            matchesDecryptionKey = rechecked.trustInfo.matchesDecryptionKey
          }
        } catch {
          // Do not fail status refresh or prompt user during passive startup check.
        }
      }

      const [activeVersion, secretStorageReady, backupSecretStoredMap, passphraseKey, localCount, storedPrivateKey, ssssInspection] = await Promise.all([
        crypto.getActiveSessionBackupVersion().catch(() => null),
        crypto.isSecretStorageReady().catch(() => false),
        this.client.secretStorage.isStored('m.megolm_backup.v1').catch(() => null),
        findPassphraseSecretStorageKey(this.client).catch(() => null),
        this.countLocalRoomKeys(crypto),
        typeof crypto.getSessionBackupPrivateKey === 'function'
          ? crypto.getSessionBackupPrivateKey().catch(() => null)
          : Promise.resolve(null),
        inspectSecretStorageState(this.client).catch(() => null),
      ])

      const defaultKeyId = ssssInspection?.defaultKeyId ?? null
      const backupSecretKeyIds = backupSecretStoredMap ? Object.keys(backupSecretStoredMap) : []
      const hasBackupSecretUnderDefault = Boolean(defaultKeyId && backupSecretKeyIds.includes(defaultKeyId))
      const backupSecretState: BackupSecretState = hasBackupSecretUnderDefault
        ? 'under_default_key'
        : backupSecretKeyIds.length > 0
          ? (defaultKeyId ? 'orphaned_old_key' : 'under_default_key')
          : 'absent'

      const hasKeyLocally = matchesDecryptionKey || Boolean(storedPrivateKey && trusted)
      let state: KeyBackupState
      if (!backupInfo) {
        state = 'not_configured'
      } else if (!trusted) {
        state = 'untrusted'
      } else if (this.snapshot.remainingToUpload !== null && this.snapshot.remainingToUpload > 0) {
        state = 'uploading_keys'
      } else if (hasKeyLocally) {
        state = 'enabled_verified'
      } else {
        state = 'key_unavailable'
      }

      const serverCount = typeof backupInfo?.count === 'number' ? backupInfo.count : null
      const syncedNow = state === 'enabled_verified'
        && (this.snapshot.remainingToUpload === 0 || this.snapshot.remainingToUpload === null || (serverCount !== null && serverCount > 0))
        ? (this.snapshot.lastSyncedAt ?? Date.now())
        : this.snapshot.lastSyncedAt

      if (generation !== this.statusGeneration || this.disposed) {
        return this.snapshot
      }
      this.snapshot = {
        state,
        version: backupInfo?.version ?? null,
        trusted,
        matchesDecryptionKey: hasKeyLocally,
        autoBackupEnabled: Boolean(activeVersion),
        serverSessionCount: serverCount,
        localSessionCount: localCount,
        remainingToUpload: this.snapshot.remainingToUpload,
        secretStorageReady,
        secretStorageUnlocked: this.keyStore.hasCachedKey(),
        backupSecretStored: backupSecretState === 'under_default_key',
        backupSecretState,
        backupSecretKeyIds,
        defaultSecretStorageKeyId: defaultKeyId,
        passphraseConfigured: Boolean(passphraseKey),
        lastSyncedAt: syncedNow,
        lastRecoveredAt: this.snapshot.lastRecoveredAt ?? null,
      }
      this.emitBackupSnapshot()
      return this.snapshot
    } catch (error) {
      if (generation !== this.statusGeneration || this.disposed) {
        return this.snapshot
      }
      const mapped = mapRecoveryError(error, 'Could not inspect server key backup status.')
      this.snapshot = {
        ...this.snapshot,
        state: 'sync_error',
        error: mapped.message,
        diagnostic: mapped.diagnostic,
      }
      this.emitBackupSnapshot()
      return this.snapshot
    }
  }

  /**
   * Startup and reconnect inspection:
   * - Reuses existing cached backup key and trusted backup without prompting.
   * - Never calls `resetKeyBackup()` automatically or replaces existing backups.
   */
  async checkOnStartupOrReconnect(): Promise<KeyBackupSnapshot> {
    return await this.refreshStatus({ forceServerCheck: true, silentCacheUnlock: true })
  }

  /**
   * Enable or set up server-side key backup on this device and verify historical room keys upload.
   * Rejects if an existing untrusted backup would need replacement (never calls `resetKeyBackup()`
   * when any server backup already exists).
   */
  async setupAndUploadHistoricalBackup(options: {
    unlockCredential?: { recoveryKey?: string; passphrase?: string }
  } = {}): Promise<BackupSetupResult> {
    if (this.inFlightSetup) return await this.inFlightSetup

    const run = async (): Promise<BackupSetupResult> => {
      this.statusGeneration += 1
      const crypto = this.requireCrypto()
      this.snapshot = { ...this.snapshot, state: 'setting_up', error: undefined, diagnostic: undefined }
      this.emitBackupSnapshot()

      try {
        if (options.unlockCredential?.recoveryKey) {
          await this.keyStore.validateAndCacheRecoveryKey(this.client, options.unlockCredential.recoveryKey)
        } else if (options.unlockCredential?.passphrase) {
          await unlockSecretStorageWithPassphrase(this.client, this.keyStore, options.unlockCredential.passphrase)
        }

        const existingInfo = await crypto.getKeyBackupInfo()
        if (!existingInfo) {
          const secretStorageReady = await crypto.isSecretStorageReady().catch(() => false)
          const defaultKey = await this.client.secretStorage.getKey().catch(() => null)
          if (!secretStorageReady && !defaultKey) {
            throw new Error('Set up Cross-Signing & Secret Storage first so your backup decryption key can be protected safely.')
          }
          await crypto.resetKeyBackup()
        } else {
          const trust = await crypto.isKeyBackupTrusted(existingInfo)
          if (!trust.trusted) {
            this.snapshot = {
              ...this.snapshot,
              state: 'untrusted',
              version: existingInfo.version,
              trusted: false,
              error: 'The existing server key backup is not trusted by your verified cross-signing identity.',
            }
            this.emitBackupSnapshot()
            throw new Error('The existing server key backup is not trusted by your verified identity. Verify this device or audit trusted devices first; SA Chat will not replace the existing backup automatically.')
          }
          if (!trust.matchesDecryptionKey) {
            const storedSecret = await this.client.secretStorage.isStored('m.megolm_backup.v1').catch(() => null)
            if (!storedSecret || Object.keys(storedSecret).length === 0) {
              throw new Error(
                `Backup decryption key (m.megolm_backup.v1) is missing from Secret Storage for backup v${existingInfo.version}. Import your backup recovery key directly or verify from another trusted device.`,
              )
            }
            if (!this.keyStore.hasCachedKey()) {
              throw new Error('Secret Storage is locked. Enter your recovery key or recovery passphrase to unlock backup.')
            }
            await crypto.loadSessionBackupPrivateKeyFromSecretStorage()
          }
        }

        const checked = await crypto.checkKeyBackupAndEnable()
        if (!checked?.backupInfo?.version || !checked.trustInfo.trusted) {
          throw new Error('Key backup could not be verified after setup.')
        }

        const localBefore = await this.countLocalRoomKeys(crypto)
        this.statusGeneration += 1
        this.snapshot = {
          ...this.snapshot,
          state: localBefore && localBefore > 0 ? 'uploading_keys' : 'enabled_verified',
          version: checked.backupInfo.version,
          trusted: true,
          matchesDecryptionKey: checked.trustInfo.matchesDecryptionKey,
          localSessionCount: localBefore,
          serverSessionCount: checked.backupInfo.count,
        }
        this.emitBackupSnapshot()

        const deadline = Date.now() + this.uploadWaitTimeoutMs
        let latestSnapshot = await this.refreshStatus({ forceServerCheck: true })
        while (
          !this.disposed
          && (latestSnapshot.localSessionCount ?? 0) > 0
          && Date.now() < deadline
        ) {
          const remainingDone = latestSnapshot.remainingToUpload === 0
          const countCovered = (latestSnapshot.serverSessionCount ?? 0) >= (latestSnapshot.localSessionCount ?? 0)
          if (remainingDone && (latestSnapshot.serverSessionCount ?? 0) > 0) break
          if (countCovered) break
          await new Promise((resolve) => setTimeout(resolve, this.uploadPollIntervalMs))
          latestSnapshot = await this.refreshStatus({ forceServerCheck: true })
        }

        latestSnapshot = {
          ...latestSnapshot,
          lastSyncedAt: latestSnapshot.state === 'enabled_verified' ? Date.now() : latestSnapshot.lastSyncedAt,
        }
        this.snapshot = latestSnapshot
        this.emitBackupSnapshot()

        const serverCount = latestSnapshot.serverSessionCount ?? 0
        const localCount = latestSnapshot.localSessionCount ?? 0
        const uploadedVerified = Boolean(
          latestSnapshot.version
          && latestSnapshot.trusted
          && latestSnapshot.matchesDecryptionKey
          && (localCount === 0 || serverCount > 0),
        )

        if (!uploadedVerified && localCount > 0) {
          throw new Error('Backup version was created, but local historical room keys have not finished uploading yet. Keep this tab open and check backup status again.')
        }

        return {
          snapshot: latestSnapshot,
          uploadedVerified,
          version: latestSnapshot.version ?? checked.backupInfo.version,
          serverSessionCount: serverCount,
        }
      } catch (error) {
        const mapped = mapRecoveryError(error, 'Could not complete encrypted key backup setup.')
        const refreshed = await this.refreshStatus({ forceServerCheck: true }).catch(() => null)
        if (!refreshed || refreshed.state === 'setting_up') {
          this.snapshot = {
            ...this.snapshot,
            state: 'sync_error',
            error: mapped.message,
            diagnostic: mapped.diagnostic,
          }
          this.emitBackupSnapshot()
        } else {
          this.snapshot = {
            ...refreshed,
            error: mapped.message,
            diagnostic: mapped.diagnostic,
          }
          this.emitBackupSnapshot()
        }
        throw new Error(mapped.message)
      }
    }

    this.inFlightSetup = run().finally(() => {
      this.inFlightSetup = null
    })
    return await this.inFlightSetup
  }

  /**
   * Safely unlock Secret Storage with the existing recovery key, restore cross-signing if needed,
   * verify backup trust, load backup private key, restore backed-up room keys, and decrypt rooms.
   */
  async restoreWithRecoveryKey(encodedKey: string): Promise<RecoveryProgress> {
    const trimmed = encodedKey.trim()
    if (!trimmed) {
      throw new Error('Enter your Matrix recovery key.')
    }
    return await this.runRestore('recovery_key', async (crypto, info) => {
      let decoded: Uint8Array<ArrayBuffer>
      try {
        decoded = decodeRecoveryKey(trimmed)
      } catch {
        throw new Error('Invalid Matrix recovery key format.')
      }
      try {
        const matchedSecretStorage = await tryUnlockSecretStorageWithRecoveryKey(this.client, this.keyStore, trimmed)
        if (matchedSecretStorage) {
          await this.restoreCrossSigningIfStoredAndMissing(crypto).catch(() => undefined)
          const secretValue = await this.client.secretStorage.get('m.megolm_backup.v1').catch(() => null)
          if (typeof secretValue === 'string' && secretValue.length > 0) {
            await crypto.loadSessionBackupPrivateKeyFromSecretStorage()
            const trust = await crypto.isKeyBackupTrusted(info)
            if (!trust.matchesDecryptionKey) {
              throw new Error(
                `Secret Storage unlocked, but the stored backup key does not match active backup v${info.version}. Import the matching backup decryption key or verify from another trusted device.`,
              )
            }
            return
          }
          // Secret Storage unlocked, but m.megolm_backup.v1 is either encrypted under an orphaned
          // previous key ID or genuinely absent. Validate against the server backup's public key
          // BEFORE calling storeSessionBackupPrivateKey() (P0-2) so invalid keys are never persisted.
          if (typeof crypto.storeSessionBackupPrivateKey === 'function') {
            const directBackupMatch = await matchesKeyBackupPublicKey(decoded, info)
            if (directBackupMatch) {
              await crypto.storeSessionBackupPrivateKey(decoded, info.version)
              const trust = await crypto.isKeyBackupTrusted(info)
              if (trust.matchesDecryptionKey) {
                await this.healBackupSecretInStorage(decoded)
                return
              }
            }
          }
          const inspection = await inspectSecretStorageState(this.client).catch(() => null)
          const backupKeyIds = inspection?.secretKeyIds['m.megolm_backup.v1'] ?? []
          const isOrphaned = Boolean(
            inspection?.defaultKeyId
            && backupKeyIds.length > 0
            && !backupKeyIds.includes(inspection.defaultKeyId),
          )
          if (isOrphaned) {
            throw new Error(
              `Backup v${info.version} secret is encrypted under a non-default (previous) Secret Storage key; decryptability is not yet verified. Use the previous key or a trusted device.`,
            )
          }
          // Do NOT treat Secret Storage key bytes as Megolm backup decryption key bytes.
          throw new Error(
            `Secret Storage unlocked, but backup v${info.version} decryption key (m.megolm_backup.v1) is missing from Secret Storage. Import the backup recovery key directly or verify from another trusted device.`,
          )
        }

        // Key did not match Secret Storage: validate against the server backup's public key
        // BEFORE calling storeSessionBackupPrivateKey() so invalid keys are never persisted.
        const matchesBackup = await matchesKeyBackupPublicKey(decoded, info)
        if (!matchesBackup) {
          throw new Error('That recovery key does not match this account’s Secret Storage or server key backup.')
        }
        if (typeof crypto.storeSessionBackupPrivateKey !== 'function') {
          throw new Error('This device does not support importing a direct backup decryption key.')
        }
        await crypto.storeSessionBackupPrivateKey(decoded, info.version)
        const trust = await crypto.isKeyBackupTrusted(info)
        if (!trust.matchesDecryptionKey) {
          throw new Error('That recovery key does not match this account’s Secret Storage or server key backup.')
        }
        if (this.keyStore.hasCachedKey()) {
          await this.healBackupSecretInStorage(decoded)
        }
      } finally {
        decoded.fill(0)
      }
    })
  }

  private async healBackupSecretInStorage(rawBackupKey: Uint8Array): Promise<void> {
    if (typeof this.client.secretStorage?.store !== 'function') return
    try {
      const inspection = await inspectSecretStorageState(this.client).catch(() => null)
      const defaultKeyId = inspection?.defaultKeyId ?? null
      // Only repair m.megolm_backup.v1 when live Secret Storage inspection succeeded,
      // the exact active default key is cached, no PBKDF2 passphrase key ID exists,
      // and no existing entry under another Secret Storage key ID would be overwritten.
      if (!inspection || !defaultKeyId || !this.keyStore.hasCachedKey(defaultKeyId)) return
      if (inspection.activePassphraseKeyIds.length > 0) return
      const existingBackupKeyIds = inspection.secretKeyIds['m.megolm_backup.v1'] ?? []
      if (existingBackupKeyIds.some((keyId) => keyId !== defaultKeyId)) return
      let bin = ''
      for (let i = 0; i < rawBackupKey.length; i += 1) {
        bin += String.fromCharCode(rawBackupKey[i]!)
      }
      await this.client.secretStorage.store('m.megolm_backup.v1', btoa(bin), [defaultKeyId])
    } catch {
      // Best-effort Secret Storage repair; backup decryption already succeeded locally.
    }
  }

  /**
   * Unlock Secret Storage using a PBKDF2-derived passphrase key from server key metadata,
   * verify backup trust, and restore backed-up room keys into Rust Crypto.
   */
  async restoreWithPassphrase(passphrase: string): Promise<RecoveryProgress> {
    if (!passphrase) {
      throw new Error('Enter your encryption recovery passphrase.')
    }
    return await this.runRestore('passphrase', async (crypto, info) => {
      const passphraseKey = await findPassphraseSecretStorageKey(this.client).catch(() => null)
      if (passphraseKey) {
        await unlockSecretStorageWithPassphrase(this.client, this.keyStore, passphrase)
        await this.restoreCrossSigningIfStoredAndMissing(crypto).catch(() => undefined)
        const secretValue = await this.client.secretStorage.get('m.megolm_backup.v1').catch(() => null)
        if (typeof secretValue === 'string' && secretValue.length > 0) {
          await crypto.loadSessionBackupPrivateKeyFromSecretStorage()
          return
        }
        const authData = info.auth_data as { private_key_salt?: unknown } | undefined
        if (authData?.private_key_salt && typeof crypto.restoreKeyBackupWithPassphrase === 'function') {
          await crypto.restoreKeyBackupWithPassphrase(passphrase)
          return
        }
        throw new Error(
          `Your recovery passphrase unlocked Secret Storage, but backup v${info.version} decryption key (m.megolm_backup.v1) is missing from Secret Storage. Import the backup recovery key or verify from another trusted device.`,
        )
      }

      const authData = info.auth_data as { private_key_salt?: unknown } | undefined
      if (authData?.private_key_salt && typeof crypto.restoreKeyBackupWithPassphrase === 'function') {
        await crypto.restoreKeyBackupWithPassphrase(passphrase)
        return
      }
      await unlockSecretStorageWithPassphrase(this.client, this.keyStore, passphrase)
    })
  }

  private inFlightPassphraseMigration: Promise<PassphraseMigrationResult> | null = null

  async addRecoveryPassphraseToAccount(
    existingRecoveryKey: string,
    newPassphrase: string,
  ): Promise<PassphraseMigrationResult> {
    if (this.inFlightPassphraseMigration) {
      throw new Error('A recovery passphrase update is already in progress.')
    }
    const run = (async () => {
      const result = await addPassphraseToExistingSecretStorage(
        this.client,
        this.keyStore,
        existingRecoveryKey,
        newPassphrase,
      )
      await this.refreshStatus({ forceServerCheck: true })
      return result
    })().finally(() => {
      if (this.inFlightPassphraseMigration === run) {
        this.inFlightPassphraseMigration = null
      }
    })
    this.inFlightPassphraseMigration = run
    return await run
  }

  private async restoreCrossSigningIfStoredAndMissing(crypto: CryptoApi): Promise<void> {
    const csStatus = await crypto.getCrossSigningStatus()
    const hasAllLocal = Object.values(csStatus.privateKeysCachedLocally).every(Boolean)
    if (!hasAllLocal && csStatus.privateKeysInSecretStorage) {
      // Ensure the user's public cross-signing identity is fetched before importing private keys
      // on a freshly logged-in device whose initial /keys/query may still be in flight.
      await crypto.getUserDeviceInfo([this.userId], true).catch(() => undefined)
      await crypto.bootstrapCrossSigning({})
      await crypto.getUserDeviceInfo([this.userId], true).catch(() => undefined)
    }
  }

  private async runRestore(
    method: 'recovery_key' | 'passphrase',
    unlockFn: (crypto: CryptoApi, info: KeyBackupInfo) => Promise<void>,
  ): Promise<RecoveryProgress> {
    if (this.inFlightRestore) return await this.inFlightRestore

    const execute = async (): Promise<RecoveryProgress> => {
      const crypto = this.requireCrypto()
      try {
        this.updateRecovery({
          active: true,
          method,
          stage: 'checking',
          message: 'Checking homeserver key backup…',
        })
        const initialInfo = await crypto.getKeyBackupInfo()
        if (!initialInfo?.version) {
          throw new Error('No encrypted message-key backup is available for this account. Restore keys from a device that already has them, or set up backup on that device first.')
        }

        this.updateRecovery({
          active: true,
          method,
          stage: 'validating',
          message: 'Validating your recovery credentials…',
        })
        await unlockFn(crypto, initialInfo)

        this.updateRecovery({
          active: true,
          method,
          stage: 'unlocking',
          message: 'Verifying backup trust and unlocking backup key…',
        })
        const checked = typeof crypto.checkKeyBackupAndEnable === 'function'
          ? await crypto.checkKeyBackupAndEnable()
          : null
        const info = checked?.backupInfo ?? await crypto.getKeyBackupInfo()
        if (!info?.version) {
          throw new Error('No encrypted message-key backup is available on the homeserver.')
        }
        if (info.version !== initialInfo.version) {
          throw new Error(`The homeserver key backup version changed during recovery (from v${initialInfo.version} to v${info.version}). Refresh backup status and retry.`)
        }
        const trust = checked?.trustInfo ?? await crypto.isKeyBackupTrusted(info)
        if (!trust.trusted) {
          throw new Error('This homeserver key backup is not signed by a trusted device or cross-signing identity. SA Chat will not restore an untrusted backup.')
        }

        if (!trust.matchesDecryptionKey) {
          const secretValue = this.keyStore.hasCachedKey()
            ? await this.client.secretStorage.get('m.megolm_backup.v1').catch(() => null)
            : null
          if (typeof secretValue === 'string' && secretValue.length > 0) {
            await crypto.loadSessionBackupPrivateKeyFromSecretStorage()
          } else {
            throw new Error(
              `Backup v${info.version} decryption key (m.megolm_backup.v1) is missing from Secret Storage. Import your backup recovery key directly or verify from another trusted device.`,
            )
          }
        }
        const verifiedAfterLoad = await crypto.isKeyBackupTrusted(info)
        if (!verifiedAfterLoad.trusted || !verifiedAfterLoad.matchesDecryptionKey) {
          throw new Error('The unlocked backup key could not be verified against the trusted server backup.')
        }

        this.updateRecovery({
          active: true,
          method,
          stage: 'downloading',
          message: 'Downloading encrypted room keys from backup…',
        })
        const restoreResult = await crypto.restoreKeyBackup({
          progressCallback: (progress: ImportRoomKeyProgressData) => {
            if (progress.stage === ImportRoomKeyStage.Fetch) {
              this.updateRecovery({
                active: true,
                method,
                stage: 'downloading',
                message: 'Fetching encrypted room keys…',
              })
            } else {
              this.updateRecovery({
                active: true,
                method,
                stage: 'restoring',
                totalKeys: progress.total,
                importedKeys: progress.successes,
                failedKeys: progress.failures,
                message: `Restoring encrypted room keys (${progress.successes}/${progress.total})…`,
              })
            }
          },
        })

        this.updateRecovery({
          active: true,
          method,
          stage: 'finalizing',
          totalKeys: restoreResult.total,
          importedKeys: restoreResult.imported,
          failedKeys: Math.max(0, restoreResult.total - restoreResult.imported),
          message: 'Decrypting rooms and finalizing encryption readiness…',
        })

        const rooms = typeof this.client.getRooms === 'function' ? this.client.getRooms() : []
        let decryptedRoomsCount = 0
        let undecryptedEventsCount = 0
        let failedDecryptionRoomsCount = 0
        await Promise.all(rooms.map(async (room) => {
          try {
            await room.decryptAllEvents()
            const timelineEvents = typeof room.getLiveTimeline === 'function'
              ? room.getLiveTimeline().getEvents()
              : []
            let roomUndecrypted = 0
            for (const event of timelineEvents) {
              const stillFailed = () =>
                Boolean(event?.isDecryptionFailure?.())
                || (typeof event?.getContent === 'function'
                  && typeof event.getContent()?.body === 'string'
                  && event.getContent().body.includes('Unable to decrypt: DecryptionError'))
              if (!stillFailed()) continue
              if (typeof this.client.decryptEventIfNeeded === 'function') {
                await this.client.decryptEventIfNeeded(event, { emit: true } as never).catch(() => undefined)
              }
              if (stillFailed()) {
                roomUndecrypted += 1
              }
            }
            if (roomUndecrypted > 0) {
              undecryptedEventsCount += roomUndecrypted
              failedDecryptionRoomsCount += 1
            } else {
              decryptedRoomsCount += 1
            }
          } catch {
            failedDecryptionRoomsCount += 1
          }
        }))

        if (typeof crypto.checkKeyBackupAndEnable === 'function') {
          await crypto.checkKeyBackupAndEnable().catch(() => null)
        }
        this.snapshot = { ...this.snapshot, lastRecoveredAt: Date.now(), lastSyncedAt: Date.now() }
        await this.refreshStatus({ forceServerCheck: true })

        const failedKeys = Math.max(0, restoreResult.total - restoreResult.imported)
        let message: string
        if (undecryptedEventsCount > 0) {
          message = restoreResult.imported > 0
            ? `Imported ${restoreResult.imported} of ${restoreResult.total} room keys, but ${undecryptedEventsCount} historical message(s) across ${failedDecryptionRoomsCount} room(s) still could not be decrypted. Some sender keys may not be present in this backup.`
            : `Backup access verified, but ${undecryptedEventsCount} historical message(s) across ${failedDecryptionRoomsCount} room(s) still could not be decrypted. Some sender keys may not be present in this backup.`
        } else if (restoreResult.total > 0 && restoreResult.imported === 0) {
          message = `Backup contained ${restoreResult.total} key(s), but none could be imported into this device.`
        } else if (restoreResult.imported > 0) {
          message = `Restored ${restoreResult.imported} of ${restoreResult.total} room keys and decrypted ${decryptedRoomsCount} room(s).`
        } else {
          message = 'Verified backup access. No additional room keys were needed from backup.'
        }

        const finalState: RecoveryProgress = {
          active: false,
          method,
          stage: 'done',
          totalKeys: restoreResult.total,
          importedKeys: restoreResult.imported,
          failedKeys,
          decryptedRoomsCount,
          undecryptedEventsCount,
          failedDecryptionRoomsCount,
          completedAt: Date.now(),
          message,
        }
        this.updateRecovery(finalState)
        return finalState
      } catch (error) {
        const mapped = mapRecoveryError(error, 'Could not restore encrypted room keys.')
        this.updateRecovery({
          active: false,
          method,
          stage: 'error',
          error: mapped.message,
          diagnostic: mapped.diagnostic,
          message: mapped.message,
        })
        throw new Error(mapped.message)
      }
    }

    this.inFlightRestore = execute().finally(() => {
      this.inFlightRestore = null
    })
    return await this.inFlightRestore
  }
}

export async function unlockSecretStorageWithPromptAndRestoreBackup(
  client: MatrixClient,
  keyStore: MatrixSecretStorageKeyStore,
  requestedKeys: Record<string, unknown>,
  secretName: string,
  requestRecoveryKey: (name: string, errorMessage?: string) => Promise<string | null>,
) {
  return await unlockSecretStorageWithRecoveryPrompt(
    client,
    keyStore,
    requestedKeys as Record<string, never>,
    secretName,
    requestRecoveryKey,
    { maxAttempts: 2 },
  )
}
