import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import { CryptoEvent } from 'matrix-js-sdk/lib/crypto-api/CryptoEvent.js'
import { VerificationPhase, VerificationRequestEvent, VerifierEvent } from 'matrix-js-sdk/lib/crypto-api/verification.js'
import { encodeRecoveryKey } from 'matrix-js-sdk/lib/crypto-api/recovery-key.js'
import { MatrixVerificationService } from '../src/matrixVerification.ts'
import { attachSecretStorageKeyStore, clearSecretStorageKeyStore, MatrixSecretStorageKeyStore } from '../src/matrixSecretStorage.ts'

const ownUserId = '@alice:example.test'
const ownDeviceId = 'SAWEB_CURRENT'
const secondDeviceId = 'SAWEB_MOBILE'
const keyId = 'default-key-id'
const rawKey = Uint8Array.from({ length: 32 }, (_, index) => index + 7)
const validEncodedKey = encodeRecoveryKey(rawKey)
const keyInfo = { algorithm: 'm.secret_storage.v1.aes-hmac-sha2', iv: 'iv', mac: 'mac', name: 'SA Chat recovery key' }
const nextFrame = () => new Promise((resolve) => setImmediate(resolve))

function createVerificationClientHarness({
  cachedLocally = true,
  inSecretStorage = true,
  password = 'correct-matrix-password',
} = {}) {
  const logs = []
  const origInfo = console.info
  const origWarn = console.warn
  const origError = console.error
  const capture = (level) => (...args) => logs.push([level, ...args])
  console.info = capture('info')
  console.warn = capture('warn')
  console.error = capture('error')

  const keyStore = new MatrixSecretStorageKeyStore()
  const calls = {
    renamed: [],
    deleted: [],
    deleteUiaSteps: [],
    bootstrapCrossSigning: [],
    getUserDeviceInfo: [],
    sasConfirmed: 0,
  }

  const state = {
    devices: [
      { device_id: ownDeviceId, display_name: 'Work Laptop', last_seen_ip: '127.0.0.1', last_seen_ts: 1_700_000_000_000 },
      { device_id: secondDeviceId, display_name: 'Phone', last_seen_ip: '10.154.84.77', last_seen_ts: 1_700_000_500_000 },
    ],
    privateKeysCachedLocally: {
      masterKey: cachedLocally,
      selfSigningKey: cachedLocally,
      userSigningKey: cachedLocally,
    },
    privateKeysInSecretStorage: inSecretStorage,
  }

  const client = Object.assign(new EventEmitter(), {
    secretStorage: {
      getKey: async () => [keyId, keyInfo],
      checkKey: async (candidate) => candidate.length === rawKey.length && candidate.every((b, i) => b === rawKey[i]),
    },
    getUserId: () => ownUserId,
    getDeviceId: () => ownDeviceId,
    getRoom: () => null,
    getDevices: async () => ({ devices: state.devices.map((d) => ({ ...d })) }),
    setDeviceDetails: async (deviceId, body) => {
      calls.renamed.push({ deviceId, body })
      const target = state.devices.find((d) => d.device_id === deviceId)
      if (!target) throw new Error(`Unknown device ${deviceId}`)
      target.display_name = body.display_name
      return {}
    },
    deleteDevice: async (deviceId, auth) => {
      calls.deleteUiaSteps.push(auth ?? null)
      if (!auth) {
        throw Object.assign(new Error('Interactive authentication required'), {
          httpStatus: 401,
          errcode: 'M_UNAUTHORIZED',
          data: { session: 'uia-del-1', flows: [{ stages: ['m.login.password'] }] },
        })
      }
      if (auth.type !== 'm.login.password' || auth.password !== password) {
        throw Object.assign(new Error('Invalid password'), {
          httpStatus: 401,
          errcode: 'M_FORBIDDEN',
          data: { errcode: 'M_FORBIDDEN', session: 'uia-del-1', flows: [{ stages: ['m.login.password'] }] },
        })
      }
      calls.deleted.push(deviceId)
      state.devices = state.devices.filter((d) => d.device_id !== deviceId)
      return {}
    },
    getCrypto: () => crypto,
  })

  const crypto = {
    getUserDeviceInfo: async (userIds, downloadUncached) => {
      calls.getUserDeviceInfo.push({ userIds, downloadUncached })
      return new Map([[
        ownUserId,
        new Map(state.devices.map((d) => [d.device_id, { deviceId: d.device_id, displayName: d.display_name }])),
      ]])
    },
    getDeviceVerificationStatus: async (_userId, deviceId) => ({
      blocked: false,
      localVerified: deviceId === ownDeviceId,
      crossSigningVerified: deviceId === ownDeviceId,
      signedByOwner: true,
      isVerified: () => deviceId === ownDeviceId,
    }),
    getUserVerificationStatus: async () => ({
      known: true,
      isVerified: () => true,
      isCrossSigningVerified: () => true,
      wasCrossSigningVerified: () => true,
      needsUserApproval: false,
    }),
    getCrossSigningStatus: async () => ({
      publicKeysOnDevice: true,
      privateKeysInSecretStorage: state.privateKeysInSecretStorage,
      privateKeysCachedLocally: { ...state.privateKeysCachedLocally },
    }),
    isCrossSigningReady: async () => true,
    isSecretStorageReady: async () => state.privateKeysInSecretStorage,
    userHasCrossSigningKeys: async () => true,
    getUserCrossSigningKeys: async () => ({ master_key: {} }),
    bootstrapCrossSigning: async (opts) => {
      calls.bootstrapCrossSigning.push(opts)
      assert.notEqual(opts?.setupNewCrossSigning, true, 'must never reset existing cross-signing identity during verification')
      const resolved = await keyStore.callbacks.getSecretStorageKey({ keys: { [keyId]: keyInfo } }, 'm.cross_signing.master')
      if (!resolved) throw new Error('getSecretStorageKey returned null')
      state.privateKeysCachedLocally = { masterKey: true, selfSigningKey: true, userSigningKey: true }
    },
  }

  attachSecretStorageKeyStore(client, keyStore)

  const snapshots = []
  const service = new MatrixVerificationService(client, ownUserId, ownDeviceId, {
    isSecureContext: () => true,
    onSnapshot: (snapshot) => snapshots.push(snapshot),
  })
  service.start()

  const restore = () => {
    service.dispose()
    clearSecretStorageKeyStore(client)
    console.info = origInfo
    console.warn = origWarn
    console.error = origError
  }

  return { client, crypto, service, keyStore, state, calls, snapshots, logs, restore }
}

