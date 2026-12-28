import { useEffect, useRef, useState } from 'react'
import { CheckCircle2, Download, Share, Smartphone } from 'lucide-react'
import {
  createPwaInstallController,
  getInstallUiMode,
  type PwaInstallController,
  type PwaInstallState,
} from '../pwaInstall'

export function InstallAppSection() {
  const controllerRef = useRef<PwaInstallController | null>(null)
  const [installState, setInstallState] = useState<PwaInstallState>(() => ({
    isInstalled: false,
    isStandalone: false,
    canInstall: false,
    isIOS: false,
    showIOSInstructions: false,
    installStatus: 'idle',
    errorMessage: '',
  }))
  const [showIosGuide, setShowIosGuide] = useState(false)

  useEffect(() => {
    const controller = createPwaInstallController()
    controllerRef.current = controller
    setInstallState(controller.getState())
    const unsubscribe = controller.subscribe((next) => setInstallState(next))
    return () => {
      unsubscribe()
      controller.dispose()
      controllerRef.current = null
    }
  }, [])

  const mode = getInstallUiMode(installState)

  return (
    <div className="chat-settings-section pwa-install-section" data-pwa-install-mode={mode}>
      <h3>Install SA Chat</h3>

      {mode === 'installed' && (
        <div className="pwa-install-status" role="status">
          <CheckCircle2 size={15} aria-hidden="true" />
          <div>
            <strong>SA Chat is installed</strong>
            <small>Launch SA Chat from your device’s apps or home screen.</small>
          </div>
        </div>
      )}

      {mode === 'prompt_available' && (
        <>
          <p className="reaction-settings-help">
            Get a dedicated SA Chat app on your device. Open conversations in a separate window and access SA Chat
            from your desktop or home screen.
          </p>
          <div className="notification-action-buttons">
            <button
              type="button"
              className="chat-header-action pwa-install-btn"
              disabled={installState.installStatus === 'prompting'}
              onClick={() => void controllerRef.current?.install()}
            >
              <Download size={14} aria-hidden="true" />{' '}
              {installState.installStatus === 'prompting' ? 'Opening prompt…' : 'Install SA Chat'}
            </button>
          </div>
        </>
      )}

      {mode === 'ios_instructions' && (
        <>
          <p className="reaction-settings-help">
            Add SA Chat to your Home Screen in Safari to launch it like a dedicated app.
          </p>
          <div className="notification-action-buttons">
            <button
              type="button"
              className="chat-header-action"
              aria-expanded={showIosGuide}
              onClick={() => setShowIosGuide((open) => !open)}
            >
              <Share size={14} aria-hidden="true" />{' '}
              {showIosGuide ? 'Hide instructions' : 'Add SA Chat to Home Screen'}
            </button>
          </div>
          {showIosGuide && (
            <ol className="pwa-ios-steps" role="status">
              <li>Open SA Chat in Safari.</li>
              <li>Tap the Share button.</li>
              <li>Select <strong>Add to Home Screen</strong>.</li>
              <li>Confirm <strong>Add</strong>.</li>
              <li>Launch SA Chat using the new home-screen icon.</li>
            </ol>
          )}
        </>
      )}

      {mode === 'unsupported' && (
        <div className="pwa-install-status pwa-install-muted" role="status">
          <Smartphone size={15} aria-hidden="true" />
          <div>
            <strong>Install depends on browser support</strong>
            <small>
              {installState.installStatus === 'accepted'
                ? 'Waiting for your browser to confirm installation.'
                : installState.installStatus === 'dismissed'
                  ? 'Installation prompt dismissed. You can install later from your browser menu when available.'
                  : 'Use Microsoft Edge or Google Chrome on desktop or Android to install SA Chat, or use Safari’s Add to Home Screen on iOS.'}
            </small>
          </div>
        </div>
      )}

      {installState.installStatus === 'error' && installState.errorMessage && (
        <p className="reaction-settings-help" role="alert">
          {installState.errorMessage}
        </p>
      )}
    </div>
  )
}
