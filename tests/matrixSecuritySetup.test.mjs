import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { encodeRecoveryKey } from 'matrix-js-sdk/lib/crypto-api/recovery-key.js'
import { MatrixVerificationService } from '../src/matrixVerification.ts'
import { MatrixSecuritySetup, RecoveryOperationError } from '../src/matrixSecuritySetup.ts'
import { MatrixSecretStorageKeyStore } from '../src/matrixSecretStorage.ts'
import { withAccountRecoveryLock } from '../src/tabCoordinator.ts'

const userId = '@alice:example.test'
const keyId = 'default-key-id'
const privateKey = Uint8Array.from({ length: 32 }, (_, index) => index + 1)
const encodedKey = encodeRecoveryKey(privateKey)
const keyInfo = { algorithm: 'm.secret_storage.v1.aes-hmac-sha2', iv: 'iv', mac: 'mac', name: 'Test key' }
const cachedKeys = { masterKey: true, selfSigningKey: true, userSigningKey: true }
const emptyCachedKeys = { masterKey: false, selfSigningKey: false, userSigningKey: false }

function createHarness(initial = {}) {
  const state = {
    identityExists: false,
    crossSigningReady: false,
    secretStorageReady: false,
    publicKeysOnDevice: false,
    privateKeysInSecretStorage: false,
    privateKeysCachedLocally: { ...emptyCachedKeys },
    keyPresent: false,
    serverKey: privateKey.slice(),
    needsRecovery: false,
    interruptedOnce: false,
    ...initial,
  }
  const store = new MatrixSecretStorageKeyStore()
  const calls = { crossSigning: [], secretStorage: 0, generatedKeys: 0, trustedAssignments: 0 }
  const secretStorage = {
    getKey: async () => state.keyPresent ? [keyId, keyInfo] : null,
    checkKey: async (candidate) => candidate.length === state.serverKey.length && candidate.every((byte, index) => byte === state.serverKey[index]),
  }
  const crypto = {
    getUserDeviceInfo: async () => new Map([[userId, new Map([
      ['DEVICE_A', { deviceId: 'DEVICE_A' }],
      ['DEVICE_B', { deviceId: 'DEVICE_B' }],
    ])]]),
    isCrossSigningReady: async () => state.crossSigningReady,
    isSecretStorageReady: async () => state.secretStorageReady,
    getCrossSigningStatus: async () => ({
      publicKeysOnDevice: state.publicKeysOnDevice,
      privateKeysInSecretStorage: state.privateKeysInSecretStorage,
      privateKeysCachedLocally: { ...state.privateKeysCachedLocally },
    }),
    getSecretStorageStatus: async () => ({ ready: state.secretStorageReady, defaultKeyId: state.keyPresent ? keyId : null, secretStorageKeyValidityMap: {} }),
    getUserCrossSigningKeys: async () => state.identityExists ? { master_key: { usage: ['master'] } } : null,
    userHasCrossSigningKeys: async () => state.identityExists,
    bootstrapCrossSigning: async (options) => {
      calls.crossSigning.push(options)
      if (state.needsRecovery) {
        const unlocked = await store.callbacks.getSecretStorageKey({ keys: { [keyId]: keyInfo } }, 'm.cross_signing.master')
        assert.ok(unlocked)
      }
      if (options.authUploadDeviceSigningKeys) await options.authUploadDeviceSigningKeys(async (auth) => {
        assert.equal(auth, null)
        return undefined
      })
      state.identityExists = true
      state.publicKeysOnDevice = true
      state.privateKeysCachedLocally = { ...cachedKeys }
      state.crossSigningReady = true
    },
    bootstrapSecretStorage: async (options) => {
      calls.secretStorage += 1
      if (!state.keyPresent) {
        const generated = await options.createSecretStorageKey()
        calls.generatedKeys += 1
        state.keyPresent = true
        state.serverKey = generated.privateKey.slice()
        store.callbacks.cacheSecretStorageKey(keyId, keyInfo, generated.privateKey)
      }
      if (state.interruptedOnce) {
        state.interruptedOnce = false
        throw new Error('temporary homeserver failure')
      }
      state.privateKeysInSecretStorage = true
      state.secretStorageReady = true
    },
    createRecoveryKeyFromPassphrase: async () => ({ privateKey: privateKey.slice(), encodedPrivateKey: encodedKey, keyInfo: {} }),
    setDeviceVerified: async () => { calls.trustedAssignments += 1 },
  }
  const client = { getCrypto: () => crypto, secretStorage, getUserId: () => userId, getDeviceId: () => 'DEVICE_A' }
  const setup = new MatrixSecuritySetup(client, userId, store, () => true)
  const prompts = {
    showNewRecoveryKey: async () => true,
    requestRecoveryKey: async () => encodedKey,
    requestPassword: async () => 'test-password-not-persisted',
  }
  return { state, store, calls, crypto, client, setup, prompts }
}

test('detects an existing identity with inaccessible private keys and refuses replacement', async () => {
  const h = createHarness({ identityExists: true, publicKeysOnDevice: true })
  const status = await h.setup.getStatus()
  assert.equal(status.identityExists, true)
  await assert.rejects(h.setup.setup(h.prompts), /will not replace the identity/i)
  assert.equal(h.calls.crossSigning.length, 0)
  assert.equal(h.state.identityExists, true)
})

test('new Secret Storage key is not installed until the user acknowledges saving the recovery key', async () => {
  const h = createHarness({ identityExists: true, publicKeysOnDevice: true, crossSigningReady: true, privateKeysCachedLocally: { ...cachedKeys } })
  h.prompts.showNewRecoveryKey = async (key) => { assert.equal(key, encodedKey); return false }
  await assert.rejects(h.setup.setup(h.prompts), /cancelled before the recovery key was saved/i)
  assert.equal(h.calls.secretStorage, 1)
  assert.equal(h.state.keyPresent, false)
  assert.equal(h.state.secretStorageReady, false)
})

test('creates cross-signing with the SDK UIA callback, then sets up Secret Storage', async () => {
  const h = createHarness()
  const status = await h.setup.setup(h.prompts)
  assert.equal(status.crossSigningReady, true)
  assert.equal(status.secretStorageReady, true)
  assert.equal(h.calls.crossSigning.length, 1)
  assert.equal(h.calls.crossSigning[0].setupNewCrossSigning, undefined)
  assert.equal(typeof h.calls.crossSigning[0].authUploadDeviceSigningKeys, 'function')
  assert.equal(h.calls.secretStorage, 1)
  assert.equal(h.state.identityExists, true)
  assert.equal(h.calls.trustedAssignments, 0)
})

test('handles password UIA failure and retries on incorrect password before failing', async () => {
  const h = createHarness()
  let requestCount = 0
  let passwordPrompts = 0
  h.prompts.requestPassword = async (attemptError) => {
    passwordPrompts += 1
    if (passwordPrompts === 1) {
      assert.equal(attemptError, undefined)
      return 'wrong-password'
    }
    assert.match(attemptError, /incorrect password/i)
    return 'correct-password'
  }
  h.crypto.bootstrapCrossSigning = async (options) => {
    const callback = options.authUploadDeviceSigningKeys
    await callback(async (auth) => {
      requestCount += 1
      if (auth === null) {
        const error = new Error('UIA required')
        error.errcode = 'M_UNAUTHORIZED'
        error.httpStatus = 401
        error.data = { session: 'uia-session', flows: [{ stages: ['m.login.password'] }] }
        throw error
      }
      if (auth.password === 'wrong-password') {
        const error = new Error('Invalid password')
        error.errcode = 'M_FORBIDDEN'
        error.httpStatus = 401
        error.data = { errcode: 'M_FORBIDDEN', session: 'uia-session', flows: [{ stages: ['m.login.password'] }] }
        throw error
      }
      assert.equal(auth.type, 'm.login.password')
      assert.equal(auth.identifier.user, userId)
      assert.equal(auth.session, 'uia-session')
      h.state.identityExists = true
      h.state.publicKeysOnDevice = true
      h.state.privateKeysCachedLocally = { ...cachedKeys }
      h.state.crossSigningReady = true
    })
  }
  const status = await h.setup.setup(h.prompts)
  assert.equal(requestCount, 3)
  assert.equal(passwordPrompts, 2)
  assert.equal(status.crossSigningReady, true)
  assert.equal(status.secretStorageReady, true)
})

