import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from 'react'
import {
  DEFAULT_LOADING_SCREEN_THEME,
  type LoadingScreenThemeId,
  persistLoadingScreenTheme,
  readPersistedLoadingScreenTheme,
  resetPersistedLoadingScreenTheme,
} from '../loadingScreenThemes'

type LoadingScreenThemeContextValue = {
  themeId: LoadingScreenThemeId
  setThemeId: (next: LoadingScreenThemeId) => LoadingScreenThemeId
  resetToDefault: () => LoadingScreenThemeId
}

const LoadingScreenThemeContext = createContext<LoadingScreenThemeContextValue>({
  themeId: DEFAULT_LOADING_SCREEN_THEME,
  setThemeId: () => DEFAULT_LOADING_SCREEN_THEME,
  resetToDefault: () => DEFAULT_LOADING_SCREEN_THEME,
})

export function LoadingScreenThemeProvider({ children }: { children: ReactNode }) {
  const [themeId, setThemeIdState] = useState<LoadingScreenThemeId>(() => readPersistedLoadingScreenTheme())

  const setThemeId = useCallback((next: LoadingScreenThemeId) => {
    const persisted = persistLoadingScreenTheme(next)
    setThemeIdState(persisted)
    return persisted
  }, [])

  const resetToDefault = useCallback(() => {
    const fallback = resetPersistedLoadingScreenTheme()
    setThemeIdState(fallback)
    return fallback
  }, [])

  const value = useMemo(
    () => ({ themeId, setThemeId, resetToDefault }),
    [themeId, setThemeId, resetToDefault],
  )

  return (
    <LoadingScreenThemeContext.Provider value={value}>
      {children}
    </LoadingScreenThemeContext.Provider>
  )
}

export function useLoadingScreenTheme(): LoadingScreenThemeContextValue {
  return useContext(LoadingScreenThemeContext)
}
