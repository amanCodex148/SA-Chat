import { useRef, useState } from 'react'
import { Check, CircleHelp, Clock3, KeyRound, LockKeyhole, Pencil, Shield, ShieldAlert, Smartphone, Trash2, X } from 'lucide-react'
import { VerificationPhase } from 'matrix-js-sdk/lib/crypto-api/verification.js'
import type { DeviceView, MatrixVerificationSnapshot, VerificationFlowView } from '../matrixVerification'
import type { SecuritySetupStatus } from '../matrixSecuritySetup'

type DialogPrompt =
  | { type: 'password'; deviceId: string; errorMessage?: string }
  | { type: 'recovery-key'; secretName: string; errorMessage?: string }

type PendingDialogPrompt = {
  prompt: DialogPrompt
  resolve: (value: string | null) => void
}

type Props = {
  open: boolean
  snapshot: MatrixVerificationSnapshot
  securitySetupStatus: SecuritySetupStatus | null
  ownUserId: string
  peerUserId?: string
  peerRoomId?: string
  connected: boolean
  busy: boolean
  onClose: () => void
  onRefresh: () => void
  onOpenSecuritySetup: () => void
  onRequestOwn: () => void
  onRequestDevice: (userId: string, deviceId: string) => void
  onRequestPeer: (userId: string, roomId: string) => void
  onRenameDevice: (deviceId: string, displayName: string) => Promise<void>
  onRevokeDevice: (deviceId: string, requestPassword: (errorMessage?: string) => Promise<string | null>) => Promise<void>
  onAccept: (id: string) => void
  onReject: (id: string) => void
  onStartSas: (id: string) => void
  onConfirmSas: (id: string, requestRecoveryKey: (secretName: string, errorMessage?: string) => Promise<string | null>) => Promise<void> | void
  onMismatchSas: (id: string) => void
  onCancel: (id: string) => void
  onDismiss: (id: string) => void
}

function phaseLabel(flow: VerificationFlowView) {
  if (flow.completed || flow.phase === VerificationPhase.Done) return 'Verification complete'
  if (flow.phase === VerificationPhase.Cancelled) {
    if (flow.cancellationCode === 'm.timeout' || flow.timeoutMs === 0) return 'Request expired'
    if (flow.cancellationCode === 'm.mismatched_sas') return 'SAS did not match'
    return 'Verification cancelled'
  }
  if (flow.sas) return 'Compare these values'
  if (flow.phase === VerificationPhase.Started) return 'Starting SAS comparison…'
  if (flow.phase === VerificationPhase.Ready) return 'Ready to verify'
  return flow.direction === 'incoming' ? 'Incoming request' : 'Waiting for acceptance'
}

function deviceTrustLabel(device: DeviceView) {
  if (device.trust === 'verified') return 'Verified'
  if (device.trust === 'blocked') return 'Blocked on this device'
  if (device.trust === 'unverified') return 'Not verified'
  return 'Status unavailable'
}

function deviceTrustDetail(device: DeviceView) {
  if (device.trust !== 'verified') {
    if (device.isCurrent && !device.crossSigningVerified) return 'This session is not cross-signed yet'
    return device.signedByOwner ? 'Signed by account; verification not established' : 'No trusted signature recorded'
  }
  if (device.crossSigningVerified) return 'Verified through cross-signing'
  if (device.locallyVerified) return 'Verified locally on this device'
  return 'Verified by Matrix Crypto'
}

