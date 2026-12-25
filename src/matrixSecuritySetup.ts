import type { MatrixClient } from 'matrix-js-sdk'
import type {
  CrossSigningStatus,
  GeneratedSecretStorageKey,
  SecretStorageStatus,
} from 'matrix-js-sdk/lib/crypto-api/index.js'
import type { SecretStorageKeyDescription } from 'matrix-js-sdk/lib/secret-storage.js'
import {
  collectSecretStorageKeyCandidates,
  findPassphraseSecretStorageKey,
  inspectSecretStorageState,
  MatrixSecretStorageKeyStore,
  redactRecoveryDiagnostic,
  unlockSecretStorageWithRecoveryPrompt,
} from './matrixSecretStorage.ts'
import { withAccountRecoveryLock } from './tabCoordinator.ts'
import { createPasswordUiAuthCallback } from './matrixUia.ts'

export type RecoveryRotationState =
  | 'idle'
  | 'preparing'
  | 'new_key_displayed'
  | 'mutating'
  | 'verifying'
  | 'completed'
  | 'fully_recovered'
  | 'new_key_installed_old_secrets_preserved'
  | 'partially_completed'
  | 'failed_before_mutation'
  | 'outcome_unknown'

export type RecoveryOperationDiagnostic = {
  state: RecoveryRotationState
  startedAt: number
  previousDefaultKeyId: string | null
  newDefaultKeyId: string | null
  previousBackupVersion: string | null
  currentBackupVersion: string | null
  newKeyDisplayed: boolean
  newKeyAcknowledged: boolean
  mutationStarted: boolean
  secretsVerifiedUnderDefaultKey: Record<string, boolean>
  orphanedKeyIds: string[]
  retainKeyGuidance: string
  note: string
}

export class RecoveryOperationError extends Error {
  readonly diagnostic: RecoveryOperationDiagnostic

  constructor(message: string, diagnostic: RecoveryOperationDiagnostic) {
    super(message)
    this.name = 'RecoveryOperationError'
    this.diagnostic = diagnostic
  }
}

export type MatrixSecuritySetupOptions = {
  /** Returns false if the originating session/client is no longer active. */
  sessionGuard?: () => boolean
  /** Optional override for the per-account exclusive browser lock. */
  withRecoveryLock?: <T>(operation: (assertLeaseHeld: () => void) => Promise<T>) => Promise<T>
  /** Optional listener invoked on explicit rotation state transitions. */
  onStateChange?: (diagnostic: RecoveryOperationDiagnostic) => void
}

const CROSS_SIGNING_SECRETS = [
  'm.cross_signing.master',
  'm.cross_signing.self_signing',
  'm.cross_signing.user_signing',
] as const

export type SecuritySetupStatus = {
  crossSigningReady: boolean
  secretStorageReady: boolean
  identityExists: boolean
  cachedPrivateKeysCount: number
  crossSigningInSecretStorage: boolean
  secretStorageKeyExists: boolean
  secretStorageUnlocked: boolean
  backupSecretStored: boolean
  backupSecretStoredUnderAnyKey: boolean
  backupSecretUnderDefaultKey: boolean
  backupSecretProtectedByPreviousKey: boolean
  crossSigningSecretsUnderDefaultKey: boolean
  crossSigningSecretsUnderAnyKey: boolean
  crossSigningSecretsProtectedByPreviousKey: boolean
  backupPrivateKeyAvailable: boolean
  backupMatchesDecryptionKey: boolean
  passphraseMetadataExists: boolean
  passphraseConfigured: boolean
  defaultKeyId: string | null
  activePassphraseKeyIds: string[]
  orphanedKeyIds: string[]
  hasMultipleKeyIds: boolean
  keyBackupExists: boolean
  keyBackupTrusted: boolean
  keyBackupVersion: string | null
  crossSigning: CrossSigningStatus
  secretStorage: SecretStorageStatus
}

export type SecuritySetupPrompts = {
  showNewRecoveryKey: (key: string) => Promise<boolean>
  requestRecoveryKey: (secretName: string) => Promise<string | null>
  requestPassword: (errorMessage?: string) => Promise<string | null>
  createPassphrase?: string
}

export type RecoveryKeyReplacePrompts = {
  showNewRecoveryKey: (key: string) => Promise<boolean>
  requestRecoveryKey: (secretName: string, errorMessage?: string) => Promise<string | null>
  /** Must be explicitly true to allow replacing an account that currently has PBKDF2 passphrase recovery. */
  allowPassphraseReplacement?: boolean
}

export type LostRecoveryResetPrompts = {
  showNewRecoveryKey: (key: string) => Promise<boolean>
  confirmIrreversibleReset: boolean
}

export type DestructiveBackupResetPrompts = {
  confirmPermanentBackupDeletion: boolean
  acknowledgeCrossSigningUnchanged?: boolean
}

export type DestructiveBackupResetResult = {
  status: SecuritySetupStatus
  previousBackupVersion: string | null
  newBackupVersion: string | null
  backupSecretUnderDefaultKey: boolean
  backupMatchesDecryptionKey: boolean
  warnings: string[]
  diagnostic: RecoveryOperationDiagnostic
}

export type LostRecoveryResetResult = {
  status: SecuritySetupStatus
  preservedOldBackup: boolean
  warnings: string[]
  diagnostic: RecoveryOperationDiagnostic
}

export class MatrixSecuritySetup {
  private readonly client: MatrixClient
  private readonly userId: string
  private readonly keyStore: MatrixSecretStorageKeyStore
  private readonly secureContext: () => boolean
  private readonly sessionGuard: () => boolean
  private readonly withRecoveryLock: <T>(operation: (assertLeaseHeld: () => void) => Promise<T>) => Promise<T>
  private readonly onStateChange?: (diagnostic: RecoveryOperationDiagnostic) => void
  private running = false
  private managingRecovery = false
  private lastDiagnostic: RecoveryOperationDiagnostic | null = null

  constructor(
    client: MatrixClient,
    userId: string,
    keyStore: MatrixSecretStorageKeyStore,
    secureContext: () => boolean,
    options: MatrixSecuritySetupOptions = {},
  ) {
    this.client = client
    this.userId = userId
    this.keyStore = keyStore
    this.secureContext = secureContext
    this.sessionGuard = options.sessionGuard ?? (() => true)
    this.onStateChange = options.onStateChange
    this.withRecoveryLock = options.withRecoveryLock ?? ((operation) => {
      const homeserver = typeof client.getHomeserverUrl === 'function' ? (client.getHomeserverUrl() ?? '') : ''
      return withAccountRecoveryLock({ homeserver, userId }, operation)
    })
  }

  getLastOperationDiagnostic(): RecoveryOperationDiagnostic | null {
    return this.lastDiagnostic ? { ...this.lastDiagnostic } : null
  }

