import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { CryptoEvent } from 'matrix-js-sdk/lib/crypto-api/CryptoEvent.js'
import { VerificationPhase, VerificationRequestEvent, VerifierEvent } from 'matrix-js-sdk/lib/crypto-api/verification.js'
import { MatrixVerificationService } from '../src/matrixVerification.ts'

const ownUserId = '@alice:example.test'
const peerUserId = '@bob:example.test'
const ownDeviceId = 'SAWEB_A'
const nextFrame = () => new Promise((resolve) => setImmediate(resolve))

class FakeVerifier extends EventEmitter {
  constructor(showSas, onCancel = () => {}) {
    super()
    this.showSas = showSas
    this.onCancel = onCancel
    this.verifyCalls = 0
    this.hasBeenCancelled = false
    this.settled = false
    this.result = new Promise((resolve, reject) => { this.resolve = resolve; this.reject = reject })
  }
  verify() {
    this.verifyCalls += 1
    if (this.showSas) queueMicrotask(() => this.emit(VerifierEvent.ShowSas, this.showSas))
    return this.result
  }
  finish() { if (!this.settled) { this.settled = true; this.resolve() } }
  cancel(error = new Error('cancelled')) {
    if (this.settled) return
    this.hasBeenCancelled = true
    this.settled = true
    this.onCancel()
    this.emit(VerifierEvent.Cancel, error)
    this.reject(error)
  }
}

class FakeRequest extends EventEmitter {
  get methods() { throw new Error('not implemented') }
  otherPartySupportsMethod(method) { return this.supportedMethods.includes(method) }
  constructor({ otherUserId = peerUserId, otherDeviceId = 'DEVICE_B', roomId = '!dm:example.test', phase = VerificationPhase.Requested, showSas, transactionId = 'txn-1', methods = ['m.sas.v1'] } = {}) {
    super()
    this.transactionId = transactionId
    this.roomId = roomId
    this.initiatedByMe = false
    this.otherUserId = otherUserId
    this.otherDeviceId = otherDeviceId
    this.isSelfVerification = otherUserId === ownUserId
    this.phase = phase
    this.timeout = 60_000
    this.supportedMethods = methods
    this.chosenMethod = null
    this.cancellationCode = null
    this.acceptCalls = 0
    this.cancelCalls = 0
    this.startMethods = []
    this.showSas = showSas
  }
  get pending() { return [VerificationPhase.Requested, VerificationPhase.Ready, VerificationPhase.Started].includes(this.phase) }
  async accept() { this.acceptCalls += 1; this.phase = VerificationPhase.Ready; this.emit(VerificationRequestEvent.Change) }
  async cancel() { this.cancelCalls += 1; this.phase = VerificationPhase.Cancelled; this.cancellationCode = 'm.user'; this.emit(VerificationRequestEvent.Change) }
  async startVerification(method) {
    this.startMethods.push(method)
    this.chosenMethod = method
    this.phase = VerificationPhase.Started
    this.verifier = new FakeVerifier(this.showSas, () => { this.phase = VerificationPhase.Cancelled; this.cancellationCode = 'm.user'; this.emit(VerificationRequestEvent.Change) })
    this.emit(VerificationRequestEvent.Change)
    return this.verifier
  }
  expire() { this.timeout = 0; this.phase = VerificationPhase.Cancelled; this.cancellationCode = 'm.timeout'; this.emit(VerificationRequestEvent.Change) }
}

class FakeClient extends EventEmitter {
  constructor(crypto, room = null) { super(); this.crypto = crypto; this.room = room }
  getCrypto() { return this.crypto }
  getUserId() { return ownUserId }
  getDeviceId() { return ownDeviceId }
  getRoom(roomId) { return this.room?.roomId === roomId ? this.room : null }
}

function makeCrypto() {
  const ownDevices = new Map([
    [ownDeviceId, { deviceId: ownDeviceId, displayName: 'This browser' }],
    ['DEVICE_C', { deviceId: 'DEVICE_C', displayName: 'Second phone' }],
  ])
  const peerDevices = new Map([['DEVICE_B', { deviceId: 'DEVICE_B', displayName: 'Bob’s phone' }]])
  const requests = { own: null, device: null, dm: null, inProgressToDevice: [], inProgressDm: new Map() }
  const crypto = {
    getUserDeviceInfo: async (userIds) => new Map(userIds.map((userId) => [userId, userId === ownUserId ? ownDevices : peerDevices])),
    getDeviceVerificationStatus: async (_userId, deviceId) => ({
      blocked: false,
      localVerified: deviceId === ownDeviceId,
      crossSigningVerified: deviceId === ownDeviceId,
      signedByOwner: true,
      isVerified: () => deviceId === ownDeviceId,
    }),
    getUserVerificationStatus: async (userId) => ({
      known: true,
      isVerified: () => userId === ownUserId,
      isCrossSigningVerified: () => userId === ownUserId,
      wasCrossSigningVerified: () => userId === ownUserId,
      needsUserApproval: false,
    }),
    isCrossSigningReady: async () => crypto.crossSigningReady,
    isSecretStorageReady: async () => crypto.secretStorageReady,
    userHasCrossSigningKeys: async () => crypto.identityExists,
    getUserCrossSigningKeys: async () => crypto.identityExists ? { master_key: {} } : null,
    getVerificationRequestsToDeviceInProgress: (userId) => userId === ownUserId ? requests.inProgressToDevice : [],
    findVerificationRequestDMInProgress: (roomId, userId) => requests.inProgressDm.get(`${roomId}|${userId}`),
    crossSigningReady: false,
    secretStorageReady: false,
    identityExists: false,
    requestOwnUserVerification: async () => { requests.own = new FakeRequest({ otherUserId: ownUserId, otherDeviceId: 'DEVICE_C', roomId: undefined }); return requests.own },
    requestDeviceVerification: async (userId, deviceId) => { requests.device = { userId, deviceId }; return new FakeRequest({ otherUserId: userId, otherDeviceId: deviceId, roomId: undefined }) },
    requestVerificationDM: async (userId, roomId) => { requests.dm = { userId, roomId }; return new FakeRequest({ otherUserId: userId, roomId }) },
  }
  return { crypto, requests, ownDevices }
}

function makeRoom({ encrypted = true, myMembership = 'join', peerMembership = 'join' } = {}) {
  return {
    roomId: '!dm:example.test',
    hasEncryptionStateEvent: () => encrypted,
    getMyMembership: () => myMembership,
    getMember: () => ({ membership: peerMembership }),

    getJoinedMembers: () => [
      ...(myMembership === 'join'
        ? [{
            userId: ownUserId,
            name: 'Alice',
            membership: 'join',
          }]
        : []),

      ...(peerMembership === 'join'
        ? [{
            userId: peerUserId,
            name: 'Bob',
            membership: 'join',
          }]
        : []),
    ],
  }
}

function createHarness({ secure = true, room = null } = {}) {
  const { crypto, requests } = makeCrypto()
  const client = new FakeClient(crypto, room)
  const snapshots = []
  const service = new MatrixVerificationService(client, ownUserId, ownDeviceId, {
    isSecureContext: () => secure,
    onSnapshot: (snapshot) => snapshots.push(snapshot),
  })
  service.start()
  return { service, client, crypto, requests, snapshots }
}

test('incoming requests are visible and never auto-accepted; accept and reject are explicit', async (t) => {
  const { service, client } = createHarness()
  t.after(() => service.dispose())
  const request = new FakeRequest()
  client.emit(CryptoEvent.VerificationRequestReceived, request)
  client.emit(CryptoEvent.VerificationRequestReceived, request)
  assert.equal(service.getSnapshot().flows.length, 1)
  assert.equal(request.acceptCalls, 0)
  assert.equal(service.getSnapshot().flows[0].direction, 'incoming')
  const id = service.getSnapshot().flows[0].id
  await service.acceptRequest(id)
  assert.equal(request.acceptCalls, 1)
  assert.equal(request.phase, VerificationPhase.Ready)
  await service.rejectRequest(id)
  assert.equal(request.cancelCalls, 1)
  assert.equal(request.phase, VerificationPhase.Cancelled)
})

test('own-device verification uses requestOwnUserVerification only when another device exists', async (t) => {
  const { service, requests } = createHarness()
  t.after(() => service.dispose())
  const id = await service.requestOwnUserVerification()
  assert.ok(id)
  assert.equal(requests.own.otherUserId, ownUserId)
})

test('own-device verification reports the missing cross-signing identity prerequisite', async (t) => {
  const { service, crypto } = createHarness()
  t.after(() => service.dispose())
  crypto.requestOwnUserVerification = async () => { throw new Error('cannot request verification for this device when there is no existing cross-signing key') }
  await assert.rejects(service.requestOwnUserVerification(), /no cross-signing identity yet/i)
  assert.equal(service.getSnapshot().flows.length, 0)
})

test('verification rejects a client whose authenticated device differs from the captured browser session', async (t) => {
  const { service, client, crypto } = createHarness()
  t.after(() => service.dispose())
  client.getDeviceId = () => 'DIFFERENT_DEVICE'
  let sdkRequests = 0
  crypto.requestOwnUserVerification = async () => { sdkRequests += 1; return new FakeRequest({ otherUserId: ownUserId }) }
  await assert.rejects(service.requestOwnUserVerification(), /session does not match/i)
  assert.equal(sdkRequests, 0)
})

test('a dismissed SDK request replay is tracked as a fresh flow instead of resolving a stale flow id', async (t) => {
  const { service, client } = createHarness()
  t.after(() => service.dispose())
  const request = new FakeRequest()
  client.emit(CryptoEvent.VerificationRequestReceived, request)
  const firstId = service.getSnapshot().flows[0].id
  await service.rejectRequest(firstId)
  service.dismiss(firstId)
  client.emit(CryptoEvent.VerificationRequestReceived, request)
  const replayed = service.getSnapshot().flows
  assert.equal(replayed.length, 1)
  assert.notEqual(replayed[0].id, firstId)
})

test('specific-device verification requires ready cross-signing and targets an active own device', async (t) => {
  const { service, crypto, requests } = createHarness()
  t.after(() => service.dispose())
  await assert.rejects(service.requestDeviceVerification(ownUserId, 'DEVICE_C'), /cross-signing/i)
  crypto.crossSigningReady = true
  await service.requestDeviceVerification(ownUserId, 'DEVICE_C')
  assert.deepEqual(requests.device, { userId: ownUserId, deviceId: 'DEVICE_C' })
  await assert.rejects(service.requestDeviceVerification(peerUserId, 'DEVICE_B'), /only enabled for your own devices/i)
  await assert.rejects(service.requestDeviceVerification(ownUserId, 'REMOVED_DEVICE'), /no longer active/i)
})

test('DM verification requires a joined encrypted room and another user', async (t) => {
  const { service, crypto, requests } = createHarness({ room: makeRoom() })
  crypto.identityExists = true
  t.after(() => service.dispose())
  await service.requestVerificationDM(peerUserId, '!dm:example.test')
  assert.deepEqual(requests.dm, { userId: peerUserId, roomId: '!dm:example.test' })
  const unencrypted = createHarness({ room: makeRoom({ encrypted: false }) })
  t.after(() => unencrypted.service.dispose())
  await assert.rejects(unencrypted.service.requestVerificationDM(peerUserId, '!dm:example.test'), /encrypted room/i)
})

test('SAS emoji are displayed and only an explicit match confirms them', async (t) => {
  let confirmed = 0
  let mismatched = 0
  const showSas = {
    sas: { emoji: [['🐶', 'Dog'], ['🐱', 'Cat']] },
    confirm: async () => { confirmed += 1 },
    mismatch: () => { mismatched += 1 },
    cancel: () => {},
  }
  const { service, client } = createHarness()
  t.after(() => service.dispose())
  const request = new FakeRequest({ showSas })
  client.emit(CryptoEvent.VerificationRequestReceived, request)
  const id = service.getSnapshot().flows[0].id
  await service.acceptRequest(id)
  await service.startSas(id)
  await nextFrame()
  const flow = service.getSnapshot().flows[0]
  assert.deepEqual(flow.sas.emoji, [{ emoji: '🐶', name: 'Dog' }, { emoji: '🐱', name: 'Cat' }])
  assert.equal(confirmed, 0)
  await service.confirmSas(id)
  assert.equal(confirmed, 1)
  assert.equal(mismatched, 0)
  assert.equal(service.getSnapshot().flows[0].sasConfirmed, true)
  request.verifier.finish()
  await nextFrame()
  assert.equal(service.getSnapshot().flows[0].completed, true)
})

