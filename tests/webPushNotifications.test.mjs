import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import {
  buildNotificationTag,
  dispatchOsNotification,
  isRoomActivelyFocused,
} from '../src/matrixNotifications.ts'
import {
  awaitServiceWorkerRegistration,
  buildMatrixPusherRequest,
  DEFAULT_INTERNAL_SYGNAL_URL,
  DEFAULT_PUSH_APP_ID,
  deviceProfileTag,
  formatServiceWorkerError,
  loadPushGatewayConfig,
  loadStoredWebPushMeta,
  pusherBelongsToDevice,
  registerDeviceWebPush,
  uint8ArrayToUrlBase64,
  unregisterDeviceWebPush,
  unregisterPushersForRevokedDevice,
  urlBase64ToUint8Array,
  validatePushEndpointUrl,
  validatePushGatewayUrl,
} from '../src/webPush.ts'

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function createMemoryStorage() {
  const map = new Map()
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => { map.set(k, String(v)) },
    removeItem: (k) => { map.delete(k) },
  }
}

test('isRoomActivelyFocused only suppresses when the target room is visible and focused', () => {
  assert.equal(
    isRoomActivelyFocused({ activeRoomId: '!r1:test', targetRoomId: '!r1:test', visibilityState: 'visible', hasFocus: true }),
    true,
  )
  assert.equal(
    isRoomActivelyFocused({ activeRoomId: '', targetRoomId: '!r1:test', visibilityState: 'visible', hasFocus: true }),
    false,
  )
  assert.equal(
    isRoomActivelyFocused({ activeRoomId: '!r2:test', targetRoomId: '!r1:test', visibilityState: 'visible', hasFocus: true }),
    false,
  )
  assert.equal(
    isRoomActivelyFocused({ activeRoomId: '!r1:test', targetRoomId: '!r1:test', visibilityState: 'hidden', hasFocus: false }),
    false,
  )
  assert.equal(
    isRoomActivelyFocused({ activeRoomId: '!r1:test', targetRoomId: '!r1:test', visibilityState: 'visible', hasFocus: false }),
    false,
  )
})

test('dispatchOsNotification uses ServiceWorkerRegistration.showNotification, builds dedupe tags, and falls back to Notification API', async () => {
  const swShown = []
  const swResult = await dispatchOsNotification(
    {
      title: 'Alice',
      body: 'New encrypted message from Alice',
      roomId: '!room1:test',
      eventId: '$ev1',
    },
    {
      permission: 'granted',
      serviceWorkerRegistration: {
        active: null,
        showNotification: async (title, options) => {
          swShown.push({ title, options })
        },
      },
    },
  )
  assert.equal(swResult.shown, true)
  assert.equal(swResult.channel, 'service-worker')
  assert.equal(swShown[0].options.tag, buildNotificationTag('!room1:test', '$ev1'))
  assert.deepEqual(swShown[0].options.data, { roomId: '!room1:test', eventId: '$ev1', kind: 'message' })

  const openedRooms = []
  const directShown = []
  const directRes = await dispatchOsNotification(
    { title: 'Bob', body: 'New encrypted message from Bob', roomId: '!room2:test', eventId: '$ev2' },
    {
      permission: 'granted',
      serviceWorkerRegistration: null,
      createDirectNotification: (title, opts) => {
        const instance = { onclick: null, closeCalled: false, close: () => { instance.closeCalled = true } }
        directShown.push({ title, opts, instance })
        return instance
      },
      onFocusAndOpenRoom: (roomId) => openedRooms.push(roomId),
    },
  )
  assert.equal(directRes.shown, true)
  assert.equal(directRes.channel, 'notification-api')
  directShown[0].instance.onclick(new Event('click'))
  assert.deepEqual(openedRooms, ['!room2:test'])
  assert.equal(directShown[0].instance.closeCalled, true)

  const blockedRes = await dispatchOsNotification(
    { title: 'Alice', body: 'blocked', roomId: '!room1:test', eventId: '$ev3' },
    { permission: 'denied' },
  )
  assert.equal(blockedRes.shown, false)
})