test('handles unrecoverable password UIA failure without bypassing authentication', async () => {
  const h = createHarness()
  let requestCount = 0
  h.crypto.bootstrapCrossSigning = async (options) => {
    const callback = options.authUploadDeviceSigningKeys
    await callback(async (auth) => {
      requestCount += 1
      if (auth === null) {
        const error = new Error('UIA required')
        error.errcode = 'M_UNAUTHORIZED'
        error.httpStatus = 401
        error.data = { session: 'uia-session', flows: [{ stages: ['m.login.password'] }] }
        throw error
      }
      assert.equal(auth.type, 'm.login.password')
      assert.equal(auth.identifier.user, userId)
      assert.equal(auth.session, 'uia-session')
      throw Object.assign(new Error('bad credentials'), { errcode: 'M_FORBIDDEN', httpStatus: 403 })
    })
  }
  await assert.rejects(h.setup.setup(h.prompts), /bad credentials/i)
  assert.equal(requestCount, 2)
  assert.equal(h.state.identityExists, false)
  assert.equal(h.calls.secretStorage, 0)
})

test('restores existing cross-signing keys through the Secret Storage recovery callback', async () => {
  const h = createHarness({
    identityExists: true,
    publicKeysOnDevice: true,
    privateKeysInSecretStorage: true,
    keyPresent: true,
    needsRecovery: true,
    secretStorageReady: true,
  })
  const status = await h.setup.setup(h.prompts, true)
  assert.equal(status.crossSigningReady, true)
  assert.equal(h.state.privateKeysCachedLocally.masterKey, true)
  assert.equal(h.calls.secretStorage, 0)
})

test('rejects an incorrect recovery key and leaves the existing identity untouched', async () => {
  const h = createHarness({ identityExists: true, publicKeysOnDevice: true, privateKeysInSecretStorage: true, keyPresent: true, needsRecovery: true, secretStorageReady: true })
  h.prompts.requestRecoveryKey = async () => 'not-a-recovery-key'
  await assert.rejects(h.setup.setup(h.prompts, true))
  assert.equal(h.state.identityExists, true)
  assert.equal(h.state.privateKeysCachedLocally.masterKey, false)
})

test('interrupted setup can retry without generating or replacing a second recovery key', async () => {
  const h = createHarness({ identityExists: true, publicKeysOnDevice: true, crossSigningReady: true, privateKeysCachedLocally: { ...cachedKeys }, interruptedOnce: true })
  await assert.rejects(h.setup.setup(h.prompts), /temporary homeserver failure/i)
  assert.equal(h.state.keyPresent, true)
  const status = await h.setup.setup(h.prompts)
  assert.equal(status.secretStorageReady, true)
  assert.equal(h.calls.generatedKeys, 1)
})

test('successful setup readiness is read from Matrix SDK state after re-instantiating the service', async () => {
  const h = createHarness()
  await h.setup.setup(h.prompts)
  const reloadedSetup = new MatrixSecuritySetup(h.client, userId, h.store, () => true)
  const status = await reloadedSetup.getStatus()
  assert.equal(status.crossSigningReady, true)
  assert.equal(status.secretStorageReady, true)
  assert.equal(h.calls.crossSigning.length, 1)
})

test('ready account with keys in Secret Storage can explicitly restore them onto a new device', async () => {
  const h = createHarness({ identityExists: true, publicKeysOnDevice: true, crossSigningReady: true, secretStorageReady: true, privateKeysInSecretStorage: true })
  const status = await h.setup.setup(h.prompts, true)
  assert.equal(status.crossSigningReady, true)
  assert.equal(h.calls.crossSigning.length, 1)
})

test('the existing own-device SAS flow succeeds after the account setup creates its required identity', async (t) => {
  const h = createHarness()
  h.crypto.requestOwnUserVerification = async () => {
    if (!h.state.identityExists) throw new Error('cannot request verification for this device when there is no existing cross-signing key')
    const request = new EventEmitter()
    Object.assign(request, {
      transactionId: 'setup-verification', roomId: undefined, initiatedByMe: true,
      otherUserId: userId, otherDeviceId: 'DEVICE_B', isSelfVerification: true,
      phase: 2, pending: true, timeout: 60000, methods: ['m.sas.v1'],
      chosenMethod: null, cancellationCode: null, verifier: undefined,
    })
    return request
  }
  const client = new EventEmitter()
  client.getCrypto = h.client.getCrypto
  client.getUserId = h.client.getUserId
  client.getDeviceId = h.client.getDeviceId
  client.getRoom = () => null
  const verification = new MatrixVerificationService(client, userId, 'DEVICE_A', { isSecureContext: () => true, onSnapshot: () => {} })
  verification.start()
  t.after(() => verification.dispose())
  await assert.rejects(verification.requestOwnUserVerification(), /no cross-signing identity yet/i)
  await h.setup.setup(h.prompts)
  const flowId = await verification.requestOwnUserVerification()
  assert.ok(flowId)
  assert.equal(verification.getSnapshot().flows[0].direction, 'outgoing')
  assert.equal(h.calls.trustedAssignments, 0)
})

test('P2-3: MatrixSecuritySetup fails closed when getKeyBackupInfo throws instead of creating a new backup', async () => {
  const h = createHarness({ crossSigningReady: true, secretStorageReady: false })
  let bootstrapCalls = 0
  h.crypto.getKeyBackupInfo = async () => { throw new Error('HTTP 500 Internal Server Error') }
  h.crypto.bootstrapSecretStorage = async () => { bootstrapCalls += 1 }
  await assert.rejects(
    () => h.setup.setup(h.prompts),
    /Could not verify whether an encrypted key backup already exists/i,
  )
  assert.equal(bootstrapCalls, 0)
})

