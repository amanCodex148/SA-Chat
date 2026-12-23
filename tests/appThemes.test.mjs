import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

import {
  APP_THEME_STORAGE_KEY,
  APP_THEMES,
  DEFAULT_APP_THEME,
  getAppTheme,
  isValidAppThemeId,
  persistAppTheme,
  readPersistedAppTheme,
  resetPersistedAppTheme,
  resolveAppThemeId,
} from '../src/themes/appThemes.ts'

import {
  LOADING_SCREEN_THEME_STORAGE_KEY,
  persistLoadingScreenTheme,
  readPersistedLoadingScreenTheme,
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
  }
}

const REQUIRED_TOKENS = [
  'bgPrimary', 'bgSecondary', 'surface', 'surfaceElevated',
  'textPrimary', 'textSecondary', 'textMuted',
  'borderPrimary', 'borderSecondary',
  'accent', 'accentHover', 'accentForeground',
  'bubbleIncoming', 'bubbleIncomingText', 'bubbleOutgoing', 'bubbleOutgoingText',
  'inputBg', 'inputBorder', 'hoverBg', 'activeBg', 'focusRing',
  'success', 'warning', 'error', 'modalBg', 'overlayColor',
]

test('app theme registry defines all 7 required themes with complete semantic tokens', () => {
  assert.equal(DEFAULT_APP_THEME, 'amoled-black')
  assert.deepEqual(
    APP_THEMES.map((t) => t.id),
    [
      'pearl-light',
      'midnight-glass',
      'emerald-glass',
      'lavender-dream',
      'oceanic-blue',
      'rose-quartz',
      'amoled-black',
    ],
  )
  assert.equal(getAppTheme('pearl-light').colorScheme, 'light')
  assert.equal(getAppTheme('amoled-black').tokens.bgPrimary, '#000000')
  for (const theme of APP_THEMES) {
    for (const key of REQUIRED_TOKENS) {
      assert.equal(typeof theme.tokens[key], 'string', `Missing token ${key} in ${theme.id}`)
      assert.ok(theme.tokens[key].length > 0, `Empty token ${key} in ${theme.id}`)
    }
  }
})

test('app theme validation and fallback handle invalid or corrupted storage safely', () => {
  assert.equal(isValidAppThemeId('oceanic-blue'), true)
  assert.equal(isValidAppThemeId('pearl-light'), true)
  assert.equal(isValidAppThemeId('nonexistent'), false)
  assert.equal(isValidAppThemeId(null), false)
  assert.equal(resolveAppThemeId('bad-value'), 'amoled-black')

  for (const bad of ['', 'invalid', '{corrupt', '{"themeId":"nope"}', '123']) {
    const storage = createMemoryStorage({ [APP_THEME_STORAGE_KEY]: bad })
    assert.equal(readPersistedAppTheme(storage), DEFAULT_APP_THEME)
  }
  assert.equal(readPersistedAppTheme(null), DEFAULT_APP_THEME)
})

test('app theme persistence, restoration, and reset work cleanly', () => {
  const storage = createMemoryStorage()
  assert.equal(readPersistedAppTheme(storage), 'amoled-black')

  persistAppTheme('oceanic-blue', storage)
  assert.equal(storage.getItem(APP_THEME_STORAGE_KEY), 'oceanic-blue')
  assert.equal(readPersistedAppTheme(storage), 'oceanic-blue')

  persistAppTheme('pearl-light', storage)
  assert.equal(readPersistedAppTheme(storage), 'pearl-light')

  resetPersistedAppTheme(storage)
  assert.equal(storage.getItem(APP_THEME_STORAGE_KEY), null)
  assert.equal(readPersistedAppTheme(storage), 'amoled-black')
})

test('application theme and loading screen theme storage keys are strictly independent', () => {
  assert.notEqual(APP_THEME_STORAGE_KEY, LOADING_SCREEN_THEME_STORAGE_KEY)
  const storage = createMemoryStorage()

  persistLoadingScreenTheme('purple-nebula', storage)
  persistAppTheme('rose-quartz', storage)

  assert.equal(readPersistedLoadingScreenTheme(storage), 'purple-nebula')
  assert.equal(readPersistedAppTheme(storage), 'rose-quartz')

  // Resetting app theme must NOT affect loading screen theme
  resetPersistedAppTheme(storage)
  assert.equal(readPersistedAppTheme(storage), 'amoled-black')
  assert.equal(readPersistedLoadingScreenTheme(storage), 'purple-nebula')
})

test('AppThemeContext preview never persists and Settings -> Theme exposes both independent controls', () => {
  const root = path.resolve(import.meta.dirname, '..')
  const contextSrc = fs.readFileSync(path.join(root, 'src/components/AppThemeContext.tsx'), 'utf8')
  const appSrc = fs.readFileSync(path.join(root, 'src/App.tsx'), 'utf8')
  const mainSrc = fs.readFileSync(path.join(root, 'src/main.tsx'), 'utf8')

  // previewTheme must NOT call persistAppTheme
  const previewBlock = contextSrc.slice(contextSrc.indexOf('const previewTheme'), contextSrc.indexOf('const cancelPreview'))
  assert.doesNotMatch(previewBlock, /persistAppTheme/)
  assert.match(contextSrc, /const activeThemeId: AppThemeId = previewThemeId \?\? themeId/)

  // Both independent settings controls exist
  assert.match(appSrc, /Change Loading Screen UI/)
  assert.match(appSrc, /Change Theme UI/)
  assert.match(appSrc, /<LoadingScreenStudio/)
  assert.match(appSrc, /<AppThemeStudio/)
  assert.match(mainSrc, /applyAppThemeToDocument\(readPersistedAppTheme\(\)\)/)
  assert.match(mainSrc, /<AppThemeProvider>/)
  assert.match(mainSrc, /<LoadingScreenThemeProvider>/)
})
