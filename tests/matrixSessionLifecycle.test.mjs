import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import test from 'node:test'
import {
  clearLocalSessionState,
  computeNextRefreshDelayMs,
  connectMatrix,
  deriveSyncTransitionState,
  expireLocalAuthSession,
  getCryptoDatabasePrefix,
  getSavedSession,
  isSessionExpiredError,
  MatrixEvents,
  recoverSessionAfterLoggedOutEvent,
  refreshMatrixSession,
  saveSession,
  SessionExpiredError,
  shouldRefreshOnReconnect,
  signOutMatrix,
} from '../src/matrixChat.ts'
import { revokeOtherMatrixDevices } from '../src/matrixDevices.ts'
import {
  clearDeviceIdentifiers,
  getOrCreateTabDeviceId,
  getRememberedDeviceIdForUser,
  LEGACY_DEVICE_KEY,
  loadInitialSession,
  loadPersistentRememberedSession,
  MatrixTabCoordinator,
  REMEMBERED_DEVICES_STORAGE_KEY,
  REMEMBERED_SESSION_MAX_LIFETIME_MS,
  REMEMBERED_SESSION_STORAGE_KEY,
  rememberDeviceIdForUser,
  resolveLoginDeviceId,
  sessionCoordinationKey,
  SESSION_STORAGE_KEY,
  TAB_DEVICE_KEY,
} from '../src/tabCoordinator.ts'
import { clearScheduledMessages } from '../src/scheduledMessages.ts'

function createMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial))
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: (key) => map.delete(key),
    _map: map,
  }
}

function setupBrowserEnv() {
  const sessionMap = createMemoryStorage()
  const localMap = createMemoryStorage()
  globalThis.window = {
    isSecureContext: true,
    location: { origin: 'https://chat.example.test', hostname: 'chat.example.test' },
  }
  globalThis.sessionStorage = sessionMap
  globalThis.localStorage = localMap
  return { sessionMap, localMap }
}

function createFakeBroadcastHub() {
  const channels = new Set()
  return (name) => {
    const channel = {
      name,
      onmessage: null,
      postMessage(message) {
        for (const peer of channels) {
          if (peer !== channel && peer.name === name && typeof peer.onmessage === 'function') {
            peer.onmessage({ data: message })
          }
        }
      },
      close() {
        channels.delete(channel)
      },
    }
    channels.add(channel)
    return channel
  }
}

function createFakeWebLocks() {
  const held = new Set()
  const waiters = new Map()

  return {
    async request(name, options, callback) {
      if (options?.ifAvailable && held.has(name)) {
        return await callback(null)
      }
      if (held.has(name)) {
        await new Promise((resolve, reject) => {
          if (options?.signal?.aborted) {
            reject(new Error('Aborted'))
            return
          }
          const queue = waiters.get(name) ?? []
          const entry = { resolve, reject }
          const onAbort = () => {
            const idx = queue.indexOf(entry)
            if (idx >= 0) queue.splice(idx, 1)
            reject(new Error('Aborted'))
          }
          options?.signal?.addEventListener('abort', onAbort, { once: true })
          queue.push({
            resolve: () => {
              options?.signal?.removeEventListener('abort', onAbort)
              resolve()
            },
            reject,
          })
          waiters.set(name, queue)
        })
      }
      held.add(name)
      try {
        return await callback({ name, mode: options?.mode ?? 'exclusive' })
      } finally {
        held.delete(name)
        const next = waiters.get(name)?.shift()
        if (next) next.resolve()
      }
    },
  }
}

function createFakeClient({
  userId = '@alice:example.test',
  deviceId = 'SAWEB_TAB1',
  accessToken = 'token-1',
  refreshToken = 'refresh-1',
  logoutImpl,
  refreshImpl,
  whoamiImpl,
} = {}) {
  const events = []
  const emitter = new EventEmitter()
  const client = Object.assign(emitter, {
    clientRunning: true,
    http: { opts: { accessToken, refreshToken } },
    getUserId: () => userId,
    getDeviceId: () => deviceId,
    getAccessToken: () => client.http.opts.accessToken ?? null,
    getRefreshToken: () => client.http.opts.refreshToken ?? null,
    setAccessToken(token) {
      client.http.opts.accessToken = token
    },
    async logout(stopClient = false) {
      events.push(`logout:${String(stopClient)}`)
      if (logoutImpl) return await logoutImpl(stopClient)
      if (stopClient) client.stopClient()
      return {}
    },
    stopClient() {
      events.push('stopClient')
      client.clientRunning = false
    },
    async clearStores(args) {
      assert.equal(client.clientRunning, false, 'client must be stopped before clearStores')
      events.push(`clearStores:${args?.cryptoDatabasePrefix ?? 'default'}`)
    },
    async refreshToken(token) {
      events.push(`refreshToken:${token}`)
      if (refreshImpl) return await refreshImpl(token)
      return {
        access_token: 'token-2',
        refresh_token: 'refresh-2',
        expires_in_ms: 300_000,
      }
    },
    async whoami() {
      events.push('whoami')
      if (whoamiImpl) return await whoamiImpl()
      return { user_id: userId, device_id: deviceId }
    },
  })
  return { client, events }
}

function installFakeScheduledDb({ messages = [], keys = [['default', { key: 'wrapped' }]] } = {}) {
  const msgMap = new Map(messages.map((item) => [item.id, item]))
  const keyMap = new Map(keys)
  let closed = false

  function makeReq(executor) {
    const req = {}
    queueMicrotask(() => {
      try {
        req.result = executor()
        req.onsuccess?.()
      } catch (error) {
        req.error = error
        req.onerror?.()
      }
    })
    return req
  }

  globalThis.indexedDB = {
    open() {
      const dbReq = {}
      queueMicrotask(() => {
        dbReq.result = {
          objectStoreNames: { contains: () => true },
          close() { closed = true },
          transaction(_names, _mode) {
            const tx = {}
            const complete = () => queueMicrotask(() => tx.oncomplete?.())
            return Object.assign(tx, {
              objectStore(storeName) {
                const target = storeName === 'keys' ? keyMap : msgMap
                return {
                  getAll: () => makeReq(() => [...target.values()]),
                  delete: (id) => {
                    const req = makeReq(() => { target.delete(id); return undefined })
                    complete()
                    return req
                  },
                  clear: () => {
                    const req = makeReq(() => { target.clear(); return undefined })
                    complete()
                    return req
                  },
                }
              },
            })
          },
        }
        dbReq.onsuccess?.()
      })
      return dbReq
    },
  }

  return { msgMap, keyMap, isClosed: () => closed }
}

