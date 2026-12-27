import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import { CryptoEvent } from 'matrix-js-sdk/lib/crypto-api/CryptoEvent.js'
import { ImportRoomKeyStage } from 'matrix-js-sdk/lib/crypto-api/index.js'
import { deriveRecoveryKeyFromPassphrase } from 'matrix-js-sdk/lib/crypto-api/key-passphrase.js'
import { encodeRecoveryKey } from 'matrix-js-sdk/lib/crypto-api/recovery-key.js'
import {
  addPassphraseToExistingSecretStorage,
  findPassphraseSecretStorageKey,
  MatrixSecretStorageKeyStore,
  unlockSecretStorageWithPassphrase,
} from '../src/matrixSecretStorage.ts'
import {
  describeKeyBackupState,
  labelForKeyBackupState,
  MatrixKeyBackupService,
  redactRecoveryDiagnostic,
} from '../src/matrixKeyBackup.ts'
import { MatrixSecuritySetup } from '../src/matrixSecuritySetup.ts'

const userId = '@alice:example.test'

function createRandomKeyMaterial() {
  const raw = new Uint8Array(crypto.randomBytes(32))
  return { raw, encoded: encodeRecoveryKey(raw) }
}

function createFakeSecretStorageClient({
  defaultKeyId = 'key-default',
  initialKeys = new Map(),
  secrets = new Map(),
  secretKeyMap = new Map(),
  accountData = new Map(),
  backupInfo = null,
  backupTrusted = true,
  backupMatchesKey = false,
  localRoomKeys = [],
  crossSigningInSecretStorage = true,
  crossSigningCached = { masterKey: false, selfSigningKey: false, userSigningKey: false },
  expectedBackupKeyRaw = null,
} = {}) {
  const emitter = new EventEmitter()
  const keyStore = new MatrixSecretStorageKeyStore()
  const storedPrivateKeys = new Map(initialKeys)
  const storedSecrets = new Map(secrets)
  const encryptedUnderKeys = new Map(secretKeyMap)
  const state = {
    currentDefaultKeyId: defaultKeyId,
    backupInfo: backupInfo ? { ...backupInfo } : null,
    backupTrusted,
    backupMatchesKey,
    autoBackupEnabled: Boolean(backupInfo && backupTrusted && backupMatchesKey),
    localRoomKeys: [...localRoomKeys],
    crossSigningCached: { ...crossSigningCached },
    crossSigningReady: Object.values(crossSigningCached).every(Boolean),
    resetBackupCalls: 0,
    bootstrapCrossSigningCalls: 0,
    bootstrapSecretStorageCalls: [],
    restoreCalls: 0,
    decryptAllCalls: 0,
    createdPassphraseSalts: [],
  }

  const secretStorage = {
    getKey: async (id) => {
      const targetId = id ?? state.currentDefaultKeyId
      if (!targetId || !storedPrivateKeys.has(targetId)) return null
      const entry = storedPrivateKeys.get(targetId)
      return [targetId, entry.info]
    },
    checkKey: async (candidate, info) => {
      for (const entry of storedPrivateKeys.values()) {
        if (info && entry.info !== info && entry.info.iv !== info.iv) continue
        if (candidate.length === entry.raw.length && candidate.every((b, idx) => b === entry.raw[idx])) {
          return true
        }
      }
      return false
    },
    isStored: async (secretName) => {
      const keyIds = encryptedUnderKeys.get(secretName)
      if (!keyIds?.length) return null
      const map = {}
      for (const id of keyIds) {
        if (storedPrivateKeys.has(id)) map[id] = storedPrivateKeys.get(id).info
      }
      return Object.keys(map).length ? map : null
    },
    get: async (secretName) => {
      const val = storedSecrets.get(secretName)
      if (!val) return undefined
      const keyIds = encryptedUnderKeys.get(secretName) ?? []
      const hasCached = keyIds.some((id) => keyStore.hasCachedKey(id))
      if (!hasCached) throw new Error(`Secret Storage key needed to read ${secretName}`)
      return val
    },
    addKey: async (algorithm, opts) => {
      const keyId = `pass-key-${storedPrivateKeys.size + 1}`
      const info = {
        algorithm,
        name: opts.name ?? 'Passphrase key',
        iv: `iv-${keyId}`,
        mac: `mac-${keyId}`,
        ...(opts.passphrase ? { passphrase: opts.passphrase } : {}),
      }
      storedPrivateKeys.set(keyId, { raw: opts.key.slice(), info })
      return { keyId, keyInfo: info }
    },
    store: async (secretName, secretValue, keyIds) => {
      const targetKeyIds = [...(keyIds ?? [state.currentDefaultKeyId])]
      for (const kid of targetKeyIds) {
        const entry = storedPrivateKeys.get(kid)
        if (!entry) throw new Error(`Unknown key: ${kid}`)
        const returned = await keyStore.callbacks.getSecretStorageKey({ keys: { [kid]: entry.info } }, secretName)
        if (!returned) throw new Error('getSecretStorageKey callback returned falsey')
      }
      storedSecrets.set(secretName, secretValue)
      encryptedUnderKeys.set(secretName, targetKeyIds)
    },
  }

  const cryptoApi = {
    getUserDeviceInfo: async () => new Map([[userId, new Map([['DEV1', { deviceId: 'DEV1' }]])]]),
    userHasCrossSigningKeys: async () => true,
    getUserCrossSigningKeys: async () => ({ master_key: { usage: ['master'] } }),
    isCrossSigningReady: async () => state.crossSigningReady,
    isSecretStorageReady: async () => Boolean(state.currentDefaultKeyId && storedPrivateKeys.size > 0),
    getCrossSigningStatus: async () => ({
      publicKeysOnDevice: true,
      privateKeysInSecretStorage: crossSigningInSecretStorage,
      privateKeysCachedLocally: { ...state.crossSigningCached },
    }),
    getSecretStorageStatus: async () => ({
      ready: Boolean(state.currentDefaultKeyId && storedPrivateKeys.size > 0),
      defaultKeyId: state.currentDefaultKeyId,
      secretStorageKeyValidityMap: {},
    }),
    getKeyBackupInfo: async () => state.backupInfo ? { ...state.backupInfo } : null,
    isKeyBackupTrusted: async (info) => ({
      trusted: Boolean(info && state.backupTrusted),
      matchesDecryptionKey: Boolean(info && state.backupMatchesKey),
    }),
    checkKeyBackupAndEnable: async () => {
      if (!state.backupInfo) return null
      if (state.backupTrusted && state.backupMatchesKey) {
        state.autoBackupEnabled = true
      }
      return {
        backupInfo: { ...state.backupInfo },
        trustInfo: { trusted: state.backupTrusted, matchesDecryptionKey: state.backupMatchesKey },
      }
    },
    getActiveSessionBackupVersion: async () => state.autoBackupEnabled && state.backupInfo ? state.backupInfo.version : null,
    getSessionBackupPrivateKey: async () => state.backupMatchesKey ? new Uint8Array(32) : null,
    storeSessionBackupPrivateKey: async (privateKey, _version) => {
      if (!state.backupInfo) throw new Error('No backup exists')
      if (!expectedBackupKeyRaw) {
        state.backupMatchesKey = false
        return
      }
      const matches = Buffer.from(privateKey).equals(Buffer.from(expectedBackupKeyRaw))
      state.backupMatchesKey = matches
      if (!matches) return
      state.autoBackupEnabled = state.backupTrusted
    },
    loadSessionBackupPrivateKeyFromSecretStorage: async () => {
      if (!state.backupInfo) throw new Error('No backup exists')
      if (!storedSecrets.has('m.megolm_backup.v1')) {
        throw new Error('loadSessionBackupPrivateKeyFromSecretStorage: missing decryption key in secret storage')
      }
      await secretStorage.get('m.megolm_backup.v1')
      state.backupMatchesKey = true
      state.autoBackupEnabled = state.backupTrusted
    },
    resetKeyBackup: async () => {
      state.resetBackupCalls += 1
      state.backupInfo = { version: 'v1', algorithm: 'm.megolm_backup.v1.curve25519-aes-sha2', count: 0 }
      storedSecrets.set('m.megolm_backup.v1', 'backup-private-base64')
      encryptedUnderKeys.set('m.megolm_backup.v1', [state.currentDefaultKeyId])
      state.backupTrusted = true
      state.backupMatchesKey = true
      state.autoBackupEnabled = true
      return state.backupInfo
    },
    restoreKeyBackup: async ({ progressCallback }) => {
      state.restoreCalls += 1
      progressCallback?.({ stage: ImportRoomKeyStage.Fetch })
      progressCallback?.({ stage: ImportRoomKeyStage.LoadKeys, total: 3, successes: 2, failures: 0 })
      progressCallback?.({ stage: ImportRoomKeyStage.LoadKeys, total: 3, successes: 3, failures: 0 })
      return { total: 3, imported: 3 }
    },
    exportRoomKeys: async () => JSON.stringify(state.localRoomKeys),
    bootstrapCrossSigning: async () => {
      state.bootstrapCrossSigningCalls += 1
      await secretStorage.get('m.cross_signing.master')
      state.crossSigningCached = { masterKey: true, selfSigningKey: true, userSigningKey: true }
      state.crossSigningReady = true
    },
    createRecoveryKeyFromPassphrase: async (passphrase) => {
      const salt = crypto.randomBytes(16).toString('base64')
      const iterations = 10_000
      const bits = 256
      if (!passphrase) {
        const rand = createRandomKeyMaterial()
        return { privateKey: rand.raw, encodedPrivateKey: rand.encoded, keyInfo: {} }
      }
      state.createdPassphraseSalts.push(salt)
      const derived = await deriveRecoveryKeyFromPassphrase(passphrase, salt, iterations, bits)
      return {
        privateKey: derived,
        encodedPrivateKey: encodeRecoveryKey(derived),
        keyInfo: { passphrase: { algorithm: 'm.pbkdf2', salt, iterations, bits } },
      }
    },
    bootstrapSecretStorage: async (options) => {
      state.bootstrapSecretStorageCalls.push(options)
      const generated = await options.createSecretStorageKey()
      const newKeyId = 'key-new-1'
      state.currentDefaultKeyId = newKeyId
      storedPrivateKeys.set(newKeyId, {
        raw: generated.privateKey.slice(),
        info: {
          algorithm: 'm.secret_storage.v1.aes-hmac-sha2',
          iv: 'iv-new',
          mac: 'mac-new',
          ...generated.keyInfo,
        },
      })
      storedSecrets.set('m.cross_signing.master', 'cs-master')
      storedSecrets.set('m.cross_signing.self_signing', 'cs-self')
      storedSecrets.set('m.cross_signing.user_signing', 'cs-user')
      encryptedUnderKeys.set('m.cross_signing.master', [newKeyId])
      encryptedUnderKeys.set('m.cross_signing.self_signing', [newKeyId])
      encryptedUnderKeys.set('m.cross_signing.user_signing', [newKeyId])
      if (options.setupNewKeyBackup) {
        await cryptoApi.resetKeyBackup()
      }
    },
  }

  const rooms = [
    {
      roomId: '!room1:example.test',
      decryptAllEvents: async () => { state.decryptAllCalls += 1 },
    },
  ]

  const client = Object.assign(emitter, {
    secretStorage,
    getCrypto: () => cryptoApi,
    getRooms: () => rooms,
    getAccountDataFromServer: async (name) => accountData.get(name) ?? null,
    clearStores: async () => undefined,
    stopClient: () => undefined,
  })

  return { client, cryptoApi, keyStore, state, storedPrivateKeys, storedSecrets, encryptedUnderKeys }
}

