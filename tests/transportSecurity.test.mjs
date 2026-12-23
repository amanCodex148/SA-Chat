import assert from 'node:assert/strict'
import test from 'node:test'
import {
  clearInsecureLanTestMode,
  enableInsecureLanTestMode,
  isInsecureLanTestModeEnabled,
  isInsecureLanTestModeSupported,
  isPrivateLanHost,
  isSecureOrTestContext,
} from '../src/transportSecurity.ts'

function setupBrowserGlobals({ hostname, isSecureContext }) {
  const storage = new Map()
  globalThis.window = {
    isSecureContext,
    location: { hostname },
  }
  globalThis.sessionStorage = {
    getItem: (key) => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, String(value)),
    removeItem: (key) => storage.delete(key),
  }
  return storage
}

test('production builds enforce HTTPS and block insecure LAN test mode even with stored flags', () => {
  const storage = setupBrowserGlobals({ hostname: '192.168.1.25', isSecureContext: false })
  storage.set('sa-chat.insecure-lan-test-mode', 'enabled')

  assert.equal(isPrivateLanHost(), true)
  assert.equal(isInsecureLanTestModeSupported(), false)
  assert.equal(isInsecureLanTestModeSupported(false), false)
  assert.equal(enableInsecureLanTestMode(false), false)
  assert.equal(isInsecureLanTestModeEnabled(false), false)
  assert.equal(isSecureOrTestContext(false), false)
})

test('production builds allow authentication only in secure HTTPS or localhost browser contexts', () => {
  setupBrowserGlobals({ hostname: 'chat.example.com', isSecureContext: true })
  assert.equal(isSecureOrTestContext(false), true)
  assert.equal(enableInsecureLanTestMode(false), false)

  setupBrowserGlobals({ hostname: 'chat.example.com', isSecureContext: false })
  assert.equal(isSecureOrTestContext(false), false)
})

test('development builds isolate insecure LAN test mode strictly to explicit private-LAN opt-in', () => {
  setupBrowserGlobals({ hostname: '192.168.1.25', isSecureContext: false })
  assert.equal(isInsecureLanTestModeSupported(true), true)
  assert.equal(isSecureOrTestContext(true), false)
  assert.equal(enableInsecureLanTestMode(true), true)
  assert.equal(isInsecureLanTestModeEnabled(true), true)
  assert.equal(isSecureOrTestContext(true), true)
  clearInsecureLanTestMode()
  assert.equal(isInsecureLanTestModeEnabled(true), false)

  setupBrowserGlobals({ hostname: '8.8.8.8', isSecureContext: false })
  assert.equal(isPrivateLanHost(), false)
  assert.equal(enableInsecureLanTestMode(true), false)
  assert.equal(isSecureOrTestContext(true), false)
})

test('P2-6: isPrivateLanHost recognizes bracketed IPv6 loopback/ULA/link-local and rejects public IPv6', () => {
  assert.equal(isPrivateLanHost('[::1]'), true)
  assert.equal(isPrivateLanHost('::1'), true)
  assert.equal(isPrivateLanHost('[fd00::1]'), true)
  assert.equal(isPrivateLanHost('[fe80::1]'), true)
  assert.equal(isPrivateLanHost('[2001:db8::1]'), false)
  assert.equal(isPrivateLanHost('2606:4700:4700::1111'), false)
})
