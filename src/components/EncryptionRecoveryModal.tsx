import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import {
  AlertTriangle,
  CheckCircle2,
  ClipboardPaste,
  CloudUpload,
  Copy,
  Eye,
  EyeOff,
  FileKey2,
  KeyRound,
  LockKeyhole,
  LogOut,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  X,
} from 'lucide-react'
import {
  RecoveryOperationError,
  type DestructiveBackupResetPrompts,
  type DestructiveBackupResetResult,
  type LostRecoveryResetPrompts,
  type LostRecoveryResetResult,
  type RecoveryKeyReplacePrompts,
  type RecoveryOperationDiagnostic,
  type SecuritySetupStatus,
} from '../matrixSecuritySetup'
import {
  describeKeyBackupState,
  labelForKeyBackupState,
  type BackupSetupResult,
  type KeyBackupSnapshot,
  type RecoveryProgress,
  type RecoveryProgressStage,
} from '../matrixKeyBackup'

type Props = {
  open: boolean
  connected: boolean
  busy: boolean
  backupSnapshot: KeyBackupSnapshot | null
  recoveryProgress: RecoveryProgress
  securitySetupStatus?: SecuritySetupStatus | null
  otherTrustedDeviceCount?: number
  initialTab?: 'recovery_key' | 'passphrase' | 'file' | 'manage'
  recoveryKeyFilePassphrase: string
  recoveryKeyFileStatus: string
  onRecoveryKeyFilePassphraseChange: (value: string) => void
  onClose: () => void
  onRefreshBackup: () => Promise<KeyBackupSnapshot | null>
  onSetupAndUploadBackup: (unlockCredential?: { recoveryKey?: string; passphrase?: string }) => Promise<BackupSetupResult>
  onRestoreWithRecoveryKey: (encodedKey: string) => Promise<RecoveryProgress>
  onRestoreWithPassphrase: (passphrase: string) => Promise<RecoveryProgress>
  onAddRecoveryPassphrase: (existingRecoveryKey: string, newPassphrase: string) => Promise<void>
  onReplaceRecoveryKey?: (prompts: RecoveryKeyReplacePrompts) => Promise<SecuritySetupStatus>
  onResetLostRecoveryKey?: (prompts: LostRecoveryResetPrompts) => Promise<LostRecoveryResetResult>
  onReplaceKeyBackupDestructively?: (prompts: DestructiveBackupResetPrompts) => Promise<DestructiveBackupResetResult>
  onOpenVerification: () => void
  onOpenSecuritySetup: () => void
  onExportKeyFile: () => Promise<void>
  onImportKeyFile: (file: File | undefined) => Promise<void>
  onSignOut: () => void
  settingsSlot?: ReactNode
}

const ORDERED_STAGES: Array<{ id: RecoveryProgressStage; label: string }> = [
  { id: 'checking', label: 'Checking backup' },
  { id: 'validating', label: 'Validating credentials' },
  { id: 'unlocking', label: 'Unlocking backup key' },
  { id: 'downloading', label: 'Downloading keys' },
  { id: 'restoring', label: 'Restoring & decrypting' },
  { id: 'finalizing', label: 'Completed' },
]

function stageIndex(stage: RecoveryProgressStage): number {
  if (stage === 'done') return ORDERED_STAGES.length - 1
  const found = ORDERED_STAGES.findIndex((entry) => entry.id === stage)
  return found
}

