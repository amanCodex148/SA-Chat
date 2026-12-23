import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react'
import {
  applyAppThemeToDocument,
  type AppThemeId,
  DEFAULT_APP_THEME,
  persistAppTheme,
  readPersistedAppTheme,
  resetPersistedAppTheme,
  resolveAppThemeId,
} from '../themes/appThemes'

type AppThemeContextValue = {
  /** Persisted theme ID stored in localStorage. */
  themeId: AppThemeId
  /** Temporary preview theme ID, or null when not previewing. */
  previewThemeId: AppThemeId | null
  /** Effective theme currently applied to the document. */
  activeThemeId: AppThemeId
  /** Permanently apply & persist a theme, clearing any active preview. */
  applyTheme: (next: AppThemeId) => AppThemeId
  /** Temporarily preview a theme on the live document without persisting it. */
  previewTheme: (next: AppThemeId) => void
  /** Cancel any active temporary preview and restore the persisted theme. */
  cancelPreview: () => void
  /** Reset persisted theme back to DEFAULT_APP_THEME and clear any active preview. */
  resetToDefault: () => AppThemeId
}

const AppThemeContext = createContext<AppThemeContextValue>({
  themeId: DEFAULT_APP_THEME,
  previewThemeId: null,
  activeThemeId: DEFAULT_APP_THEME,
  applyTheme: () => DEFAULT_APP_THEME,
  previewTheme: () => undefined,
  cancelPreview: () => undefined,
  resetToDefault: () => DEFAULT_APP_THEME,
})

export function AppThemeProvider({ children }: { children: ReactNode }) {
  const [themeId, setThemeId] = useState<AppThemeId>(() => readPersistedAppTheme())
  const [previewThemeId, setPreviewThemeId] = useState<AppThemeId | null>(null)

  const activeThemeId: AppThemeId = previewThemeId ?? themeId

  useEffect(() => {
    applyAppThemeToDocument(activeThemeId)
  }, [activeThemeId])

  const applyTheme = useCallback((next: AppThemeId) => {
    const persisted = persistAppTheme(next)
    setThemeId(persisted)
    setPreviewThemeId(null)
    return persisted
  }, [])

  const previewTheme = useCallback((next: AppThemeId) => {
    setPreviewThemeId(resolveAppThemeId(next))
  }, [])

  const cancelPreview = useCallback(() => {
    setPreviewThemeId(null)
  }, [])

  const resetToDefault = useCallback(() => {
    const fallback = resetPersistedAppTheme()
    setThemeId(fallback)
    setPreviewThemeId(null)
    return fallback
  }, [])

  const value = useMemo(
    () => ({
      themeId,
      previewThemeId,
      activeThemeId,
      applyTheme,
      previewTheme,
      cancelPreview,
      resetToDefault,
    }),
    [themeId, previewThemeId, activeThemeId, applyTheme, previewTheme, cancelPreview, resetToDefault],
  )

  return (
    <AppThemeContext.Provider value={value}>
      {children}
    </AppThemeContext.Provider>
  )
}

export function useAppTheme(): AppThemeContextValue {
  return useContext(AppThemeContext)
}