  private assertSessionActive(): void {
    if (!this.sessionGuard()) {
      throw new Error('The active Matrix session changed or signed out. Operation aborted before making further changes.')
    }
    if (typeof this.client.isLoggedIn === 'function' && !this.client.isLoggedIn()) {
      throw new Error('This Matrix session is no longer signed in. Operation aborted.')
    }
    if (typeof this.client.getUserId === 'function') {
      const currentUserId = this.client.getUserId()
      if (currentUserId && currentUserId !== this.userId) {
        throw new Error('The active Matrix account changed during recovery. Operation aborted.')
      }
    }
  }

  private emitDiagnostic(diagnostic: RecoveryOperationDiagnostic): RecoveryOperationDiagnostic {
    const snapshot: RecoveryOperationDiagnostic = {
      ...diagnostic,
      secretsVerifiedUnderDefaultKey: { ...diagnostic.secretsVerifiedUnderDefaultKey },
      orphanedKeyIds: [...diagnostic.orphanedKeyIds],
    }
    this.lastDiagnostic = snapshot
    this.onStateChange?.(snapshot)
    return snapshot
  }

  async getStatus(): Promise<SecuritySetupStatus> {
    const crypto = this.requireCrypto()
    // Fetch the account's current public identity and device list before deciding
    // whether creating keys would be safe. A public identity without accessible
    // private keys must be recovered, never replaced implicitly.
    const serverHasIdentity = typeof crypto.userHasCrossSigningKeys === 'function'
      ? await crypto.userHasCrossSigningKeys(this.userId, true)
      : false
    await crypto.getUserDeviceInfo([this.userId], true)
    const [
      crossSigningReady,
      secretStorageReady,
      crossSigning,
      secretStorage,
      keys,
      passphraseKey,
      backupInfo,
      backupSecretStoredMap,
      storedBackupKey,
      inspection,
    ] = await Promise.all([
      crypto.isCrossSigningReady(),
      crypto.isSecretStorageReady(),
      crypto.getCrossSigningStatus(),
      crypto.getSecretStorageStatus(),
      crypto.getUserCrossSigningKeys(this.userId),
      findPassphraseSecretStorageKey(this.client).catch(() => null),
      typeof crypto.getKeyBackupInfo === 'function' ? crypto.getKeyBackupInfo().catch(() => null) : Promise.resolve(null),
      typeof this.client.secretStorage?.isStored === 'function'
        ? this.client.secretStorage.isStored('m.megolm_backup.v1').catch(() => null)
        : Promise.resolve(null),
      typeof crypto.getSessionBackupPrivateKey === 'function' ? crypto.getSessionBackupPrivateKey().catch(() => null) : Promise.resolve(null),
      inspectSecretStorageState(this.client),
    ])
    const backupTrust = backupInfo && typeof crypto.isKeyBackupTrusted === 'function'
      ? await crypto.isKeyBackupTrusted(backupInfo).catch(() => null)
      : null
    const cachedPrivateKeysCount = Object.values(crossSigning.privateKeysCachedLocally).filter(Boolean).length
    const defaultKeyId = secretStorage.defaultKeyId ?? inspection.defaultKeyId ?? null
    const backupSecretStoredUnderAnyKey = Boolean(backupSecretStoredMap && Object.keys(backupSecretStoredMap).length > 0)
    const backupSecretUnderDefaultKey = Boolean(
      defaultKeyId && backupSecretStoredMap && Object.hasOwn(backupSecretStoredMap, defaultKeyId),
    )
    const backupSecretProtectedByPreviousKey = Boolean(
      defaultKeyId && backupSecretStoredUnderAnyKey && !backupSecretUnderDefaultKey,
    )
    const backupSecretStored = defaultKeyId ? backupSecretUnderDefaultKey : backupSecretStoredUnderAnyKey
    const crossSigningSecretsUnderDefaultKey = Boolean(
      defaultKeyId && CROSS_SIGNING_SECRETS.every((name) => (inspection.secretKeyIds[name] ?? []).includes(defaultKeyId)),
    )
    const crossSigningSecretsUnderAnyKey = CROSS_SIGNING_SECRETS.some(
      (name) => (inspection.secretKeyIds[name] ?? []).length > 0,
    )
    const crossSigningSecretsProtectedByPreviousKey = Boolean(
      defaultKeyId
      && crossSigningSecretsUnderAnyKey
      && !crossSigningSecretsUnderDefaultKey,
    )
    const keyBackupTrusted = Boolean(backupTrust?.trusted)
    const backupMatchesDecryptionKey = Boolean(backupTrust?.matchesDecryptionKey)
    const backupPrivateKeyAvailable = Boolean(backupMatchesDecryptionKey || (storedBackupKey && keyBackupTrusted))
    const secretStorageKeyExists = Boolean(defaultKeyId)
    const secretStorageUnlocked = defaultKeyId
      ? this.keyStore.hasCachedKey(defaultKeyId)
      : this.keyStore.hasCachedKey()
    const passphraseMetadataExists = Boolean(passphraseKey || inspection.activePassphraseKeyIds.length > 0)
    return {
      crossSigningReady: Boolean(crossSigningReady && cachedPrivateKeysCount === 3),
      secretStorageReady: Boolean(secretStorageReady && secretStorageKeyExists),
      identityExists: Boolean(serverHasIdentity || (keys && Object.values(keys).some(Boolean))),
      cachedPrivateKeysCount,
      crossSigningInSecretStorage: Boolean(crossSigning.privateKeysInSecretStorage),
      secretStorageKeyExists,
      secretStorageUnlocked,
      backupSecretStored,
      backupSecretStoredUnderAnyKey,
      backupSecretUnderDefaultKey,
      backupSecretProtectedByPreviousKey,
      crossSigningSecretsUnderDefaultKey,
      crossSigningSecretsUnderAnyKey,
      crossSigningSecretsProtectedByPreviousKey,
      backupPrivateKeyAvailable,
      backupMatchesDecryptionKey,
      passphraseMetadataExists,
      passphraseConfigured: Boolean(passphraseMetadataExists && (!backupInfo?.version || backupSecretStored)),
      defaultKeyId,
      activePassphraseKeyIds: inspection.activePassphraseKeyIds,
      orphanedKeyIds: inspection.orphanedKeyIds,
      hasMultipleKeyIds: inspection.hasMultipleKeyIds,
      keyBackupExists: Boolean(backupInfo?.version),
      keyBackupTrusted,
      keyBackupVersion: backupInfo?.version ?? null,
      crossSigning,
      secretStorage,
    }
  }

