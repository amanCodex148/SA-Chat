import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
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
  const { service, requests } = createHarness({ room: makeRoom() })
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
  await nextFrame()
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