test('validatePushEndpointUrl and validatePushGatewayUrl prevent SSRF and invalid endpoints', () => {
  assert.equal(
    validatePushEndpointUrl('https://fcm.googleapis.com/fcm/send/token123').hostname,
    'fcm.googleapis.com',
  )
  assert.equal(
    validatePushEndpointUrl('https://wns2-bl2p.notify.windows.com/w/?token=abc').hostname,
    'wns2-bl2p.notify.windows.com',
  )

  for (const badEndpoint of [
    'http://fcm.googleapis.com/fcm/send/1',
    'https://localhost/push',
    'https://127.0.0.1/push',
    'https://169.254.169.254/latest/meta-data',
    'https://10.0.0.5/push',
    'https://user:pass@fcm.googleapis.com/fcm/send/1',
    'https://evil.example.com/push',
    'https://fcm.googleapis.com:8443/fcm/send/1',
  ]) {
    assert.throws(() => validatePushEndpointUrl(badEndpoint))
  }

  assert.equal(validatePushGatewayUrl(DEFAULT_INTERNAL_SYGNAL_URL).hostname, 'sygnal')
  assert.equal(validatePushGatewayUrl('https://push.chat.example.com/_matrix/push/v1/notify').hostname, 'push.chat.example.com')

  for (const badGateway of [
    'http://127.0.0.1:5000/_matrix/push/v1/notify',
    'https://push.chat.example.com/wrong-path',
    'http://evil.example.com/_matrix/push/v1/notify',
    'https://localhost/_matrix/push/v1/notify',
  ]) {
    assert.throws(() => validatePushGatewayUrl(badGateway))
  }
})

test('webPush manages multi-device Matrix pushers, E2EE event_id_only payloads, and device-scoped cleanup', async () => {
  const storage = createMemoryStorage()
  const keyBytes = new Uint8Array(65)
  keyBytes[0] = 4
  for (let i = 1; i < keyBytes.length; i += 1) keyBytes[i] = i
  const vapidPublicKey = uint8ArrayToUrlBase64(keyBytes)
  assert.deepEqual(Array.from(urlBase64ToUint8Array(vapidPublicKey)), Array.from(keyBytes))

  const pushersOnServer = []
  const fakeClient = {
    getPushers: async () => ({ pushers: [...pushersOnServer] }),
    setPusher: async (req) => {
      const idx = pushersOnServer.findIndex((p) => p.app_id === req.app_id && p.pushkey === req.pushkey)
      const stored = { ...req, device_id: req.data.device_id }
      if (idx >= 0) pushersOnServer[idx] = stored
      else pushersOnServer.push(stored)
      return {}
    },
    removePusher: async (pushKey, appId) => {
      const idx = pushersOnServer.findIndex((p) => p.pushkey === pushKey && p.app_id === appId)
      if (idx >= 0) pushersOnServer.splice(idx, 1)
      return {}
    },
  }

  const gateway = {
    enabled: true,
    appId: DEFAULT_PUSH_APP_ID,
    vapidPublicKey,
    gatewayNotifyUrl: DEFAULT_INTERNAL_SYGNAL_URL,
    source: 'runtime-config',
  }

  const sessionA = { homeserver: 'https://hs.test', userId: '@alice:test', deviceId: 'DEV_A' }
  const sessionB = { homeserver: 'https://hs.test', userId: '@alice:test', deviceId: 'DEV_B' }

  const makeRegistration = (subKey, endpoint) => {
    let activeSub = null
    return {
      pushManager: {
        getSubscription: async () => activeSub,
        subscribe: async () => {
          activeSub = {
            options: { applicationServerKey: urlBase64ToUint8Array(vapidPublicKey) },
            toJSON: () => ({ endpoint, keys: { p256dh: subKey, auth: 'auth-secret-' + subKey } }),
            unsubscribe: async () => { activeSub = null; return true },
          }
          return activeSub
        },
      },
    }
  }

  const regA = makeRegistration('p256dh-dev-a', 'https://fcm.googleapis.com/fcm/send/dev-a')
  const regB = makeRegistration('p256dh-dev-b', 'https://updates.push.services.mozilla.com/wpush/v2/dev-b')

  const resA = await registerDeviceWebPush({
    client: fakeClient,
    session: sessionA,
    deviceDisplayName: 'Edge Desktop',
    gateway,
    registration: regA,
    storage,
    permission: 'granted',
  })
  const resB = await registerDeviceWebPush({
    client: fakeClient,
    session: sessionB,
    deviceDisplayName: 'Chrome Mobile',
    gateway,
    registration: regB,
    storage,
    permission: 'granted',
  })

  assert.equal(resA.status, 'subscribed')
  assert.equal(resB.status, 'subscribed')
  assert.equal(pushersOnServer.length, 2)
  assert.equal(pushersOnServer[0].data.format, 'event_id_only')
  assert.equal(pushersOnServer[0].data.events_only, true)
  assert.notEqual(deviceProfileTag('DEV_A'), deviceProfileTag('DEV_B'))
  assert.equal(pusherBelongsToDevice(pushersOnServer[0], 'DEV_A'), true)
  assert.equal(pusherBelongsToDevice(pushersOnServer[0], 'DEV_B'), false)
  assert.equal(loadStoredWebPushMeta(sessionA, storage)?.endpointHost, 'fcm.googleapis.com')

  // Logout / revoke Device A leaves Device B's pusher intact
  const removedCount = await unregisterDeviceWebPush({
    client: fakeClient,
    session: sessionA,
    registration: regA,
    storage,
  })
  assert.equal(removedCount, 1)
  assert.equal(pushersOnServer.length, 1)
  assert.equal(pushersOnServer[0].pushkey, 'p256dh-dev-b')
  assert.equal(loadStoredWebPushMeta(sessionA, storage), null)

  // Revoking Device B explicitly removes Device B's pusher
  const remoteRemoved = await unregisterPushersForRevokedDevice(fakeClient, 'DEV_B')
  assert.equal(remoteRemoved, 1)
  assert.equal(pushersOnServer.length, 0)
})