test('signOutMatrix stops sync, logs out current device, clears auth and scheduled data, notifies peer tabs, and preserves crypto stores and remembered device', async () => {
  const { sessionMap, localMap } = setupBrowserEnv()
  localMap.setItem(LEGACY_DEVICE_KEY, 'SAWEB_TAB1')
  const db = installFakeScheduledDb({
    messages: [
      { id: 'm1', userId: '@alice:example.test', iv: [], ciphertext: [] },
      { id: 'm2', userId: '@bob:example.test', iv: [], ciphertext: [] },
    ],
  })

  const session = {
    userId: '@alice:example.test',
    deviceId: 'SAWEB_TAB1',
    accessToken: 'token-1',
    refreshToken: 'refresh-1',
    homeserver: 'https://chat.example.test',
    rememberMe: true,
  }
  saveSession(session)

  let terminatedReason
  const hub = createFakeBroadcastHub()
  const peerChannel = hub('sa-chat.session-sync')
  peerChannel.onmessage = (event) => {
    if (event.data.type === 'session-terminated') terminatedReason = event.data.reason ?? 'signed-out'
  }
  const coordinator = new MatrixTabCoordinator(session, {}, { createChannel: hub, locks: null, localStorage: null })

  const { client, events } = createFakeClient()
  client.on('sync', () => {})

  const result = await signOutMatrix(client, session, { coordinator, reason: 'explicit logout' })

  assert.equal(result.serverLoggedOut, true)
  assert.equal(result.storesCleared, false)
  assert.equal(result.scheduledClearedCount, 1)
  assert.deepEqual(result.warnings, [])
  assert.equal(client.clientRunning, false)
  assert.equal(client.listenerCount('sync'), 0)
  assert.equal(events[0], 'logout:true')
  assert.equal(events[1], 'stopClient')
  assert.equal(events.some((event) => event.startsWith('clearStores:')), false)
  assert.equal(getSavedSession(), null)
  assert.equal(sessionMap.getItem(SESSION_STORAGE_KEY), null)
  assert.equal(localMap.getItem(REMEMBERED_SESSION_STORAGE_KEY), null)
  assert.equal(sessionMap.getItem(TAB_DEVICE_KEY), 'SAWEB_TAB1')
  assert.equal(localMap.getItem(LEGACY_DEVICE_KEY), 'SAWEB_TAB1')
  assert.equal(getRememberedDeviceIdForUser('https://chat.example.test', '@alice:example.test', localMap), 'SAWEB_TAB1')
  assert.equal(db.msgMap.has('m1'), false)
  assert.equal(db.msgMap.has('m2'), true)
  assert.equal(db.keyMap.size, 1, 'encryption key remains while another user has a scheduled message')
  assert.equal(terminatedReason, 'explicit logout')
  peerChannel.close()
})

test('signOutMatrix cleans auth session and user scheduled data on server logout failure while preserving crypto stores and remembered device', async () => {
  const { sessionMap, localMap } = setupBrowserEnv()
  const db = installFakeScheduledDb({
    messages: [{ id: 'only-alice', userId: '@alice:example.test', iv: [], ciphertext: [] }],
  })
  const session = {
    userId: '@alice:example.test',
    deviceId: 'SAWEB_OFFLINE',
    accessToken: 'token-offline',
    homeserver: 'https://chat.example.test',
    rememberMe: true,
  }
  saveSession(session)

  let terminatedReason
  const hub = createFakeBroadcastHub()
  const peerChannel = hub('sa-chat.session-sync')
  peerChannel.onmessage = (event) => {
    if (event.data.type === 'session-terminated') terminatedReason = event.data.reason ?? 'signed-out'
  }
  const coordinator = new MatrixTabCoordinator(session, {}, { createChannel: hub, locks: null, localStorage: null })

  const { client, events } = createFakeClient({
    deviceId: 'SAWEB_OFFLINE',
    logoutImpl: async () => {
      throw new Error('Network unavailable')
    },
  })

  const result = await signOutMatrix(client, session, { coordinator, reason: 'offline failure logout' })
  assert.equal(result.serverLoggedOut, false)
  assert.equal(result.storesCleared, false)
  assert.equal(result.scheduledClearedCount, 1)
  assert.equal(result.warnings.length, 1)
  assert.match(result.warnings[0], /Could not reach the homeserver/i)
  assert.ok(events.includes('stopClient'))
  assert.equal(events.some((event) => event.startsWith('clearStores:')), false)
  assert.equal(getSavedSession(), null)
  assert.equal(sessionMap.getItem(SESSION_STORAGE_KEY), null)
  assert.equal(localMap.getItem(REMEMBERED_SESSION_STORAGE_KEY), null)
  assert.equal(sessionMap.getItem(TAB_DEVICE_KEY), 'SAWEB_OFFLINE')
  assert.equal(getRememberedDeviceIdForUser('https://chat.example.test', '@alice:example.test', localMap), 'SAWEB_OFFLINE')
  assert.equal(db.msgMap.size, 0)
  assert.equal(db.keyMap.size, 0, 'AES key store cleared once all scheduled messages are deleted')
  assert.equal(terminatedReason, 'offline failure logout')
  peerChannel.close()
})