test('replaceRecoveryKey rotates Secret Storage key while preserving cross-signing and existing backup', async () => {
  const newKeyId = 'new-key-id'
  const newKeyBytes = Uint8Array.from({ length: 32 }, (_, index) => index + 40)
  const newEncodedKey = encodeRecoveryKey(newKeyBytes)
  const secretKeyMap = {
    'm.cross_signing.master': { [keyId]: keyInfo },
    'm.cross_signing.self_signing': { [keyId]: keyInfo },
    'm.cross_signing.user_signing': { [keyId]: keyInfo },
    'm.megolm_backup.v1': { [keyId]: keyInfo },
  }
  let currentDefaultKeyId = keyId
  const h = createHarness({
    identityExists: true,
    publicKeysOnDevice: true,
    crossSigningReady: true,
    secretStorageReady: true,
    privateKeysInSecretStorage: true,
    privateKeysCachedLocally: { ...cachedKeys },
    keyPresent: true,
  })
  h.store.cacheSecretStorageKey(keyId, keyInfo, privateKey)
  h.client.secretStorage.getKey = async (requestedId) => {
    const id = requestedId ?? currentDefaultKeyId
    if (id === keyId || id === newKeyId) return [id, keyInfo]
    return null
  }
  h.crypto.getSecretStorageStatus = async () => ({
    ready: h.state.secretStorageReady,
    defaultKeyId: currentDefaultKeyId,
    secretStorageKeyValidityMap: {},
  })
  h.client.secretStorage.isStored = async (secretName) => secretKeyMap[secretName] ?? null
  h.crypto.getKeyBackupInfo = async () => ({ version: '3', algorithm: 'm.megolm_backup.v1.curve25519-aes-sha2' })
  h.crypto.isKeyBackupTrusted = async () => ({ trusted: true, matchesDecryptionKey: true })
  h.crypto.getSessionBackupPrivateKey = async () => Uint8Array.from({ length: 32 }, () => 7)
  h.crypto.createRecoveryKeyFromPassphrase = async () => ({
    privateKey: newKeyBytes.slice(),
    encodedPrivateKey: newEncodedKey,
    keyInfo: {},
  })

  let capturedOpts = null
  let shownKey = ''
  h.crypto.bootstrapSecretStorage = async (opts) => {
    capturedOpts = opts
    const generated = await opts.createSecretStorageKey()
    currentDefaultKeyId = newKeyId
    h.state.serverKey = generated.privateKey.slice()
    h.store.cacheSecretStorageKey(newKeyId, keyInfo, generated.privateKey)
    secretKeyMap['m.cross_signing.master'] = { [newKeyId]: keyInfo }
    secretKeyMap['m.cross_signing.self_signing'] = { [newKeyId]: keyInfo }
    secretKeyMap['m.cross_signing.user_signing'] = { [newKeyId]: keyInfo }
    secretKeyMap['m.megolm_backup.v1'] = { [newKeyId]: keyInfo }
    h.state.secretStorageReady = true
  }

  const verified = await h.setup.replaceRecoveryKey({
    showNewRecoveryKey: async (key) => { shownKey = key; return true },
    requestRecoveryKey: async () => encodedKey,
  })
  assert.equal(shownKey, newEncodedKey)
  assert.equal(capturedOpts.setupNewSecretStorage, true)
  assert.equal(capturedOpts.setupNewKeyBackup, false)
  assert.equal(h.calls.crossSigning.length, 0)
  assert.equal(verified.secretStorageReady, true)
  assert.equal(verified.crossSigningReady, true)
  assert.equal(verified.defaultKeyId, newKeyId)
  assert.equal(verified.backupSecretUnderDefaultKey, true)
  assert.equal(verified.crossSigningSecretsUnderDefaultKey, true)
  assert.equal(verified.keyBackupVersion, '3')
  assert.equal(h.setup.getLastOperationDiagnostic()?.state, 'completed')
})

test('replaceRecoveryKey aborts cleanly on cancel, blocks inaccessible backup, and redacts SDK errors', async () => {
  const h = createHarness({
    identityExists: true,
    publicKeysOnDevice: true,
    crossSigningReady: true,
    secretStorageReady: true,
    privateKeysInSecretStorage: true,
    privateKeysCachedLocally: { ...cachedKeys },
    keyPresent: true,
  })
  h.store.cacheSecretStorageKey(keyId, keyInfo, privateKey)
  h.client.secretStorage.isStored = async () => ({ [keyId]: keyInfo })
  h.crypto.getKeyBackupInfo = async () => ({ version: '2' })
  h.crypto.isKeyBackupTrusted = async () => ({ trusted: false, matchesDecryptionKey: false })
  h.crypto.getSessionBackupPrivateKey = async () => null

  // Inaccessible / non-matching backup must block replacement before mutation
  await assert.rejects(
    () => h.setup.replaceRecoveryKey({
      showNewRecoveryKey: async () => true,
      requestRecoveryKey: async () => encodedKey,
    }),
    (error) => {
      assert.ok(error instanceof RecoveryOperationError)
      assert.equal(error.diagnostic.state, 'failed_before_mutation')
      return /existing encrypted key backup cannot be verified as decryptable/i.test(error.message)
    },
  )

  // Non-null local key that does NOT match server backup must still be blocked (F-01)
  h.crypto.getSessionBackupPrivateKey = async () => Uint8Array.from({ length: 32 }, () => 9)
  await assert.rejects(
    () => h.setup.replaceRecoveryKey({
      showNewRecoveryKey: async () => true,
      requestRecoveryKey: async () => encodedKey,
    }),
    /cannot be verified as decryptable/i,
  )

  // Make backup match, then cancel new-key acknowledgement (0 writes)
  h.crypto.isKeyBackupTrusted = async () => ({ trusted: true, matchesDecryptionKey: true })
  h.crypto.bootstrapSecretStorage = async (opts) => {
    await opts.createSecretStorageKey()
    throw new Error('should not reach server')
  }
  await assert.rejects(
    () => h.setup.replaceRecoveryKey({
      showNewRecoveryKey: async () => false,
      requestRecoveryKey: async () => encodedKey,
    }),
    (error) => {
      assert.ok(error instanceof RecoveryOperationError)
      assert.equal(error.diagnostic.mutationStarted, false)
      assert.equal(error.diagnostic.state, 'failed_before_mutation')
      return /Replacement cancelled/i.test(error.message)
    },
  )

  // SDK error with secret-looking string must be redacted
  h.crypto.bootstrapSecretStorage = async () => {
    throw new Error(`SDK failed with token Bearer secretTokenValue12345678901234567890 and key ${encodedKey}`)
  }
  await assert.rejects(
    () => h.setup.replaceRecoveryKey({
      showNewRecoveryKey: async () => true,
      requestRecoveryKey: async () => encodedKey,
    }),
    (error) => {
      assert.doesNotMatch(error.message, /secretTokenValue/)
      assert.doesNotMatch(error.message, new RegExp(encodedKey.slice(0, 12)))
      return /Could not replace the recovery key/i.test(error.message)
    },
  )
})

test('resetLostRecoveryKey requires confirmation, preserves old backup by default, and prevents concurrent operations', async () => {
  const h = createHarness({
    identityExists: true,
    publicKeysOnDevice: true,
    crossSigningReady: false,
    secretStorageReady: true,
    privateKeysInSecretStorage: true,
    privateKeysCachedLocally: { ...emptyCachedKeys },
    keyPresent: true,
  })
  h.crypto.getKeyBackupInfo = async () => ({ version: '4' })
  h.crypto.isKeyBackupTrusted = async () => ({ trusted: false, matchesDecryptionKey: false })
  h.crypto.getSessionBackupPrivateKey = async () => null

  // Must refuse without explicit irreversible confirmation
  await assert.rejects(
    () => h.setup.resetLostRecoveryKey({
      showNewRecoveryKey: async () => true,
      confirmIrreversibleReset: false,
    }),
    /Explicit confirmation is required/i,
  )

  // Concurrent call must be blocked
  let currentDefaultKeyId = keyId
  h.client.secretStorage.getKey = async (id) => [(id ?? currentDefaultKeyId), keyInfo]
  h.crypto.getSecretStorageStatus = async () => ({
    ready: h.state.secretStorageReady,
    defaultKeyId: currentDefaultKeyId,
    secretStorageKeyValidityMap: {},
  })
  let capturedOpts = null
  let releaseKeyPrompt
  h.crypto.bootstrapSecretStorage = async (opts) => {
    capturedOpts = opts
    const generated = await opts.createSecretStorageKey()
    currentDefaultKeyId = 'reset-key-id'
    h.store.cacheSecretStorageKey('reset-key-id', keyInfo, generated.privateKey)
    h.state.secretStorageReady = true
  }
  const activeReset = h.setup.resetLostRecoveryKey({
    confirmIrreversibleReset: true,
    createNewBackup: false,
    showNewRecoveryKey: () => new Promise((resolve) => { releaseKeyPrompt = resolve }),
  })
  await new Promise((r) => setTimeout(r, 10))
  await assert.rejects(
    () => h.setup.resetLostRecoveryKey({ confirmIrreversibleReset: true, showNewRecoveryKey: async () => true }),
    /already in progress/i,
  )
  releaseKeyPrompt(true)
  const result = await activeReset

  assert.equal(capturedOpts.setupNewSecretStorage, true)
  assert.equal(capturedOpts.setupNewKeyBackup, false)
  assert.equal(result.preservedOldBackup, true)
  assert.equal(h.calls.crossSigning.length, 0)
  assert.ok(result.warnings.some((w) => /backup v4 was left intact/i.test(w)))
})