test('registerDeviceWebPush handles push service failure gracefully on localhost and buildMatrixPusherRequest builds valid payload', async () => {
  const req = buildMatrixPusherRequest({
    deviceId: 'DEV_X',
    deviceDisplayName: 'SA Chat Web',
    subscriptionJson: {
      endpoint: 'https://fcm.googleapis.com/fcm/send/abc',
      keys: { p256dh: 'pub-key', auth: 'auth-key' },
    },
    gatewayNotifyUrl: DEFAULT_INTERNAL_SYGNAL_URL,
  })
  assert.equal(req.kind, 'http')
  assert.equal(req.data.format, 'event_id_only')

  const failingRes = await registerDeviceWebPush({
    client: {
      setPusher: async () => ({}),
      getPushers: async () => ({ pushers: [] }),
      removePusher: async () => ({}),
    },
    session: { homeserver: 'https://localhost:9443', userId: '@u:localhost', deviceId: 'DEV_FAIL' },
    deviceDisplayName: 'Edge',
    gateway: {
      enabled: true,
      appId: DEFAULT_PUSH_APP_ID,
      vapidPublicKey: 'BDUwuihWzr2IqDYrZw8YPLdDwANNBmEHdTFcTeYRP3pfiRe4TkvidEjXU34tvb-iZ9fUYFZybSbjI_T2ChMgmRA',
      gatewayNotifyUrl: DEFAULT_INTERNAL_SYGNAL_URL,
      source: 'runtime-config',
    },
    registration: {
      pushManager: {
        getSubscription: async () => null,
        subscribe: async () => {
          throw new DOMException('Registration failed - push service error', 'AbortError')
        },
      },
    },
    permission: 'granted',
    storage: createMemoryStorage(),
  })
  assert.equal(failingRes.status, 'unavailable')
  assert.match(failingRes.detail, /public HTTPS origin/i)
})

test('loadPushGatewayConfig rejects HTML SPA fallback cleanly', async () => {
  const originalWindow = globalThis.window
  globalThis.window = {}
  try {
    const htmlCfg = await loadPushGatewayConfig({
      fetchImpl: async () => ({
        ok: true,
        headers: new Headers({ 'content-type': 'text/html' }),
        json: async () => { throw new Error('Should not parse HTML as JSON') },
      }),
      envConfig: { vapidPublicKey: '' },
    })
    assert.equal(htmlCfg.enabled, false)

    const jsonCfg = await loadPushGatewayConfig({
      fetchImpl: async () => ({
        ok: true,
        headers: new Headers({ 'content-type': 'application/json' }),
        json: async () => ({
          enabled: true,
          appId: 'chat.sa.webpush',
          vapidPublicKey: 'BDUwuihWzr2IqDYrZw8YPLdDwANNBmEHdTFcTeYRP3pfiRe4TkvidEjXU34tvb-iZ9fUYFZybSbjI_T2ChMgmRA',
          gatewayNotifyUrl: DEFAULT_INTERNAL_SYGNAL_URL,
        }),
      }),
    })
    assert.equal(jsonCfg.enabled, true)
    assert.equal(jsonCfg.source, 'runtime-config')
  } finally {
    if (originalWindow === undefined) delete globalThis.window
    else globalThis.window = originalWindow
  }
})

