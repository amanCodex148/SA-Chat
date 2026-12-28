import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import test from 'node:test'
import { VerificationPhase } from 'matrix-js-sdk/lib/crypto-api/verification.js'
import { MatrixVerificationService } from '../src/matrixVerification.ts'

function createFakeRoom({ roomId = '!dm:localhost', encrypted = true, myMembership = 'join', peerUserId = '@bob:localhost', peerMembership = 'join' } = {}) {
  return {
    roomId,
    hasEncryptionStateEvent: () => encrypted,
    getMyMembership: () => myMembership,
    getMember: (userId) => (userId === peerUserId ? { membership: peerMembership } : null),
  }
}

function createFakeRequest({
  otherUserId = '@bob:localhost',
  otherDeviceId = 'BOBDEV1',
  roomId = '!dm:localhost',
  isSelfVerification = false,
  phase = VerificationPhase.Requested,
  transactionId = 'txn-peer-1',
} = {}) {
  const emitter = new EventEmitter()
  let currentPhase = phase
  let cancelled = false
  const req = Object.assign(emitter, {
    transactionId,
    otherUserId,
    otherDeviceId,
    roomId,
    isSelfVerification,
    methods: ['m.sas.v1'],
    initiatedByMe: true,
    timeout: 60000,
    verifier: undefined,
    accept: async () => { currentPhase = VerificationPhase.Ready; emitter.emit('change') },
    cancel: async () => { cancelled = true; currentPhase = VerificationPhase.Cancelled; emitter.emit('change') },
    startVerification: async () => { throw new Error('not needed in request test') },
  })
  Object.defineProperties(req, {
    phase: { get: () => currentPhase, enumerable: true },
    pending: { get: () => currentPhase !== VerificationPhase.Done && currentPhase !== VerificationPhase.Cancelled, enumerable: true },
    cancellationCode: { get: () => (cancelled ? 'm.user' : null), enumerable: true },
  })
  return req
}

function createHarness(overrides = {}) {
  const calls = []
  const room = overrides.room ?? createFakeRoom()
  const peerUserId = '@bob:localhost'
  const peerDevices = overrides.peerDevices ?? new Map([[peerUserId, new Map([['BOBDEV1', { deviceId: 'BOBDEV1', displayName: 'Bob Web' }]])]])
  const ownDevices = overrides.ownDevices ?? new Map([['@alice:localhost', new Map([['ALICE1', { deviceId: 'ALICE1' }], ['ALICE2', { deviceId: 'ALICE2' }]])]])

  const crypto = {
    isCrossSigningReady: async () => true,
    isSecretStorageReady: async () => true,
    getUserDeviceInfo: async (userIds, forceDownload) => {
      calls.push({ op: 'getUserDeviceInfo', userIds, forceDownload })
      if (overrides.deviceInfoError) throw overrides.deviceInfoError
      if (userIds.includes(peerUserId)) return peerDevices
      return ownDevices
    },
    getUserVerificationStatus: async (userId) => {
      calls.push({ op: 'getUserVerificationStatus', userId })
      if (overrides.status) return overrides.status
      return {
        known: true,
        needsUserApproval: false,
        isVerified: () => false,
        isCrossSigningVerified: () => false,
        wasCrossSigningVerified: () => false,
      }
    },
    requestVerificationDM: async (userId, roomId) => {
      calls.push({ op: 'requestVerificationDM', userId, roomId })
      if (overrides.dmError) throw overrides.dmError
      return overrides.dmRequest ?? createFakeRequest({ otherUserId: userId, roomId })
    },
    requestOwnUserVerification: async () => {
      calls.push({ op: 'requestOwnUserVerification' })
      return overrides.ownRequest ?? createFakeRequest({ otherUserId: '@alice:localhost', isSelfVerification: true, roomId: undefined, transactionId: 'txn-own-1' })
    },
    getDeviceVerificationStatus: async () => null,
    getOwnDeviceIds: async () => ['ALICE1', 'ALICE2'],
    getCrossSigningKeyId: async () => null,
    getVerificationRequestsToDeviceInProgress: () => [],
  }

  const client = Object.assign(new EventEmitter(), {
    off: function (ev, fn) { return this.removeListener(ev, fn) },
    getUserId: () => '@alice:localhost',
    getDeviceId: () => 'ALICE1',
    getCrypto: () => crypto,
    getRoom: (id) => (room && room.roomId === id ? room : null),
    getRooms: () => (room ? [room] : []),
  })

  const snapshots = []
  const service = new MatrixVerificationService(client, '@alice:localhost', 'ALICE1', {
    isSecureContext: () => true,
    onSnapshot: (s) => snapshots.push(s),
  })
  service.start()

  return { service, client, crypto, calls, snapshots }
}

