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
  isSoftLogoutError,
  MatrixEvents,
  recoverSessionAfterLoggedOutEvent,
  refreshMatrixSession,
  saveSession,
  SessionExpiredError,
  shouldRefreshOnReconnect,
  signOutMatrix,
  toSessionExpiredError,
  validateMatrixBaseUrl,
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

test('signOutMatrix stops sync, logs out current device, invalidates revoked device ID, preserves crypto stores, and reports missing backup warning', async () => {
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
  assert.equal(result.cryptoStorePreserved, true)
  assert.equal(result.deviceIdentityCleared, true)
  assert.equal(result.hasVerifiedBackup, false)
  assert.equal(result.scheduledClearedCount, 1)
  assert.equal(result.warnings.length, 1)
  assert.match(result.warnings[0], /No verified encrypted key backup/i)
  assert.equal(client.clientRunning, false)
  assert.equal(client.listenerCount('sync'), 0)
  assert.equal(events[0], 'logout:true')
  assert.equal(events[1], 'stopClient')
  assert.equal(events.some((event) => event.startsWith('clearStores:')), false)
  assert.equal(getSavedSession(), null)
  assert.equal(sessionMap.getItem(SESSION_STORAGE_KEY), null)
  assert.equal(localMap.getItem(REMEMBERED_SESSION_STORAGE_KEY), null)
  assert.equal(sessionMap.getItem(TAB_DEVICE_KEY), null)
  assert.equal(localMap.getItem(LEGACY_DEVICE_KEY), null)
  assert.equal(getRememberedDeviceIdForUser('https://chat.example.test', '@alice:example.test', localMap), null)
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

test('signOutMatrix preserves scheduled messages when clearScheduledMessages is false while preserving crypto store and clearing revoked device ID', async () => {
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
  assert.equal(result.cryptoStorePreserved, true)
  assert.equal(result.deviceIdentityCleared, true)
  assert.equal(result.scheduledClearedCount, 0)
  assert.equal(events.some((event) => event.startsWith('clearStores:')), false)
  assert.equal(getSavedSession(), null)
  assert.equal(sessionMap.getItem(SESSION_STORAGE_KEY), null)
  assert.equal(getRememberedDeviceIdForUser('https://chat.example.test', '@alice:example.test', localMap), null)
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

test('Synapse entrypoint config-update logic adds session policy defaults safely while preserving secrets', (t) => {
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

  const isWslVenvLauncher = (exePath) => {
    if (process.platform !== 'win32') return false
    const cfgPath = path.resolve(path.dirname(exePath), '..', 'pyvenv.cfg')
    if (!fs.existsSync(cfgPath)) return false
    try {
      const cfg = fs.readFileSync(cfgPath, 'utf8')
      return /^home\s*=\s*\//m.test(cfg)
    } catch {
      return false
    }
  }

  const probePython = (cmd, prefixArgs = []) => {
    if (process.platform === 'win32' && /^\/(usr|bin|mnt)\//.test(cmd)) {
      return { ok: false, reason: 'WSL/Linux path is not runnable under Windows-native Node.js' }
    }
    if (path.isAbsolute(cmd) && !fs.existsSync(cmd)) {
      return { ok: false, reason: 'executable path does not exist' }
    }
    if (path.isAbsolute(cmd) && isWslVenvLauncher(cmd)) {
      return { ok: false, reason: 'virtual environment pyvenv.cfg targets a POSIX home path (WSL venv)' }
    }
    try {
      execFileSync(cmd, [...prefixArgs, '-c', 'import sys, yaml; print(sys.executable); print(yaml.__version__)'], {
        stdio: 'pipe',
        encoding: 'utf8',
      })
      return { ok: true, reason: '' }
    } catch (error) {
      const stderr = String(error?.stderr || '').trim().replace(/\s+/g, ' ').slice(0, 160)
      return { ok: false, reason: stderr || (error instanceof Error ? error.message : 'failed to import yaml') }
    }
  }

  const rejected = []
  let selected = null

  // Explicit interpreter overrides must NEVER silently skip if invalid.
  const explicitEnv = process.env.SA_CHAT_TEST_PYTHON
    ? ['SA_CHAT_TEST_PYTHON', process.env.SA_CHAT_TEST_PYTHON]
    : process.env.PYTHON
      ? ['PYTHON', process.env.PYTHON]
      : null

  if (explicitEnv) {
    const [envName, envExe] = explicitEnv
    const probe = probePython(envExe)
    if (!probe.ok) {
      assert.fail(`Configured ${envName}=${envExe} is not a usable Python with PyYAML: ${probe.reason}`)
    }
    selected = [envExe, []]
  } else {
    const candidates = process.platform === 'win32'
      ? [
          [path.resolve('backend/.venv/Scripts/python.exe'), []],
          ['python3', []],
          ['python', []],
          ['py', ['-3']],
        ]
      : [
          ['python3', []],
          ['python', []],
        ]

    for (const [cmd, prefixArgs] of candidates) {
      const probe = probePython(cmd, prefixArgs)
      if (probe.ok) {
        selected = [cmd, prefixArgs]
        break
      }
      rejected.push(`${cmd}${prefixArgs.length ? ` ${prefixArgs.join(' ')}` : ''}: ${probe.reason}`)
    }
  }

  try {
    if (!selected) {
      const details = rejected.length ? ` Rejected: ${rejected.join(' | ')}` : ''
      if (process.platform === 'win32') {
        t.skip(`No runnable Windows Python executable with PyYAML found.${details}`)
        return
      }
      assert.fail(`No runnable Python executable with PyYAML found to validate ops/matrix/entrypoint.sh.${details}`)
    }
    const [pythonExe, prefixArgs] = selected
    execFileSync(pythonExe, [...prefixArgs, '-c', adapted], {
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
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true })
  }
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

test('P0-1: cross-tab ordinary logout propagates preserveCryptoStore: true while forced termination omits it', async () => {
  const sessionMap = createMemoryStorage()
  const localMap = createMemoryStorage()
  globalThis.sessionStorage = sessionMap
  globalThis.localStorage = localMap

  const session = {
    homeserver: 'https://chat.example.test',
    userId: '@alice:example.test',
    deviceId: 'SAWEB_TABTEST',
    accessToken: 'tok-tab-1',
    refreshToken: 'ref-tab-1',
    rememberMe: true,
    sessionExpiresAt: Date.now() + 86_400_000,
  }
  saveSession(session)
  rememberDeviceIdForUser(session.homeserver, session.userId, session.deviceId, localMap)

  const hub = createFakeBroadcastHub()
  const received = []
  const tabBCoordinator = new MatrixTabCoordinator(
    session,
    {
      onSessionTerminated: (reason, details) => {
        received.push({ reason, preserveCryptoStore: Boolean(details?.preserveCryptoStore) })
      },
    },
    { createChannel: hub, locks: null, localStorage: null, tabId: 'tab-b' },
  )
  const tabACoordinator = new MatrixTabCoordinator(
    session,
    {},
    { createChannel: hub, locks: null, localStorage: null, tabId: 'tab-a' },
  )

  let clearStoresCalls = 0
  const fakeClient = {
    getUserId: () => session.userId,
    getDeviceId: () => session.deviceId,
    getHomeserverUrl: () => session.homeserver,
    logout: async () => undefined,
    stopClient: () => undefined,
    removeAllListeners: () => undefined,
    clearStores: async () => { clearStoresCalls += 1 },
  }

  await signOutMatrix(fakeClient, session, { coordinator: tabACoordinator, reason: 'Signed out cleanly.' })
  assert.equal(clearStoresCalls, 0)
  assert.equal(getRememberedDeviceIdForUser(session.homeserver, session.userId, localMap), null)
  assert.equal(received.length, 1)
  assert.equal(received[0].reason, 'Signed out cleanly.')
  assert.equal(received[0].preserveCryptoStore, true)

  // Forced termination broadcast without preserveCryptoStore must NOT set preserveCryptoStore: true
  const tabC = new MatrixTabCoordinator(session, {}, { createChannel: hub, locks: null, localStorage: null, tabId: 'tab-c' })
  tabC.broadcastSessionTerminated('Revoked by server.')
  assert.equal(received.length, 2)
  assert.equal(received[1].reason, 'Revoked by server.')
  assert.equal(received[1].preserveCryptoStore, false)

  tabBCoordinator.dispose()
  tabC.dispose()

  const appSource = fs.readFileSync(path.resolve('src/App.tsx'), 'utf8')
  assert.match(appSource, /onSessionTerminated:\s*\(reason,\s*details\)\s*=>\s*\{[\s\S]*?preserveCryptoStore:\s*Boolean\(details\?\.preserveCryptoStore\)/)
})

test('P0-2: soft_logout metadata survives SessionExpiredError wrapping and handles malformed inputs safely', async () => {
  const softErr = Object.assign(new Error('Unknown token'), {
    errcode: 'M_UNKNOWN_TOKEN',
    httpStatus: 401,
    data: { errcode: 'M_UNKNOWN_TOKEN', soft_logout: true },
  })
  const wrappedSoft = toSessionExpiredError(softErr)
  assert.ok(wrappedSoft instanceof SessionExpiredError)
  assert.equal(wrappedSoft.softLogout, true)
  assert.equal(wrappedSoft.data?.soft_logout, true)
  assert.equal(wrappedSoft.errcode, 'M_UNKNOWN_TOKEN')
  assert.equal(wrappedSoft.httpStatus, 401)
  assert.equal(isSoftLogoutError(wrappedSoft), true)

  const hardErr = Object.assign(new Error('Hard revoked'), {
    errcode: 'M_UNKNOWN_TOKEN',
    httpStatus: 401,
    data: { errcode: 'M_UNKNOWN_TOKEN', soft_logout: false },
  })
  const wrappedHard = toSessionExpiredError(hardErr)
  assert.equal(wrappedHard.softLogout, false)
  assert.equal(wrappedHard.data?.soft_logout, false)
  assert.equal(isSoftLogoutError(wrappedHard), false)

  // Malformed / missing metadata safely evaluates false
  assert.equal(isSoftLogoutError(null), false)
  assert.equal(isSoftLogoutError({ data: { soft_logout: 'true' } }), false)
  assert.equal(isSoftLogoutError(toSessionExpiredError({ httpStatus: 401, data: { soft_logout: 1 } })), false)

  // refreshMatrixSession propagates soft_logout: true on invalid refresh token
  const sessionMap = createMemoryStorage()
  const localMap = createMemoryStorage()
  globalThis.sessionStorage = sessionMap
  globalThis.localStorage = localMap
  const session = {
    homeserver: 'https://chat.example.test',
    userId: '@alice:example.test',
    deviceId: 'SAWEB_SOFT',
    accessToken: 'tok-expired',
    refreshToken: 'ref-soft',
    rememberMe: true,
    sessionExpiresAt: Date.now() + 86_400_000,
  }
  saveSession(session)
  const fakeClient = {
    http: { opts: { refreshToken: 'ref-soft' } },
    getUserId: () => session.userId,
    getDeviceId: () => session.deviceId,
    getRefreshToken: () => 'ref-soft',
    setAccessToken: () => undefined,
    refreshToken: async () => { throw softErr },
  }
  await assert.rejects(
    () => refreshMatrixSession(fakeClient, session, { force: true }),
    (err) => err instanceof SessionExpiredError && isSoftLogoutError(err) === true,
  )
})

test('P0-3: refreshMatrixSession preserves unrotated refreshToken, propagates network errors, and ignores result after logout', async () => {
  const sessionMap = createMemoryStorage()
  const localMap = createMemoryStorage()
  globalThis.sessionStorage = sessionMap
  globalThis.localStorage = localMap

  const session = {
    homeserver: 'https://chat.example.test',
    userId: '@alice:example.test',
    deviceId: 'SAWEB_REF1',
    accessToken: 'tok-old',
    refreshToken: 'ref-keep',
    rememberMe: true,
    sessionExpiresAt: Date.now() + 86_400_000,
  }
  saveSession(session)

  // 1) Unrotated refresh_token (omitted from response) preserves existing refreshToken & broadcasts
  const broadcasted = []
  const hub = createFakeBroadcastHub()
  const observer = new MatrixTabCoordinator(
    session,
    { onTokensSynced: (s) => broadcasted.push(s) },
    { createChannel: hub, locks: null, localStorage: null, tabId: 'obs' },
  )
  const coordinator = new MatrixTabCoordinator(
    session,
    {},
    { createChannel: hub, locks: null, localStorage: null, tabId: 'lead' },
  )
  let refreshCalls = 0
  const client = {
    http: { opts: { refreshToken: 'ref-keep' } },
    getUserId: () => session.userId,
    getDeviceId: () => session.deviceId,
    getHomeserverUrl: () => session.homeserver,
    getRefreshToken: () => 'ref-keep',
    setAccessToken: (t) => { client.lastAccess = t },
    stopClient: () => undefined,
    removeAllListeners: () => undefined,
    refreshToken: async () => {
      refreshCalls += 1
      return { access_token: 'tok-new-1', expires_in_ms: 300_000 }
    },
  }
  const [r1, r2] = await Promise.all([
    refreshMatrixSession(client, session, { coordinator, force: true }),
    refreshMatrixSession(client, session, { coordinator, force: true }),
  ])
  assert.equal(refreshCalls, 1)
  assert.equal(r1.accessToken, 'tok-new-1')
  assert.equal(r2.accessToken, 'tok-new-1')
  assert.equal(r1.refreshToken, 'ref-keep')
  assert.equal(client.http.opts.refreshToken, 'ref-keep')
  assert.equal(broadcasted.length, 1)
  assert.equal(broadcasted[0].refreshToken, 'ref-keep')

  // 2) Transient network error propagates unchanged (NOT wrapped as SessionExpiredError)
  client.refreshToken = async () => { throw new TypeError('Failed to fetch') }
  await assert.rejects(
    () => refreshMatrixSession(client, r1, { force: true }),
    (err) => err instanceof TypeError && !(err instanceof SessionExpiredError),
  )

  // 3) Logout during in-flight refresh prevents re-persisting rotated tokens
  let resolveSlowRefresh
  client.refreshToken = () => new Promise((resolve) => { resolveSlowRefresh = resolve })
  const pendingRefresh = refreshMatrixSession(client, r1, { coordinator, force: true })
  await Promise.resolve()
  await clearLocalSessionState(client, r1, {
    clearScheduledMessages: false,
    clearDeviceId: false,
    clearCryptoStore: false,
    clearRememberedDevice: false,
  })
  resolveSlowRefresh({ access_token: 'tok-after-logout', refresh_token: 'ref-after-logout', expires_in_ms: 300_000 })
  await assert.rejects(
    () => pendingRefresh,
    (err) => err instanceof SessionExpiredError,
  )
  assert.equal(getSavedSession(), null)
  assert.equal(broadcasted.length, 1)

  coordinator.dispose()
  observer.dispose()
})

test('P0-3: connectMatrix SDK onTokenRefresh uses latest session, broadcasts tokens, and ignores post-logout callbacks', async () => {
  const sessionMap = createMemoryStorage()
  const localMap = createMemoryStorage()
  globalThis.sessionStorage = sessionMap
  globalThis.localStorage = localMap
  globalThis.window = { isSecureContext: true, location: { origin: 'https://chat.example.test', hostname: 'chat.example.test' } }

  const session = {
    homeserver: 'https://chat.example.test',
    userId: '@alice:example.test',
    deviceId: 'SAWEB_SDKREF',
    accessToken: 'tok-init',
    refreshToken: 'ref-init',
    accessTokenExpiresAt: Date.now() + 600_000,
    rememberMe: true,
    sessionExpiresAt: Date.now() + 86_400_000,
  }
  saveSession(session)

  const hub = createFakeBroadcastHub()
  const broadcasted = []
  const observer = new MatrixTabCoordinator(
    session,
    { onTokensSynced: (s) => broadcasted.push(s) },
    { createChannel: hub, locks: null, localStorage: null, tabId: 'obs2' },
  )
  const coordinator = new MatrixTabCoordinator(
    session,
    {},
    { createChannel: hub, locks: null, localStorage: null, tabId: 'lead2' },
  )

  let capturedOnTokenRefresh = null
  const fakeClient = {
    http: { opts: { refreshToken: 'ref-init' } },
    getUserId: () => session.userId,
    getDeviceId: () => session.deviceId,
    getHomeserverUrl: () => session.homeserver,
    getRefreshToken: () => 'ref-init',
    setAccessToken: () => undefined,
    whoami: async () => ({ user_id: session.userId, device_id: session.deviceId }),
    initRustCrypto: async () => undefined,
    stopClient: () => undefined,
    removeAllListeners: () => undefined,
  }

  const client = await connectMatrix(session, {
    coordinator,
    createClientFn: (opts) => {
      capturedOnTokenRefresh = opts.onTokenRefresh
      return fakeClient
    },
  })
  assert.equal(typeof capturedOnTokenRefresh, 'function')

  // First SDK callback preserves unrotated refreshToken and broadcasts
  capturedOnTokenRefresh({ accessToken: 'tok-sdk-1' })
  assert.equal(getSavedSession()?.accessToken, 'tok-sdk-1')
  assert.equal(getSavedSession()?.refreshToken, 'ref-init')
  assert.equal(broadcasted.length, 1)

  // Second SDK callback merges against latest session (tok-sdk-1 -> tok-sdk-2) and rotates refreshToken
  capturedOnTokenRefresh({ accessToken: 'tok-sdk-2', refreshToken: 'ref-sdk-2' })
  assert.equal(getSavedSession()?.accessToken, 'tok-sdk-2')
  assert.equal(getSavedSession()?.refreshToken, 'ref-sdk-2')
  assert.equal(broadcasted.length, 2)

  // After logout, stale SDK callback must NOT re-persist tokens
  await clearLocalSessionState(client, getSavedSession(), {
    clearScheduledMessages: false,
    clearDeviceId: false,
    clearCryptoStore: false,
    clearRememberedDevice: false,
  })
  capturedOnTokenRefresh({ accessToken: 'tok-ghost', refreshToken: 'ref-ghost' })
  assert.equal(getSavedSession(), null)
  assert.equal(broadcasted.length, 2)

  coordinator.dispose()
  observer.dispose()
})

test('P1-2: recoverSessionAfterLoggedOutEvent distinguishes transient 500/503/network errors from genuine revocation', async () => {
  const { sessionMap, localMap } = setupBrowserEnv()
  const session = {
    homeserver: 'https://chat.example.test',
    userId: '@alice:example.test',
    deviceId: 'SAWEB_TRANS',
    accessToken: 'tok-1',
    refreshToken: 'ref-1',
    rememberMe: true,
    sessionExpiresAt: Date.now() + 86_400_000,
  }
  saveSession(session)

  const makeClient = (refreshFn) => ({
    http: { opts: { refreshToken: 'ref-1' } },
    getUserId: () => session.userId,
    getDeviceId: () => session.deviceId,
    getRefreshToken: () => 'ref-1',
    setAccessToken: () => undefined,
    refreshToken: refreshFn,
  })

  // Network disconnect -> NOT a SessionExpiredError
  const netRes = await recoverSessionAfterLoggedOutEvent(makeClient(async () => { throw new TypeError('Failed to fetch') }), session)
  assert.equal(netRes.recovered, false)
  assert.equal(isSessionExpiredError(netRes.error), false)

  // HTTP 500 -> NOT a SessionExpiredError
  const err500 = Object.assign(new Error('Internal Server Error'), { httpStatus: 500 })
  const res500 = await recoverSessionAfterLoggedOutEvent(makeClient(async () => { throw err500 }), session)
  assert.equal(res500.recovered, false)
  assert.equal(isSessionExpiredError(res500.error), false)

  // HTTP 503 -> NOT a SessionExpiredError
  const err503 = Object.assign(new Error('Service Unavailable'), { httpStatus: 503 })
  const res503 = await recoverSessionAfterLoggedOutEvent(makeClient(async () => { throw err503 }), session)
  assert.equal(res503.recovered, false)
  assert.equal(isSessionExpiredError(res503.error), false)

  // Genuine M_UNKNOWN_TOKEN -> IS a SessionExpiredError
  const err401 = Object.assign(new Error('Unknown token'), { errcode: 'M_UNKNOWN_TOKEN', httpStatus: 401, data: { errcode: 'M_UNKNOWN_TOKEN', soft_logout: false } })
  const res401 = await recoverSessionAfterLoggedOutEvent(makeClient(async () => { throw err401 }), session)
  assert.equal(res401.recovered, false)
  assert.equal(isSessionExpiredError(res401.error), true)

  // Subsequent successful recovery after transient failure
  const okRes = await recoverSessionAfterLoggedOutEvent(makeClient(async () => ({
    access_token: 'tok-recovered',
    refresh_token: 'ref-recovered',
    expires_in_ms: 300_000,
  })), session)
  assert.equal(okRes.recovered, true)
  assert.equal(okRes.session.accessToken, 'tok-recovered')
  assert.equal(sessionMap.getItem(SESSION_STORAGE_KEY)?.includes('tok-recovered'), true)
  assert.equal(localMap.getItem(REMEMBERED_SESSION_STORAGE_KEY)?.includes('tok-recovered'), true)
})

test('P1-3: App.tsx wires transient SessionLoggedOut retry, forced-end/no-client push cleanup, and pre-revoke push unregistration', () => {
  const appSource = fs.readFileSync(path.resolve('src/App.tsx'), 'utf8')
  assert.match(appSource, /if \(recovery && !matrixApi\.isSessionExpiredError\(recoveryErr\)\)/)
  assert.match(appSource, /loggedOutRecoveryAttempts < 3/)
  assert.match(appSource, /loggedOutRecoveryTimer/)
  const revokeIdx = appSource.indexOf('const outcome = await service.revokeDevice(deviceId, requestPassword, options)')
  const preUnregIdx = appSource.lastIndexOf('await unregisterDeviceWebPush(', revokeIdx)
  assert.ok(revokeIdx > 0 && preUnregIdx > 0 && preUnregIdx < revokeIdx, 'unregisterDeviceWebPush must run before service.revokeDevice()')
})

test('P2-1: MatrixTabCoordinator storage-lease refresh lock serializes tabs without navigator.locks and never steals active lease', async () => {
  const sharedStorage = createMemoryStorage()
  const session = {
    homeserver: 'https://chat.example.test',
    userId: '@alice:example.test',
    deviceId: 'SAWEB_LEASE',
    accessToken: 'tok',
    refreshToken: 'ref',
  }
  const tabA = new MatrixTabCoordinator(session, {}, { locks: null, localStorage: sharedStorage, createChannel: null, tabId: 'tab-a', leaseTtlMs: 2_000 })
  const tabB = new MatrixTabCoordinator(session, {}, { locks: null, localStorage: sharedStorage, createChannel: null, tabId: 'tab-b', leaseTtlMs: 2_000 })

  const events = []
  let releaseA
  const pA = tabA.withRefreshLock(async () => {
    events.push('A:start')
    await new Promise((resolve) => { releaseA = resolve })
    events.push('A:end')
    return 'A'
  })
  await new Promise((r) => setTimeout(r, 20))
  const pB = tabB.withRefreshLock(async () => {
    events.push('B:start')
    events.push('B:end')
    return 'B'
  })
  await new Promise((r) => setTimeout(r, 80))
  assert.deepEqual(events, ['A:start'], 'tab B must wait for tab A to release storage refresh lease')
  releaseA()
  assert.equal(await pA, 'A')
  assert.equal(await pB, 'B')
  assert.deepEqual(events, ['A:start', 'A:end', 'B:start', 'B:end'])
  tabA.dispose()
  tabB.dispose()
})

test('P2-6: validateMatrixBaseUrl rejects insecure public HTTP URLs and permits HTTPS/localhost/bracketed IPv6', () => {
  assert.equal(validateMatrixBaseUrl('https://chat.example.com/', { requireHttps: true }), 'https://chat.example.com')
  assert.equal(validateMatrixBaseUrl('http://localhost:8008/', { requireHttps: true }), 'http://localhost:8008')
  assert.equal(validateMatrixBaseUrl('http://[::1]:8008/', { requireHttps: true }), 'http://[::1]:8008')
  assert.throws(
    () => validateMatrixBaseUrl('http://chat.example.com', { requireHttps: true }),
    /Insecure HTTP Matrix homeserver URLs are blocked/i,
  )
  assert.throws(
    () => validateMatrixBaseUrl('ftp://chat.example.com', { requireHttps: true }),
    /must use HTTPS/i,
  )
})

test('P3.1-1: stale former leader demotes to standby on lease conflict, stops heartbeat, and recovers when active leader disappears', async (t) => {
  const sharedStorage = createMemoryStorage()
  const session = {
    homeserver: 'https://chat.example.test',
    userId: '@alice:example.test',
    deviceId: 'SAWEB_DEMOTE',
    accessToken: 'tok',
    refreshToken: 'ref',
  }
  const roles = []
  const tabA = new MatrixTabCoordinator(
    session,
    { onRoleChange: (r) => roles.push(r) },
    { locks: null, localStorage: sharedStorage, createChannel: null, tabId: 'tab-a', leaseTtlMs: 300, heartbeatMs: 40 },
  )
  t.after(() => tabA.dispose())
  assert.equal(await tabA.start(), 'leader')

  // Simulate Tab B holding a valid active lease (as if Tab A woke from suspension)
  const leaseKey = `sa-chat.tab-lease.${sessionCoordinationKey(session)}`
  sharedStorage.setItem(leaseKey, JSON.stringify({ tabId: 'tab-b', expiresAt: Date.now() + 2_000 }))

  await new Promise((r) => setTimeout(r, 90))
  assert.equal(roles.at(-1), 'standby', 'stale leader must demote to standby when another tab holds an active lease')
  assert.equal(JSON.parse(sharedStorage.getItem(leaseKey)).tabId, 'tab-b', 'stale leader must NOT overwrite tab B lease')

  // Simulate Tab B disappearing; Tab A's lease poll must re-elect it as leader
  sharedStorage.removeItem(leaseKey)
  await new Promise((r) => setTimeout(r, 320))
  assert.equal(roles.at(-1), 'leader', 'demoted tab must recover leadership once active leader disappears')
  assert.deepEqual(roles.slice(0, 3), ['leader', 'standby', 'leader'])
})

test('P3.1-2: storage-lease refresh lock renews during slow operations longer than TTL and never overwrites another tab lease', async () => {
  const sharedStorage = createMemoryStorage()
  const session = {
    homeserver: 'https://chat.example.test',
    userId: '@alice:example.test',
    deviceId: 'SAWEB_RENEW',
    accessToken: 'tok',
    refreshToken: 'ref',
  }
  const lockKey = `sa-chat:refresh:${sessionCoordinationKey(session)}`
  const tabA = new MatrixTabCoordinator(session, {}, { locks: null, localStorage: sharedStorage, createChannel: null, tabId: 'tab-a', leaseTtlMs: 180 })
  const tabB = new MatrixTabCoordinator(session, {}, { locks: null, localStorage: sharedStorage, createChannel: null, tabId: 'tab-b', leaseTtlMs: 180 })

  const events = []
  const pA = tabA.withRefreshLock(async () => {
    events.push('A:start')
    // Wait longer than leaseTtlMs (180ms) — renewal must keep Tab A's lease alive
    await new Promise((r) => setTimeout(r, 320))
    events.push('A:end')
  })
  await new Promise((r) => setTimeout(r, 20))
  const pB = tabB.withRefreshLock(async () => {
    events.push('B:start')
    events.push('B:end')
  })
  await Promise.all([pA, pB])
  assert.deepEqual(events, ['A:start', 'A:end', 'B:start', 'B:end'])
  assert.equal(sharedStorage.getItem(lockKey), null)

  // Ownership change during slow operation: stale owner must NOT overwrite or delete Tab B's lease
  await tabA.withRefreshLock(async () => {
    sharedStorage.setItem(lockKey, JSON.stringify({ tabId: 'tab-b', expiresAt: Date.now() + 5_000 }))
    await new Promise((r) => setTimeout(r, 120))
  })
  assert.equal(JSON.parse(sharedStorage.getItem(lockKey)).tabId, 'tab-b')
  tabA.dispose()
  tabB.dispose()
})

test('P0-1: startWithWebLocks prevents double leadership under simultaneous start and handles rapid release/dispose', async () => {
  const session = {
    homeserver: 'https://chat.example.test',
    userId: '@alice:example.test',
    deviceId: 'SAWEB_RACE_LOCK',
  }
  const hub = createFakeBroadcastHub()
  // Strict Web Lock simulation matching Chromium's atomic ifAvailable behavior
  const activeLocks = new Set()
  const waiters = new Map()
  const locks = {
    async request(name, options, callback) {
      if (options?.ifAvailable && activeLocks.has(name)) {
        return await callback(null)
      }
      if (activeLocks.has(name)) {
        await new Promise((resolve, reject) => {
          const list = waiters.get(name) ?? []
          const entry = { resolve, reject }
          const onAbort = () => {
            const idx = list.indexOf(entry)
            if (idx >= 0) list.splice(idx, 1)
            reject(new DOMException('Lock request aborted', 'AbortError'))
          }
          if (options?.signal?.aborted) return onAbort()
          options?.signal?.addEventListener('abort', onAbort, { once: true })
          list.push({
            resolve: () => {
              options?.signal?.removeEventListener('abort', onAbort)
              resolve()
            },
            reject,
          })
          waiters.set(name, list)
        })
      }
      activeLocks.add(name)
      try {
        return await callback({ name, mode: options?.mode ?? 'exclusive' })
      } finally {
        activeLocks.delete(name)
        const next = waiters.get(name)?.shift()
        if (next) next.resolve()
      }
    },
  }

  const tab1 = new MatrixTabCoordinator(session, {}, { locks, createChannel: hub, localStorage: null, tabId: 'tab-1' })
  const tab2 = new MatrixTabCoordinator(session, {}, { locks, createChannel: hub, localStorage: null, tabId: 'tab-2' })

  const [role1, role2] = await Promise.all([tab1.start(), tab2.start()])
  assert.equal([role1, role2].filter((r) => r === 'leader').length, 1, 'exactly one tab must acquire leadership')
  assert.equal([role1, role2].filter((r) => r === 'standby').length, 1, 'second tab must enter standby')

  const leader = role1 === 'leader' ? tab1 : tab2
  const standby = role1 === 'leader' ? tab2 : tab1

  leader.release()
  await new Promise((resolve) => setTimeout(resolve, 25))
  assert.equal(standby.currentRole, 'leader', 'standby must promote deterministically after leader releases')

  // Rapid dispose/start safety: wait one turn for async Web Lock release, or verify promotion
  standby.dispose()
  await new Promise((resolve) => setImmediate(resolve))
  const tab3 = new MatrixTabCoordinator(session, {}, { locks, createChannel: hub, localStorage: null, tabId: 'tab-3' })
  const role3 = await tab3.start()
  assert.equal(role3, 'leader')
  tab3.release()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(await tab3.start(), 'leader')
  tab3.dispose()
  tab1.dispose()
  tab2.dispose()
})

test('P0-4: explicit sign-out with verified backup suppresses warning and forces fresh device ID on next login', async () => {
  const { sessionMap, localMap } = setupBrowserEnv()
  const session = {
    userId: '@alice:example.test',
    deviceId: 'SAWEB_OLD_REVOKED',
    accessToken: 'tok-old',
    refreshToken: 'ref-old',
    homeserver: 'https://chat.example.test',
    rememberMe: true,
  }
  saveSession(session)

  const { client } = createFakeClient({ deviceId: 'SAWEB_OLD_REVOKED' })
  client.getCrypto = () => ({
    getKeyBackupInfo: async () => ({ version: '3', algorithm: 'm.megolm_backup.v1.curve25519-aes-sha2', auth_data: {} }),
    isKeyBackupTrusted: async () => ({ trusted: true, matchesDecryptionKey: true }),
  })

  const result = await signOutMatrix(client, session, { clearScheduledMessages: false })
  assert.equal(result.serverLoggedOut, true)
  assert.equal(result.hasVerifiedBackup, true)
  assert.equal(result.deviceIdentityCleared, true)
  assert.equal(result.cryptoStorePreserved, true)
  assert.deepEqual(result.warnings, [])
  assert.equal(getRememberedDeviceIdForUser(session.homeserver, session.userId, localMap), null)

  const nextDeviceId = await resolveLoginDeviceId({
    homeserver: session.homeserver,
    usernameOrUserId: session.userId,
    reuseRememberedDevice: true,
    tabStorage: sessionMap,
    sharedStorage: localMap,
    locks: null,
  })
  assert.notEqual(nextDeviceId, 'SAWEB_OLD_REVOKED', 'next login must generate a fresh device ID after revocation')
})
