import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import {
  CONTACT_DEVICE_ALIASES_STORAGE_KEY,
  CONTACT_HIDDEN_DEVICES_STORAGE_KEY,
  getAliasesForContact,
  getHiddenDevicesForContact,
  getRemoteDeviceAlias,
  hideRemoteDevice,
  isOwnMatrixDevice,
  resolveContactDeviceDisplay,
  restoreRemoteDeviceOriginalName,
  setRemoteDeviceAlias,
  unhideAllRemoteDevices,
  unhideRemoteDevice,
} from '../src/contactDevicePreferences.ts'
import {
  guardCurrentDeviceRevocation,
  renameMatrixDevice,
  revokeMatrixDevice,
} from '../src/matrixDevices.ts'
import { MatrixVerificationService } from '../src/matrixVerification.ts'

function createMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial))
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: (key) => map.delete(key),
    _dump: () => Object.fromEntries(map.entries()),
  }
}

function createUiaServiceHarness({ ownUserId = '@alice:example.test', peerUserId = '@bob:example.test', ownDeviceId = 'ALICE_WEB_1' } = {}) {
  const serverDevices = new Map([
    [ownDeviceId, { device_id: ownDeviceId, display_name: 'Alice Laptop', last_seen_ts: 1_700_000_000_000 }],
    ['ALICE_PHONE', { device_id: 'ALICE_PHONE', display_name: 'Alice Phone', last_seen_ts: 1_700_000_100_000 }],
  ])
  const peerDevices = new Map([
    ['BOB_PHONE', { deviceId: 'BOB_PHONE', displayName: 'Bob Pixel' }],
    ['BOB_TABLET', { deviceId: 'BOB_TABLET', displayName: 'Bob iPad' }],
  ])
  const peerTrust = new Map([
    ['BOB_PHONE', { blocked: false, localVerified: false, crossSigningVerified: false, signedByOwner: true, isVerified: () => false }],
    ['BOB_TABLET', { blocked: false, localVerified: true, crossSigningVerified: true, signedByOwner: true, isVerified: () => true }],
  ])
  const calls = {
    setDeviceDetails: [],
    deleteDevice: [],
    deleteMultipleDevices: [],
  }

  let requireUiaOnRename = true
  const cryptoApi = {
    isCrossSigningReady: async () => true,
    isSecretStorageReady: async () => true,
    userHasCrossSigningKeys: async () => true,
    getUserCrossSigningKeys: async () => ({ master_key: { usage: ['master'] } }),
    getUserVerificationStatus: async (uid) => ({
      known: true,
      isVerified: () => uid === peerUserId,
      isCrossSigningVerified: () => uid === peerUserId,
      wasCrossSigningVerified: () => false,
      needsUserApproval: false,
    }),
    getUserDeviceInfo: async (userIds) => {
      const result = new Map()
      for (const uid of userIds) {
        if (uid === ownUserId) {
          const m = new Map()
          for (const [id, d] of serverDevices.entries()) {
            m.set(id, { deviceId: id, displayName: d.display_name })
          }
          result.set(uid, m)
        } else if (uid === peerUserId) {
          result.set(uid, new Map(peerDevices))
        }
      }
      return result
    },
    getDeviceVerificationStatus: async (uid, did) => {
      if (uid === ownUserId) {
        const verified = did === ownDeviceId
        return { blocked: false, localVerified: verified, crossSigningVerified: verified, signedByOwner: true, isVerified: () => verified }
      }
      return peerTrust.get(did) ?? null
    },
  }

  const client = Object.assign(new EventEmitter(), {
    getUserId: () => ownUserId,
    getDeviceId: () => ownDeviceId,
    getCrypto: () => cryptoApi,
    getDevices: async () => ({ devices: [...serverDevices.values()] }),
    setDeviceDetails: async (deviceId, body) => {
      calls.setDeviceDetails.push({ deviceId, body })
      if (requireUiaOnRename) {
        if (!body.auth) {
          throw Object.assign(new Error('UIA required'), {
            httpStatus: 401,
            data: { flows: [{ stages: ['m.login.password'] }], session: 'uia-rename-1' },
          })
        }
        if (body.auth.password !== 'SecretMatrix!1') {
          throw Object.assign(new Error('Wrong password'), {
            errcode: 'M_FORBIDDEN',
            httpStatus: 401,
            data: { flows: [{ stages: ['m.login.password'] }], session: 'uia-rename-1' },
          })
        }
      }
      const existing = serverDevices.get(deviceId)
      if (!existing) throw new Error('Device not found')
      existing.display_name = body.display_name
      return {}
    },
    deleteDevice: async (deviceId, auth) => {
      calls.deleteDevice.push({ deviceId, auth })
      if (!auth) {
        throw Object.assign(new Error('UIA required'), {
          httpStatus: 401,
          data: { flows: [{ stages: ['m.login.password'] }], session: 'uia-del-1' },
        })
      }
      if (auth.password !== 'SecretMatrix!1') {
        throw Object.assign(new Error('Wrong password'), {
          errcode: 'M_FORBIDDEN',
          httpStatus: 401,
          data: { flows: [{ stages: ['m.login.password'] }], session: 'uia-del-1' },
        })
      }
      serverDevices.delete(deviceId)
      return {}
    },
    deleteMultipleDevices: async (ids, auth) => {
      calls.deleteMultipleDevices.push({ ids, auth })
      return {}
    },
  })

  const service = new MatrixVerificationService(client, ownUserId, ownDeviceId, {
    isSecureContext: () => true,
    onSnapshot: () => {},
  })
  service.start()
  service.setObservedUsers([ownUserId, peerUserId])
  return {
    service,
    client,
    calls,
    serverDevices,
    setRequireUiaOnRename: (value) => { requireUiaOnRename = value },
  }
}