test('MatrixKeyBackupService startup auto-check handles missing, unavailable, untrusted, and cached states without prompting', async () => {
  const rand = createRandomKeyMaterial()
  const keyInfo = { algorithm: 'm.secret_storage.v1.aes-hmac-sha2', iv: 'iv1', mac: 'mac1', name: 'Recovery Key' }

  // 1. Not configured
  const missingHarness = createFakeSecretStorageClient({ backupInfo: null })
  const svcMissing = new MatrixKeyBackupService(missingHarness.client, userId, { keyStore: missingHarness.keyStore })
  const missingSnap = await svcMissing.checkOnStartupOrReconnect()
  assert.equal(missingSnap.state, 'not_configured')
  assert.equal(labelForKeyBackupState(missingSnap.state), 'Not configured')
  assert.match(describeKeyBackupState(missingSnap.state), /No server-side encrypted key backup/)

  // 2. Untrusted backup must never be trusted or restored automatically
  const untrustedHarness = createFakeSecretStorageClient({
    backupInfo: { version: '7', count: 12 },
    backupTrusted: false,
    backupMatchesKey: false,
  })
  const svcUntrusted = new MatrixKeyBackupService(untrustedHarness.client, userId, { keyStore: untrustedHarness.keyStore })
  const untrustedSnap = await svcUntrusted.checkOnStartupOrReconnect()
  assert.equal(untrustedSnap.state, 'untrusted')
  await assert.rejects(() => svcUntrusted.setupAndUploadHistoricalBackup(), /not signed by a trusted|Backup verification failed/i)
  assert.equal(untrustedHarness.state.resetBackupCalls, 0)

  // 3. Trusted backup without local cached key -> key_unavailable (never pops prompt)
  const uncachedHarness = createFakeSecretStorageClient({
    initialKeys: new Map([['key-default', { raw: rand.raw, info: keyInfo }]]),
    secrets: new Map([['m.megolm_backup.v1', 'sec']]),
    secretKeyMap: new Map([['m.megolm_backup.v1', ['key-default']]]),
    backupInfo: { version: '7', count: 5 },
    backupTrusted: true,
    backupMatchesKey: false,
  })
  let prompted = false
  uncachedHarness.keyStore.callbacks.getSecretStorageKey = async () => {
    prompted = true
    return null
  }
  const svcUncached = new MatrixKeyBackupService(uncachedHarness.client, userId, { keyStore: uncachedHarness.keyStore })
  const uncachedSnap = await svcUncached.checkOnStartupOrReconnect()
  assert.equal(uncachedSnap.state, 'key_unavailable')
  assert.equal(prompted, false)

  // 4. Cached Secret Storage key silently unlocks backup decryption key on startup
  uncachedHarness.keyStore.cacheSecretStorageKey('key-default', keyInfo, rand.raw)
  const silentSnap = await svcUncached.checkOnStartupOrReconnect()
  assert.equal(silentSnap.state, 'enabled_verified')
  assert.equal(uncachedHarness.state.backupMatchesKey, true)
})

