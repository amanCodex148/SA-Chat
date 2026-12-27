import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  autoLockTimeoutToMs,
  clearDeviceLockRecord,
  computeLockoutCooldownMs,
  configureDeviceLock,
  DEVICE_LOCK_LOCKOUT_THRESHOLD,
  deviceLockAccountKey,
  deviceLockStorageKey,
  loadDeviceLockRecord,
  setDeviceLockState,
  updateDeviceLockTimeout,
  validateDeviceLockPin,
  verifyAndUnlockDeviceLock,
} from '../src/deviceLock.ts'
import {
  cryptoDatabasePrefixFor,
  rememberDeviceIdForUser,
  getRememberedDeviceIdForUser,
  forgetRememberedDeviceId,
} from '../src/tabCoordinator.ts'

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function createMemoryStorage() {
  const map = new Map()
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => { map.set(k, String(v)) },
    removeItem: (k) => { map.delete(k) },
    dump: () => Object.fromEntries(map.entries()),
  }
}

test('Phase 12A: PBKDF2 verifier never stores plaintext PIN, uses unique random salts, and rejects Matrix Recovery Key', async () => {
  const storage = createMemoryStorage()
  const recA = await configureDeviceLock({
    homeserver: 'https://sachat.me',
    userId: '@alice:sachat.me',
    pin: '246810',
    autoLockTimeout: 5,
    storage,
    iterations: 15_000,
  })
  const recB = await configureDeviceLock({
    homeserver: 'https://sachat.me',
    userId: '@bob:sachat.me',
    pin: '246810',
    autoLockTimeout: 5,
    storage,
    iterations: 15_000,
  })
  const rawJson = JSON.stringify(storage.dump())
  assert.doesNotMatch(rawJson, /246810/, 'Plaintext PIN must never appear in storage')
  assert.equal(recA.kdf, 'PBKDF2-SHA256')
  assert.notEqual(recA.saltBase64, recB.saltBase64, 'Each configuration must generate a unique random salt')
  assert.notEqual(recA.verifierBase64, recB.verifierBase64)

  const recoveryKeyLike = 'Es' + 'A'.repeat(24)
  const recoveryKeyResult = validateDeviceLockPin(recoveryKeyLike)
  assert.equal(recoveryKeyResult.valid, false)
  assert.match(recoveryKeyResult.error ?? '', /Recovery Key/i)
  assert.equal(validateDeviceLockPin('123').valid, false)
  assert.equal(validateDeviceLockPin('1234').valid, true)
})

test('Phase 12A: Lock preserves device ID, crypto-store prefix, remembered device mapping, and survives reload', async () => {
  const storage = createMemoryStorage()
  const homeserver = 'https://sachat.me'
  const userId = '@alice:sachat.me'
  const deviceId = 'SAWEB_0123456789abcdef0123'
  const expectedPrefix = cryptoDatabasePrefixFor({ userId, deviceId })

  rememberDeviceIdForUser(homeserver, userId, deviceId, storage)
  await configureDeviceLock({ homeserver, userId, pin: 'my-secret-pin', autoLockTimeout: 15, storage, iterations: 15_000 })

  const locked = setDeviceLockState({ homeserver, userId, locked: true, storage, now: 1_000 })
  assert.equal(locked?.locked, true)
  assert.equal(locked?.lockedAt, 1_000)

  // Simulated browser reload: record stays locked, device ID & crypto prefix preserved
  const reloaded = loadDeviceLockRecord(homeserver, userId, storage)
  assert.equal(reloaded?.locked, true)
  assert.equal(getRememberedDeviceIdForUser(homeserver, userId, storage), deviceId)
  assert.equal(cryptoDatabasePrefixFor({ userId, deviceId }), expectedPrefix)

  // Wrong PIN never unlocks
  const wrong = await verifyAndUnlockDeviceLock({ homeserver, userId, pin: 'wrong-pin', storage, now: 2_000 })
  assert.equal(wrong.ok, false)
  assert.equal(loadDeviceLockRecord(homeserver, userId, storage)?.locked, true)

  // Correct PIN unlocks and clears failedAttempts
  const ok = await verifyAndUnlockDeviceLock({ homeserver, userId, pin: 'my-secret-pin', storage, now: 3_000 })
  assert.equal(ok.ok, true)
  assert.equal(loadDeviceLockRecord(homeserver, userId, storage)?.locked, false)
  assert.equal(getRememberedDeviceIdForUser(homeserver, userId, storage), deviceId)
})

