import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import { encodeRecoveryKey } from 'matrix-js-sdk/lib/crypto-api/recovery-key.js'
import { MatrixVerificationService } from '../src/matrixVerification.ts'
import { MatrixSecuritySetup } from '../src/matrixSecuritySetup.ts'
import { MatrixSecretStorageKeyStore } from '../src/matrixSecretStorage.ts'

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