test('setupAndUploadHistoricalBackup creates initial backup only when missing and verifies historical upload counts', async () => {
  const rand = createRandomKeyMaterial()
  const keyInfo = { algorithm: 'm.secret_storage.v1.aes-hmac-sha2', iv: 'iv1', mac: 'mac1' }
  const harness = createFakeSecretStorageClient({
    initialKeys: new Map([['key-default', { raw: rand.raw, info: keyInfo }]]),
    secrets: new Map([['m.megolm_backup.v1', 'sec']]),
    secretKeyMap: new Map([['m.megolm_backup.v1', ['key-default']]]),
    backupInfo: null,
    localRoomKeys: [{ session_id: 's1' }, { session_id: 's2' }],
  })
  harness.keyStore.cacheSecretStorageKey('key-default', keyInfo, rand.raw)

  let polls = 0
  const origCheck = harness.cryptoApi.checkKeyBackupAndEnable
  harness.cryptoApi.checkKeyBackupAndEnable = async () => {
    polls += 1
    if (polls >= 2 && harness.state.backupInfo) {
      harness.state.backupInfo.count = 2
    }
    return await origCheck()
  }

  const svc = new MatrixKeyBackupService(harness.client, userId, {
    keyStore: harness.keyStore,
    uploadWaitTimeoutMs: 500,
    uploadPollIntervalMs: 10,
  })
  const res = await svc.setupAndUploadHistoricalBackup()
  assert.equal(harness.state.resetBackupCalls, 1)
  assert.equal(res.uploadedVerified, true)
  assert.equal(res.serverSessionCount, 2)
  assert.equal(res.snapshot.state, 'enabled_verified')

  // Calling again when existing trusted backup is active must NOT reset the backup
  const second = await svc.setupAndUploadHistoricalBackup()
  assert.equal(harness.state.resetBackupCalls, 1)
  assert.equal(second.version, res.version)
})