test('EncryptionRecoveryModal exposes Replace / Reset Recovery Key tab with explicit RESET confirmation and no storage persistence', () => {
  const modalSrc = fs.readFileSync(path.resolve('src/components/EncryptionRecoveryModal.tsx'), 'utf8')
  assert.match(modalSrc, /Replace \/ Reset Recovery Key/)
  assert.match(modalSrc, /Reset Secret Storage access/)
  assert.match(modalSrc, /new_key_installed_old_secrets_preserved/)
  assert.match(modalSrc, /DELETE BACKUP/)
  assert.match(modalSrc, /deleteAllKeyBackupVersions/)
  assert.doesNotMatch(modalSrc, /resetCreateNewBackup/)
  assert.match(modalSrc, /handleReplaceKeyBackupDestructively/)
  assert.match(modalSrc, /handleReplaceRecoveryKey/)
  assert.match(modalSrc, /handleResetLostRecoveryKey/)
  assert.match(modalSrc, /Type <code>RESET<\/code> to confirm/)
  assert.match(modalSrc, /otherTrustedDeviceCount > 0/)
  assert.match(modalSrc, /pendingManagePrompt\.current/)
  assert.match(modalSrc, /beforeunload/)
  assert.match(modalSrc, /clipboard history/i)
  assert.match(modalSrc, /JavaScript strings cannot be guaranteed zeroed/i)
  assert.match(modalSrc, /allowPassphraseReplacement/)
  assert.match(modalSrc, /event\.key === 'Escape'/)
  assert.doesNotMatch(modalSrc, /localStorage\.setItem|sessionStorage\.setItem/)
})

test('F-01: replaceRecoveryKey detects silent SDK backup-save no-op when old key ID persists', async () => {
  const newKeyId = 'new-key-id'
  let currentDefaultKeyId = keyId
  const secretKeyMap = {
    'm.cross_signing.master': { [keyId]: keyInfo },
    'm.cross_signing.self_signing': { [keyId]: keyInfo },
    'm.cross_signing.user_signing': { [keyId]: keyInfo },
    'm.megolm_backup.v1': { [keyId]: keyInfo },
  }
  const h = createHarness({
    identityExists: true,
    publicKeysOnDevice: true,
    crossSigningReady: true,
    secretStorageReady: true,
    privateKeysInSecretStorage: true,
    privateKeysCachedLocally: { ...cachedKeys },
    keyPresent: true,
  })
  h.store.cacheSecretStorageKey(keyId, keyInfo, privateKey)
  h.client.secretStorage.getKey = async (id) => [(id ?? currentDefaultKeyId), keyInfo]
  h.client.secretStorage.isStored = async (name) => secretKeyMap[name] ?? null
  h.crypto.getSecretStorageStatus = async () => ({ ready: true, defaultKeyId: currentDefaultKeyId, secretStorageKeyValidityMap: {} })
  h.crypto.getKeyBackupInfo = async () => ({ version: '5' })
  h.crypto.isKeyBackupTrusted = async () => ({ trusted: true, matchesDecryptionKey: true })
  h.crypto.bootstrapSecretStorage = async (opts) => {
    const generated = await opts.createSecretStorageKey()
    currentDefaultKeyId = newKeyId
    h.store.cacheSecretStorageKey(newKeyId, keyInfo, generated.privateKey)
    secretKeyMap['m.cross_signing.master'] = { [newKeyId]: keyInfo }
    secretKeyMap['m.cross_signing.self_signing'] = { [newKeyId]: keyInfo }
    secretKeyMap['m.cross_signing.user_signing'] = { [newKeyId]: keyInfo }
    // Simulate silent saveBackupKeyToStorage() no-op: m.megolm_backup.v1 stays under OLD keyId!
  }

  await assert.rejects(
    () => h.setup.replaceRecoveryKey({ showNewRecoveryKey: async () => true, requestRecoveryKey: async () => encodedKey }),
    (error) => {
      assert.ok(error instanceof RecoveryOperationError)
      assert.equal(error.diagnostic.state, 'partially_completed')
      assert.equal(error.diagnostic.secretsVerifiedUnderDefaultKey['m.megolm_backup.v1'], false)
      assert.ok(error.diagnostic.orphanedKeyIds.includes(keyId))
      return /NOT encrypted under the new default key ID/i.test(error.message)
    },
  )
})

test('F-01: replaceRecoveryKey detects unexpected backup version change mid-operation', async () => {
  const newKeyId = 'new-key-id'
  let currentDefaultKeyId = keyId
  let backupVersion = '3'
  const secretKeyMap = {
    'm.cross_signing.master': { [keyId]: keyInfo },
    'm.cross_signing.self_signing': { [keyId]: keyInfo },
    'm.cross_signing.user_signing': { [keyId]: keyInfo },
    'm.megolm_backup.v1': { [keyId]: keyInfo },
  }
  const h = createHarness({
    identityExists: true,
    publicKeysOnDevice: true,
    crossSigningReady: true,
    secretStorageReady: true,
    privateKeysInSecretStorage: true,
    privateKeysCachedLocally: { ...cachedKeys },
    keyPresent: true,
  })
  h.store.cacheSecretStorageKey(keyId, keyInfo, privateKey)
  h.client.secretStorage.getKey = async (id) => [(id ?? currentDefaultKeyId), keyInfo]
  h.client.secretStorage.isStored = async (name) => secretKeyMap[name] ?? null
  h.crypto.getSecretStorageStatus = async () => ({ ready: true, defaultKeyId: currentDefaultKeyId, secretStorageKeyValidityMap: {} })
  h.crypto.getKeyBackupInfo = async () => ({ version: backupVersion })
  h.crypto.isKeyBackupTrusted = async () => ({ trusted: true, matchesDecryptionKey: true })
  h.crypto.bootstrapSecretStorage = async (opts) => {
    const generated = await opts.createSecretStorageKey()
    currentDefaultKeyId = newKeyId
    backupVersion = '4'
    h.store.cacheSecretStorageKey(newKeyId, keyInfo, generated.privateKey)
    for (const k of Object.keys(secretKeyMap)) secretKeyMap[k] = { [newKeyId]: keyInfo }
  }

  await assert.rejects(
    () => h.setup.replaceRecoveryKey({ showNewRecoveryKey: async () => true, requestRecoveryKey: async () => encodedKey }),
    (error) => {
      assert.ok(error instanceof RecoveryOperationError)
      assert.equal(error.diagnostic.state, 'partially_completed')
      assert.match(error.message, /backup version changed unexpectedly from v3 to v4/i)
      return true
    },
  )
})

