export type LoadingScreenThemeId =
  | 'emerald-glass'
  | 'forest-aurora'
  | 'golden-pulse'
  | 'mint-crystal'
  | 'purple-nebula'

export type LoadingScreenThemeDefinition = {
  id: LoadingScreenThemeId
  name: string
  description: string
  tagline: string
  badge?: string
  accentHex: string
  secondaryHex: string
  bgHex: string
  showShieldBadge?: boolean
  showLeafAccents?: boolean
  showCenterLeaf?: boolean
}

export const DEFAULT_LOADING_SCREEN_THEME: LoadingScreenThemeId = 'emerald-glass'
export const LOADING_SCREEN_THEME_STORAGE_KEY = 'sa-chat.loading-screen-theme.v1'

export const LOADING_SCREEN_THEMES: readonly LoadingScreenThemeDefinition[] = [
  {
    id: 'emerald-glass',
    name: 'Emerald Glass',
    description: 'Deep emerald security glass with glowing mint rings and flowing wave ribbons.',
    tagline: 'Signature security experience',
    badge: 'Default',
    accentHex: '#6ef2ad',
    secondaryHex: '#259d6d',
    bgHex: '#020b07',
    showShieldBadge: true,
  },
  {
    id: 'forest-aurora',
    name: 'Forest Aurora',
    description: 'Organic sage waves paired with delicate botanical leaf silhouettes.',
    tagline: 'Calm natural illumination',
    accentHex: '#a5df8f',
    secondaryHex: '#3f764a',
    bgHex: '#050b06',
    showLeafAccents: true,
  },
  {
    id: 'golden-pulse',
    name: 'Golden Pulse',
    description: 'Warm obsidian-gold glow with champagne rings and soft amber depth.',
    tagline: 'Champagne warmth & clarity',
    accentHex: '#e6ea9f',
    secondaryHex: '#8d8c46',
    bgHex: '#080804',
    showCenterLeaf: true,
  },
  {
    id: 'mint-crystal',
    name: 'Mint Crystal',
    description: 'Luminous mint-green crystal glassmorphism with crisp frosted concentric rings.',
    tagline: 'Bright translucent precision',
    accentHex: '#7ef5c1',
    secondaryHex: '#22a37a',
    bgHex: '#020d09',
  },
  {
    id: 'purple-nebula',
    name: 'Purple Nebula',
    description: 'Deep obsidian violet bathed in soft lavender-pink illumination.',
    tagline: 'Cosmic velvet atmosphere',
    accentHex: '#e9b8f8',
    secondaryHex: '#8c5eb8',
    bgHex: '#06030b',
  },
] as const

const VALID_THEME_IDS = new Set<string>(LOADING_SCREEN_THEMES.map((t) => t.id))

export function isValidLoadingScreenThemeId(value: unknown): value is LoadingScreenThemeId {
  return typeof value === 'string' && VALID_THEME_IDS.has(value)
}

export function resolveLoadingScreenThemeId(value: unknown): LoadingScreenThemeId {
  return isValidLoadingScreenThemeId(value) ? value : DEFAULT_LOADING_SCREEN_THEME
}