  async setup(prompts: SecuritySetupPrompts, restoreExistingKeys = false): Promise<SecuritySetupStatus> {
    if (this.running || this.managingRecovery) throw new Error('Security setup or recovery management is already in progress.')
    if (!this.secureContext()) throw new Error('Cross-signing and recovery setup require a secure browser context such as HTTPS or localhost.')
    this.running = true
    try {
      const crypto = this.requireCrypto()
      let status = await this.getStatus()
      if (status.crossSigningReady && status.secretStorageReady && !restoreExistingKeys) return status

      // Stop inappropriate bootstrap/setup attempts when existing cross-signing secrets are
      // orphaned under a previous Secret Storage key ID. Never replace the identity or
      // generate another recovery key/backup version in this state.
      const existingIdentityPresent = status.identityExists || status.crossSigning.publicKeysOnDevice
      if (
        existingIdentityPresent
        && status.cachedPrivateKeysCount < 3
        && status.crossSigningSecretsProtectedByPreviousKey
        && !status.crossSigningSecretsUnderDefaultKey
      ) {
        throw new Error(
          'Your existing cross-signing secrets are protected by a previous Secret Storage recovery key. The currently active recovery key cannot unlock these older secrets. Recover them using your previous recovery key or an existing trusted device. Your existing identity and server backup have been preserved. No replacement keys were created.',
        )
      }

      if (!status.crossSigningReady || restoreExistingKeys) {
        const hasAnyCachedPrivateKey = Object.values(status.crossSigning.privateKeysCachedLocally).some(Boolean)
        const hasAllCachedPrivateKeys = Object.values(status.crossSigning.privateKeysCachedLocally).every(Boolean)
        const hasExistingIdentity = status.identityExists || status.crossSigning.publicKeysOnDevice
        if (hasExistingIdentity && !hasAllCachedPrivateKeys && !status.crossSigning.privateKeysInSecretStorage) {
          throw new Error('This account already has cross-signing keys, but their private parts are unavailable. Restore them with the existing recovery key or verify this device from a trusted device; SA Chat will not replace the identity.')
        }
        if (hasAnyCachedPrivateKey && !hasAllCachedPrivateKeys && !status.crossSigning.privateKeysInSecretStorage) {
          throw new Error('Cross-signing key material is incomplete on this device. Restore the existing keys before continuing; no replacement was created.')
        }

        const finishUnpublishedLocalSetup = !hasExistingIdentity && !status.crossSigning.privateKeysInSecretStorage && hasAllCachedPrivateKeys
        await this.keyStore.withRecoveryKeyPrompt(
          (keys, name) => this.requestAndCacheRecoveryKey(keys, name, prompts),
          () => crypto.bootstrapCrossSigning({
            // Only complete an interrupted first-time setup when no server identity
            // exists yet; never set setupNewCrossSigning when an identity exists.
            ...(finishUnpublishedLocalSetup ? { setupNewCrossSigning: true } : {}),
            authUploadDeviceSigningKeys: this.createPasswordAuthCallback(prompts),
          }),
        )
      }

      status = await this.getStatus()
      let hasBackupAlready = false
      if (typeof crypto.getKeyBackupInfo === 'function') {
        try {
          hasBackupAlready = Boolean(await crypto.getKeyBackupInfo())
        } catch {
          throw new Error('Could not verify whether an encrypted key backup already exists on the homeserver. Check your connection and try again; no new backup was created.')
        }
      }
      if (!status.secretStorageReady) {
        if (prompts.createPassphrase !== undefined && prompts.createPassphrase.trim().length < 12) {
          throw new Error('Choose an encryption recovery passphrase with at least 12 characters.')
        }
        await this.keyStore.withRecoveryKeyPrompt(
          (keys, name) => this.requestAndCacheRecoveryKey(keys, name, prompts),
          () => crypto.bootstrapSecretStorage({
            ...(hasBackupAlready ? {} : { setupNewKeyBackup: true }),
            createSecretStorageKey: async (): Promise<GeneratedSecretStorageKey> => {
              const generated = prompts.createPassphrase
                ? await crypto.createRecoveryKeyFromPassphrase(prompts.createPassphrase)
                : await crypto.createRecoveryKeyFromPassphrase()
              if (!generated.encodedPrivateKey) {
                generated.privateKey.fill(0)
                throw new Error('Matrix SDK did not provide a displayable recovery key.')
              }
              generated.keyInfo = {
                ...generated.keyInfo,
                name: prompts.createPassphrase ? 'SA Chat recovery passphrase' : 'SA Chat recovery key',
              }
              let acknowledged = false
              try { acknowledged = await prompts.showNewRecoveryKey(generated.encodedPrivateKey) }
              catch (error) { generated.privateKey.fill(0); throw error }
              if (!acknowledged) {
                generated.privateKey.fill(0)
                throw new Error('Setup cancelled before the recovery key was saved. No new Secret Storage key was installed.')
              }
              return generated
            },
          }),
        )
      }

      status = await this.getStatus()
      const missingRemoteParts: string[] = []
      if (!status.crossSigningReady) missingRemoteParts.push('cross-signing keys')
      if (!status.secretStorageKeyExists) missingRemoteParts.push('default Secret Storage key')
      if (!status.secretStorageReady) missingRemoteParts.push('Secret Storage readiness')
      if (
        status.secretStorageKeyExists
        && !status.crossSigningSecretsUnderDefaultKey
        && (status.crossSigningSecretsUnderAnyKey || !status.crossSigningInSecretStorage)
      ) {
        missingRemoteParts.push('cross-signing secrets under the default Secret Storage key')
      }
      if (missingRemoteParts.length > 0) {
        throw new Error(
          `Setup did not finish persisting ${missingRemoteParts.join(', ')} to the homeserver. Existing keys were preserved; review the status and retry or restore with your existing recovery key.`,
        )
      }
      return status
    } finally {
      this.running = false
    }
  }