test('ownership detection strictly distinguishes own vs remote contact devices', () => {
  assert.equal(isOwnMatrixDevice({ userId: '@alice:example.test' }, '@alice:example.test'), true)
  assert.equal(isOwnMatrixDevice({ userId: '@bob:example.test' }, '@alice:example.test'), false)
  assert.equal(isOwnMatrixDevice({ userId: '@alice:example.test' }, ''), false)
  assert.equal(isOwnMatrixDevice({ userId: '' }, '@alice:example.test'), false)
})

test('remote device rename stores account-scoped local alias, preserves metadata and trust, persists across reload, and restores original name', async (t) => {
  const storage = createMemoryStorage()
  const h = createUiaServiceHarness()
  t.after(() => h.service.dispose())
  await h.service.refreshDevices()

  const bobSnap = h.service.getSnapshot().users.find((u) => u.userId === '@bob:example.test')
  const bobPhone = bobSnap.devices.find((d) => d.deviceId === 'BOB_PHONE')
  assert.equal(bobPhone.trust, 'unverified')

  // Attempting to call server rename on Bob's device MUST be rejected cleanly before touching Matrix
  await assert.rejects(
    h.service.renameDevice('BOB_PHONE', 'Injected Server Name', { targetUserId: '@bob:example.test' }),
    /another user/i,
  )
  assert.equal(h.calls.setDeviceDetails.length, 0)

  // Save custom local alias for @bob's device as @alice
  await assert.rejects(() => Promise.resolve().then(() => setRemoteDeviceAlias('@alice:example.test', '@bob:example.test', 'BOB_PHONE', '   ', storage)), /non-empty/i)
  const saved = setRemoteDeviceAlias('@alice:example.test', '@bob:example.test', 'BOB_PHONE', 'Bob Personal Phone', storage)
  assert.equal(saved, 'Bob Personal Phone')
  assert.equal(h.calls.setDeviceDetails.length, 0)

  // Simulated browser reload / re-login on same browser reads persisted alias cleanly
  const reloadedAliases = getAliasesForContact('@alice:example.test', '@bob:example.test', storage)
  assert.equal(reloadedAliases.BOB_PHONE, 'Bob Personal Phone')

  const display = resolveContactDeviceDisplay(bobPhone, reloadedAliases.BOB_PHONE)
  assert.equal(display.primaryName, 'Bob Personal Phone')
  assert.equal(display.originalName, 'Bob Pixel')
  assert.equal(display.hasCustomAlias, true)

  // Trust remains unverified (renaming NEVER converts unverified device into verified)
  await h.service.refreshDevices()
  const bobAfter = h.service.getSnapshot().users.find((u) => u.userId === '@bob:example.test')
  assert.equal(bobAfter.devices.find((d) => d.deviceId === 'BOB_PHONE').trust, 'unverified')
  assert.equal(bobAfter.devices.find((d) => d.deviceId === 'BOB_PHONE').displayName, 'Bob Pixel')

  // Restore original name removes local alias cleanly
  restoreRemoteDeviceOriginalName('@alice:example.test', '@bob:example.test', 'BOB_PHONE', storage)
  assert.equal(getRemoteDeviceAlias('@alice:example.test', '@bob:example.test', 'BOB_PHONE', storage), null)
  const restoredDisplay = resolveContactDeviceDisplay(bobPhone, null)
  assert.equal(restoredDisplay.primaryName, 'Bob Pixel')
  assert.equal(restoredDisplay.hasCustomAlias, false)

  h.service.dispose()
})