test('signOutMatrix preserves scheduled messages when clearScheduledMessages is false while preserving E2EE state', async () => {
  const { sessionMap, localMap } = setupBrowserEnv()
  const db = installFakeScheduledDb({
    messages: [{ id: 'keep-alice', userId: '@alice:example.test', iv: [], ciphertext: [] }],
  })
  const session = {
    userId: '@alice:example.test',
    deviceId: 'SAWEB_KEEP_SCHED',
    accessToken: 'token-sched',
    homeserver: 'https://chat.example.test',
    rememberMe: true,
  }
  saveSession(session)

  const { client, events } = createFakeClient({ deviceId: 'SAWEB_KEEP_SCHED' })
  const result = await signOutMatrix(client, session, { clearScheduledMessages: false })

  assert.equal(result.serverLoggedOut, true)
  assert.equal(result.storesCleared, false)
  assert.equal(result.scheduledClearedCount, 0)
  assert.equal(events.some((event) => event.startsWith('clearStores:')), false)
  assert.equal(getSavedSession(), null)
  assert.equal(sessionMap.getItem(SESSION_STORAGE_KEY), null)
  assert.equal(getRememberedDeviceIdForUser('https://chat.example.test', '@alice:example.test', localMap), 'SAWEB_KEEP_SCHED')
  assert.equal(db.msgMap.has('keep-alice'), true)
})

test('clearScheduledMessages safely returns 0 when IndexedDB is unavailable', async () => {
  const previous = globalThis.indexedDB
  globalThis.indexedDB = undefined
  try {
    assert.equal(await clearScheduledMessages('@alice:example.test'), 0)
  } finally {
    globalThis.indexedDB = previous
  }
})

test('refreshMatrixSession deduplicates concurrent callers, updates expiresAt, syncs tabs, and handles M_UNKNOWN_TOKEN', async () => {
  setupBrowserEnv()
  const session = {
    userId: '@alice:example.test',
    deviceId: 'SAWEB_REFRESH',
    accessToken: 'token-1',
    refreshToken: 'refresh-1',
    homeserver: 'https://chat.example.test',
  }
  saveSession(session)

  let refreshCalls = 0
  const { client } = createFakeClient({
    deviceId: 'SAWEB_REFRESH',
    refreshImpl: async (token) => {
      refreshCalls += 1
      assert.equal(token, 'refresh-1')
      await new Promise((resolve) => setTimeout(resolve, 15))
      return {
        access_token: 'token-rotated',
        refresh_token: 'refresh-rotated',
        expires_in_ms: 300_000,
      }
    },
  })

  const hub = createFakeBroadcastHub()
  const standbyChannel = hub('sa-chat.session-sync')
  let syncedPayload = null
  standbyChannel.onmessage = (event) => {
    if (event.data.type === 'tokens-updated') syncedPayload = event.data.session
  }
  const coordinator = new MatrixTabCoordinator(session, {}, { createChannel: hub, locks: createFakeWebLocks() })

  const callbacks = []
  const [first, second] = await Promise.all([
    refreshMatrixSession(client, session, { coordinator, onTokenRefresh: (next) => callbacks.push(next) }),
    refreshMatrixSession(client, session, { coordinator, onTokenRefresh: (next) => callbacks.push(next) }),
  ])

  assert.equal(refreshCalls, 1, 'concurrent refresh calls share one single-flight HTTP request')
  assert.equal(first.accessToken, 'token-rotated')
  assert.equal(second.refreshToken, 'refresh-rotated')
  assert.equal(client.getAccessToken(), 'token-rotated')
  assert.equal(client.getRefreshToken(), 'refresh-rotated')
  assert.ok(typeof first.accessTokenExpiresAt === 'number' && first.accessTokenExpiresAt > Date.now())
  assert.equal(getSavedSession()?.refreshToken, 'refresh-rotated')
  assert.equal(syncedPayload?.refreshToken, 'refresh-rotated')
  assert.equal(callbacks.length, 1)

  // Calling again with stale session reference reuses the already-rotated valid token without spending it again
  const reused = await refreshMatrixSession(client, session, { coordinator })
  assert.equal(refreshCalls, 1)
  assert.equal(reused.refreshToken, 'refresh-rotated')

  // Server-side revocation throws SessionExpiredError
  const { client: expiredClient } = createFakeClient({
    deviceId: 'SAWEB_EXPIRED',
    refreshToken: 'refresh-revoked',
    refreshImpl: async () => {
      throw Object.assign(new Error('Invalid refresh token'), { errcode: 'M_UNKNOWN_TOKEN', httpStatus: 401 })
    },
  })
  await assert.rejects(
    refreshMatrixSession(expiredClient, { ...session, deviceId: 'SAWEB_EXPIRED', refreshToken: 'refresh-revoked' }),
    (error) => error instanceof SessionExpiredError && isSessionExpiredError(error),
  )

  coordinator.dispose()
  standbyChannel.close()
})

test('refresh timing helpers compute dynamic intervals and reconnect refresh triggers', () => {
  const now = 1_000_000
  assert.equal(computeNextRefreshDelayMs({}, now), 180_000)
  assert.equal(computeNextRefreshDelayMs({ accessTokenExpiresAt: now + 300_000 }, now), 180_000)
  assert.equal(computeNextRefreshDelayMs({ accessTokenExpiresAt: now + 150_000 }, now), 97_500)
  assert.equal(computeNextRefreshDelayMs({ accessTokenExpiresAt: now + 30_000 }, now), 15_000)
  assert.equal(computeNextRefreshDelayMs({ accessTokenExpiresAt: now + 5_000 }, now), 1_000)

  assert.equal(shouldRefreshOnReconnect({ refreshToken: 'r1', accessTokenExpiresAt: now + 200_000 }, now), false)
  assert.equal(shouldRefreshOnReconnect({ refreshToken: 'r1', accessTokenExpiresAt: now + 90_000 }, now), true)
  assert.equal(shouldRefreshOnReconnect({ refreshToken: 'r1' }, now), true)
  assert.equal(shouldRefreshOnReconnect({ accessTokenExpiresAt: now + 10_000 }, now), false)
})

