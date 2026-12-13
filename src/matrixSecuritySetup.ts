import type { MatrixClient } from 'matrix-js-sdk'
import type {
  CrossSigningStatus,
  GeneratedSecretStorageKey,
  SecretStorageStatus,
} from 'matrix-js-sdk/lib/crypto-api/index.js'
import type { AuthDict, UIAuthCallback } from 'matrix-js-sdk/lib/interactive-auth.js'
import type { SecretStorageKeyDescription } from 'matrix-js-sdk/lib/secret-storage.js'
import { MatrixSecretStorageKeyStore } from './matrixSecretStorage.ts'
import { decodeRecoveryKey } from 'matrix-js-sdk/lib/crypto-api/recovery-key.js'

const PASSWORD_AUTH = 'm.login.password'

export type SecuritySetupStatus = {
  crossSigningReady: boolean
  secretStorageReady: boolean
  identityExists: boolean
  crossSigning: CrossSigningStatus
  secretStorage: SecretStorageStatus
}

export type SecuritySetupPrompts = {
  showNewRecoveryKey: (key: string) => Promise<boolean>
  requestRecoveryKey: (secretName: string) => Promise<string | null>
  requestPassword: (errorMessage?: string) => Promise<string | null>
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
    const [crossSigningReady, secretStorageReady, crossSigning, secretStorage, keys] = await Promise.all([
      crypto.isCrossSigningReady(),
      crypto.isSecretStorageReady(),
      crypto.getCrossSigningStatus(),
      crypto.getSecretStorageStatus(),
      crypto.getUserCrossSigningKeys(this.userId),
    ])
    return {
      crossSigningReady,
      secretStorageReady,
      identityExists: Boolean(serverHasIdentity || (keys && Object.values(keys).some(Boolean))),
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
      if (!status.secretStorageReady) {
        await this.keyStore.withRecoveryKeyPrompt(
          (keys, name) => this.requestAndCacheRecoveryKey(keys, name, prompts),
          () => crypto.bootstrapSecretStorage({
            createSecretStorageKey: async (): Promise<GeneratedSecretStorageKey> => {
              const generated = await crypto.createRecoveryKeyFromPassphrase()
              if (!generated.encodedPrivateKey) {
                generated.privateKey.fill(0)
                throw new Error('Matrix SDK did not provide a displayable recovery key.')
              }
              generated.keyInfo = { ...generated.keyInfo, name: 'SA Chat recovery key' }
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
    const input = await prompts.requestRecoveryKey(secretName)
    if (!input) return null
    const defaultKey = await this.client.secretStorage.getKey()
    if (!defaultKey) throw new Error('This account has no default Secret Storage key.')
    const [keyId, keyInfo] = defaultKey
    if (!Object.hasOwn(requestedKeys, keyId)) throw new Error('The account default recovery key was not requested by Matrix Secret Storage.')
    let decoded: Uint8Array<ArrayBuffer>
    try {
      decoded = decodeRecoveryKey(input.trim())
    } catch {
      throw new Error('That recovery key format is invalid. Check all characters and try again.')
    }
    try {
      if (!await this.client.secretStorage.checkKey(decoded, keyInfo)) throw new Error('That recovery key is incorrect.')
      this.keyStore.cacheSecretStorageKey(keyId, keyInfo, decoded)
      return [keyId, decoded.slice()]
    } finally {
      decoded.fill(0)
    }
  }

  private createPasswordAuthCallback(prompts: SecuritySetupPrompts): UIAuthCallback<void> {
    return async (makeRequest) => {
      try { return await makeRequest(null) }
      catch (error) {
        let currentError: unknown = error
        let attemptError: string | undefined
        for (let attempt = 0; attempt < 5; attempt += 1) {
          const details = currentError as {
            errcode?: unknown
            httpStatus?: unknown
            data?: { errcode?: unknown; error?: unknown; session?: unknown; flows?: Array<{ stages?: string[] }> }
          }
          const flows = details?.data?.flows
          const isUiaChallenge = (details?.errcode === 'M_UNAUTHORIZED' || details?.errcode === 'M_FORBIDDEN' || details?.httpStatus === 401)
            && Array.isArray(flows)
          if (!isUiaChallenge) throw currentError
          if (typeof details.data?.session !== 'string' || !details.data.session) {
            throw new Error('The homeserver did not provide an interactive authentication session.')
          }
          const supportsDummyOnly = flows.some((flow) => flow.stages?.length === 1 && flow.stages[0] === 'm.login.dummy')
          const supportsPassword = flows.some((flow) => flow.stages?.includes(PASSWORD_AUTH))
          if (supportsDummyOnly && !attemptError) {
            try {
              return await makeRequest({ type: 'm.login.dummy', session: details.data.session })
            } catch (dummyError) {
              currentError = dummyError
              continue
            }
          }
          if (!supportsPassword) {
            throw new Error('The homeserver requires an interactive authentication method SA Chat cannot complete. No authentication was bypassed.')
          }
          let password = await prompts.requestPassword(attemptError)
          if (!password) throw new Error('Cross-signing setup was cancelled during homeserver authentication.')
          const auth: AuthDict & { password?: string } = {
            type: PASSWORD_AUTH,
            identifier: { type: 'm.id.user', user: this.userId },
            password,
            session: details.data.session,
          }
          try {
            return await makeRequest(auth)
          } catch (retryError) {
            currentError = retryError
            const retryDetails = retryError as { errcode?: unknown; httpStatus?: unknown; data?: { errcode?: unknown; flows?: Array<{ stages?: string[] }> } }
            const canRetry = (retryDetails?.httpStatus === 401 || retryDetails?.errcode === 'M_FORBIDDEN' || retryDetails?.data?.errcode === 'M_FORBIDDEN')
              && Array.isArray(retryDetails?.data?.flows)
            if (!canRetry) throw retryError
            attemptError = 'Incorrect password. Please try again.'
          } finally {
            password = ''
            auth.password = ''
          }
        }
        throw currentError
      }
    }
  }

  private requireCrypto() {
    const crypto = this.client.getCrypto()
    if (!crypto) throw new Error('Rust Crypto is not initialized for this Matrix session.')
    return crypto
  }
}