test('aliases and hidden remote devices are strictly isolated per authenticated viewer account', () => {
  const storage = createMemoryStorage()

  setRemoteDeviceAlias('@alice:example.test', '@carol:example.test', 'CAROL_DEV', 'Carol Work Phone', storage)
  hideRemoteDevice('@alice:example.test', '@carol:example.test', 'CAROL_OLD', { originalName: 'Old Carol' }, storage)

  // @bob logging into the same browser MUST NOT see @alice's aliases or hidden devices
  assert.deepEqual(getAliasesForContact('@bob:example.test', '@carol:example.test', storage), {})
  assert.deepEqual(getHiddenDevicesForContact('@bob:example.test', '@carol:example.test', storage), [])

  // @bob setting his own alias for the same contact & device does not affect @alice
  setRemoteDeviceAlias('@bob:example.test', '@carol:example.test', 'CAROL_DEV', 'Carol Tablet Alias', storage)
  assert.equal(getRemoteDeviceAlias('@alice:example.test', '@carol:example.test', 'CAROL_DEV', storage), 'Carol Work Phone')
  assert.equal(getRemoteDeviceAlias('@bob:example.test', '@carol:example.test', 'CAROL_DEV', storage), 'Carol Tablet Alias')

  assert.ok(storage._dump()[CONTACT_DEVICE_ALIASES_STORAGE_KEY])
  assert.ok(storage._dump()[CONTACT_HIDDEN_DEVICES_STORAGE_KEY])
})

test('hiding and restoring remote contact devices persists locally without revoking on Matrix or altering cross-signing trust', async (t) => {
  const storage = createMemoryStorage()
  const h = createUiaServiceHarness()
  t.after(() => h.service.dispose())
  await h.service.refreshDevices()

  // Own devices cannot be passed to remote hide helper
  assert.throws(
    () => hideRemoteDevice('@alice:example.test', '@alice:example.test', 'ALICE_PHONE', {}, storage),
    /revocation/i,
  )

  // Hide Bob's verified tablet locally
  const record = hideRemoteDevice('@alice:example.test', '@bob:example.test', 'BOB_TABLET', { originalName: 'Bob iPad' }, storage)
  assert.equal(record.deviceId, 'BOB_TABLET')
  assert.equal(h.calls.deleteDevice.length, 0)
  assert.equal(h.calls.deleteMultipleDevices.length, 0)

  // Reload retains hidden device and preserves live trust & server presence
  const hiddenList = getHiddenDevicesForContact('@alice:example.test', '@bob:example.test', storage)
  assert.equal(hiddenList.length, 1)
  assert.equal(hiddenList[0].originalName, 'Bob iPad')

  await h.service.refreshDevices()
  const bobSnap = h.service.getSnapshot().users.find((u) => u.userId === '@bob:example.test')
  assert.equal(bobSnap.trust.verified, true)
  const hiddenTabletServerState = bobSnap.devices.find((d) => d.deviceId === 'BOB_TABLET')
  assert.equal(hiddenTabletServerState.trust, 'verified')
  assert.equal(hiddenTabletServerState.crossSigningVerified, true)

  // Unhide restores device cleanly
  unhideRemoteDevice('@alice:example.test', '@bob:example.test', 'BOB_TABLET', storage)
  assert.equal(getHiddenDevicesForContact('@alice:example.test', '@bob:example.test', storage).length, 0)

  hideRemoteDevice('@alice:example.test', '@bob:example.test', 'BOB_PHONE', {}, storage)
  hideRemoteDevice('@alice:example.test', '@bob:example.test', 'BOB_TABLET', {}, storage)
  assert.equal(getHiddenDevicesForContact('@alice:example.test', '@bob:example.test', storage).length, 2)
  unhideAllRemoteDevices('@alice:example.test', '@bob:example.test', storage)
  assert.equal(getHiddenDevicesForContact('@alice:example.test', '@bob:example.test', storage).length, 0)

  h.service.dispose()
})

