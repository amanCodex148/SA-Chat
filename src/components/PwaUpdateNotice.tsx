import { RefreshCw, AlertCircle } from 'lucide-react'
import type { PwaUpdateState } from '../pwaUpdate'

type Props = {
  state: PwaUpdateState
  onUpdateNow: () => void
  onLater: () => void
  onRetry: () => void
}

export function PwaUpdateNotice({ state, onUpdateNow, onLater, onRetry }: Props) {
  if (state.status === 'idle' || state.status === 'dismissed') return null

  return (
    <aside
      className={`pwa-update-notice ${state.status === 'error' ? 'pwa-update-error' : ''}`}
      role={state.status === 'error' ? 'alert' : 'status'}
      aria-live="polite"
      data-pwa-update-status={state.status}
    >
      <div className="pwa-update-copy">
        {state.status === 'error' ? (
          <>
            <AlertCircle size={15} aria-hidden="true" />
            <div>
              <strong>Update could not be completed.</strong>
              <small>{state.errorMessage || 'Please try again.'}</small>
            </div>
          </>
        ) : state.status === 'updating' ? (
          <>
            <RefreshCw size={15} aria-hidden="true" />
            <div>
              <strong>Updating SA Chat...</strong>
              <small>Activating the new version and reloading safely.</small>
            </div>
          </>
        ) : (
          <>
            <RefreshCw size={15} aria-hidden="true" />
            <div>
              <strong>New update available</strong>
              <small>A newer version of SA Chat is ready.</small>
            </div>
          </>
        )}
      </div>

      <div className="pwa-update-actions">
        {state.status === 'update_available' && (
          <>
            <button type="button" className="chat-header-action pwa-update-btn-primary" onClick={onUpdateNow}>
              Update now
            </button>
            <button type="button" className="chat-header-action" onClick={onLater}>
              Later
            </button>
          </>
        )}
        {state.status === 'error' && (
          <>
            {state.hasWaitingWorker && (
              <button type="button" className="chat-header-action pwa-update-btn-primary" onClick={onRetry}>
                Retry
              </button>
            )}
            <button type="button" className="chat-header-action" onClick={onLater}>
              Later
            </button>
          </>
        )}
      </div>
    </aside>
  )
}
