import type { MatrixClient } from 'matrix-js-sdk'
import type {
  CrossSigningStatus,
  GeneratedSecretStorageKey,
  SecretStorageStatus,
} from 'matrix-js-sdk/lib/crypto-api/index.js'
import type { SecretStorageKeyDescription } from 'matrix-js-sdk/lib/secret-storage.js'
import {
  findPassphraseSecretStorageKey,
  MatrixSecretStorageKeyStore,
  unlockSecretStorageWithRecoveryPrompt,
} from './matrixSecretStorage.ts'
import { createPasswordUiAuthCallback } from './matrixUia.ts'

export type SecuritySetupStatus = {
  crossSigningReady: boolean
  secretStorageReady: boolean
  identityExists: boolean
  cachedPrivateKeysCount: number
  crossSigningInSecretStorage: boolean
  secretStorageKeyExists: boolean
  secretStorageUnlocked: boolean
  backupSecretStored: boolean
  backupPrivateKeyAvailable: boolean
  passphraseMetadataExists: boolean
  passphraseConfigured: boolean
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

export class MatrixSecuritySetup {
  private readonly client: MatrixClient
  private readonly userId: string
  private readonly keyStore: MatrixSecretStorageKeyStore
  private readonly secureContext: () => boolean
  private running = false

  constructor(client: MatrixClient, userId: string, keyStore: MatrixSecretStorageKeyStore, secureContext: () => boolean) {
    this.client = client
    this.userId = userId
    this.keyStore = keyStore
    this.secureContext = secureContext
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
    ])
    const backupTrust = backupInfo && typeof crypto.isKeyBackupTrusted === 'function'
      ? await crypto.isKeyBackupTrusted(backupInfo).catch(() => null)
      : null
    const cachedPrivateKeysCount = Object.values(crossSigning.privateKeysCachedLocally).filter(Boolean).length
    const backupSecretStored = Boolean(backupSecretStoredMap && Object.keys(backupSecretStoredMap).length > 0)
    const keyBackupTrusted = Boolean(backupTrust?.trusted)
    const backupPrivateKeyAvailable = Boolean(backupTrust?.matchesDecryptionKey || (storedBackupKey && keyBackupTrusted))
    const secretStorageKeyExists = Boolean(secretStorage.defaultKeyId)
    const secretStorageUnlocked = this.keyStore.hasCachedKey()
    const passphraseMetadataExists = Boolean(passphraseKey)
    return {
      crossSigningReady: Boolean(crossSigningReady && cachedPrivateKeysCount === 3),
      secretStorageReady: Boolean(secretStorageReady && secretStorageKeyExists),
      identityExists: Boolean(serverHasIdentity || (keys && Object.values(keys).some(Boolean))),
      cachedPrivateKeysCount,
      crossSigningInSecretStorage: Boolean(crossSigning.privateKeysInSecretStorage),
      secretStorageKeyExists,
      secretStorageUnlocked,
      backupSecretStored,
      backupPrivateKeyAvailable,
      passphraseMetadataExists,
      passphraseConfigured: Boolean(passphraseMetadataExists && (!backupInfo?.version || backupSecretStored)),
      keyBackupExists: Boolean(backupInfo?.version),
      keyBackupTrusted,
      keyBackupVersion: backupInfo?.version ?? null,
      crossSigning,
      secretStorage,
    }
  }

  async setup(prompts: SecuritySetupPrompts, restoreExistingKeys = false): Promise<SecuritySetupStatus> {
    if (this.running) throw new Error('Security setup is already in progress.')
    if (!this.secureContext()) throw new Error('Cross-signing and recovery setup require a secure browser context such as HTTPS or localhost.')
    this.running = true
    try {
      const crypto = this.requireCrypto()
      let status = await this.getStatus()
      if (status.crossSigningReady && status.secretStorageReady && !restoreExistingKeys) return status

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
      if (!status.crossSigningReady || !status.secretStorageReady) {
        throw new Error('Setup did not reach Matrix-ready state. Existing keys were preserved; review the status and retry or restore with your existing recovery key.')
      }
      return status
    } finally {
      this.running = false
    }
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
