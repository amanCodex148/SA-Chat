import type { CSSProperties } from 'react'
import { Check, Eye } from 'lucide-react'
import type { LoadingScreenThemeDefinition } from '../loadingScreenThemes'

type LoadingScreenThemeCardProps = {
  theme: LoadingScreenThemeDefinition
  isSelected: boolean
  onPreview: (themeId: LoadingScreenThemeDefinition['id']) => void
  onApply: (themeId: LoadingScreenThemeDefinition['id']) => void
}

export function LoadingScreenThemeCard({
  theme,
  isSelected,
  onPreview,
  onApply,
}: LoadingScreenThemeCardProps) {
  const cardVars = {
    '--card-accent': theme.accentHex,
    '--card-secondary': theme.secondaryHex,
    '--card-bg': theme.bgHex,
  } as CSSProperties

  return (
    <article
      className={`lss-card ${isSelected ? 'is-selected' : ''}`}
      style={cardVars}
      data-theme-card={theme.id}
    >
      <div className="lss-thumb" aria-hidden="true">
        <div className="lss-thumb-ring" />
        <div className="lss-thumb-logo">SA</div>
        <div className="lss-thumb-bar"><span /></div>
        {theme.badge && <span className="lss-thumb-badge">{theme.badge}</span>}
      </div>

      <div className="lss-card-meta">
        <div className="lss-card-title-row">
          <strong>{theme.name}</strong>
          {isSelected && (
            <span className="lss-selected-dot">
              <Check size={12} strokeWidth={2.6} />
              Active
            </span>
          )}
        </div>
        <p>{theme.description}</p>
      </div>

      <div className="lss-card-actions">
        <button
          type="button"
          className="lss-card-btn"
          onClick={() => onPreview(theme.id)}
        >
          <Eye size={13} />
          Preview
        </button>
        <button
          type="button"
          className="lss-card-btn is-apply"
          disabled={isSelected}
          onClick={() => onApply(theme.id)}
        >
          {isSelected ? 'Applied' : 'Apply'}
        </button>
      </div>
    </article>
  )
}