function createFakeSasRequest({ confirmImpl } = {}) {
  const emitter = new EventEmitter()
  const request = Object.assign(emitter, {
    transactionId: 'txn-ssss',
    roomId: undefined,
    initiatedByMe: true,
    otherUserId: ownUserId,
    otherDeviceId: secondDeviceId,
    isSelfVerification: true,
    phase: VerificationPhase.Ready,
    pending: true,
    timeout: 60_000,
    chosenMethod: null,
    cancellationCode: null,
    otherPartySupportsMethod: (m) => m === 'm.sas.v1',
    async startVerification() {
      this.chosenMethod = 'm.sas.v1'
      this.phase = VerificationPhase.Started
      const verifier = Object.assign(new EventEmitter(), {
        verify: () => {
          queueMicrotask(() => {
            verifier.emit(VerifierEvent.ShowSas, {
              sas: { emoji: [['🦊', 'Fox'], ['🚀', 'Rocket']] },
              confirm: async () => {
                if (confirmImpl) await confirmImpl()
              },
              mismatch: () => {},
              cancel: () => {},
            })
          })
          return new Promise(() => {})
        },
        cancel: () => {},
      })
      this.verifier = verifier
      this.emit(VerificationRequestEvent.Change)
      return verifier
    },
    async cancel() {
      this.phase = VerificationPhase.Cancelled
      this.cancellationCode = 'm.user'
      this.emit(VerificationRequestEvent.Change)
    },
  })
  return request
}

test('MatrixVerificationService displays server device metadata and validates device rename', async (t) => {
  const h = createVerificationClientHarness()
  t.after(h.restore)

  await h.service.refreshDevices()
  const own = h.service.getSnapshot().users.find((u) => u.userId === ownUserId)
  const second = own.devices.find((d) => d.deviceId === secondDeviceId)
  assert.equal(second.displayName, 'Phone')
  assert.equal(second.lastSeenIp, '10.154.84.77')
  assert.equal(second.lastSeenTs, 1_700_000_500_000)

  await assert.rejects(h.service.renameDevice(secondDeviceId, '   \t  '), /non-empty device name/i)
  const renamed = await h.service.renameDevice(secondDeviceId, '  Work iPhone  ')
  assert.equal(renamed, 'Work iPhone')
  assert.deepEqual(h.calls.renamed, [{ deviceId: secondDeviceId, body: { display_name: 'Work iPhone' } }])
  const updatedSecond = h.service.getSnapshot().users.find((u) => u.userId === ownUserId).devices.find((d) => d.deviceId === secondDeviceId)
  assert.equal(updatedSecond.displayName, 'Work iPhone')
})