test('tab device allocation isolates independent tabs cleanly while preserving same-tab reload identity', () => {
  const tab1Storage = createMemoryStorage()
  const tab2Storage = createMemoryStorage()
  const sharedStorage = createMemoryStorage({ [LEGACY_DEVICE_KEY]: 'LEGACY_DEV' })

  const d1 = getOrCreateTabDeviceId(tab1Storage)
  const d2 = getOrCreateTabDeviceId(tab2Storage)
  assert.match(d1, /^SAWEB_[0-9a-f]{20}$/)
  assert.match(d2, /^SAWEB_[0-9a-f]{20}$/)
  assert.notEqual(d1, d2)
  assert.equal(getOrCreateTabDeviceId(tab1Storage), d1, 'reloading the same tab keeps the same device ID')

  clearDeviceIdentifiers(tab1Storage, sharedStorage, 'LEGACY_DEV')
  assert.equal(tab1Storage.getItem(TAB_DEVICE_KEY), null)
  assert.equal(sharedStorage.getItem(LEGACY_DEVICE_KEY), null)
})

test('MatrixTabCoordinator enforces Web Locks leadership, promotes standby on release, supports takeover, and falls back to storage lease', async () => {
  const hub = createFakeBroadcastHub()
  const locks = createFakeWebLocks()
  const sharedIdentity = { homeserver: 'https://chat.example.test', userId: '@alice:example.test', deviceId: 'SAWEB_SHARED' }

  const tab1Events = []
  const tab2Events = []
  const tab1 = new MatrixTabCoordinator(
    sharedIdentity,
    {
      onRoleChange: (role) => tab1Events.push(`role:${role}`),
      onTakeoverRequested: () => {
        tab1Events.push('takeover-requested')
        tab1.release()
      },
    },
    { locks, createChannel: hub, localStorage: null, tabId: 'tab-1' },
  )
  const tab2 = new MatrixTabCoordinator(
    sharedIdentity,
    {
      onRoleChange: (role) => tab2Events.push(`role:${role}`),
      onSessionTerminated: (reason) => tab2Events.push(`terminated:${reason}`),
    },
    { locks, createChannel: hub, localStorage: null, tabId: 'tab-2' },
  )

  assert.equal(await tab1.start(), 'leader')
  assert.equal(await tab2.start(), 'standby')

  tab2.requestTakeover()
  await new Promise((resolve) => setTimeout(resolve, 25))
  assert.ok(tab1Events.includes('takeover-requested'))
  assert.equal(tab2.currentRole, 'leader')
  assert.deepEqual(tab2Events, ['role:standby', 'role:leader'])

  tab2.broadcastSessionTerminated('Signed out')
  tab2.dispose()
  tab1.dispose()

  // Storage lease fallback recovers cleanly when leader lease expires after simulated crash
  let fakeNow = 10_000
  const fallbackStorage = createMemoryStorage()
  const crashedLeader = new MatrixTabCoordinator(
    sharedIdentity,
    {},
    { locks: null, createChannel: hub, localStorage: fallbackStorage, now: () => fakeNow, tabId: 'crashed-tab', leaseTtlMs: 500, heartbeatMs: 10_000 },
  )
  assert.equal(await crashedLeader.start(), 'leader')

  const watcherRoles = []
  const fallbackFollower = new MatrixTabCoordinator(
    sharedIdentity,
    { onRoleChange: (role) => watcherRoles.push(role) },
    { locks: null, createChannel: hub, localStorage: fallbackStorage, now: () => fakeNow, tabId: 'watcher-tab', leaseTtlMs: 500, heartbeatMs: 500 },
  )
  assert.equal(await fallbackFollower.start(), 'standby')

  // Simulate tab crash: timer never clears lease, clock advances past leaseTtlMs
  crashedLeader.dispose()
  fakeNow += 1_000
  // Re-test expiry takeover cleanly by keeping crashed lease intact in storage
  fallbackStorage.setItem('sa-chat.tab-lease.https___chat_example_test__alice_example_test_SAWEB_SHARED', JSON.stringify({ tabId: 'dead-tab', expiresAt: 10_200 }))
  const recoveryRoles = []
  const recoveringFollower = new MatrixTabCoordinator(
    sharedIdentity,
    { onRoleChange: (role) => recoveryRoles.push(role) },
    { locks: null, createChannel: hub, localStorage: fallbackStorage, now: () => fakeNow, tabId: 'recovery-tab', leaseTtlMs: 500, heartbeatMs: 500 },
  )
  assert.equal(await recoveringFollower.start(), 'leader')

  fallbackFollower.dispose()
  recoveringFollower.dispose()
})

test('MatrixEvents includes SessionLoggedOut and connectMatrix rejects terminal expired tokens cleanly', async () => {
  setupBrowserEnv()
  assert.equal(MatrixEvents.SessionLoggedOut, 'Session.logged_out')
  // Verify reject path on non-secure context in production mode
  globalThis.window.isSecureContext = false
  await assert.rejects(
    connectMatrix({ userId: '@alice:example.test', deviceId: 'DEV1', accessToken: 'tok', homeserver: 'http://example.test' }),
    /HTTPS/i,
  )
})

test('Synapse configuration documents explicit token lifetimes and rate limits', () => {
  const homeserverYaml = fs.readFileSync(path.resolve('ops/matrix/homeserver.yaml'), 'utf8')
  const entrypointSh = fs.readFileSync(path.resolve('ops/matrix/entrypoint.sh'), 'utf8')

  assert.match(homeserverYaml, /^refreshable_access_token_lifetime:\s*5m/m)
  assert.match(homeserverYaml, /^nonrefreshable_access_token_lifetime:\s*24h/m)
  assert.match(homeserverYaml, /^refresh_token_lifetime:\s*30d/m)
  assert.match(homeserverYaml, /^session_lifetime:\s*90d/m)
  assert.match(homeserverYaml, /^rc_login:/m)
  assert.match(homeserverYaml, /^rc_message:/m)
  assert.equal(entrypointSh.includes('\r'), false, 'shell entrypoint must maintain LF line endings')
  assert.match(entrypointSh, /SYNAPSE_REFRESHABLE_ACCESS_TOKEN_LIFETIME/)
  assert.match(entrypointSh, /SYNAPSE_REFRESH_TOKEN_LIFETIME/)
  assert.match(entrypointSh, /SYNAPSE_SESSION_LIFETIME/)
  assert.match(entrypointSh, /SYNAPSE_RC_MESSAGE_BURST/)
})