test('F-02: ambiguous post-mutation error sets outcome_unknown or partially_completed and advises keeping both keys', async () => {
  let currentDefaultKeyId = keyId
  const h = createHarness({
    identityExists: true,
    publicKeysOnDevice: true,
    crossSigningReady: true,
    secretStorageReady: true,
    privateKeysInSecretStorage: true,
    privateKeysCachedLocally: { ...cachedKeys },
    keyPresent: true,
  })
  h.store.cacheSecretStorageKey(keyId, keyInfo, privateKey)
  h.client.secretStorage.getKey = async () => [currentDefaultKeyId, keyInfo]
  h.client.secretStorage.isStored = async () => ({ [keyId]: keyInfo })
  h.crypto.getSecretStorageStatus = async () => ({ ready: true, defaultKeyId: currentDefaultKeyId, secretStorageKeyValidityMap: {} })
  h.crypto.bootstrapSecretStorage = async (opts) => {
    await opts.createSecretStorageKey()
    currentDefaultKeyId = 'partial-new-key'
    throw new Error('network timeout')
  }

  await assert.rejects(
    () => h.setup.replaceRecoveryKey({ showNewRecoveryKey: async () => true, requestRecoveryKey: async () => encodedKey }),
    (error) => {
      assert.ok(error instanceof RecoveryOperationError)
      assert.equal(error.diagnostic.state, 'partially_completed')
      assert.equal(error.diagnostic.mutationStarted, true)
      assert.match(error.diagnostic.retainKeyGuidance, /BOTH your previous recovery key and the newly displayed recovery key/i)
      return /Do not blindly retry/i.test(error.message)
    },
  )
})

test('F-05: replaceRecoveryKey blocks silently dropping PBKDF2 passphrase recovery unless explicitly allowed', async () => {
  const passKeyInfo = {
    algorithm: 'm.secret_storage.v1.aes-hmac-sha2',
    iv: 'iv',
    mac: 'mac',
    passphrase: { algorithm: 'm.pbkdf2', salt: 'salt', iterations: 100000, bits: 256 },
  }
  const newKeyId = 'new-key-id'
  let currentDefaultKeyId = keyId
  const secretKeyMap = {
    'm.cross_signing.master': { [keyId]: passKeyInfo },
    'm.cross_signing.self_signing': { [keyId]: passKeyInfo },
    'm.cross_signing.user_signing': { [keyId]: passKeyInfo },
  }
  const h = createHarness({
    identityExists: true,
    publicKeysOnDevice: true,
    crossSigningReady: true,
    secretStorageReady: true,
    privateKeysInSecretStorage: true,
    privateKeysCachedLocally: { ...cachedKeys },
    keyPresent: true,
  })
  h.store.cacheSecretStorageKey(keyId, passKeyInfo, privateKey)
  h.client.secretStorage.getKey = async (id) => [(id ?? currentDefaultKeyId), passKeyInfo]
  h.client.secretStorage.isStored = async (name) => secretKeyMap[name] ?? null
  h.crypto.getSecretStorageStatus = async () => ({ ready: true, defaultKeyId: currentDefaultKeyId, secretStorageKeyValidityMap: {} })
  h.crypto.bootstrapSecretStorage = async (opts) => {
    const generated = await opts.createSecretStorageKey()
    currentDefaultKeyId = newKeyId
    h.store.cacheSecretStorageKey(newKeyId, keyInfo, generated.privateKey)
    for (const k of Object.keys(secretKeyMap)) secretKeyMap[k] = { [newKeyId]: keyInfo }
  }

  await assert.rejects(
    () => h.setup.replaceRecoveryKey({ showNewRecoveryKey: async () => true, requestRecoveryKey: async () => encodedKey }),
    (error) => {
      assert.ok(error instanceof RecoveryOperationError)
      assert.equal(error.diagnostic.state, 'failed_before_mutation')
      return /remove passphrase recovery/i.test(error.message)
    },
  )

  const verified = await h.setup.replaceRecoveryKey({
    showNewRecoveryKey: async () => true,
    requestRecoveryKey: async () => encodedKey,
    allowPassphraseReplacement: true,
  })
  assert.equal(verified.defaultKeyId, newKeyId)
})

test('F-03: withAccountRecoveryLock enforces fail-fast mutual exclusion and recovers after lease expiry', async () => {
  const backing = new Map()
  const storage = {
    getItem: (k) => backing.get(k) ?? null,
    setItem: (k, v) => backing.set(k, v),
    removeItem: (k) => backing.delete(k),
  }
  let currentTime = 1_000
  const identity = { homeserver: 'https://chat.example.test', userId }
  let releaseFirst
  let signalEntered
  const entered = new Promise((resolve) => { signalEntered = resolve })
  const firstPromise = withAccountRecoveryLock(
    identity,
    async () => {
      signalEntered()
      await new Promise((r) => { releaseFirst = r })
      return 'tab-a'
    },
    { locks: null, localStorage: storage, tabId: 'tab-a', leaseTtlMs: 500, now: () => currentTime },
  )
  await entered

  // Second tab must fail fast while lease is active
  await assert.rejects(
    () => withAccountRecoveryLock(
      identity,
      async () => 'tab-b',
      { locks: null, localStorage: storage, tabId: 'tab-b', leaseTtlMs: 500, now: () => currentTime + 100 },
    ),
    /Another browser tab is already managing recovery keys/i,
  )

  releaseFirst()
  assert.equal(await firstPromise, 'tab-a')

  // Expired abandoned lease must be reclaimable
  backing.set(
    'sa-chat:recovery:https___chat_example_test__alice_example_test',
    JSON.stringify({ tabId: 'dead-tab', expiresAt: currentTime - 10 }),
  )
  const reclaimed = await withAccountRecoveryLock(
    identity,
    async () => 'tab-b-ok',
    { locks: null, localStorage: storage, tabId: 'tab-b', leaseTtlMs: 500, now: () => currentTime },
  )
  assert.equal(reclaimed, 'tab-b-ok')
})

test('F-03: sessionGuard aborts recovery before server mutation when account changes or signs out', async () => {
  let active = true
  const h = createHarness({
    identityExists: true,
    publicKeysOnDevice: true,
    crossSigningReady: true,
    secretStorageReady: true,
    privateKeysInSecretStorage: true,
    privateKeysCachedLocally: { ...cachedKeys },
    keyPresent: true,
  })
  const guardedSetup = new MatrixSecuritySetup(h.client, userId, h.store, () => true, {
    sessionGuard: () => active,
  })
  h.store.cacheSecretStorageKey(keyId, keyInfo, privateKey)
  let serverMutated = false
  h.crypto.bootstrapSecretStorage = async (opts) => {
    await opts.createSecretStorageKey()
    serverMutated = true
  }

  await assert.rejects(
    () => guardedSetup.replaceRecoveryKey({
      showNewRecoveryKey: async () => {
        active = false // Simulate logout / account switch mid-prompt
        return true
      },
      requestRecoveryKey: async () => encodedKey,
    }),
    /session changed or signed out/i,
  )
  assert.equal(serverMutated, false)
})