test('BUG-001: requestVerificationDM discovers peer device keys before checking identity and starting DM verification', async () => {
  const { service, calls } = createHarness()
  try {
    await service.requestVerificationDM('@bob:localhost', '!dm:localhost')
    const flow = service.getSnapshot().flows[0]
    assert.equal(flow.direction, 'outgoing')
    assert.equal(flow.otherUserId, '@bob:localhost')
    assert.equal(flow.completed, false)
    const discoveryIdx = calls.findIndex((c) => c.op === 'getUserDeviceInfo' && c.forceDownload === true && c.userIds?.includes('@bob:localhost'))
    const statusIdx = calls.findIndex((c) => c.op === 'getUserVerificationStatus' && c.userId === '@bob:localhost')
    const dmIdx = calls.findIndex((c) => c.op === 'requestVerificationDM' && c.userId === '@bob:localhost')
    assert.ok(discoveryIdx >= 0, 'must discover peer devices with forceDownload=true')
    assert.ok(statusIdx > discoveryIdx, 'must check user verification status after device discovery')
    assert.ok(dmIdx > statusIdx, 'must start requestVerificationDM after status check')
  } finally {
    service.dispose()
  }
})

test('BUG-001: requestVerificationDM rejects cleanly when peer has no cross-signing identity (known=false)', async () => {
  const { service, calls } = createHarness({
    status: {
      known: false,
      needsUserApproval: false,
      isVerified: () => false,
      isCrossSigningVerified: () => false,
      wasCrossSigningVerified: () => false,
    },
  })
  try {
    await assert.rejects(
      () => service.requestVerificationDM('@bob:localhost', '!dm:localhost'),
      /has not set up cross-signing identity yet/i,
    )
    assert.equal(calls.some((c) => c.op === 'requestVerificationDM'), false)
  } finally {
    service.dispose()
  }
})

test('BUG-001: requestVerificationDM maps raw SDK "unknown userId" error safely without leaking Matrix ID', async () => {
  const { service } = createHarness({
    dmError: new Error('unknown userId @bob:localhost'),
  })
  try {
    await assert.rejects(
      () => service.requestVerificationDM('@bob:localhost', '!dm:localhost'),
      (error) => error instanceof Error && /cross-signing identity is not available/i.test(error.message) && !error.message.includes('@bob:localhost'),
    )
  } finally {
    service.dispose()
  }
})

test('BUG-001: requestVerificationDM rejects cleanly when peer has an empty device list', async () => {
  const { service, calls } = createHarness({
    peerDevices: new Map([['@bob:localhost', new Map()]]),
  })
  try {
    await assert.rejects(
      () => service.requestVerificationDM('@bob:localhost', '!dm:localhost'),
      /No active devices were found for this person/i,
    )
    assert.equal(calls.some((c) => c.op === 'requestVerificationDM'), false)
  } finally {
    service.dispose()
  }
})

test('BUG-001: requestVerificationDM handles network/API failure during device discovery safely', async () => {
  const { service, calls } = createHarness({
    deviceInfoError: new Error('M_UNKNOWN: Synapse unavailable'),
  })
  try {
    await assert.rejects(
      () => service.requestVerificationDM('@bob:localhost', '!dm:localhost'),
      /Could not load this person’s (device keys|active device list)/i,
    )
    assert.equal(calls.some((c) => c.op === 'requestVerificationDM'), false)
  } finally {
    service.dispose()
  }
})

test('BUG-001: requestVerificationDM blocks duplicate verification requests while a peer flow is active', async () => {
  const { service, calls } = createHarness()
  try {
    await service.requestVerificationDM('@bob:localhost', '!dm:localhost')
    await assert.rejects(
      () => service.requestVerificationDM('@bob:localhost', '!dm:localhost'),
      /already in progress/i,
    )
    assert.equal(calls.filter((c) => c.op === 'requestVerificationDM').length, 1)
  } finally {
    service.dispose()
  }
})

test('BUG-001: same-account own-device verification remains functional and cancellation works without marking trusted', async () => {
  const ownReq = createFakeRequest({ otherUserId: '@alice:localhost', isSelfVerification: true, roomId: undefined, transactionId: 'txn-own-cancel' })
  const { service, snapshots } = createHarness({ ownRequest: ownReq })
  try {
    await service.requestOwnUserVerification()
    const flow = service.getSnapshot().flows[0]
    assert.equal(flow.isSelfVerification, true)
    assert.equal(flow.completed, false)
    await service.cancel(flow.id)
    assert.equal(ownReq.phase, VerificationPhase.Cancelled)
    const latest = snapshots[snapshots.length - 1]
    const flowAfter = latest.flows.find((f) => f.id === flow.id)
    assert.equal(flowAfter.completed, false)
  } finally {
    service.dispose()
  }
})

test('BUG-001: DeviceVerificationDialog renders actionError visibly with role="alert" and App.tsx propagates errors', () => {
  const dialogSrc = fs.readFileSync(new URL('../src/components/DeviceVerificationDialog.tsx', import.meta.url), 'utf8')
  const appSrc = fs.readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8')
  assert.match(dialogSrc, /actionError\?: string \| null/)
  assert.match(dialogSrc, /role="alert"/)
  assert.match(appSrc, /setVerificationActionError\(message\)/)
  assert.match(appSrc, /actionError=\{verificationActionError\}/)
})
