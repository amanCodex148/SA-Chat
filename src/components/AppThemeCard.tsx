import type { CSSProperties } from 'react'
import { Check, Eye } from 'lucide-react'
import type { AppThemeDefinition } from '../themes/appThemes'

type AppThemeCardProps = {
  theme: AppThemeDefinition
  isSelected: boolean
  isPreviewing: boolean
  onPreview: (themeId: AppThemeDefinition['id']) => void
  onApply: (themeId: AppThemeDefinition['id']) => void
}

export function AppThemeCard({
  theme,
  isSelected,
  isPreviewing,
  onPreview,
  onApply,
}: AppThemeCardProps) {
  const cardVars = {
    '--card-accent': theme.tokens.accent,
    '--card-secondary': theme.tokens.accentHover,
    '--card-bg': theme.tokens.bgPrimary,
    '--card-surface': theme.tokens.surface,
    '--card-border': theme.tokens.borderPrimary,
    '--card-text': theme.tokens.textPrimary,
    '--card-bubble-in': theme.tokens.bubbleIncoming,
    '--card-bubble-out': theme.tokens.bubbleOutgoing,
  } as CSSProperties

  return (
    <article
      className={`lss-card ${isSelected || isPreviewing ? 'is-selected' : ''}`}
      style={cardVars}
      data-app-theme-card={theme.id}
    >
      <div className="ats-mini-chat" aria-hidden="true">
        <div className="ats-mini-sidebar">
          <div className="ats-mini-line is-accent" />
          <div className="ats-mini-line" />
          <div className="ats-mini-line is-short" />
          <div className="ats-mini-line" />
        </div>
        <div className="ats-mini-main">
          <div className="ats-mini-bubbles">
            <div className="ats-mini-bubble" />
            <div className="ats-mini-bubble is-out" />
          </div>
          <div className="ats-mini-composer">
            <div className="ats-mini-line is-short" />
            <span className="ats-mini-send" />
          </div>
        </div>
        {theme.badge && <span className="lss-thumb-badge">{theme.badge}</span>}
      </div>

      <div className="lss-card-meta">
        <div className="lss-card-title-row">
          <strong>{theme.name}</strong>
          {isSelected ? (
            <span className="lss-selected-dot">
              <Check size={12} strokeWidth={2.6} />
              Active
            </span>
          ) : isPreviewing ? (
            <span className="lss-selected-dot">
              <Eye size={12} />
              Preview
            </span>
          ) : null}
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