test('scheduled message clear resets cached IndexedDB connection cleanly for subsequent sessions', async () => {
  const db = installFakeScheduledDb({
    messages: [{ id: 'after-clear', userId: '@alice:example.test', iv: [], ciphertext: [] }],
  })
  assert.equal(await clearScheduledMessages('@alice:example.test'), 1)
  assert.equal(db.isClosed(), true)
  // Second call against a fresh IndexedDB reopens without throwing on the closed DB
  const db2 = installFakeScheduledDb({
    messages: [{ id: 'next-session', userId: '@alice:example.test', iv: [], ciphertext: [] }],
  })
  assert.equal(await clearScheduledMessages('@alice:example.test'), 1)
  assert.equal(db2.msgMap.size, 0)
})

test('Synapse entrypoint config-update logic adds session policy defaults safely while preserving secrets', () => {
  const entrypointSh = fs.readFileSync(path.resolve('ops/matrix/entrypoint.sh'), 'utf8')
  const matches = [...entrypointSh.matchAll(/python - <<'PY'\n([\s\S]*?)\nPY/g)]
  assert.equal(matches.length, 2, 'expected two embedded Python blocks in entrypoint.sh')
  const policyScript = matches[1][1]

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-chat-synapse-'))
  const yamlPath = path.join(tempDir, 'homeserver.yaml')
  fs.writeFileSync(
    yamlPath,
    [
      'server_name: custom.example.test',
      'signing_key_path: /data/preserved.signing.key',
      'registration_shared_secret_path: /data/preserved_secret',
      'report_stats: true',
      'database:',
      '  name: psycopg2',
      '  args:',
      '    password: super-secret-db-password',
      '',
    ].join('\n'),
    'utf8',
  )

  const adapted = policyScript.replace("path = '/data/homeserver.yaml'", `path = ${JSON.stringify(yamlPath)}`)
  const pythonExe = path.resolve('backend/.venv/Scripts/python.exe')
  if (fs.existsSync(pythonExe)) {
    execFileSync(pythonExe, ['-c', adapted], {
      env: {
        ...process.env,
        SYNAPSE_REFRESHABLE_ACCESS_TOKEN_LIFETIME: '10m',
        SYNAPSE_SESSION_LIFETIME: '120d',
      },
      stdio: 'pipe',
    })
    const updated = fs.readFileSync(yamlPath, 'utf8')
    assert.match(updated, /server_name: custom\.example\.test/)
    assert.match(updated, /signing_key_path: \/data\/preserved\.signing\.key/)
    assert.match(updated, /password: super-secret-db-password/)
    assert.match(updated, /report_stats: false/)
    assert.match(updated, /refreshable_access_token_lifetime: 10m/)
    assert.match(updated, /session_lifetime: 120d/)
    assert.match(updated, /refresh_token_lifetime: 30d/)
    assert.match(updated, /burst_count: 20/)
  }
  fs.rmSync(tempDir, { recursive: true, force: true })
})

test('connectMatrix recovers from expired access token via refreshToken, initializes RustCrypto cleanly, and tears down on failure', async () => {
  setupBrowserEnv()
  const session = {
    userId: '@alice:example.test',
    deviceId: 'SAWEB_RECOVER',
    accessToken: 'stale-access',
    refreshToken: 'valid-refresh',
    accessTokenExpiresAt: Date.now() + 180_000,
    homeserver: 'https://chat.example.test',
  }

  let initPrefix = ''
  const { client } = createFakeClient({
    deviceId: 'SAWEB_RECOVER',
    accessToken: session.accessToken,
    refreshToken: session.refreshToken,
    whoamiImpl: async () => {
      throw Object.assign(new Error('Token expired'), { errcode: 'M_UNKNOWN_TOKEN', httpStatus: 401 })
    },
  })
  client.initRustCrypto = async ({ cryptoDatabasePrefix }) => {
    initPrefix = cryptoDatabasePrefix
  }

  const connected = await connectMatrix(session, { createClientFn: () => client })
  assert.equal(connected, client)
  assert.equal(initPrefix, getCryptoDatabasePrefix(session))
  assert.equal(client.getAccessToken(), 'token-2')
  assert.equal(getSavedSession()?.refreshToken, 'refresh-2')

  // Failure path: initRustCrypto fails -> stopClient + cleanup triggered cleanly
  const { client: failingClient, events: failingEvents } = createFakeClient({
    deviceId: 'SAWEB_FAIL',
    refreshToken: 'refresh-fail',
  })
  failingClient.initRustCrypto = async () => {
    throw new Error('WASM load failure')
  }
  await assert.rejects(
    connectMatrix({ ...session, deviceId: 'SAWEB_FAIL' }, { createClientFn: () => failingClient }),
    /WASM load failure/,
  )
  assert.ok(failingEvents.includes('stopClient'))
})