  /**
   * Replace the account's Secret Storage recovery key from an authenticated, unlocked device
   * while preserving cross-signing identity, device trust, and the existing encrypted key backup.
   *
   * NOTE: Matrix homeserver account-data writes are NOT transactional. This method tracks an
   * explicit rotation state machine and verifies exact key IDs after completion.
   */
  async replaceRecoveryKey(prompts: RecoveryKeyReplacePrompts): Promise<SecuritySetupStatus> {
    if (this.running || this.managingRecovery) {
      throw new Error('Another security or recovery operation is already in progress.')
    }
    if (!this.secureContext()) {
      throw new Error('Replacing the recovery key requires a secure browser context such as HTTPS or localhost.')
    }
    this.assertSessionActive()
    this.managingRecovery = true
    return await this.withRecoveryLock(async (assertLeaseHeld) => {
      const diagnostic: RecoveryOperationDiagnostic = {
        state: 'preparing',
        startedAt: Date.now(),
        previousDefaultKeyId: null,
        newDefaultKeyId: null,
        previousBackupVersion: null,
        currentBackupVersion: null,
        newKeyDisplayed: false,
        newKeyAcknowledged: false,
        mutationStarted: false,
        secretsVerifiedUnderDefaultKey: {},
        orphanedKeyIds: [],
        retainKeyGuidance: 'Keep your previous recovery key until replacement is verified complete.',
        note: 'Preparing recovery key replacement.',
      }
      this.emitDiagnostic(diagnostic)

      try {
        this.assertSessionActive()
        const crypto = this.requireCrypto()
        let status = await this.getStatus()
        this.assertSessionActive()
        diagnostic.previousDefaultKeyId = status.defaultKeyId
        diagnostic.previousBackupVersion = status.keyBackupVersion
        diagnostic.orphanedKeyIds = [...status.orphanedKeyIds]

        if (!status.secretStorageKeyExists && !status.secretStorageReady) {
          diagnostic.state = 'failed_before_mutation'
          diagnostic.note = 'No existing Secret Storage recovery key is configured.'
          this.emitDiagnostic(diagnostic)
          throw new RecoveryOperationError(
            'No existing Secret Storage recovery key is configured. Use initial security setup instead.',
            this.emitDiagnostic(diagnostic),
          )
        }

        // F-05: Do not silently drop an active PBKDF2 passphrase recovery path.
        if ((status.activePassphraseKeyIds.length > 0 || status.passphraseMetadataExists) && !prompts.allowPassphraseReplacement) {
          diagnostic.state = 'failed_before_mutation'
          diagnostic.note = 'Blocked to prevent silently removing existing passphrase recovery.'
          this.emitDiagnostic(diagnostic)
          throw new RecoveryOperationError(
            'This account has an encryption recovery passphrase configured. Replacing the recovery key with a single random key would remove passphrase recovery for the rotated secrets. Confirm passphrase replacement or keep your current dual-recovery setup.',
            this.emitDiagnostic(diagnostic),
          )
        }

        // F-06: Ensure existing Secret Storage is unlocked (supporting default and non-default keys).
        if (!status.secretStorageUnlocked && status.secretStorageKeyExists) {
          const unlockCandidates = await collectSecretStorageKeyCandidates(this.client)
          this.assertSessionActive()
          await this.keyStore.withRecoveryKeyPrompt(
            (keys, name) => unlockSecretStorageWithRecoveryPrompt(
              this.client,
              this.keyStore,
              keys,
              name,
              (secretName, attemptError) => prompts.requestRecoveryKey(secretName, attemptError),
              { maxAttempts: 3, allowNonDefaultKeys: true },
            ),
            async () => {
              if (status.crossSigningInSecretStorage && status.cachedPrivateKeysCount < 3) {
                await crypto.bootstrapCrossSigning({})
              } else if (Object.keys(unlockCandidates).length > 0) {
                const unlocked = await unlockSecretStorageWithRecoveryPrompt(
                  this.client,
                  this.keyStore,
                  unlockCandidates,
                  'current Secret Storage recovery key',
                  (secretName, attemptError) => prompts.requestRecoveryKey(secretName, attemptError),
                  { maxAttempts: 3, allowNonDefaultKeys: true },
                )
                if (!unlocked) {
                  throw new Error('Existing recovery key verification was cancelled. No replacement was created.')
                }
              }
            },
          )
          this.assertSessionActive()
          status = await this.getStatus()
          diagnostic.previousDefaultKeyId = status.defaultKeyId
          diagnostic.previousBackupVersion = status.keyBackupVersion
          diagnostic.orphanedKeyIds = [...status.orphanedKeyIds]
        }

        // Verify cross-signing secrets are locally accessible so replacing the key cannot strand them.
        if (status.identityExists && status.cachedPrivateKeysCount < 3) {
          diagnostic.state = 'failed_before_mutation'
          diagnostic.note = 'Cross-signing private keys are incomplete locally.'
          throw new RecoveryOperationError(
            'All three cross-signing signing keys must be unlocked on this device before replacing the recovery key. Verify this device from another trusted device or recover your existing keys first.',
            this.emitDiagnostic(diagnostic),
          )
        }

        // F-01: Require verified matching backup key semantics (not just a non-null local key).
        const previousBackupVersion = status.keyBackupVersion
        if (status.keyBackupExists) {
          const backupInfo = typeof crypto.getKeyBackupInfo === 'function'
            ? await crypto.getKeyBackupInfo().catch(() => null)
            : null
          const backupTrust = backupInfo && typeof crypto.isKeyBackupTrusted === 'function'
            ? await crypto.isKeyBackupTrusted(backupInfo).catch(() => null)
            : null
          const hasVerifiedMatch = Boolean(
            backupTrust?.matchesDecryptionKey || (status.backupMatchesDecryptionKey),
          )
          if (!hasVerifiedMatch) {
            diagnostic.state = 'failed_before_mutation'
            diagnostic.note = 'Active encrypted backup decryption key does not match or is unavailable.'
            throw new RecoveryOperationError(
              'The existing encrypted key backup cannot be verified as decryptable from this device. Recover backup access first so your old encrypted history is not stranded.',
              this.emitDiagnostic(diagnostic),
            )
          }
        }

        // F-14: Re-read default key immediately before mutation to detect concurrent changes.
        const latestDefaultTuple = typeof this.client.secretStorage?.getKey === 'function'
          ? await this.client.secretStorage.getKey().catch(() => null)
          : null
        const latestDefaultKeyId = latestDefaultTuple ? latestDefaultTuple[0] : null
        if (diagnostic.previousDefaultKeyId && latestDefaultKeyId && latestDefaultKeyId !== diagnostic.previousDefaultKeyId) {
          diagnostic.state = 'failed_before_mutation'
          diagnostic.note = 'Default Secret Storage key changed concurrently before mutation.'
          throw new RecoveryOperationError(
            'The account default Secret Storage key changed while preparing replacement. Refresh your security status before retrying.',
            this.emitDiagnostic(diagnostic),
          )
        }

        try {
          await crypto.bootstrapSecretStorage({
            setupNewSecretStorage: true,
            setupNewKeyBackup: false,
            createSecretStorageKey: async (): Promise<GeneratedSecretStorageKey> => {
              this.assertSessionActive()
              const generated = await crypto.createRecoveryKeyFromPassphrase()
              if (!generated.encodedPrivateKey) {
                generated.privateKey.fill(0)
                throw new Error('Matrix SDK did not provide a displayable recovery key.')
              }
              generated.keyInfo = {
                ...generated.keyInfo,
                name: 'SA Chat recovery key',
              }
              diagnostic.state = 'new_key_displayed'
              diagnostic.newKeyDisplayed = true
              diagnostic.retainKeyGuidance = 'Do not discard your previous recovery key until replacement succeeds.'
              diagnostic.note = 'Waiting for user acknowledgement of the new recovery key.'
              this.emitDiagnostic(diagnostic)

              let acknowledged = false
              try {
                acknowledged = await prompts.showNewRecoveryKey(generated.encodedPrivateKey)
              } catch (error) {
                generated.privateKey.fill(0)
                throw error
              }
              if (!acknowledged) {
                generated.privateKey.fill(0)
                throw new Error('Replacement cancelled before the new recovery key was confirmed saved. Your previous recovery key remains active.')
              }
              this.assertSessionActive()
              assertLeaseHeld()
              diagnostic.newKeyAcknowledged = true
              diagnostic.mutationStarted = true
              diagnostic.state = 'mutating'
              diagnostic.retainKeyGuidance = 'Keep BOTH your previous recovery key and the new recovery key you just saved until verification completes.'
              diagnostic.note = 'Applying non-transactional Secret Storage account-data updates.'
              this.emitDiagnostic(diagnostic)
              return generated
            },
          })
        } catch (error) {
          if (!diagnostic.mutationStarted) {
            diagnostic.state = 'failed_before_mutation'
            diagnostic.retainKeyGuidance = 'Your previous recovery key remains active.'
            diagnostic.note = 'Stopped before any Secret Storage account-data write.'
            const emitted = this.emitDiagnostic(diagnostic)
            if (error instanceof Error && /Replacement cancelled/i.test(error.message)) {
              throw new RecoveryOperationError(error.message, emitted)
            }
            const safe = error instanceof Error ? redactRecoveryDiagnostic(error.message) : 'Unexpected Matrix SDK error.'
            throw new RecoveryOperationError(`Could not replace the recovery key. ${safe}`, emitted)
          }

          // F-02: Re-read homeserver account data after an ambiguous post-mutation failure.
          const postFailure = await inspectSecretStorageState(this.client).catch(() => null)
          if (postFailure) {
            diagnostic.newDefaultKeyId = postFailure.defaultKeyId
            diagnostic.orphanedKeyIds = postFailure.orphanedKeyIds
            diagnostic.state = postFailure.defaultKeyId && postFailure.defaultKeyId !== diagnostic.previousDefaultKeyId
              ? 'partially_completed'
              : 'outcome_unknown'
            diagnostic.note = postFailure.defaultKeyId && postFailure.defaultKeyId !== diagnostic.previousDefaultKeyId
              ? 'The default Secret Storage key appears to have changed, but not all updates completed. Do NOT blindly retry.'
              : 'Could not confirm whether all server writes succeeded. Do NOT blindly retry.'
          } else {
            diagnostic.state = 'outcome_unknown'
            diagnostic.note = 'Could not re-read homeserver Secret Storage state after an error. Do NOT blindly retry.'
          }
          diagnostic.retainKeyGuidance = 'Keep BOTH your previous recovery key and the newly displayed recovery key until you verify account status.'
          const safe = error instanceof Error ? redactRecoveryDiagnostic(error.message) : 'Unexpected Matrix SDK error.'
          throw new RecoveryOperationError(
            `Recovery key replacement did not finish cleanly (${diagnostic.state}). Do not blindly retry and keep BOTH your previous and newly displayed recovery keys. ${safe}`,
            this.emitDiagnostic(diagnostic),
          )
        }

        // F-01: Strictly verify actual encrypted-secret key IDs and backup version.
        diagnostic.state = 'verifying'
        diagnostic.note = 'Verifying updated Secret Storage key IDs and backup metadata.'
        this.emitDiagnostic(diagnostic)

        const [verified, postInspection] = await Promise.all([
          this.getStatus(),
          inspectSecretStorageState(this.client),
        ])
        this.assertSessionActive()

        const newDefaultKeyId = verified.defaultKeyId ?? postInspection.defaultKeyId
        diagnostic.newDefaultKeyId = newDefaultKeyId
        diagnostic.currentBackupVersion = verified.keyBackupVersion
        diagnostic.orphanedKeyIds = postInspection.orphanedKeyIds

        const secretsVerified: Record<string, boolean> = {}
        if (status.identityExists) {
          for (const secretName of CROSS_SIGNING_SECRETS) {
            secretsVerified[secretName] = Boolean(
              newDefaultKeyId && (postInspection.secretKeyIds[secretName] ?? []).includes(newDefaultKeyId),
            )
          }
        }
        if (previousBackupVersion) {
          secretsVerified['m.megolm_backup.v1'] = Boolean(
            newDefaultKeyId && (postInspection.secretKeyIds['m.megolm_backup.v1'] ?? []).includes(newDefaultKeyId),
          )
        }
        diagnostic.secretsVerifiedUnderDefaultKey = secretsVerified

        const failedChecks: string[] = []
        if (!verified.secretStorageReady || !newDefaultKeyId) {
          failedChecks.push('Secret Storage did not report ready.')
        }
        if (diagnostic.previousDefaultKeyId && newDefaultKeyId === diagnostic.previousDefaultKeyId) {
          failedChecks.push('The default Secret Storage key ID did not change.')
        }
        if (status.identityExists && (!verified.crossSigningReady || CROSS_SIGNING_SECRETS.some((name) => !secretsVerified[name]))) {
          failedChecks.push('Not all cross-signing secrets are verified under the new default key ID.')
        }
        if (previousBackupVersion) {
          if (verified.keyBackupVersion !== previousBackupVersion) {
            failedChecks.push(`Active backup version changed unexpectedly from v${previousBackupVersion} to v${verified.keyBackupVersion ?? 'none'}.`)
          }
          if (!secretsVerified['m.megolm_backup.v1']) {
            failedChecks.push(`Encrypted backup v${previousBackupVersion} secret is NOT encrypted under the new default key ID (the SDK may have skipped saving it).`)
          }
          if (!verified.backupMatchesDecryptionKey && !verified.backupPrivateKeyAvailable) {
            failedChecks.push(`Encrypted backup v${previousBackupVersion} decryption key could not be verified against the active backup.`)
          }
        }

        if (failedChecks.length > 0) {
          diagnostic.state = 'partially_completed'
          diagnostic.retainKeyGuidance = 'Keep BOTH your previous recovery key and the newly displayed recovery key until these checks are resolved.'
          diagnostic.note = failedChecks.join(' ')
          throw new RecoveryOperationError(
            `Recovery key replacement partially completed: ${failedChecks.join(' ')} Keep BOTH your previous and new recovery keys and do not blindly retry.`,
            this.emitDiagnostic(diagnostic),
          )
        }

        diagnostic.state = 'completed'
        diagnostic.retainKeyGuidance = 'Use and safely store your new recovery key. Previous key metadata may remain on the server as historical metadata.'
        diagnostic.note = 'Recovery key replacement verified under the new default key ID.'
        this.emitDiagnostic(diagnostic)
        return verified
      } finally {
        this.managingRecovery = false
      }
    })
  }