test('own-device rename handles Matrix UIA password retry, prevents duplicate in-flight actions, and protects current device from accidental revocation', async (t) => {
  const h = createUiaServiceHarness()
  t.after(() => h.service.dispose())
  await h.service.refreshDevices()

  // Cancel during UIA challenge aborts cleanly without mutating device display name
  await assert.rejects(
    h.service.renameDevice('ALICE_PHONE', 'Renamed Phone', {
      requestPassword: async () => null,
    }),
    /cancelled/i,
  )
  assert.equal(h.serverDevices.get('ALICE_PHONE').display_name, 'Alice Phone')

  // Wrong password then retry succeeds on server and refreshes snapshot
  const errorsSeen = []
  let attempts = 0
  const updated = await h.service.renameDevice('ALICE_PHONE', '  Alice Studio Pixel  ', {
    requestPassword: async (err) => {
      errorsSeen.push(err)
      attempts += 1
      return attempts === 1 ? 'wrong-pass' : 'SecretMatrix!1'
    },
  })
  assert.equal(updated, 'Alice Studio Pixel')
  assert.deepEqual(errorsSeen, [undefined, 'Incorrect password. Please try again.'])
  assert.equal(h.serverDevices.get('ALICE_PHONE').display_name, 'Alice Studio Pixel')
  const refreshedOwn = h.service.getSnapshot().users.find((u) => u.userId === '@alice:example.test')
  assert.equal(refreshedOwn.devices.find((d) => d.deviceId === 'ALICE_PHONE').displayName, 'Alice Studio Pixel')
  // Renaming must NEVER mark an unverified device as verified
  assert.equal(refreshedOwn.devices.find((d) => d.deviceId === 'ALICE_PHONE').trust, 'unverified')

  // Accidental self-revocation protection blocks revoking current active device unless explicitly allowed
  assert.throws(
    () => guardCurrentDeviceRevocation('ALICE_WEB_1', 'ALICE_WEB_1', false),
    /protected from accidental self-revocation/i,
  )
  await assert.rejects(
    h.service.revokeDevice('ALICE_WEB_1', async () => 'SecretMatrix!1', { allowCurrentDevice: false }),
    /protected from accidental self-revocation/i,
  )
  assert.equal(h.calls.deleteDevice.length, 0)

  // Ownership check blocks server revocation of another user's device ID cleanly
  await assert.rejects(
    revokeMatrixDevice(h.client, '@alice:example.test', 'BOB_PHONE', async () => 'SecretMatrix!1', { targetUserId: '@bob:example.test' }),
    /Cannot revoke another user/i,
  )
  assert.equal(h.calls.deleteDevice.length, 0)

  // Own non-current device revocation with wrong password retry succeeds and refreshes list
  let delAttempt = 0
  const outcome = await h.service.revokeDevice('ALICE_PHONE', async () => {
    delAttempt += 1
    return delAttempt === 1 ? 'bad-pass' : 'SecretMatrix!1'
  })
  assert.equal(outcome.revokedCurrentDevice, false)
  assert.equal(h.serverDevices.has('ALICE_PHONE'), false)
  assert.equal(h.service.getSnapshot().users.find((u) => u.userId === '@alice:example.test').devices.length, 1)

  // Explicit opt-in allows intentional current-device revocation when confirmed
  const selfOutcome = await h.service.revokeDevice('ALICE_WEB_1', async () => 'SecretMatrix!1', { allowCurrentDevice: true })
  assert.equal(selfOutcome.revokedCurrentDevice, true)

  // Plain non-UIA direct renameMatrixDevice rejects cross-user targets cleanly
  await assert.rejects(
    renameMatrixDevice(h.client, 'BOB_PHONE', 'Remote Attack', { targetUserId: '@bob:example.test', authenticatedUserId: '@alice:example.test' }),
    /Cannot rename another user/i,
  )

  // Concurrent duplicate rename request for the same device is rejected cleanly by single-flight lock
  let releaseRename
  const slowClient = Object.assign(new EventEmitter(), {
    getUserId: () => '@alice:example.test',
    getDeviceId: () => 'ALICE_WEB_1',
    getCrypto: () => h.client.getCrypto(),
    getDevices: h.client.getDevices,
    setDeviceDetails: async () => new Promise((resolve) => { releaseRename = () => resolve({}) }),
    deleteDevice: h.client.deleteDevice,
    deleteMultipleDevices: h.client.deleteMultipleDevices,
  })
  const slowService = new MatrixVerificationService(slowClient, '@alice:example.test', 'ALICE_WEB_1', {
    isSecureContext: () => true,
    onSnapshot: () => {},
  })
  t.after(() => slowService.dispose())
  slowService.start()
  const firstRename = slowService.renameDevice('ALICE_WEB_1', 'Primary Device')
  await assert.rejects(
    slowService.renameDevice('ALICE_WEB_1', 'Duplicate Rename'),
    /already in progress/i,
  )
  releaseRename()
  await firstRename
  slowService.dispose()

  h.service.dispose()
})

test('DeviceVerificationDialog includes three-dot menu, remote alias/hide UI, hidden device manager, and self-revocation guard', () => {
  const dialogSrc = fs.readFileSync(path.resolve('src/components/DeviceVerificationDialog.tsx'), 'utf8')
  const cssSrc = fs.readFileSync(path.resolve('src/device-verification.css'), 'utf8')

  assert.match(dialogSrc, /MoreVertical/)
  assert.match(dialogSrc, /Remove from this list/)
  assert.match(dialogSrc, /Restore original name/)
  assert.match(dialogSrc, /Manage hidden devices/)
  assert.match(dialogSrc, /verification-self-revoke-ack/)
  assert.match(dialogSrc, /isOwnMatrixDevice\(device,\s*ownUserId\)/)
  assert.match(cssSrc, /\.device-more-btn\b/)
  assert.match(cssSrc, /\.device-more-menu\b/)
  assert.match(cssSrc, /\.contact-hidden-panel\b/)
})
