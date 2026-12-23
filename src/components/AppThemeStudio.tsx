import { useEffect, useState } from 'react'
import { RotateCcw, X } from 'lucide-react'
import {
  APP_THEMES,
  type AppThemeId,
  DEFAULT_APP_THEME,
  getAppTheme,
} from '../themes/appThemes'
import { AppThemeCard } from './AppThemeCard'
import { useAppTheme } from './AppThemeContext'
import { AppThemePreview } from './AppThemePreview'

type AppThemeStudioProps = {
  open: boolean
  onClose: () => void
}

export function AppThemeStudio({ open, onClose }: AppThemeStudioProps) {
  const {
    themeId,
    previewThemeId,
    applyTheme,
    previewTheme,
    cancelPreview,
    resetToDefault,
  } = useAppTheme()
  const [feedback, setFeedback] = useState('')

  useEffect(() => {
    if (!open) {
      cancelPreview()
      setFeedback('')
    }
  }, [open, cancelPreview])

  useEffect(() => {
    if (!open || previewThemeId) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        onClose()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [open, previewThemeId, onClose])

  if (!open) return null

  const handleApply = (nextId: AppThemeId) => {
    const applied = applyTheme(nextId)
    const meta = getAppTheme(applied)
    setFeedback(`${meta.name} applied across SA Chat.`)
  }

  const handleReset = () => {
    const applied = resetToDefault()
    const meta = getAppTheme(applied)
    setFeedback(`Reset to default (${meta.name}).`)
  }

  const handleClose = () => {
    cancelPreview()
    onClose()
  }

  // While previewing, hide the modal scrim so the user can inspect the real themed app!
  if (previewThemeId) {
    return (
      <AppThemePreview
        previewThemeId={previewThemeId}
        isAlreadyApplied={themeId === previewThemeId}
        onCancel={() => cancelPreview()}
        onApply={handleApply}
      />
    )
  }

  return (
    <div
      className="lss-scrim"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) handleClose()
      }}
    >
      <section
        className="lss-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="app-theme-studio-title"
      >
        <div className="lss-header">
          <div>
            <span className="lss-eyebrow">Settings · Theme</span>
            <h2 id="app-theme-studio-title">Application Theme Studio</h2>
            <p className="lss-subtitle">Personalize the appearance of your entire SA Chat experience.</p>
          </div>
          <button
            type="button"
            className="icon-btn"
            aria-label="Close Application Theme Studio"
            onClick={handleClose}
          >
            <X size={18} />
          </button>
        </div>

        {feedback && (
          <div className="lss-toast" role="status" aria-live="polite">
            {feedback}
          </div>
        )}

        <div className="lss-grid">
          {APP_THEMES.map((theme) => (
            <AppThemeCard
              key={theme.id}
              theme={theme}
              isSelected={themeId === theme.id}
              isPreviewing={previewThemeId === theme.id}
              onPreview={(id) => {
                setFeedback('')
                previewTheme(id)
              }}
              onApply={handleApply}
            />
          ))}
        </div>

        <div className="lss-footer">
          <button
            type="button"
            className="dls-btn"
            disabled={themeId === DEFAULT_APP_THEME}
            onClick={handleReset}
          >
            <RotateCcw size={14} />
            Reset to Default
          </button>
          <button type="button" className="dls-btn dls-btn-primary" onClick={handleClose}>
            Done
          </button>
        </div>
      </section>
    </div>
  )
}