  /**
   * Reset Secret Storage access when the old recovery key is lost and the user explicitly
   * confirms irreversible risk. Preserves existing cross-signing identity and ALWAYS preserves
   * any existing server key backup (never calls setupNewKeyBackup / resetKeyBackup).
   *
   * NOTE: Matrix homeserver account-data writes are NOT transactional.
   */
  async resetLostRecoveryKey(prompts: LostRecoveryResetPrompts): Promise<LostRecoveryResetResult> {
    if (this.running || this.managingRecovery) {
      throw new Error('Another security or recovery operation is already in progress.')
    }
    if (!this.secureContext()) {
      throw new Error('Resetting recovery requires a secure browser context such as HTTPS or localhost.')
    }
    if (prompts.confirmIrreversibleReset !== true) {
      throw new Error('Explicit confirmation is required before resetting recovery.')
    }
    // Fail closed: matrix-js-sdk@45.2.0 resetKeyBackup() calls deleteAllKeyBackupVersions()
    // BEFORE creating a new backup version. Never allow backup deletion as a side effect of
    // resetting Secret Storage access.
    if ((prompts as { createNewBackup?: boolean }).createNewBackup) {
      throw new Error('Creating a new backup version permanently deletes previous server backups in matrix-js-sdk@45.2.0. Use the separate destructive backup replacement flow instead.')
    }
    this.assertSessionActive()
    this.managingRecovery = true
    return await this.withRecoveryLock(async (assertLeaseHeld) => {
      const diagnostic: RecoveryOperationDiagnostic = {
        state: 'preparing',
        startedAt: Date.now(),
        previousDefaultKeyId: null,
        newDefaultKeyId: null,
        previousBackupVersion: null,
        currentBackupVersion: null,
        newKeyDisplayed: false,
        newKeyAcknowledged: false,
        mutationStarted: false,
        secretsVerifiedUnderDefaultKey: {},
        orphanedKeyIds: [],
        retainKeyGuidance: 'Keep your newly generated recovery key safe.',
        note: 'Preparing lost-key recovery reset.',
      }
      this.emitDiagnostic(diagnostic)

      try {
        this.assertSessionActive()
        const crypto = this.requireCrypto()
        const before = await this.getStatus()
        this.assertSessionActive()
        diagnostic.previousDefaultKeyId = before.defaultKeyId
        diagnostic.previousBackupVersion = before.keyBackupVersion
        diagnostic.orphanedKeyIds = [...before.orphanedKeyIds]

        const warnings: string[] = []
        if (before.crossSigningSecretsProtectedByPreviousKey || before.backupSecretProtectedByPreviousKey) {
          warnings.push('The active default recovery key is already installed, while existing encrypted secrets remain protected by a previous key. Resetting again or replacing the current recovery key cannot decrypt those older secrets.')
          warnings.push('To recover those secrets, use your previous recovery key, an existing trusted device, or a separate copy of the backup decryption key.')
        } else if (before.secretStorageUnlocked) {
          warnings.push('Secret Storage is already unlocked on this device. Consider using "Replace recovery key" instead of reset whenever possible.')
        }

        // Ordinary Secret Storage reset NEVER creates or deletes backup versions.
        const preservedOldBackup = Boolean(before.keyBackupExists)
        const hasMatchingLocalBackupKey = Boolean(before.backupMatchesDecryptionKey)

        if (before.keyBackupExists && !hasMatchingLocalBackupKey) {
          warnings.push(`Previous encrypted backup v${before.keyBackupVersion ?? '1'} was left intact on the homeserver, but this device does not have a matching backup decryption key; it cannot be decrypted with the new recovery key unless you later recover the old key or restore from a trusted device.`)
        }
        if (before.identityExists && before.cachedPrivateKeysCount < 3) {
          warnings.push('Cross-signing private keys were not all cached on this device. Existing cross-signing identity was NOT replaced.')
        }

        try {
          await crypto.bootstrapSecretStorage({
            setupNewSecretStorage: true,
            setupNewKeyBackup: false,
            createSecretStorageKey: async (): Promise<GeneratedSecretStorageKey> => {
              this.assertSessionActive()
              const generated = await crypto.createRecoveryKeyFromPassphrase()
              if (!generated.encodedPrivateKey) {
                generated.privateKey.fill(0)
                throw new Error('Matrix SDK did not provide a displayable recovery key.')
              }
              generated.keyInfo = {
                ...generated.keyInfo,
                name: 'SA Chat recovery key',
              }
              diagnostic.state = 'new_key_displayed'
              diagnostic.newKeyDisplayed = true
              diagnostic.note = 'Waiting for user acknowledgement of the new recovery key.'
              this.emitDiagnostic(diagnostic)

              let acknowledged = false
              try {
                acknowledged = await prompts.showNewRecoveryKey(generated.encodedPrivateKey)
              } catch (error) {
                generated.privateKey.fill(0)
                throw error
              }
              if (!acknowledged) {
                generated.privateKey.fill(0)
                throw new Error('Reset cancelled before the new recovery key was confirmed saved. No reset was applied.')
              }
              this.assertSessionActive()
              assertLeaseHeld()
              diagnostic.newKeyAcknowledged = true
              diagnostic.mutationStarted = true
              diagnostic.state = 'mutating'
              diagnostic.retainKeyGuidance = 'Keep the new recovery key you just saved until verification completes.'
              diagnostic.note = 'Applying non-transactional Secret Storage reset.'
              this.emitDiagnostic(diagnostic)
              return generated
            },
          })
        } catch (error) {
          if (!diagnostic.mutationStarted) {
            diagnostic.state = 'failed_before_mutation'
            diagnostic.note = 'Reset stopped before any Secret Storage account-data write.'
            const emitted = this.emitDiagnostic(diagnostic)
            if (error instanceof Error && /Reset cancelled/i.test(error.message)) {
              throw new RecoveryOperationError(error.message, emitted)
            }
            const safe = error instanceof Error ? redactRecoveryDiagnostic(error.message) : 'Unexpected Matrix SDK error.'
            throw new RecoveryOperationError(`Could not reset recovery configuration. ${safe}`, emitted)
          }

          const postFailure = await inspectSecretStorageState(this.client).catch(() => null)
          if (postFailure) {
            diagnostic.newDefaultKeyId = postFailure.defaultKeyId
            diagnostic.orphanedKeyIds = postFailure.orphanedKeyIds
            diagnostic.state = postFailure.defaultKeyId && postFailure.defaultKeyId !== diagnostic.previousDefaultKeyId
              ? 'partially_completed'
              : 'outcome_unknown'
          } else {
            diagnostic.state = 'outcome_unknown'
          }
          diagnostic.retainKeyGuidance = 'Keep the newly displayed recovery key until you verify account status.'
          diagnostic.note = 'Reset did not finish cleanly after mutations began. Do NOT blindly retry.'
          const safe = error instanceof Error ? redactRecoveryDiagnostic(error.message) : 'Unexpected Matrix SDK error.'
          throw new RecoveryOperationError(
            `Could not finish resetting recovery configuration (${diagnostic.state}). Do not blindly retry. ${safe}`,
            this.emitDiagnostic(diagnostic),
          )
        }

        diagnostic.state = 'verifying'
        diagnostic.note = 'Verifying reset Secret Storage and backup metadata.'
        this.emitDiagnostic(diagnostic)

        const [after, postInspection] = await Promise.all([
          this.getStatus(),
          inspectSecretStorageState(this.client),
        ])
        this.assertSessionActive()

        const newDefaultKeyId = after.defaultKeyId ?? postInspection.defaultKeyId
        diagnostic.newDefaultKeyId = newDefaultKeyId
        diagnostic.currentBackupVersion = after.keyBackupVersion
        diagnostic.orphanedKeyIds = postInspection.orphanedKeyIds
        const defaultKeyChanged = Boolean(newDefaultKeyId && newDefaultKeyId !== diagnostic.previousDefaultKeyId)

        for (const secretName of CROSS_SIGNING_SECRETS) {
          diagnostic.secretsVerifiedUnderDefaultKey[secretName] = Boolean(
            newDefaultKeyId && (postInspection.secretKeyIds[secretName] ?? []).includes(newDefaultKeyId),
          )
        }
        if (newDefaultKeyId && after.keyBackupExists) {
          diagnostic.secretsVerifiedUnderDefaultKey['m.megolm_backup.v1'] = Boolean(
            (postInspection.secretKeyIds['m.megolm_backup.v1'] ?? []).includes(newDefaultKeyId),
          )
        }

        const oldCrossSigningPreserved = CROSS_SIGNING_SECRETS.some((name) =>
          (postInspection.secretKeyIds[name] ?? []).some((id) => id !== newDefaultKeyId),
        )
        const oldBackupSecretPreserved = Boolean(
          after.keyBackupExists
          && (postInspection.secretKeyIds['m.megolm_backup.v1'] ?? []).some((id) => id !== newDefaultKeyId),
        )
        const lockedDeviceOldSecretsPreserved = Boolean(
          defaultKeyChanged
          && !after.secretStorageReady
          && (oldCrossSigningPreserved || oldBackupSecretPreserved || before.cachedPrivateKeysCount < 3 || !hasMatchingLocalBackupKey),
        )

        const failedChecks: string[] = []
        if (!newDefaultKeyId || (diagnostic.previousDefaultKeyId && !defaultKeyChanged)) {
          failedChecks.push('The default Secret Storage key ID was not updated.')
        }
        if (!after.secretStorageReady && !lockedDeviceOldSecretsPreserved) {
          failedChecks.push('Secret Storage did not report ready after resetting recovery.')
        }

        if (failedChecks.length > 0) {
          diagnostic.state = 'partially_completed'
          diagnostic.note = failedChecks.join(' ')
          throw new RecoveryOperationError(
            `Recovery reset partially completed: ${failedChecks.join(' ')} Do not blindly retry.`,
            this.emitDiagnostic(diagnostic),
          )
        }

        if (lockedDeviceOldSecretsPreserved) {
          warnings.push('A new default Secret Storage key was installed, but existing cross-signing and/or backup secrets remain encrypted under the previous key and cannot be decrypted with the new key without the previous recovery key or another trusted device.')
          warnings.push('Existing encrypted-secret metadata and previous backup version were preserved. Secret Storage, cross-signing, and backup readiness are NOT reported ready.')
          diagnostic.state = 'new_key_installed_old_secrets_preserved'
          diagnostic.retainKeyGuidance = 'Keep your newly generated recovery key safe. If you later find the previous recovery key or verify a trusted device, keep it as well to recover old secrets.'
          diagnostic.note = 'New default Secret Storage key installed on a locked device; existing encrypted secrets remain preserved under the previous key ID.'
          return {
            status: after,
            preservedOldBackup,
            warnings,
            diagnostic: this.emitDiagnostic(diagnostic),
          }
        }

        if (!after.secretStorageReady) {
          diagnostic.state = 'partially_completed'
          diagnostic.note = 'Secret Storage did not report ready after resetting recovery.'
          throw new RecoveryOperationError(
            'Recovery reset partially completed: Secret Storage did not report ready after resetting recovery. Do not blindly retry.',
            this.emitDiagnostic(diagnostic),
          )
        }

        diagnostic.state = 'fully_recovered'
        diagnostic.note = preservedOldBackup
          ? 'Secret Storage reset completed and all required secrets are verified under the new default key; previous server backup was left intact.'
          : 'Secret Storage reset and verified under the new default key.'
        return {
          status: after,
          preservedOldBackup,
          warnings,
          diagnostic: this.emitDiagnostic(diagnostic),
        }
      } finally {
        this.managingRecovery = false
      }
    })
  }