export function DeviceVerificationDialog(props: Props) {
  const {
    open, snapshot, securitySetupStatus, ownUserId, peerUserId, peerRoomId, connected, busy,
    onClose, onRefresh, onOpenSecuritySetup, onRequestOwn, onRequestDevice, onRequestPeer,
    onRenameDevice, onRevokeDevice,
    onAccept, onReject, onStartSas, onConfirmSas, onMismatchSas, onCancel, onDismiss,
  } = props
  const [editingDeviceId, setEditingDeviceId] = useState<string | null>(null)
  const [deviceNameInput, setDeviceNameInput] = useState('')
  const [confirmRevokeId, setConfirmRevokeId] = useState<string | null>(null)
  const [deviceActionError, setDeviceActionError] = useState('')
  const [activePrompt, setActivePrompt] = useState<DialogPrompt | null>(null)
  const [promptInput, setPromptInput] = useState('')
  const pendingPrompt = useRef<PendingDialogPrompt | null>(null)

  if (!open) return null

  function askPrompt(prompt: DialogPrompt): Promise<string | null> {
    return new Promise((resolve) => {
      pendingPrompt.current = { prompt, resolve }
      setPromptInput('')
      setActivePrompt(prompt)
    })
  }

  function settlePrompt(value: string | null) {
    const pending = pendingPrompt.current
    pendingPrompt.current = null
    setActivePrompt(null)
    setPromptInput('')
    pending?.resolve(value)
  }

  async function submitRename(event: React.FormEvent, deviceId: string) {
    event.preventDefault()
    setDeviceActionError('')
    try {
      await onRenameDevice(deviceId, deviceNameInput)
      setEditingDeviceId(null)
      setDeviceNameInput('')
    } catch (error) {
      setDeviceActionError(error instanceof Error ? error.message : 'Could not rename this device.')
    }
  }

  async function confirmRevoke(deviceId: string) {
    setDeviceActionError('')
    try {
      await onRevokeDevice(deviceId, (errorMessage) => askPrompt({ type: 'password', deviceId, ...(errorMessage ? { errorMessage } : {}) }))
      setConfirmRevokeId(null)
    } catch (error) {
      setDeviceActionError(error instanceof Error ? error.message : 'Could not revoke this device.')
    }
  }

  async function handleConfirmSas(flowId: string) {
    setDeviceActionError('')
    try {
      await onConfirmSas(flowId, (secretName, errorMessage) => askPrompt({ type: 'recovery-key', secretName, ...(errorMessage ? { errorMessage } : {}) }))
    } catch (error) {
      setDeviceActionError(error instanceof Error ? error.message : 'Could not unlock Secret Storage or confirm verification.')
    }
  }

  const secure = snapshot.secureTransport
  const actionsEnabled = secure && connected && !busy && !activePrompt
  const own = snapshot.users.find((user) => user.userId === ownUserId)
  const peer = peerUserId ? snapshot.users.find((user) => user.userId === peerUserId) : undefined
  const otherOwnDevices = own?.devices.filter((device) => !device.isCurrent) ?? []
  const identityExists = Boolean(securitySetupStatus?.identityExists ?? snapshot.identityExists)
  const crossSigningAndRecoveryReady = Boolean(
    (securitySetupStatus?.crossSigningReady ?? snapshot.crossSigningReady)
    && (securitySetupStatus?.secretStorageReady ?? snapshot.secretStorageReady),
  )
  const canVerifyPeer = Boolean(peerUserId && peerRoomId && connected && snapshot.users.some((user) => user.userId === peerUserId))

  return <div className="modal-scrim verification-scrim" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget && !busy && !activePrompt) onClose() }}>
    <section className="account-modal verification-modal" role="dialog" aria-modal="true" aria-labelledby="verification-title">
      <div className="modal-heading">
        <div><span>DEVICE IDENTITY</span><h2 id="verification-title">Verification & devices</h2></div>
        <button className="icon-btn" type="button" aria-label="Close device verification" disabled={busy || Boolean(activePrompt)} onClick={onClose}><X size={17}/></button>
      </div>

      <div className="verification-safety" role="note">
        <ShieldAlert size={17}/>
        <span><strong>Encryption does not verify identity.</strong><small>Only confirm after comparing the same emoji or numbers with the other person over a trusted channel. Never approve a mismatch.</small></span>
      </div>

      {!secure && <div className="auth-error" role="alert">Device verification requires a secure browser context such as HTTPS or localhost. Insecure LAN test mode cannot be used to verify identity.</div>}
      {secure && !connected && <div className="auth-error" role="status">Verification actions are paused while the Matrix connection is offline.</div>}
      {deviceActionError && <div className="auth-error" role="alert">{deviceActionError}</div>}

      {activePrompt?.type === 'password' && <form className="setup-prompt verification-inline-prompt" onSubmit={(event) => { event.preventDefault(); settlePrompt(promptInput || null) }}>
        <h3><LockKeyhole size={15}/> Confirm device revocation</h3>
        {activePrompt.errorMessage && <p className="auth-error" role="alert">{activePrompt.errorMessage}</p>}
        <label>Matrix account password<input type="password" autoComplete="current-password" autoFocus value={promptInput} onChange={(event) => setPromptInput(event.target.value)} placeholder="Password for this Matrix account"/></label>
        <small>Removing device <code>{activePrompt.deviceId}</code> requires interactive authentication and ends that device’s active Matrix session. SA Chat does not store your password.</small>
        <div className="verification-flow-actions"><button className="auth-submit danger-submit" type="submit" disabled={!promptInput}>Authenticate & revoke</button><button type="button" className="chat-header-action" onClick={() => settlePrompt(null)}>Cancel</button></div>
      </form>}

      {activePrompt?.type === 'recovery-key' && <form className="setup-prompt verification-inline-prompt" onSubmit={(event) => { event.preventDefault(); settlePrompt(promptInput.trim() || null) }}>
        <h3><KeyRound size={15}/> Unlock cross-signing from Secret Storage</h3>
        {activePrompt.errorMessage && <p className="auth-error" role="alert">{activePrompt.errorMessage}</p>}
        <label>Enter your Matrix recovery key<input autoComplete="off" autoFocus value={promptInput} onChange={(event) => setPromptInput(event.target.value)} placeholder="Paste your recovery key"/></label>
        <small>Cross-signing private keys needed for “{activePrompt.secretName}” are stored in Secret Storage. Entering the key unlocks them in memory for this session without replacing any keys.</small>
        <div className="verification-flow-actions"><button className="auth-submit" type="submit" disabled={!promptInput.trim()}>Unlock & confirm match</button><button type="button" className="chat-header-action" onClick={() => settlePrompt(null)}>Cancel</button></div>
      </form>}

      <div className="verification-device-section">
        <div className="verification-section-heading"><div><h3>Your devices</h3><small>{own?.trust?.needsUserApproval ? 'Your signing identity changed and needs review.' : own?.trust?.crossSigningVerified ? 'Your cross-signing identity is verified.' : 'Devices on this account and their trust state.'}</small></div><button type="button" className="chat-header-action" onClick={onRefresh} disabled={busy || !connected}>Refresh</button></div>
        {!own?.devices.length && <p className="verification-muted">Device information is loading or unavailable.</p>}
        {!!own?.devices.length && <div className="verification-device-list">{own.devices.map((device) => <div className="verification-device-item" key={`${device.userId}:${device.deviceId}`}>
          <DeviceRow device={device} showMetadata action={<div className="verification-device-actions">
            {!device.isCurrent && snapshot.crossSigningReady && <button type="button" className="chat-header-action" disabled={!actionsEnabled} onClick={() => onRequestDevice(device.userId, device.deviceId)}>Verify device</button>}
            <button type="button" className="chat-header-action" aria-label={`Rename ${device.displayName || device.deviceId}`} disabled={busy || !connected || Boolean(activePrompt)} onClick={() => { setDeviceActionError(''); setConfirmRevokeId(null); setEditingDeviceId(device.deviceId); setDeviceNameInput(device.displayName ?? '') }}><Pencil size={13}/> Rename</button>
            <button type="button" className="chat-header-action verification-revoke-btn" aria-label={`Revoke ${device.displayName || device.deviceId}`} disabled={busy || !connected || Boolean(activePrompt)} onClick={() => { setDeviceActionError(''); setEditingDeviceId(null); setConfirmRevokeId(device.deviceId) }}><Trash2 size={13}/> Revoke</button>
          </div>}/>
          {editingDeviceId === device.deviceId && <form className="verification-device-rename" onSubmit={(event) => void submitRename(event, device.deviceId)}>
            <input autoFocus value={deviceNameInput} maxLength={128} onChange={(event) => setDeviceNameInput(event.target.value)} placeholder="Device display name" aria-label="New device name"/>
            <button type="submit" className="auth-submit" disabled={busy || !deviceNameInput.trim()}>Save</button>
            <button type="button" className="chat-header-action" disabled={busy} onClick={() => { setEditingDeviceId(null); setDeviceNameInput('') }}>Cancel</button>
          </form>}
          {confirmRevokeId === device.deviceId && <div className="verification-device-revoke-confirm" role="alert">
            <span>{device.isCurrent ? 'Revoke this active browser session? You will be signed out immediately and local keys will be erased.' : 'Revoke this device? Its access and refresh tokens will be invalidated on the homeserver immediately.'}</span>
            <div className="verification-flow-actions">
              <button type="button" className="auth-submit danger-submit" disabled={busy} onClick={() => void confirmRevoke(device.deviceId)}>Confirm revoke</button>
              <button type="button" className="chat-header-action" disabled={busy} onClick={() => setConfirmRevokeId(null)}>Cancel</button>
            </div>
          </div>}
        </div>)}</div>}
        {otherOwnDevices.length > 0 && <button type="button" className="chat-header-action verification-own-request" disabled={!actionsEnabled || !identityExists} onClick={onRequestOwn}>{identityExists ? 'Verify with another of my devices' : 'Set up cross-signing first'}</button>}
        <button type="button" className="chat-header-action verification-own-request" disabled={!connected || busy || Boolean(activePrompt)} onClick={onOpenSecuritySetup}>{crossSigningAndRecoveryReady ? 'Cross-signing & recovery ready' : 'Set up or restore cross-signing'}</button>
        {snapshot.crossSigningReady === false && <p className="verification-muted">This device does not have ready cross-signing keys. Specific-device verification is hidden until your Matrix cross-signing setup is ready.</p>}
      </div>

      {peerUserId && <div className="verification-device-section">
        <div className="verification-section-heading"><div><h3>Conversation contact</h3><small>{peer?.trust?.needsUserApproval ? 'This identity changed and requires a fresh verification.' : peer?.trust?.crossSigningVerified ? 'Current cross-signing identity is verified.' : peer?.trust?.verified ? 'Verified on this device.' : 'Unverified devices are shown below.'}</small></div></div>
        {peer?.error && <p className="verification-muted">{peer.error}</p>}
        {!peer?.devices.length && <p className="verification-muted">Contact device information is loading or unavailable.</p>}
        {!!peer?.devices.length && <div className="verification-device-list">{peer.devices.map((device) => <DeviceRow key={`${device.userId}:${device.deviceId}`} device={device}/>)}</div>}
        {peerRoomId && <button type="button" className="chat-header-action verification-own-request" disabled={!actionsEnabled || !canVerifyPeer || Boolean(peer?.trust?.crossSigningVerified && !peer.trust.needsUserApproval)} onClick={() => peerUserId && onRequestPeer(peerUserId, peerRoomId)}>
          {peer?.trust?.needsUserApproval ? 'Re-verify changed identity' : peer?.trust?.crossSigningVerified ? 'Identity verified' : 'Verify this person in this encrypted chat'}
        </button>}
      </div>}

      <div className="verification-flow-section">
        <div className="verification-section-heading"><div><h3>Verification requests</h3><small>Incoming requests are never accepted automatically.</small></div></div>
        {!snapshot.flows.length && <p className="verification-muted">No active verification requests.</p>}
        {snapshot.flows.map((flow) => <VerificationFlow key={flow.id} flow={flow} busy={busy || !secure || !connected || Boolean(activePrompt)} onAccept={onAccept} onReject={onReject} onStartSas={onStartSas} onConfirmSas={(id) => void handleConfirmSas(id)} onMismatchSas={onMismatchSas} onCancel={onCancel} onDismiss={onDismiss}/>) }
      </div>

      <div className="verification-footer"><LockKeyhole size={14}/><span>SA Chat does not store or display private cryptographic keys. The existing room-key recovery feature remains separate.</span></div>
    </section>
  </div>
}