test('SAS decimal fallback is displayed and mismatch cancels without trusting a device', async (t) => {
  let mismatchCalls = 0
  const showSas = {
    sas: { decimal: [102, 2048, 8191] },
    confirm: async () => {},
    mismatch: () => { mismatchCalls += 1 },
    cancel: () => {},
  }
  const { service, client, crypto } = createHarness()
  let manualTrustCalls = 0
  crypto.setDeviceVerified = async () => { manualTrustCalls += 1 }
  t.after(() => service.dispose())
  const request = new FakeRequest({ showSas })
  client.emit(CryptoEvent.VerificationRequestReceived, request)
  const id = service.getSnapshot().flows[0].id
  await service.acceptRequest(id)
  await service.startSas(id)
  await nextFrame()
  assert.deepEqual(service.getSnapshot().flows[0].sas.decimal, [102, 2048, 8191])
  service.mismatchSas(id)
  assert.equal(mismatchCalls, 1)
  assert.match(service.getSnapshot().flows[0].error, /did not match/i)
  assert.equal(manualTrustCalls, 0)
})

test('cancel, timeout, and listener cleanup are handled without stale updates', async (t) => {
  const { service, client, snapshots } = createHarness()
  t.after(() => service.dispose())
  const request = new FakeRequest()
  client.emit(CryptoEvent.VerificationRequestReceived, request)
  const id = service.getSnapshot().flows[0].id
  request.expire()
  assert.equal(service.getSnapshot().flows[0].cancellationCode, 'm.timeout')
  await service.dismiss(id)
  const before = snapshots.length
  service.dispose()
  assert.equal(client.listenerCount(CryptoEvent.VerificationRequestReceived), 0)
  assert.equal(client.listenerCount(CryptoEvent.DevicesUpdated), 0)
  assert.equal(client.listenerCount(CryptoEvent.UserTrustStatusChanged), 0)
  assert.equal(client.listenerCount(CryptoEvent.KeysChanged), 0)
  client.emit(CryptoEvent.VerificationRequestReceived, new FakeRequest({ transactionId: 'late' }))
  assert.equal(snapshots.length, before)
})

test('user cancellation stops the active verifier and releases request listeners', async (t) => {
  const showSas = { sas: { emoji: [['🐶', 'Dog']] }, confirm: async () => {}, mismatch: () => {}, cancel: () => {} }
  const { service, client } = createHarness()
  t.after(() => service.dispose())
  const request = new FakeRequest({ showSas })
  client.emit(CryptoEvent.VerificationRequestReceived, request)
  const id = service.getSnapshot().flows[0].id
  await service.acceptRequest(id)
  await service.startSas(id)
  await nextFrame()
  await service.cancel(id)
  assert.equal(request.verifier.hasBeenCancelled, true)
  assert.equal(request.phase, VerificationPhase.Cancelled)
  assert.match(service.getSnapshot().flows[0].error, /cancelled/i)
  await service.dismiss(id)
  assert.equal(request.listenerCount(VerificationRequestEvent.Change), 0)
  assert.equal(request.verifier.listenerCount(VerifierEvent.ShowSas), 0)
})

test('insecure LAN test mode cannot initiate or accept verification', async (t) => {
  const { service, client } = createHarness({ secure: false })
  t.after(() => service.dispose())
  assert.equal(service.getSnapshot().secureTransport, false)
  await assert.rejects(service.requestOwnUserVerification(), /requires HTTPS/i)
  const request = new FakeRequest()
  client.emit(CryptoEvent.VerificationRequestReceived, request)
  const id = service.getSnapshot().flows[0].id
  await assert.rejects(service.acceptRequest(id), /requires HTTPS/i)
  assert.equal(request.acceptCalls, 0)
})

test('unverified current device with only localVerified=true is reported as unverified until cross-signed', async (t) => {
  const { service, crypto } = createHarness()
  t.after(() => service.dispose())
  crypto.getDeviceVerificationStatus = async () => ({
    blocked: false,
    localVerified: true,
    crossSigningVerified: false,
    signedByOwner: false,
    isVerified: () => true,
  })
  await service.refreshDevices()
  const own = service.getSnapshot().users.find((u) => u.userId === ownUserId)
  const current = own.devices.find((d) => d.isCurrent)
  assert.equal(current.trust, 'unverified')
})

test('reconciles incoming to-device request that arrived before service startup', async (t) => {
  const { crypto, requests } = makeCrypto()
  const client = new FakeClient(crypto)
  const preExisting = new FakeRequest({ otherUserId: ownUserId, otherDeviceId: 'DEVICE_C', roomId: undefined, transactionId: 'pre-start-txn' })
  requests.inProgressToDevice = [preExisting]
  const service = new MatrixVerificationService(client, ownUserId, ownDeviceId, {
    isSecureContext: () => true,
    onSnapshot: () => {},
  })
  t.after(() => service.dispose())
  service.start()
  const flows = service.getSnapshot().flows
  assert.equal(flows.length, 1)
  assert.equal(flows[0].direction, 'incoming')
  assert.equal(flows[0].otherDeviceId, 'DEVICE_C')
  assert.equal(flows[0].phase, VerificationPhase.Requested)
})

test('reconciles pending requests after reconnect and observes active DM verification', async (t) => {
  const { service, requests } = createHarness({ room: makeRoom() })
  t.after(() => service.dispose())
  const dmReq = new FakeRequest({ otherUserId: peerUserId, otherDeviceId: 'DEVICE_B', roomId: '!dm:example.test', transactionId: 'dm-txn' })
  requests.inProgressDm.set(`!dm:example.test|${peerUserId}`, dmReq)
  service.setObservedUsers([ownUserId, peerUserId])
  service.setObservedRooms(['!dm:example.test'])
  const flows = service.getSnapshot().flows
  assert.equal(flows.length, 1)
  assert.equal(flows[0].direction, 'incoming')
  assert.equal(flows[0].roomId, '!dm:example.test')
  // Re-running reconciliation on reconnect must not duplicate the flow
  assert.equal(service.reconcileInProgressRequests(), 0)
  assert.equal(service.getSnapshot().flows.length, 1)
})

test('reconciliation handles SDK errors safely without throwing', async (t) => {
  const { service, crypto } = createHarness()
  t.after(() => service.dispose())
  crypto.getVerificationRequestsToDeviceInProgress = () => { throw new Error('store unavailable') }
  assert.equal(service.reconcileInProgressRequests(), 0)
  assert.equal(service.getSnapshot().flows.length, 0)
})

test('deduplicates fresh SDK wrappers for the same transaction when otherDeviceId populates', async (t) => {
  const { service, client, crypto } = createHarness()
  t.after(() => service.dispose())
  const initialOut = new FakeRequest({ otherUserId: ownUserId, roomId: undefined, transactionId: 'same-txn' })
  initialOut.otherDeviceId = undefined
  initialOut.initiatedByMe = true
  crypto.requestOwnUserVerification = async () => initialOut
  const id = await service.requestOwnUserVerification()
  assert.equal(service.getSnapshot().flows.length, 1)
  assert.equal(service.getSnapshot().flows[0].otherDeviceId, undefined)
  const firstKey = service.getSnapshot().flows[0].requestKey

  // Simulate SDK emitting a brand new wrapper object with otherDeviceId populated after ready
  const updatedWrapper = new FakeRequest({ otherUserId: ownUserId, otherDeviceId: 'DEVICE_C', roomId: undefined, phase: VerificationPhase.Ready, transactionId: 'same-txn' })
  updatedWrapper.initiatedByMe = true
  client.emit(CryptoEvent.VerificationRequestReceived, updatedWrapper)

  const flows = service.getSnapshot().flows
  assert.equal(flows.length, 1)
  assert.equal(flows[0].id, id)
  assert.equal(flows[0].direction, 'outgoing')
  assert.equal(flows[0].otherDeviceId, 'DEVICE_C')
  assert.equal(flows[0].phase, VerificationPhase.Ready)
  assert.equal(flows[0].requestKey, firstKey)
  assert.equal(initialOut.listenerCount(VerificationRequestEvent.Change), 0)
  assert.equal(updatedWrapper.listenerCount(VerificationRequestEvent.Change), 1)
})

test('blocks starting a second own-user verification request while one is already in progress', async (t) => {
  const { service, crypto } = createHarness()
  t.after(() => service.dispose())
  let sdkCalls = 0
  const activeReq = new FakeRequest({ otherUserId: ownUserId, roomId: undefined, transactionId: 'active-own' })
  activeReq.otherDeviceId = undefined
  activeReq.initiatedByMe = true
  crypto.requestOwnUserVerification = async () => { sdkCalls += 1; return activeReq }

  const id = await service.requestOwnUserVerification()
  assert.ok(id)
  assert.equal(sdkCalls, 1)
  await assert.rejects(service.requestOwnUserVerification(), /already in progress/i)
  assert.equal(sdkCalls, 1)
  assert.equal(activeReq.cancelCalls, 0)
  assert.equal(service.getSnapshot().flows.length, 1)
})

test('refreshes device trust when CryptoEvent.KeysChanged fires after completion and avoids false positives', async (t) => {
  const { service, client, crypto } = createHarness()
  t.after(() => service.dispose())
  let phoneVerified = false
  crypto.getDeviceVerificationStatus = async (_userId, deviceId) => {
    const isVerified = deviceId === ownDeviceId || phoneVerified
    return {
      blocked: false,
      localVerified: deviceId === ownDeviceId,
      crossSigningVerified: isVerified,
      signedByOwner: isVerified,
      isVerified: () => isVerified,
    }
  }
  const showSas = { sas: { emoji: [['🐶', 'Dog']] }, confirm: async () => {}, mismatch: () => {}, cancel: () => {} }
  const req = new FakeRequest({ otherUserId: ownUserId, otherDeviceId: 'DEVICE_C', roomId: undefined, showSas, transactionId: 'trust-lag-txn' })
  client.emit(CryptoEvent.VerificationRequestReceived, req)
  const id = service.getSnapshot().flows[0].id
  await service.acceptRequest(id)
  await service.startSas(id)
  await nextFrame()
  await service.confirmSas(id)
  req.verifier.finish()
  await nextFrame()

  // Immediately after SAS dialog completes, signatures have not propagated yet
  const ownBefore = service.getSnapshot().users.find((u) => u.userId === ownUserId)
  assert.equal(ownBefore.devices.find((d) => d.deviceId === 'DEVICE_C').trust, 'unverified')

  // Simulate async signature upload + /keys/query completing and firing KeysChanged
  phoneVerified = true
  client.emit(CryptoEvent.KeysChanged, {})
  // Wait for 250ms event-refresh debounce window to flush
  await new Promise((resolve) => setTimeout(resolve, 300))
  const ownAfter = service.getSnapshot().users.find((u) => u.userId === ownUserId)
  assert.equal(ownAfter.devices.find((d) => d.deviceId === 'DEVICE_C').trust, 'verified')
})

test('recovers missed VerificationRequestEvent.Change transition via clock tick without starting duplicate verifiers', async (t) => {
  const { service, client } = createHarness()
  t.after(() => service.dispose())
  const showSas = { sas: { emoji: [['🐶', 'Dog']] }, confirm: async () => {}, mismatch: () => {}, cancel: () => {} }
  const req = new FakeRequest({ otherUserId: ownUserId, otherDeviceId: 'DEVICE_C', roomId: undefined, showSas, transactionId: 'missed-change-txn' })
  client.emit(CryptoEvent.VerificationRequestReceived, req)
  // Mutate phase & verifier directly without emitting VerificationRequestEvent.Change
  const verifier = new FakeVerifier(showSas)
  req.phase = VerificationPhase.Started
  req.chosenMethod = 'm.sas.v1'
  req.verifier = verifier
  service.syncActiveFlows()
  service.syncActiveFlows()
  await nextFrame()
  assert.equal(verifier.verifyCalls, 1)
  assert.equal(service.getSnapshot().flows[0].phase, VerificationPhase.Started)
  assert.ok(service.getSnapshot().flows[0].sas)
})

