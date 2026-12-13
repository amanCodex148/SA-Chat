import { useRef, useState } from 'react'
import { Check, Copy, KeyRound, LockKeyhole, ShieldCheck, X } from 'lucide-react'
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
}

export function MatrixSecuritySetupDialog({ open, connected, busy, status, onClose, onRefresh, onSetup }: Props) {
  const [working, setWorking] = useState(false)
  const [error, setError] = useState('')
  const [generatedRecoveryKey, setGeneratedRecoveryKey] = useState('')
  const [savedAcknowledged, setSavedAcknowledged] = useState(false)
  const [recoveryInput, setRecoveryInput] = useState('')
  const [passwordInput, setPasswordInput] = useState('')
  const [activePrompt, setActivePrompt] = useState<Prompt | null>(null)
  const pendingPrompt = useRef<PendingPrompt | null>(null)

  if (!open) return null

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
    setWorking(true)
    setError('')
    const prompts: SecuritySetupPrompts = {
      showNewRecoveryKey: async (key) => {
        setGeneratedRecoveryKey(key)
        return await ask({ type: 'new-recovery-key' }) as boolean
      },
      requestRecoveryKey: async (secretName) => await ask({ type: 'recovery-key', secretName }) as string | null,
      requestPassword: async (errorMessage) => await ask({ type: 'password', ...(errorMessage ? { errorMessage } : {}) }) as string | null,
    }
    try { await onSetup(prompts, restoreExistingKeys) }
    catch (cause) { setError(cause instanceof Error ? cause.message : 'SA Chat could not complete security setup.') }
    finally { setWorking(false) }
  }

  const prompt = activePrompt
  const isReady = Boolean(status?.crossSigningReady && status.secretStorageReady)
  const isWorking = working || busy
  const cachedPrivateKeys = status ? Object.values(status.crossSigning.privateKeysCachedLocally).filter(Boolean).length : 0

  return <div className="modal-scrim verification-scrim setup-scrim" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget && !isWorking && !prompt) onClose() }}>
    <section className="account-modal verification-modal setup-modal" role="dialog" aria-modal="true" aria-labelledby="security-setup-title">
      <div className="modal-heading">
        <div><span>MATRIX ACCOUNT SECURITY</span><h2 id="security-setup-title">Cross-signing & recovery</h2></div>
        <button className="icon-btn" type="button" aria-label="Close security setup" disabled={isWorking || Boolean(prompt)} onClick={onClose}><X size={17}/></button>
      </div>

      <div className="verification-safety" role="note">
        <LockKeyhole size={17}/>
        <span><strong>Keep your recovery key private.</strong><small>SA Chat holds it only in memory while this browser is open. Save it somewhere secure. Losing it may prevent restoring cross-signing keys on a new device.</small></span>
      </div>

      <div className="security-setup-status" aria-live="polite">
        <div><span>Cross-signing identity</span><strong className={status?.crossSigningReady ? 'is-ready' : ''}>{status ? status.crossSigningReady ? 'Ready' : status.identityExists ? 'Existing identity needs access' : 'Not set up' : 'Checking…'}</strong></div>
        <div><span>Secret Storage</span><strong className={status?.secretStorageReady ? 'is-ready' : ''}>{status ? status.secretStorageReady ? 'Ready' : status.secretStorage.defaultKeyId ? 'Key exists; setup incomplete' : 'Not set up' : 'Checking…'}</strong></div>
        {status && <small>Private signing keys available in this browser: {cachedPrivateKeys} of 3. Existing Matrix key state is preserved.</small>}
      </div>

      {status?.identityExists && !status.crossSigningReady && !status.crossSigning.privateKeysInSecretStorage && cachedPrivateKeys < 3 && <p className="verification-muted">An existing signing identity was found. Setup will ask for its saved recovery key or a verification from a trusted device. SA Chat will not replace it.</p>}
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
        {!isReady && <button type="button" className="auth-submit" disabled={!connected || isWorking || !status} onClick={() => void runSetup()}>{isWorking ? 'Setting up…' : status?.identityExists ? 'Restore or finish setup' : 'Set up cross-signing & recovery'}</button>}
        {isReady && cachedPrivateKeys < 3 && <button type="button" className="auth-submit" disabled={!connected || isWorking} onClick={() => void runSetup(true)}>{isWorking ? 'Restoring…' : 'Restore existing keys on this device'}</button>}
        {isReady && cachedPrivateKeys === 3 && <span className="security-setup-complete"><Check size={15}/> Setup complete</span>}
        <button type="button" className="chat-header-action" disabled={isWorking} onClick={() => void onRefresh()}>{status ? 'Refresh status' : 'Check status'}</button>
      </div>}

      <div className="verification-footer"><ShieldCheck size={14}/><span>After setup, use the existing Devices & Verification dialog to compare SAS values. Login and encryption alone never mark a device verified.</span></div>
    </section>
  </div>
}
