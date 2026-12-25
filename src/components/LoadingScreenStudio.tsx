import { useEffect, useState } from 'react'
import { RotateCcw, X } from 'lucide-react'
import {
  DEFAULT_LOADING_SCREEN_THEME,
  getLoadingScreenTheme,
  LOADING_SCREEN_THEMES,
  type LoadingScreenThemeId,
} from '../loadingScreenThemes'
import { LoadingScreenPreview } from './LoadingScreenPreview'
import { LoadingScreenThemeCard } from './LoadingScreenThemeCard'
import { useLoadingScreenTheme } from './LoadingScreenThemeContext'

type LoadingScreenStudioProps = {
  open: boolean
  onClose: () => void
}

export function LoadingScreenStudio({ open, onClose }: LoadingScreenStudioProps) {
  const { themeId, setThemeId, resetToDefault } = useLoadingScreenTheme()
  const [previewThemeId, setPreviewThemeId] = useState<LoadingScreenThemeId | null>(null)
  const [feedback, setFeedback] = useState('')

  useEffect(() => {
    if (!open) {
      setPreviewThemeId(null)
      setFeedback('')
    }
  }, [open])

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

  const handleApply = (nextId: LoadingScreenThemeId) => {
    const applied = setThemeId(nextId)
    const meta = getLoadingScreenTheme(applied)
    setFeedback(`${meta.name} saved. It will appear on your next startup.`)
  }

  const handleReset = () => {
    const applied = resetToDefault()
    const meta = getLoadingScreenTheme(applied)
    setFeedback(`Reset to default (${meta.name}).`)
  }

  if (previewThemeId) {
    return (
      <LoadingScreenPreview
        themeId={previewThemeId}
        isCurrentActive={themeId === previewThemeId}
        onClose={() => setPreviewThemeId(null)}
        onApply={(nextId) => {
          handleApply(nextId)
        }}
      />
    )
  }

  return (
    <div
      className="lss-scrim"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <section
        className="lss-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="loading-screen-studio-title"
      >
        <div className="lss-header">
          <div>
            <span className="lss-eyebrow">Settings · Theme</span>
            <h2 id="loading-screen-studio-title">Loading Screen Studio</h2>
            <p className="lss-subtitle">Make every startup feel like yours.</p>
          </div>
          <button
            type="button"
            className="icon-btn"
            aria-label="Close Loading Screen Studio"
            onClick={onClose}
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
          {LOADING_SCREEN_THEMES.map((theme) => (
            <LoadingScreenThemeCard
              key={theme.id}
              theme={theme}
              isSelected={themeId === theme.id}
              onPreview={setPreviewThemeId}
              onApply={handleApply}
            />
          ))}
        </div>

        <div className="lss-footer">
          <button
            type="button"
            className="dls-btn"
            disabled={themeId === DEFAULT_LOADING_SCREEN_THEME}
            onClick={handleReset}
          >
            <RotateCcw size={14} />
            Reset to Default
          </button>
          <button type="button" className="dls-btn dls-btn-primary" onClick={onClose}>
            Done
          </button>
        </div>
      </section>
    </div>
  )
}