test('restoreWithRecoveryKey validates key, restores cross-signing and room keys with progress, and rejects bad keys safely', async () => {
  const good = createRandomKeyMaterial()
  const wrong = createRandomKeyMaterial()
  const keyInfo = { algorithm: 'm.secret_storage.v1.aes-hmac-sha2', iv: 'iv-g', mac: 'mac-g' }
  const harness = createFakeSecretStorageClient({
    initialKeys: new Map([['key-default', { raw: good.raw, info: keyInfo }]]),
    secrets: new Map([
      ['m.cross_signing.master', 'master'],
      ['m.cross_signing.self_signing', 'self'],
      ['m.cross_signing.user_signing', 'user'],
      ['m.megolm_backup.v1', 'backup'],
    ]),
    secretKeyMap: new Map([
      ['m.cross_signing.master', ['key-default']],
      ['m.cross_signing.self_signing', ['key-default']],
      ['m.cross_signing.user_signing', ['key-default']],
      ['m.megolm_backup.v1', ['key-default']],
    ]),
    backupInfo: { version: '9', count: 3 },
    backupTrusted: true,
    backupMatchesKey: false,
  })

  const stages = []
  const svc = new MatrixKeyBackupService(harness.client, userId, {
    keyStore: harness.keyStore,
    onRecoveryProgress: (progress) => stages.push(progress.stage),
  })

  await assert.rejects(() => svc.restoreWithRecoveryKey(wrong.encoded), /does not match/i)
  assert.equal(harness.state.restoreCalls, 0)
  assert.equal(harness.keyStore.hasCachedKey('key-default'), false)

  // Retry after failure with correct recovery key
  stages.length = 0
  const result = await svc.restoreWithRecoveryKey(good.encoded)
  assert.equal(result.stage, 'done')
  assert.equal(result.importedKeys, 3)
  assert.equal(result.totalKeys, 3)
  assert.equal(result.decryptedRoomsCount, 1)
  assert.equal(harness.state.bootstrapCrossSigningCalls, 1)
  assert.equal(harness.state.restoreCalls, 1)
  assert.equal(harness.state.decryptAllCalls, 1)
  assert.ok(stages.includes('checking'))
  assert.ok(stages.includes('downloading'))
  assert.ok(stages.includes('restoring'))
  assert.ok(stages.includes('done'))

  // Backup missing -> exact actionable guidance error
  const emptySvcHarness = createFakeSecretStorageClient({ backupInfo: null })
  const emptySvc = new MatrixKeyBackupService(emptySvcHarness.client, userId, { keyStore: emptySvcHarness.keyStore })
  await assert.rejects(
    () => emptySvc.restoreWithRecoveryKey(good.encoded),
    /Existing server backup is unavailable on the homeserver/i,
  )
})

test('restoreWithPassphrase uses real PBKDF2 metadata derivation and handles dual-recovery passphrase migration safely', async () => {
  const initialRandom = createRandomKeyMaterial()
  const keyInfo = { algorithm: 'm.secret_storage.v1.aes-hmac-sha2', iv: 'iv-rand', mac: 'mac-rand' }
  const harness = createFakeSecretStorageClient({
    initialKeys: new Map([['key-default', { raw: initialRandom.raw, info: keyInfo }]]),
    secrets: new Map([
      ['m.cross_signing.master', 'master'],
      ['m.cross_signing.self_signing', 'self'],
      ['m.cross_signing.user_signing', 'user'],
      ['m.megolm_backup.v1', 'backup'],
    ]),
    secretKeyMap: new Map([
      ['m.cross_signing.master', ['key-default']],
      ['m.cross_signing.self_signing', ['key-default']],
      ['m.cross_signing.user_signing', ['key-default']],
      ['m.megolm_backup.v1', ['key-default']],
    ]),
    backupInfo: { version: '12', count: 3 },
    backupTrusted: true,
    backupMatchesKey: false,
  })

  const svc = new MatrixKeyBackupService(harness.client, userId, { keyStore: harness.keyStore })

  // Before passphrase migration: passphrase restore tells user how to recover
  await assert.rejects(
    () => svc.restoreWithPassphrase('correct horse battery staple'),
    /randomly generated recovery key without a configured passphrase/i,
  )

  // Add dual-recovery passphrase safely using existing random recovery key
  const migration = await addPassphraseToExistingSecretStorage(
    harness.client,
    harness.keyStore,
    initialRandom.encoded,
    'correct-horse-battery-passphrase',
  )
  assert.equal(migration.preservedDefaultKeyId, 'key-default')
  assert.deepEqual(migration.migratedSecrets.sort(), [
    'm.cross_signing.master',
    'm.cross_signing.self_signing',
    'm.cross_signing.user_signing',
    'm.megolm_backup.v1',
  ])

  const foundPass = await findPassphraseSecretStorageKey(harness.client)
  assert.equal(foundPass?.keyId, migration.passphraseKeyId)

  // Simulate brand new device with empty memory key cache recovering with WRONG passphrase first
  harness.keyStore.clear()
  harness.state.backupMatchesKey = false
  harness.state.crossSigningCached = { masterKey: false, selfSigningKey: false, userSigningKey: false }
  harness.state.crossSigningReady = false

  await assert.rejects(
    () => unlockSecretStorageWithPassphrase(harness.client, harness.keyStore, 'wrong-passphrase-value'),
    /does not match/i,
  )

  // Correct passphrase derives key via PBKDF2, restores cross-signing + room keys!
  const restoredByPass = await svc.restoreWithPassphrase('correct-horse-battery-passphrase')
  assert.equal(restoredByPass.stage, 'done')
  assert.equal(restoredByPass.importedKeys, 3)

  // Original random recovery key ALSO remains valid on another fresh device!
  harness.keyStore.clear()
  harness.state.backupMatchesKey = false
  const restoredByOrigKey = await svc.restoreWithRecoveryKey(initialRandom.encoded)
  assert.equal(restoredByOrigKey.stage, 'done')
})