test('public/sw.js handles E2EE push events, muted rooms, deduplication, and notificationclick navigation', async () => {
  const swSource = fs.readFileSync(path.join(rootDir, 'public/sw.js'), 'utf8')
  const listeners = new Map()
  const shownNotifications = []
  const clientMessages = []
  const openedWindows = []
  const cacheMap = new Map()
  let windowClients = []

  class MockMessageChannel {
    constructor() {
      this.port1 = { onmessage: null, postMessage: (d) => this.port2.onmessage?.({ data: d }) }
      this.port2 = { onmessage: null, postMessage: (d) => this.port1.onmessage?.({ data: d }) }
    }
  }

  const sandbox = {
    console,
    URL,
    Response,
    Headers,
    MessageChannel: MockMessageChannel,
    Set,
    Array,
    Object,
    Promise,
    JSON,
    encodeURIComponent,
    setTimeout,
    clearTimeout,
    caches: {
      open: async () => ({
        match: async (k) => cacheMap.get(k) ?? null,
        put: async (k, res) => { cacheMap.set(k, res) },
      }),
      keys: async () => [],
      delete: async () => true,
    },
    self: {
      addEventListener: (type, fn) => listeners.set(type, fn),
      skipWaiting: () => undefined,
      clients: {
        claim: async () => undefined,
        matchAll: async () => windowClients,
        openWindow: async (url) => { openedWindows.push(url); return null },
      },
      registration: {
        showNotification: async (title, opts) => {
          shownNotifications.push({ title, opts })
        },
      },
    },
  }
  sandbox.self.self = sandbox.self
  vm.runInNewContext(swSource, sandbox)

  const dispatchSw = async (type, eventObj) => {
    let waited = null
    listeners.get(type)({
      ...eventObj,
      waitUntil: (p) => { waited = p },
    })
    if (waited) await waited
  }

  // 1. Sync muted room into SW prefs
  await dispatchSw('message', {
    data: {
      type: 'SA_CHAT_SYNC_PREFS',
      prefs: {
        userId: '@me:test',
        osEnabled: true,
        backgroundPushEnabled: true,
        showMessagePreview: false,
        mutedRoomIds: ['!muted:test'],
      },
    },
    ports: [],
  })

  // 2. Push to muted room is suppressed
  await dispatchSw('push', {
    data: {
      json: () => ({ room_id: '!muted:test', event_id: '$m1', unread: 1 }),
    },
  })
  assert.equal(shownNotifications.length, 0)

  // 3. Push with closed browser displays privacy-preserving notification without plaintext
  await dispatchSw('push', {
    data: {
      json: () => ({ room_id: '!room1:test', event_id: '$e1', unread: 2 }),
    },
  })
  assert.equal(shownNotifications.length, 1)
  assert.equal(shownNotifications[0].title, 'SA Chat')
  assert.equal(shownNotifications[0].opts.body, 'New encrypted messages (2 unread)')
  assert.equal(shownNotifications[0].opts.tag, 'sa-chat-event-$e1')

  // 4. Duplicate push for same event_id is suppressed
  await dispatchSw('push', {
    data: {
      json: () => ({ room_id: '!room1:test', event_id: '$e1', unread: 2 }),
    },
  })
  assert.equal(shownNotifications.length, 1)

  // 5. Notification click opens window when closed, or focuses & messages open window
  let closed = false
  await dispatchSw('notificationclick', {
    notification: {
      data: { roomId: '!room1:test', eventId: '$e1' },
      close: () => { closed = true },
    },
  })
  assert.equal(closed, true)
  assert.deepEqual(openedWindows, ['/?openRoom=!room1%3Atest'])

  let focused = false
  windowClients = [{
    visibilityState: 'visible',
    focus: async () => { focused = true },
    postMessage: (msg) => { clientMessages.push(msg) },
  }]
  await dispatchSw('notificationclick', {
    notification: {
      data: { roomId: '!room1:test', eventId: '$e1' },
      close: () => undefined,
    },
  })
  assert.equal(focused, true)
  assert.deepEqual({ ...clientMessages[0] }, { type: 'SA_CHAT_OPEN_CONVERSATION', roomId: '!room1:test', eventId: '$e1' })
})

