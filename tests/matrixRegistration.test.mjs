import assert from 'node:assert/strict'
import test from 'node:test'
import * as sdk from 'matrix-js-sdk'
import {
  formatMatrixRegistrationError,
  getSavedSession,
  registerMatrix,
  validateMatrixRegistrationInput,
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

test('validateMatrixRegistrationInput accepts valid registration fields and trims display name, username, and token', () => {
  const result = validateMatrixRegistrationInput('  alice_01  ', 'ValidPass!2026', '  Alice Morgan  ', '  INVITE_123  ')
  assert.deepEqual(result, {
    username: 'alice_01',
    password: 'ValidPass!2026',
    displayName: 'Alice Morgan',
    registrationToken: 'INVITE_123',
  })
})

test('validateMatrixRegistrationInput rejects invalid display names, usernames, short passwords, and missing tokens', () => {
  assert.throws(() => validateMatrixRegistrationInput('alice', 'ValidPass!2026', '   ', 'TOK'), /display name/i)
  assert.throws(() => validateMatrixRegistrationInput('alice', 'ValidPass!2026', 'a'.repeat(81), 'TOK'), /display name/i)
  assert.throws(() => validateMatrixRegistrationInput('   ', 'ValidPass!2026', 'Alice', 'TOK'), /Enter a username/i)
  for (const badUser of ['@alice:localhost', 'Alice', 'alice smith', 'alice:localhost']) {
    assert.throws(() => validateMatrixRegistrationInput(badUser, 'ValidPass!2026', 'Alice', 'TOK'), /lowercase letters/i)
  }
  assert.throws(() => validateMatrixRegistrationInput('alice', 'Short123', 'Alice', 'TOK'), /at least 12 characters/i)
  assert.throws(() => validateMatrixRegistrationInput('alice', 'a'.repeat(129), 'Alice', 'TOK'), /128 characters or fewer/i)
  assert.throws(() => validateMatrixRegistrationInput('alice', 'ValidPass!2026', 'Alice', '   '), /invitation token/i)
})

test('formatMatrixRegistrationError sanitizes Matrix and transport errors without leaking URLs', () => {
  assert.equal(
    formatMatrixRegistrationError({
      errcode: 'M_USER_IN_USE',
      httpStatus: 400,
      message: 'MatrixError: [400] User ID already taken. (https://internal/_matrix/client/v3/register)',
    }),
    'That username is already taken. Choose another username or sign in.',
  )
  assert.equal(
    formatMatrixRegistrationError({
      errcode: 'M_INVALID_USERNAME',
      httpStatus: 400,
      message: 'MatrixError: [400] User ID can only contain... (https://internal/_matrix/client/v3/register)',
    }),
    "Username can only use lowercase letters, numbers, and '._=-/+' characters.",
  )
  assert.equal(
    formatMatrixRegistrationError({ errcode: 'M_UNAUTHORIZED', httpStatus: 401, message: 'Invalid registration token' }),
    'The invitation token is invalid or expired.',
  )
  assert.equal(
    formatMatrixRegistrationError({ errcode: 'M_LIMIT_EXCEEDED', httpStatus: 429, message: 'Too Many Requests' }),
    'Too many registration attempts. Please wait a moment and try again.',
  )
  assert.equal(
    formatMatrixRegistrationError({ httpStatus: 503, message: 'MatrixError: [503] Unavailable' }),
    'The Matrix homeserver is currently unavailable. Please try again.',
  )
  assert.equal(
    formatMatrixRegistrationError({ name: 'ConnectionError', message: 'Failed to fetch https://internal/_matrix/client/v3/register' }),
    'Cannot reach the Matrix homeserver. Check your connection and try again.',
  )
})

test('registerMatrix validates before network, completes UIA token flow, never stores password, and tolerates setDisplayName failure', async () => {
  const env = setupBrowserGlobals()
  try {
    let registerCalls = 0
    await assert.rejects(
      () => registerMatrix('@bad:user', 'ValidPass!2026', 'Alice', 'TOK', {
        createClientFn: () => ({
          async registerRequest() {
            registerCalls += 1
            return {}
          },
        }),
      }),
      /lowercase letters/i,
    )
    assert.equal(registerCalls, 0)
    assert.equal(getSavedSession(), null)

    const session = await registerMatrix('alice_reg', 'ValidPass!2026', 'Alice Reg', 'TOK_VALID', {
      rememberMe: false,
      createClientFn: (opts) => {
        if (opts.accessToken) {
          return {
            async setDisplayName() {
              throw new Error('transient display name error')
            },
            stopClient() {},
            removeAllListeners() {},
          }
        }
        return {
          generateClientSecret() {
            return 'test-client-secret'
          },
          async registerRequest(body) {
            if (!body.auth) {
              throw new sdk.MatrixError(
                {
                  session: 'uia-session-1',
                  flows: [{ stages: ['m.login.registration_token'] }],
                  params: {},
                },
                401,
              )
            }
            assert.equal(body.auth.type, 'm.login.registration_token')
            assert.equal(body.auth.token, 'TOK_VALID')
            return {
              user_id: '@alice_reg:chat.example.test',
              access_token: 'syt_reg_access',
              refresh_token: 'syr_reg_refresh',
              device_id: body.device_id,
              expires_in_ms: 300_000,
            }
          },
        }
      },
    })

    assert.equal(session.userId, '@alice_reg:chat.example.test')
    assert.equal(getSavedSession()?.userId, '@alice_reg:chat.example.test')
    assert.equal(env.local.entries().some(([, v]) => v.includes('ValidPass!2026')), false)
    assert.equal(env.session.entries().some(([, v]) => v.includes('ValidPass!2026')), false)
  } finally {
    env.restore()
  }
})

test('registerMatrix leaves no partial session on homeserver error or incomplete payload', async () => {
  const env = setupBrowserGlobals()
  try {
    await assert.rejects(
      () => registerMatrix('taken_user', 'ValidPass!2026', 'Taken', 'TOK_VALID', {
        createClientFn: () => ({
          generateClientSecret() {
            return 'test-client-secret'
          },
          async registerRequest() {
            const err = new Error('MatrixError: [400] User ID already taken.')
            err.errcode = 'M_USER_IN_USE'
            err.httpStatus = 400
            throw err
          },
        }),
      }),
      { message: 'That username is already taken. Choose another username or sign in.' },
    )
    assert.equal(getSavedSession(), null)

    await assert.rejects(
      () => registerMatrix('incomplete_user', 'ValidPass!2026', 'Incomplete', 'TOK_VALID', {
        createClientFn: () => ({
          generateClientSecret() {
            return 'test-client-secret'
          },
          async registerRequest() {
            return { user_id: '@incomplete_user:chat.example.test' }
          },
        }),
      }),
      /usable device session/i,
    )
    assert.equal(getSavedSession(), null)
  } finally {
    env.restore()
  }
})

const stagingUrl = process.env.SA_CHAT_STAGING_URL
if (stagingUrl) {
  test('integration: staging Synapse enforces registration_requires_token and rejects invalid/expired/duplicate registration', async () => {
    const openRes = await fetch(`${stagingUrl}/_matrix/client/v3/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        username: 'qa_f02_open_attempt',
        password: 'ValidRegPass!2026',
      }),
    })
    assert.equal(openRes.status, 401)
    const openBody = await openRes.json()
    const stages = openBody.flows?.flatMap((f) => f.stages) ?? []
    assert.ok(stages.includes('m.login.registration_token'))
    assert.equal(
      openBody.flows.every((f) => f.stages.includes('m.login.registration_token') || f.stages.includes('org.matrix.msc3231.login.registration_token')),
      true,
    )

    const badTokRes = await fetch(`${stagingUrl}/_matrix/client/v3/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        username: 'qa_f02_badtok_api',
        password: 'ValidRegPass!2026',
        auth: {
          type: 'm.login.registration_token',
          token: 'INVALID_TOKEN_999',
          session: openBody.session,
        },
      }),
    })
    assert.equal(badTokRes.status, 401)

    const dupRes = await fetch(`${stagingUrl}/_matrix/client/v3/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        username: 'qa_f01_basic',
        password: 'ValidRegPass!2026',
      }),
    })
    assert.equal(dupRes.status, 400)
    const dupBody = await dupRes.json()
    assert.equal(dupBody.errcode, 'M_USER_IN_USE')
  })
}