test('F-06: locked Secret Storage accepts a verified non-default recovery key during replaceRecoveryKey', async () => {
  const nonDefaultId = 'historical-key-id'
  const nonDefaultBytes = Uint8Array.from({ length: 32 }, (_, i) => i + 90)
  const nonDefaultEncoded = encodeRecoveryKey(nonDefaultBytes)
  const newKeyId = 'rotated-key-id'
  let currentDefaultKeyId = keyId
  const secretKeyMap = {
    'm.cross_signing.master': { [nonDefaultId]: keyInfo },
    'm.cross_signing.self_signing': { [nonDefaultId]: keyInfo },
    'm.cross_signing.user_signing': { [nonDefaultId]: keyInfo },
  }
  const h = createHarness({
    identityExists: true,
    publicKeysOnDevice: true,
    crossSigningReady: true,
    secretStorageReady: true,
    privateKeysInSecretStorage: true,
    privateKeysCachedLocally: { ...cachedKeys },
    keyPresent: true,
  })
  h.client.secretStorage.getKey = async (id) => {
    const target = id ?? currentDefaultKeyId
    if (target === keyId || target === nonDefaultId || target === newKeyId) return [target, keyInfo]
    return null
  }
  h.client.secretStorage.isStored = async (name) => secretKeyMap[name] ?? null
  h.client.secretStorage.checkKey = async (candidate) =>
    candidate.length === nonDefaultBytes.length && candidate.every((b, i) => b === nonDefaultBytes[i])
  h.crypto.getSecretStorageStatus = async () => ({ ready: true, defaultKeyId: currentDefaultKeyId, secretStorageKeyValidityMap: {} })
  h.crypto.bootstrapSecretStorage = async (opts) => {
    const generated = await opts.createSecretStorageKey()
    currentDefaultKeyId = newKeyId
    h.store.cacheSecretStorageKey(newKeyId, keyInfo, generated.privateKey)
    for (const k of Object.keys(secretKeyMap)) secretKeyMap[k] = { [newKeyId]: keyInfo }
  }

  const verified = await h.setup.replaceRecoveryKey({
    showNewRecoveryKey: async () => true,
    requestRecoveryKey: async () => nonDefaultEncoded,
  })
  assert.equal(verified.defaultKeyId, newKeyId)
})

test('F-07: resetLostRecoveryKey warns on mismatched local key, refuses createNewBackup, and separate replaceKeyBackupDestructively enforces safeguards', async () => {
  const newKeyId = 'reset-new-key'
  let currentDefaultKeyId = keyId
  let backupVersion = '4'
  let resetKeyBackupCalls = 0
  const secretKeyMap = {
    'm.cross_signing.master': { [keyId]: keyInfo },
    'm.cross_signing.self_signing': { [keyId]: keyInfo },
    'm.cross_signing.user_signing': { [keyId]: keyInfo },
    'm.megolm_backup.v1': { [keyId]: keyInfo },
  }
  const h = createHarness({
    identityExists: true,
    publicKeysOnDevice: true,
    crossSigningReady: false,
    secretStorageReady: true,
    privateKeysInSecretStorage: true,
    privateKeysCachedLocally: { ...emptyCachedKeys },
    keyPresent: true,
  })
  h.client.secretStorage.getKey = async (id) => [(id ?? currentDefaultKeyId), keyInfo]
  h.client.secretStorage.isStored = async (name) => secretKeyMap[name] ?? null
  h.crypto.getSecretStorageStatus = async () => ({ ready: h.state.secretStorageReady, defaultKeyId: currentDefaultKeyId, secretStorageKeyValidityMap: {} })
  h.crypto.getKeyBackupInfo = async () => ({ version: backupVersion })
  h.crypto.isKeyBackupTrusted = async () => ({ trusted: false, matchesDecryptionKey: false })
  // Non-null local key that does NOT match server backup v4!
  h.crypto.getSessionBackupPrivateKey = async () => Uint8Array.from({ length: 32 }, () => 5)
  h.crypto.bootstrapSecretStorage = async (opts) => {
    assert.equal(opts.setupNewKeyBackup, false)
    const generated = await opts.createSecretStorageKey()
    currentDefaultKeyId = newKeyId
    h.store.cacheSecretStorageKey(newKeyId, keyInfo, generated.privateKey)
  }
  h.crypto.resetKeyBackup = async () => {
    resetKeyBackupCalls += 1
    // Simulate matrix-js-sdk@45.2.0 deleteAllKeyBackupVersions() followed by new v5 creation
    backupVersion = '5'
  }

  // Ordinary Secret Storage reset must refuse createNewBackup: true
  await assert.rejects(
    () => h.setup.resetLostRecoveryKey({
      confirmIrreversibleReset: true,
      createNewBackup: true,
      showNewRecoveryKey: async () => true,
    }),
    /permanently deletes previous server backups/i,
  )
  assert.equal(resetKeyBackupCalls, 0)

  const preserved = await h.setup.resetLostRecoveryKey({
    confirmIrreversibleReset: true,
    showNewRecoveryKey: async () => true,
  })
  assert.equal(preserved.preservedOldBackup, true)
  assert.equal(preserved.diagnostic.state, 'fully_recovered')
  assert.ok(preserved.warnings.some((w) => /does not have a matching backup decryption key/i.test(w)))

  // Separate destructive backup replacement must require confirmPermanentBackupDeletion
  await assert.rejects(
    () => h.setup.replaceKeyBackupDestructively({
      confirmPermanentBackupDeletion: false,
    }),
    /Explicit confirmation of permanent previous-backup deletion is required/i,
  )
  assert.equal(resetKeyBackupCalls, 0)

  // Locked device must require acknowledgeCrossSigningUnchanged
  await assert.rejects(
    () => h.setup.replaceKeyBackupDestructively({
      confirmPermanentBackupDeletion: true,
    }),
    /does not have all three cross-signing private keys cached/i,
  )
  assert.equal(resetKeyBackupCalls, 0)

  // No cached default key must fail before mutation with 0 calls to resetKeyBackup()
  h.store.clear()
  await assert.rejects(
    () => h.setup.replaceKeyBackupDestructively({
      confirmPermanentBackupDeletion: true,
      acknowledgeCrossSigningUnchanged: true,
    }),
    (error) => {
      assert.ok(error instanceof RecoveryOperationError)
      assert.equal(error.diagnostic.state, 'failed_before_mutation')
      return /Unlock the active default Secret Storage recovery key/i.test(error.message)
    },
  )
  assert.equal(resetKeyBackupCalls, 0)

  // A different/old cached key ID (NOT matching active defaultKeyId) must also fail before mutation
  h.store.cacheSecretStorageKey(keyId, keyInfo, privateKey)
  await assert.rejects(
    () => h.setup.replaceKeyBackupDestructively({
      confirmPermanentBackupDeletion: true,
      acknowledgeCrossSigningUnchanged: true,
    }),
    (error) => {
      assert.ok(error instanceof RecoveryOperationError)
      assert.equal(error.diagnostic.state, 'failed_before_mutation')
      return /Unlock the active default Secret Storage recovery key/i.test(error.message)
    },
  )
  assert.equal(resetKeyBackupCalls, 0)

  // Restore exact active default key ID to proceed
  h.store.cacheSecretStorageKey(newKeyId, keyInfo, privateKey)

  // Failure when m.megolm_backup.v1 is NOT verified under active defaultKeyId
  await assert.rejects(
    () => h.setup.replaceKeyBackupDestructively({
      confirmPermanentBackupDeletion: true,
      acknowledgeCrossSigningUnchanged: true,
    }),
    (error) => {
      assert.ok(error instanceof RecoveryOperationError)
      assert.equal(error.diagnostic.state, 'partially_completed')
      return /new backup decryption key was NOT verified/i.test(error.message)
    },
  )
  assert.equal(resetKeyBackupCalls, 1)

  // Successful destructive backup replacement on locked device reports honest readiness
  h.state.secretStorageReady = false
  h.crypto.isKeyBackupTrusted = async () => ({ trusted: true, matchesDecryptionKey: true })
  h.crypto.resetKeyBackup = async () => {
    resetKeyBackupCalls += 1
    backupVersion = '6'
    secretKeyMap['m.megolm_backup.v1'] = { [newKeyId]: keyInfo }
  }
  const replaced = await h.setup.replaceKeyBackupDestructively({
    confirmPermanentBackupDeletion: true,
    acknowledgeCrossSigningUnchanged: true,
  })
  assert.equal(replaced.previousBackupVersion, '5')
  assert.equal(replaced.newBackupVersion, '6')
  assert.equal(replaced.backupSecretUnderDefaultKey, true)
  assert.equal(replaced.backupMatchesDecryptionKey, true)
  assert.equal(replaced.status.crossSigningReady, false)
  assert.equal(replaced.status.secretStorageReady, false)
  assert.equal(replaced.diagnostic.state, 'new_key_installed_old_secrets_preserved')
  assert.ok(replaced.warnings.some((w) => /deletes all existing server backup versions/i.test(w)))

  // Exception thrown inside resetKeyBackup() reports outcome_unknown
  h.crypto.resetKeyBackup = async () => {
    throw new Error('network failed after deleteAllKeyBackupVersions')
  }
  await assert.rejects(
    () => h.setup.replaceKeyBackupDestructively({
      confirmPermanentBackupDeletion: true,
      acknowledgeCrossSigningUnchanged: true,
    }),
    (error) => {
      assert.ok(error instanceof RecoveryOperationError)
      assert.equal(error.diagnostic.state, 'outcome_unknown')
      return /Previous server backups may already have been deleted/i.test(error.message)
    },
  )
})