test('MatrixSecuritySetup supports passphrase mode during initial Secret Storage setup and enables key backup only when missing', async () => {
  const harness = createFakeSecretStorageClient({ backupInfo: null })
  harness.state.crossSigningCached = { masterKey: true, selfSigningKey: true, userSigningKey: true }
  harness.state.crossSigningReady = true
  // Simulate initial state with no Secret Storage yet
  harness.cryptoApi.isSecretStorageReady = async () => harness.storedPrivateKeys.size > 0
  harness.cryptoApi.getSecretStorageStatus = async () => ({
    ready: harness.storedPrivateKeys.size > 0,
    defaultKeyId: harness.storedPrivateKeys.size > 0 ? harness.state.currentDefaultKeyId : null,
    secretStorageKeyValidityMap: {},
  })

  const setup = new MatrixSecuritySetup(harness.client, userId, harness.keyStore, () => true)
  let displayedKey = ''
  const result = await setup.setup({
    createPassphrase: 'my-strong-matrix-passphrase',
    showNewRecoveryKey: async (key) => {
      displayedKey = key
      return true
    },
    requestRecoveryKey: async () => null,
    requestPassword: async () => null,
  })

  assert.ok(displayedKey.length > 10)
  assert.equal(harness.state.bootstrapSecretStorageCalls.length, 1)
  assert.equal(harness.state.bootstrapSecretStorageCalls[0].setupNewKeyBackup, true)
  assert.equal(harness.state.createdPassphraseSalts.length, 1)
  assert.equal(result.passphraseConfigured, true)
  assert.equal(result.keyBackupExists, true)
})

test('MatrixKeyBackupService deduplicates concurrent restores via single-flight guard', async () => {
  const rand = createRandomKeyMaterial()
  const keyInfo = { algorithm: 'm.secret_storage.v1.aes-hmac-sha2', iv: 'iv-sf', mac: 'mac-sf' }
  const harness = createFakeSecretStorageClient({
    initialKeys: new Map([['key-default', { raw: rand.raw, info: keyInfo }]]),
    secrets: new Map([['m.megolm_backup.v1', 'backup']]),
    secretKeyMap: new Map([['m.megolm_backup.v1', ['key-default']]]),
    backupInfo: { version: '2', count: 3 },
    backupTrusted: true,
    backupMatchesKey: false,
    crossSigningCached: { masterKey: true, selfSigningKey: true, userSigningKey: true },
  })
  const svc = new MatrixKeyBackupService(harness.client, userId, { keyStore: harness.keyStore })
  const [r1, r2] = await Promise.all([
    svc.restoreWithRecoveryKey(rand.encoded),
    svc.restoreWithRecoveryKey(rand.encoded),
  ])
  assert.equal(r1.importedKeys, 3)
  assert.equal(r2.importedKeys, 3)
  assert.equal(harness.state.restoreCalls, 1)
  svc.dispose()
  void CryptoEvent
})

