import { useRef, useState } from 'react'
import { Check, Copy, Eye, EyeOff, KeyRound, LockKeyhole, ShieldCheck, X } from 'lucide-react'
import type { SecuritySetupPrompts, SecuritySetupStatus } from '../matrixSecuritySetup'

type Prompt =
  | { type: 'new-recovery-key' }
  | { type: 'recovery-key'; secretName: string }
  | { type: 'password'; errorMessage?: string }

type PendingPrompt = {
  prompt: Prompt
  resolve: (value: string | boolean | null) => void
}

type Props = {
  open: boolean
  connected: boolean
  busy: boolean
  status: SecuritySetupStatus | null
  onClose: () => void
  onRefresh: () => Promise<SecuritySetupStatus | null>
  onSetup: (prompts: SecuritySetupPrompts, restoreExistingKeys?: boolean) => Promise<SecuritySetupStatus>
  onOpenRecovery?: () => void
}

export function MatrixSecuritySetupDialog({ open, connected, busy, status, onClose, onRefresh, onSetup, onOpenRecovery }: Props) {
  const [working, setWorking] = useState(false)
  const [error, setError] = useState('')
  const [generatedRecoveryKey, setGeneratedRecoveryKey] = useState('')
  const [savedAcknowledged, setSavedAcknowledged] = useState(false)
  const [recoveryInput, setRecoveryInput] = useState('')
  const [passwordInput, setPasswordInput] = useState('')
  const [setupMode, setSetupMode] = useState<'random' | 'passphrase'>('random')
  const [passphraseInput, setPassphraseInput] = useState('')
  const [confirmPassphraseInput, setConfirmPassphraseInput] = useState('')
  const [showPassphrase, setShowPassphrase] = useState(false)
  const [activePrompt, setActivePrompt] = useState<Prompt | null>(null)
  const pendingPrompt = useRef<PendingPrompt | null>(null)

  if (!open) return null

  const canCreatePassphrase = Boolean(status && !status.secretStorageReady && !status.secretStorage.defaultKeyId)

  function closeDialog() {
    setError('')
    setPassphraseInput('')
    setConfirmPassphraseInput('')
    setShowPassphrase(false)
    onClose()
  }

  function ask(prompt: Prompt): Promise<string | boolean | null> {
    return new Promise((resolve) => { pendingPrompt.current = { prompt, resolve }; setActivePrompt(prompt) })
  }

  function settle(value: string | boolean | null) {
    const pending = pendingPrompt.current
    pendingPrompt.current = null
    setActivePrompt(null)
    pending?.resolve(value)
    if (pending?.prompt.type === 'new-recovery-key') {
      setGeneratedRecoveryKey('')
      setSavedAcknowledged(false)
    }
    if (pending?.prompt.type === 'recovery-key') setRecoveryInput('')
    if (pending?.prompt.type === 'password') setPasswordInput('')
  }

  async function runSetup(restoreExistingKeys = false) {
    setError('')
    if (canCreatePassphrase && !restoreExistingKeys && setupMode === 'passphrase') {
      if (passphraseInput.trim().length < 12) {
        setError('Choose an encryption recovery passphrase with at least 12 characters.')
        return
      }
      if (passphraseInput !== confirmPassphraseInput) {
        setError('Recovery passphrase confirmation does not match.')
        return
      }
    }
    setWorking(true)
    const chosenPassphrase = canCreatePassphrase && !restoreExistingKeys && setupMode === 'passphrase'
      ? passphraseInput
      : undefined
    const prompts: SecuritySetupPrompts = {
      showNewRecoveryKey: async (key) => {
        setGeneratedRecoveryKey(key)
        return await ask({ type: 'new-recovery-key' }) as boolean
      },
      requestRecoveryKey: async (secretName) => await ask({ type: 'recovery-key', secretName }) as string | null,
      requestPassword: async (errorMessage) => await ask({ type: 'password', ...(errorMessage ? { errorMessage } : {}) }) as string | null,
      ...(chosenPassphrase !== undefined ? { createPassphrase: chosenPassphrase } : {}),
    }
    try {
      await onSetup(prompts, restoreExistingKeys)
      setPassphraseInput('')
      setConfirmPassphraseInput('')
      setShowPassphrase(false)
    }
    catch (cause) { setError(cause instanceof Error ? cause.message : 'SA Chat could not complete security setup.') }
    finally { setWorking(false) }
  }

  const prompt = activePrompt
  const isReady = Boolean(status?.crossSigningReady && status.secretStorageReady)
  const isWorking = working || busy
  const cachedPrivateKeys = status?.cachedPrivateKeysCount ?? 0
  const crossSigningOrphaned = Boolean(
    status?.identityExists
    && cachedPrivateKeys < 3
    && status.crossSigningSecretsProtectedByPreviousKey,
  )
  const backupOrphaned = Boolean(
    status?.keyBackupExists
    && status.backupSecretProtectedByPreviousKey,
  )
  const hasOrphanedSecrets = crossSigningOrphaned || backupOrphaned

  return <div className="modal-scrim verification-scrim setup-scrim" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget && !isWorking && !prompt) closeDialog() }}>
    <section className="account-modal verification-modal setup-modal" role="dialog" aria-modal="true" aria-labelledby="security-setup-title">
      <div className="modal-heading">
        <div><span>MATRIX ACCOUNT SECURITY</span><h2 id="security-setup-title">Cross-signing & recovery</h2></div>
        <button className="icon-btn" type="button" aria-label="Close security setup" disabled={isWorking || Boolean(prompt)} onClick={closeDialog}><X size={17}/></button>
      </div>

      <div className="verification-safety" role="note">
        <LockKeyhole size={17}/>
        <span><strong>Keep your recovery key private.</strong><small>SA Chat holds it only in memory while this browser is open. Save it somewhere secure. Losing it may prevent restoring encrypted chat history or cross-signing keys on a new device.</small></span>
      </div>

      <div className="security-setup-status" aria-live="polite">
        <div><span>Cross-signing identity</span><strong className={status?.crossSigningReady ? 'is-ready' : ''}>{status ? status.crossSigningReady ? (status.secretStorageReady ? 'Ready (3 of 3 signing keys cached)' : 'Local keys ready (3 of 3); not saved to Secret Storage') : crossSigningOrphaned ? 'Protected by previous key' : status.identityExists ? 'Public identity exists; signing keys missing' : 'Not set up' : 'Checking…'}</strong></div>
        <div><span>Secret Storage</span><strong className={status?.secretStorageReady && status?.secretStorageUnlocked ? 'is-ready' : ''}>{status ? status.secretStorageReady ? (status.secretStorageUnlocked ? 'Unlocked and ready' : 'Configured (locked)') : status.secretStorageKeyExists ? (hasOrphanedSecrets ? 'Active key installed; older secrets protected by previous key' : status.backupSecretStored ? 'Key exists; setup incomplete' : 'Key exists; backup secret missing') : 'Not set up' : 'Checking…'}</strong></div>
        <div><span>Encrypted key backup</span><strong className={status?.keyBackupExists && status?.backupPrivateKeyAvailable && status?.keyBackupTrusted ? 'is-ready' : ''}>{status ? status.keyBackupExists ? (status.backupPrivateKeyAvailable && status.keyBackupTrusted ? `Ready (v${status.keyBackupVersion ?? '1'})` : backupOrphaned ? `On homeserver (v${status.keyBackupVersion ?? '1'}; protected by previous key)` : status.backupSecretStored ? `On homeserver (v${status.keyBackupVersion ?? '1'}; locked)` : `On homeserver (v${status.keyBackupVersion ?? '1'}; key missing from Secret Storage)`) : status.secretStorageReady ? 'Not configured' : 'Created automatically on setup' : 'Checking…'}</strong></div>
        <div><span>Recovery passphrase</span><strong className={status?.passphraseConfigured ? 'is-ready' : ''}>{status ? status.passphraseConfigured ? 'Configured and usable' : status.passphraseMetadataExists ? 'Metadata exists; backup secret missing' : 'Recovery key only' : 'Checking…'}</strong></div>
        {status && <small>Private signing keys cached locally: {status.cachedPrivateKeysCount} of 3 · Cross-signing in Secret Storage: {status.crossSigningSecretsProtectedByPreviousKey ? 'Protected by previous key' : status.crossSigningInSecretStorage ? 'Stored' : 'Missing'} · Backup secret (m.megolm_backup.v1): {status.backupSecretProtectedByPreviousKey ? 'Protected by previous key' : status.backupSecretStored ? 'Stored' : 'Missing'}.</small>}
      </div>

      {canCreatePassphrase && !prompt && <div className="setup-mode-panel">
        <span className="setup-mode-label">Initial recovery method</span>
        <div className="verification-tabs" role="tablist" aria-label="Secret Storage recovery method">
          <button
            type="button"
            role="tab"
            aria-selected={setupMode === 'random'}
            className={`verification-tab ${setupMode === 'random' ? 'is-active' : ''}`}
            disabled={isWorking}
            onClick={() => { setSetupMode('random'); setError('') }}
          >Generate recovery key</button>
          <button
            type="button"
            role="tab"
            aria-selected={setupMode === 'passphrase'}
            className={`verification-tab ${setupMode === 'passphrase' ? 'is-active' : ''}`}
            disabled={isWorking}
            onClick={() => { setSetupMode('passphrase'); setError('') }}
          >Protect with passphrase</button>
        </div>
        {setupMode === 'passphrase' && <div className="setup-passphrase-fields">
          <small>Choose a dedicated encryption recovery passphrase (at least 12 characters). You will still receive a backup recovery key. This is separate from your SA Chat login password and is never sent to the SA Chat backend.</small>
          <label>
            Encryption recovery passphrase
            <div className="setup-secret-row">
              <input
                type={showPassphrase ? 'text' : 'password'}
                autoComplete="new-password"
                value={passphraseInput}
                onChange={(event) => setPassphraseInput(event.target.value)}
                placeholder="At least 12 characters"
                disabled={isWorking}
              />
              <button type="button" className="chat-header-action" aria-label={showPassphrase ? 'Hide passphrase' : 'Show passphrase'} onClick={() => setShowPassphrase((v) => !v)}>
                {showPassphrase ? <EyeOff size={14}/> : <Eye size={14}/>}
              </button>
            </div>
          </label>
          <label>
            Confirm recovery passphrase
            <input
              type={showPassphrase ? 'text' : 'password'}
              autoComplete="new-password"
              value={confirmPassphraseInput}
              onChange={(event) => setConfirmPassphraseInput(event.target.value)}
              placeholder="Re-enter recovery passphrase"
              disabled={isWorking}
            />
          </label>
        </div>}
      </div>}

      {hasOrphanedSecrets && !isReady && <p className="verification-muted" role="note">Your existing cross-signing and/or backup secrets are protected by a previous Secret Storage recovery key. The currently active recovery key cannot unlock these older secrets. Recover them using your previous recovery key, a direct backup decryption key, or an existing trusted device. Your existing identity and server backup have been preserved.</p>}
      {!hasOrphanedSecrets && status?.identityExists && !status.crossSigningReady && !status.crossSigning.privateKeysInSecretStorage && cachedPrivateKeys < 3 && <p className="verification-muted">An existing signing identity was found. Setup will ask for its saved recovery key or a verification from a trusted device. SA Chat will not replace it.</p>}
      {!connected && <p className="auth-error" role="status">Connect to the Matrix homeserver before setting up or restoring keys.</p>}
      {error && <p className="auth-error" role="alert">{error}</p>}

      {prompt?.type === 'new-recovery-key' && <div className="setup-key-panel">
        <h3><KeyRound size={16}/> Save this recovery key</h3>
        <p>It will be needed to restore your cross-signing and Secret Storage keys on another device. SA Chat will continue only after you confirm that you saved it.</p>
        <code className="setup-recovery-key">{generatedRecoveryKey}</code>
        <button type="button" className="chat-header-action" onClick={() => void navigator.clipboard?.writeText(generatedRecoveryKey).catch(() => setError('Clipboard access is unavailable. Select and copy the recovery key manually.'))}><Copy size={14}/> Copy key</button>
        <label className="setup-acknowledge"><input type="checkbox" checked={savedAcknowledged} onChange={(event) => setSavedAcknowledged(event.target.checked)}/> I saved this recovery key somewhere secure.</label>
        <div className="verification-flow-actions"><button type="button" className="auth-submit" disabled={!savedAcknowledged} onClick={() => settle(true)}><Check size={15}/> Continue</button><button type="button" className="chat-header-action" onClick={() => settle(false)}>Cancel setup</button></div>
      </div>}

      {prompt?.type === 'recovery-key' && <form className="setup-prompt" onSubmit={(event) => { event.preventDefault(); settle(recoveryInput.trim() || null) }}>
        <label>Enter the existing Matrix recovery key<input autoComplete="off" autoFocus value={recoveryInput} onChange={(event) => setRecoveryInput(event.target.value)} placeholder="Paste your recovery key"/></label>
        <small>Needed to access “{prompt.secretName}”. The key is validated by Matrix Secret Storage and is not saved by SA Chat.</small>
        <div className="verification-flow-actions"><button className="auth-submit" type="submit" disabled={!recoveryInput.trim()}>Unlock keys</button><button type="button" className="chat-header-action" onClick={() => settle(null)}>Cancel</button></div>
      </form>}

      {prompt?.type === 'password' && <form className="setup-prompt" onSubmit={(event) => { event.preventDefault(); settle(passwordInput || null) }}>
        {prompt.errorMessage && <p className="auth-error" role="alert">{prompt.errorMessage}</p>}
        <label>Confirm your Matrix account password<input type="password" autoComplete="current-password" autoFocus value={passwordInput} onChange={(event) => setPasswordInput(event.target.value)} placeholder="Password for this Matrix account"/></label>
        <small>The homeserver requested interactive authentication to upload cross-signing keys. SA Chat sends the password only through the SDK’s UIA request callback and does not save it.</small>
        <div className="verification-flow-actions"><button className="auth-submit" type="submit" disabled={!passwordInput}>Authenticate</button><button type="button" className="chat-header-action" onClick={() => settle(null)}>Cancel</button></div>
      </form>}

      {!prompt && <div className="verification-flow-actions setup-actions">
        {!isReady && hasOrphanedSecrets && onOpenRecovery && <button type="button" className="auth-submit" disabled={isWorking} onClick={() => { closeDialog(); onOpenRecovery() }}><KeyRound size={15}/> Open recovery (previous key)</button>}
        {!isReady && !hasOrphanedSecrets && <button type="button" className="auth-submit" disabled={!connected || isWorking || !status} onClick={() => void runSetup()}>{isWorking ? 'Setting up…' : status?.identityExists ? 'Restore or finish setup' : 'Set up cross-signing & recovery'}</button>}
        {isReady && cachedPrivateKeys < 3 && <button type="button" className="auth-submit" disabled={!connected || isWorking} onClick={() => void runSetup(true)}>{isWorking ? 'Restoring…' : 'Restore existing keys on this device'}</button>}
        {isReady && cachedPrivateKeys === 3 && <span className="security-setup-complete"><Check size={15}/> Setup complete</span>}
        <button type="button" className="chat-header-action" disabled={isWorking} onClick={() => void onRefresh()}>{status ? 'Refresh status' : 'Check status'}</button>
      </div>}

      <div className="verification-footer"><ShieldCheck size={14}/><span>After setup, use the existing Devices & Verification dialog to compare SAS values. Login and encryption alone never mark a device verified.</span></div>
    </section>
  </div>
}