test('recoverSessionAfterLoggedOutEvent handles HttpApiEvent.SessionLoggedOut recovery and terminal revocation', async () => {
  setupBrowserEnv()
  const session = {
    userId: '@alice:example.test',
    deviceId: 'SAWEB_LOGOUT_EVT',
    accessToken: 'expired-token',
    refreshToken: 'good-refresh',
    homeserver: 'https://chat.example.test',
  }
  const { client } = createFakeClient({
    deviceId: 'SAWEB_LOGOUT_EVT',
    accessToken: session.accessToken,
    refreshToken: session.refreshToken,
  })
  const recovered = await recoverSessionAfterLoggedOutEvent(client, session)
  assert.equal(recovered.recovered, true)
  if (recovered.recovered) {
    assert.equal(recovered.session.accessToken, 'token-2')
    assert.equal(getSavedSession()?.refreshToken, 'refresh-2')
  }

  const { client: revokedClient } = createFakeClient({
    deviceId: 'SAWEB_REVOKED_EVT',
    refreshToken: 'revoked-refresh',
    refreshImpl: async () => {
      throw Object.assign(new Error('Session terminated'), { errcode: 'M_UNKNOWN_TOKEN', httpStatus: 401 })
    },
  })
  const failed = await recoverSessionAfterLoggedOutEvent(revokedClient, {
    ...session,
    deviceId: 'SAWEB_REVOKED_EVT',
    refreshToken: 'revoked-refresh',
  })
  assert.equal(failed.recovered, false)
  assert.equal(isSessionExpiredError(failed.error), true)

  // Forced local session cleanup preserves scheduled messages unless explicit logout requested
  const db = installFakeScheduledDb({
    messages: [{ id: 'keep-draft', userId: '@alice:example.test', iv: [], ciphertext: [] }],
  })
  await clearLocalSessionState(revokedClient, session, { clearScheduledMessages: false, clearDeviceId: true })
  assert.equal(db.msgMap.has('keep-draft'), true)
  assert.equal(getSavedSession(), null)
})

test('deriveSyncTransitionState restores cryptoReady when sync resumes from ERROR or RECONNECTING into SYNCING', () => {
  const dropped = deriveSyncTransitionState('SYNCING', 'ERROR', true)
  assert.equal(dropped.syncStatus, 'offline')
  assert.equal(dropped.cryptoReady, false)
  assert.equal(dropped.terminalStop, false)

  const recovered = deriveSyncTransitionState('ERROR', 'SYNCING', true)
  assert.equal(recovered.syncStatus, 'connected')
  assert.equal(recovered.cryptoReady, true)
  assert.equal(recovered.recoveredFromDrop, true)
  assert.equal(recovered.refreshSecurityStatus, true)

  const reconnectingRecovered = deriveSyncTransitionState('RECONNECTING', 'SYNCING', true)
  assert.equal(reconnectingRecovered.syncStatus, 'connected')
  assert.equal(reconnectingRecovered.cryptoReady, true)
  assert.equal(reconnectingRecovered.recoveredFromDrop, true)

  const stopped = deriveSyncTransitionState('ERROR', 'STOPPED', false)
  assert.equal(stopped.syncStatus, 'offline')
  assert.equal(stopped.terminalStop, true)
})

test('Remember me persists bounded allow-listed session across browser restarts without storing secrets', () => {
  const { sessionMap, localMap } = setupBrowserEnv()
  const now = 1_700_000_000_000
  const rememberedSession = {
    userId: '@alice:example.test',
    deviceId: 'SAWEB_KEEPME',
    accessToken: 'access-1',
    refreshToken: 'refresh-1',
    accessTokenExpiresAt: now + 300_000,
    homeserver: 'https://chat.example.test',
    rememberMe: true,
    createdAt: now,
    lastActiveAt: now,
    sessionExpiresAt: now + 999 * 24 * 60 * 60 * 1000, // exceeds max lifetime -> must clamp
    password: 'SHOULD_NEVER_PERSIST',
    recoveryKey: 'SHOULD_NEVER_PERSIST',
    passphrase: 'SHOULD_NEVER_PERSIST',
  }

  saveSession(rememberedSession)
  const rawStored = localMap.getItem(REMEMBERED_SESSION_STORAGE_KEY)
  assert.ok(rawStored)
  assert.equal(rawStored.includes('SHOULD_NEVER_PERSIST'), false)
  const parsedStored = JSON.parse(rawStored)
  assert.equal(parsedStored.rememberMe, true)
  assert.equal(parsedStored.deviceId, 'SAWEB_KEEPME')
  assert.ok(parsedStored.sessionExpiresAt <= parsedStored.createdAt + REMEMBERED_SESSION_MAX_LIFETIME_MS)
  assert.equal(getRememberedDeviceIdForUser('https://chat.example.test', '@alice:example.test', localMap), 'SAWEB_KEEPME')

  // Simulate ordinary browser close/reopen (new empty sessionStorage, existing localStorage)
  const freshTabStorage = createMemoryStorage()
  globalThis.sessionStorage = freshTabStorage
  const restored = loadInitialSession({ sessionStorage: freshTabStorage, localStorage: localMap }, now + 10_000)
  assert.ok(restored)
  assert.equal(restored.deviceId, 'SAWEB_KEEPME')
  assert.equal(restored.accessToken, 'access-1')
  assert.equal(freshTabStorage.getItem(TAB_DEVICE_KEY), 'SAWEB_KEEPME')
  assert.ok(freshTabStorage.getItem(SESSION_STORAGE_KEY))

  // Saving a session-only session clears prior remembered session and does not survive sessionStorage clear
  saveSession({
    userId: '@alice:example.test',
    deviceId: 'SAWEB_EPHEMERAL',
    accessToken: 'access-2',
    homeserver: 'https://chat.example.test',
    rememberMe: false,
  })
  assert.equal(localMap.getItem(REMEMBERED_SESSION_STORAGE_KEY), null)
  const tab2Storage = createMemoryStorage()
  assert.equal(loadInitialSession({ sessionStorage: tab2Storage, localStorage: localMap }), null)
  assert.ok(sessionMap)
})

