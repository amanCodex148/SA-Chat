import assert from 'node:assert/strict'
import test from 'node:test'
import {
  assertOwnDeviceActionAllowed,
  guardCurrentDeviceRevocation,
  normalizeDeviceDisplayName,
  renameMatrixDevice,
  revokeMatrixDevice,
  revokeOtherMatrixDevices,
} from '../src/matrixDevices.ts'
import { getCryptoDatabasePrefix } from '../src/matrixChat.ts'

test('normalizeDeviceDisplayName rejects empty/whitespace and >128 chars, and preserves Unicode', () => {
  assert.throws(() => normalizeDeviceDisplayName(''), /non-empty device name/)
  assert.throws(() => normalizeDeviceDisplayName('   \t  '), /non-empty device name/)
  assert.throws(() => normalizeDeviceDisplayName('a'.repeat(129)), /at most 128 characters/)
  assert.equal(normalizeDeviceDisplayName('  QA Device 💻  '), 'QA Device 💻')
})

test('assertOwnDeviceActionAllowed and guardCurrentDeviceRevocation enforce ownership and self-revoke protection', () => {
  assert.throws(() => assertOwnDeviceActionAllowed('@bob:test', '@alice:test', 'rename'), /another user/)
  assert.throws(() => assertOwnDeviceActionAllowed('@bob:test', '@alice:test', 'revoke'), /another user/)
  assertOwnDeviceActionAllowed('@alice:test', '@alice:test', 'revoke')

  assert.throws(
    () => guardCurrentDeviceRevocation('DEV_1', 'DEV_1', false),
    /protected from accidental self-revocation/,
  )
  guardCurrentDeviceRevocation('DEV_1', 'DEV_1', true)
  guardCurrentDeviceRevocation('DEV_2', 'DEV_1', false)
})

test('renameMatrixDevice and revokeMatrixDevice handle UIA password retry and cancellation safely', async () => {
  let deleted = false
  let prompts = 0
  const fakeClient = {
    getCrypto: () => null,
    async setDeviceDetails() {},
    async deleteDevice(_id, auth) {
      if (!auth) {
        const err = new Error('UIA')
        err.httpStatus = 401
        err.data = { session: 's1', flows: [{ stages: ['m.login.password'] }] }
        throw err
      }
      if (auth.password !== 'GoodPass!2026') {
        const err = new Error('Bad pass')
        err.errcode = 'M_FORBIDDEN'
        err.httpStatus = 401
        err.data = { errcode: 'M_FORBIDDEN', session: 's1', flows: [{ stages: ['m.login.password'] }] }
        throw err
      }
      deleted = true
    },
  }

  // Cancel on prompt -> never revokes
  await assert.rejects(
    () => revokeMatrixDevice(fakeClient, '@alice:test', 'DEV_2', async () => null, { currentDeviceId: 'DEV_1', allowCurrentDevice: false }),
    /cancelled/i,
  )
  assert.equal(deleted, false)

  // Wrong password then right password -> revokes on second attempt
  await revokeMatrixDevice(
    fakeClient,
    '@alice:test',
    'DEV_2',
    async (err) => {
      prompts += 1
      if (prompts === 1) return 'WrongPass'
      assert.match(err ?? '', /incorrect/i)
      return 'GoodPass!2026'
    },
    { currentDeviceId: 'DEV_1', allowCurrentDevice: false },
  )
  assert.equal(prompts, 2)
  assert.equal(deleted, true)

  // Empty rename rejected before network
  await assert.rejects(() => renameMatrixDevice(fakeClient, 'DEV_1', '   '), /non-empty device name/)
})