test('R-01: withAccountRecoveryLock assertLeaseHeld aborts before subsequent mutation after lease loss', async () => {
  const backing = new Map()
  const storage = {
    getItem: (k) => backing.get(k) ?? null,
    setItem: (k, v) => backing.set(k, v),
    removeItem: (k) => backing.delete(k),
  }
  const identity = { homeserver: 'https://chat.example.test', userId }
  let secondMutationRan = false

  await assert.rejects(
    () => withAccountRecoveryLock(
      identity,
      async (assertLeaseHeld) => {
        assertLeaseHeld() // still owned
        // Simulate another tab stealing the expired lease before next mutation
        const [activeKey] = Array.from(backing.keys())
        backing.set(activeKey, JSON.stringify({ tabId: 'tab-b', expiresAt: Date.now() + 30_000 }))
        assertLeaseHeld() // must throw before second mutation
        secondMutationRan = true
      },
      { locks: null, localStorage: storage, tabId: 'tab-a', leaseTtlMs: 500 },
    ),
    /Lost the exclusive recovery lock/i,
  )
  assert.equal(secondMutationRan, false)
})

test('R-02: replaceKeyBackupDestructively returns failed_before_mutation when resetKeyBackup is unavailable', async () => {
  const h = createHarness({
    identityExists: true,
    publicKeysOnDevice: true,
    crossSigningReady: true,
    secretStorageReady: true,
    privateKeysInSecretStorage: true,
    privateKeysCachedLocally: { ...cachedKeys },
    keyPresent: true,
  })
  h.store.cacheSecretStorageKey(keyId, keyInfo, privateKey)
  h.crypto.resetKeyBackup = undefined

  await assert.rejects(
    () => h.setup.replaceKeyBackupDestructively({
      confirmPermanentBackupDeletion: true,
    }),
    (error) => {
      assert.ok(error instanceof RecoveryOperationError)
      assert.equal(error.diagnostic.state, 'failed_before_mutation')
      assert.equal(error.diagnostic.mutationStarted, false)
      return /unavailable in this session/i.test(error.message)
    },
  )
})

test('Test D: locked-device reset returns new_key_installed_old_secrets_preserved without falsely claiming readiness', async () => {
  const newKeyId = 'locked-reset-new-key'
  let currentDefaultKeyId = keyId
  const secretKeyMap = {
    'm.cross_signing.master': { [keyId]: keyInfo },
    'm.cross_signing.self_signing': { [keyId]: keyInfo },
    'm.cross_signing.user_signing': { [keyId]: keyInfo },
    'm.megolm_backup.v1': { [keyId]: keyInfo },
  }
  const h = createHarness({
    identityExists: true,
    publicKeysOnDevice: true,
    crossSigningReady: false,
    secretStorageReady: false,
    privateKeysInSecretStorage: true,
    privateKeysCachedLocally: { ...emptyCachedKeys },
    keyPresent: true,
  })
  h.client.secretStorage.getKey = async (id) => [(id ?? currentDefaultKeyId), keyInfo]
  h.client.secretStorage.isStored = async (name) => secretKeyMap[name] ?? null
  h.crypto.getSecretStorageStatus = async () => ({
    // Real matrix-js-sdk@45.2.0 behavior: returns false when cross-signing / backup secrets
    // are NOT encrypted under the new defaultKeyId.
    ready: false,
    defaultKeyId: currentDefaultKeyId,
    secretStorageKeyValidityMap: {
      'm.cross_signing.master': false,
      'm.cross_signing.self_signing': false,
      'm.cross_signing.user_signing': false,
      'm.megolm_backup.v1': false,
    },
  })
  h.crypto.getKeyBackupInfo = async () => ({ version: '1' })
  h.crypto.isKeyBackupTrusted = async () => ({ trusted: false, matchesDecryptionKey: false })
  h.crypto.getSessionBackupPrivateKey = async () => null
  h.crypto.bootstrapSecretStorage = async (opts) => {
    const generated = await opts.createSecretStorageKey()
    currentDefaultKeyId = newKeyId
    h.store.cacheSecretStorageKey(newKeyId, keyInfo, generated.privateKey)
    // Locked device has no private keys: all 4 secrets stay under OLD keyId!
  }

  const result = await h.setup.resetLostRecoveryKey({
    confirmIrreversibleReset: true,
    createNewBackup: false,
    showNewRecoveryKey: async () => true,
  })

  assert.equal(result.diagnostic.state, 'new_key_installed_old_secrets_preserved')
  assert.equal(result.diagnostic.previousDefaultKeyId, keyId)
  assert.equal(result.diagnostic.newDefaultKeyId, newKeyId)
  assert.ok(result.diagnostic.orphanedKeyIds.includes(keyId))
  assert.equal(result.preservedOldBackup, true)
  assert.equal(result.status.secretStorageReady, false)
  assert.equal(result.status.crossSigningReady, false)
  assert.equal(result.status.backupSecretUnderDefaultKey, false)
  assert.equal(result.status.keyBackupVersion, '1')
  assert.equal(h.calls.crossSigning.length, 0)
  assert.ok(result.warnings.some((w) => /remain encrypted under the previous key/i.test(w)))
  assert.ok(result.warnings.some((w) => /NOT reported ready/i.test(w)))
})