function formatDeviceMetadata(device: DeviceView) {
  const parts = [`${device.deviceId}${device.isCurrent ? ' · This device' : ''}`]
  if (typeof device.lastSeenTs === 'number') {
    parts.push(`Last active ${new Date(device.lastSeenTs).toLocaleString()}`)
  }
  if (device.lastSeenIp) {
    parts.push(`IP ${device.lastSeenIp}`)
  }
  return parts.join(' · ')
}

function DeviceRow({ device, showMetadata = false, action }: { device: DeviceView; showMetadata?: boolean; action?: React.ReactNode }) {
  const icon = device.trust === 'verified' ? <Shield size={15}/> : device.trust === 'blocked' ? <ShieldAlert size={15}/> : device.trust === 'unknown' ? <CircleHelp size={15}/> : <ShieldAlert size={15}/>
  return <div className={`verification-device-row verification-trust-${device.trust}`}>
    <span className="verification-device-icon"><Smartphone size={16}/></span>
    <span className="verification-device-copy"><strong>{device.displayName || (device.isCurrent ? 'This device' : 'Matrix device')}</strong><small className="verification-device-meta">{showMetadata ? formatDeviceMetadata(device) : `${device.deviceId}${device.isCurrent ? ' · This device' : ''}`}</small></span>
    <span className="verification-device-status" aria-label={`${deviceTrustLabel(device)}. ${deviceTrustDetail(device)}`}>{icon}<span><strong>{deviceTrustLabel(device)}</strong><small>{deviceTrustDetail(device)}</small></span></span>
    {action}
  </div>
}