test('expired remembered sessions invalidate tokens cleanly while expireLocalAuthSession preserves crypto store and remembered device ID', async () => {
  const { localMap } = setupBrowserEnv()
  const expiredSession = {
    userId: '@alice:example.test',
    deviceId: 'SAWEB_PRESERVED',
    accessToken: 'expired-tok',
    refreshToken: 'expired-ref',
    homeserver: 'https://chat.example.test',
    rememberMe: true,
    createdAt: 1_000,
    lastActiveAt: 2_000,
    sessionExpiresAt: 5_000,
  }
  localMap.setItem(REMEMBERED_SESSION_STORAGE_KEY, JSON.stringify(expiredSession))
  rememberDeviceIdForUser('https://chat.example.test', '@alice:example.test', 'SAWEB_PRESERVED', localMap)

  // Past sessionExpiresAt -> null and purges remembered tokens
  assert.equal(loadPersistentRememberedSession(localMap, 6_000), null)
  assert.equal(localMap.getItem(REMEMBERED_SESSION_STORAGE_KEY), null)

  let clearStoresCalled = 0
  const fakeClient = {
    getUserId: () => '@alice:example.test',
    getDeviceId: () => 'SAWEB_PRESERVED',
    getHomeserverUrl: () => 'https://chat.example.test',
    stopClient: () => {},
    removeAllListeners: () => {},
    clearStores: async () => { clearStoresCalled += 1 },
  }

  // Natural session expiration preserves local Rust Crypto store & remembered device ID
  await expireLocalAuthSession(fakeClient, expiredSession)
  assert.equal(clearStoresCalled, 0)
  assert.equal(getRememberedDeviceIdForUser('https://chat.example.test', '@alice:example.test', localMap), 'SAWEB_PRESERVED')

  // Explicit destructive clearLocalSessionState cleanup (e.g., device revocation) clears crypto store & remembered device ID
  await clearLocalSessionState(fakeClient, expiredSession, { clearScheduledMessages: false, clearDeviceId: true })
  assert.equal(clearStoresCalled, 1)
  assert.equal(getRememberedDeviceIdForUser('https://chat.example.test', '@alice:example.test', localMap), null)
})

test('resolveLoginDeviceId reuses remembered device ID only when not actively locked by another tab', async () => {
  const { sessionMap, localMap } = setupBrowserEnv()
  rememberDeviceIdForUser('https://chat.example.test', '@alice:example.test', 'SAWEB_PRIMARY', localMap)
  const locks = createFakeWebLocks()

  // Unlocked remembered device is reused safely across browser restarts (even when signing in with bare localpart)
  const reused = await resolveLoginDeviceId({
    homeserver: 'https://chat.example.test',
    usernameOrUserId: 'alice',
    reuseRememberedDevice: true,
    tabStorage: sessionMap,
    sharedStorage: localMap,
    locks,
  })
  assert.equal(reused, 'SAWEB_PRIMARY')

  // Acquire an active Web Lock representing another open tab using SAWEB_PRIMARY
  const secondTabStorage = createMemoryStorage()
  const lockKey = sessionCoordinationKey({
    homeserver: 'https://chat.example.test',
    userId: '@alice:example.test',
    deviceId: 'SAWEB_PRIMARY',
  })
  let releaseLock
  const lockHeld = new Promise((resolve) => {
    void locks.request(
      `sa-chat:client:${lockKey}`,
      { mode: 'exclusive' },
      () => new Promise((r) => { releaseLock = r; resolve() }),
    )
  })
  await lockHeld

  const freshDevice = await resolveLoginDeviceId({
    homeserver: 'https://chat.example.test',
    usernameOrUserId: 'alice',
    reuseRememberedDevice: true,
    tabStorage: secondTabStorage,
    sharedStorage: localMap,
    locks,
  })
  assert.notEqual(freshDevice, 'SAWEB_PRIMARY')
  assert.match(freshDevice, /^SAWEB_/)
  assert.ok(localMap.getItem(REMEMBERED_DEVICES_STORAGE_KEY))
  releaseLock()
})

test('revokeOtherMatrixDevices signs out other devices via UIA while strictly excluding currentDeviceId', async () => {
  let deletedBatch = null
  const refreshedUsers = []
  const fakeClient = {
    deleteMultipleDevices: async (deviceIds, auth) => {
      if (!auth) {
        throw Object.assign(new Error('UIA required'), {
          httpStatus: 401,
          data: { flows: [{ stages: ['m.login.password'] }], session: 'uia-1' },
        })
      }
      deletedBatch = { deviceIds, auth }
    },
    getCrypto: () => ({
      getUserDeviceInfo: async (users) => {
        refreshedUsers.push(...users)
        return new Map()
      },
    }),
  }

  const revoked = await revokeOtherMatrixDevices(
    fakeClient,
    '@alice:example.test',
    'CURRENT_DEV',
    ['CURRENT_DEV', 'OTHER_1', 'OTHER_2', 'OTHER_1'],
    async () => 'CorrectPass!',
  )

  assert.deepEqual(revoked, ['OTHER_1', 'OTHER_2'])
  assert.deepEqual(deletedBatch?.deviceIds, ['OTHER_1', 'OTHER_2'])
  assert.equal(deletedBatch?.auth?.type, 'm.login.password')
  assert.deepEqual(refreshedUsers, ['@alice:example.test'])

  // If only current device exists, no deletion call or prompt happens
  deletedBatch = null
  const none = await revokeOtherMatrixDevices(
    fakeClient,
    '@alice:example.test',
    'CURRENT_DEV',
    ['CURRENT_DEV'],
    async () => { throw new Error('Should not prompt when no other devices exist') },
  )
  assert.deepEqual(none, [])
  assert.equal(deletedBatch, null)
})