test('service replacement (tab takeover) preserves opaque stable requestKey without exposing raw IDs', async (t) => {
  const { crypto, requests } = makeCrypto()
  const client1 = new FakeClient(crypto)
  const req = new FakeRequest({ otherUserId: ownUserId, otherDeviceId: 'DEVICE_C', roomId: undefined, transactionId: 'secret-txn-42' })
  requests.inProgressToDevice = [req]

  const first = new MatrixVerificationService(client1, ownUserId, ownDeviceId, {
    isSecureContext: () => true,
    onSnapshot: () => {},
  })
  first.start()
  const firstFlow = first.getSnapshot().flows[0]
  assert.ok(firstFlow.requestKey.startsWith('req-'))
  assert.equal(firstFlow.requestKey.includes('secret-txn-42'), false)
  assert.equal(firstFlow.requestKey.includes(ownUserId), false)
  first.dispose()

  const client2 = new FakeClient(crypto)
  const second = new MatrixVerificationService(client2, ownUserId, ownDeviceId, {
    isSecureContext: () => true,
    onSnapshot: () => {},
  })
  t.after(() => second.dispose())
  second.start()
  const secondFlow = second.getSnapshot().flows[0]
  assert.equal(second.getSnapshot().flows.length, 1)
  assert.equal(secondFlow.requestKey, firstFlow.requestKey)
  assert.equal(secondFlow.direction, 'incoming')
})

test('does not replace active request wrapper or duplicate verifier during mid-SAS reconciliation', async (t) => {
  const { service, client, crypto, requests } = createHarness()
  t.after(() => service.dispose())
  const showSas = { sas: { emoji: [['🐶', 'Dog']] }, confirm: async () => {}, mismatch: () => {}, cancel: () => {} }
  const original = new FakeRequest({ otherUserId: ownUserId, otherDeviceId: 'DEVICE_C', roomId: undefined, showSas, transactionId: 'mid-sas-txn' })
  client.emit(CryptoEvent.VerificationRequestReceived, original)
  const id = service.getSnapshot().flows[0].id
  await service.acceptRequest(id)
  await service.startSas(id)
  await nextFrame()
  const originalVerifier = original.verifier
  assert.equal(originalVerifier.verifyCalls, 1)

  // Simulate reconciliation AND duplicate event delivery returning a fresh wrapper mid-SAS
  const freshWrapper = new FakeRequest({ otherUserId: ownUserId, otherDeviceId: 'DEVICE_C', roomId: undefined, phase: VerificationPhase.Started, transactionId: 'mid-sas-txn' })
  requests.inProgressToDevice = [freshWrapper]
  assert.equal(service.reconcileInProgressRequests(), 0)
  client.emit(CryptoEvent.VerificationRequestReceived, freshWrapper)
  assert.equal(original.listenerCount(VerificationRequestEvent.Change), 1)
  assert.equal(freshWrapper.listenerCount(VerificationRequestEvent.Change), 0)
  assert.equal(originalVerifier.verifyCalls, 1)
  assert.ok(service.getSnapshot().flows[0].sas)

  // Confirming on the original verifier completes normally
  await service.confirmSas(id)
  originalVerifier.finish()
  await nextFrame()
  assert.equal(service.getSnapshot().flows[0].completed, true)
  crypto.getVerificationRequestsToDeviceInProgress = () => []
})

test('repeated reconciliation and unchanged wrapper delivery do not emit redundant snapshots', async (t) => {
  const { service, client, requests, snapshots } = createHarness()
  t.after(() => service.dispose())
  const req = new FakeRequest({ otherUserId: ownUserId, otherDeviceId: 'DEVICE_C', roomId: undefined, transactionId: 'idempotent-txn' })
  requests.inProgressToDevice = [req]
  assert.equal(service.reconcileInProgressRequests(), 1)
  const afterFirst = snapshots.length
  assert.equal(service.reconcileInProgressRequests(), 0)
  assert.equal(service.reconcileInProgressRequests(), 0)
  client.emit(CryptoEvent.VerificationRequestReceived, req)
  assert.equal(snapshots.length, afterFirst)
  assert.equal(req.listenerCount(VerificationRequestEvent.Change), 1)
})

test('concurrent requestOwnUserVerification calls only invoke the SDK once and reset after failure', async (t) => {
  const { service, crypto } = createHarness()
  t.after(() => service.dispose())
  let sdkCalls = 0
  let releaseDevices
  crypto.getUserDeviceInfo = async (userIds) => {
    await new Promise((resolve) => { releaseDevices = resolve })
    return new Map(userIds.map((userId) => [userId, new Map([
      [ownDeviceId, { deviceId: ownDeviceId, displayName: 'This browser' }],
      ['DEVICE_C', { deviceId: 'DEVICE_C', displayName: 'Phone' }],
    ])]))
  }
  crypto.requestOwnUserVerification = async () => {
    sdkCalls += 1
    throw new Error('temporary network error')
  }

  const first = service.requestOwnUserVerification()
  const second = service.requestOwnUserVerification()
  releaseDevices()
  const results = await Promise.allSettled([first, second])
  assert.equal(sdkCalls, 1)
  assert.equal(results[0].status, 'rejected')
  assert.match(results[1].reason.message, /already in progress/i)

  // After failure clears the in-flight guard, a subsequent retry is allowed
  const retryReq = new FakeRequest({ otherUserId: ownUserId, roomId: undefined, transactionId: 'retry-own' })
  retryReq.otherDeviceId = undefined
  retryReq.initiatedByMe = true
  crypto.getUserDeviceInfo = async (userIds) => new Map(userIds.map((userId) => [userId, new Map([
    [ownDeviceId, { deviceId: ownDeviceId, displayName: 'This browser' }],
    ['DEVICE_C', { deviceId: 'DEVICE_C', displayName: 'Phone' }],
  ])]))
  crypto.requestOwnUserVerification = async () => { sdkCalls += 1; return retryReq }
  const retryId = await service.requestOwnUserVerification()
  assert.ok(retryId)
  assert.equal(sdkCalls, 2)
})

test('handles timeout reaching 0 before phase changes without affecting completed flows', async (t) => {
  const { service, client } = createHarness()
  t.after(() => service.dispose())
  const pendingReq = new FakeRequest({ otherUserId: ownUserId, otherDeviceId: 'DEVICE_C', roomId: undefined, transactionId: 'timeout-early-txn' })
  client.emit(CryptoEvent.VerificationRequestReceived, pendingReq)
  pendingReq.timeout = 0
  // Phase intentionally remains Requested to simulate lagging SDK cancel transition
  service.syncActiveFlows()
  const expiredFlow = service.getSnapshot().flows.find((f) => f.timeoutMs === 0)
  assert.match(expiredFlow.error, /expired/i)

  // Completed flow with timeout === 0 must not be marked timed out
  const showSas = { sas: { emoji: [['🐶', 'Dog']] }, confirm: async () => {}, mismatch: () => {}, cancel: () => {} }
  const doneReq = new FakeRequest({ otherUserId: ownUserId, otherDeviceId: 'DEVICE_C', roomId: undefined, showSas, transactionId: 'done-timeout-txn' })
  client.emit(CryptoEvent.VerificationRequestReceived, doneReq)
  const doneId = service.getSnapshot().flows.find((f) => f.id !== expiredFlow.id).id
  await service.acceptRequest(doneId)
  await service.startSas(doneId)
  await nextFrame()
  await service.confirmSas(doneId)
  doneReq.verifier.finish()
  await nextFrame()
  doneReq.timeout = 0
  service.syncActiveFlows()
  const doneFlow = service.getSnapshot().flows.find((f) => f.id === doneId)
  assert.equal(doneFlow.completed, true)
  assert.equal(doneFlow.error, undefined)
})

test('KeysChanged cannot trigger refresh after dispose and DevicesUpdated clears pending trust refresh', async (t) => {
  const { service, client, crypto } = createHarness()
  let deviceInfoCalls = 0
  const origGetUserDeviceInfo = crypto.getUserDeviceInfo
  crypto.getUserDeviceInfo = async (...args) => {
    deviceInfoCalls += 1
    return origGetUserDeviceInfo(...args)
  }
  await service.refreshDevices()
  const baseline = deviceInfoCalls
  service.dispose()
  client.emit(CryptoEvent.KeysChanged, {})
  await nextFrame()
  assert.equal(deviceInfoCalls, baseline)
  assert.equal(client.listenerCount(CryptoEvent.KeysChanged), 0)
})

test('recovers SAS callbacks via getShowSasCallbacks() if ShowSas event was missed', async (t) => {
  const { service, client } = createHarness()
  t.after(() => service.dispose())
  const showSas = { sas: { decimal: [123, 456, 789] }, confirm: async () => {}, mismatch: () => {}, cancel: () => {} }
  // Request has a verifier whose ShowSas event never fires, only getShowSasCallbacks() returns it later
  const req = new FakeRequest({ otherUserId: ownUserId, otherDeviceId: 'DEVICE_C', roomId: undefined, transactionId: 'missed-sas-evt' })
  client.emit(CryptoEvent.VerificationRequestReceived, req)
  const id = service.getSnapshot().flows[0].id
  let lateCallbacks = null
  const verifier = new FakeVerifier(null)
  verifier.getShowSasCallbacks = () => lateCallbacks
  req.phase = VerificationPhase.Started
  req.chosenMethod = 'm.sas.v1'
  req.verifier = verifier
  service.syncActiveFlows()
  assert.equal(service.getSnapshot().flows[0].sas, undefined)
  assert.equal(verifier.verifyCalls, 1)

  // SDK populates callbacks without emitting ShowSas
  lateCallbacks = showSas
  service.syncActiveFlows()
  const flow = service.getSnapshot().flows.find((f) => f.id === id)
  assert.deepEqual(flow.sas.decimal, [123, 456, 789])
  assert.equal(verifier.verifyCalls, 1)
})

test('tracks multiple simultaneous verification requests independently', async (t) => {
  const { service, client } = createHarness({ room: makeRoom() })
  t.after(() => service.dispose())
  const ownReq = new FakeRequest({ otherUserId: ownUserId, otherDeviceId: 'DEVICE_C', roomId: undefined, transactionId: 'multi-own' })
  const dmReq = new FakeRequest({ otherUserId: peerUserId, otherDeviceId: 'DEVICE_B', roomId: '!dm:example.test', transactionId: 'multi-dm' })
  client.emit(CryptoEvent.VerificationRequestReceived, ownReq)
  client.emit(CryptoEvent.VerificationRequestReceived, dmReq)
  const flows = service.getSnapshot().flows
  assert.equal(flows.length, 2)
  assert.notEqual(flows[0].requestKey, flows[1].requestKey)
  await service.acceptRequest(flows[0].id)
  assert.equal(ownReq.phase, VerificationPhase.Ready)
  assert.equal(dmReq.phase, VerificationPhase.Requested)
})

test('confirmSas deduplicates concurrent confirmations and restores callbacks on error', async (t) => {
  const { service, client } = createHarness()
  t.after(() => service.dispose())
  let confirmCalls = 0
  let releaseConfirm
  let shouldFail = true
  const showSas = {
    sas: { emoji: [['🐶', 'Dog']] },
    confirm: async () => {
      confirmCalls += 1
      await new Promise((resolve) => { releaseConfirm = resolve })
      if (shouldFail) throw new Error('network error sending mac')
    },
    mismatch: () => {},
    cancel: () => {},
  }
  const req = new FakeRequest({ otherUserId: ownUserId, otherDeviceId: 'DEVICE_C', roomId: undefined, showSas, transactionId: 'confirm-guard-txn' })
  client.emit(CryptoEvent.VerificationRequestReceived, req)
  const id = service.getSnapshot().flows[0].id
  await service.acceptRequest(id)
  await service.startSas(id)
  await nextFrame()

  const first = service.confirmSas(id)
  const second = service.confirmSas(id)
  await nextFrame()
  releaseConfirm()
  await Promise.all([first, second])
  assert.equal(confirmCalls, 1)
  const afterFail = service.getSnapshot().flows[0]
  assert.equal(afterFail.sasConfirmed, false)
  assert.ok(afterFail.sas)
  assert.match(afterFail.error, /network error/i)

  // Retry succeeds cleanly
  shouldFail = false
  const retry = service.confirmSas(id)
  await nextFrame()
  releaseConfirm()
  await retry
  assert.equal(confirmCalls, 2)
  assert.equal(service.getSnapshot().flows[0].sasConfirmed, true)
  assert.equal(service.getSnapshot().flows[0].error, undefined)
})

