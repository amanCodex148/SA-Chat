import assert from 'node:assert/strict'
import test from 'node:test'
import { MatrixKeyBackupService } from '../src/matrixKeyBackup.ts'
import { MatrixSecretStorageKeyStore } from '../src/matrixSecretStorage.ts'
import { MatrixSecuritySetup } from '../src/matrixSecuritySetup.ts'

function makeCrossSigningStatus({ cached = true, inSecretStorage = true, publicKeysOnDevice = true } = {}) {
  return {
    publicKeysOnDevice,
    privateKeysInSecretStorage: inSecretStorage,
    privateKeysCachedLocally: {
      masterKey: cached,
      selfSigningKey: cached,
      userSigningKey: cached,
    },
  }
}

function makeSetupClient({
  defaultKeyId = 'key-new',
  secretStorageReady = true,
  crossSigningReady = true,
  secretKeyIds = {},
  backupInfo = null,
  onBootstrapSecretStorage,
  onResetKeyBackup,
} = {}) {
  const calls = []
  const crypto = {
    userHasCrossSigningKeys: async () => true,
    getUserDeviceInfo: async () => new Map(),
    isCrossSigningReady: async () => crossSigningReady,
    isSecretStorageReady: async () => secretStorageReady,
    getCrossSigningStatus: async () => makeCrossSigningStatus({
      cached: crossSigningReady,
      inSecretStorage: Object.keys(secretKeyIds).length > 0,
      publicKeysOnDevice: true,
    }),
    getSecretStorageStatus: async () => ({ defaultKeyId }),
    getUserCrossSigningKeys: async () => ({ master: {} }),
    getKeyBackupInfo: async () => backupInfo,
    isKeyBackupTrusted: async () => ({ trusted: Boolean(backupInfo), matchesDecryptionKey: Boolean(backupInfo) }),
    getSessionBackupPrivateKey: async () => null,
    bootstrapCrossSigning: async () => { calls.push('bootstrapCrossSigning') },
    bootstrapSecretStorage: async (opts) => {
      calls.push(['bootstrapSecretStorage', opts])
      if (onBootstrapSecretStorage) await onBootstrapSecretStorage(opts)
    },
    createRecoveryKeyFromPassphrase: async () => ({
      privateKey: new Uint8Array(32).fill(7),
      encodedPrivateKey: 'EsT1 2345 6789 0123 4567 8901 2345 6789 0123',
      keyInfo: { algorithm: 'm.secret_storage.v1.aes-hmac-sha2' },
    }),
    resetKeyBackup: async () => {
      calls.push('resetKeyBackup')
      if (onResetKeyBackup) await onResetKeyBackup()
    },
  }

  const client = {
    getCrypto: () => crypto,
    getHomeserverUrl: () => 'https://localhost:9443',
    getUserId: () => '@alice:localhost',
    isLoggedIn: () => true,
    secretStorage: {
      getKey: async () => (defaultKeyId ? [defaultKeyId, { algorithm: 'm.secret_storage.v1.aes-hmac-sha2' }] : null),
      isStored: async (name) => secretKeyIds[name] ?? null,
    },
  }

  return { client, crypto, calls }
}

test('BUG-002: healBackupSecretInStorage never overwrites m.megolm_backup.v1 encrypted under another key ID', async () => {
  const storeCalls = []
  const keyStore = new MatrixSecretStorageKeyStore()
  keyStore.cacheSecretStorageKey('key-active', { algorithm: 'm.secret_storage.v1.aes-hmac-sha2' }, new Uint8Array(32).fill(1))

  const client = {
    getCrypto: () => ({}),
    secretStorage: {
      getKey: async () => ['key-active', { algorithm: 'm.secret_storage.v1.aes-hmac-sha2' }],
      isStored: async (name) => (name === 'm.megolm_backup.v1' ? { 'key-old': { algorithm: 'm.secret_storage.v1.aes-hmac-sha2' } } : null),
      store: async (...args) => { storeCalls.push(args) },
    },
  }

  const service = new MatrixKeyBackupService(client, '@alice:localhost', { keyStore })
  await service.healBackupSecretInStorage(new Uint8Array(32).fill(2))
  assert.equal(storeCalls.length, 0)
})

test('BUG-002: healBackupSecretInStorage writes explicit [defaultKeyId] when safe and no other key ID exists', async () => {
  const storeCalls = []
  const keyStore = new MatrixSecretStorageKeyStore()
  keyStore.cacheSecretStorageKey('key-active', { algorithm: 'm.secret_storage.v1.aes-hmac-sha2' }, new Uint8Array(32).fill(1))

  const client = {
    getCrypto: () => ({}),
    secretStorage: {
      getKey: async () => ['key-active', { algorithm: 'm.secret_storage.v1.aes-hmac-sha2' }],
      isStored: async () => null,
      store: async (...args) => { storeCalls.push(args) },
    },
  }

  const service = new MatrixKeyBackupService(client, '@alice:localhost', { keyStore })
  await service.healBackupSecretInStorage(new Uint8Array(32).fill(2))
  assert.equal(storeCalls.length, 1)
  assert.equal(storeCalls[0][0], 'm.megolm_backup.v1')
  assert.deepEqual(storeCalls[0][2], ['key-active'])
})