const stagingUrl = process.env.SA_CHAT_STAGING_URL
if (stagingUrl) {
  test('integration: two staging devices have independent crypto prefixes, support Unicode rename, and UIA revocation invalidates Device B', async () => {
    const login = async (displayName) => {
      const res = await fetch(`${stagingUrl}/_matrix/client/v3/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          type: 'm.login.password',
          identifier: { type: 'm.id.user', user: 'qa_f09_dev_user' },
          password: 'QaF09Pass!2026',
          initial_device_display_name: displayName,
          refresh_token: true,
        }),
      })
      assert.equal(res.status, 200)
      return await res.json()
    }

    const devA = await login('Device A Init')
    const devB = await login('Device B Init')
    assert.notEqual(devA.device_id, devB.device_id)
    assert.notEqual(
      getCryptoDatabasePrefix({ userId: devA.user_id, deviceId: devA.device_id }),
      getCryptoDatabasePrefix({ userId: devB.user_id, deviceId: devB.device_id }),
    )

    try {
      // 1. List devices -> both A and B present
      const listRes = await fetch(`${stagingUrl}/_matrix/client/v3/devices`, {
        headers: { authorization: `Bearer ${devA.access_token}` },
      })
      assert.equal(listRes.status, 200)
      const listBody = await listRes.json()
      assert.ok(listBody.devices.some((d) => d.device_id === devA.device_id))
      assert.ok(listBody.devices.some((d) => d.device_id === devB.device_id))

      // 2. Unicode rename Device A & verify persistence
      const renameRes = await fetch(`${stagingUrl}/_matrix/client/v3/devices/${encodeURIComponent(devA.device_id)}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${devA.access_token}` },
        body: JSON.stringify({ display_name: 'QA Device A 💻' }),
      })
      assert.equal(renameRes.status, 200)

      const listAfterRename = await (await fetch(`${stagingUrl}/_matrix/client/v3/devices`, {
        headers: { authorization: `Bearer ${devA.access_token}` },
      })).json()
      assert.equal(listAfterRename.devices.find((d) => d.device_id === devA.device_id)?.display_name, 'QA Device A 💻')

      // 3. UIA challenge on DELETE Device B
      const uiaInit = await fetch(`${stagingUrl}/_matrix/client/v3/devices/${encodeURIComponent(devB.device_id)}`, {
        method: 'DELETE',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${devA.access_token}` },
        body: '{}',
      })
      assert.equal(uiaInit.status, 401)
      const uiaData = await uiaInit.json()
      assert.ok(uiaData.session)

      // 4. Wrong UIA password fails & preserves Device B
      const uiaBad = await fetch(`${stagingUrl}/_matrix/client/v3/devices/${encodeURIComponent(devB.device_id)}`, {
        method: 'DELETE',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${devA.access_token}` },
        body: JSON.stringify({
          auth: {
            type: 'm.login.password',
            identifier: { type: 'm.id.user', user: devA.user_id },
            password: 'WrongPass!999',
            session: uiaData.session,
          },
        }),
      })
      assert.equal(uiaBad.status, 401)

      // 5. Correct UIA password revokes Device B
      const uiaGood = await fetch(`${stagingUrl}/_matrix/client/v3/devices/${encodeURIComponent(devB.device_id)}`, {
        method: 'DELETE',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${devA.access_token}` },
        body: JSON.stringify({
          auth: {
            type: 'm.login.password',
            identifier: { type: 'm.id.user', user: devA.user_id },
            password: 'QaF09Pass!2026',
            session: uiaData.session,
          },
        }),
      })
      assert.equal(uiaGood.status, 200)

      // 6. Device B cannot /whoami, /refresh, or /sync; Device A survives
      const bWhoami = await fetch(`${stagingUrl}/_matrix/client/v3/account/whoami`, {
        headers: { authorization: `Bearer ${devB.access_token}` },
      })
      assert.equal(bWhoami.status, 401)

      const bRefresh = await fetch(`${stagingUrl}/_matrix/client/v3/refresh`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ refresh_token: devB.refresh_token }),
      })
      assert.equal(bRefresh.status, 401)

      const bSync = await fetch(`${stagingUrl}/_matrix/client/v3/sync?timeout=0`, {
        headers: { authorization: `Bearer ${devB.access_token}` },
      })
      assert.equal(bSync.status, 401)

      const aWhoami = await fetch(`${stagingUrl}/_matrix/client/v3/account/whoami`, {
        headers: { authorization: `Bearer ${devA.access_token}` },
      })
      assert.equal(aWhoami.status, 200)
    } finally {
      await fetch(`${stagingUrl}/_matrix/client/v3/logout`, {
        method: 'POST',
        headers: { authorization: `Bearer ${devA.access_token}` },
      }).catch(() => undefined)
    }
  })
}

test('P1-4: revokeMatrixDevice fails closed on omitted allowCurrentDevice and revokeOtherMatrixDevices rejects empty currentDeviceId', async () => {
  let deleteCalls = 0
  const fakeClient = {
    deleteDevice: async () => { deleteCalls += 1 },
    deleteMultipleDevices: async () => { deleteCalls += 1 },
    getCrypto: () => undefined,
  }
  await assert.rejects(
    () => revokeMatrixDevice(
      fakeClient,
      '@alice:example.test',
      'DEV_CURRENT',
      async () => 'password',
      { targetUserId: '@alice:example.test', currentDeviceId: 'DEV_CURRENT' },
    ),
    /protected from accidental self-revocation/i,
  )
  assert.equal(deleteCalls, 0)

  // Explicit allowCurrentDevice: true proceeds normally
  await revokeMatrixDevice(
    fakeClient,
    '@alice:example.test',
    'DEV_CURRENT',
    async () => 'password',
    { targetUserId: '@alice:example.test', currentDeviceId: 'DEV_CURRENT', allowCurrentDevice: true },
  )
  assert.equal(deleteCalls, 1)

  // Empty currentDeviceId rejected by revokeOtherMatrixDevices
  await assert.rejects(
    () => revokeOtherMatrixDevices(fakeClient, '@alice:example.test', '   ', ['DEV_OTHER'], async () => 'password'),
    /Current device ID is required/i,
  )
  assert.equal(deleteCalls, 1)
})

test('P1: revokeMatrixDevice treats already-removed device (M_NOT_FOUND / 404) as completed', async () => {
  let refreshed = false
  const fakeClient = {
    deleteDevice: async () => {
      const err = new Error('Device not found')
      err.errcode = 'M_NOT_FOUND'
      err.httpStatus = 404
      throw err
    },
    getCrypto: () => ({
      getUserDeviceInfo: async () => { refreshed = true; return new Map() },
    }),
  }
  await revokeMatrixDevice(
    fakeClient,
    '@alice:example.test',
    'OLD_REMOVED_DEVICE',
    async () => 'password',
    { targetUserId: '@alice:example.test', currentDeviceId: 'DEV_CURRENT' },
  )
  assert.equal(refreshed, true)
})