test('P1-3: unregisterDeviceWebPush does not count failed removePusher calls and handles repeated cleanup safely', async () => {
  const session = { homeserver: 'https://chat.example.test', userId: '@a:test', deviceId: 'DEV1' }
  let unsubCalls = 0
  const registration = {
    pushManager: {
      getSubscription: async () => ({
        toJSON: () => ({ keys: { p256dh: 'pk-1' } }),
        unsubscribe: async () => { unsubCalls += 1; return true },
      }),
    },
  }
  const failingClient = {
    getPushers: async () => ({
      pushers: [{ app_id: 'chat.sa.web', pushkey: 'pk-1', data: { device_id: 'DEV1' } }],
    }),
    removePusher: async () => { throw new Error('network down') },
  }
  const removed = await unregisterDeviceWebPush({
    client: failingClient,
    session,
    appId: 'chat.sa.web',
    registration,
  })
  assert.equal(removed, 0, 'failed removePusher must NOT increment removed count')
  assert.equal(unsubCalls, 1)

  // Repeated cleanup with client: null stays safe and returns 0
  const second = await unregisterDeviceWebPush({
    client: null,
    session,
    appId: 'chat.sa.web',
    registration: { pushManager: { getSubscription: async () => null } },
  })
  assert.equal(second, 0)
})

test('Phase 10D.2: awaitServiceWorkerRegistration handles success, rejection, timeout, missing active worker, and error sanitization', async () => {
  // 1. Successful active registration (both cached and via ready)
  const activeReg = { active: { state: 'activated' }, pushManager: {} }
  const okCached = await awaitServiceWorkerRegistration({
    serviceWorker: { ready: new Promise(() => {}) },
    cachedRegistration: activeReg,
  })
  assert.equal(okCached.ok, true)
  assert.equal(okCached.registration, activeReg)

  const okReady = await awaitServiceWorkerRegistration({
    serviceWorker: { ready: Promise.resolve(activeReg) },
    timeoutMs: 200,
  })
  assert.equal(okReady.ok, true)
  assert.equal(okReady.registration, activeReg)

  // 2. Registration rejection (recorded error and rejected ready promise)
  const regErr = await awaitServiceWorkerRegistration({
    serviceWorker: { ready: new Promise(() => {}) },
    registrationError: 'Service Worker registration failed (SecurityError: An SSL certificate error occurred when fetching the script.).',
    timeoutMs: 50,
  })
  assert.equal(regErr.ok, false)
  assert.equal(regErr.reason, 'registration_failed')
  assert.match(regErr.detail, /SecurityError/)

  const rejectedReady = await awaitServiceWorkerRegistration({
    serviceWorker: { ready: Promise.reject(new DOMException('An SSL certificate error occurred when fetching the script.', 'SecurityError')) },
    timeoutMs: 200,
  })
  assert.equal(rejectedReady.ok, false)
  assert.equal(rejectedReady.reason, 'registration_failed')
  assert.match(rejectedReady.detail, /SecurityError/)

  // 3. Readiness timeout
  const timedOut = await awaitServiceWorkerRegistration({
    serviceWorker: { ready: new Promise(() => {}) },
    timeoutMs: 30,
  })
  assert.equal(timedOut.ok, false)
  assert.equal(timedOut.reason, 'timeout')
  assert.match(timedOut.detail, /did not become ready/i)

  // 4. Missing active worker
  const missingActive = await awaitServiceWorkerRegistration({
    serviceWorker: { ready: Promise.resolve({ active: null, pushManager: {} }) },
    timeoutMs: 200,
  })
  assert.equal(missingActive.ok, false)
  assert.equal(missingActive.reason, 'missing_active')

  // 5. Unsupported environment
  const unsupported = await awaitServiceWorkerRegistration({ serviceWorker: null })
  assert.equal(unsupported.ok, false)
  assert.equal(unsupported.reason, 'unsupported')

  // 6. Error formatting strips URL query parameters
  const formatted = formatServiceWorkerError(
    new DOMException('Fetch failed for https://localhost:9443/sw.js?token=secret123', 'SecurityError'),
  )
  assert.match(formatted, /^SecurityError:/)
  assert.doesNotMatch(formatted, /secret123/)
})