export function getLoadingScreenTheme(id: LoadingScreenThemeId | string | null | undefined): LoadingScreenThemeDefinition {
  const resolved = resolveLoadingScreenThemeId(id)
  return LOADING_SCREEN_THEMES.find((theme) => theme.id === resolved) ?? LOADING_SCREEN_THEMES[0]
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

export function readPersistedLoadingScreenTheme(storage: StorageLike | null = getDefaultStorage()): LoadingScreenThemeId {
  if (!storage) return DEFAULT_LOADING_SCREEN_THEME
  try {
    const raw = storage.getItem(LOADING_SCREEN_THEME_STORAGE_KEY)
    if (!raw) return DEFAULT_LOADING_SCREEN_THEME
    if (isValidLoadingScreenThemeId(raw)) return raw
    const parsed = JSON.parse(raw) as unknown
    if (parsed && typeof parsed === 'object' && 'themeId' in parsed) {
      return resolveLoadingScreenThemeId((parsed as { themeId?: unknown }).themeId)
    }
    return resolveLoadingScreenThemeId(parsed)
  } catch {
    return DEFAULT_LOADING_SCREEN_THEME
  }
}

export function persistLoadingScreenTheme(
  themeId: LoadingScreenThemeId,
  storage: StorageLike | null = getDefaultStorage(),
): LoadingScreenThemeId {
  const resolved = resolveLoadingScreenThemeId(themeId)
  if (!storage) return resolved
  try {
    storage.setItem(LOADING_SCREEN_THEME_STORAGE_KEY, resolved)
  } catch {
    // Ignore storage quota or privacy-mode errors safely.
  }
  return resolved
}

export function resetPersistedLoadingScreenTheme(
  storage: StorageLike | null = getDefaultStorage(),
): LoadingScreenThemeId {
  if (storage) {
    try {
      if (typeof storage.removeItem === 'function') {
        storage.removeItem(LOADING_SCREEN_THEME_STORAGE_KEY)
      } else {
        storage.setItem(LOADING_SCREEN_THEME_STORAGE_KEY, DEFAULT_LOADING_SCREEN_THEME)
      }
    } catch {
      // Ignore storage errors safely.
    }
  }
  return DEFAULT_LOADING_SCREEN_THEME
}

export type StartupStage =
  | 'initializing'
  | 'loading_modules'
  | 'restoring_session'
  | 'connecting'
  | 'verifying_security'
  | 'syncing'
  | 'ready'
  | 'error'

export type StartupStageMeta = {
  stage: StartupStage
  progress: number
  order: number
  headingLead: string
  headingAccent: string
  statusText: string
  subSteps: string
  activePill: 'security' | 'integrity' | 'initialization' | 'all'
}

export const STARTUP_STAGE_META: Record<StartupStage, StartupStageMeta> = {
  initializing: {
    stage: 'initializing',
    progress: 12,
    order: 0,
    headingLead: 'Opening your',
    headingAccent: 'encrypted device...',
    statusText: 'Initializing SA Chat...',
    subSteps: 'Decrypting · Verifying · Preparing',
    activePill: 'initialization',
  },
  loading_modules: {
    stage: 'loading_modules',
    progress: 26,
    order: 1,
    headingLead: 'Opening your',
    headingAccent: 'encrypted device...',
    statusText: 'Preparing encryption engine...',
    subSteps: 'Decrypting · Verifying · Preparing',
    activePill: 'initialization',
  },
  restoring_session: {
    stage: 'restoring_session',
    progress: 40,
    order: 2,
    headingLead: 'Opening your',
    headingAccent: 'encrypted device...',
    statusText: 'Restoring your secure session...',
    subSteps: 'Decrypting · Verifying · Preparing',
    activePill: 'security',
  },
  connecting: {
    stage: 'connecting',
    progress: 56,
    order: 3,
    headingLead: 'Opening your',
    headingAccent: 'encrypted device...',
    statusText: 'Connecting securely...',
    subSteps: 'Decrypting · Verifying · Preparing',
    activePill: 'security',
  },
  verifying_security: {
    stage: 'verifying_security',
    progress: 72,
    order: 4,
    headingLead: 'Opening your',
    headingAccent: 'encrypted device...',
    statusText: 'Verifying device integrity...',
    subSteps: 'Decrypting · Verifying · Preparing',
    activePill: 'integrity',
  },
  syncing: {
    stage: 'syncing',
    progress: 88,
    order: 5,
    headingLead: 'Opening your',
    headingAccent: 'encrypted device...',
    statusText: 'Synchronizing encrypted conversations...',
    subSteps: 'Decrypting · Verifying · Preparing',
    activePill: 'integrity',
  },
  ready: {
    stage: 'ready',
    progress: 100,
    order: 6,
    headingLead: 'Welcome to',
    headingAccent: 'SA Chat',
    statusText: 'Preparing your workspace...',
    subSteps: 'Encrypted · Verified · Ready',
    activePill: 'all',
  },
  error: {
    stage: 'error',
    progress: 0,
    order: -1,
    headingLead: 'Could not open',
    headingAccent: 'your encrypted device',
    statusText: 'Startup encountered a problem.',
    subSteps: 'Your encrypted keys remain safe on this device.',
    activePill: 'security',
  },
}

export const PREVIEW_STAGE_SEQUENCE: readonly StartupStage[] = [
  'initializing',
  'loading_modules',
  'restoring_session',
  'connecting',
  'verifying_security',
  'syncing',
  'ready',
]

export function advanceStartupStage(current: StartupStage, next: StartupStage): StartupStage {
  if (next === 'error') return 'error'
  if (current === 'error') return next
  if (next === 'initializing') return current
  const currentMeta = STARTUP_STAGE_META[current]
  const nextMeta = STARTUP_STAGE_META[next]
  return nextMeta.order >= currentMeta.order ? next : current
}

export function clampStartupProgress(value: number, stage: StartupStage): number {
  if (!Number.isFinite(value)) return STARTUP_STAGE_META[stage].progress
  const clamped = Math.max(0, Math.min(100, Math.round(value)))
  if (stage !== 'ready' && clamped >= 100) return 99
  return clamped
}
