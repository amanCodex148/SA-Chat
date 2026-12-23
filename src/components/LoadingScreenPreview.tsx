import { useEffect, useState } from 'react'
import { ArrowLeft, Check, RotateCcw } from 'lucide-react'
import {
  getLoadingScreenTheme,
  type LoadingScreenThemeId,
  PREVIEW_STAGE_SEQUENCE,
  type StartupStage,
} from '../loadingScreenThemes'
import { DynamicLoadingScreen } from './DynamicLoadingScreen'

type LoadingScreenPreviewProps = {
  themeId: LoadingScreenThemeId
  isCurrentActive: boolean
  onClose: () => void
  onApply: (themeId: LoadingScreenThemeId) => void
}

export function LoadingScreenPreview({
  themeId,
  isCurrentActive,
  onClose,
  onApply,
}: LoadingScreenPreviewProps) {
  const [stageIndex, setStageIndex] = useState(0)
  const theme = getLoadingScreenTheme(themeId)
  const currentStage: StartupStage = PREVIEW_STAGE_SEQUENCE[stageIndex] ?? 'initializing'

  useEffect(() => {
    setStageIndex(0)
  }, [themeId])

  useEffect(() => {
    const isLast = stageIndex >= PREVIEW_STAGE_SEQUENCE.length - 1
    const delay = isLast ? 2000 : 1050
    const timer = window.setTimeout(() => {
      setStageIndex((prev) => (prev >= PREVIEW_STAGE_SEQUENCE.length - 1 ? 0 : prev + 1))
    }, delay)
    return () => window.clearTimeout(timer)
  }, [stageIndex])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        onClose()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [onClose])

  return (
    <div
      className="dls-preview-shell"
      data-testid="loading-screen-preview"
      data-loading-theme={theme.id}
    >
      <div className="dls-preview-bar">
        <button type="button" className="dls-btn" onClick={onClose}>
          <ArrowLeft size={14} />
          Back to Studio
        </button>

        <span className="dls-preview-pill">
          Live preview · {theme.name}
        </span>

        <div className="dls-preview-actions">
          <button
            type="button"
            className="dls-btn"
            onClick={() => setStageIndex(0)}
            aria-label="Replay preview animation"
          >
            <RotateCcw size={14} />
            Replay
          </button>
          <button
            type="button"
            className="dls-btn dls-btn-primary"
            disabled={isCurrentActive}
            onClick={() => onApply(themeId)}
          >
            <Check size={14} />
            {isCurrentActive ? 'Active theme' : 'Apply theme'}
          </button>
        </div>
      </div>

      <DynamicLoadingScreen
        themeId={themeId}
        stage={currentStage}
        isPreview
      />
    </div>
  )
}
