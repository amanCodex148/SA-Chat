export type AppThemeId =
  | 'pearl-light'
  | 'midnight-glass'
  | 'emerald-glass'
  | 'lavender-dream'
  | 'oceanic-blue'
  | 'rose-quartz'
  | 'amoled-black'

export type AppThemeTokens = {
  bgPrimary: string
  bgSecondary: string
  surface: string
  surfaceElevated: string
  textPrimary: string
  textSecondary: string
  textMuted: string
  borderPrimary: string
  borderSecondary: string
  accent: string
  accentHover: string
  accentForeground: string
  bubbleIncoming: string
  bubbleIncomingText: string
  bubbleOutgoing: string
  bubbleOutgoingText: string
  inputBg: string
  inputBorder: string
  hoverBg: string
  activeBg: string
  focusRing: string
  success: string
  warning: string
  error: string
  modalBg: string
  overlayColor: string
}

export type AppThemeDefinition = {
  id: AppThemeId
  name: string
  description: string
  colorScheme: 'light' | 'dark'
  badge?: string
  tokens: AppThemeTokens
}

export const DEFAULT_APP_THEME: AppThemeId = 'amoled-black'
export const APP_THEME_STORAGE_KEY = 'sa-chat.app-theme.v1'

export const APP_THEMES: readonly AppThemeDefinition[] = [
  {
    id: 'pearl-light',
    name: 'Pearl Light',
    description: 'Pearl-white surfaces, soft silver borders, neutral typography, and a gentle sage accent.',
    colorScheme: 'light',
    tokens: {
      bgPrimary: '#f6f6f3',
      bgSecondary: '#efefe9',
      surface: '#ffffff',
      surfaceElevated: '#f9f9f7',
      textPrimary: '#222621',
      textSecondary: '#474e45',
      textMuted: '#6f776c',
      borderPrimary: '#dcded8',
      borderSecondary: '#e8eae5',
      accent: '#4f7a59',
      accentHover: '#41664a',
      accentForeground: '#ffffff',
      bubbleIncoming: '#eceee9',
      bubbleIncomingText: '#232722',
      bubbleOutgoing: '#4f7a59',
      bubbleOutgoingText: '#ffffff',
      inputBg: '#f5f6f2',
      inputBorder: '#d3d7cf',
      hoverBg: '#eceee9',
      activeBg: '#e2eae0',
      focusRing: 'rgba(79, 122, 89, 0.35)',
      success: '#2d7a4f',
      warning: '#a46918',
      error: '#b43c35',
      modalBg: '#ffffff',
      overlayColor: 'rgba(24, 28, 22, 0.42)',
    },
  },
  {
    id: 'midnight-glass',
    name: 'Midnight Glass',
    description: 'Deep charcoal translucency, soft silver borders, cool white type, and metallic slate accents.',
    colorScheme: 'dark',
    tokens: {
      bgPrimary: '#0b0f14',
      bgSecondary: '#111720',
      surface: '#141b24',
      surfaceElevated: '#1c2531',
      textPrimary: '#edf2f7',
      textSecondary: '#c7d2de',
      textMuted: '#8f9dad',
      borderPrimary: '#2a3544',
      borderSecondary: '#202936',
      accent: '#8da9c4',
      accentHover: '#a6bfd7',
      accentForeground: '#0a1017',
      bubbleIncoming: '#1a232e',
      bubbleIncomingText: '#eaf0f6',
      bubbleOutgoing: '#263a4f',
      bubbleOutgoingText: '#f4f8fc',
      inputBg: '#10161e',
      inputBorder: '#2a3544',
      hoverBg: '#1d2734',
      activeBg: '#223142',
      focusRing: 'rgba(141, 169, 196, 0.42)',
      success: '#6bc497',
      warning: '#e0b76e',
      error: '#e88b86',
      modalBg: '#131a23',
      overlayColor: 'rgba(4, 7, 11, 0.72)',
    },
  },
  {
    id: 'emerald-glass',
    name: 'Emerald Glass',
    description: 'Deep emerald botanical layers with luminous mint highlights and frosted green glass.',
    colorScheme: 'dark',
    tokens: {
      bgPrimary: '#030d09',
      bgSecondary: '#061610',
      surface: '#081b14',
      surfaceElevated: '#0d261d',
      textPrimary: '#ecf8f1',
      textSecondary: '#bddcc9',
      textMuted: '#82aa94',
      borderPrimary: '#1a3f31',
      borderSecondary: '#122c22',
      accent: '#5ad99a',
      accentHover: '#7ae8b2',
      accentForeground: '#03170e',
      bubbleIncoming: '#0f281f',
      bubbleIncomingText: '#e6f5ec',
      bubbleOutgoing: '#164d38',
      bubbleOutgoingText: '#f3fcf7',
      inputBg: '#071711',
      inputBorder: '#1a3f31',
      hoverBg: '#123126',
      activeBg: '#143c2d',
      focusRing: 'rgba(90, 217, 154, 0.38)',
      success: '#6ef2ad',
      warning: '#e2c16a',
      error: '#ef928a',
      modalBg: '#081a13',
      overlayColor: 'rgba(1, 8, 5, 0.76)',
    },
  },
  {
    id: 'lavender-dream',
    name: 'Lavender Dream',
    description: 'Atmospheric deep violet surfaces with soft lavender accents and gentle dusk gradients.',
    colorScheme: 'dark',
    tokens: {
      bgPrimary: '#0b0713',
      bgSecondary: '#120d1e',
      surface: '#161026',
      surfaceElevated: '#201835',
      textPrimary: '#f4effc',
      textSecondary: '#d4c8ea',
      textMuted: '#9f90bc',
      borderPrimary: '#31254d',
      borderSecondary: '#241b39',
      accent: '#c4a2f6',
      accentHover: '#d7bffa',
      accentForeground: '#170d29',
      bubbleIncoming: '#1f1733',
      bubbleIncomingText: '#f1eafb',
      bubbleOutgoing: '#3d2863',
      bubbleOutgoingText: '#faf6ff',
      inputBg: '#120c20',
      inputBorder: '#31254d',
      hoverBg: '#271e3f',
      activeBg: '#312452',
      focusRing: 'rgba(196, 162, 246, 0.4)',
      success: '#7dd4ad',
      warning: '#e8c47a',
      error: '#f295a8',
      modalBg: '#150f24',
      overlayColor: 'rgba(6, 3, 12, 0.76)',
    },
  },
  {
    id: 'oceanic-blue',
    name: 'Oceanic Blue',
    description: 'Deep navy depths paired with crisp cyan-blue highlights and cool translucent panels.',
    colorScheme: 'dark',
    tokens: {
      bgPrimary: '#040b16',
      bgSecondary: '#081324',
      surface: '#0a182d',
      surfaceElevated: '#102440',
      textPrimary: '#ecf5fc',
      textSecondary: '#bed7eb',
      textMuted: '#7ea3c1',
      borderPrimary: '#1a385c',
      borderSecondary: '#122842',
      accent: '#4dc6f0',
      accentHover: '#74d6f5',
      accentForeground: '#031521',
      bubbleIncoming: '#102542',
      bubbleIncomingText: '#eaf4fc',
      bubbleOutgoing: '#12466e',
      bubbleOutgoingText: '#f3faff',
      inputBg: '#081426',
      inputBorder: '#1a385c',
      hoverBg: '#132d4f',
      activeBg: '#14385c',
      focusRing: 'rgba(77, 198, 240, 0.4)',
      success: '#62d6b4',
      warning: '#e6c274',
      error: '#f29393',
      modalBg: '#0a172b',
      overlayColor: 'rgba(2, 7, 14, 0.76)',
    },
  },
  {
    id: 'rose-quartz',
    name: 'Rose Quartz',
    description: 'Muted dusty rose glass surfaces accented by soft pearl-pink illumination.',
    colorScheme: 'dark',
    tokens: {
      bgPrimary: '#12080d',
      bgSecondary: '#1b0d14',
      surface: '#1f1018',
      surfaceElevated: '#2c1722',
      textPrimary: '#faf0f4',
      textSecondary: '#e1c4d0',
      textMuted: '#b08b9b',
      borderPrimary: '#452435',
      borderSecondary: '#311a26',
      accent: '#ee9cb8',
      accentHover: '#f5b8cd',
      accentForeground: '#240b16',
      bubbleIncoming: '#2a1621',
      bubbleIncomingText: '#f8edf2',
      bubbleOutgoing: '#5c283f',
      bubbleOutgoingText: '#fff5f8',
      inputBg: '#190c13',
      inputBorder: '#452435',
      hoverBg: '#341c28',
      activeBg: '#422232',
      focusRing: 'rgba(238, 156, 184, 0.4)',
      success: '#7dd4b0',
      warning: '#e8c484',
      error: '#f59292',
      modalBg: '#1e0f17',
      overlayColor: 'rgba(10, 4, 7, 0.76)',
    },
  },
  {
    id: 'amoled-black',
    name: 'AMOLED Black',
    description: 'True #000000 OLED black with high-contrast monochrome surfaces and subtle sage accent.',
    colorScheme: 'dark',
    badge: 'Default',
    tokens: {
      bgPrimary: '#000000',
      bgSecondary: '#050505',
      surface: '#050505',
      surfaceElevated: '#0b0b0b',
      textPrimary: '#f4f4f5',
      textSecondary: '#d4d4d8',
      textMuted: '#a1a1aa',
      borderPrimary: '#202020',
      borderSecondary: '#1a1a1a',
      accent: '#91a985',
      accentHover: '#a9bf9e',
      accentForeground: '#0a1008',
      bubbleIncoming: '#151515',
      bubbleIncomingText: '#ededed',
      bubbleOutgoing: '#263b27',
      bubbleOutgoingText: '#f4f4f5',
      inputBg: '#0b0b0b',
      inputBorder: '#202020',
      hoverBg: '#121212',
      activeBg: '#151a13',
      focusRing: 'rgba(145, 169, 133, 0.35)',
      success: '#96bb8b',
      warning: '#e2b866',
      error: '#f2a49d',
      modalBg: '#070707',
      overlayColor: 'rgba(0, 0, 0, 0.74)',
    },
  },
] as const

