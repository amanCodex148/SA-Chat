import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { createEncryptedDirectRoom, searchMatrixUsers } from '../src/matrixChat.ts'

function withSecureWindow(fn) {
  const prevWindow = globalThis.window
  globalThis.window = {
    isSecureContext: true,
    location: { origin: 'https://chat.example.test', hostname: 'chat.example.test' },
  }
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      globalThis.window = prevWindow
    })
}

test('searchMatrixUsers validates full Matrix ID and rejects own ID before calling searchUserDirectory', async () => {
  await withSecureWindow(async () => {
    let dirCalls = 0
    const fakeClient = {
      getUserId: () => '@me:chat.example.test',
      async searchUserDirectory({ term }) {
        dirCalls += 1
        return {
          results: [
            { user_id: '@alex:chat.example.test', display_name: 'Alex' },
            { user_id: '@alex2:chat.example.test', display_name: 'Alex 2' },
          ],
          limited: false,
        }
      },
    }

    for (const bad of ['', '   ', 'alex', '@alex', '@alex:bad host']) {
      await assert.rejects(() => searchMatrixUsers(fakeClient, bad), /full Matrix ID/i)
    }
    await assert.rejects(
      () => searchMatrixUsers(fakeClient, '@ME:chat.example.test'),
      /own account/i,
    )
    assert.equal(dirCalls, 0)

    const found = await searchMatrixUsers(fakeClient, ' @Alex:chat.example.test ')
    assert.equal(dirCalls, 1)
    assert.deepEqual(found, [{ user_id: '@alex:chat.example.test', display_name: 'Alex' }])
  })
})

test('createEncryptedDirectRoom reuses existing encrypted room case-insensitively and enforces encryption on new rooms', async () => {
  await withSecureWindow(async () => {
    let createCalls = 0
    const existingRoom = {
      roomId: '!existing:chat.example.test',
      hasEncryptionStateEvent: () => true,
      getMyMembership: () => 'join',
      getMembers: () => [
        { userId: '@me:chat.example.test', membership: 'join' },
        { userId: '@alex:chat.example.test', membership: 'join' },
      ],
    }
    const clientWithExisting = {
      getUserId: () => '@me:chat.example.test',
      getRooms: () => [existingRoom],
      async createRoom() {
        createCalls += 1
        return { room_id: '!new:chat.example.test' }
      },
    }

    const reused = await createEncryptedDirectRoom(clientWithExisting, '@ALEX:chat.example.test')
    assert.equal(reused, '!existing:chat.example.test')
    assert.equal(createCalls, 0)

    let createdPayload = null
    const clientNew = {
      getUserId: () => '@me:chat.example.test',
      getRooms: () => [],
      async createRoom(payload) {
        createdPayload = payload
        return { room_id: '!created:chat.example.test' }
      },
      async getStateEvent(roomId, type) {
        assert.equal(roomId, '!created:chat.example.test')
        assert.equal(type, 'm.room.encryption')
        return { algorithm: 'm.megolm.v1.aes-sha2' }
      },
    }

    const createdId = await createEncryptedDirectRoom(clientNew, '@bob:chat.example.test')
    assert.equal(createdId, '!created:chat.example.test')
    assert.equal(createdPayload.is_direct, true)
    assert.equal(createdPayload.visibility, 'private')
    assert.equal(createdPayload.preset, 'trusted_private_chat')
    assert.deepEqual(createdPayload.invite, ['@bob:chat.example.test'])
  })
})

test('App.tsx renders filtered empty state and guards sendTyping cleanup on joined membership', () => {
  const appSource = fs.readFileSync(path.resolve('src/App.tsx'), 'utf8')
  assert.match(appSource, /filter\.trim\(\) \? 'No matching conversations\.'/)
  assert.match(appSource, /client\.getRoom\(roomId\)\?\.getMyMembership\(\) === 'join'/)
})

const stagingUrl = process.env.SA_CHAT_STAGING_URL
if (stagingUrl) {
  test('integration: staging Synapse enforces room membership isolation and supports encrypted direct room + invite + leave/forget', async () => {
    const login = async (user, password) => {
      const res = await fetch(`${stagingUrl}/_matrix/client/v3/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          type: 'm.login.password',
          identifier: { type: 'm.id.user', user },
          password,
        }),
      })
      assert.equal(res.status, 200)
      return await res.json()
    }

    const user3 = await login('qa_f05_user3', 'QaF05Pass!2026')
    const user1 = await login('qa_f01_basic', 'QaTestPass!2026')
    const user2 = await login('qa_f02_user2', 'QaRegPass2!2026')

    try {
      // 1. User directory search
      const dirRes = await fetch(`${stagingUrl}/_matrix/client/v3/user_directory/search`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${user3.access_token}`,
        },
        body: JSON.stringify({ search_term: '@qa_f01_basic:localhost', limit: 10 }),
      })
      assert.equal(dirRes.status, 200)
      const dirBody = await dirRes.json()
      assert.ok(dirBody.results.some((r) => r.user_id === '@qa_f01_basic:localhost'))

      // 2. Create private encrypted direct room inviting user1
      const createRes = await fetch(`${stagingUrl}/_matrix/client/v3/createRoom`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${user3.access_token}`,
        },
        body: JSON.stringify({
          invite: ['@qa_f01_basic:localhost'],
          is_direct: true,
          visibility: 'private',
          preset: 'trusted_private_chat',
          initial_state: [{ type: 'm.room.encryption', state_key: '', content: { algorithm: 'm.megolm.v1.aes-sha2' } }],
        }),
      })
      assert.equal(createRes.status, 200)
      const { room_id: roomId } = await createRes.json()
      assert.ok(roomId)

      // 3. Non-member (user2) cannot read room state/messages
      const nonMemberRes = await fetch(`${stagingUrl}/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/messages?dir=b`, {
        headers: { authorization: `Bearer ${user2.access_token}` },
      })
      assert.equal(nonMemberRes.status, 403)

      // 4. Invited user1 rejects/leaves and forgets; user3 leaves and forgets
      const leave1 = await fetch(`${stagingUrl}/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/leave`, {
        method: 'POST',
        headers: { authorization: `Bearer ${user1.access_token}` },
      })
      assert.equal(leave1.status, 200)
      const forget1 = await fetch(`${stagingUrl}/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/forget`, {
        method: 'POST',
        headers: { authorization: `Bearer ${user1.access_token}` },
      })
      assert.equal(forget1.status, 200)

      const leave3 = await fetch(`${stagingUrl}/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/leave`, {
        method: 'POST',
        headers: { authorization: `Bearer ${user3.access_token}` },
      })
      assert.equal(leave3.status, 200)
      const forget3 = await fetch(`${stagingUrl}/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/forget`, {
        method: 'POST',
        headers: { authorization: `Bearer ${user3.access_token}` },
      })
      assert.equal(forget3.status, 200)
    } finally {
      await Promise.all([user1, user2, user3].map((u) =>
        fetch(`${stagingUrl}/_matrix/client/v3/logout`, {
          method: 'POST',
          headers: { authorization: `Bearer ${u.access_token}` },
        }).catch(() => undefined),
      ))
    }
  })
}