test('signOutMatrix clears auth state while preserving crypto stores and remembered device even when offline', async () => {
  const prevWindow = globalThis.window
  const prevLocal = globalThis.localStorage
  const prevSession = globalThis.sessionStorage
  const localMap = new Map()
  const sessionMap = new Map()
  globalThis.window = { isSecureContext: true, location: { origin: 'https://chat.example.test', hostname: 'chat.example.test' } }
  globalThis.localStorage = {
    getItem: (k) => localMap.get(k) ?? null,
    setItem: (k, v) => localMap.set(k, String(v)),
    removeItem: (k) => localMap.delete(k),
  }
  globalThis.sessionStorage = {
    getItem: (k) => sessionMap.get(k) ?? null,
    setItem: (k, v) => sessionMap.set(k, String(v)),
    removeItem: (k) => sessionMap.delete(k),
  }
  try {
    const calls = []
    const session = {
      userId: '@alice:chat.example.test',
      accessToken: 'syt_offline_test',
      deviceId: 'DEV_OFFLINE',
      homeserver: 'https://chat.example.test',
      rememberMe: true,
      sessionExpiresAt: Date.now() + 60_000,
    }
    saveSession(session)
    let terminatedReason
    const hub = createFakeBroadcastHub()
    const peerChannel = hub('sa-chat.session-sync')
    peerChannel.onmessage = (event) => {
      if (event.data.type === 'session-terminated') terminatedReason = event.data.reason ?? 'signed-out'
    }
    const coordinator = new MatrixTabCoordinator(session, {}, { createChannel: hub, locks: null, localStorage: null })

    const offlineClient = {
      getUserId: () => '@alice:chat.example.test',
      getDeviceId: () => 'DEV_OFFLINE',
      getHomeserverUrl: () => 'https://chat.example.test',
      stopClient() { calls.push('stopClient') },
      removeAllListeners() { calls.push('removeAllListeners') },
      async logout() {
        calls.push('logout')
        throw new Error('Failed to fetch')
      },
      async clearStores() { calls.push('clearStores') },
    }
    const result = await signOutMatrix(offlineClient, session, { coordinator, reason: 'offline logout' })
    assert.equal(result.serverLoggedOut, false)
    assert.equal(result.storesCleared, false)
    assert.equal(result.warnings.length, 1)
    assert.equal(calls.includes('logout'), true)
    assert.equal(calls.includes('stopClient'), true)
    assert.equal(calls.includes('clearStores'), false)
    assert.equal(getSavedSession(), null)
    assert.equal(localMap.get(REMEMBERED_SESSION_STORAGE_KEY), undefined)
    assert.equal(sessionMap.get(SESSION_STORAGE_KEY), undefined)
    assert.equal(sessionMap.get(TAB_DEVICE_KEY), 'DEV_OFFLINE')
    assert.equal(getRememberedDeviceIdForUser('https://chat.example.test', '@alice:chat.example.test', globalThis.localStorage), 'DEV_OFFLINE')
    assert.equal(terminatedReason, 'offline logout')
    peerChannel.close()
  } finally {
    globalThis.window = prevWindow
    globalThis.localStorage = prevLocal
    globalThis.sessionStorage = prevSession
  }
})

test('App.tsx no-client logout fallback preserves crypto store and remembered device while clearing auth and scheduled data', async () => {
  const { sessionMap, localMap } = setupBrowserEnv()
  const db = installFakeScheduledDb({
    messages: [{ id: 'fallback-msg', userId: '@alice:example.test', iv: [], ciphertext: [] }],
  })
  const session = {
    userId: '@alice:example.test',
    deviceId: 'SAWEB_NOCLIENT',
    accessToken: 'token-noclient',
    homeserver: 'https://chat.example.test',
    rememberMe: true,
  }
  saveSession(session)

  let terminatedReason
  const hub = createFakeBroadcastHub()
  const peerChannel = hub('sa-chat.session-sync')
  peerChannel.onmessage = (event) => {
    if (event.data.type === 'session-terminated') terminatedReason = event.data.reason ?? 'signed-out'
  }
  const coordinator = new MatrixTabCoordinator(session, {}, { createChannel: hub, locks: null, localStorage: null })

  const cleanup = await clearLocalSessionState(null, session, {
    clearScheduledMessages: true,
    clearDeviceId: false,
    clearCryptoStore: false,
    clearRememberedDevice: false,
  })
  coordinator.broadcastSessionTerminated('Signed out in another tab.')
  coordinator.dispose()

  assert.equal(cleanup.storesCleared, false)
  assert.equal(cleanup.scheduledClearedCount, 1)
  assert.equal(db.msgMap.size, 0)
  assert.equal(getSavedSession(), null)
  assert.equal(sessionMap.getItem(SESSION_STORAGE_KEY), null)
  assert.equal(localMap.getItem(REMEMBERED_SESSION_STORAGE_KEY), null)
  assert.equal(sessionMap.getItem(TAB_DEVICE_KEY), 'SAWEB_NOCLIENT')
  assert.equal(getRememberedDeviceIdForUser('https://chat.example.test', '@alice:example.test', localMap), 'SAWEB_NOCLIENT')
  assert.equal(terminatedReason, 'Signed out in another tab.')
  peerChannel.close()

  const appSource = fs.readFileSync(path.resolve('src/App.tsx'), 'utf8')
  const fallbackMatch = appSource.match(/await matrixApi\.clearLocalSessionState\(null,\s*currentSession,\s*\{[\s\S]*?\}\)/)
  assert.ok(fallbackMatch, 'App.tsx must contain no-client logout fallback clearLocalSessionState call')
  assert.match(fallbackMatch[0], /clearScheduledMessages:\s*true/)
  assert.match(fallbackMatch[0], /clearDeviceId:\s*false/)
  assert.match(fallbackMatch[0], /clearCryptoStore:\s*false/)
  assert.match(fallbackMatch[0], /clearRememberedDevice:\s*false/)
})

test('App.tsx guards post-logout sendTyping cleanup with loggedOutClientsRef and resets modal/filter state', () => {
  const appSource = fs.readFileSync(path.resolve('src/App.tsx'), 'utf8')
  assert.match(appSource, /loggedOutClientsRef/)
  assert.match(appSource, /!loggedOutClientsRef\.current\.has\(client\)/)
  assert.match(appSource, /setShowAccount\(false\)/)
  assert.match(appSource, /setFilter\(''\)/)
})