test('completes flow when request.phase transitions to Done even before verifier promise resolves', async (t) => {
  const { service, client } = createHarness()
  t.after(() => service.dispose())
  const showSas = { sas: { emoji: [['🐱', 'Cat']] }, confirm: async () => {}, mismatch: () => {}, cancel: () => {} }
  const req = new FakeRequest({ otherUserId: ownUserId, otherDeviceId: 'DEVICE_C', roomId: undefined, showSas, transactionId: 'phase-done-txn' })
  client.emit(CryptoEvent.VerificationRequestReceived, req)
  const id = service.getSnapshot().flows[0].id
  await service.acceptRequest(id)
  await service.startSas(id)
  await nextFrame()
  await service.confirmSas(id)
  assert.equal(service.getSnapshot().flows[0].completed, false)

  // Simulate SDK transitioning request phase to Done before verifier.verify() resolves
  req.phase = VerificationPhase.Done
  req.emit(VerificationRequestEvent.Change)
  assert.equal(service.getSnapshot().flows[0].completed, true)
  assert.equal(service.getSnapshot().flows[0].sas, undefined)
})

test('refreshDevices emits loading -> loaded/empty/error states and falls back to downloadKeysForUsers', async (t) => {
  const { service, client, crypto, snapshots } = createHarness()
  t.after(() => service.dispose())
  service.setObservedUsers([ownUserId, peerUserId])
  await nextFrame()

  // Simulate tracked contact returning empty from getUserDeviceInfo while server /keys/query has a device
  crypto.getUserDeviceInfo = async () => new Map([
    [ownUserId, new Map([[ownDeviceId, { deviceId: ownDeviceId, displayName: 'Laptop' }]])],
    [peerUserId, new Map()],
  ])
  crypto.getUserVerificationStatus = async () => ({
    known: true,
    isVerified: () => true,
    isCrossSigningVerified: () => true,
    wasCrossSigningVerified: () => true,
    needsUserApproval: false,
  })
  crypto.getDeviceVerificationStatus = async (userId, deviceId) => ({
    blocked: false,
    localVerified: false,
    crossSigningVerified: userId === ownUserId && deviceId === ownDeviceId,
    signedByOwner: false,
    isVerified: () => userId === ownUserId && deviceId === ownDeviceId,
  })
  let downloadCalls = 0
  client.downloadKeysForUsers = async (ids) => {
    downloadCalls += 1
    return {
      device_keys: {
        [ids[0]]: {
          PEER_DEV_1: { unsigned: { device_display_name: 'Android Chrome' } },
        },
      },
    }
  }

  snapshots.length = 0
  await service.refreshDevices()
  assert.equal(downloadCalls, 1)
  const loadingPeer = snapshots[0].users.find((u) => u.userId === peerUserId)
  assert.equal(loadingPeer.loadState, 'loading')

  const loadedPeer = service.getSnapshot().users.find((u) => u.userId === peerUserId)
  assert.equal(loadedPeer.loadState, 'loaded')
  assert.equal(loadedPeer.devices.length, 1)
  assert.equal(loadedPeer.devices[0].deviceId, 'PEER_DEV_1')
  assert.equal(loadedPeer.devices[0].displayName, 'Android Chrome')
  // Cross-signing identity is verified, but individual device MUST stay unverified
  assert.equal(loadedPeer.trust.crossSigningVerified, true)
  assert.equal(loadedPeer.devices[0].trust, 'unverified')

  // Empty state when server reports zero devices for contact
  client.downloadKeysForUsers = async () => ({ device_keys: { [peerUserId]: {} } })
  await service.refreshDevices()
  const emptyPeer = service.getSnapshot().users.find((u) => u.userId === peerUserId)
  assert.equal(emptyPeer.loadState, 'empty')
  assert.equal(emptyPeer.devices.length, 0)

  // Error state when download fails, then retry succeeds
  client.downloadKeysForUsers = async () => { throw new Error('offline') }
  await service.refreshDevices()
  const errorPeer = service.getSnapshot().users.find((u) => u.userId === peerUserId)
  assert.equal(errorPeer.loadState, 'error')
  assert.match(errorPeer.error, /could not load device information/i)

  client.downloadKeysForUsers = async () => ({
    device_keys: { [peerUserId]: { PEER_DEV_RETRY: { unsigned: { device_display_name: 'Phone' } } } },
  })
  await service.refreshDevices()
  const retriedPeer = service.getSnapshot().users.find((u) => u.userId === peerUserId)
  assert.equal(retriedPeer.loadState, 'loaded')
  assert.equal(retriedPeer.devices[0].deviceId, 'PEER_DEV_RETRY')
})

test('stale refreshDevices response cannot overwrite newer device list state and single-flight coalesces concurrent callers', async (t) => {
  const { service, crypto } = createHarness()
  t.after(() => service.dispose())
  let active = 0
  let maxActive = 0
  let call = 0
  let releaseFirst
  const firstEntered = new Promise((resolve) => {
    crypto.getUserDeviceInfo = async () => {
      call += 1
      active += 1
      maxActive = Math.max(maxActive, active)
      try {
        if (call === 1) {
          resolve()
          await new Promise((res) => { releaseFirst = res })
          return new Map([[ownUserId, new Map([['STALE_DEV', { deviceId: 'STALE_DEV', displayName: 'Old' }]])]])
        }
        return new Map([[ownUserId, new Map([['NEW_DEV', { deviceId: 'NEW_DEV', displayName: 'New' }]])]])
      } finally {
        active -= 1
      }
    }
  })

  const first = service.refreshDevices()
  await firstEntered
  const second = service.refreshDevices()
  const third = service.refreshDevices()
  releaseFirst()
  await Promise.all([first, second, third])

  assert.equal(maxActive, 1, 'at most one refreshDevices network request may be in flight at a time')
  assert.equal(call, 2, 'concurrent callers must coalesce to 1 active + 1 trailing refresh')
  const own = service.getSnapshot().users.find((u) => u.userId === ownUserId)
  assert.equal(own.loadState, 'loaded')
  assert.equal(own.devices[0].deviceId, 'NEW_DEV')
})

test('refreshDevices coalesces rapid mixed crypto events with debounce, avoids forced downloads, and prevents feedback loops', async (t) => {
  const { service, client, crypto } = createHarness()
  t.after(() => service.dispose())

  const calls = []
  let downloadFallbackCalls = 0
  crypto.getUserDeviceInfo = async (_userIds, forceDownload) => {
    calls.push(Boolean(forceDownload))
    // Emit crypto events DURING getUserDeviceInfo to simulate Rust Crypto feedback
    if (calls.length === 1) {
      client.emit(CryptoEvent.KeysChanged, {})
      client.emit(CryptoEvent.DevicesUpdated, [ownUserId])
    }
    return new Map()
  }
  client.downloadKeysForUsers = async () => {
    downloadFallbackCalls += 1
    return { device_keys: {} }
  }

  // Wait out the initial start() refresh first
  await service.refreshDevices({ forceDownload: true })
  calls.length = 0
  downloadFallbackCalls = 0

  // Emit a storm of 15 mixed crypto events rapidly
  for (let i = 0; i < 5; i += 1) {
    client.emit(CryptoEvent.KeysChanged, {})
    client.emit(CryptoEvent.DevicesUpdated, [ownUserId])
    client.emit(CryptoEvent.UserTrustStatusChanged, ownUserId)
  }

  // Wait past 250ms debounce + settle window
  await new Promise((resolve) => setTimeout(resolve, 650))

  // First event-driven flush uses forceDownload=false (and emits KeysChanged+DevicesUpdated which coalesce into at most 1 more non-forced read)
  assert.ok(calls.length >= 1 && calls.length <= 2, `expected 1-2 bounded event-driven refreshes, got ${calls.length}`)
  assert.ok(calls.every((flag) => flag === false), 'event-driven refreshes must not force remote key downloads')
  assert.equal(downloadFallbackCalls, 0, 'event-driven refreshes must not trigger downloadKeysForUsers fallback')

  // Explicit forced refresh retains forceDownload=true
  await service.refreshDevices({ forceDownload: true })
  assert.equal(calls.at(-1), true)
  assert.equal(downloadFallbackCalls, 1)
})

test('refreshDevices cancels trailing work on dispose and recovers cleanly after failure', async (t) => {
  // 1) Disposal during active refresh suppresses queued trailing refresh
  const h1 = createHarness()
  let callCount = 0
  let releaseActive
  const entered = new Promise((resolve) => {
    h1.crypto.getUserDeviceInfo = async () => {
      callCount += 1
      if (callCount === 1) {
        resolve()
        await new Promise((res) => { releaseActive = res })
      }
      return new Map([[ownUserId, new Map([[ownDeviceId, { deviceId: ownDeviceId }]])]])
    }
  })
  const active = h1.service.refreshDevices()
  await entered
  const queued = h1.service.refreshDevices({ forceDownload: true })
  h1.client.emit(CryptoEvent.KeysChanged, {})
  h1.service.dispose()
  releaseActive()
  await Promise.all([active, queued])
  await new Promise((resolve) => setTimeout(resolve, 320))
  assert.equal(callCount, 1, 'disposing during an active refresh must prevent trailing refreshes')

  // 2) Failure does not leave single-flight state stuck
  const h2 = createHarness()
  t.after(() => h2.service.dispose())
  let shouldFail = true
  h2.crypto.getUserDeviceInfo = async () => {
    if (shouldFail) throw new Error('temporary network outage')
    return new Map([[ownUserId, new Map([[ownDeviceId, { deviceId: ownDeviceId, displayName: 'Recovered' }]])]])
  }
  h2.client.downloadKeysForUsers = async () => { throw new Error('temporary network outage') }
  await h2.service.refreshDevices()
  assert.equal(h2.service.getSnapshot().users.find((u) => u.userId === ownUserId).loadState, 'error')
  shouldFail = false
  await h2.service.refreshDevices()
  const recovered = h2.service.getSnapshot().users.find((u) => u.userId === ownUserId)
  assert.equal(recovered.loadState, 'loaded')
  assert.equal(recovered.devices[0].deviceId, ownDeviceId)
})

test('refreshDevices stays non-forced, skips fallback, and remains rate-bounded even if events fire on every read', async (t) => {
  const { service, client, crypto } = createHarness()
  t.after(() => service.dispose())

  const calls = []
  let downloadFallbackCalls = 0
  let forcedCrossSigningCalls = 0

  crypto.userHasCrossSigningKeys = async (_userId, forceDownload) => {
    if (forceDownload) forcedCrossSigningCalls += 1
    return true
  }
  crypto.getUserDeviceInfo = async (_userIds, forceDownload) => {
    calls.push(Boolean(forceDownload))
    // Adversarially re-emit crypto events on EVERY invocation
    client.emit(CryptoEvent.KeysChanged, {})
    client.emit(CryptoEvent.DevicesUpdated, [ownUserId])
    return new Map()
  }
  client.downloadKeysForUsers = async () => {
    downloadFallbackCalls += 1
    return { device_keys: {} }
  }

  // Let initial startup refresh finish, then reset counters
  await service.refreshDevices({ forceDownload: true })
  calls.length = 0
  downloadFallbackCalls = 0
  forcedCrossSigningCalls = 0

  // Bounded observation window (~650ms with 250ms debounce -> at most 3-4 local reads, 0 forced remote calls)
  await new Promise((resolve) => setTimeout(resolve, 650))
  service.dispose()

  const countAtDispose = calls.length
  assert.ok(countAtDispose >= 1 && countAtDispose <= 4, `expected rate-bounded local refreshes (1..4), got ${countAtDispose}`)
  assert.ok(calls.every((flag) => flag === false), 'every event-driven refresh must use forceDownload: false')
  assert.equal(forcedCrossSigningCalls, 0, 'no forced cross-signing key check may occur from event-driven refreshes')
  assert.equal(downloadFallbackCalls, 0, 'no downloadKeysForUsers fallback may occur from event-driven refreshes')

  // Confirm disposal stops any further scheduled event refreshes cleanly
  await new Promise((resolve) => setTimeout(resolve, 320))
  assert.equal(calls.length, countAtDispose, 'no further refreshes may run after dispose')
})

