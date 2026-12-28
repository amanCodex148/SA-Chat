import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  createPwaInstallController,
  detectIOSPlatform,
  detectStandaloneMode,
  getInstallUiMode,
} from '../src/pwaInstall.ts'

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function createMockWindow({ standaloneMatches = false } = {}) {
  const listeners = new Map()
  const mqListeners = new Set()
  const mediaQuery = {
    matches: standaloneMatches,
    addEventListener: (type, fn) => { if (type === 'change') mqListeners.add(fn) },
    removeEventListener: (type, fn) => { if (type === 'change') mqListeners.delete(fn) },
  }
  return {
    window: {
      addEventListener: (type, fn) => {
        if (!listeners.has(type)) listeners.set(type, new Set())
        listeners.get(type).add(fn)
      },
      removeEventListener: (type, fn) => {
        listeners.get(type)?.delete(fn)
      },
      matchMedia: () => mediaQuery,
    },
    dispatch(type, event = {}) {
      for (const fn of [...(listeners.get(type) ?? [])]) {
        fn(event)
      }
    },
    setStandalone(next) {
      mediaQuery.matches = next
      for (const fn of [...mqListeners]) {
        fn({ matches: next })
      }
    },
    listenerCount(type) {
      return listeners.get(type)?.size ?? 0
    },
    mqListenerCount() {
      return mqListeners.size
    },
  }
}