test('Test D: reset failure after default-key mutation reports partially_completed with retain guidance', async () => {
  let currentDefaultKeyId = keyId
  const h = createHarness({
    identityExists: true,
    publicKeysOnDevice: true,
    crossSigningReady: false,
    secretStorageReady: false,
    privateKeysInSecretStorage: true,
    privateKeysCachedLocally: { ...emptyCachedKeys },
    keyPresent: true,
  })
  h.client.secretStorage.getKey = async () => [currentDefaultKeyId, keyInfo]
  h.client.secretStorage.isStored = async () => ({ [keyId]: keyInfo })
  h.crypto.getSecretStorageStatus = async () => ({ ready: false, defaultKeyId: currentDefaultKeyId, secretStorageKeyValidityMap: {} })
  h.crypto.bootstrapSecretStorage = async (opts) => {
    await opts.createSecretStorageKey()
    currentDefaultKeyId = 'reset-partial-key'
    throw new Error('simulated timeout after default key write')
  }

  await assert.rejects(
    () => h.setup.resetLostRecoveryKey({
      confirmIrreversibleReset: true,
      createNewBackup: false,
      showNewRecoveryKey: async () => true,
    }),
    (error) => {
      assert.ok(error instanceof RecoveryOperationError)
      assert.equal(error.diagnostic.state, 'partially_completed')
      assert.equal(error.diagnostic.mutationStarted, true)
      assert.match(error.diagnostic.retainKeyGuidance, /Keep the newly displayed recovery key/i)
      return /Do not blindly retry/i.test(error.message)
    },
  )
})

test('orphaned cross-signing and backup secrets block unsafe setup bootstrap and report exact default-key lock state', async () => {
  const newDefaultId = 'new-active-default-key'
  const oldKeyId = 'previous-orphaned-key'
  let resetKeyBackupCalls = 0
  let deleteKeyBackupCalls = 0
  let bootstrapSecretStorageCalls = 0

  const secretKeyMap = {
    'm.cross_signing.master': { [oldKeyId]: keyInfo },
    'm.cross_signing.self_signing': { [oldKeyId]: keyInfo },
    'm.cross_signing.user_signing': { [oldKeyId]: keyInfo },
    'm.megolm_backup.v1': { [oldKeyId]: keyInfo },
  }
  const h = createHarness({
    identityExists: true,
    publicKeysOnDevice: true,
    crossSigningReady: false,
    secretStorageReady: false,
    privateKeysInSecretStorage: true,
    privateKeysCachedLocally: { ...emptyCachedKeys },
    keyPresent: true,
  })
  h.client.secretStorage.getKey = async (id) => [(id ?? newDefaultId), keyInfo]
  h.client.secretStorage.isStored = async (name) => secretKeyMap[name] ?? null
  h.crypto.getSecretStorageStatus = async () => ({
    ready: false,
    defaultKeyId: newDefaultId,
    secretStorageKeyValidityMap: {
      'm.cross_signing.master': false,
      'm.cross_signing.self_signing': false,
      'm.cross_signing.user_signing': false,
      'm.megolm_backup.v1': false,
    },
  })
  h.crypto.getKeyBackupInfo = async () => ({ version: '1' })
  h.crypto.isKeyBackupTrusted = async () => ({ trusted: false, matchesDecryptionKey: false })
  h.crypto.getSessionBackupPrivateKey = async () => null
  h.crypto.bootstrapSecretStorage = async () => { bootstrapSecretStorageCalls += 1 }
  h.crypto.resetKeyBackup = async () => { resetKeyBackupCalls += 1 }
  h.crypto.deleteKeyBackupVersion = async () => { deleteKeyBackupCalls += 1 }

  // 1. Non-default cached key must NOT count as active default key unlocked
  h.store.cacheSecretStorageKey(oldKeyId, keyInfo, privateKey)
  const statusWithOldKeyCached = await h.setup.getStatus()
  assert.equal(statusWithOldKeyCached.defaultKeyId, newDefaultId)
  assert.equal(statusWithOldKeyCached.secretStorageUnlocked, false)
  assert.equal(statusWithOldKeyCached.crossSigningSecretsUnderAnyKey, true)
  assert.equal(statusWithOldKeyCached.crossSigningSecretsUnderDefaultKey, false)
  assert.equal(statusWithOldKeyCached.crossSigningSecretsProtectedByPreviousKey, true)
  assert.equal(statusWithOldKeyCached.backupSecretStoredUnderAnyKey, true)
  assert.equal(statusWithOldKeyCached.backupSecretUnderDefaultKey, false)
  assert.equal(statusWithOldKeyCached.backupSecretProtectedByPreviousKey, true)

  // 2. Exact active default key cached counts as secretStorageUnlocked: true
  h.store.cacheSecretStorageKey(newDefaultId, keyInfo, privateKey)
  const statusWithNewKeyCached = await h.setup.getStatus()
  assert.equal(statusWithNewKeyCached.secretStorageUnlocked, true)
  assert.equal(statusWithNewKeyCached.crossSigningReady, false)
  assert.equal(statusWithNewKeyCached.secretStorageReady, false)

  // 3. setup() must refuse to bootstrap or replace keys in orphaned-secret state
  await assert.rejects(
    () => h.setup.setup(h.prompts),
    /protected by a previous Secret Storage recovery key/i,
  )
  assert.equal(h.calls.crossSigning.length, 0)
  assert.equal(bootstrapSecretStorageCalls, 0)
  assert.equal(resetKeyBackupCalls, 0)
  assert.equal(deleteKeyBackupCalls, 0)

  // 4. resetLostRecoveryKey() emits orphaned-key guidance (NOT "Consider using Replace recovery key")
  let currentDefaultId = newDefaultId
  h.client.secretStorage.getKey = async (id) => [(id ?? currentDefaultId), keyInfo]
  h.crypto.getSecretStorageStatus = async () => ({
    ready: false,
    defaultKeyId: currentDefaultId,
    secretStorageKeyValidityMap: {},
  })
  h.crypto.bootstrapSecretStorage = async (opts) => {
    const generated = await opts.createSecretStorageKey()
    currentDefaultId = 'another-key-id'
    h.store.cacheSecretStorageKey(currentDefaultId, keyInfo, generated.privateKey)
  }
  const resetResult = await h.setup.resetLostRecoveryKey({
    confirmIrreversibleReset: true,
    showNewRecoveryKey: async () => true,
  })
  assert.equal(resetResult.diagnostic.state, 'new_key_installed_old_secrets_preserved')
  assert.ok(resetResult.warnings.some((w) => /Resetting again or replacing the current recovery key cannot decrypt those older secrets/i.test(w)))
  assert.equal(resetResult.warnings.some((w) => /Consider using "Replace recovery key"/i.test(w)), false)
  assert.equal(resetKeyBackupCalls, 0)
  assert.equal(deleteKeyBackupCalls, 0)
})

test('MatrixSecuritySetupDialog displays Protected by previous key and wires onOpenRecovery cleanly', () => {
  const dialogSrc = fs.readFileSync(path.resolve('src/components/MatrixSecuritySetupDialog.tsx'), 'utf8')
  const appSrc = fs.readFileSync(path.resolve('src/App.tsx'), 'utf8')
  assert.match(dialogSrc, /Protected by previous key/)
  assert.match(dialogSrc, /Open recovery \(previous key\)/)
  assert.match(dialogSrc, /!hasOrphanedSecrets && <button[^>]*>[\s\S]*Restore or finish setup/)
  assert.match(dialogSrc, /onOpenRecovery/)
  assert.match(appSrc, /onOpenRecovery=\{\(\) => \{[\s\S]*setShowSecuritySetup\(false\)[\s\S]*setShowVerificationDialog\(false\)[\s\S]*setRecoveryModalTab\('recovery_key'\)[\s\S]*setShowKeyRecovery\(true\)/)
})
