import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import {
  createPwaUpdateController,
  PWA_ACTIVATE_UPDATE_MESSAGE,
} from '../src/pwaUpdate.ts'

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function createEventTarget() {
  const map = new Map()
  return {
    addEventListener(type, fn) {
      if (!map.has(type)) map.set(type, new Set())
      map.get(type).add(fn)
    },
    removeEventListener(type, fn) {
      map.get(type)?.delete(fn)
    },
    dispatch(type, event = {}) {
      for (const fn of [...(map.get(type) ?? [])]) fn(event)
    },
    listenerCount(type) {
      return map.get(type)?.size ?? 0
    },
  }
}

function createWorker(initialState = 'installing') {
  const et = createEventTarget()
  const posted = []
  return {
    state: initialState,
    posted,
    postMessage(msg) { posted.push(msg) },
    addEventListener: et.addEventListener,
    removeEventListener: et.removeEventListener,
    setState(next) {
      this.state = next
      et.dispatch('statechange')
    },
    listenerCount: et.listenerCount,
  }
}

function createHarness({ hasController = true, waiting = null, activationTimeoutMs = 200 } = {}) {
  const regEt = createEventTarget()
  const swEt = createEventTarget()
  const winEt = createEventTarget()
  const docEt = createEventTarget()
  let updateCalls = 0
  let reloadCalls = 0
  const registration = {
    waiting,
    installing: null,
    active: hasController ? createWorker('activated') : null,
    update: async () => { updateCalls += 1 },
    addEventListener: regEt.addEventListener,
    removeEventListener: regEt.removeEventListener,
  }
  const serviceWorker = {
    controller: hasController ? registration.active : null,
    addEventListener: swEt.addEventListener,
    removeEventListener: swEt.removeEventListener,
  }
  const doc = {
    visibilityState: 'hidden',
    addEventListener: docEt.addEventListener,
    removeEventListener: docEt.removeEventListener,
  }
  const controller = createPwaUpdateController({
    registration,
    serviceWorker,
    window: winEt,
    document: doc,
    reload: () => { reloadCalls += 1 },
    activationTimeoutMs,
  })
  return {
    controller,
    registration,
    serviceWorker,
    regEt,
    swEt,
    winEt,
    docEt,
    doc,
    getUpdateCalls: () => updateCalls,
    getReloadCalls: () => reloadCalls,
  }
}

test('PWA-04: initial installation (no controller) never shows update prompt or reloads', () => {
  const h = createHarness({ hasController: false })
  assert.equal(h.controller.getState().status, 'idle')

  const installing = createWorker('installing')
  h.registration.installing = installing
  h.regEt.dispatch('updatefound')
  installing.setState('installed')

  assert.equal(h.controller.getState().status, 'idle')
  assert.equal(h.controller.getState().hasWaitingWorker, false)

  // First SW claiming control must NOT trigger reload
  h.serviceWorker.controller = installing
  h.swEt.dispatch('controllerchange')
  assert.equal(h.getReloadCalls(), 0)
  h.controller.dispose()
})

test('PWA-04: detects existing waiting worker and updatefound -> installed transition without duplicates', async () => {
  const existingWaiting = createWorker('installed')
  const h1 = createHarness({ hasController: true, waiting: existingWaiting })
  assert.equal(h1.controller.getState().status, 'update_available')
  assert.equal(h1.controller.getState().hasWaitingWorker, true)
  h1.controller.dispose()

  const h2 = createHarness({ hasController: true })
  const seen = []
  h2.controller.subscribe((s) => seen.push(s.status))

  const nextWorker = createWorker('installing')
  h2.registration.installing = nextWorker
  h2.regEt.dispatch('updatefound')
  nextWorker.setState('installed')
  h2.registration.waiting = nextWorker
  await h2.controller.checkForUpdate()

  assert.equal(h2.controller.getState().status, 'update_available')
  assert.equal(seen.filter((s) => s === 'update_available').length, 1, 'Duplicate update prompts must be suppressed')

  // Visibility and online trigger restrained update check
  h2.doc.visibilityState = 'visible'
  const beforeCalls = h2.getUpdateCalls()
  h2.docEt.dispatch('visibilitychange')
  h2.winEt.dispatch('online')
  await new Promise((r) => setTimeout(r, 20))
  assert.ok(h2.getUpdateCalls() > beforeCalls)
  h2.controller.dispose()
  assert.equal(h2.regEt.listenerCount('updatefound'), 0)
  assert.equal(h2.swEt.listenerCount('controllerchange'), 0)
  assert.equal(h2.docEt.listenerCount('visibilitychange'), 0)
  assert.equal(h2.winEt.listenerCount('online'), 0)
})

