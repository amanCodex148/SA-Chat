import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import {
  formatMatrixAuthError,
  getSavedSession,
  signInMatrix,
  validateMatrixLoginInput,
} from '../src/matrixChat.ts'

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

test('validateMatrixLoginInput accepts valid username and full Matrix user IDs', () => {
  assert.deepEqual(validateMatrixLoginInput('  alice  ', 'secret123'), {
    username: 'alice',
    password: 'secret123',
  })
  assert.deepEqual(validateMatrixLoginInput(' @alice:chat.example.com ', 'p'), {
    username: '@alice:chat.example.com',
    password: 'p',
  })
  assert.deepEqual(validateMatrixLoginInput('@alice:localhost:8448', 'p'), {
    username: '@alice:localhost:8448',
    password: 'p',
  })
})

test('validateMatrixLoginInput rejects empty username, empty password, and malformed Matrix IDs', () => {
  assert.throws(() => validateMatrixLoginInput('', 'secret'), /Enter your username or Matrix ID/)
  assert.throws(() => validateMatrixLoginInput('   ', 'secret'), /Enter your username or Matrix ID/)
  assert.throws(() => validateMatrixLoginInput('alice', ''), /Enter your password/)

  for (const badId of ['@', '@alice', '@:localhost', '@alice:', '@alice:bad host', 'alice:localhost', 'alice smith']) {
    assert.throws(() => validateMatrixLoginInput(badId, 'secret'), /valid (Matrix ID|username)/i)
  }
})

test('formatMatrixAuthError maps Matrix and transport errors without leaking URLs or raw server strings', () => {
  assert.equal(
    formatMatrixAuthError({
      name: 'MatrixError',
      errcode: 'M_FORBIDDEN',
      httpStatus: 403,
      message: 'MatrixError: [403] Invalid username or password (https://internal.example/_matrix/client/v3/login)',
    }),
    'Incorrect username or password.',
  )
  assert.equal(
    formatMatrixAuthError({ errcode: 'M_LIMIT_EXCEEDED', httpStatus: 429, message: 'Too Many Requests' }),
    'Too many sign-in attempts. Please wait a moment and try again.',
  )
  assert.equal(
    formatMatrixAuthError({ errcode: 'M_USER_DEACTIVATED', httpStatus: 403, message: 'Deactivated' }),
    'This account has been deactivated.',
  )
  assert.equal(
    formatMatrixAuthError({ httpStatus: 503, message: 'MatrixError: [503] Service Unavailable (https://internal/_matrix/client/v3/login)' }),
    'The Matrix homeserver is currently unavailable. Please try again.',
  )
  assert.equal(
    formatMatrixAuthError({ name: 'ConnectionError', message: 'Failed to fetch https://internal/_matrix/client/v3/login' }),
    'Cannot reach the Matrix homeserver. Check your connection and try again.',
  )
})

test('signInMatrix validates input before network, does not persist password, and leaves no partial session on failure', async () => {
  const env = setupBrowserGlobals()
  try {
    let loginCalled = false
    await assert.rejects(
      () => signInMatrix('@invalid_no_domain', 'SecretPass!2026', {
        createClientFn: () => ({
          async loginRequest() {
            loginCalled = true
            throw new Error('should not be called')
          },
        }),
      }),
      /valid Matrix ID/i,
    )
    assert.equal(loginCalled, false)
    assert.equal(getSavedSession(), null)

    await assert.rejects(
      () => signInMatrix('alice', 'WrongPass!2026', {
        createClientFn: () => ({
          async loginRequest() {
            const err = new Error('MatrixError: [403] Invalid username or password (https://chat.example.test/_matrix/client/v3/login)')
            err.errcode = 'M_FORBIDDEN'
            err.httpStatus = 403
            throw err
          },
        }),
      }),
      { message: /^Incorrect username or password\.$/ },
    )
    assert.equal(getSavedSession(), null)
    assert.equal(env.local.entries().length, 0)
    assert.equal(env.session.entries().some(([, v]) => v.includes('WrongPass!2026')), false)

    const session = await signInMatrix('alice', 'CorrectPass!2026', {
      rememberMe: false,
      createClientFn: () => ({
        async loginRequest(payload) {
          assert.equal(payload.type, 'm.login.password')
          assert.deepEqual(payload.identifier, { type: 'm.id.user', user: 'alice' })
          assert.equal(payload.password, 'CorrectPass!2026')
          assert.equal(payload.refresh_token, true)
          return {
            user_id: '@alice:chat.example.test',
            access_token: 'syt_test_access',
            refresh_token: 'syr_test_refresh',
            device_id: payload.device_id,
            expires_in_ms: 300_000,
          }
        },
      }),
    })
    assert.equal(session.userId, '@alice:chat.example.test')
    assert.equal(env.local.entries().some(([, v]) => v.includes('CorrectPass!2026')), false)
    assert.equal(env.session.entries().some(([, v]) => v.includes('CorrectPass!2026')), false)
    assert.equal(getSavedSession()?.userId, '@alice:chat.example.test')
  } finally {
    env.restore()
  }
})

test('AuthScreen includes password visibility toggle and duplicate-submit guard', () => {
  const appSource = fs.readFileSync(path.resolve('src/App.tsx'), 'utf8')
  assert.match(appSource, /authSubmittingRef/)
  assert.match(appSource, /if \(authSubmittingRef\.current\) return/)
  assert.match(appSource, /aria-label=\{showPassword \? 'Hide password' : 'Show password'\}/)
  assert.match(appSource, /aria-pressed=\{showPassword\}/)
})

const stagingUrl = process.env.SA_CHAT_STAGING_URL
if (stagingUrl) {
  test('integration: Matrix password sign-in against live staging homeserver', async () => {
    const res = await fetch(`${stagingUrl}/_matrix/client/v3/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        type: 'm.login.password',
        identifier: { type: 'm.id.user', user: 'qa_f01_basic' },
        password: 'QaTestPass!2026',
        initial_device_display_name: 'SA Chat Integration Test',
        refresh_token: true,
      }),
    })
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.equal(body.user_id, '@qa_f01_basic:localhost')
    assert.ok(body.access_token)
    assert.ok(body.device_id)

    // Clean up test device session via /logout
    const logoutRes = await fetch(`${stagingUrl}/_matrix/client/v3/logout`, {
      method: 'POST',
      headers: { authorization: `Bearer ${body.access_token}` },
    })
    assert.equal(logoutRes.status, 200)
  })
}
