import type { MatrixClient } from 'matrix-js-sdk'
import type { CryptoCallbacks } from 'matrix-js-sdk/lib/crypto-api/index.js'
import type { SecretStorageKeyDescription } from 'matrix-js-sdk/lib/secret-storage.js'
import { decodeRecoveryKey } from 'matrix-js-sdk/lib/crypto-api/recovery-key.js'

type CachedKey = {
  keyId: string
  keyInfo: SecretStorageKeyDescription
  privateKey: Uint8Array<ArrayBuffer>
}

type RecoveryKeyPrompt = (
  keys: Record<string, SecretStorageKeyDescription>,
  secretName: string,
) => Promise<[string, Uint8Array<ArrayBuffer>] | null>

/** Holds Secret Storage key bytes in memory for one MatrixClient only. */
export class MatrixSecretStorageKeyStore {
  private cachedKey: CachedKey | null = null
  private recoveryKeyPrompt: RecoveryKeyPrompt | null = null

  readonly callbacks: CryptoCallbacks = {
    getSecretStorageKey: async ({ keys }, secretName) => {
      if (this.cachedKey && Object.hasOwn(keys, this.cachedKey.keyId)) {
        return [this.cachedKey.keyId, this.cachedKey.privateKey.slice()]
      }
      if (!this.recoveryKeyPrompt) return null
      return this.recoveryKeyPrompt(keys, secretName)
    },
    cacheSecretStorageKey: (keyId, keyInfo, key) => {
      this.clear()
      this.cachedKey = { keyId, keyInfo, privateKey: key.slice() }
    },
  }

  async withRecoveryKeyPrompt<T>(prompt: RecoveryKeyPrompt, operation: () => Promise<T>): Promise<T> {
    const previous = this.recoveryKeyPrompt
    this.recoveryKeyPrompt = prompt
    try { return await operation() }
    finally { this.recoveryKeyPrompt = previous }
  }

  async validateAndCacheRecoveryKey(client: MatrixClient, encodedKey: string) {
    const defaultKey = await client.secretStorage.getKey()
    if (!defaultKey) throw new Error('This account has no default Secret Storage key to restore.')
    const [keyId, keyInfo] = defaultKey
    const privateKey = decodeRecoveryKey(encodedKey.trim())
    try {
      if (!await client.secretStorage.checkKey(privateKey, keyInfo)) {
        throw new Error('That recovery key does not match this account’s default Secret Storage key.')
      }
      this.cacheSecretStorageKey(keyId, keyInfo, privateKey)
    } finally {
      privateKey.fill(0)
    }
  }

  cacheSecretStorageKey(keyId: string, keyInfo: SecretStorageKeyDescription, privateKey: Uint8Array<ArrayBuffer>) {
    this.clear()
    this.cachedKey = { keyId, keyInfo, privateKey: privateKey.slice() }
  }

  clear() {
    this.cachedKey?.privateKey.fill(0)
    this.cachedKey = null
  }
}

const stores = new WeakMap<MatrixClient, MatrixSecretStorageKeyStore>()

export function attachSecretStorageKeyStore(client: MatrixClient, store: MatrixSecretStorageKeyStore) {
  stores.set(client, store)
}

export function getSecretStorageKeyStore(client: MatrixClient) {
  return stores.get(client)
}

export function clearSecretStorageKeyStore(client: MatrixClient) {
  stores.get(client)?.clear()
  stores.delete(client)
}