test('P1-4: revokeOtherDevices blocks concurrent calls and surfaces refreshDevices failure', async (t) => {
  const { service, crypto, client } = createHarness()
  t.after(() => service.dispose())

  // 1) refreshDevices failure must throw instead of silently returning []
  crypto.getUserDeviceInfo = async () => { throw new Error('homeserver unreachable') }
  client.downloadKeysForUsers = async () => { throw new Error('homeserver unreachable') }
  await assert.rejects(
    () => service.revokeOtherDevices(async () => 'password'),
    /Could not load device information/i,
  )

  // 2) Concurrent revokeOtherDevices calls are blocked by single-flight lock
  let releaseRefresh
  let refreshCallCount = 0
  crypto.getUserDeviceInfo = () => {
    refreshCallCount += 1
    if (refreshCallCount === 1) {
      return new Promise((resolve) => {
        releaseRefresh = () => resolve(new Map([[ownUserId, new Map([[ownDeviceId, { deviceId: ownDeviceId }]])]]))
      })
    }
    return Promise.resolve(new Map([[ownUserId, new Map([[ownDeviceId, { deviceId: ownDeviceId }]])]]))
  }
  const first = service.revokeOtherDevices(async () => 'password')
  await assert.rejects(
    () => service.revokeOtherDevices(async () => 'password'),
    /already in progress/i,
  )
  releaseRefresh()
  assert.deepEqual(await first, [])
})

test('P2-5: requestDeviceVerification blocks concurrent duplicate requests and dialog suppresses waiting text when timed out', async (t) => {
  const { service, crypto } = createHarness()
  t.after(() => service.dispose())
  let releaseCheck
  let firstReadyCheck = true
  crypto.isCrossSigningReady = () => {
    if (firstReadyCheck) {
      firstReadyCheck = false
      return new Promise((resolve) => { releaseCheck = () => resolve(true) })
    }
    return Promise.resolve(true)
  }
  crypto.getUserDeviceInfo = async () => new Map([[ownUserId, new Map([['OTHER_DEV', { deviceId: 'OTHER_DEV' }]])]])
  crypto.requestDeviceVerification = async () => new FakeRequest({ transactionId: 'txn-dup', otherUserId: ownUserId, otherDeviceId: 'OTHER_DEV' })

  const first = service.requestDeviceVerification(ownUserId, 'OTHER_DEV')
  await assert.rejects(
    () => service.requestDeviceVerification(ownUserId, ' OTHER_DEV '),
    /already in progress/i,
  )
  releaseCheck?.()
  assert.ok(await first)

  const dialogSource = fs.readFileSync(path.resolve('src/components/DeviceVerificationDialog.tsx'), 'utf8')
  assert.match(dialogSource, /flow\.sasConfirmed && !flow\.completed && !timedOut/)
  assert.match(dialogSource, /setConfirmRevokeId\(null\)/)
  assert.match(dialogSource, /setConfirmRevokeOthers\(false\)/)
})

function makeTransitionedWrapper() {
  const err = new Error('VerificationRequest: inner phase == Transitioned but no verifier!')
  return {
    initiatedByMe: true,
    get phase() { throw err },
    get pending() { throw err },
    get timeout() { throw err },
    get transactionId() { return 'transitioned-no-verifier-txn' },
    get otherUserId() { return ownUserId },
    get otherDeviceId() { return 'DEVICE_TRANS' },
  }
}

test('P3.2-E5: reconcileInProgressRequests safely skips transitioned wrapper without throwing', async (t) => {
  const { service, crypto } = createHarness()
  t.after(() => service.dispose())
  const diagnostics = []
  const origInfo = console.info
  console.info = (...args) => {
    if (args[0] === '[SA Chat verification]') diagnostics.push({ event: args[1], details: args[2] })
  }
  t.after(() => { console.info = origInfo })

  crypto.getVerificationRequestsToDeviceInProgress = () => [makeTransitionedWrapper()]

  let count = -1
  assert.doesNotThrow(() => {
    count = service.reconcileInProgressRequests()
  })
  assert.equal(count, 0)
  const errDiag = diagnostics.find((d) => d.event === 'pending-requests-reconcile-error')
  assert.ok(errDiag, 'Expected pending-requests-reconcile-error diagnostic')
  assert.equal(errDiag.details?.candidateIndex, 0)
  assert.equal(service.getSnapshot().flows.length, 0)

  // Service remains usable for subsequent valid requests
  const valid = new FakeRequest({ otherUserId: ownUserId, otherDeviceId: 'DEVICE_OK', transactionId: 'after-error-txn', initiatedByMe: false })
  crypto.getVerificationRequestsToDeviceInProgress = () => [valid]
  assert.equal(service.reconcileInProgressRequests(), 1)
  assert.equal(service.getSnapshot().flows.length, 1)
})

test('P3.2-E5: reconcileInProgressRequests continues past throwing candidate in mixed collection', (t) => {
  const { service, crypto } = createHarness()
  t.after(() => service.dispose())

  const valid1 = new FakeRequest({ otherUserId: ownUserId, otherDeviceId: 'DEVICE_1', transactionId: 'mixed-txn-1', initiatedByMe: false })
  const broken = makeTransitionedWrapper()
  const valid2 = new FakeRequest({ otherUserId: ownUserId, otherDeviceId: 'DEVICE_2', transactionId: 'mixed-txn-2', initiatedByMe: true })
  crypto.getVerificationRequestsToDeviceInProgress = () => [valid1, broken, valid2]

  const count = service.reconcileInProgressRequests()
  assert.equal(count, 2)
  assert.equal(service.getSnapshot().flows.length, 2)
})

test('P3.2-E5: transitioned wrapper during reconciliation does not disturb active SAS flow', async (t) => {
  const { service, client, crypto } = createHarness()
  t.after(() => service.dispose())
  const showSas = { sas: { emoji: [['🐶', 'Dog']] }, confirm: async () => {}, mismatch: () => {}, cancel: () => {} }
  const activeReq = new FakeRequest({ otherUserId: ownUserId, otherDeviceId: 'DEVICE_C', roomId: undefined, showSas, transactionId: 'active-sas-txn' })
  client.emit(CryptoEvent.VerificationRequestReceived, activeReq)
  const id = service.getSnapshot().flows[0].id
  await service.acceptRequest(id)
  await service.startSas(id)
  await nextFrame()
  assert.ok(service.getSnapshot().flows[0].sas)

  crypto.getVerificationRequestsToDeviceInProgress = () => [makeTransitionedWrapper()]
  assert.doesNotThrow(() => service.reconcileInProgressRequests())
  const stillActive = service.getSnapshot().flows[0]
  assert.equal(stillActive.id, id)
  assert.ok(stillActive.sas)
  assert.equal(stillActive.completed, false)
})