test('Phase 10D.2: registerDeviceWebPush cleans up on partial failure and handles pusher registration failure without saving meta', async () => {
  const storage = createMemoryStorage()
  const keyBytes = new Uint8Array(65)
  keyBytes[0] = 4
  for (let i = 1; i < keyBytes.length; i += 1) keyBytes[i] = i
  const vapidPublicKey = uint8ArrayToUrlBase64(keyBytes)
  const gateway = {
    enabled: true,
    appId: DEFAULT_PUSH_APP_ID,
    vapidPublicKey,
    gatewayNotifyUrl: DEFAULT_INTERNAL_SYGNAL_URL,
    source: 'runtime-config',
  }
  const session = { homeserver: 'https://hs.test', userId: '@alice:test', deviceId: 'DEV_PARTIAL' }

  // Partial failure: browser subscription returns untrusted endpoint -> must unsubscribe & never call setPusher
  let unsubCount = 0
  let setPusherCalled = false
  const badEndpointRes = await registerDeviceWebPush({
    client: {
      getPushers: async () => ({ pushers: [] }),
      setPusher: async () => { setPusherCalled = true; return {} },
      removePusher: async () => ({}),
    },
    session,
    deviceDisplayName: 'Edge',
    gateway,
    registration: {
      pushManager: {
        getSubscription: async () => null,
        subscribe: async () => ({
          options: { applicationServerKey: urlBase64ToUint8Array(vapidPublicKey) },
          toJSON: () => ({ endpoint: 'https://untrusted.example.com/push', keys: { p256dh: 'k1', auth: 'a1' } }),
          unsubscribe: async () => { unsubCount += 1; return true },
        }),
      },
    },
    storage,
    permission: 'granted',
  })
  assert.equal(badEndpointRes.status, 'error')
  assert.equal(unsubCount, 1)
  assert.equal(setPusherCalled, false)
  assert.equal(loadStoredWebPushMeta(session, storage), null)

  // Pusher registration failure -> returns error and never stores metadata
  const pusherFailRes = await registerDeviceWebPush({
    client: {
      getPushers: async () => ({ pushers: [] }),
      setPusher: async () => { throw new Error('synapse 502') },
      removePusher: async () => ({}),
    },
    session,
    deviceDisplayName: 'Edge',
    gateway,
    registration: {
      pushManager: {
        getSubscription: async () => null,
        subscribe: async () => ({
          options: { applicationServerKey: urlBase64ToUint8Array(vapidPublicKey) },
          toJSON: () => ({ endpoint: 'https://fcm.googleapis.com/fcm/send/ok', keys: { p256dh: 'k2', auth: 'a2' } }),
          unsubscribe: async () => true,
        }),
      },
    },
    storage,
    permission: 'granted',
  })
  assert.equal(pusherFailRes.status, 'error')
  assert.match(pusherFailRes.detail, /synapse 502/i)
  assert.equal(loadStoredWebPushMeta(session, storage), null)
})

test('Phase 10D.2: App.tsx guards Service Worker registration, single-flight toggle, and finally pushBusy reset', () => {
  const appSource = fs.readFileSync(path.join(rootDir, 'src/App.tsx'), 'utf8')
  const regIdx = appSource.indexOf("navigator.serviceWorker.register('/sw.js'")
  assert.ok(regIdx > -1, 'expected serviceWorker.register call')
  const regBlock = appSource.slice(regIdx, regIdx + 1200)
  assert.doesNotMatch(regBlock, /\.catch\(\(\) => undefined\)/)
  assert.match(regBlock, /formatServiceWorkerError\(error\)/)
  assert.match(regBlock, /swRegistrationErrorRef\.current = detail/)
  assert.match(appSource, /if \(pushToggleInFlightRef\.current\) return/)
  assert.match(appSource, /pushToggleInFlightRef\.current = true/)
  assert.match(appSource, /setPushBusy\(true\)[\s\S]*?await resolveActiveSwRegistration\(\)/)
  assert.match(appSource, /finally \{\s*pushToggleInFlightRef\.current = false\s*setPushBusy\(false\)\s*\}/)
})
