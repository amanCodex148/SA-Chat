import assert from 'node:assert/strict'
import test from 'node:test'
import {
  clearSavedSession,
  connectMatrix,
  getCryptoDatabasePrefix,
  getSavedSession,
  isSessionExpiredError,
  saveSession,
  SessionExpiredError,
  signInMatrix,
} from '../src/matrixChat.ts'
import {
  loadInitialSession,
  loadPersistentRememberedSession,
  REMEMBERED_DEVICES_STORAGE_KEY,
  REMEMBERED_SESSION_MAX_LIFETIME_MS,
  REMEMBERED_SESSION_STORAGE_KEY,
  SESSION_STORAGE_KEY,
} from '../src/tabCoordinator.ts'

function createMemoryStorage() {
  const store = new Map()
  return {
    getItem(key) {
      return store.has(key) ? store.get(key) : null
    },
    setItem(key, value) {
      store.set(key, String(value))
    },
    removeItem(key) {
      store.delete(key)
    },
    clear() {
      store.clear()
    },
    entries() {
      return Array.from(store.entries())
    },
  }
}

function setupBrowserGlobals() {
  const local = createMemoryStorage()
  const session = createMemoryStorage()
  const prevWindow = globalThis.window
  const prevLocal = globalThis.localStorage
  const prevSession = globalThis.sessionStorage
  globalThis.window = {
    isSecureContext: true,
    location: { origin: 'https://chat.example.test', hostname: 'chat.example.test' },
  }
  globalThis.localStorage = local
  globalThis.sessionStorage = session
  return {
    local,
    session,
    restore() {
      globalThis.window = prevWindow
      globalThis.localStorage = prevLocal
      globalThis.sessionStorage = prevSession
    },
  }
}

test('Remember Me unchecked stores session only in sessionStorage and clears on simulated browser restart', async () => {
  const env = setupBrowserGlobals()
  try {
    const signedIn = await signInMatrix('alice', 'SecretPass!2026', {
      rememberMe: false,
      createClientFn: () => ({
        async loginRequest(payload) {
          return {
            user_id: '@alice:chat.example.test',
            access_token: 'syt_session_only',
            refresh_token: 'syr_session_only',
            device_id: payload.device_id,
            expires_in_ms: 300_000,
          }
        },
      }),
    })

    assert.equal(signedIn.rememberMe, undefined)
    assert.ok(env.session.getItem(SESSION_STORAGE_KEY))
    assert.equal(env.local.getItem(REMEMBERED_SESSION_STORAGE_KEY), null)
    assert.equal(env.local.getItem(REMEMBERED_DEVICES_STORAGE_KEY), null)

    // Same-tab reload preserves sessionStorage
    assert.equal(getSavedSession()?.userId, '@alice:chat.example.test')

    // Simulated browser restart clears sessionStorage while keeping localStorage
    env.session.clear()
    assert.equal(getSavedSession(), null)
    assert.equal(loadInitialSession({ sessionStorage: env.session, localStorage: env.local }), null)
  } finally {
    env.restore()
  }
})

test('Remember Me checked persists 30-day session, reuses device ID across simulated restart, and preserves crypto prefix', async () => {
  const env = setupBrowserGlobals()
  try {
    const first = await signInMatrix('alice', 'SecretPass!2026', {
      rememberMe: true,
      createClientFn: () => ({
        async loginRequest(payload) {
          return {
            user_id: '@alice:chat.example.test',
            access_token: 'syt_remembered_1',
            refresh_token: 'syr_remembered_1',
            device_id: payload.device_id,
            expires_in_ms: 300_000,
          }
        },
      }),
    })

    assert.equal(first.rememberMe, true)
    assert.ok(first.sessionExpiresAt)
    assert.ok(first.sessionExpiresAt - first.createdAt <= REMEMBERED_SESSION_MAX_LIFETIME_MS)
    assert.ok(env.local.getItem(REMEMBERED_SESSION_STORAGE_KEY))
    assert.ok(env.local.getItem(REMEMBERED_DEVICES_STORAGE_KEY))
    assert.equal(env.local.entries().some(([, v]) => v.includes('SecretPass!2026')), false)
    assert.equal(env.session.entries().some(([, v]) => v.includes('SecretPass!2026')), false)

    // Simulate browser process restart (sessionStorage wiped, localStorage intact)
    env.session.clear()
    const restored = getSavedSession()
    assert.ok(restored)
    assert.equal(restored.userId, '@alice:chat.example.test')
    assert.equal(restored.deviceId, first.deviceId)
    assert.equal(restored.rememberMe, true)
    assert.equal(getCryptoDatabasePrefix(restored), getCryptoDatabasePrefix(first))

    // Hydrated back into sessionStorage
    assert.ok(env.session.getItem(SESSION_STORAGE_KEY))
  } finally {
    env.restore()
  }
})