test('restoreWithRecoveryKey recovers via direct room-key backup decryption key when m.megolm_backup.v1 is missing from Secret Storage', async () => {
  const secretStorageKey = createRandomKeyMaterial()
  const directKeyPair = crypto.generateKeyPairSync('x25519')
  const directPrivateJwk = directKeyPair.privateKey.export({ format: 'jwk' })
  const directPublicJwk = directKeyPair.publicKey.export({ format: 'jwk' })
  const directRaw = new Uint8Array(Buffer.from(directPrivateJwk.d, 'base64url'))
  const directBackupKey = { raw: directRaw, encoded: encodeRecoveryKey(directRaw) }
  const directPublicKeyBase64 = Buffer.from(directPublicJwk.x, 'base64url').toString('base64').replace(/=+$/g, '')
  const wrongBackupKey = createRandomKeyMaterial()
  const keyInfo = { algorithm: 'm.secret_storage.v1.aes-hmac-sha2', iv: 'iv-d', mac: 'mac-d' }
  const harness = createFakeSecretStorageClient({
    initialKeys: new Map([['key-default', { raw: secretStorageKey.raw, info: keyInfo }]]),
    // m.megolm_backup.v1 intentionally omitted!
    secrets: new Map([
      ['m.cross_signing.master', 'master'],
      ['m.cross_signing.self_signing', 'self'],
      ['m.cross_signing.user_signing', 'user'],
    ]),
    secretKeyMap: new Map([
      ['m.cross_signing.master', ['key-default']],
      ['m.cross_signing.self_signing', ['key-default']],
      ['m.cross_signing.user_signing', ['key-default']],
    ]),
    backupInfo: {
      version: '1',
      count: 9,
      algorithm: 'm.megolm_backup.v1.curve25519-aes-sha2',
      auth_data: { public_key: directPublicKeyBase64 },
    },
    backupTrusted: true,
    backupMatchesKey: false,
    expectedBackupKeyRaw: directBackupKey.raw,
  })
  let storeBackupKeyCalls = 0
  const origStoreBackupKey = harness.client.getCrypto().storeSessionBackupPrivateKey
  harness.client.getCrypto().storeSessionBackupPrivateKey = async (...args) => {
    storeBackupKeyCalls += 1
    return await origStoreBackupKey(...args)
  }

  const svc = new MatrixKeyBackupService(harness.client, userId, { keyStore: harness.keyStore })

  // Snapshot must report backup exists (not unavailable) and backupSecretStored: false
  const initialSnap = await svc.refreshStatus()
  assert.equal(initialSnap.state, 'key_unavailable')
  assert.equal(initialSnap.version, '1')
  assert.equal(initialSnap.serverSessionCount, 9)
  assert.equal(initialSnap.backupSecretStored, false)

  // Wrong key must be rejected BEFORE storeSessionBackupPrivateKey() is ever called
  await assert.rejects(
    () => svc.restoreWithRecoveryKey(wrongBackupKey.encoded),
    /does not match|missing the backup decryption key/i,
  )
  assert.equal(storeBackupKeyCalls, 0, 'invalid key must NEVER be written into Rust Crypto storage')
  assert.equal(harness.state.resetBackupCalls, 0)
  assert.equal(harness.state.restoreCalls, 0)

  // Secret Storage key unlocks Secret Storage, discovers m.megolm_backup.v1 is missing, and NEVER calls storeSessionBackupPrivateKey
  await assert.rejects(
    () => svc.restoreWithRecoveryKey(secretStorageKey.encoded),
    /decryption key \(m\.megolm_backup\.v1\) is missing from Secret Storage/i,
  )
  assert.equal(storeBackupKeyCalls, 0, 'Secret Storage key must NEVER be written as backup decryption key')
  assert.equal(harness.state.resetBackupCalls, 0)

  // Valid direct X25519 room-key backup decryption key passes pre-validation, heals m.megolm_backup.v1, and restores keys!
  const result = await svc.restoreWithRecoveryKey(directBackupKey.encoded)
  assert.equal(result.stage, 'done')
  assert.equal(result.importedKeys, 3)
  assert.equal(storeBackupKeyCalls, 1)
  assert.equal(harness.state.resetBackupCalls, 0)
  assert.equal(harness.state.restoreCalls, 1)
  assert.equal(harness.storedSecrets.has('m.megolm_backup.v1'), true)
  const finalSnap = svc.getBackupSnapshot()
  assert.equal(finalSnap.state, 'enabled_verified')
  assert.ok(finalSnap.lastRecoveredAt)
})

test('describeKeyBackupState distinguishes missing m.megolm_backup.v1 vs locked Secret Storage', () => {
  const missingSecretMsg = describeKeyBackupState('key_unavailable', {
    state: 'key_unavailable',
    version: '1',
    trusted: true,
    matchesDecryptionKey: false,
    autoBackupEnabled: false,
    serverSessionCount: 9,
    localSessionCount: 0,
    remainingToUpload: null,
    secretStorageReady: true,
    secretStorageUnlocked: false,
    backupSecretStored: false,
    passphraseConfigured: true,
    lastSyncedAt: null,
    lastRecoveredAt: null,
  })
  assert.match(missingSecretMsg, /Server key backup v1 exists.*missing from Secret Storage/i)

  const storedSecretMsg = describeKeyBackupState('key_unavailable', {
    state: 'key_unavailable',
    version: '1',
    trusted: true,
    matchesDecryptionKey: false,
    autoBackupEnabled: false,
    serverSessionCount: 9,
    localSessionCount: 0,
    remainingToUpload: null,
    secretStorageReady: true,
    secretStorageUnlocked: false,
    backupSecretStored: true,
    passphraseConfigured: true,
    lastSyncedAt: null,
    lastRecoveredAt: null,
  })
  assert.match(storedSecretMsg, /Secret Storage is locked/i)
})

test('setupAndUploadHistoricalBackup never remains stuck in setting_up when backup key is missing or Secret Storage is locked', async () => {
  const secretStorageKey = createRandomKeyMaterial()
  const keyInfo = { algorithm: 'm.secret_storage.v1.aes-hmac-sha2', iv: 'iv-s', mac: 'mac-s' }
  const harness = createFakeSecretStorageClient({
    initialKeys: new Map([['key-default', { raw: secretStorageKey.raw, info: keyInfo }]]),
    secrets: new Map(),
    secretKeyMap: new Map(),
    backupInfo: { version: '1', count: 9 },
    backupTrusted: true,
    backupMatchesKey: false,
  })
  const svc = new MatrixKeyBackupService(harness.client, userId, { keyStore: harness.keyStore })
  await assert.rejects(
    () => svc.setupAndUploadHistoricalBackup(),
    /Backup decryption key \(m\.megolm_backup\.v1\) is missing from Secret Storage/i,
  )
  const snap = svc.getBackupSnapshot()
  assert.notEqual(snap.state, 'setting_up')
  assert.equal(snap.state, 'key_unavailable')
  assert.ok(snap.error && !snap.error.includes('loadSessionBackupPrivateKeyFromSecretStorage'))
})

