import { useEffect, type CSSProperties } from 'react'
import { Check, X } from 'lucide-react'
import { getAppTheme, type AppThemeId } from '../themes/appThemes'

type AppThemePreviewProps = {
  previewThemeId: AppThemeId
  isAlreadyApplied: boolean
  onCancel: () => void
  onApply: (themeId: AppThemeId) => void
}

export function AppThemePreview({
  previewThemeId,
  isAlreadyApplied,
  onCancel,
  onApply,
}: AppThemePreviewProps) {
  const theme = getAppTheme(previewThemeId)

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        onCancel()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [onCancel])

  const barStyle = {
    '--preview-accent': theme.tokens.accent,
    '--dls-accent': theme.tokens.accent,
    '--dls-accent-strong': theme.tokens.accentHover,
    '--dls-glass-bg': 'rgba(255, 255, 255, 0.08)',
    '--dls-glass-border': 'rgba(255, 255, 255, 0.22)',
    '--dls-text': '#f4f4f5',
  } as CSSProperties

  return (
    <div
      className="ats-preview-bar"
      style={barStyle}
      role="region"
      aria-label={`Previewing ${theme.name} theme`}
      data-testid="app-theme-preview-bar"
    >
      <span className="ats-preview-label">
        <span className="ats-preview-dot" aria-hidden="true" />
        Previewing: {theme.name}
      </span>

      <div className="ats-preview-actions">
        <button type="button" className="dls-btn" onClick={onCancel}>
          <X size={14} />
          Cancel
        </button>
        <button
          type="button"
          className="dls-btn dls-btn-primary"
          disabled={isAlreadyApplied}
          onClick={() => onApply(previewThemeId)}
        >
          <Check size={14} />
          {isAlreadyApplied ? 'Applied' : 'Apply theme'}
        </button>
      </div>
    </div>
  )
}