test('Corrupted sessionStorage and localStorage payloads fail closed and clean up invalid entries', () => {
  const env = setupBrowserGlobals()
  try {
    env.session.setItem(SESSION_STORAGE_KEY, '{corrupt-json')
    env.local.setItem(REMEMBERED_SESSION_STORAGE_KEY, '{corrupt-local-json')
    assert.equal(getSavedSession(), null)
    assert.equal(env.session.getItem(SESSION_STORAGE_KEY), null)
    assert.equal(env.local.getItem(REMEMBERED_SESSION_STORAGE_KEY), null)

    // Valid JSON but missing required fields fails closed
    env.session.setItem(SESSION_STORAGE_KEY, JSON.stringify({ userId: '@alice:test', accessToken: '' }))
    env.local.setItem(REMEMBERED_SESSION_STORAGE_KEY, JSON.stringify({ userId: '@alice:test', rememberMe: true }))
    assert.equal(getSavedSession(), null)
    assert.equal(env.session.getItem(SESSION_STORAGE_KEY), null)
    assert.equal(loadPersistentRememberedSession(env.local), null)
  } finally {
    env.restore()
  }
})

test('Expired or server-revoked remembered session fails closed in connectMatrix', async () => {
  const env = setupBrowserGlobals()
  try {
    const expiredSession = {
      userId: '@alice:chat.example.test',
      accessToken: 'syt_expired',
      deviceId: 'SAWEB_EXPIRED1',
      homeserver: 'https://chat.example.test',
      rememberMe: true,
      createdAt: Date.now() - REMEMBERED_SESSION_MAX_LIFETIME_MS - 10_000,
      sessionExpiresAt: Date.now() - 1_000,
    }
    await assert.rejects(
      () => connectMatrix(expiredSession),
      (err) => err instanceof SessionExpiredError,
    )

    // Revoked session (whoami returns M_UNKNOWN_TOKEN / 401 without refresh token)
    let stopped = false
    await assert.rejects(
      () => connectMatrix(
        {
          userId: '@alice:chat.example.test',
          accessToken: 'syt_revoked',
          deviceId: 'SAWEB_REVOKED1',
          homeserver: 'https://chat.example.test',
          rememberMe: true,
          sessionExpiresAt: Date.now() + 60_000,
        },
        {
          createClientFn: () => ({
            async whoami() {
              const err = new Error('Unknown token')
              err.errcode = 'M_UNKNOWN_TOKEN'
              err.httpStatus = 401
              throw err
            },
            stopClient() {
              stopped = true
            },
            removeAllListeners() {},
          }),
        },
      ),
      (err) => isSessionExpiredError(err),
    )
    assert.equal(stopped, true)

    saveSession({
      userId: '@alice:chat.example.test',
      accessToken: 'syt_temp',
      deviceId: 'SAWEB_TEMP1',
      homeserver: 'https://chat.example.test',
      rememberMe: true,
      sessionExpiresAt: Date.now() + 60_000,
    })
    clearSavedSession({ clearPersistent: true })
    assert.equal(getSavedSession(), null)
    assert.equal(env.local.getItem(REMEMBERED_SESSION_STORAGE_KEY), null)
  } finally {
    env.restore()
  }
})

const stagingUrl = process.env.SA_CHAT_STAGING_URL
if (stagingUrl) {
  test('integration: staging Synapse validates restored session, rotates refresh token, and rejects revoked token', async () => {
    const loginRes = await fetch(`${stagingUrl}/_matrix/client/v3/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        type: 'm.login.password',
        identifier: { type: 'm.id.user', user: 'qa_f01_basic' },
        password: 'QaTestPass!2026',
        initial_device_display_name: 'SA Chat Remember Me Test',
        refresh_token: true,
      }),
    })
    assert.equal(loginRes.status, 200)
    const loginData = await loginRes.json()
    assert.ok(loginData.access_token)
    assert.ok(loginData.refresh_token)

    // 1. Validate restored session with /account/whoami
    const whoamiRes = await fetch(`${stagingUrl}/_matrix/client/v3/account/whoami`, {
      headers: { authorization: `Bearer ${loginData.access_token}` },
    })
    assert.equal(whoamiRes.status, 200)
    const whoamiData = await whoamiRes.json()
    assert.equal(whoamiData.user_id, '@qa_f01_basic:localhost')
    assert.equal(whoamiData.device_id, loginData.device_id)

    // 2. Refresh-token rotation
    const refreshRes = await fetch(`${stagingUrl}/_matrix/client/v3/refresh`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ refresh_token: loginData.refresh_token }),
    })
    assert.equal(refreshRes.status, 200)
    const refreshData = await refreshRes.json()
    assert.ok(refreshData.access_token)
    assert.ok(refreshData.refresh_token)
    assert.notEqual(refreshData.access_token, loginData.access_token)

    // 3. Logout revokes session and /account/whoami fails closed (401 M_UNKNOWN_TOKEN)
    const logoutRes = await fetch(`${stagingUrl}/_matrix/client/v3/logout`, {
      method: 'POST',
      headers: { authorization: `Bearer ${refreshData.access_token}` },
    })
    assert.equal(logoutRes.status, 200)

    const postLogoutWhoami = await fetch(`${stagingUrl}/_matrix/client/v3/account/whoami`, {
      headers: { authorization: `Bearer ${refreshData.access_token}` },
    })
    assert.equal(postLogoutWhoami.status, 401)
    const postLogoutErr = await postLogoutWhoami.json()
    assert.equal(postLogoutErr.errcode, 'M_UNKNOWN_TOKEN')
  })
}