function VerificationFlow({
  flow, busy, onAccept, onReject, onStartSas, onConfirmSas, onMismatchSas, onCancel, onDismiss,
}: {
  flow: VerificationFlowView
  busy: boolean
  onAccept: (id: string) => void
  onReject: (id: string) => void
  onStartSas: (id: string) => void
  onConfirmSas: (id: string) => void
  onMismatchSas: (id: string) => void
  onCancel: (id: string) => void
  onDismiss: (id: string) => void
}) {
  const terminal = flow.completed || flow.phase === VerificationPhase.Done || flow.phase === VerificationPhase.Cancelled
  const requested = flow.phase === VerificationPhase.Requested
  const timedOut = flow.timeoutMs === 0 && flow.phase !== VerificationPhase.Cancelled && !flow.completed
  const expires = flow.timeoutMs === null ? '' : ` · ${Math.max(0, Math.ceil(flow.timeoutMs / 1000))}s remaining`
  return <article className="verification-flow-card" aria-live="polite">
    <div className="verification-flow-heading"><span className="verification-flow-icon">{flow.completed ? <Check size={15}/> : timedOut ? <Clock3 size={15}/> : <Shield size={15}/>}</span><div><strong>{phaseLabel(flow)}</strong><small>{flow.otherUserId}{flow.otherDeviceId ? ` · ${flow.otherDeviceId}` : ''}{expires}</small></div></div>
    {flow.sas && !flow.sasConfirmed && <div className="verification-sas-panel">
      <p>Compare these values on both devices through a trusted channel. Only choose Match if every value is identical.</p>
      {flow.sas.emoji?.length ? <div className="verification-sas-emojis" role="group" aria-label="Seven emoji safety number">{flow.sas.emoji.map(({ emoji, name }, index) => <span key={`${emoji}-${index}`} aria-label={`${name}, ${emoji}`} title={name}><span aria-hidden="true">{emoji}</span><small>{name}</small></span>)}</div> : flow.sas.decimal ? <div className="verification-sas-decimal" aria-label={`Safety numbers ${flow.sas.decimal.join(', ')}`}>{flow.sas.decimal.map((value, index) => <strong key={index}>{value}</strong>)}</div> : <p role="alert">The SDK did not provide a supported SAS display. Cancel and restart verification.</p>}
      <div className="verification-flow-actions"><button type="button" className="auth-submit verification-match" disabled={busy || (!flow.sas.emoji?.length && !flow.sas.decimal)} onClick={() => onConfirmSas(flow.id)}><Check size={15}/> Match</button><button type="button" className="chat-header-action verification-mismatch" disabled={busy} onClick={() => onMismatchSas(flow.id)}>Does not match</button></div>
    </div>}
    {flow.sas && flow.sasConfirmed && <p className="verification-muted">You confirmed a match. Waiting for the other device to confirm.</p>}
    {!flow.sas && requested && flow.direction === 'incoming' && <p className="verification-muted">Another Matrix device is asking to verify identity. Accept only if you expected this request and can compare the SAS values.</p>}
    {!flow.sas && flow.phase === VerificationPhase.Ready && <p className="verification-muted">Both sides accepted the request. Start the SAS comparison when both people are ready.</p>}
    {flow.error && <p className="verification-flow-error" role="alert">{flow.error}</p>}
    <div className="verification-flow-actions">
      {!terminal && requested && flow.direction === 'incoming' && <><button type="button" className="auth-submit" disabled={busy} onClick={() => onAccept(flow.id)}>Accept request</button><button type="button" className="chat-header-action" disabled={busy} onClick={() => onReject(flow.id)}>Decline</button></>}
      {!terminal && requested && flow.direction === 'outgoing' && <span className="verification-muted">Waiting for the other device to accept.</span>}
      {!terminal && flow.phase === VerificationPhase.Ready && <button type="button" className="auth-submit" disabled={busy} onClick={() => onStartSas(flow.id)}>Start SAS comparison</button>}
      {!terminal && <button type="button" className="chat-header-action verification-cancel" disabled={busy} onClick={() => onCancel(flow.id)}>Cancel verification</button>}
      {terminal && <button type="button" className="chat-header-action" onClick={() => onDismiss(flow.id)}>Dismiss</button>}
    </div>
  </article>
}