test('P1-1: restoreWithRecoveryKey rejects wrong key and storage failure even when a valid backup key is already cached locally', async () => {
  const userId = '@alice:example.org'
  const ssKey = createRandomKeyMaterial()
  const wrongKey = createRandomKeyMaterial()
  const keyInfo = { algorithm: 'm.secret_storage.v1.aes-hmac-sha2', iv: 'AAAAAAAAAAAAAAAAAAAAAA==', mac: 'test-mac' }

  const harness = createFakeSecretStorageClient({
    initialKeys: new Map([['key-ss', { raw: ssKey.raw, info: keyInfo }]]),
    secrets: new Map(),
    secretKeyMap: new Map(),
    backupInfo: { version: '1', count: 5 },
    backupTrusted: true,
    backupMatchesKey: true, // Already cached valid key in Rust Crypto!
  })

  // Simulate Rust Crypto rejecting an invalid/mismatched backup decryption key
  const crypto = harness.client.getCrypto()
  crypto.storeSessionBackupPrivateKey = async () => {
    throw new Error('Backup decryption key does not match the server backup')
  }

  const svc = new MatrixKeyBackupService(harness.client, userId, { keyStore: harness.keyStore })
  await assert.rejects(
    () => svc.restoreWithRecoveryKey(wrongKey.encoded),
    /does not match/i,
  )
  assert.notEqual(svc.getRecoveryProgress().stage, 'done')
  assert.equal(svc.getRecoveryProgress().stage, 'error')
})

test('P2-2: redactRecoveryDiagnostic strips URLs, tokens, Matrix IDs, recovery keys, base64 secrets, and control chars', () => {
  const sample = 'Error:\n\tGET https://secret.example.org/api?k=1 Bearer syt_secret_token_value for @alice:example.org key EsTD 42x9 abCD 1234 efGH 5678 raw ABCDEFGHIJKLMNOPQRSTUVWXYZ012345+/'
  const out = redactRecoveryDiagnostic(sample)
  assert.equal(out.includes('secret.example.org'), false)
  assert.equal(out.includes('syt_secret_token_value'), false)
  assert.equal(out.includes('@alice:example.org'), false)
  assert.equal(out.includes('EsTD 42x9'), false)
  assert.equal(out.includes('ABCDEFGHIJKLMNOPQRSTUVWXYZ012345'), false)
  assert.equal(/[\r\n\t]/.test(out), false)
})

test('P2-4: MatrixSecretStorageKeyStore.withRecoveryKeyPrompt serializes concurrent prompts without overwriting', async () => {
  const store = new MatrixSecretStorageKeyStore()
  const order = []
  let releaseFirst
  const firstPrompt = async () => { order.push('prompt1'); return null }
  const secondPrompt = async () => { order.push('prompt2'); return null }

  const p1 = store.withRecoveryKeyPrompt(firstPrompt, async () => {
    order.push('op1:start')
    await store.callbacks.getSecretStorageKey({ keys: { k1: {} } }, 's1')
    await new Promise((resolve) => { releaseFirst = resolve })
    await store.callbacks.getSecretStorageKey({ keys: { k1: {} } }, 's1')
    order.push('op1:end')
  })
  const p2 = store.withRecoveryKeyPrompt(secondPrompt, async () => {
    order.push('op2:start')
    await store.callbacks.getSecretStorageKey({ keys: { k2: {} } }, 's2')
    order.push('op2:end')
  })
  await new Promise((r) => setTimeout(r, 15))
  releaseFirst()
  await Promise.all([p1, p2])
  assert.deepEqual(order, ['op1:start', 'prompt1', 'prompt1', 'op1:end', 'op2:start', 'prompt2', 'op2:end'])
})

test('P3.1-3: addPassphraseToExistingSecretStorage redacts secret-bearing details on partial migration failure', async () => {
  const existingKey = createRandomKeyMaterial()
  const keyInfo = { algorithm: 'm.secret_storage.v1.aes-hmac-sha2', iv: 'iv-1', mac: 'mac-1' }
  const secrets = new Map([
    ['m.cross_signing.master', 'master-secret-val'],
    ['m.cross_signing.self_signing', 'self-secret-val'],
    ['m.cross_signing.user_signing', 'user-secret-val'],
  ])
  const harness = createFakeSecretStorageClient({
    initialKeys: new Map([['key-default', { raw: existingKey.raw, info: keyInfo }]]),
    secrets,
    secretKeyMap: new Map([
      ['m.cross_signing.master', ['key-default']],
      ['m.cross_signing.self_signing', ['key-default']],
      ['m.cross_signing.user_signing', ['key-default']],
    ]),
    backupInfo: null,
  })
  let storeCalls = 0
  const origStore = harness.client.secretStorage.store
  harness.client.secretStorage.store = async (name, value, keyIds) => {
    storeCalls += 1
    if (storeCalls === 2) {
      throw new Error('POST https://hs.example.org/_matrix?token=abc Bearer syt_live_secret_token for @alice:example.org key EsTD 42x9 abCD 1234 efGH 5678\n\tABCDEFGHIJKLMNOPQRSTUVWXYZ012345+/')
    }
    return await origStore(name, value, keyIds)
  }

  await assert.rejects(
    () => addPassphraseToExistingSecretStorage(harness.client, harness.keyStore, existingKey.encoded, 'a-very-strong-passphrase-123'),
    (err) => {
      const msg = err.message
      assert.match(msg, /stopped after updating 1 of 3 secrets/i)
      assert.match(msg, /existing recovery key remains valid/i)
      assert.equal(msg.includes('hs.example.org'), false)
      assert.equal(msg.includes('syt_live_secret_token'), false)
      assert.equal(msg.includes('@alice:example.org'), false)
      assert.equal(msg.includes('EsTD 42x9'), false)
      assert.equal(msg.includes('ABCDEFGHIJKLMNOPQRSTUVWXYZ012345'), false)
      assert.equal(/[\r\n\t]/.test(msg), false)
      return true
    },
  )
})