test('PWA-04: Later dismissal keeps waiting worker untouched; Update now activates and reloads exactly once', () => {
  const waiting = createWorker('installed')
  const h = createHarness({ hasController: true, waiting })

  h.controller.dismissUpdate()
  assert.equal(h.controller.getState().status, 'dismissed')
  assert.equal(waiting.posted.length, 0)
  assert.equal(h.getReloadCalls(), 0)

  // Explicit activation sends SA_CHAT_ACTIVATE_UPDATE and blocks duplicates
  assert.equal(h.controller.activateUpdate(), true)
  assert.equal(h.controller.activateUpdate(), false)
  assert.equal(h.controller.getState().status, 'updating')
  assert.deepEqual(waiting.posted, [{ type: PWA_ACTIVATE_UPDATE_MESSAGE }])

  // controllerchange reloads exactly once
  h.swEt.dispatch('controllerchange')
  h.swEt.dispatch('controllerchange')
  assert.equal(h.getReloadCalls(), 1)
  h.controller.dispose()
})

test('PWA-04: activation timeout reports recoverable error without force reloading, and retry works', async () => {
  const waiting = createWorker('installed')
  const h = createHarness({ hasController: true, waiting, activationTimeoutMs: 40 })
  assert.equal(h.controller.activateUpdate(), true)
  await new Promise((r) => setTimeout(r, 80))

  assert.equal(h.controller.getState().status, 'error')
  assert.equal(h.getReloadCalls(), 0, 'Must never auto-reload on activation timeout')
  assert.equal(h.controller.retryUpdate(), true)
  assert.equal(waiting.posted.length, 2)
  h.swEt.dispatch('controllerchange')
  assert.equal(h.getReloadCalls(), 1)
  h.controller.dispose()
})

test('PWA-04: public/sw.js skips waiting ONLY on same-origin window SA_CHAT_ACTIVATE_UPDATE and keeps no fetch handler', () => {
  const swSource = fs.readFileSync(path.join(rootDir, 'public/sw.js'), 'utf8')
  const listeners = new Map()
  let skipWaitingCalls = 0
  const replies = []

  const sandbox = {
    console,
    URL,
    Response,
    Headers,
    Set,
    Array,
    Object,
    Promise,
    JSON,
    Map,
    encodeURIComponent,
    setTimeout,
    clearTimeout,
    caches: { open: async () => ({ match: async () => null, put: async () => {} }), keys: async () => [], delete: async () => true },
    self: {
      location: { origin: 'https://sachat.me' },
      addEventListener: (type, fn) => listeners.set(type, fn),
      skipWaiting: () => { skipWaitingCalls += 1 },
      clients: { claim: async () => {}, matchAll: async () => [], openWindow: async () => null },
      registration: { showNotification: async () => {} },
    },
  }
  sandbox.self.self = sandbox.self
  vm.runInNewContext(swSource, sandbox)

  // Install must NOT call skipWaiting automatically
  listeners.get('install')({})
  assert.equal(skipWaitingCalls, 0)

  // No fetch handler introduced
  assert.equal(listeners.has('fetch'), false)
  assert.equal(listeners.has('push'), true)
  assert.equal(listeners.has('notificationclick'), true)

  const sendMsg = (data, source) => {
    listeners.get('message')({
      data,
      source,
      waitUntil: () => {},
      ports: [{ postMessage: (p) => replies.push(p) }],
    })
  }

  // Unrelated / legacy / cross-origin messages must NOT trigger skipWaiting
  sendMsg({ type: 'SA_CHAT_SKIP_WAITING' }, { type: 'window', url: 'https://sachat.me/' })
  sendMsg({ type: 'SA_CHAT_SYNC_PREFS', prefs: {} }, { type: 'window', url: 'https://sachat.me/' })
  sendMsg({ type: 'SA_CHAT_ACTIVATE_UPDATE' }, { type: 'window', url: 'https://evil.example/' })
  sendMsg({ type: 'SA_CHAT_ACTIVATE_UPDATE' }, { type: 'worker', url: 'https://sachat.me/sw.js' })
  sendMsg({ type: 'SA_CHAT_ACTIVATE_UPDATE' }, null)
  assert.equal(skipWaitingCalls, 0)

  // Authorized same-origin window message DOES trigger skipWaiting
  sendMsg({ type: 'SA_CHAT_ACTIVATE_UPDATE' }, { type: 'window', url: 'https://sachat.me/' })
  assert.equal(skipWaitingCalls, 1)
  assert.equal(replies.at(-1)?.ok, true)
})