test('revokeDevice completes UIA password challenge with retry, handles cancellation safely, and never auto-revokes', async (t) => {
  const h = createVerificationClientHarness()
  t.after(h.restore)

  // Cancelling UIA leaves device active
  await assert.rejects(
    h.service.revokeDevice(secondDeviceId, async () => null),
    /cancelled/i,
  )
  assert.equal(h.calls.deleted.length, 0)
  assert.equal(h.state.devices.length, 2)

  // Wrong password retries cleanly with updated error feedback, then succeeds
  const promptErrors = []
  let attempt = 0
  const outcome = await h.service.revokeDevice(secondDeviceId, async (errMsg) => {
    promptErrors.push(errMsg)
    attempt += 1
    return attempt === 1 ? 'wrong-password' : 'correct-matrix-password'
  })

  assert.equal(outcome.revokedCurrentDevice, false)
  assert.deepEqual(promptErrors, [undefined, 'Incorrect password. Please try again.'])
  assert.deepEqual(h.calls.deleted, [secondDeviceId])
  assert.equal(h.state.devices.length, 1)
  assert.ok(h.calls.getUserDeviceInfo.some((call) => call.downloadUncached === true))

  // Revoking the current session requires explicit allowCurrentDevice: true and flags revokedCurrentDevice
  await assert.rejects(
    () => h.service.revokeDevice(ownDeviceId, async () => 'correct-matrix-password'),
    /protected from accidental self-revocation/i,
  )
  const currentOutcome = await h.service.revokeDevice(ownDeviceId, async () => 'correct-matrix-password', { allowCurrentDevice: true })
  assert.equal(currentOutcome.revokedCurrentDevice, true)
  const serializedLogs = JSON.stringify(h.logs)
  assert.equal(serializedLogs.includes('correct-matrix-password'), false)
  assert.equal(serializedLogs.includes('10.154.84.77'), false)
})

test('confirmSas unlocks cross-signing keys from Secret Storage with retry and cancellation without key reset or secret logging', async (t) => {
  const h = createVerificationClientHarness({ cachedLocally: false, inSecretStorage: true })
  t.after(h.restore)

  const request = createFakeSasRequest({
    confirmImpl: async () => {
      h.calls.sasConfirmed += 1
    },
  })
  h.client.emit(CryptoEvent.VerificationRequestReceived, request)
  const id = h.service.getSnapshot().flows[0].id
  await h.service.startSas(id)
  await nextFrame()

  // Cancelling recovery key prompt preserves SAS callbacks and leaves verification retryable
  await assert.rejects(
    h.service.confirmSas(id, async () => null),
    /Recovery key unlock was cancelled/i,
  )
  assert.equal(h.calls.sasConfirmed, 0)
  assert.equal(h.service.getSnapshot().flows[0].sasConfirmed, false)
  assert.ok(h.service.getSnapshot().flows[0].sas, 'SAS remains available to retry after cancelling recovery')

  // Retrying with wrong key first then valid recovery key succeeds cleanly
  const retryErrors = []
  let keyAttempt = 0
  await h.service.confirmSas(id, async (_secretName, errorMessage) => {
    retryErrors.push(errorMessage)
    keyAttempt += 1
    return keyAttempt === 1 ? 'wrong-recovery-key' : validEncodedKey
  })

  assert.equal(retryErrors[0], undefined)
  assert.match(retryErrors[1], /invalid|incorrect/i)
  assert.equal(h.calls.bootstrapCrossSigning.length, 2, 'unlock is attempted on the cancelled first try and again on retry')
  assert.deepEqual(h.calls.bootstrapCrossSigning[0], {})
  assert.deepEqual(h.calls.bootstrapCrossSigning[1], {})
  assert.equal(h.calls.sasConfirmed, 1)
  assert.equal(h.service.getSnapshot().flows[0].sasConfirmed, true)

  const serializedLogs = JSON.stringify(h.logs)
  assert.equal(serializedLogs.includes(validEncodedKey), false, 'recovery key must never be logged')
})