test('PWA-03: beforeinstallprompt capture, preventDefault, accepted/dismissed outcomes, cleanup, and single-flight guard', async () => {
  const mock = createMockWindow({ standaloneMatches: false })
  const ctrl = createPwaInstallController({
    window: mock.window,
    navigator: { userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Edg/159.0', maxTouchPoints: 0 },
  })
  const seen = []
  ctrl.subscribe((s) => seen.push(s.installStatus))

  assert.equal(ctrl.getState().canInstall, false)
  assert.equal(getInstallUiMode(ctrl.getState()), 'unsupported')

  // Capture first prompt (dismissed)
  let prevented1 = false
  let promptCalls1 = 0
  mock.dispatch('beforeinstallprompt', {
    preventDefault: () => { prevented1 = true },
    prompt: async () => { promptCalls1 += 1 },
    userChoice: Promise.resolve({ outcome: 'dismissed' }),
  })
  assert.equal(prevented1, true)
  assert.equal(ctrl.getState().canInstall, true)
  assert.equal(getInstallUiMode(ctrl.getState()), 'prompt_available')

  const [r1, rDup] = await Promise.all([ctrl.install(), ctrl.install()])
  assert.equal(r1, 'dismissed')
  assert.equal(rDup, 'unavailable', 'Duplicate concurrent prompt call must be prevented')
  assert.equal(promptCalls1, 1)
  assert.equal(ctrl.getState().canInstall, false, 'Deferred prompt must be cleared after attempt')
  assert.equal(ctrl.getState().installStatus, 'dismissed')

  // Capture second prompt (accepted — must NOT claim installed before appinstalled)
  mock.dispatch('beforeinstallprompt', {
    preventDefault: () => {},
    prompt: async () => {},
    userChoice: Promise.resolve({ outcome: 'accepted' }),
  })
  const r2 = await ctrl.install()
  assert.equal(r2, 'accepted')
  assert.equal(ctrl.getState().isInstalled, false)
  assert.equal(ctrl.getState().installStatus, 'accepted')

  // Browser fires appinstalled -> now installed!
  mock.dispatch('appinstalled')
  assert.equal(ctrl.getState().isInstalled, true)
  assert.equal(ctrl.getState().canInstall, false)
  assert.equal(getInstallUiMode(ctrl.getState()), 'installed')

  // Prompt error path
  const mockErr = createMockWindow({ standaloneMatches: false })
  const ctrlErr = createPwaInstallController({ window: mockErr.window, navigator: { userAgent: 'Chrome/150' } })
  mockErr.dispatch('beforeinstallprompt', {
    preventDefault: () => {},
    prompt: async () => { throw new Error('Prompt blocked') },
    userChoice: Promise.resolve({ outcome: 'dismissed' }),
  })
  const errRes = await ctrlErr.install()
  assert.equal(errRes, 'error')
  assert.equal(ctrlErr.getState().installStatus, 'error')
  assert.match(ctrlErr.getState().errorMessage, /Prompt blocked/)

  ctrl.dispose()
  ctrlErr.dispose()
  assert.equal(mock.listenerCount('beforeinstallprompt'), 0)
  assert.equal(mock.listenerCount('appinstalled'), 0)
  assert.equal(mock.mqListenerCount(), 0)
})

test('PWA-03: standalone mode detection, iOS navigator.standalone, and display-mode changes', () => {
  // Desktop standalone
  const mockStandalone = createMockWindow({ standaloneMatches: true })
  const ctrlS = createPwaInstallController({ window: mockStandalone.window, navigator: { userAgent: 'Edg/159' } })
  assert.equal(ctrlS.getState().isStandalone, true)
  assert.equal(ctrlS.getState().isInstalled, true)
  assert.equal(getInstallUiMode(ctrlS.getState()), 'installed')
  ctrlS.dispose()

  // Legacy iOS navigator.standalone
  assert.equal(detectStandaloneMode(null, { standalone: true }), true)
  assert.equal(detectStandaloneMode(null, { standalone: false }), false)

  // Dynamic display-mode change
  const mockDyn = createMockWindow({ standaloneMatches: false })
  const ctrlD = createPwaInstallController({ window: mockDyn.window, navigator: { userAgent: 'Edg/159' } })
  assert.equal(ctrlD.getState().isInstalled, false)
  mockDyn.setStandalone(true)
  assert.equal(ctrlD.getState().isInstalled, true)
  assert.equal(ctrlD.getState().isStandalone, true)
  assert.equal(getInstallUiMode(ctrlD.getState()), 'installed')
  ctrlD.dispose()
})

test('PWA-03: iOS and iPadOS detection handles desktop-mode iPad without falsely matching macOS', () => {
  assert.equal(detectIOSPlatform({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)', maxTouchPoints: 5 }), true)
  assert.equal(detectIOSPlatform({ userAgent: 'Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X)', maxTouchPoints: 5 }), true)
  assert.equal(detectIOSPlatform({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', platform: 'MacIntel', maxTouchPoints: 5 }), true)
  assert.equal(detectIOSPlatform({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', platform: 'MacIntel', maxTouchPoints: 0 }), false)
  assert.equal(detectIOSPlatform({ userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', maxTouchPoints: 0 }), false)

  const mockIos = createMockWindow({ standaloneMatches: false })
  const ctrlIos = createPwaInstallController({
    window: mockIos.window,
    navigator: { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)', maxTouchPoints: 5 },
  })
  assert.equal(ctrlIos.getState().isIOS, true)
  assert.equal(ctrlIos.getState().showIOSInstructions, true)
  assert.equal(getInstallUiMode(ctrlIos.getState()), 'ios_instructions')
  ctrlIos.dispose()
})

test('PWA-03: InstallAppSection and App.tsx wire cleanly without touching sw.js or webPush.ts', () => {
  const uiSrc = fs.readFileSync(path.join(rootDir, 'src/components/InstallAppSection.tsx'), 'utf8')
  const appSrc = fs.readFileSync(path.join(rootDir, 'src/App.tsx'), 'utf8')
  assert.match(uiSrc, /SA Chat is installed/)
  assert.match(uiSrc, /Add SA Chat to Home Screen/)
  assert.match(uiSrc, /Install depends on browser support/)
  assert.match(uiSrc, /controller\.dispose\(\)/)
  assert.match(appSrc, /import \{ InstallAppSection \} from '\.\/components\/InstallAppSection'/)
  assert.match(appSrc, /<InstallAppSection \/>/)
})