test('P0: restoreWithRecoveryKey reports undecrypted historical events even when all backup keys are imported', async () => {
  const ssKey = createRandomKeyMaterial()
  const keyInfo = { algorithm: 'm.secret_storage.v1.aes-hmac-sha2', iv: 'iv-u', mac: 'mac-u' }
  const harness = createFakeSecretStorageClient({
    initialKeys: new Map([['key-default', { raw: ssKey.raw, info: keyInfo }]]),
    secrets: new Map([['m.megolm_backup.v1', 'backup-secret']]),
    secretKeyMap: new Map([['m.megolm_backup.v1', ['key-default']]]),
    backupInfo: { version: '1', count: 18 },
    backupTrusted: true,
    backupMatchesKey: true,
  })
  const crypto = harness.client.getCrypto()
  crypto.restoreKeyBackup = async () => ({ total: 18, imported: 18 })
  const stuckEvent = {
    isDecryptionFailure: () => true,
    getContent: () => ({ body: "Unable to decrypt: DecryptionError: The sender's device has not sent us the keys for this message." }),
  }
  harness.client.decryptEventIfNeeded = async () => undefined
  harness.client.getRooms = () => [{
    decryptAllEvents: async () => undefined,
    getLiveTimeline: () => ({ getEvents: () => [stuckEvent] }),
  }]

  const svc = new MatrixKeyBackupService(harness.client, userId, { keyStore: harness.keyStore })
  const result = await svc.restoreWithRecoveryKey(ssKey.encoded)
  assert.equal(result.importedKeys, 18)
  assert.equal(result.totalKeys, 18)
  assert.equal(result.decryptedRoomsCount, 0)
  assert.equal(result.undecryptedEventsCount, 1)
  assert.equal(result.failedDecryptionRoomsCount, 1)
  assert.match(result.message, /1 historical message\(s\) across 1 room\(s\) still could not be decrypted/i)
})

test('P0: restoreWithRecoveryKey rejects if homeserver backup version changes mid-recovery', async () => {
  const ssKey = createRandomKeyMaterial()
  const keyInfo = { algorithm: 'm.secret_storage.v1.aes-hmac-sha2', iv: 'iv-v', mac: 'mac-v' }
  const harness = createFakeSecretStorageClient({
    initialKeys: new Map([['key-default', { raw: ssKey.raw, info: keyInfo }]]),
    secrets: new Map([['m.megolm_backup.v1', 'backup-secret']]),
    secretKeyMap: new Map([['m.megolm_backup.v1', ['key-default']]]),
    backupInfo: { version: '1', count: 5 },
    backupTrusted: true,
    backupMatchesKey: true,
  })
  const crypto = harness.client.getCrypto()
  crypto.checkKeyBackupAndEnable = async () => ({
    backupInfo: { version: '2', count: 5 },
    trustInfo: { trusted: true, matchesDecryptionKey: true },
  })

  const svc = new MatrixKeyBackupService(harness.client, userId, { keyStore: harness.keyStore })
  await assert.rejects(
    () => svc.restoreWithRecoveryKey(ssKey.encoded),
    /backup version changed during recovery \(from v1 to v2\)/i,
  )
})

test('P0-2: matchesKeyBackupPublicKey validates real X25519 keypairs and fails closed on mismatch or bad algorithm', async () => {
  const { matchesKeyBackupPublicKey } = await import('../src/matrixKeyBackup.ts')
  const pair = crypto.generateKeyPairSync('x25519')
  const privRaw = new Uint8Array(Buffer.from(pair.privateKey.export({ format: 'jwk' }).d, 'base64url'))
  const pubBase64 = Buffer.from(pair.publicKey.export({ format: 'jwk' }).x, 'base64url').toString('base64')
  const wrongRaw = new Uint8Array(crypto.randomBytes(32))

  assert.equal(
    await matchesKeyBackupPublicKey(privRaw, {
      algorithm: 'm.megolm_backup.v1.curve25519-aes-sha2',
      auth_data: { public_key: pubBase64 },
    }),
    true,
  )
  assert.equal(
    await matchesKeyBackupPublicKey(wrongRaw, {
      algorithm: 'm.megolm_backup.v1.curve25519-aes-sha2',
      auth_data: { public_key: pubBase64 },
    }),
    false,
  )
  assert.equal(
    await matchesKeyBackupPublicKey(privRaw, {
      algorithm: 'm.megolm_backup.v1.unknown',
      auth_data: { public_key: pubBase64 },
    }),
    false,
  )
  assert.equal(
    await matchesKeyBackupPublicKey(privRaw, {
      algorithm: 'm.megolm_backup.v1.curve25519-aes-sha2',
      auth_data: {},
    }),
    false,
  )
})
