import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

import {
  advanceStartupStage,
  clampStartupProgress,
  DEFAULT_LOADING_SCREEN_THEME,
  getLoadingScreenTheme,
  isValidLoadingScreenThemeId,
  LOADING_SCREEN_THEME_STORAGE_KEY,
  LOADING_SCREEN_THEMES,
  persistLoadingScreenTheme,
  PREVIEW_STAGE_SEQUENCE,
  readPersistedLoadingScreenTheme,
  resetPersistedLoadingScreenTheme,
  STARTUP_STAGE_META,
} from '../src/loadingScreenThemes.ts'

function createMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial))
  return {
    getItem(key) {
      return map.has(key) ? map.get(key) : null
    },
    setItem(key, value) {
      map.set(key, String(value))
    },
    removeItem(key) {
      map.delete(key)
    },
    entries() {
      return Object.fromEntries(map.entries())
    },
  }
}

test('default loading screen theme is emerald-glass with all 5 themes defined', () => {
  assert.equal(DEFAULT_LOADING_SCREEN_THEME, 'emerald-glass')
  assert.deepEqual(
    LOADING_SCREEN_THEMES.map((t) => t.id),
    ['emerald-glass', 'forest-aurora', 'golden-pulse', 'mint-crystal', 'purple-nebula'],
  )
  assert.equal(getLoadingScreenTheme(null).id, 'emerald-glass')
  assert.equal(getLoadingScreenTheme(undefined).id, 'emerald-glass')
  assert.equal(getLoadingScreenTheme('emerald-glass').badge, 'Default')
  assert.equal(getLoadingScreenTheme('emerald-glass').showShieldBadge, true)
  assert.equal(getLoadingScreenTheme('forest-aurora').showLeafAccents, true)
})

test('theme persistence restores saved choice and preserves unrelated storage keys', () => {
  const storage = createMemoryStorage({ 'sa-chat.other-pref': 'keep-me' })
  assert.equal(readPersistedLoadingScreenTheme(storage), 'emerald-glass')

  const saved = persistLoadingScreenTheme('purple-nebula', storage)
  assert.equal(saved, 'purple-nebula')
  assert.equal(storage.getItem(LOADING_SCREEN_THEME_STORAGE_KEY), 'purple-nebula')
  assert.equal(storage.getItem('sa-chat.other-pref'), 'keep-me')
  assert.equal(readPersistedLoadingScreenTheme(storage), 'purple-nebula')

  persistLoadingScreenTheme('golden-pulse', storage)
  assert.equal(readPersistedLoadingScreenTheme(storage), 'golden-pulse')

  const reset = resetPersistedLoadingScreenTheme(storage)
  assert.equal(reset, 'emerald-glass')
  assert.equal(readPersistedLoadingScreenTheme(storage), 'emerald-glass')
  assert.equal(storage.getItem('sa-chat.other-pref'), 'keep-me')
})

test('invalid, unknown, or corrupted persisted theme values fall back to emerald-glass', () => {
  for (const bad of ['', 'unknown-theme', '{not json', '{"themeId":"nope"}', '123', 'null']) {
    const storage = createMemoryStorage({ [LOADING_SCREEN_THEME_STORAGE_KEY]: bad })
    assert.equal(readPersistedLoadingScreenTheme(storage), 'emerald-glass', `Expected fallback for ${bad}`)
  }
  assert.equal(isValidLoadingScreenThemeId('mint-crystal'), true)
  assert.equal(isValidLoadingScreenThemeId('neon-blue'), false)
  assert.equal(isValidLoadingScreenThemeId(42), false)
  assert.equal(readPersistedLoadingScreenTheme(null), 'emerald-glass')
})

test('startup stage progress is monotonic and never displays 100% before ready', () => {
  let stage = 'initializing'
  const ordered = [
    'initializing',
    'loading_modules',
    'restoring_session',
    'connecting',
    'verifying_security',
    'syncing',
    'ready',
  ]
  let lastProgress = -1
  for (const next of ordered) {
    stage = advanceStartupStage(stage, next)
    assert.equal(stage, next)
    const pct = STARTUP_STAGE_META[stage].progress
    assert.ok(pct > lastProgress, `Expected ${pct} > ${lastProgress} for ${next}`)
    if (next !== 'ready') {
      assert.ok(pct < 100, `Stage ${next} must not show 100%`)
    } else {
      assert.equal(pct, 100)
    }
    lastProgress = pct
  }

  // Attempting to move backwards must stay at the higher reached stage
  assert.equal(advanceStartupStage('syncing', 'loading_modules'), 'syncing')
  assert.equal(advanceStartupStage('verifying_security', 'initializing'), 'verifying_security')
  assert.equal(advanceStartupStage('connecting', 'error'), 'error')
  assert.equal(advanceStartupStage('error', 'initializing'), 'initializing')

  // Clamping prevents premature 100%
  assert.equal(clampStartupProgress(100, 'syncing'), 99)
  assert.equal(clampStartupProgress(100, 'ready'), 100)
  assert.equal(clampStartupProgress(-5, 'initializing'), 0)
  assert.equal(clampStartupProgress(Number.NaN, 'connecting'), STARTUP_STAGE_META.connecting.progress)
  assert.deepEqual(PREVIEW_STAGE_SEQUENCE, ordered)
})

test('DynamicLoadingScreen always uses SA branding and preview is isolated from auth/crypto', () => {
  const root = path.resolve(import.meta.dirname, '..')
  const loadingScreenSrc = fs.readFileSync(path.join(root, 'src/components/DynamicLoadingScreen.tsx'), 'utf8')
  const previewSrc = fs.readFileSync(path.join(root, 'src/components/LoadingScreenPreview.tsx'), 'utf8')
  const appSrc = fs.readFileSync(path.join(root, 'src/App.tsx'), 'utf8')

  // SA logo text (not single S)
  assert.match(loadingScreenSrc, />\s*SA\s*</)
  assert.match(loadingScreenSrc, /Security/)
  assert.match(loadingScreenSrc, /Integrity/)
  assert.match(loadingScreenSrc, /Initialization/)
  assert.match(loadingScreenSrc, /onRetry/)

  // Preview reuses DynamicLoadingScreen and never touches auth/crypto/session
  assert.match(previewSrc, /<DynamicLoadingScreen/)
  assert.doesNotMatch(previewSrc, /matrixChat|matrixVerification|matrixKeyBackup|localStorage|IndexedDB/i)

  // App.tsx wires DynamicLoadingScreen, LoadingScreenStudio, and Settings -> Theme entry
  assert.match(appSrc, /<DynamicLoadingScreen/)
  assert.doesNotMatch(appSrc, /className="auth-loading"/)
  assert.match(appSrc, /Change Loading Screen UI/)
  assert.match(appSrc, /Personalize your startup experience\./)
  assert.match(appSrc, /<LoadingScreenStudio/)
})