test('BUG-002: healBackupSecretInStorage aborts safely when Secret Storage inspection throws', async () => {
  const storeCalls = []
  const keyStore = new MatrixSecretStorageKeyStore()
  keyStore.cacheSecretStorageKey('key-active', { algorithm: 'm.secret_storage.v1.aes-hmac-sha2' }, new Uint8Array(32).fill(1))

  const client = {
    getCrypto: () => ({}),
    secretStorage: {
      getKey: async () => { throw new Error('network error') },
      isStored: async () => { throw new Error('network error') },
      store: async (...args) => { storeCalls.push(args) },
    },
  }

  const service = new MatrixKeyBackupService(client, '@alice:localhost', { keyStore })
  await service.healBackupSecretInStorage(new Uint8Array(32).fill(2))
  assert.equal(storeCalls.length, 0)
})

test('BUG-002: setup() rejects when cross-signing secrets are not persisted under default Secret Storage key', async () => {
  const keyStore = new MatrixSecretStorageKeyStore()
  const { client, calls } = makeSetupClient({
    defaultKeyId: 'key-new',
    secretStorageReady: true,
    crossSigningReady: true,
    secretKeyIds: {
      'm.cross_signing.master': { 'key-old': {} },
      'm.cross_signing.self_signing': { 'key-old': {} },
      'm.cross_signing.user_signing': { 'key-old': {} },
    },
  })
  const setup = new MatrixSecuritySetup(client, '@alice:localhost', keyStore, () => true)
  // Force setup() to run past early return by toggling secretStorageReady=false initially
  let checks = 0
  client.getCrypto().isSecretStorageReady = async () => {
    checks += 1
    return checks > 1
  }
  await assert.rejects(
    () => setup.setup({
      showNewRecoveryKey: async () => true,
      requestRecoveryKey: async () => null,
      requestPassword: async () => null,
    }),
    /cross-signing secrets under the default Secret Storage key/i,
  )
  assert.equal(calls.includes('resetKeyBackup'), false)
})

test('BUG-002: setup() reports missing default Secret Storage key when bootstrap leaves remote state incomplete', async () => {
  const keyStore = new MatrixSecretStorageKeyStore()
  const { client } = makeSetupClient({
    defaultKeyId: null,
    secretStorageReady: false,
    crossSigningReady: true,
    secretKeyIds: {},
  })
  const setup = new MatrixSecuritySetup(client, '@alice:localhost', keyStore, () => true)
  await assert.rejects(
    () => setup.setup({
      showNewRecoveryKey: async () => true,
      requestRecoveryKey: async () => null,
      requestPassword: async () => null,
    }),
    /default Secret Storage key/i,
  )
})

test('BUG-002: setup() preserves existing server key backup and verifies all remote state before returning success', async () => {
  const keyStore = new MatrixSecretStorageKeyStore()
  let remoteKey = null
  let remoteSecrets = {}
  const { client, calls } = makeSetupClient({
    defaultKeyId: null,
    secretStorageReady: false,
    crossSigningReady: true,
    secretKeyIds: {},
    backupInfo: { version: '7', algorithm: 'm.megolm_backup.v1.curve25519-aes-sha2' },
    onBootstrapSecretStorage: async () => {
      remoteKey = 'key-new'
      remoteSecrets = {
        'm.cross_signing.master': { 'key-new': {} },
        'm.cross_signing.self_signing': { 'key-new': {} },
        'm.cross_signing.user_signing': { 'key-new': {} },
      }
    },
  })
  client.getCrypto().isSecretStorageReady = async () => Boolean(remoteKey)
  client.getCrypto().getSecretStorageStatus = async () => ({ defaultKeyId: remoteKey })
  client.secretStorage.getKey = async () => (remoteKey ? [remoteKey, { algorithm: 'm.secret_storage.v1.aes-hmac-sha2' }] : null)
  client.secretStorage.isStored = async (name) => remoteSecrets[name] ?? null

  const setup = new MatrixSecuritySetup(client, '@alice:localhost', keyStore, () => true)
  const result = await setup.setup({
    showNewRecoveryKey: async () => true,
    requestRecoveryKey: async () => null,
    requestPassword: async () => null,
  })
  assert.equal(result.crossSigningReady, true)
  assert.equal(result.secretStorageReady, true)
  assert.equal(result.crossSigningSecretsUnderDefaultKey, true)
  assert.equal(result.keyBackupVersion, '7')
  const bootstrapCall = calls.find((c) => Array.isArray(c) && c[0] === 'bootstrapSecretStorage')
  assert.ok(bootstrapCall)
  assert.equal(bootstrapCall[1].setupNewKeyBackup, undefined)
  assert.equal(calls.includes('resetKeyBackup'), false)
})