  /**
   * Separately, explicitly destructive server backup replacement.
   *
   * WARNING: In matrix-js-sdk@45.2.0, `crypto.resetKeyBackup()` calls
   * `backupManager.deleteAllKeyBackupVersions()` BEFORE creating the new backup version
   * (`node_modules/matrix-js-sdk/lib/rust-crypto/backup.js:521,565-571`). Every existing
   * server backup version is permanently deleted.
   */
  async replaceKeyBackupDestructively(prompts: DestructiveBackupResetPrompts): Promise<DestructiveBackupResetResult> {
    if (this.running || this.managingRecovery) {
      throw new Error('Another security or recovery operation is already in progress.')
    }
    if (!this.secureContext()) {
      throw new Error('Replacing the encrypted key backup requires a secure browser context such as HTTPS or localhost.')
    }
    if (prompts.confirmPermanentBackupDeletion !== true) {
      throw new Error('Explicit confirmation of permanent previous-backup deletion is required.')
    }
    this.assertSessionActive()
    this.managingRecovery = true
    return await this.withRecoveryLock(async (assertLeaseHeld) => {
      const diagnostic: RecoveryOperationDiagnostic = {
        state: 'preparing',
        startedAt: Date.now(),
        previousDefaultKeyId: null,
        newDefaultKeyId: null,
        previousBackupVersion: null,
        currentBackupVersion: null,
        newKeyDisplayed: false,
        newKeyAcknowledged: false,
        mutationStarted: false,
        secretsVerifiedUnderDefaultKey: {},
        orphanedKeyIds: [],
        retainKeyGuidance: 'Keep your active recovery key safe. Previous server backups are permanently deleted by matrix-js-sdk resetKeyBackup().',
        note: 'Preparing destructive server backup replacement.',
      }
      this.emitDiagnostic(diagnostic)

      try {
        this.assertSessionActive()
        const crypto = this.requireCrypto()
        const before = await this.getStatus()
        this.assertSessionActive()
        diagnostic.previousDefaultKeyId = before.defaultKeyId
        diagnostic.previousBackupVersion = before.keyBackupVersion
        diagnostic.orphanedKeyIds = [...before.orphanedKeyIds]

        if (!before.secretStorageKeyExists || !before.defaultKeyId) {
          diagnostic.state = 'failed_before_mutation'
          diagnostic.note = 'No active default Secret Storage key exists to store the new backup key.'
          throw new RecoveryOperationError(
            'Set up or reset Secret Storage before creating a replacement encrypted key backup.',
            this.emitDiagnostic(diagnostic),
          )
        }

        if (!this.keyStore.hasCachedKey(before.defaultKeyId)) {
          diagnostic.state = 'failed_before_mutation'
          diagnostic.note = 'The active default Secret Storage key is not unlocked in this session.'
          throw new RecoveryOperationError(
            'Unlock the active default Secret Storage recovery key before replacing the server backup; otherwise the new backup key cannot be saved after deleting the old backup.',
            this.emitDiagnostic(diagnostic),
          )
        }

        const warnings: string[] = []
        if (before.identityExists && before.cachedPrivateKeysCount < 3) {
          if (!prompts.acknowledgeCrossSigningUnchanged) {
            diagnostic.state = 'failed_before_mutation'
            diagnostic.note = 'Blocked destructive backup replacement on a locked device without cross-signing acknowledgement.'
            throw new RecoveryOperationError(
              'This device does not have all three cross-signing private keys cached. Replacing the backup will NOT recover your existing cross-signing identity; confirm that you understand cross-signing secrets remain under the previous key before continuing.',
              this.emitDiagnostic(diagnostic),
            )
          }
          warnings.push('Cross-signing private keys are NOT cached on this device. Existing cross-signing secrets remain encrypted under the previous key and Secret Storage readiness remains false.')
        }
        if (before.keyBackupExists) {
          warnings.push(`matrix-js-sdk@45.2.0 deletes all existing server backup versions (including v${before.keyBackupVersion}) before creating the new backup version.`)
        }

        // R-02: Verify SDK capability before mutation begins so absence returns failed_before_mutation.
        if (typeof crypto.resetKeyBackup !== 'function') {
          diagnostic.state = 'failed_before_mutation'
          diagnostic.note = 'Matrix SDK resetKeyBackup() is unavailable in this session.'
          throw new RecoveryOperationError(
            'Matrix SDK resetKeyBackup() is unavailable in this session. No backup changes were made.',
            this.emitDiagnostic(diagnostic),
          )
        }

        // R-01: Re-verify lease ownership immediately before destructive mutation begins.
        assertLeaseHeld()
        diagnostic.mutationStarted = true
        diagnostic.state = 'mutating'
        diagnostic.note = 'Executing destructive crypto.resetKeyBackup() (deletes old backup versions before creating the new version).'
        this.emitDiagnostic(diagnostic)

        try {
          await crypto.resetKeyBackup()
        } catch (error) {
          diagnostic.state = 'outcome_unknown'
          diagnostic.note = 'crypto.resetKeyBackup() failed after starting. Previous backup versions may already have been deleted by the SDK; do NOT blindly retry.'
          const safe = error instanceof Error ? redactRecoveryDiagnostic(error.message) : 'Unexpected Matrix SDK error.'
          throw new RecoveryOperationError(
            `Destructive backup replacement failed (${diagnostic.state}). Previous server backups may already have been deleted. ${safe}`,
            this.emitDiagnostic(diagnostic),
          )
        }

        diagnostic.state = 'verifying'
        diagnostic.note = 'Independently verifying new backup version, Secret Storage encryption key ID, and backup trust.'
        this.emitDiagnostic(diagnostic)

        const [after, postInspection] = await Promise.all([
          this.getStatus(),
          inspectSecretStorageState(this.client),
        ])
        this.assertSessionActive()

        const activeDefaultKeyId = after.defaultKeyId ?? postInspection.defaultKeyId
        diagnostic.newDefaultKeyId = activeDefaultKeyId
        diagnostic.currentBackupVersion = after.keyBackupVersion
        diagnostic.orphanedKeyIds = postInspection.orphanedKeyIds
        const backupSecretUnderDefaultKey = Boolean(
          activeDefaultKeyId && (postInspection.secretKeyIds['m.megolm_backup.v1'] ?? []).includes(activeDefaultKeyId),
        )
        diagnostic.secretsVerifiedUnderDefaultKey['m.megolm_backup.v1'] = backupSecretUnderDefaultKey

        const failedChecks: string[] = []
        if (!after.keyBackupExists || (before.keyBackupVersion && after.keyBackupVersion === before.keyBackupVersion)) {
          failedChecks.push('A new encrypted key backup version was not created.')
        }
        if (!backupSecretUnderDefaultKey) {
          failedChecks.push('The new backup decryption key was NOT verified under the active default Secret Storage key ID.')
        }
        if (!after.backupMatchesDecryptionKey) {
          failedChecks.push('The local backup decryption key does not match the new active backup version.')
        }

        if (failedChecks.length > 0) {
          diagnostic.state = 'partially_completed'
          diagnostic.note = failedChecks.join(' ')
          throw new RecoveryOperationError(
            `Destructive backup replacement partially completed: ${failedChecks.join(' ')} Do not blindly retry.`,
            this.emitDiagnostic(diagnostic),
          )
        }

        diagnostic.state = after.secretStorageReady ? 'fully_recovered' : 'new_key_installed_old_secrets_preserved'
        diagnostic.note = after.secretStorageReady
          ? `New encrypted backup v${after.keyBackupVersion} verified under default key ${activeDefaultKeyId}.`
          : `New encrypted backup v${after.keyBackupVersion} verified under default key ${activeDefaultKeyId}; cross-signing secrets remain under previous key ID.`
        return {
          status: after,
          previousBackupVersion: before.keyBackupVersion,
          newBackupVersion: after.keyBackupVersion,
          backupSecretUnderDefaultKey,
          backupMatchesDecryptionKey: after.backupMatchesDecryptionKey,
          warnings,
          diagnostic: this.emitDiagnostic(diagnostic),
        }
      } finally {
        this.managingRecovery = false
      }
    })
  }

  private async requestAndCacheRecoveryKey(
    requestedKeys: Record<string, SecretStorageKeyDescription>,
    secretName: string,
    prompts: SecuritySetupPrompts,
  ): Promise<[string, Uint8Array<ArrayBuffer>] | null> {
    return await unlockSecretStorageWithRecoveryPrompt(
      this.client,
      this.keyStore,
      requestedKeys,
      secretName,
      (name) => prompts.requestRecoveryKey(name),
      { maxAttempts: 1 },
    )
  }

  private createPasswordAuthCallback(prompts: SecuritySetupPrompts) {
    return createPasswordUiAuthCallback<void>(
      this.userId,
      (attemptError) => prompts.requestPassword(attemptError),
      { cancelledMessage: 'Cross-signing setup was cancelled during homeserver authentication.' },
    )
  }

  private requireCrypto() {
    const crypto = this.client.getCrypto()
    if (!crypto) throw new Error('Rust Crypto is not initialized for this Matrix session.')
    return crypto
  }
}