export function EncryptionRecoveryModal({
  open,
  connected,
  busy,
  backupSnapshot,
  recoveryProgress,
  securitySetupStatus = null,
  otherTrustedDeviceCount = 0,
  initialTab = 'recovery_key',
  recoveryKeyFilePassphrase,
  recoveryKeyFileStatus,
  onRecoveryKeyFilePassphraseChange,
  onClose,
  onRefreshBackup,
  onSetupAndUploadBackup,
  onRestoreWithRecoveryKey,
  onRestoreWithPassphrase,
  onAddRecoveryPassphrase,
  onReplaceRecoveryKey,
  onResetLostRecoveryKey,
  onReplaceKeyBackupDestructively,
  onOpenVerification,
  onOpenSecuritySetup,
  onExportKeyFile,
  onImportKeyFile,
  onSignOut,
  settingsSlot,
}: Props) {
  const [activeTab, setActiveTab] = useState<'recovery_key' | 'passphrase' | 'file' | 'manage'>(initialTab)
  const [recoveryKeyInput, setRecoveryKeyInput] = useState('')
  const [showRecoveryKey, setShowRecoveryKey] = useState(false)
  const [passphraseInput, setPassphraseInput] = useState('')
  const [showPassphrase, setShowPassphrase] = useState(false)
  const [showMigrationForm, setShowMigrationForm] = useState(false)
  const [migrationRecoveryKey, setMigrationRecoveryKey] = useState('')
  const [migrationPassphrase, setMigrationPassphrase] = useState('')
  const [migrationConfirmPassphrase, setMigrationConfirmPassphrase] = useState('')
  const [showMigrationSecrets, setShowMigrationSecrets] = useState(false)
  const [managePrompt, setManagePrompt] = useState<
    | { type: 'new-recovery-key'; mode: 'replace' | 'reset' }
    | { type: 'existing-recovery-key'; secretName: string; errorMessage?: string }
    | null
  >(null)
  const [generatedKeyOnce, setGeneratedKeyOnce] = useState('')
  const [savedNewKeyAck, setSavedNewKeyAck] = useState(false)
  const [existingKeyPromptInput, setExistingKeyPromptInput] = useState('')
  const [showExistingKeyPrompt, setShowExistingKeyPrompt] = useState(false)
  const [showResetPanel, setShowResetPanel] = useState(false)
  const [resetAck, setResetAck] = useState(false)
  const [resetTypedConfirm, setResetTypedConfirm] = useState('')
  const [showBackupDeletePanel, setShowBackupDeletePanel] = useState(false)
  const [backupDeleteAck, setBackupDeleteAck] = useState(false)
  const [backupDeleteCrossSigningAck, setBackupDeleteCrossSigningAck] = useState(false)
  const [backupDeleteTypedConfirm, setBackupDeleteTypedConfirm] = useState('')
  const [allowPassphraseReplacement, setAllowPassphraseReplacement] = useState(false)
  const [manageWarnings, setManageWarnings] = useState<string[]>([])
  const [operationDiagnostic, setOperationDiagnostic] = useState<RecoveryOperationDiagnostic | null>(null)
  const [clipboardNotice, setClipboardNotice] = useState('')
  const pendingManagePrompt = useRef<{ resolve: (value: string | boolean | null) => void } | null>(null)
  const mountedRef = useRef(true)
  const dialogRef = useRef<HTMLElement>(null)
  const previousFocusRef = useRef<HTMLElement | null>(null)
  const clipboardTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [workingAction, setWorkingAction] = useState(false)
  const [actionError, setActionError] = useState('')
  const [actionNotice, setActionNotice] = useState('')
  const keyImportInput = useRef<HTMLInputElement>(null)

  function clearClipboardTimer() {
    if (clipboardTimerRef.current !== null) {
      clearTimeout(clipboardTimerRef.current)
      clipboardTimerRef.current = null
    }
  }

  function clearAllSensitiveState() {
    setRecoveryKeyInput('')
    setPassphraseInput('')
    setMigrationRecoveryKey('')
    setMigrationPassphrase('')
    setMigrationConfirmPassphrase('')
    setGeneratedKeyOnce('')
    setSavedNewKeyAck(false)
    setExistingKeyPromptInput('')
    setShowRecoveryKey(false)
    setShowPassphrase(false)
    setShowMigrationSecrets(false)
    setShowExistingKeyPrompt(false)
    setAllowPassphraseReplacement(false)
    setClipboardNotice('')
    clearClipboardTimer()
  }

  // F-04: Always settle pending prompt promises and clear sensitive state on unmount or close.
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      clearClipboardTimer()
      const pending = pendingManagePrompt.current
      pendingManagePrompt.current = null
      pending?.resolve(null)
    }
  }, [])

  useEffect(() => {
    if (!open) {
      const pending = pendingManagePrompt.current
      pendingManagePrompt.current = null
      pending?.resolve(null)
      setManagePrompt(null)
      clearAllSensitiveState()
      setOperationDiagnostic(null)
      if (previousFocusRef.current) {
        previousFocusRef.current.focus()
        previousFocusRef.current = null
      }
      return
    }
    previousFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    setActiveTab(initialTab)
    setActionError('')
    setActionNotice('')
    setOperationDiagnostic(null)
    if (connected) {
      void onRefreshBackup()
    }
  }, [open, initialTab, connected])

  // F-02: Warn before unloading the tab while a recovery mutation is actively running.
  useEffect(() => {
    if (!open || !workingAction || activeTab !== 'manage') return
    const handleBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault()
      event.returnValue = ''
    }
    window.addEventListener('beforeunload', handleBeforeUnload)
    return () => window.removeEventListener('beforeunload', handleBeforeUnload)
  }, [open, workingAction, activeTab])

  // F-10: Escape handling (only when idle) and focus trapping within the modal dialog.
  useEffect(() => {
    if (!open) return
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !workingAction && !busy && !recoveryProgress.active) {
        event.preventDefault()
        handleClose()
        return
      }
      if (event.key !== 'Tab') return
      const dialog = dialogRef.current
      if (!dialog) return
      const focusable = Array.from(
        dialog.querySelectorAll<HTMLElement>(
          'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
        ),
      ).filter((el) => el.offsetParent !== null)
      if (focusable.length === 0) return
      const first = focusable[0]
      const last = focusable[focusable.length - 1]
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault()
        last.focus()
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault()
        first.focus()
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [open, workingAction, busy, recoveryProgress.active])

  if (!open) return null

  const isWorking = workingAction || busy || recoveryProgress.active
  const state = backupSnapshot?.state ?? 'not_configured'
  const currentStageIdx = stageIndex(recoveryProgress.stage)

  function settleManagePrompt(value: string | boolean | null) {
    const pending = pendingManagePrompt.current
    pendingManagePrompt.current = null
    clearClipboardTimer()
    if (mountedRef.current) {
      setManagePrompt(null)
      setGeneratedKeyOnce('')
      setSavedNewKeyAck(false)
      setExistingKeyPromptInput('')
      setShowExistingKeyPrompt(false)
      setClipboardNotice('')
    }
    pending?.resolve(value)
  }

  function askManagePrompt(
    prompt:
      | { type: 'new-recovery-key'; mode: 'replace' | 'reset' }
      | { type: 'existing-recovery-key'; secretName: string; errorMessage?: string },
  ): Promise<string | boolean | null> {
    return new Promise((resolve) => {
      pendingManagePrompt.current = { resolve }
      if (mountedRef.current) {
        setManagePrompt(prompt)
      } else {
        pendingManagePrompt.current = null
        resolve(null)
      }
    })
  }

  function handleClose() {
    if (isWorking) return
    clearAllSensitiveState()
    setShowMigrationForm(false)
    setShowResetPanel(false)
    setResetAck(false)
    setResetTypedConfirm('')
    setShowBackupDeletePanel(false)
    setBackupDeleteAck(false)
    setBackupDeleteCrossSigningAck(false)
    setBackupDeleteTypedConfirm('')
    setManageWarnings([])
    setOperationDiagnostic(null)
    setActionError('')
    setActionNotice('')
    onClose()
  }

  async function copyGeneratedKeyOnce() {
    const copied = generatedKeyOnce
    if (!copied) return
    clearClipboardTimer()
    try {
      await navigator.clipboard?.writeText(copied)
      if (!mountedRef.current) return
      setClipboardNotice('Copied. Note: OS clipboard history may retain this key; we will attempt to clear it in 60s if unchanged, though clearing is not guaranteed.')
      clipboardTimerRef.current = setTimeout(() => {
        clipboardTimerRef.current = null
        void navigator.clipboard?.readText?.()
          .then((current) => {
            if (current === copied) {
              return navigator.clipboard?.writeText?.('')
            }
            return undefined
          })
          .catch(() => undefined)
      }, 60_000)
    } catch {
      if (mountedRef.current) {
        setActionError('Clipboard unavailable. Select and copy the key manually.')
      }
    }
  }

  async function handleReplaceRecoveryKey() {
    if (!onReplaceRecoveryKey) return
    setWorkingAction(true)
    setActionError('')
    setActionNotice('')
    setManageWarnings([])
    setOperationDiagnostic(null)
    try {
      await onReplaceRecoveryKey({
        ...(allowPassphraseReplacement ? { allowPassphraseReplacement: true } : {}),
        showNewRecoveryKey: async (key) => {
          if (!mountedRef.current) return false
          setGeneratedKeyOnce(key)
          setSavedNewKeyAck(false)
          return Boolean(await askManagePrompt({ type: 'new-recovery-key', mode: 'replace' }))
        },
        requestRecoveryKey: async (secretName, errorMessage) => {
          if (!mountedRef.current) return null
          setExistingKeyPromptInput('')
          const result = await askManagePrompt({
            type: 'existing-recovery-key',
            secretName,
            ...(errorMessage ? { errorMessage } : {}),
          })
          return typeof result === 'string' ? result : null
        },
      })
      if (!mountedRef.current) return
      setAllowPassphraseReplacement(false)
      setActionNotice('Recovery key replaced and verified under the new default key ID. Your cross-signing identity and encrypted backup were preserved.')
    } catch (error) {
      if (!mountedRef.current) return
      if (error instanceof RecoveryOperationError) {
        setOperationDiagnostic(error.diagnostic)
      }
      setActionError(error instanceof Error ? error.message : 'Could not replace the recovery key.')
    } finally {
      clearClipboardTimer()
      if (mountedRef.current) {
        setGeneratedKeyOnce('')
        setExistingKeyPromptInput('')
        setClipboardNotice('')
        setWorkingAction(false)
      }
    }
  }

  async function handleResetLostRecoveryKey() {
    if (!onResetLostRecoveryKey || !resetAck || resetTypedConfirm.trim().toUpperCase() !== 'RESET') return
    setWorkingAction(true)
    setActionError('')
    setActionNotice('')
    setManageWarnings([])
    setOperationDiagnostic(null)
    try {
      const result = await onResetLostRecoveryKey({
        confirmIrreversibleReset: true,
        showNewRecoveryKey: async (key) => {
          if (!mountedRef.current) return false
          setGeneratedKeyOnce(key)
          setSavedNewKeyAck(false)
          return Boolean(await askManagePrompt({ type: 'new-recovery-key', mode: 'reset' }))
        },
      })
      if (!mountedRef.current) return
      setManageWarnings(result.warnings)
      setOperationDiagnostic(result.diagnostic)
      setShowResetPanel(false)
      setResetAck(false)
      setResetTypedConfirm('')
      setActionNotice(
        result.diagnostic.state === 'new_key_installed_old_secrets_preserved'
          ? 'New default Secret Storage key installed. Existing cross-signing and backup secrets remain encrypted under the previous key and cannot be decrypted with the new key.'
          : result.preservedOldBackup
            ? 'Secret Storage access reset and verified. Your previous server key backup was left intact.'
            : 'Secret Storage access reset and verified.',
      )
    } catch (error) {
      if (!mountedRef.current) return
      if (error instanceof RecoveryOperationError) {
        setOperationDiagnostic(error.diagnostic)
      }
      setActionError(error instanceof Error ? error.message : 'Could not reset recovery configuration.')
    } finally {
      clearClipboardTimer()
      if (mountedRef.current) {
        setGeneratedKeyOnce('')
        setClipboardNotice('')
        setWorkingAction(false)
      }
    }
  }

  async function handleReplaceKeyBackupDestructively() {
    const needsCrossSigningAck = Boolean(securitySetupStatus?.identityExists && securitySetupStatus.cachedPrivateKeysCount < 3)
    if (
      !onReplaceKeyBackupDestructively
      || !backupDeleteAck
      || (needsCrossSigningAck && !backupDeleteCrossSigningAck)
      || backupDeleteTypedConfirm.trim().toUpperCase() !== 'DELETE BACKUP'
    ) return
    setWorkingAction(true)
    setActionError('')
    setActionNotice('')
    setManageWarnings([])
    setOperationDiagnostic(null)
    try {
      const result = await onReplaceKeyBackupDestructively({
        confirmPermanentBackupDeletion: true,
        ...(needsCrossSigningAck ? { acknowledgeCrossSigningUnchanged: backupDeleteCrossSigningAck } : {}),
      })
      if (!mountedRef.current) return
      setManageWarnings(result.warnings)
      setOperationDiagnostic(result.diagnostic)
      setShowBackupDeletePanel(false)
      setBackupDeleteAck(false)
      setBackupDeleteCrossSigningAck(false)
      setBackupDeleteTypedConfirm('')
      setActionNotice(
        `New encrypted server backup v${result.newBackupVersion ?? '?'} created and verified under your active default key. Previous server backup versions were deleted by matrix-js-sdk.`,
      )
    } catch (error) {
      if (!mountedRef.current) return
      if (error instanceof RecoveryOperationError) {
        setOperationDiagnostic(error.diagnostic)
      }
      setActionError(error instanceof Error ? error.message : 'Could not replace the encrypted key backup.')
    } finally {
      if (mountedRef.current) {
        setWorkingAction(false)
      }
    }
  }

  async function pasteRecoveryKey() {
    setActionError('')
    try {
      const text = await navigator.clipboard?.readText()
      if (!text || !text.trim()) {
        setActionError('Clipboard is empty. Paste your recovery key manually.')
        return
      }
      setRecoveryKeyInput(text.trim())
    } catch {
      setActionError('Clipboard access is unavailable. Paste your recovery key manually.')
    }
  }

  async function submitRecoveryKey(event: FormEvent) {
    event.preventDefault()
    if (!recoveryKeyInput.trim()) {
      setActionError('Enter your Matrix recovery key.')
      return
    }
    setWorkingAction(true)
    setActionError('')
    setActionNotice('')
    try {
      const result = await onRestoreWithRecoveryKey(recoveryKeyInput.trim())
      setRecoveryKeyInput('')
      setShowRecoveryKey(false)
      setActionNotice(result.message ?? 'Encrypted room keys restored.')
    } catch (error) {
      setActionError(error instanceof Error ? error.message : 'Could not restore chat history with this recovery key.')
    } finally {
      setWorkingAction(false)
    }
  }

  async function submitPassphrase(event: FormEvent) {
    event.preventDefault()
    if (!passphraseInput) {
      setActionError('Enter your encryption recovery passphrase.')
      return
    }
    setWorkingAction(true)
    setActionError('')
    setActionNotice('')
    try {
      const result = await onRestoreWithPassphrase(passphraseInput)
      setPassphraseInput('')
      setShowPassphrase(false)
      setActionNotice(result.message ?? 'Encrypted room keys restored.')
    } catch (error) {
      setActionError(error instanceof Error ? error.message : 'Could not unlock backup with that passphrase.')
    } finally {
      setWorkingAction(false)
    }
  }

  async function handleSetupOrUploadBackup() {
    setWorkingAction(true)
    setActionError('')
    setActionNotice('')
    try {
      const credential = activeTab === 'recovery_key' && recoveryKeyInput.trim()
        ? { recoveryKey: recoveryKeyInput.trim() }
        : activeTab === 'passphrase' && passphraseInput
          ? { passphrase: passphraseInput }
          : undefined
      const result = await onSetupAndUploadBackup(credential)
      if (credential) {
        setRecoveryKeyInput('')
        setPassphraseInput('')
      }
      setActionNotice(
        result.uploadedVerified
          ? `Server key backup ${result.version} verified with ${result.serverSessionCount} backed-up key session(s).`
          : `Server key backup ${result.version} is active. Remaining keys continue uploading in the background.`,
      )
    } catch (error) {
      setActionError(error instanceof Error ? error.message : 'Could not set up or verify encrypted key backup.')
    } finally {
      setWorkingAction(false)
    }
  }

  async function submitPassphraseMigration(event: FormEvent) {
    event.preventDefault()
    setActionError('')
    setActionNotice('')
    if (!migrationRecoveryKey.trim()) {
      setActionError('Enter your existing Matrix recovery key to unlock Secret Storage first.')
      return
    }
    if (migrationPassphrase.trim().length < 12) {
      setActionError('Choose an encryption recovery passphrase with at least 12 characters.')
      return
    }
    if (migrationPassphrase !== migrationConfirmPassphrase) {
      setActionError('Recovery passphrase confirmation does not match.')
      return
    }
    setWorkingAction(true)
    try {
      await onAddRecoveryPassphrase(migrationRecoveryKey.trim(), migrationPassphrase)
      setMigrationRecoveryKey('')
      setMigrationPassphrase('')
      setMigrationConfirmPassphrase('')
      setShowMigrationSecrets(false)
      setShowMigrationForm(false)
      setActionNotice('Added encryption recovery passphrase while keeping your existing recovery key active.')
    } catch (error) {
      setActionError(error instanceof Error ? error.message : 'Could not add recovery passphrase to Secret Storage.')
    } finally {
      setWorkingAction(false)
    }
  }

  return (
    <div
      className="modal-scrim account-scrim"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) handleClose()
      }}
    >
      <section
        ref={dialogRef}
        className="account-modal key-recovery-modal encryption-recovery-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="key-recovery-title"
      >
        <div className="modal-heading">
          <div>
            <span>MATRIX E2EE KEY BACKUP & RECOVERY</span>
            <h2 id="key-recovery-title">Encryption & Chat Recovery</h2>
          </div>
          <button
            className="icon-btn"
            type="button"
            aria-label="Close key recovery"
            disabled={isWorking}
            onClick={handleClose}
          >
            <X size={17} />
          </button>
        </div>

        <div className="backup-status-card" aria-live="polite">
          <div className="backup-status-top">
            <div>
              <span className="backup-status-label">Server Key Backup</span>
              <strong
                className={`backup-status-badge ${
                  state === 'enabled_verified'
                    ? 'is-ready'
                    : state === 'untrusted' || state === 'sync_error'
                      ? 'is-danger'
                      : 'is-warning'
                }`}
              >
                {labelForKeyBackupState(state)}
              </strong>
            </div>
            <button
              type="button"
              className="chat-header-action"
              disabled={!connected || isWorking}
              onClick={() => void onRefreshBackup()}
            >
              <RefreshCw size={13} /> Refresh
            </button>
          </div>
          <p className="backup-status-desc">{describeKeyBackupState(state, backupSnapshot)}</p>
          {backupSnapshot && (
            <div className="backup-metrics-grid">
              <div>
                <span>Backup version</span>
                <strong>{backupSnapshot.version ?? 'None'}</strong>
              </div>
              <div>
                <span>Backed-up keys</span>
                <strong>{backupSnapshot.serverSessionCount ?? '—'}</strong>
              </div>
              <div>
                <span>Local room keys</span>
                <strong>{backupSnapshot.localSessionCount ?? '—'}</strong>
              </div>
              <div>
                <span>Pending upload</span>
                <strong>{backupSnapshot.remainingToUpload ?? 0}</strong>
              </div>
              <div>
                <span>Secret Storage</span>
                <strong>
                  {!backupSnapshot.secretStorageReady
                    ? 'Not configured'
                    : backupSnapshot.secretStorageUnlocked
                      ? 'Unlocked'
                      : 'Locked'}
                </strong>
              </div>
              <div>
                <span>Backup key stored</span>
                <strong>
                  {backupSnapshot.backupSecretState === 'orphaned_old_key'
                    ? 'Protected by previous key'
                    : backupSnapshot.backupSecretStored
                      ? 'In Secret Storage'
                      : 'Missing'}
                </strong>
              </div>
              <div>
                <span>Recovery passphrase</span>
                <strong>
                  {backupSnapshot.passphraseConfigured
                    ? (backupSnapshot.backupSecretStored || !backupSnapshot.version
                      ? 'Configured'
                      : 'Metadata only (backup key missing)')
                    : 'Recovery key only'}
                </strong>
              </div>
              <div>
                <span>Last synced</span>
                <strong>{backupSnapshot.lastSyncedAt ? new Date(backupSnapshot.lastSyncedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : 'Pending'}</strong>
              </div>
              {backupSnapshot.lastRecoveredAt && (
                <div>
                  <span>Last recovered</span>
                  <strong>{new Date(backupSnapshot.lastRecoveredAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</strong>
                </div>
              )}
            </div>
          )}

          {state === 'untrusted' && (
            <div className="backup-action-row">
              <p className="auth-error" role="alert">
                <ShieldAlert size={14} /> SA Chat will not trust or replace an untrusted server backup automatically. Verify this device or review security setup first.
              </p>
              <div className="verification-flow-actions">
                <button type="button" className="chat-header-action" onClick={() => { handleClose(); onOpenVerification() }}>
                  Devices & verification
                </button>
                <button type="button" className="chat-header-action" onClick={() => { handleClose(); onOpenSecuritySetup() }}>
                  Cross-signing setup
                </button>
              </div>
            </div>
          )}

          {state !== 'untrusted' && (
            <div className="backup-action-row">
              <button
                type="button"
                className="chat-header-action"
                disabled={!connected || isWorking}
                onClick={() => void handleSetupOrUploadBackup()}
              >
                <CloudUpload size={14} />{' '}
                {state === 'not_configured'
                  ? 'Set up & upload key backup'
                  : state === 'enabled_verified'
                    ? 'Verify & upload room keys'
                    : 'Verify backup access'}
              </button>
              <button
                type="button"
                className="chat-header-action"
                disabled={isWorking}
                onClick={() => { handleClose(); onOpenVerification() }}
              >
                <ShieldCheck size={14} /> Verify another device
              </button>
              <button
                type="button"
                className="chat-header-action"
                disabled={isWorking}
                onClick={() => { handleClose(); onOpenSecuritySetup() }}
              >
                <ShieldCheck size={14} /> Cross-signing & Secret Storage
              </button>
            </div>
          )}
        </div>

        <div className="recovery-credentials-heading">
          <strong>Add or restore recovery credentials</strong>
        </div>

        <div className="verification-tabs" role="tablist" aria-label="Chat recovery method">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'recovery_key'}
            className={`verification-tab ${activeTab === 'recovery_key' ? 'is-active' : ''}`}
            disabled={isWorking}
            onClick={() => { setActiveTab('recovery_key'); setActionError('') }}
          >
            Recovery Key
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'passphrase'}
            className={`verification-tab ${activeTab === 'passphrase' ? 'is-active' : ''}`}
            disabled={isWorking}
            onClick={() => { setActiveTab('passphrase'); setActionError('') }}
          >
            Recovery Passphrase
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'file'}
            className={`verification-tab ${activeTab === 'file' ? 'is-active' : ''}`}
            disabled={isWorking}
            onClick={() => { setActiveTab('file'); setActionError('') }}
          >
            Key File & Settings
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'manage'}
            className={`verification-tab ${activeTab === 'manage' ? 'is-active' : ''}`}
            disabled={isWorking}
            onClick={() => { setActiveTab('manage'); setActionError('') }}
          >
            Replace / Reset Recovery Key
          </button>
        </div>

        {activeTab === 'recovery_key' && (
          <form className="recovery-method-panel" onSubmit={(event) => void submitRecoveryKey(event)}>
            {backupSnapshot?.backupSecretState === 'orphaned_old_key' && !backupSnapshot.matchesDecryptionKey && (
              <p className="recovery-hint-note" role="note">
                Your existing encrypted message backup{backupSnapshot.version ? ` v${backupSnapshot.version}` : ''} is still present on the homeserver, and its decryption secret is encrypted under a non-default (<strong>previous</strong>) Secret Storage key. Recover it using that previous recovery key below, import the backup decryption key directly, or verify from another trusted device; backup decryptability is not yet verified.
              </p>
            )}
            <p className="verification-muted">
              Enter your Matrix Security Key to unlock Secret Storage, restore your cross-signing trust, and decrypt historical conversations from your encrypted server backup.
            </p>
            <label className="key-recovery-passphrase">
              Matrix Recovery Key
              <div className="setup-secret-row">
                <input
                  type={showRecoveryKey ? 'text' : 'password'}
                  autoComplete="off"
                  spellCheck={false}
                  value={recoveryKeyInput}
                  onChange={(event) => setRecoveryKeyInput(event.target.value)}
                  placeholder="EsT… recovery key"
                  disabled={isWorking}
                />
                <button
                  type="button"
                  className="chat-header-action"
                  aria-label={showRecoveryKey ? 'Hide recovery key' : 'Show recovery key'}
                  onClick={() => setShowRecoveryKey((value) => !value)}
                  disabled={isWorking}
                >
                  {showRecoveryKey ? <EyeOff size={14} /> : <Eye size={14} />}
                </button>
                <button
                  type="button"
                  className="chat-header-action"
                  aria-label="Paste recovery key"
                  onClick={() => void pasteRecoveryKey()}
                  disabled={isWorking}
                >
                  <ClipboardPaste size={14} /> Paste
                </button>
              </div>
            </label>
            <div className="key-recovery-actions">
              <button
                type="submit"
                className="auth-submit"
                disabled={!connected || isWorking || !recoveryKeyInput.trim()}
              >
                <KeyRound size={15} /> {recoveryProgress.active ? 'Restoring…' : 'Restore encrypted chats'}
              </button>
            </div>
          </form>
        )}

        {activeTab === 'passphrase' && (
          <div className="recovery-method-panel">
            <p className="verification-muted">
              Use the recovery passphrase you configured for your encrypted account. This is separate from your SA Chat login password.
            </p>
            {backupSnapshot && !backupSnapshot.passphraseConfigured && (
              <p className="recovery-hint-note" role="note">
                This account currently does not have a PBKDF2 passphrase key stored in Secret Storage. You can restore with your Recovery Key or add a dual-recovery passphrase below.
              </p>
            )}
            {backupSnapshot && backupSnapshot.passphraseConfigured && backupSnapshot.version && !backupSnapshot.backupSecretStored && (
              <p className="recovery-hint-note" role="note">
                A recovery passphrase is configured, but server backup v{backupSnapshot.version} does not have its decryption key stored in Secret Storage. Import your backup recovery key on the Recovery Key tab or verify from another trusted device.
              </p>
            )}
            <form onSubmit={(event) => void submitPassphrase(event)}>
              <label className="key-recovery-passphrase">
                Encryption Recovery Passphrase
                <div className="setup-secret-row">
                  <input
                    type={showPassphrase ? 'text' : 'password'}
                    autoComplete="off"
                    spellCheck={false}
                    value={passphraseInput}
                    onChange={(event) => setPassphraseInput(event.target.value)}
                    placeholder="Enter your encryption recovery passphrase"
                    disabled={isWorking}
                  />
                  <button
                    type="button"
                    className="chat-header-action"
                    aria-label={showPassphrase ? 'Hide recovery passphrase' : 'Show recovery passphrase'}
                    onClick={() => setShowPassphrase((value) => !value)}
                    disabled={isWorking}
                  >
                    {showPassphrase ? <EyeOff size={14} /> : <Eye size={14} />}
                  </button>
                </div>
              </label>
              <div className="key-recovery-actions">
                <button
                  type="submit"
                  className="auth-submit"
                  disabled={!connected || isWorking || !passphraseInput}
                >
                  <LockKeyhole size={15} /> {recoveryProgress.active ? 'Restoring…' : 'Unlock & restore chats'}
                </button>
                {!showMigrationForm && (
                  <button
                    type="button"
                    className="chat-header-action"
                    disabled={!connected || isWorking}
                    onClick={() => { setShowMigrationForm(true); setActionError('') }}
                  >
                    {backupSnapshot?.passphraseConfigured ? 'Configure / add passphrase key' : 'Add recovery passphrase'}
                  </button>
                )}
              </div>
            </form>

            {showMigrationForm && (
              <form className="setup-key-panel migration-passphrase-panel" onSubmit={(event) => void submitPassphraseMigration(event)}>
                <h3><LockKeyhole size={15} /> Add dual-recovery passphrase</h3>
                <p>
                  Enter your existing Matrix recovery key once to re-encrypt Secret Storage under both your existing recovery key and a new passphrase. Existing backups and cross-signing keys are preserved.
                </p>
                <label className="key-recovery-passphrase">
                  Existing Recovery Key
                  <input
                    type={showMigrationSecrets ? 'text' : 'password'}
                    autoComplete="off"
                    spellCheck={false}
                    value={migrationRecoveryKey}
                    onChange={(event) => setMigrationRecoveryKey(event.target.value)}
                    placeholder="Existing Matrix recovery key"
                    disabled={isWorking}
                  />
                </label>
                <label className="key-recovery-passphrase">
                  New Encryption Recovery Passphrase (min 12 chars)
                  <input
                    type={showMigrationSecrets ? 'text' : 'password'}
                    autoComplete="new-password"
                    spellCheck={false}
                    value={migrationPassphrase}
                    onChange={(event) => setMigrationPassphrase(event.target.value)}
                    placeholder="At least 12 characters"
                    disabled={isWorking}
                  />
                </label>
                <label className="key-recovery-passphrase">
                  Confirm New Recovery Passphrase
                  <input
                    type={showMigrationSecrets ? 'text' : 'password'}
                    autoComplete="new-password"
                    spellCheck={false}
                    value={migrationConfirmPassphrase}
                    onChange={(event) => setMigrationConfirmPassphrase(event.target.value)}
                    placeholder="Re-enter recovery passphrase"
                    disabled={isWorking}
                  />
                </label>
                <div className="verification-flow-actions">
                  <button
                    type="button"
                    className="chat-header-action"
                    onClick={() => setShowMigrationSecrets((value) => !value)}
                    disabled={isWorking}
                  >
                    {showMigrationSecrets ? 'Hide secrets' : 'Show secrets'}
                  </button>
                  <button type="submit" className="auth-submit" disabled={isWorking}>
                    Save recovery passphrase
                  </button>
                  <button
                    type="button"
                    className="chat-header-action"
                    disabled={isWorking}
                    onClick={() => {
                      setShowMigrationForm(false)
                      setMigrationRecoveryKey('')
                      setMigrationPassphrase('')
                      setMigrationConfirmPassphrase('')
                    }}
                  >
                    Cancel
                  </button>
                </div>
              </form>
            )}
          </div>
        )}

        {activeTab === 'file' && (
          <div className="recovery-method-panel">
            <p className="verification-muted">
              Export or import an encrypted <code>.json</code> room-key backup file from another device, or manage local chat preferences below.
            </p>
            <label className="key-recovery-passphrase">
              Export / Import file passphrase
              <input
                type="password"
                minLength={12}
                autoComplete="new-password"
                spellCheck={false}
                value={recoveryKeyFilePassphrase}
                onChange={(event) => onRecoveryKeyFilePassphraseChange(event.target.value)}
                placeholder="At least 12 characters"
                disabled={isWorking}
              />
            </label>
            <input
              ref={keyImportInput}
              className="visually-hidden-file"
              type="file"
              accept=".json,application/json"
              onChange={(event) => void onImportKeyFile(event.target.files?.[0])}
            />
            <div className="key-recovery-actions">
              <button
                type="button"
                className="chat-header-action"
                disabled={isWorking || recoveryKeyFilePassphrase.trim().length < 12}
                onClick={() => void onExportKeyFile()}
              >
                <FileKey2 size={14} /> Export keys from this device
              </button>
              <button
                type="button"
                className="auth-submit"
                disabled={isWorking || recoveryKeyFilePassphrase.trim().length < 12}
                onClick={() => keyImportInput.current?.click()}
              >
                Import key file
              </button>
            </div>
            {recoveryKeyFileStatus && (
              <div className="key-recovery-status" role="status">
                {recoveryKeyFileStatus}
              </div>
            )}
            {settingsSlot}
          </div>
        )}

        {activeTab === 'manage' && (
          <div className="recovery-method-panel">
            <div className="backup-metrics-grid">
              <div>
                <span>Secret Storage</span>
                <strong>
                  {securitySetupStatus
                    ? securitySetupStatus.secretStorageReady
                      ? (securitySetupStatus.secretStorageUnlocked ? 'Ready & unlocked' : 'Configured (locked)')
                      : securitySetupStatus.secretStorageKeyExists ? 'Incomplete' : 'Not set up'
                    : (backupSnapshot?.secretStorageReady ? (backupSnapshot.secretStorageUnlocked ? 'Ready & unlocked' : 'Configured (locked)') : 'Checking…')}
                </strong>
              </div>
              <div>
                <span>Cross-signing</span>
                <strong>
                  {securitySetupStatus
                    ? (securitySetupStatus.crossSigningReady ? 'Ready (3/3 keys)' : `${securitySetupStatus.cachedPrivateKeysCount}/3 cached`)
                    : 'Check security setup'}
                </strong>
              </div>
              <div>
                <span>Recovery key</span>
                <strong>
                  {(securitySetupStatus?.secretStorageKeyExists || backupSnapshot?.secretStorageReady)
                    ? 'Configured (hidden)'
                    : 'Not configured'}
                </strong>
              </div>
              <div>
                <span>Other trusted devices</span>
                <strong>{otherTrustedDeviceCount > 0 ? `${otherTrustedDeviceCount} available` : 'None detected'}</strong>
              </div>
              {securitySetupStatus?.orphanedKeyIds && securitySetupStatus.orphanedKeyIds.length > 0 && (
                <div>
                  <span>Historical key IDs</span>
                  <strong>{securitySetupStatus.orphanedKeyIds.length} inactive metadata record(s)</strong>
                </div>
              )}
            </div>

            {securitySetupStatus && (securitySetupStatus.activePassphraseKeyIds.length > 0 || securitySetupStatus.passphraseMetadataExists) && (
              <div className="recovery-hint-note" role="note">
                <p>
                  <strong>Passphrase recovery detected:</strong> Replacing with a single random recovery key will remove passphrase recovery for rotated secrets.
                </p>
                <label className="setup-acknowledge">
                  <input
                    type="checkbox"
                    checked={allowPassphraseReplacement}
                    onChange={(event) => setAllowPassphraseReplacement(event.target.checked)}
                    disabled={isWorking}
                  />
                  I understand passphrase recovery will be removed for rotated secrets.
                </label>
              </div>
            )}

            {managePrompt?.type === 'new-recovery-key' && (
              <div className="setup-key-panel">
                <h3><KeyRound size={15} /> Save your new recovery key</h3>
                <p>
                  This recovery key is shown <strong>only once</strong>. React state references are cleared when this prompt closes, though JavaScript strings cannot be guaranteed zeroed in memory. Save it in a password manager before continuing.
                </p>
                <code className="setup-recovery-key">{generatedKeyOnce}</code>
                <button
                  type="button"
                  className="chat-header-action"
                  onClick={() => void copyGeneratedKeyOnce()}
                >
                  <Copy size={14} /> Copy key
                </button>
                {clipboardNotice && (
                  <p className="recovery-hint-note" role="status">{clipboardNotice}</p>
                )}
                <label className="setup-acknowledge">
                  <input
                    type="checkbox"
                    checked={savedNewKeyAck}
                    onChange={(event) => setSavedNewKeyAck(event.target.checked)}
                  />
                  I have saved this new recovery key somewhere secure.
                </label>
                <div className="verification-flow-actions">
                  <button
                    type="button"
                    className="auth-submit"
                    disabled={!savedNewKeyAck}
                    onClick={() => settleManagePrompt(true)}
                  >
                    <CheckCircle2 size={15} /> Confirm & finish
                  </button>
                  <button
                    type="button"
                    className="chat-header-action"
                    onClick={() => settleManagePrompt(false)}
                  >
                    Cancel
                  </button>
                </div>
              </div>
            )}

            {managePrompt?.type === 'existing-recovery-key' && (
              <form
                className="setup-prompt"
                onSubmit={(event) => {
                  event.preventDefault()
                  settleManagePrompt(existingKeyPromptInput.trim() || null)
                }}
              >
                {managePrompt.errorMessage && <p className="auth-error" role="alert">{managePrompt.errorMessage}</p>}
                <label className="key-recovery-passphrase">
                  Enter current recovery key to unlock “{managePrompt.secretName}”
                  <div className="setup-secret-row">
                    <input
                      type={showExistingKeyPrompt ? 'text' : 'password'}
                      autoComplete="off"
                      spellCheck={false}
                      autoFocus
                      value={existingKeyPromptInput}
                      onChange={(event) => setExistingKeyPromptInput(event.target.value)}
                      placeholder="Current Matrix recovery key"
                    />
                    <button
                      type="button"
                      className="chat-header-action"
                      aria-label={showExistingKeyPrompt ? 'Hide key' : 'Show key'}
                      onClick={() => setShowExistingKeyPrompt((v) => !v)}
                    >
                      {showExistingKeyPrompt ? <EyeOff size={14} /> : <Eye size={14} />}
                    </button>
                  </div>
                </label>
                <div className="verification-flow-actions">
                  <button type="submit" className="auth-submit" disabled={!existingKeyPromptInput.trim()}>
                    Unlock & continue
                  </button>
                  <button type="button" className="chat-header-action" onClick={() => settleManagePrompt(null)}>
                    Cancel
                  </button>
                </div>
              </form>
            )}

            {!managePrompt && (
              <>
                <div className="backup-action-row">
                  <button
                    type="button"
                    className="chat-header-action"
                    disabled={isWorking}
                    onClick={() => { setActiveTab('recovery_key'); setActionError('') }}
                  >
                    <KeyRound size={14} /> A. Recover with existing key
                  </button>
                  <button
                    type="button"
                    className="auth-submit"
                    disabled={!connected || isWorking || !onReplaceRecoveryKey}
                    onClick={() => void handleReplaceRecoveryKey()}
                  >
                    <RefreshCw size={14} /> B. Replace recovery key
                  </button>
                </div>
                <p className="verification-muted">
                  <strong>Replace recovery key</strong> requires an unlocked, trusted device with access to your cross-signing keys and existing backup. Your chat history, backup, and verified devices stay intact.
                </p>

                <div
                  className="setup-key-panel"
                  style={{ borderColor: 'rgba(240, 158, 150, 0.35)', background: 'rgba(42, 16, 16, 0.35)' }}
                >
                  <h3 style={{ color: '#f09e96' }}>
                    <AlertTriangle size={15} /> C. Lost recovery key — Reset Secret Storage access
                  </h3>
                  {securitySetupStatus?.secretStorageUnlocked && (
                    <p className="recovery-hint-note" role="note">
                      <strong>Secret Storage is already unlocked on this device.</strong> Use <em>Replace recovery key</em> above instead of reset so you preserve existing access cleanly.
                    </p>
                  )}
                  {otherTrustedDeviceCount > 0 && (
                    <p className="recovery-hint-note" role="note">
                      <strong>Another trusted device ({otherTrustedDeviceCount}) is available.</strong> Before resetting, try verifying this device from your trusted device so you can keep access to old encrypted history.
                    </p>
                  )}
                  <p>
                    This resets <strong>Secret Storage access</strong> by installing a new default recovery key. It does <strong>not</strong> decrypt or recover an old lost recovery key, identity, or backup. Existing encrypted-secret metadata and your previous server backup are preserved by default unless you explicitly choose to create a new backup version.
                  </p>
                  {!showResetPanel ? (
                    <div className="verification-flow-actions">
                      <button
                        type="button"
                        className="chat-header-action chat-delete-action"
                        disabled={!connected || isWorking || !onResetLostRecoveryKey}
                        onClick={() => { setShowResetPanel(true); setActionError('') }}
                      >
                        <AlertTriangle size={14} /> Reset Secret Storage access…
                      </button>
                      {otherTrustedDeviceCount > 0 && (
                        <button
                          type="button"
                          className="chat-header-action"
                          disabled={isWorking}
                          onClick={() => { handleClose(); onOpenVerification() }}
                        >
                          <ShieldCheck size={14} /> Verify from trusted device
                        </button>
                      )}
                    </div>
                  ) : (
                    <div>
                      <label className="setup-acknowledge">
                        <input
                          type="checkbox"
                          checked={resetAck}
                          onChange={(event) => setResetAck(event.target.checked)}
                        />
                        I understand that resetting Secret Storage access preserves the old backup intact and cannot decrypt old encrypted backups or cross-signing secrets without the previous recovery key or a trusted device.
                      </label>
                      <label className="key-recovery-passphrase">
                        Type <code>RESET</code> to confirm
                        <input
                          type="text"
                          autoComplete="off"
                          spellCheck={false}
                          value={resetTypedConfirm}
                          onChange={(event) => setResetTypedConfirm(event.target.value)}
                          placeholder="RESET"
                          disabled={isWorking}
                        />
                      </label>
                      <div className="verification-flow-actions">
                        <button
                          type="button"
                          className="auth-submit danger-submit"
                          disabled={!connected || isWorking || !resetAck || resetTypedConfirm.trim().toUpperCase() !== 'RESET'}
                          onClick={() => void handleResetLostRecoveryKey()}
                        >
                          <AlertTriangle size={14} /> Confirm Secret Storage reset
                        </button>
                        <button
                          type="button"
                          className="chat-header-action"
                          disabled={isWorking}
                          onClick={() => {
                            setShowResetPanel(false)
                            setResetAck(false)
                            setResetTypedConfirm('')
                          }}
                        >
                          Cancel
                        </button>
                      </div>
                    </div>
                  )}
                </div>

                {onReplaceKeyBackupDestructively && (
                  <div
                    className="setup-key-panel"
                    style={{ borderColor: 'rgba(240, 120, 120, 0.5)', background: 'rgba(60, 12, 12, 0.4)' }}
                  >
                    <h3 style={{ color: '#f4a29e' }}>
                      <AlertTriangle size={15} /> D. Replace encrypted server backup (permanently deletes previous backup)
                    </h3>
                    <p>
                      <strong>Destructive operation:</strong> In <code>matrix-js-sdk@45.2.0</code>, replacing the encrypted server backup calls <code>deleteAllKeyBackupVersions()</code> <strong>before</strong> creating a new backup version. Every previous server backup version will be <strong>permanently deleted</strong> and cannot be restored if replacement fails.
                    </p>
                    {!showBackupDeletePanel ? (
                      <button
                        type="button"
                        className="chat-header-action chat-delete-action"
                        disabled={!connected || isWorking || !securitySetupStatus?.secretStorageKeyExists}
                        onClick={() => { setShowBackupDeletePanel(true); setActionError('') }}
                      >
                        <AlertTriangle size={14} /> Replace server backup (deletes previous)…
                      </button>
                    ) : (
                      <div>
                        <label className="setup-acknowledge">
                          <input
                            type="checkbox"
                            checked={backupDeleteAck}
                            onChange={(event) => setBackupDeleteAck(event.target.checked)}
                          />
                          I understand that ALL existing server backup versions will be permanently deleted before a new backup is created.
                        </label>
                        {securitySetupStatus?.identityExists && securitySetupStatus.cachedPrivateKeysCount < 3 && (
                          <label className="setup-acknowledge">
                            <input
                              type="checkbox"
                              checked={backupDeleteCrossSigningAck}
                              onChange={(event) => setBackupDeleteCrossSigningAck(event.target.checked)}
                            />
                            I understand this device lacks all 3 cross-signing keys; existing cross-signing secrets remain inaccessible under the previous key and Secret Storage will remain not ready.
                          </label>
                        )}
                        <label className="key-recovery-passphrase">
                          Type <code>DELETE BACKUP</code> to confirm
                          <input
                            type="text"
                            autoComplete="off"
                            spellCheck={false}
                            value={backupDeleteTypedConfirm}
                            onChange={(event) => setBackupDeleteTypedConfirm(event.target.value)}
                            placeholder="DELETE BACKUP"
                            disabled={isWorking}
                          />
                        </label>
                        <div className="verification-flow-actions">
                          <button
                            type="button"
                            className="auth-submit danger-submit"
                            disabled={
                              !connected
                              || isWorking
                              || !backupDeleteAck
                              || (Boolean(securitySetupStatus?.identityExists && securitySetupStatus.cachedPrivateKeysCount < 3) && !backupDeleteCrossSigningAck)
                              || backupDeleteTypedConfirm.trim().toUpperCase() !== 'DELETE BACKUP'
                            }
                            onClick={() => void handleReplaceKeyBackupDestructively()}
                          >
                            <AlertTriangle size={14} /> Permanently delete & replace backup
                          </button>
                          <button
                            type="button"
                            className="chat-header-action"
                            disabled={isWorking}
                            onClick={() => {
                              setShowBackupDeletePanel(false)
                              setBackupDeleteAck(false)
                              setBackupDeleteCrossSigningAck(false)
                              setBackupDeleteTypedConfirm('')
                            }}
                          >
                            Cancel
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </>
            )}

            {operationDiagnostic && (
              operationDiagnostic.state === 'partially_completed'
              || operationDiagnostic.state === 'outcome_unknown'
              || operationDiagnostic.state === 'new_key_installed_old_secrets_preserved'
            ) && (
              <div className="recovery-hint-note" role="alert">
                <p><strong>Operation state:</strong> <code>{operationDiagnostic.state}</code></p>
                <p>{operationDiagnostic.retainKeyGuidance}</p>
                <p>{operationDiagnostic.note}</p>
              </div>
            )}

            {manageWarnings.length > 0 && (
              <div className="recovery-hint-note" role="alert">
                {manageWarnings.map((warning, idx) => (
                  <p key={idx}>{warning}</p>
                ))}
              </div>
            )}
          </div>
        )}

        {recoveryProgress.stage !== 'idle' && (
          <div className="recovery-progress-card" role="status" aria-live="polite">
            <div className="recovery-progress-header">
              <strong>
                {recoveryProgress.stage === 'done' && <CheckCircle2 size={15} />}
                {recoveryProgress.stage === 'error' && <ShieldAlert size={15} />}
                <span>
                  {recoveryProgress.stage === 'done'
                    ? 'Recovery completed'
                    : recoveryProgress.stage === 'error'
                      ? 'Recovery needs attention'
                      : 'Restoring encrypted history'}
                </span>
              </strong>
              {typeof recoveryProgress.importedKeys === 'number' && typeof recoveryProgress.totalKeys === 'number' && (
                <small>
                  {recoveryProgress.importedKeys} / {recoveryProgress.totalKeys} keys
                  {recoveryProgress.failedKeys ? ` · ${recoveryProgress.failedKeys} failed` : ''}
                </small>
              )}
            </div>
            {recoveryProgress.message && <p className="recovery-progress-message">{recoveryProgress.message}</p>}
            <ol className="recovery-stage-steps">
              {ORDERED_STAGES.map((item, idx) => {
                const done = recoveryProgress.stage === 'done' || (currentStageIdx > idx && recoveryProgress.stage !== 'error')
                const current = currentStageIdx === idx && recoveryProgress.stage !== 'done'
                return (
                  <li key={item.id} className={`${done ? 'is-done' : ''} ${current ? 'is-current' : ''}`}>
                    {item.label}
                  </li>
                )
              })}
            </ol>
            {recoveryProgress.stage === 'done' && (
              <small className="recovery-progress-meta">
                Decrypted rooms checked: {recoveryProgress.decryptedRoomsCount ?? 0}
                {recoveryProgress.completedAt ? ` · Finished at ${new Date(recoveryProgress.completedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}` : ''}
              </small>
            )}
          </div>
        )}

        {actionError && <p className="auth-error" role="alert">{actionError}</p>}
        {(recoveryProgress.diagnostic || backupSnapshot?.diagnostic) && (
          <details className="recovery-diagnostic">
            <summary>Developer diagnostics</summary>
            <code>{recoveryProgress.diagnostic || backupSnapshot?.diagnostic}</code>
          </details>
        )}
        {actionNotice && <div className="key-recovery-status" role="status">{actionNotice}</div>}

        <div className="account-security">
          <LockKeyhole size={16} />
          <span>
            <strong>Zero-knowledge recovery</strong>
            <small>
              Recovery keys and passphrases are validated locally inside Matrix Rust Crypto and are never sent to SA Chat servers in plaintext.
            </small>
          </span>
        </div>

        <button
          className="auth-submit account-signout"
          type="button"
          disabled={isWorking}
          onClick={() => { handleClose(); onSignOut() }}
        >
          <LogOut size={15} /> Sign out
        </button>
      </section>
    </div>
  )
}