const VALID_APP_THEME_IDS = new Set<string>(APP_THEMES.map((theme) => theme.id))

export function isValidAppThemeId(value: unknown): value is AppThemeId {
  return typeof value === 'string' && VALID_APP_THEME_IDS.has(value)
}

export function resolveAppThemeId(value: unknown): AppThemeId {
  return isValidAppThemeId(value) ? value : DEFAULT_APP_THEME
}

export function getAppTheme(id: AppThemeId | string | null | undefined): AppThemeDefinition {
  const resolved = resolveAppThemeId(id)
  return APP_THEMES.find((theme) => theme.id === resolved) ?? APP_THEMES[APP_THEMES.length - 1]
}

export type StorageLike = {
  getItem: (key: string) => string | null
  setItem: (key: string, value: string) => void
  removeItem?: (key: string) => void
}

function getDefaultStorage(): StorageLike | null {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      return window.localStorage
    }
  } catch {
    return null
  }
  return null
}

export function readPersistedAppTheme(storage: StorageLike | null = getDefaultStorage()): AppThemeId {
  if (!storage) return DEFAULT_APP_THEME
  try {
    const raw = storage.getItem(APP_THEME_STORAGE_KEY)
    if (!raw) return DEFAULT_APP_THEME
    if (isValidAppThemeId(raw)) return raw
    const parsed = JSON.parse(raw) as unknown
    if (parsed && typeof parsed === 'object' && 'themeId' in parsed) {
      return resolveAppThemeId((parsed as { themeId?: unknown }).themeId)
    }
    return resolveAppThemeId(parsed)
  } catch {
    return DEFAULT_APP_THEME
  }
}