test('Phase 12A: Failed PIN attempts trigger persisted exponential brute-force rate limiting', async () => {
  const storage = createMemoryStorage()
  const homeserver = 'https://sachat.me'
  const userId = '@rate:sachat.me'
  await configureDeviceLock({ homeserver, userId, pin: '998877', storage, iterations: 15_000 })
  setDeviceLockState({ homeserver, userId, locked: true, storage, now: 1000 })

  assert.equal(computeLockoutCooldownMs(DEVICE_LOCK_LOCKOUT_THRESHOLD - 1), 0)
  assert.equal(computeLockoutCooldownMs(DEVICE_LOCK_LOCKOUT_THRESHOLD), 30_000)
  assert.equal(computeLockoutCooldownMs(DEVICE_LOCK_LOCKOUT_THRESHOLD + 1), 60_000)
  assert.equal(computeLockoutCooldownMs(20), 300_000)

  let lastRes = null
  for (let i = 1; i <= DEVICE_LOCK_LOCKOUT_THRESHOLD; i += 1) {
    lastRes = await verifyAndUnlockDeviceLock({ homeserver, userId, pin: '000000', storage, now: 10_000 + i })
  }
  assert.equal(lastRes?.ok, false)
  assert.equal(lastRes?.reason, 'rate_limited')

  // Even the CORRECT PIN must be rejected while lockout cooldown is active
  const duringCooldown = await verifyAndUnlockDeviceLock({ homeserver, userId, pin: '998877', storage, now: 15_000 })
  assert.equal(duringCooldown.ok, false)
  assert.equal(duringCooldown.reason, 'rate_limited')

  // After cooldown expires, correct PIN unlocks cleanly
  const afterCooldown = await verifyAndUnlockDeviceLock({ homeserver, userId, pin: '998877', storage, now: 45_000 })
  assert.equal(afterCooldown.ok, true)
})

test('Phase 12A: Account switching isolates lock records and hard logout clears remembered device', async () => {
  const storage = createMemoryStorage()
  const hs = 'https://sachat.me'
  await configureDeviceLock({ homeserver: hs, userId: '@one:sachat.me', pin: '1111', storage, iterations: 15_000 })
  await configureDeviceLock({ homeserver: hs, userId: '@two:sachat.me', pin: '2222', storage, iterations: 15_000 })
  setDeviceLockState({ homeserver: hs, userId: '@one:sachat.me', locked: true, storage })

  assert.notEqual(deviceLockAccountKey(hs, '@one:sachat.me'), deviceLockAccountKey(hs, '@two:sachat.me'))
  assert.notEqual(deviceLockStorageKey(hs, '@one:sachat.me'), deviceLockStorageKey(hs, '@two:sachat.me'))
  assert.equal(loadDeviceLockRecord(hs, '@one:sachat.me', storage)?.locked, true)
  assert.equal(loadDeviceLockRecord(hs, '@two:sachat.me', storage)?.locked, false)

  // Updating timeout affects only target account
  updateDeviceLockTimeout({ homeserver: hs, userId: '@two:sachat.me', autoLockTimeout: 'immediate', storage })
  assert.equal(loadDeviceLockRecord(hs, '@one:sachat.me', storage)?.autoLockTimeout, 15)
  assert.equal(loadDeviceLockRecord(hs, '@two:sachat.me', storage)?.autoLockTimeout, 'immediate')
  assert.equal(autoLockTimeoutToMs('immediate'), 0)
  assert.equal(autoLockTimeoutToMs(0), null)
  assert.equal(autoLockTimeoutToMs(5), 300_000)

  // Hard logout / forgotten PIN recovery clears lock record and remembered device without touching other account
  rememberDeviceIdForUser(hs, '@one:sachat.me', 'SAWEB_ONE', storage)
  clearDeviceLockRecord(hs, '@one:sachat.me', storage)
  forgetRememberedDeviceId(hs, '@one:sachat.me', 'SAWEB_ONE', storage)
  assert.equal(loadDeviceLockRecord(hs, '@one:sachat.me', storage), null)
  assert.equal(getRememberedDeviceIdForUser(hs, '@one:sachat.me', storage), null)
  assert.equal(loadDeviceLockRecord(hs, '@two:sachat.me', storage)?.enabled, true)
})

test('Phase 12A: App.tsx hides protected chat behind DeviceUnlockScreen, syncs cross-tab, and keeps P0-4 hard logout intact', () => {
  const appSource = fs.readFileSync(path.join(rootDir, 'src/App.tsx'), 'utf8')
  const uiSource = fs.readFileSync(path.join(rootDir, 'src/components/DeviceLockUI.tsx'), 'utf8')

  // Lock screen returned BEFORE main app shell
  const lockRenderIdx = appSource.indexOf('if (isDeviceLocked)')
  const shellRenderIdx = appSource.indexOf('return <main className="app-shell">')
  assert.ok(lockRenderIdx > -1 && lockRenderIdx < shellRenderIdx, 'DeviceUnlockScreen must guard app-shell')

  // Cross-tab BroadcastChannel + storage listener
  assert.match(appSource, /createDeviceLockChannel\(/)
  assert.match(appSource, /window\.addEventListener\('storage', onStorage\)/)
  assert.match(appSource, /document\.addEventListener\('visibilitychange', onVisibility\)/)

  // Two distinct actions wired
  assert.match(appSource, /Lock this device/)
  assert.match(appSource, /Sign out &amp; revoke device/)
  assert.match(appSource, /async function handleHardLogoutClearingLock\(\)[\s\S]*?await logout\(\)/)

  // Forgot PIN explains hard logout & never silently trusts
  assert.match(uiSource, /cannot be recovered/i)
  assert.match(uiSource, /Sign out &amp; revoke device/)
  assert.match(uiSource, /Recommended/)
})
