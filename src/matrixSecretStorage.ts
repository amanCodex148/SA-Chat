import type { MatrixClient } from 'matrix-js-sdk'
import type { CryptoCallbacks, GeneratedSecretStorageKey } from 'matrix-js-sdk/lib/crypto-api/index.js'
import { deriveRecoveryKeyFromPassphrase } from 'matrix-js-sdk/lib/crypto-api/key-passphrase.js'
import { decodeRecoveryKey } from 'matrix-js-sdk/lib/crypto-api/recovery-key.js'
import { SECRET_STORAGE_ALGORITHM_V1_AES, type PassphraseInfo, type SecretStorageKeyDescription } from 'matrix-js-sdk/lib/secret-storage.js'

type CachedKey = {
  keyId: string
  keyInfo: SecretStorageKeyDescription
  privateKey: Uint8Array<ArrayBuffer>
}

type RecoveryKeyPrompt = (
  keys: Record<string, SecretStorageKeyDescription>,
  secretName: string,
) => Promise<[string, Uint8Array<ArrayBuffer>] | null>

export function redactRecoveryDiagnostic(input: string): string {
  return input
    .replace(/[\u0000-\u001F\u007F]+/g, ' ')
    .replace(/https?:\/\/[^\s"'<>]+/gi, '[redacted-url]')
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]')
    .replace(/[@!#][^:\s]+:[^\s:]+(?::\d{1,5})?/g, '[redacted-id]')
    .replace(/\b(?:[A-Za-z0-9]{4}\s+){5,}[A-Za-z0-9]{1,4}\b/g, '[redacted-key]')
    .replace(/[A-Za-z0-9+/_-]{32,}={0,2}/g, '[redacted-secret]')
    .trim()
    .slice(0, 180)
}

/** Holds Secret Storage key bytes in memory for one MatrixClient only. */
export class MatrixSecretStorageKeyStore {
  private cachedKey: CachedKey | null = null
  private recoveryKeyPrompt: RecoveryKeyPrompt | null = null
  private promptChain: Promise<void> = Promise.resolve()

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
    let releaseQueue!: () => void
    const previousQueue = this.promptChain
    this.promptChain = new Promise<void>((resolve) => { releaseQueue = resolve })
    await previousQueue
    const previous = this.recoveryKeyPrompt
    this.recoveryKeyPrompt = prompt
    try { return await operation() }
    finally {
      this.recoveryKeyPrompt = previous
      releaseQueue()
    }
  }

  async validateAndCacheRecoveryKey(client: MatrixClient, encodedKey: string) {
    const matched = await tryUnlockSecretStorageWithRecoveryKey(client, this, encodedKey)
    if (!matched) {
      const defaultKey = await client.secretStorage.getKey()
      if (!defaultKey) throw new Error('This account has no default Secret Storage key to restore.')
      throw new Error('That recovery key does not match this account’s Secret Storage key.')
    }
    return matched
  }

  cacheSecretStorageKey(keyId: string, keyInfo: SecretStorageKeyDescription, privateKey: Uint8Array<ArrayBuffer>) {
    this.clear()
    this.cachedKey = { keyId, keyInfo, privateKey: privateKey.slice() }
  }

  hasCachedKey(keyId?: string) {
    if (!this.cachedKey) return false
    return keyId ? this.cachedKey.keyId === keyId : true
  }

  clear() {
    this.cachedKey?.privateKey.fill(0)
    this.cachedKey = null
  }
}

export type RecoveryKeyAttemptPrompt = (secretName: string, errorMessage?: string) => Promise<string | null>

export type SecretStorageInspection = {
  defaultKeyId: string | null
  defaultKeyHasPassphrase: boolean
  secretKeyIds: Record<string, string[]>
  activePassphraseKeyIds: string[]
  orphanedKeyIds: string[]
  hasMultipleKeyIds: boolean
}

const INSPECTED_SECRETS = [
  'm.cross_signing.master',
  'm.cross_signing.self_signing',
  'm.cross_signing.user_signing',
  'm.megolm_backup.v1',
] as const

/**
 * Inspect live homeserver Secret Storage account data for the active default key ID,
 * exact key IDs encrypting core secrets, active passphrase key metadata, and orphaned key IDs.
 * Never returns or logs key material.
 */
export async function inspectSecretStorageState(
  client: MatrixClient,
): Promise<SecretStorageInspection> {
  const defaultTuple = await client.secretStorage?.getKey?.().catch(() => null) ?? null
  const defaultKeyId = defaultTuple ? defaultTuple[0] : null
  const defaultKeyHasPassphrase = Boolean(
    defaultTuple && isValidPassphraseInfo(defaultTuple[1]?.passphrase),
  )

  const secretKeyIds: Record<string, string[]> = {}
  const activePassphraseKeyIds = new Set<string>()
  const orphanedKeyIds = new Set<string>()
  const allSeenKeyIds = new Set<string>()

  if (defaultKeyId) {
    allSeenKeyIds.add(defaultKeyId)
    if (defaultKeyHasPassphrase) activePassphraseKeyIds.add(defaultKeyId)
  }

  for (const secretName of INSPECTED_SECRETS) {
    const storedMap = typeof client.secretStorage?.isStored === 'function'
      ? await client.secretStorage.isStored(secretName).catch(() => null)
      : null
    const keyIds = storedMap ? Object.keys(storedMap) : []
    secretKeyIds[secretName] = keyIds
    for (const keyId of keyIds) {
      allSeenKeyIds.add(keyId)
      const info = storedMap?.[keyId]
      if (info && isValidPassphraseInfo(info.passphrase)) {
        activePassphraseKeyIds.add(keyId)
      }
      if (defaultKeyId && keyId !== defaultKeyId) {
        orphanedKeyIds.add(keyId)
      }
    }
  }

  return {
    defaultKeyId,
    defaultKeyHasPassphrase,
    secretKeyIds,
    activePassphraseKeyIds: Array.from(activePassphraseKeyIds),
    orphanedKeyIds: Array.from(orphanedKeyIds),
    hasMultipleKeyIds: allSeenKeyIds.size > 1,
  }
}

/**
 * Verify that a specific secret is encrypted under the given Secret Storage key ID
 * with valid ciphertext metadata and a matching supported key description.
 */
export async function isSecretEncryptedWithKey(
  client: MatrixClient,
  secretName: string,
  keyId: string | null,
): Promise<boolean> {
  if (!keyId || typeof client.secretStorage?.isStored !== 'function') return false
  const storedMap = await client.secretStorage.isStored(secretName as typeof INSPECTED_SECRETS[number]).catch(() => null)
  return Boolean(storedMap && Object.hasOwn(storedMap, keyId))
}

/**
 * Collect all known Secret Storage key descriptions (default plus keys referenced by
 * cross-signing or backup secrets).
 */
export async function collectSecretStorageKeyCandidates(
  client: MatrixClient,
): Promise<Record<string, SecretStorageKeyDescription>> {
  const candidates = await collectAllSecretStorageKeys(client)
  return Object.fromEntries(candidates.entries())
}

/**
 * Prompt for and validate a Matrix Secret Storage recovery key, retrying on
 * invalid format or mismatched key up to `maxAttempts` times without replacing or logging secrets.
 * By default checks the account's default key; when `allowNonDefaultKeys` is enabled, also
 * accepts any verified key present in `requestedKeys`.
 */
export async function unlockSecretStorageWithRecoveryPrompt(
  client: MatrixClient,
  keyStore: MatrixSecretStorageKeyStore,
  requestedKeys: Record<string, SecretStorageKeyDescription>,
  secretName: string,
  requestRecoveryKey: RecoveryKeyAttemptPrompt,
  options: { maxAttempts?: number; allowNonDefaultKeys?: boolean } = {},
): Promise<[string, Uint8Array<ArrayBuffer>] | null> {
  const maxAttempts = options.maxAttempts ?? 1
  const allowNonDefaultKeys = options.allowNonDefaultKeys ?? false
  let attemptError: string | undefined

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const input = await requestRecoveryKey(secretName, attemptError)
    if (!input) return null

    const candidateEntries: Array<[string, SecretStorageKeyDescription]> = []
    const defaultKey = await client.secretStorage.getKey()
    if (defaultKey && Object.hasOwn(requestedKeys, defaultKey[0])) {
      candidateEntries.push(defaultKey)
    } else if (!allowNonDefaultKeys) {
      if (!defaultKey) {
        throw new Error('This account has no default Secret Storage key.')
      }
      throw new Error('The account default recovery key was not requested by Matrix Secret Storage.')
    }

    if (allowNonDefaultKeys) {
      for (const [keyId, keyInfo] of Object.entries(requestedKeys)) {
        if (!defaultKey || keyId !== defaultKey[0]) {
          candidateEntries.push([keyId, keyInfo])
        }
      }
      if (candidateEntries.length === 0) {
        throw new Error('No matching Secret Storage keys are available to unlock.')
      }
    }

    let decoded: Uint8Array<ArrayBuffer>
    try {
      decoded = decodeRecoveryKey(input.trim())
    } catch {
      const error = new Error('That recovery key format is invalid. Check all characters and try again.')
      if (attempt + 1 >= maxAttempts) throw error
      attemptError = error.message
      continue
    }

    try {
      let matched: [string, SecretStorageKeyDescription] | null = null
      for (const [keyId, keyInfo] of candidateEntries) {
        if (await client.secretStorage.checkKey(decoded, keyInfo)) {
          matched = [keyId, keyInfo]
          break
        }
      }
      if (!matched) {
        const error = new Error('That recovery key is incorrect.')
        if (attempt + 1 >= maxAttempts) throw error
        attemptError = error.message
        continue
      }
      keyStore.cacheSecretStorageKey(matched[0], matched[1], decoded)
      return [matched[0], decoded.slice()]
    } finally {
      decoded.fill(0)
    }
  }

  return null
}

const stores = new WeakMap<MatrixClient, MatrixSecretStorageKeyStore>()

export type SecretStorageKeyMatch = {
  keyId: string
  keyInfo: SecretStorageKeyDescription
}

async function collectAllSecretStorageKeys(client: MatrixClient): Promise<Map<string, SecretStorageKeyDescription>> {
  const candidates = new Map<string, SecretStorageKeyDescription>()
  const defaultTuple = await client.secretStorage.getKey().catch(() => null)
  if (defaultTuple) {
    candidates.set(defaultTuple[0], defaultTuple[1])
  }
  for (const secretName of ['m.megolm_backup.v1', 'm.cross_signing.master'] as const) {
    const stored = await client.secretStorage.isStored(secretName).catch(() => null)
    if (stored) {
      for (const [keyId, info] of Object.entries(stored)) {
        if (info && !candidates.has(keyId)) candidates.set(keyId, info)
      }
    }
    if (typeof client.getAccountDataFromServer === 'function') {
      const rawSecret = await client.getAccountDataFromServer(secretName).catch(() => null) as { encrypted?: Record<string, unknown> } | null
      if (rawSecret?.encrypted && typeof rawSecret.encrypted === 'object') {
        for (const keyId of Object.keys(rawSecret.encrypted)) {
          if (!candidates.has(keyId)) {
            const keyTuple = await client.secretStorage.getKey(keyId).catch(() => null)
            if (keyTuple) candidates.set(keyTuple[0], keyTuple[1])
          }
        }
      }
    }
  }
  return candidates
}

/**
 * Attempt to unlock any matching Secret Storage key (default or non-default) using an encoded
 * recovery key. Returns the matched key descriptor or `null` if the key does not match Secret Storage.
 */
export async function tryUnlockSecretStorageWithRecoveryKey(
  client: MatrixClient,
  keyStore: MatrixSecretStorageKeyStore,
  encodedKey: string,
): Promise<SecretStorageKeyMatch | null> {
  const privateKey = decodeRecoveryKey(encodedKey.trim())
  try {
    const candidates = await collectAllSecretStorageKeys(client)
    for (const [keyId, keyInfo] of candidates.entries()) {
      if (await client.secretStorage.checkKey(privateKey, keyInfo)) {
        keyStore.cacheSecretStorageKey(keyId, keyInfo, privateKey)
        return { keyId, keyInfo }
      }
    }
    return null
  } finally {
    privateKey.fill(0)
  }
}

export type PassphraseKeyDescriptor = {
  keyId: string
  keyInfo: SecretStorageKeyDescription
  passphrase: PassphraseInfo
}

export function isValidPassphraseInfo(info: unknown): info is PassphraseInfo {
  if (!info || typeof info !== 'object') return false
  const candidate = info as Partial<PassphraseInfo>
  if (candidate.algorithm !== 'm.pbkdf2') return false
  if (typeof candidate.salt !== 'string' || !candidate.salt) return false
  if (typeof candidate.iterations !== 'number' || !Number.isFinite(candidate.iterations) || candidate.iterations <= 0) {
    return false
  }
  if (candidate.bits !== undefined && (typeof candidate.bits !== 'number' || !Number.isFinite(candidate.bits) || candidate.bits <= 0)) {
    return false
  }
  return true
}

/**
 * Inspect Secret Storage key metadata on the Matrix account (checking default key plus
 * keys referenced by encrypted cross-signing or backup secrets) to locate any key
 * with valid PBKDF2 passphrase derivation parameters.
 */
export async function findPassphraseSecretStorageKey(
  client: MatrixClient,
  requestedKeys?: Record<string, SecretStorageKeyDescription>,
): Promise<PassphraseKeyDescriptor | null> {
  const candidates = new Map<string, SecretStorageKeyDescription>()

  if (requestedKeys) {
    for (const [keyId, info] of Object.entries(requestedKeys)) {
      if (info) candidates.set(keyId, info)
    }
  }

  const defaultTuple = await client.secretStorage.getKey().catch(() => null)
  if (defaultTuple) {
    candidates.set(defaultTuple[0], defaultTuple[1])
  }

  for (const secretName of ['m.megolm_backup.v1', 'm.cross_signing.master'] as const) {
    const stored = await client.secretStorage.isStored(secretName).catch(() => null)
    if (stored) {
      for (const [keyId, info] of Object.entries(stored)) {
        if (info && !candidates.has(keyId)) candidates.set(keyId, info)
      }
    }
    if (typeof client.getAccountDataFromServer === 'function') {
      const rawSecret = await client.getAccountDataFromServer(secretName).catch(() => null) as { encrypted?: Record<string, unknown> } | null
      if (rawSecret?.encrypted && typeof rawSecret.encrypted === 'object') {
        for (const keyId of Object.keys(rawSecret.encrypted)) {
          if (!candidates.has(keyId)) {
            const keyTuple = await client.secretStorage.getKey(keyId).catch(() => null)
            if (keyTuple) candidates.set(keyTuple[0], keyTuple[1])
          }
        }
      }
    }
  }

  for (const [keyId, keyInfo] of candidates.entries()) {
    if (keyInfo.algorithm && keyInfo.algorithm !== SECRET_STORAGE_ALGORITHM_V1_AES) continue
    if (isValidPassphraseInfo(keyInfo.passphrase)) {
      return { keyId, keyInfo, passphrase: keyInfo.passphrase }
    }
  }
  return null
}

/**
 * Unlock Secret Storage using a user-entered encryption recovery passphrase, deriving the
 * key strictly from server key metadata (`salt`, `iterations`, `bits`) without logging or persisting it.
 */
export async function unlockSecretStorageWithPassphrase(
  client: MatrixClient,
  keyStore: MatrixSecretStorageKeyStore,
  passphrase: string,
  options: { requestedKeys?: Record<string, SecretStorageKeyDescription> } = {},
): Promise<[string, Uint8Array<ArrayBuffer>]> {
  const trimmed = passphrase
  if (!trimmed) {
    throw new Error('Enter your encryption recovery passphrase.')
  }
  const descriptor = await findPassphraseSecretStorageKey(client, options.requestedKeys)
  if (!descriptor) {
    throw new Error('This account uses a randomly generated recovery key without a configured passphrase. Recover using your Matrix recovery key or add dual passphrase recovery from an existing unlocked device.')
  }

  const derived = await deriveRecoveryKeyFromPassphrase(
    trimmed,
    descriptor.passphrase.salt,
    descriptor.passphrase.iterations,
    descriptor.passphrase.bits,
  )
  try {
    const matches = await client.secretStorage.checkKey(derived, descriptor.keyInfo)
    if (!matches) {
      throw new Error('That recovery passphrase does not match this account’s encryption recovery key.')
    }
    keyStore.cacheSecretStorageKey(descriptor.keyId, descriptor.keyInfo, derived)
    return [descriptor.keyId, derived.slice()]
  } finally {
    derived.fill(0)
  }
}

export type PassphraseMigrationResult = {
  passphraseKeyId: string
  preservedDefaultKeyId: string
  migratedSecrets: string[]
  encodedPassphraseRecoveryKey?: string
}

/**
 * Safely add a passphrase-derived Secret Storage key alongside an existing random recovery key
 * after unlocking and verifying all existing cross-signing and key-backup secrets first.
 * Both the original recovery key and the new passphrase remain capable of decrypting the secrets.
 */
export async function addPassphraseToExistingSecretStorage(
  client: MatrixClient,
  keyStore: MatrixSecretStorageKeyStore,
  existingRecoveryKey: string,
  newPassphrase: string,
): Promise<PassphraseMigrationResult> {
  if (newPassphrase.trim().length < 12) {
    throw new Error('Choose an encryption recovery passphrase with at least 12 characters.')
  }
  const crypto = client.getCrypto()
  if (!crypto) throw new Error('Rust Crypto is not initialized for this Matrix session.')

  const defaultTuple = await client.secretStorage.getKey()
  if (!defaultTuple) {
    throw new Error('Set up Secret Storage with an initial recovery key before adding a passphrase.')
  }
  const [defaultKeyId, defaultKeyInfo] = defaultTuple

  let decodedExisting: Uint8Array<ArrayBuffer>
  try {
    decodedExisting = decodeRecoveryKey(existingRecoveryKey.trim())
  } catch {
    throw new Error('The current recovery key format is invalid.')
  }

  const decryptedSecrets = new Map<string, string>()
  let generated: GeneratedSecretStorageKey | null = null
  try {
    const valid = await client.secretStorage.checkKey(decodedExisting, defaultKeyInfo)
    if (!valid) {
      throw new Error('The current recovery key is incorrect.')
    }
    keyStore.cacheSecretStorageKey(defaultKeyId, defaultKeyInfo, decodedExisting)

    const secretNames = [
      'm.cross_signing.master',
      'm.cross_signing.self_signing',
      'm.cross_signing.user_signing',
      'm.megolm_backup.v1',
    ] as const
    for (const secretName of secretNames) {
      const value = await client.secretStorage.get(secretName)
      if (typeof value === 'string' && value.length > 0) {
        decryptedSecrets.set(secretName, value)
      }
    }

    if (!decryptedSecrets.has('m.cross_signing.master') || !decryptedSecrets.has('m.cross_signing.self_signing') || !decryptedSecrets.has('m.cross_signing.user_signing')) {
      throw new Error('Could not unlock all existing cross-signing secrets with that recovery key. No changes were made.')
    }

    const existingBackup = await crypto.getKeyBackupInfo()
    if (existingBackup && !decryptedSecrets.has('m.megolm_backup.v1')) {
      throw new Error('A server key backup exists, but its decryption key was not stored in Secret Storage. Restore or upload backup keys before migrating.')
    }
    if (existingBackup) {
      await crypto.loadSessionBackupPrivateKeyFromSecretStorage()
    }

    const created = await crypto.createRecoveryKeyFromPassphrase(newPassphrase)
    generated = created
    if (!created.keyInfo?.passphrase) {
      throw new Error('Matrix SDK did not return PBKDF2 derivation metadata for the passphrase.')
    }

    const added = await client.secretStorage.addKey(SECRET_STORAGE_ALGORITHM_V1_AES, {
      passphrase: created.keyInfo.passphrase,
      name: 'SA Chat recovery passphrase',
      key: created.privateKey,
    })
    const verifiedNewKey = await client.secretStorage.checkKey(created.privateKey, added.keyInfo)
    if (!verifiedNewKey) {
      throw new Error('Newly added passphrase key failed self-verification; existing secrets were left untouched.')
    }

    const dualKeyIds = [defaultKeyId, added.keyId]
    const migratedSecrets: string[] = []
    const newPrivateKey = created.privateKey
    await keyStore.withRecoveryKeyPrompt(
      async (requestedKeys) => {
        if (Object.hasOwn(requestedKeys, added.keyId)) {
          return [added.keyId, newPrivateKey.slice()]
        }
        if (Object.hasOwn(requestedKeys, defaultKeyId)) {
          return [defaultKeyId, decodedExisting.slice()]
        }
        return null
      },
      async () => {
        try {
          for (const [secretName, plaintextSecret] of decryptedSecrets.entries()) {
            await client.secretStorage.store(secretName, plaintextSecret, dualKeyIds)
            migratedSecrets.push(secretName)
          }
        } catch (error) {
          const rawDetail = error instanceof Error && error.message ? error.message : 'Server rejected secret update.'
          const detail = redactRecoveryDiagnostic(rawDetail) || 'Server rejected secret update.'
          throw new Error(
            `Recovery passphrase migration stopped after updating ${migratedSecrets.length} of ${decryptedSecrets.size} secrets (${detail}). Your existing recovery key remains valid; retry the migration when connected.`,
          )
        }
      },
    )

    return {
      passphraseKeyId: added.keyId,
      preservedDefaultKeyId: defaultKeyId,
      migratedSecrets,
      ...(created.encodedPrivateKey ? { encodedPassphraseRecoveryKey: created.encodedPrivateKey } : {}),
    }
  } finally {
    decodedExisting.fill(0)
    decryptedSecrets.clear()
    generated?.privateKey.fill(0)
  }
}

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