export function persistAppTheme(
  themeId: AppThemeId,
  storage: StorageLike | null = getDefaultStorage(),
): AppThemeId {
  const resolved = resolveAppThemeId(themeId)
  if (!storage) return resolved
  try {
    storage.setItem(APP_THEME_STORAGE_KEY, resolved)
  } catch {
    // Ignore storage quota or privacy-mode errors safely.
  }
  return resolved
}

export function resetPersistedAppTheme(storage: StorageLike | null = getDefaultStorage()): AppThemeId {
  if (storage) {
    try {
      if (typeof storage.removeItem === 'function') {
        storage.removeItem(APP_THEME_STORAGE_KEY)
      } else {
        storage.setItem(APP_THEME_STORAGE_KEY, DEFAULT_APP_THEME)
      }
    } catch {
      // Ignore storage errors safely.
    }
  }
  return DEFAULT_APP_THEME
}

export function applyAppThemeToDocument(themeId: AppThemeId | string | null | undefined): AppThemeDefinition {
  const theme = getAppTheme(themeId)
  if (typeof document !== 'undefined' && document.documentElement) {
    document.documentElement.dataset.theme = theme.id
    document.documentElement.style.colorScheme = theme.colorScheme
    if (document.body) {
      document.body.dataset.theme = theme.id
      document.body.style.colorScheme = theme.colorScheme
    }
  }
  return theme
}
