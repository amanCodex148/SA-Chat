import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import {
  CheckCircle2,
  ClipboardPaste,
  CloudUpload,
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
  initialTab?: 'recovery_key' | 'passphrase' | 'file'
  recoveryKeyFilePassphrase: string
  recoveryKeyFileStatus: string
  onRecoveryKeyFilePassphraseChange: (value: string) => void
  onClose: () => void
  onRefreshBackup: () => Promise<KeyBackupSnapshot | null>
  onSetupAndUploadBackup: (unlockCredential?: { recoveryKey?: string; passphrase?: string }) => Promise<BackupSetupResult>
  onRestoreWithRecoveryKey: (encodedKey: string) => Promise<RecoveryProgress>
  onRestoreWithPassphrase: (passphrase: string) => Promise<RecoveryProgress>
  onAddRecoveryPassphrase: (existingRecoveryKey: string, newPassphrase: string) => Promise<void>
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
  onOpenVerification,
  onOpenSecuritySetup,
  onExportKeyFile,
  onImportKeyFile,
  onSignOut,
  settingsSlot,
}: Props) {
  const [activeTab, setActiveTab] = useState<'recovery_key' | 'passphrase' | 'file'>(initialTab)
  const [recoveryKeyInput, setRecoveryKeyInput] = useState('')
  const [showRecoveryKey, setShowRecoveryKey] = useState(false)
  const [passphraseInput, setPassphraseInput] = useState('')
  const [showPassphrase, setShowPassphrase] = useState(false)
  const [showMigrationForm, setShowMigrationForm] = useState(false)
  const [migrationRecoveryKey, setMigrationRecoveryKey] = useState('')
  const [migrationPassphrase, setMigrationPassphrase] = useState('')
  const [migrationConfirmPassphrase, setMigrationConfirmPassphrase] = useState('')
  const [showMigrationSecrets, setShowMigrationSecrets] = useState(false)
  const [workingAction, setWorkingAction] = useState(false)
  const [actionError, setActionError] = useState('')
  const [actionNotice, setActionNotice] = useState('')
  const keyImportInput = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (!open) return
    setActiveTab(initialTab)
    setActionError('')
    setActionNotice('')
    if (connected) {
      void onRefreshBackup()
    }
  }, [open, initialTab, connected])

  if (!open) return null

  const isWorking = workingAction || busy || recoveryProgress.active
  const state = backupSnapshot?.state ?? 'not_configured'
  const currentStageIdx = stageIndex(recoveryProgress.stage)

  function handleClose() {
    if (isWorking) return
    setRecoveryKeyInput('')
    setPassphraseInput('')
    setMigrationRecoveryKey('')
    setMigrationPassphrase('')
    setMigrationConfirmPassphrase('')
    setShowRecoveryKey(false)
    setShowPassphrase(false)
    setShowMigrationSecrets(false)
    setShowMigrationForm(false)
    setActionError('')
    setActionNotice('')
    onClose()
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
                <strong>{backupSnapshot.backupSecretStored ? 'In Secret Storage' : 'Missing'}</strong>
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
        </div>

        {activeTab === 'recovery_key' && (
          <form className="recovery-method-panel" onSubmit={(event) => void submitRecoveryKey(event)}>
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
              Recovery keys and passphrases are validated locally inside Matrix Rust Crypto and never leave your browser in plaintext.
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