test('P3.2-E5: App.tsx syncListener isolates verification reconciliation failures from SyncApi loop', () => {
  const appSource = fs.readFileSync(path.resolve('src/App.tsx'), 'utf8')
  assert.match(appSource, /try\s*\{\s*verificationService\?\.reconcileInProgressRequests\(\)\s*\}\s*catch\s*\(error\)\s*\{\s*console\.warn\('\[SA Chat verification\] sync-reconcile-error'/)
})

// ── Room-level E2EE Security Summary regression tests ──────────────────────

function createRoomSummaryHarness({
  room = makeRoom(),
  devicesByUser,
  deviceStatus,
  userStatus,
  getUserDeviceInfoError,
} = {}) {
  const harness = createHarness({ room })
  const { crypto, service } = harness

  if (getUserDeviceInfoError) {
    crypto.getUserDeviceInfo = async () => { throw getUserDeviceInfoError }
  } else if (devicesByUser) {
    crypto.getUserDeviceInfo = async (userIds) =>
      new Map(userIds.map((id) => [id, devicesByUser.get(id) ?? new Map()]))
  }
  if (deviceStatus) {
    crypto.getDeviceVerificationStatus = deviceStatus
  }
  if (userStatus) {
    crypto.getUserVerificationStatus = userStatus
  }

  service.setObservedUsers([ownUserId, peerUserId])
  return harness
}

function makeVerifiedStatus() {
  return {
    blocked: false,
    localVerified: true,
    crossSigningVerified: true,
    signedByOwner: true,
    isVerified: () => true,
  }
}

function makeUnverifiedStatus() {
  return {
    blocked: false,
    localVerified: false,
    crossSigningVerified: false,
    signedByOwner: false,
    isVerified: () => false,
  }
}

function makeBlockedStatus() {
  return {
    blocked: true,
    localVerified: false,
    crossSigningVerified: false,
    signedByOwner: false,
    isVerified: () => false,
  }
}

test('getRoomSecuritySummary: all joined members devices verified -> verified', async (t) => {
  const { service } = createRoomSummaryHarness({
    deviceStatus: async () => makeVerifiedStatus(),
  })
  t.after(() => service.dispose())
  await service.refreshDevices()

  const summary = service.getRoomSecuritySummary('!dm:example.test')
  assert.ok(summary)
  assert.equal(summary.encrypted, true)
  assert.equal(summary.memberCount, 2)
  assert.equal(summary.overallStatus, 'verified')
  assert.equal(summary.verifiedDeviceCount, 3)
  assert.equal(summary.unverifiedDeviceCount, 0)
  assert.equal(summary.pendingDeviceCount, 0)
  assert.equal(summary.failedDeviceCount, 0)
  assert.equal(summary.blockedDeviceCount, 0)
  assert.equal(summary.unknownDeviceCount, 0)
  for (const member of summary.members) {
    assert.equal(member.loadState, 'loaded')
    assert.equal(member.hasUnverifiedDevices, false)
    assert.equal(member.hasChangedIdentity, false)
  }
})

test('getRoomSecuritySummary: one or more unverified devices -> unverified', async (t) => {
  const { service } = createRoomSummaryHarness({
    deviceStatus: async (_userId, deviceId) =>
      deviceId === 'DEVICE_B' ? makeUnverifiedStatus() : makeVerifiedStatus(),
  })
  t.after(() => service.dispose())
  await service.refreshDevices()

  const summary = service.getRoomSecuritySummary('!dm:example.test')
  assert.ok(summary)
  assert.equal(summary.overallStatus, 'unverified')
  assert.equal(summary.verifiedDeviceCount, 2)
  assert.equal(summary.unverifiedDeviceCount, 1)
  const own = summary.members.find((m) => m.userId === ownUserId)
  const peer = summary.members.find((m) => m.userId === peerUserId)
  assert.equal(own.hasUnverifiedDevices, false)
  assert.equal(peer.hasUnverifiedDevices, true)
  assert.equal(peer.devices[0].status, 'unverified')
})

test('getRoomSecuritySummary: pending verification flow -> unverified', async (t) => {
  const { service, client } = createRoomSummaryHarness({
    deviceStatus: async (_userId, deviceId) =>
      deviceId === 'DEVICE_B' ? makeUnverifiedStatus() : makeVerifiedStatus(),
  })
  t.after(() => service.dispose())
  await service.refreshDevices()

  client.emit(
    CryptoEvent.VerificationRequestReceived,
    new FakeRequest({ otherUserId: peerUserId, otherDeviceId: 'DEVICE_B', transactionId: 'pending-room-txn' }),
  )

  const summary = service.getRoomSecuritySummary('!dm:example.test')
  assert.ok(summary)
  assert.equal(summary.overallStatus, 'unverified')
  assert.equal(summary.verifiedDeviceCount, 2)
  assert.equal(summary.pendingDeviceCount, 1)
  assert.equal(summary.unverifiedDeviceCount, 0)
  const peer = summary.members.find((m) => m.userId === peerUserId)
  assert.equal(peer.hasUnverifiedDevices, true)
  assert.equal(peer.devices[0].status, 'pending')
})

test('getRoomSecuritySummary: device information still loading -> unknown', async (t) => {
  let resolveDevices
  let markDevicesRequested
  const devicesRequested = new Promise((resolve) => { markDevicesRequested = resolve })
  const { service, crypto } = createRoomSummaryHarness()
  t.after(() => service.dispose())
  // Let initial harness startup refresh settle cleanly before injecting a stalled request
  await service.refreshDevices({ forceDownload: false })

  let blockedOnce = false
  crypto.getUserDeviceInfo = () => {
    if (!blockedOnce) {
      blockedOnce = true
      return new Promise((resolve) => {
        resolveDevices = resolve
        markDevicesRequested()
      })
    }
    return Promise.resolve(new Map())
  }

  const refreshPromise = service.refreshDevices()
  await devicesRequested
  const summary = service.getRoomSecuritySummary('!dm:example.test')
  assert.ok(summary)
  assert.equal(summary.overallStatus, 'unknown')
  for (const member of summary.members) {
    assert.equal(member.loadState, 'loading')
    assert.equal(member.hasUnverifiedDevices, null)
  }

  resolveDevices(new Map())
  await refreshPromise
})

test('getRoomSecuritySummary: device information error -> unknown', async (t) => {
  const { service } = createRoomSummaryHarness({
    getUserDeviceInfoError: new Error('network error'),
  })
  t.after(() => service.dispose())
  await service.refreshDevices()

  const summary = service.getRoomSecuritySummary('!dm:example.test')
  assert.ok(summary)
  assert.equal(summary.overallStatus, 'unknown')
  for (const member of summary.members) {
    assert.equal(member.loadState, 'error')
    assert.equal(member.hasUnverifiedDevices, null)
  }
})

test('getRoomSecuritySummary: participant with no active devices -> unknown', async (t) => {
  const devicesByUser = new Map([
    [ownUserId, new Map([[ownDeviceId, { deviceId: ownDeviceId, displayName: 'Laptop' }]])],
    [peerUserId, new Map()],
  ])
  const { service } = createRoomSummaryHarness({
    devicesByUser,
    deviceStatus: async () => makeVerifiedStatus(),
  })
  t.after(() => service.dispose())
  await service.refreshDevices()

  const summary = service.getRoomSecuritySummary('!dm:example.test')
  assert.ok(summary)
  assert.equal(summary.overallStatus, 'unknown')
  const own = summary.members.find((m) => m.userId === ownUserId)
  const peer = summary.members.find((m) => m.userId === peerUserId)
  assert.equal(own.loadState, 'loaded')
  assert.equal(own.hasUnverifiedDevices, false)
  assert.equal(peer.loadState, 'empty')
  assert.equal(peer.hasUnverifiedDevices, null)
})

test('getRoomSecuritySummary: blocked device -> warning', async (t) => {
  const { service } = createRoomSummaryHarness({
    deviceStatus: async (_userId, deviceId) =>
      deviceId === 'DEVICE_B' ? makeBlockedStatus() : makeVerifiedStatus(),
  })
  t.after(() => service.dispose())
  await service.refreshDevices()

  const summary = service.getRoomSecuritySummary('!dm:example.test')
  assert.ok(summary)
  assert.equal(summary.overallStatus, 'warning')
  assert.equal(summary.blockedDeviceCount, 1)
  assert.equal(summary.verifiedDeviceCount, 2)
  const peer = summary.members.find((m) => m.userId === peerUserId)
  assert.equal(peer.hasUnverifiedDevices, true)
  assert.equal(peer.devices[0].status, 'blocked')
})

test('getRoomSecuritySummary: changed participant identity -> warning', async (t) => {
  const { service } = createRoomSummaryHarness({
    deviceStatus: async () => makeVerifiedStatus(),
    userStatus: async (userId) => ({
      known: true,
      isVerified: () => true,
      isCrossSigningVerified: () => true,
      wasCrossSigningVerified: () => true,
      needsUserApproval: userId === peerUserId,
    }),
  })
  t.after(() => service.dispose())
  await service.refreshDevices()

  const summary = service.getRoomSecuritySummary('!dm:example.test')
  assert.ok(summary)
  assert.equal(summary.overallStatus, 'warning')
  const peer = summary.members.find((m) => m.userId === peerUserId)
  assert.equal(peer.hasChangedIdentity, true)
})

test('getRoomSecuritySummary: failed verification attempt -> warning', async (t) => {
  const { service, client } = createRoomSummaryHarness({
    deviceStatus: async (_userId, deviceId) =>
      deviceId === 'DEVICE_B' ? makeUnverifiedStatus() : makeVerifiedStatus(),
  })
  t.after(() => service.dispose())
  await service.refreshDevices()

  const request = new FakeRequest({ otherUserId: peerUserId, otherDeviceId: 'DEVICE_B', transactionId: 'fail-room-txn' })
  request.accept = async () => { throw new Error('accept failed') }
  client.emit(CryptoEvent.VerificationRequestReceived, request)
  const id = service.getSnapshot().flows[0].id
  await service.acceptRequest(id)

  const summary = service.getRoomSecuritySummary('!dm:example.test')
  assert.ok(summary)
  assert.equal(summary.overallStatus, 'warning')
  assert.equal(summary.failedDeviceCount, 1)
  const peer = summary.members.find((m) => m.userId === peerUserId)
  assert.equal(peer.hasUnverifiedDevices, true)
  assert.equal(peer.devices[0].status, 'failed')
})

test('getRoomSecuritySummary: unencrypted room -> unknown', async (t) => {
  const { service } = createRoomSummaryHarness({
    room: makeRoom({ encrypted: false }),
    deviceStatus: async () => makeVerifiedStatus(),
  })
  t.after(() => service.dispose())
  await service.refreshDevices()

  const summary = service.getRoomSecuritySummary('!dm:example.test')
  assert.ok(summary)
  assert.equal(summary.encrypted, false)
  assert.equal(summary.overallStatus, 'unknown')
})

test('getRoomSecuritySummary: missing room -> null', (t) => {
  const { service } = createRoomSummaryHarness({ room: null })
  t.after(() => service.dispose())

  assert.equal(service.getRoomSecuritySummary('!nonexistent:example.test'), null)
})

test('getRoomSecuritySummary: multiple participants with mixed device trust states', async (t) => {
  const devicesByUser = new Map([
    [ownUserId, new Map([
      [ownDeviceId, { deviceId: ownDeviceId, displayName: 'Laptop' }],
      ['DEVICE_C', { deviceId: 'DEVICE_C', displayName: 'Phone' }],
    ])],
    [peerUserId, new Map([
      ['DEVICE_B', { deviceId: 'DEVICE_B', displayName: 'Bob Laptop' }],
      ['DEVICE_D', { deviceId: 'DEVICE_D', displayName: 'Bob Tablet' }],
    ])],
  ])
  const { service } = createRoomSummaryHarness({
    devicesByUser,
    deviceStatus: async (_userId, deviceId) => {
      if (deviceId === ownDeviceId || deviceId === 'DEVICE_B') return makeVerifiedStatus()
      if (deviceId === 'DEVICE_C') return makeUnverifiedStatus()
      return null
    },
  })
  t.after(() => service.dispose())
  await service.refreshDevices()

  const summary = service.getRoomSecuritySummary('!dm:example.test')
  assert.ok(summary)
  assert.equal(summary.overallStatus, 'unknown')
  assert.equal(summary.verifiedDeviceCount, 2)
  assert.equal(summary.unverifiedDeviceCount, 1)
  assert.equal(summary.unknownDeviceCount, 1)
  assert.equal(summary.blockedDeviceCount, 0)
  assert.equal(summary.failedDeviceCount, 0)
  assert.equal(summary.pendingDeviceCount, 0)
  const own = summary.members.find((m) => m.userId === ownUserId)
  const peer = summary.members.find((m) => m.userId === peerUserId)
  assert.equal(own.hasUnverifiedDevices, true)
  assert.equal(peer.hasUnverifiedDevices, true)
  assert.equal(peer.devices.find((d) => d.deviceId === 'DEVICE_B').status, 'verified')
  assert.equal(peer.devices.find((d) => d.deviceId === 'DEVICE_D').status, 'unknown')
})

test('getRoomSecuritySummary: failed attempt followed by active attempt -> pending/unverified', async (t) => {
  const { service, client } = createRoomSummaryHarness({
    deviceStatus: async (_userId, deviceId) =>
      deviceId === 'DEVICE_B' ? makeUnverifiedStatus() : makeVerifiedStatus(),
  })
  t.after(() => service.dispose())
  await service.refreshDevices()

  const failedReq = new FakeRequest({ otherUserId: peerUserId, otherDeviceId: 'DEVICE_B', transactionId: 'hist-fail-1' })
  failedReq.accept = async () => { throw new Error('accept failed') }
  client.emit(CryptoEvent.VerificationRequestReceived, failedReq)
  await service.acceptRequest(service.getSnapshot().flows[0].id)

  const retryReq = new FakeRequest({ otherUserId: peerUserId, otherDeviceId: 'DEVICE_B', transactionId: 'hist-retry-2' })
  client.emit(CryptoEvent.VerificationRequestReceived, retryReq)

  const summary = service.getRoomSecuritySummary('!dm:example.test')
  assert.ok(summary)
  assert.equal(summary.overallStatus, 'unverified')
  assert.equal(summary.failedDeviceCount, 0)
  assert.equal(summary.pendingDeviceCount, 1)
  const peer = summary.members.find((m) => m.userId === peerUserId)
  assert.equal(peer.devices[0].status, 'pending')
})

test('getRoomSecuritySummary: failed attempt followed by successful verification -> verified', async (t) => {
  let verified = false
  const { service, client } = createRoomSummaryHarness({
    deviceStatus: async (_userId, deviceId) =>
      deviceId === 'DEVICE_B' && !verified ? makeUnverifiedStatus() : makeVerifiedStatus(),
  })
  t.after(() => service.dispose())
  await service.refreshDevices()

  const failedReq = new FakeRequest({ otherUserId: peerUserId, otherDeviceId: 'DEVICE_B', transactionId: 'fail-then-ok-1' })
  failedReq.accept = async () => { throw new Error('accept failed') }
  client.emit(CryptoEvent.VerificationRequestReceived, failedReq)
  await service.acceptRequest(service.getSnapshot().flows[0].id)

  const okReq = new FakeRequest({ otherUserId: peerUserId, otherDeviceId: 'DEVICE_B', transactionId: 'fail-then-ok-2', phase: VerificationPhase.Done })
  client.emit(CryptoEvent.VerificationRequestReceived, okReq)
  verified = true
  await service.refreshDevices()

  const summary = service.getRoomSecuritySummary('!dm:example.test')
  assert.ok(summary)
  assert.equal(summary.overallStatus, 'verified')
  assert.equal(summary.failedDeviceCount, 0)
  assert.equal(summary.verifiedDeviceCount, 3)
})

test('getRoomSecuritySummary: user cancellation remains unverified, not failed', async (t) => {
  const { service, client } = createRoomSummaryHarness({
    deviceStatus: async (_userId, deviceId) =>
      deviceId === 'DEVICE_B' ? makeUnverifiedStatus() : makeVerifiedStatus(),
  })
  t.after(() => service.dispose())
  await service.refreshDevices()

  const req = new FakeRequest({ otherUserId: peerUserId, otherDeviceId: 'DEVICE_B', transactionId: 'cancel-txn-1' })
  client.emit(CryptoEvent.VerificationRequestReceived, req)
  await service.rejectRequest(service.getSnapshot().flows[0].id)

  const summary = service.getRoomSecuritySummary('!dm:example.test')
  assert.ok(summary)
  assert.equal(summary.overallStatus, 'unverified')
  assert.equal(summary.failedDeviceCount, 0)
  assert.equal(summary.unverifiedDeviceCount, 1)
  const peer = summary.members.find((m) => m.userId === peerUserId)
  assert.equal(peer.devices[0].status, 'unverified')
})

test('getRoomSecuritySummary: timeout remains unverified with expiration reason', async (t) => {
  const { service, client } = createRoomSummaryHarness({
    deviceStatus: async (_userId, deviceId) =>
      deviceId === 'DEVICE_B' ? makeUnverifiedStatus() : makeVerifiedStatus(),
  })
  t.after(() => service.dispose())
  await service.refreshDevices()

  const req = new FakeRequest({ otherUserId: peerUserId, otherDeviceId: 'DEVICE_B', transactionId: 'timeout-txn-1' })
  client.emit(CryptoEvent.VerificationRequestReceived, req)
  req.expire()

  const summary = service.getRoomSecuritySummary('!dm:example.test')
  assert.ok(summary)
  assert.equal(summary.overallStatus, 'unverified')
  assert.equal(summary.failedDeviceCount, 0)
  const peer = summary.members.find((m) => m.userId === peerUserId)
  assert.equal(peer.devices[0].status, 'unverified')
  assert.match(peer.devices[0].trustReason, /expired/i)
})

test('getRoomSecuritySummary: SAS mismatch remains unverified with mismatch reason', async (t) => {
  const { service, client } = createRoomSummaryHarness({
    deviceStatus: async (_userId, deviceId) =>
      deviceId === 'DEVICE_B' ? makeUnverifiedStatus() : makeVerifiedStatus(),
  })
  t.after(() => service.dispose())
  await service.refreshDevices()

  const req = new FakeRequest({ otherUserId: peerUserId, otherDeviceId: 'DEVICE_B', transactionId: 'mismatch-txn-1' })
  client.emit(CryptoEvent.VerificationRequestReceived, req)
  req.phase = VerificationPhase.Cancelled
  req.cancellationCode = 'm.mismatched_sas'
  req.emit(VerificationRequestEvent.Change)

  const summary = service.getRoomSecuritySummary('!dm:example.test')
  assert.ok(summary)
  assert.equal(summary.overallStatus, 'unverified')
  assert.equal(summary.failedDeviceCount, 0)
  const peer = summary.members.find((m) => m.userId === peerUserId)
  assert.equal(peer.devices[0].status, 'unverified')
  assert.match(peer.devices[0].trustReason, /did not match/i)
})

test('getRoomSecuritySummary: multiple historical requests use most recent flow', async (t) => {
  const { service, client } = createRoomSummaryHarness({
    deviceStatus: async (_userId, deviceId) =>
      deviceId === 'DEVICE_B' ? makeUnverifiedStatus() : makeVerifiedStatus(),
  })
  t.after(() => service.dispose())
  await service.refreshDevices()

  const oldFail = new FakeRequest({ otherUserId: peerUserId, otherDeviceId: 'DEVICE_B', transactionId: 'multi-1' })
  oldFail.accept = async () => { throw new Error('old accept failure') }
  client.emit(CryptoEvent.VerificationRequestReceived, oldFail)
  await service.acceptRequest(service.getSnapshot().flows[0].id)

  const laterCancel = new FakeRequest({ otherUserId: peerUserId, otherDeviceId: 'DEVICE_B', transactionId: 'multi-2' })
  client.emit(CryptoEvent.VerificationRequestReceived, laterCancel)
  await service.rejectRequest(service.getSnapshot().flows[1].id)

  const summary = service.getRoomSecuritySummary('!dm:example.test')
  assert.ok(summary)
  assert.equal(summary.overallStatus, 'unverified')
  assert.equal(summary.failedDeviceCount, 0)
  const peer = summary.members.find((m) => m.userId === peerUserId)
  assert.equal(peer.devices[0].status, 'unverified')
})

test('P0-3: evaluateDeviceTrustState applies identical rules to current and remote devices and never upgrades local-only trust', async () => {
  const { evaluateDeviceTrustState, deviceTrustFromState } = await import('../src/matrixVerification.ts')

  assert.equal(evaluateDeviceTrustState(null), 'unknown')
  assert.equal(evaluateDeviceTrustState({ blocked: true, crossSigningVerified: true, localVerified: true }), 'blocked')
  assert.equal(evaluateDeviceTrustState({ blocked: false, crossSigningVerified: true, localVerified: false }), 'verified_cross_signed')
  assert.equal(evaluateDeviceTrustState({ blocked: false, crossSigningVerified: false, localVerified: true }), 'verified_local_only')
  assert.equal(evaluateDeviceTrustState({ blocked: false, crossSigningVerified: false, localVerified: false }), 'unverified')

  assert.equal(deviceTrustFromState('verified_cross_signed'), 'verified')
  assert.equal(deviceTrustFromState('verified_local_only'), 'unverified')
  assert.equal(deviceTrustFromState('unverified'), 'unverified')
  assert.equal(deviceTrustFromState('blocked'), 'blocked')
  assert.equal(deviceTrustFromState('unknown'), 'unknown')
})

test('P0-3: remote device with localVerified=true only is classified as verified_local_only (never cross-signed verified)', async () => {
  const { crypto } = makeCrypto()
  crypto.getDeviceVerificationStatus = async (_userId, deviceId) => ({
    blocked: false,
    localVerified: true,
    crossSigningVerified: false,
    signedByOwner: false,
    isVerified: () => true,
  })
  const room = {
    roomId: '!dm:example.test',
    name: 'Bob',
    hasEncryptionStateEvent: () => true,
    getMyMembership: () => 'join',
    getMember: (id) => ({ userId: id, name: id === ownUserId ? 'Alice' : 'Bob', membership: 'join' }),
    getJoinedMembers: () => [
      { userId: ownUserId, name: 'Alice', membership: 'join' },
      { userId: peerUserId, name: 'Bob', membership: 'join' },
    ],
  }
  const client = new FakeClient(crypto, room)
  const service = new MatrixVerificationService(client, ownUserId, ownDeviceId, {
    isSecureContext: () => true,
    onSnapshot: () => {},
  })
  service.start()
  service.setObservedUsers([ownUserId, peerUserId])
  await service.refreshDevices()

  const snap = service.getSnapshot()
  const ownDevice = snap.users.find((u) => u.userId === ownUserId)?.devices.find((d) => d.deviceId === ownDeviceId)
  const peerDevice = snap.users.find((u) => u.userId === peerUserId)?.devices.find((d) => d.deviceId === 'DEVICE_B')
  assert.equal(ownDevice?.trustState, 'verified_local_only')
  assert.equal(ownDevice?.trust, 'unverified')
  assert.equal(peerDevice?.trustState, 'verified_local_only')
  assert.equal(peerDevice?.trust, 'unverified')

  const summary = service.getRoomSecuritySummary('!dm:example.test')
  assert.equal(summary?.overallStatus, 'unverified')
  assert.equal(summary?.verifiedDeviceCount, 0)
  assert.equal(summary?.localOnlyVerifiedDeviceCount, 3)
  service.dispose()
})

test('P0-3: onKeysChanged / onTrustChanged / onDevicesUpdated do not cancel pending forced trust refresh', async () => {
  const { crypto } = makeCrypto()
  const forceCalls = []
  const origGetUserDeviceInfo = crypto.getUserDeviceInfo
  crypto.getUserDeviceInfo = async (userIds, force) => {
    forceCalls.push(Boolean(force))
    return origGetUserDeviceInfo(userIds, force)
  }
  const client = new FakeClient(crypto)
  const service = new MatrixVerificationService(client, ownUserId, ownDeviceId, {
    isSecureContext: () => true,
    onSnapshot: () => {},
  })
  service.start()
  await service.refreshDevices()
  forceCalls.length = 0

  // Trigger a scheduled forced trust refresh (short delay for test determinism)
  service.scheduleTrustRefresh(60)
  // Fire cache events before the forced refresh fires — must NOT cancel it
  client.emit(CryptoEvent.KeysChanged)
  client.emit(CryptoEvent.UserTrustStatusChanged, ownUserId)
  client.emit(CryptoEvent.DevicesUpdated, [ownUserId])

  await new Promise((resolve) => setTimeout(resolve, 140))
  assert.ok(forceCalls.includes(true), 'pending forced /keys/query trust refresh must still execute after cache events')
  service.dispose()
})

test('BUG-001: requestVerificationDM refreshes peer cross-signing identity and devices before calling SDK', async () => {
  const { crypto } = makeCrypto()
  const callOrder = []
  crypto.userHasCrossSigningKeys = async (uid, force) => {
    callOrder.push(`userHasCrossSigningKeys:${uid}:${Boolean(force)}`)
    return true
  }
  crypto.getUserDeviceInfo = async (uids, force) => {
    callOrder.push(`getUserDeviceInfo:${uids.join(',')}:${Boolean(force)}`)
    return new Map(uids.map((id) => [id, new Map([['DEV_B', { deviceId: 'DEV_B' }]])]))
  }
  crypto.getUserVerificationStatus = async (uid) => {
    callOrder.push(`getUserVerificationStatus:${uid}`)
    return {
      known: true,
      isVerified: () => false,
      isCrossSigningVerified: () => false,
      wasCrossSigningVerified: () => false,
      needsUserApproval: false,
    }
  }
  crypto.requestVerificationDM = async (uid, rid) => {
    callOrder.push(`requestVerificationDM:${uid}:${rid}`)
    return new FakeRequest({ otherUserId: uid, roomId: rid })
  }

  const room = makeRoom()
  const client = new FakeClient(crypto, room)
  const service = new MatrixVerificationService(client, ownUserId, ownDeviceId, {
    isSecureContext: () => true,
    onSnapshot: () => {},
  })
  service.start()
  await service.refreshDevices()
  callOrder.length = 0

  await service.requestVerificationDM(peerUserId, '!dm:example.test')
  assert.deepEqual(callOrder, [
    `userHasCrossSigningKeys:${peerUserId}:true`,
    `getUserDeviceInfo:${peerUserId}:true`,
    `getUserVerificationStatus:${peerUserId}`,
    `requestVerificationDM:${peerUserId}:!dm:example.test`,
  ])
  service.dispose()
})

test('BUG-001: requestVerificationDM rejects peer without published cross-signing keys without calling SDK', async () => {
  const { crypto } = makeCrypto()
  let sdkCalled = false
  crypto.userHasCrossSigningKeys = async () => false
  crypto.requestVerificationDM = async () => {
    sdkCalled = true
    return new FakeRequest({ otherUserId: peerUserId, roomId: '!dm:example.test' })
  }

  const client = new FakeClient(crypto, makeRoom())
  const service = new MatrixVerificationService(client, ownUserId, ownDeviceId, {
    isSecureContext: () => true,
    onSnapshot: () => {},
  })
  service.start()

  await assert.rejects(
    () => service.requestVerificationDM(peerUserId, '!dm:example.test'),
    /has not set up Matrix cross-signing/i,
  )
  assert.equal(sdkCalled, false)
  service.dispose()
})

test('BUG-001: requestVerificationDM aborts cleanly when identity refresh or device refresh fails', async () => {
  const { crypto } = makeCrypto()
  let sdkCalled = false
  crypto.requestVerificationDM = async () => {
    sdkCalled = true
    return new FakeRequest({ otherUserId: peerUserId, roomId: '!dm:example.test' })
  }
  const client = new FakeClient(crypto, makeRoom())
  const service = new MatrixVerificationService(client, ownUserId, ownDeviceId, {
    isSecureContext: () => true,
    onSnapshot: () => {},
  })
  service.start()

  // Identity refresh failure
  crypto.userHasCrossSigningKeys = async () => { throw new Error('network timeout') }
  await assert.rejects(
    () => service.requestVerificationDM(peerUserId, '!dm:example.test'),
    /Could not check this person’s cross-signing identity/i,
  )
  assert.equal(sdkCalled, false)

  // Device refresh failure
  crypto.userHasCrossSigningKeys = async () => true
  crypto.getUserDeviceInfo = async () => { throw new Error('503 unavailable') }
  await assert.rejects(
    () => service.requestVerificationDM(peerUserId, '!dm:example.test'),
    /Could not load this person’s active device list/i,
  )
  assert.equal(sdkCalled, false)
  service.dispose()
})

test('BUG-001: requestVerificationDM translates residual unknown userId and rejects invalid IDs', async () => {
  const { crypto } = makeCrypto()
  crypto.userHasCrossSigningKeys = async () => true
  crypto.requestVerificationDM = async (uid) => { throw new Error(`unknown userId ${uid}`) }
  const client = new FakeClient(crypto, makeRoom())
  const service = new MatrixVerificationService(client, ownUserId, ownDeviceId, {
    isSecureContext: () => true,
    onSnapshot: () => {},
  })
  service.start()

  await assert.rejects(
    () => service.requestVerificationDM('invalid-user', '!dm:example.test'),
    /valid Matrix user ID/i,
  )
  await assert.rejects(
    () => service.requestVerificationDM(peerUserId, 'invalid-room'),
    /valid encrypted room/i,
  )
  await assert.rejects(
    () => service.requestVerificationDM(peerUserId, '!dm:example.test'),
    /cross-signing identity is not available on this device yet/i,
  )
  service.dispose()
})

test('BUG-001: concurrent duplicate requestVerificationDM calls deduplicate without extra refreshes', async () => {
  const { crypto } = makeCrypto()
  let identityCalls = 0
  let releasePeerIdentity
  const baseUserHasCrossSigningKeys = crypto.userHasCrossSigningKeys
  crypto.userHasCrossSigningKeys = async (uid) => {
    if (uid !== peerUserId) return baseUserHasCrossSigningKeys(uid)
    identityCalls += 1
    await new Promise((resolve) => { releasePeerIdentity = resolve })
    return true
  }
  const client = new FakeClient(crypto, makeRoom())
  const service = new MatrixVerificationService(client, ownUserId, ownDeviceId, {
    isSecureContext: () => true,
    onSnapshot: () => {},
  })
  service.start()
  await service.refreshDevices()

  const first = service.requestVerificationDM(peerUserId, '!dm:example.test')
  await assert.rejects(
    () => service.requestVerificationDM(peerUserId, '!dm:example.test'),
    /already in progress/i,
  )
  releasePeerIdentity()
  await first
  assert.equal(identityCalls, 1)
  service.dispose()
})

test('P0-3 matrix: blocked device overrides crossSigningVerified and localVerified and clears stale verified state on refresh', async () => {
  const { crypto } = makeCrypto()
  let peerBlocked = false
  crypto.getDeviceVerificationStatus = async (_userId, deviceId) => ({
    blocked: deviceId === 'DEVICE_B' && peerBlocked,
    localVerified: true,
    crossSigningVerified: true,
    signedByOwner: true,
    isVerified: () => !(deviceId === 'DEVICE_B' && peerBlocked),
  })
  const room = makeRoom()
  const client = new FakeClient(crypto, room)
  const service = new MatrixVerificationService(client, ownUserId, ownDeviceId, {
    isSecureContext: () => true,
    onSnapshot: () => {},
  })
  service.start()
  service.setObservedUsers([ownUserId, peerUserId])
  await service.refreshDevices()

  // Initially cross-signed verified
  let snap = service.getSnapshot()
  let peerDev = snap.users.find((u) => u.userId === peerUserId)?.devices.find((d) => d.deviceId === 'DEVICE_B')
  assert.equal(peerDev?.trustState, 'verified_cross_signed')
  assert.equal(peerDev?.trust, 'verified')
  assert.equal(service.getRoomSecuritySummary('!dm:example.test')?.overallStatus, 'verified')

  // Simulate SDK block (LocalTrust.BlackListed) followed by explicit refreshDevices()
  peerBlocked = true
  await service.refreshDevices({ forceDownload: true })

  snap = service.getSnapshot()
  peerDev = snap.users.find((u) => u.userId === peerUserId)?.devices.find((d) => d.deviceId === 'DEVICE_B')
  assert.equal(peerDev?.trustState, 'blocked')
  assert.equal(peerDev?.trust, 'blocked')
  const summary = service.getRoomSecuritySummary('!dm:example.test')
  assert.equal(summary?.overallStatus, 'warning')
  assert.equal(summary?.blockedDeviceCount, 1)
  assert.equal(summary?.verifiedDeviceCount, 2)
  assert.equal(summary?.members.find((m) => m.userId === peerUserId)?.devices[0]?.status, 'blocked')
  service.dispose()
})

test('P0-3 matrix: locked cross-signing does not downgrade an independently verified cross-signed device', async () => {
  const { crypto } = makeCrypto()
  crypto.crossSigningReady = false // cross-signing locked / private keys not cached
  crypto.secretStorageReady = true
  crypto.identityExists = true
  crypto.getDeviceVerificationStatus = async () => ({
    blocked: false,
    localVerified: false,
    crossSigningVerified: true,
    signedByOwner: true,
    isVerified: () => true,
  })
  const room = makeRoom()
  const client = new FakeClient(crypto, room)
  const service = new MatrixVerificationService(client, ownUserId, ownDeviceId, {
    isSecureContext: () => true,
    onSnapshot: () => {},
  })
  service.start()
  service.setObservedUsers([ownUserId, peerUserId])
  await service.refreshDevices()

  const snap = service.getSnapshot()
  assert.equal(snap.crossSigningReady, false)
  const ownDev = snap.users.find((u) => u.userId === ownUserId)?.devices.find((d) => d.deviceId === ownDeviceId)
  const peerDev = snap.users.find((u) => u.userId === peerUserId)?.devices.find((d) => d.deviceId === 'DEVICE_B')
  assert.equal(ownDev?.trustState, 'verified_cross_signed')
  assert.equal(peerDev?.trustState, 'verified_cross_signed')
  assert.equal(service.getRoomSecuritySummary('!dm:example.test')?.overallStatus, 'verified')
  service.dispose()
})

test('P0-3 matrix: network failure during trust refresh never reports verified state', async () => {
  const { crypto } = makeCrypto()
  crypto.getUserDeviceInfo = async () => { throw new Error('network unreachable') }
  crypto.getUserVerificationStatus = async () => { throw new Error('network unreachable') }
  const room = makeRoom()
  const client = new FakeClient(crypto, room)
  const service = new MatrixVerificationService(client, ownUserId, ownDeviceId, {
    isSecureContext: () => true,
    onSnapshot: () => {},
  })
  service.start()
  service.setObservedUsers([ownUserId, peerUserId])
  await service.refreshDevices()

  const summary = service.getRoomSecuritySummary('!dm:example.test')
  assert.equal(summary?.overallStatus, 'unknown')
  assert.equal(summary?.verifiedDeviceCount, 0)
  service.dispose()
})

test('P0-3 matrix: DeviceVerificationDialog renders distinct labels for Cross-signed, Locally verified, Blocked, and Unknown', () => {
  const dialogSrc = fs.readFileSync(
    path.join(process.cwd(), 'src/components/DeviceVerificationDialog.tsx'),
    'utf8',
  )
  assert.match(dialogSrc, /'Cross-signed'/)
  assert.match(dialogSrc, /'Locally verified'/)
  assert.match(dialogSrc, /'Blocked on this device'/)
  assert.match(dialogSrc, /'Status unavailable'/)
  assert.match(dialogSrc, /'Verified \(cross-signed\)'/)
  assert.match(dialogSrc, /verified_local_only/)
})

test('P0-3 matrix: delayed trust propagation transitions unverified -> verified_cross_signed via forced refresh without duplicate requests', async () => {
  const { crypto } = makeCrypto()
  let remoteSigned = false
  let forceRefreshCount = 0
  const baseGetDevices = crypto.getUserDeviceInfo
  crypto.getUserDeviceInfo = async (userIds, force) => {
    if (force) forceRefreshCount += 1
    return baseGetDevices(userIds, force)
  }
  crypto.getDeviceVerificationStatus = async (_userId, deviceId) => ({
    blocked: false,
    localVerified: deviceId === ownDeviceId,
    crossSigningVerified: deviceId === ownDeviceId || (deviceId === 'DEVICE_B' && remoteSigned),
    signedByOwner: remoteSigned,
    isVerified: () => deviceId === ownDeviceId || (deviceId === 'DEVICE_B' && remoteSigned),
  })
  const room = makeRoom()
  const client = new FakeClient(crypto, room)
  const service = new MatrixVerificationService(client, ownUserId, ownDeviceId, {
    isSecureContext: () => true,
    onSnapshot: () => {},
  })
  service.start()
  service.setObservedUsers([ownUserId, peerUserId])
  await service.refreshDevices()

  // Before remote signature propagates: peer is unverified
  let peerDev = service.getSnapshot().users.find((u) => u.userId === peerUserId)?.devices.find((d) => d.deviceId === 'DEVICE_B')
  assert.equal(peerDev?.trustState, 'unverified')

  forceRefreshCount = 0
  service.scheduleTrustRefresh(80)
  // Cache events arrive early before remote signature propagates
  client.emit(CryptoEvent.KeysChanged)
  client.emit(CryptoEvent.UserTrustStatusChanged, peerUserId)
  // Still unverified before authoritative refresh
  peerDev = service.getSnapshot().users.find((u) => u.userId === peerUserId)?.devices.find((d) => d.deviceId === 'DEVICE_B')
  assert.equal(peerDev?.trustState, 'unverified')

  // Remote signature lands before the scheduled forced refresh runs
  remoteSigned = true
  await new Promise((r) => setTimeout(r, 150))

  peerDev = service.getSnapshot().users.find((u) => u.userId === peerUserId)?.devices.find((d) => d.deviceId === 'DEVICE_B')
  assert.equal(peerDev?.trustState, 'verified_cross_signed')
  assert.equal(forceRefreshCount, 1, 'exactly one authoritative forced refresh must execute')
  service.dispose()
})

test('P0-3 block/unblock: calls SDK setDeviceBlocked then refreshes local trust, clearing stale verified state and not auto-promoting on unblock', async () => {
  const { crypto } = makeCrypto()
  const callOrder = []
  let blocked = false
  crypto.setDeviceBlocked = async (uid, did, value) => {
    callOrder.push(`setDeviceBlocked:${uid}:${did}:${value}`)
    blocked = value
  }
  const baseGetDevices = crypto.getUserDeviceInfo
  crypto.getUserDeviceInfo = async (userIds, force) => {
    callOrder.push(`getUserDeviceInfo:${userIds.join(',')}:${Boolean(force)}`)
    return baseGetDevices(userIds, force)
  }
  crypto.getDeviceVerificationStatus = async (_uid, did) => ({
    blocked: did === 'DEVICE_B' && blocked,
    localVerified: false,
    crossSigningVerified: did === 'DEVICE_B' ? !blocked && false : true,
    signedByOwner: false,
    isVerified: () => did !== 'DEVICE_B',
  })

  const client = new FakeClient(crypto, makeRoom())
  const service = new MatrixVerificationService(client, ownUserId, ownDeviceId, {
    isSecureContext: () => true,
    onSnapshot: () => {},
  })
  service.start()
  service.setObservedUsers([ownUserId, peerUserId])
  await service.refreshDevices()
  callOrder.length = 0

  await service.setDeviceBlocked(peerUserId, 'DEVICE_B', true)
  assert.equal(callOrder[0], `setDeviceBlocked:${peerUserId}:DEVICE_B:true`)
  assert.ok(callOrder.slice(1).some((c) => c.startsWith('getUserDeviceInfo:')))
  let peerDev = service.getSnapshot().users.find((u) => u.userId === peerUserId)?.devices.find((d) => d.deviceId === 'DEVICE_B')
  assert.equal(peerDev?.trustState, 'blocked')
  assert.equal(peerDev?.trust, 'blocked')

  callOrder.length = 0
  await service.setDeviceBlocked(peerUserId, 'DEVICE_B', false)
  assert.equal(callOrder[0], `setDeviceBlocked:${peerUserId}:DEVICE_B:false`)
  assert.ok(callOrder.slice(1).some((c) => c.startsWith('getUserDeviceInfo:')))
  peerDev = service.getSnapshot().users.find((u) => u.userId === peerUserId)?.devices.find((d) => d.deviceId === 'DEVICE_B')
  assert.equal(peerDev?.trustState, 'unverified')
  assert.equal(peerDev?.trust, 'unverified')
  service.dispose()
})

test('P0-3 block/unblock: validates IDs, blocks active self-block, rejects duplicates, and surfaces mutation/refresh failures distinctly', async () => {
  const { crypto } = makeCrypto()
  let blockedState = false
  let releaseMutation
  crypto.setDeviceBlocked = async (_uid, _did, value) => {
    blockedState = value
  }
  crypto.getDeviceVerificationStatus = async (_uid, did) => ({
    blocked: did === 'DEVICE_B' && blockedState,
    localVerified: false,
    crossSigningVerified: true,
    signedByOwner: true,
    isVerified: () => !(did === 'DEVICE_B' && blockedState),
  })
  const client = new FakeClient(crypto, makeRoom())
  const service = new MatrixVerificationService(client, ownUserId, ownDeviceId, {
    isSecureContext: () => true,
    onSnapshot: () => {},
  })
  service.start()
  service.setObservedUsers([ownUserId, peerUserId])
  await service.refreshDevices()

  await assert.rejects(() => service.setDeviceBlocked('bad-user', 'DEVICE_B', true), /valid Matrix user ID/i)
  await assert.rejects(() => service.setDeviceBlocked(peerUserId, '   ', true), /valid Matrix device ID/i)
  await assert.rejects(() => service.setDeviceBlocked(ownUserId, ownDeviceId, true), /active device cannot be blocked/i)

  // SDK mutation failure does not flip UI state to blocked
  crypto.setDeviceBlocked = async () => { throw new Error('Unknown device') }
  await assert.rejects(() => service.setDeviceBlocked(peerUserId, 'DEVICE_B', true), /Unknown device/i)
  let peerDev = service.getSnapshot().users.find((u) => u.userId === peerUserId)?.devices.find((d) => d.deviceId === 'DEVICE_B')
  assert.equal(peerDev?.trustState, 'verified_cross_signed')

  // Concurrent duplicate rejected
  crypto.setDeviceBlocked = async () => {
    await new Promise((resolve) => { releaseMutation = resolve })
  }
  const first = service.setDeviceBlocked(peerUserId, 'DEVICE_B', true)
  await assert.rejects(() => service.setDeviceBlocked(peerUserId, 'DEVICE_B', true), /already in progress/i)
  releaseMutation()
  await first

  // Refresh failure reported distinctly after mutation succeeds
  crypto.setDeviceBlocked = async () => { blockedState = true }
  crypto.getUserDeviceInfo = async () => { throw new Error('IDB read error') }
  await assert.rejects(
    () => service.setDeviceBlocked(peerUserId, 'DEVICE_B', true),
    /blocked locally, but refreshing trust status failed/i,
  )
  service.dispose()
})
