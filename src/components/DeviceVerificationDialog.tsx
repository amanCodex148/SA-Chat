import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Check, CircleHelp, Clock3, Eye, KeyRound, LockKeyhole, LogOut, MoreVertical, Pencil, RotateCcw, Shield, ShieldAlert, Smartphone, Trash2, X } from 'lucide-react'
import { VerificationPhase } from 'matrix-js-sdk/lib/crypto-api/verification.js'
import {
  getAliasesForContact,
  getHiddenDevicesForContact,
  hideRemoteDevice,
  isOwnMatrixDevice,
  resolveContactDeviceDisplay,
  restoreRemoteDeviceOriginalName,
  setRemoteDeviceAlias,
  unhideAllRemoteDevices,
  unhideRemoteDevice,
  type HiddenRemoteDeviceRecord,
} from '../contactDevicePreferences'
import type { DeviceView, MatrixVerificationSnapshot, RoomDeviceTrustStatus, RoomSecuritySummary, VerificationFlowView } from '../matrixVerification'
import type { SecuritySetupStatus } from '../matrixSecuritySetup'

type DialogPrompt =
  | { type: 'password'; targetKind: 'single' | 'others' | 'rename'; targetLabel: string; errorMessage?: string }
  | { type: 'recovery-key'; secretName: string; errorMessage?: string }

type SessionSummary = {
  rememberMe: boolean
  deviceId?: string
  platform?: string
  createdAt?: number
  lastActiveAt?: number
  sessionExpiresAt?: number
  backupStateLabel?: string
}

type PendingDialogPrompt = {
  prompt: DialogPrompt
  resolve: (value: string | null) => void
}

type OpenDeviceMenu = {
  cardKey: string
  device: DeviceView
  isOwn: boolean
  hasCustomAlias: boolean
  left: number
  top: number
  triggerId: string
}

type Props = {
  open: boolean
  snapshot: MatrixVerificationSnapshot
  roomSecuritySummary?: RoomSecuritySummary | null
  securitySetupStatus: SecuritySetupStatus | null
  sessionSummary?: SessionSummary
  ownUserId: string
  peerUserId?: string
  peerRoomId?: string
  availableContacts?: Array<{ userId: string; roomId: string; displayName: string }>
  initialTab?: 'requests' | 'contact' | 'devices'
  onSelectContact?: (userId: string) => void
  connected: boolean
  busy: boolean
  actionError?: string | null
  onDismissActionError?: () => void
  onClose: () => void
  onRefresh: () => void
  onOpenSecuritySetup: () => void
  onOpenRecovery?: () => void
  onRequestOwn: () => void
  onRequestDevice: (userId: string, deviceId: string) => void
  onRequestPeer: (userId: string, roomId: string) => void
  onRenameDevice: (
    deviceId: string,
    displayName: string,
    requestPassword?: (errorMessage?: string) => Promise<string | null>,
    targetUserId?: string,
  ) => Promise<void>
  onRevokeDevice: (
    deviceId: string,
    requestPassword: (errorMessage?: string) => Promise<string | null>,
    options?: { targetUserId?: string; allowCurrentDevice?: boolean },
  ) => Promise<void>
  onRevokeOtherDevices?: (requestPassword: (errorMessage?: string) => Promise<string | null>) => Promise<string[]>
  onSetDeviceBlocked?: (userId: string, deviceId: string, blocked: boolean) => Promise<void>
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
  if (flow.timeoutMs === 0) return 'Request expired'
  if (flow.sasConfirmed) return 'Waiting for confirmation…'
  if (flow.sas) return 'Compare emoji or numbers'
  if (flow.phase === VerificationPhase.Started) return 'Starting verification…'
  if (flow.phase === VerificationPhase.Ready) return 'Request accepted · Ready to verify'
  return flow.direction === 'incoming' ? 'Incoming request' : 'Waiting for acceptance'
}

function deviceTrustLabel(device: DeviceView) {
  if (device.trustState === 'verified_cross_signed' || device.trust === 'verified') return 'Cross-signed'
  if (device.trustState === 'verified_local_only') return 'Locally verified'
  if (device.trust === 'blocked') return 'Blocked on this device'
  if (device.trust === 'unverified') return 'Not verified'
  return 'Status unavailable'
}

function deviceTrustDetail(device: DeviceView) {
  if (device.trustState === 'verified_cross_signed' || device.trust === 'verified') {
    return 'Verified through cross-signing'
  }
  if (device.trustState === 'verified_local_only') {
    return device.isCurrent
      ? 'Local session trust only; not cross-signed yet'
      : 'Locally verified only; not cross-signed'
  }
  if (device.isCurrent && !device.crossSigningVerified) return 'This session is not cross-signed yet'
  return device.signedByOwner ? 'Signed by account; verification not established' : 'No trusted signature recorded'
}

function roomDeviceStatusLabel(status: RoomDeviceTrustStatus) {
  switch (status) {
    case 'verified': return 'Verified (cross-signed)'
    case 'verified_local_only': return 'Locally verified'
    case 'unverified': return 'Unverified'
    case 'pending': return 'Verification pending'
    case 'failed': return 'Verification failed'
    case 'blocked': return 'Blocked'
    case 'unknown': return 'Unknown / unavailable'
  }
}

export function DeviceVerificationDialog(props: Props) {
  const {
    open, snapshot, roomSecuritySummary, securitySetupStatus, sessionSummary, ownUserId, peerUserId, peerRoomId, availableContacts = [], initialTab, onSelectContact, connected, busy, actionError, onDismissActionError,
    onClose, onRefresh, onOpenSecuritySetup, onOpenRecovery, onRequestOwn, onRequestDevice, onRequestPeer,
    onRenameDevice, onRevokeDevice, onRevokeOtherDevices, onSetDeviceBlocked,
    onAccept, onReject, onStartSas, onConfirmSas, onMismatchSas, onCancel, onDismiss,
  } = props
  const [editingDeviceId, setEditingDeviceId] = useState<string | null>(null)
  const [deviceNameInput, setDeviceNameInput] = useState('')
  const [confirmRevokeId, setConfirmRevokeId] = useState<string | null>(null)
  const [confirmSelfRevokeAck, setConfirmSelfRevokeAck] = useState(false)
  const [confirmRevokeOthers, setConfirmRevokeOthers] = useState(false)
  const [deviceActionError, setDeviceActionError] = useState('')
  const [deviceActionNotice, setDeviceActionNotice] = useState('')
  const [activePrompt, setActivePrompt] = useState<DialogPrompt | null>(null)
  const [promptInput, setPromptInput] = useState('')
  const [remoteAliases, setRemoteAliases] = useState<Record<string, string>>({})
  const [hiddenDevices, setHiddenDevices] = useState<HiddenRemoteDeviceRecord[]>([])
  const [showHiddenDevicesManager, setShowHiddenDevicesManager] = useState(false)
  const [openMenu, setOpenMenu] = useState<OpenDeviceMenu | null>(null)
  const [editingRemoteKey, setEditingRemoteKey] = useState<string | null>(null)
  const [remoteAliasInput, setRemoteAliasInput] = useState('')
  const [confirmHideDevice, setConfirmHideDevice] = useState<DeviceView | null>(null)
  const [confirmBlockDevice, setConfirmBlockDevice] = useState<DeviceView | null>(null)
  const [localActionBusy, setLocalActionBusy] = useState(false)
  const pendingPrompt = useRef<PendingDialogPrompt | null>(null)
  const menuRef = useRef<HTMLDivElement | null>(null)
  const menuTriggerRefs = useRef(new Map<string, HTMLButtonElement>())
  const actionLockRef = useRef(false)

  useEffect(() => {
    if (!open || !ownUserId || !peerUserId || ownUserId === peerUserId) {
      setRemoteAliases({})
      setHiddenDevices([])
      return
    }
    setRemoteAliases(getAliasesForContact(ownUserId, peerUserId))
    setHiddenDevices(getHiddenDevicesForContact(ownUserId, peerUserId))
  }, [open, ownUserId, peerUserId])

  useEffect(() => {
    if (!open) {
      setOpenMenu(null)
      setEditingRemoteKey(null)
      setConfirmHideDevice(null)
      setConfirmBlockDevice(null)
      setShowHiddenDevicesManager(false)
      setConfirmSelfRevokeAck(false)
      setConfirmRevokeId(null)
      setConfirmRevokeOthers(false)
      setDeviceNameInput('')
    }
  }, [open])

  useEffect(() => {
    if (!openMenu) return
    const firstItem = menuRef.current?.querySelector<HTMLButtonElement>('button[role="menuitem"]:not(:disabled)')
    firstItem?.focus({ preventScroll: true })
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        const trigger = menuTriggerRefs.current.get(openMenu.cardKey)
        setOpenMenu(null)
        trigger?.focus({ preventScroll: true })
      } else if (event.key === 'Tab') {
        setOpenMenu(null)
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [openMenu])

  if (!open) return null

  function refreshContactPreferences() {
    if (!ownUserId || !peerUserId || ownUserId === peerUserId) return
    setRemoteAliases(getAliasesForContact(ownUserId, peerUserId))
    setHiddenDevices(getHiddenDevicesForContact(ownUserId, peerUserId))
  }

  function closeDeviceMenu(restoreFocus = false) {
    const triggerKey = openMenu?.cardKey
    setOpenMenu(null)
    if (restoreFocus && triggerKey) {
      menuTriggerRefs.current.get(triggerKey)?.focus({ preventScroll: true })
    }
  }

  function toggleDeviceMenu(cardKey: string, device: DeviceView, hasCustomAlias: boolean, buttonEl: HTMLButtonElement) {
    if (openMenu?.cardKey === cardKey) {
      closeDeviceMenu(false)
      return
    }
    const rect = buttonEl.getBoundingClientRect()
    const menuWidth = 216
    const menuHeight = hasCustomAlias ? 132 : 94
    const left = Math.max(12, Math.min(rect.right - menuWidth, window.innerWidth - menuWidth - 12))
    const fitsBelow = rect.bottom + 6 + menuHeight <= window.innerHeight - 12
    const top = fitsBelow
      ? rect.bottom + 6
      : Math.max(12, rect.top - menuHeight - 6)
    setOpenMenu({
      cardKey,
      device,
      isOwn: isOwnMatrixDevice(device, ownUserId),
      hasCustomAlias,
      left,
      top,
      triggerId: `device-menu-trigger-${cardKey}`,
    })
  }

  function handleMenuKeyDown(event: React.KeyboardEvent<HTMLDivElement>) {
    const items = [...(menuRef.current?.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]:not(:disabled)') ?? [])]
    if (!items.length) return
    const currentIdx = items.indexOf(document.activeElement as HTMLButtonElement)
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      items[(currentIdx + 1) % items.length]?.focus({ preventScroll: true })
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      items[(currentIdx - 1 + items.length) % items.length]?.focus({ preventScroll: true })
    } else if (event.key === 'Home') {
      event.preventDefault()
      items[0]?.focus({ preventScroll: true })
    } else if (event.key === 'End') {
      event.preventDefault()
      items[items.length - 1]?.focus({ preventScroll: true })
    }
  }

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

  async function submitRename(event: React.FormEvent, device: DeviceView) {
    event.preventDefault()
    if (actionLockRef.current) return
    actionLockRef.current = true
    setLocalActionBusy(true)
    setDeviceActionError('')
    setDeviceActionNotice('')
    try {
      if (!isOwnMatrixDevice(device, ownUserId)) {
        throw new Error('Use a local alias for another user’s Matrix device.')
      }
      await onRenameDevice(
        device.deviceId,
        deviceNameInput,
        (errorMessage) => askPrompt({
          type: 'password',
          targetKind: 'rename',
          targetLabel: device.deviceId,
          ...(errorMessage ? { errorMessage } : {}),
        }),
        device.userId,
      )
      setEditingDeviceId(null)
      setDeviceNameInput('')
      setDeviceActionNotice(`Updated server device name for ${device.deviceId}.`)
    } catch (error) {
      setDeviceActionError(error instanceof Error ? error.message : 'Could not rename this device.')
    } finally {
      actionLockRef.current = false
      setLocalActionBusy(false)
    }
  }

  async function confirmRevoke(device: DeviceView) {
    if (actionLockRef.current) return
    if (device.isCurrent && !confirmSelfRevokeAck) {
      setDeviceActionError('Confirm explicitly that you understand revoking this active device signs you out immediately.')
      return
    }
    actionLockRef.current = true
    setLocalActionBusy(true)
    setDeviceActionError('')
    setDeviceActionNotice('')
    try {
      await onRevokeDevice(
        device.deviceId,
        (errorMessage) => askPrompt({
          type: 'password',
          targetKind: 'single',
          targetLabel: device.deviceId,
          ...(errorMessage ? { errorMessage } : {}),
        }),
        { targetUserId: device.userId, allowCurrentDevice: device.isCurrent ? confirmSelfRevokeAck : true },
      )
      setConfirmRevokeId(null)
      setConfirmSelfRevokeAck(false)
    } catch (error) {
      setDeviceActionError(error instanceof Error ? error.message : 'Could not revoke this device.')
    } finally {
      actionLockRef.current = false
      setLocalActionBusy(false)
    }
  }

  function submitRemoteAlias(event: React.FormEvent, device: DeviceView) {
    event.preventDefault()
    if (actionLockRef.current) return
    setDeviceActionError('')
    setDeviceActionNotice('')
    if (isOwnMatrixDevice(device, ownUserId)) {
      setDeviceActionError('Own devices must use authenticated server renaming.')
      return
    }
    try {
      const savedAlias = setRemoteDeviceAlias(ownUserId, device.userId, device.deviceId, remoteAliasInput)
      refreshContactPreferences()
      setEditingRemoteKey(null)
      setRemoteAliasInput('')
      setDeviceActionNotice(`Saved local alias "${savedAlias}" for ${device.deviceId}. Original Matrix name and verification status were not altered.`)
    } catch (error) {
      setDeviceActionError(error instanceof Error ? error.message : 'Could not save the local device alias.')
    }
  }

  async function handleSetDeviceBlocked(device: DeviceView, blocked: boolean) {
    if (!onSetDeviceBlocked || actionLockRef.current) return
    actionLockRef.current = true
    setLocalActionBusy(true)
    setDeviceActionError('')
    setDeviceActionNotice('')
    try {
      await onSetDeviceBlocked(device.userId, device.deviceId, blocked)
      setConfirmBlockDevice(null)
      setDeviceActionNotice(
        blocked
          ? `Blocked ${device.deviceId} on this device only. Future room keys from this browser will not be shared with it.`
          : `Unblocked ${device.deviceId} on this device.`,
      )
    } catch (error) {
      setDeviceActionError(error instanceof Error ? error.message : 'Could not update local block status for this device.')
    } finally {
      actionLockRef.current = false
      setLocalActionBusy(false)
    }
  }

  function handleRestoreOriginalRemoteName(device: DeviceView) {
    if (actionLockRef.current) return
    setDeviceActionError('')
    setDeviceActionNotice('')
    restoreRemoteDeviceOriginalName(ownUserId, device.userId, device.deviceId)
    refreshContactPreferences()
    setEditingRemoteKey(null)
    setRemoteAliasInput('')
    setDeviceActionNotice(`Restored original Matrix device name for ${device.deviceId}.`)
  }

  function confirmRemoveRemoteDevice(device: DeviceView) {
    if (actionLockRef.current) return
    setDeviceActionError('')
    setDeviceActionNotice('')
    try {
      if (isOwnMatrixDevice(device, ownUserId)) {
        throw new Error('Own devices must be revoked via Matrix authentication rather than hidden locally.')
      }
      hideRemoteDevice(ownUserId, device.userId, device.deviceId, { originalName: device.displayName })
      refreshContactPreferences()
      setConfirmHideDevice(null)
      setEditingRemoteKey(null)
      setDeviceActionNotice(`Hid ${device.deviceId} from your Conversation Contact list. It remains active on Matrix and its verification status was not changed.`)
    } catch (error) {
      setDeviceActionError(error instanceof Error ? error.message : 'Could not remove this device from your view.')
    }
  }

  function handleUnhideRemoteDevice(deviceId: string) {
    if (!peerUserId) return
    setDeviceActionError('')
    unhideRemoteDevice(ownUserId, peerUserId, deviceId)
    refreshContactPreferences()
    setDeviceActionNotice(`Restored ${deviceId} to the Conversation Contact list.`)
  }

  function handleUnhideAllRemoteDevices() {
    if (!peerUserId) return
    setDeviceActionError('')
    unhideAllRemoteDevices(ownUserId, peerUserId)
    refreshContactPreferences()
    setShowHiddenDevicesManager(false)
    setDeviceActionNotice('Restored all hidden devices for this contact.')
  }

  async function confirmRevokeAllOthers() {
    if (!onRevokeOtherDevices) return
    setDeviceActionError('')
    setDeviceActionNotice('')
    try {
      const revokedIds = await onRevokeOtherDevices((errorMessage) => askPrompt({
        type: 'password',
        targetKind: 'others',
        targetLabel: `${otherOwnDevices.length} other Matrix device(s)`,
        ...(errorMessage ? { errorMessage } : {}),
      }))
      setConfirmRevokeOthers(false)
      setDeviceActionNotice(
        revokedIds.length > 0
          ? `Signed out ${revokedIds.length} other device(s). This session stayed active.`
          : 'No other devices remained to sign out.',
      )
    } catch (error) {
      setDeviceActionError(error instanceof Error ? error.message : 'Could not sign out other devices.')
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

  const [selectedContactRoomId, setSelectedContactRoomId] = useState<string>('')
  const activeFlowCount = snapshot.flows.filter((flow) => (
    !flow.completed
    && flow.phase !== VerificationPhase.Done
    && flow.phase !== VerificationPhase.Cancelled
  )).length
  const [activeTab, setActiveTab] = useState<'requests' | 'contact' | 'devices'>(() => (
    initialTab ?? (activeFlowCount > 0 ? 'requests' : 'devices')
  ))
  useEffect(() => {
    if (!open) return
    if (initialTab) setActiveTab(initialTab)
    else if (activeFlowCount > 0) setActiveTab('requests')
  }, [open, initialTab])
  useEffect(() => {
    if (activeFlowCount > 0 && snapshot.flows.some((flow) => flow.direction === 'incoming' && !flow.completed && flow.phase === VerificationPhase.Requested)) {
      setActiveTab('requests')
    }
  }, [activeFlowCount, snapshot.flows])

  const selectedContact = (peerUserId && peerRoomId)
    ? { userId: peerUserId, roomId: peerRoomId, displayName: availableContacts.find((c) => c.roomId === peerRoomId)?.displayName ?? peerUserId }
    : availableContacts.find((c) => c.roomId === selectedContactRoomId) ?? availableContacts[0] ?? null
  const effectivePeerUserId = selectedContact?.userId
  const effectivePeerRoomId = selectedContact?.roomId
  useEffect(() => {
    if (open && effectivePeerUserId) onSelectContact?.(effectivePeerUserId)
  }, [open, effectivePeerUserId, onSelectContact])

  const isDialogBusy = busy || localActionBusy
  const secure = snapshot.secureTransport
  const actionsEnabled = secure && connected && !isDialogBusy && !activePrompt
  const own = snapshot.users.find((user) => user.userId === ownUserId)
  const peer = effectivePeerUserId ? snapshot.users.find((user) => user.userId === effectivePeerUserId) : undefined
  const otherOwnDevices = own?.devices.filter((device) => !device.isCurrent) ?? []
  const hiddenDeviceIdSet = new Set(hiddenDevices.map((record) => record.deviceId))
  const visiblePeerDevices = peer?.devices.filter((device) => (
    isOwnMatrixDevice(device, ownUserId) || !hiddenDeviceIdSet.has(device.deviceId)
  )) ?? []
  const identityExists = Boolean(securitySetupStatus?.identityExists ?? snapshot.identityExists)
  const crossSigningAndRecoveryReady = Boolean(
    (securitySetupStatus?.crossSigningReady ?? snapshot.crossSigningReady)
    && (securitySetupStatus?.secretStorageReady ?? snapshot.secretStorageReady),
  )
  const canVerifyPeer = Boolean(effectivePeerUserId && effectivePeerRoomId && connected && snapshot.users.some((user) => user.userId === effectivePeerUserId))
  const hasActiveFlows = activeFlowCount > 0
  const flowsSection = (
    <div className={`verification-flow-section ${hasActiveFlows ? 'is-priority' : ''}`}>
      <div className="verification-section-heading"><div><h3>Verification requests</h3><small>Incoming requests are never accepted automatically.</small></div></div>
      {!snapshot.flows.length && <p className="verification-muted">No active verification requests.</p>}
      {snapshot.flows.map((flow) => <VerificationFlow key={flow.id} flow={flow} busy={busy || !secure || !connected || Boolean(activePrompt)} onAccept={onAccept} onReject={onReject} onStartSas={onStartSas} onConfirmSas={(id) => void handleConfirmSas(id)} onMismatchSas={onMismatchSas} onCancel={onCancel} onDismiss={onDismiss}/>)}
    </div>
  )

  return <div className="modal-scrim verification-scrim" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget && !busy && !activePrompt) onClose() }}>
    <section className="account-modal verification-modal" role="dialog" aria-modal="true" aria-labelledby="verification-title">
      <div className="modal-heading">
        <div><span>SESSIONS, DEVICES & IDENTITY</span><h2 id="verification-title">Sessions & devices</h2></div>
        <button className="icon-btn" type="button" aria-label="Close device verification" disabled={busy || Boolean(activePrompt)} onClick={onClose}><X size={17}/></button>
      </div>

      <div className="verification-tabs verification-section-tabs" role="tablist" aria-label="Verification sections">
        <button type="button" role="tab" aria-selected={activeTab === 'requests'} className={`verification-tab ${activeTab === 'requests' ? 'is-active' : ''}`} onClick={() => setActiveTab('requests')}>
          Requests{activeFlowCount > 0 ? ` (${activeFlowCount})` : ''}
        </button>
        <button type="button" role="tab" aria-selected={activeTab === 'contact'} className={`verification-tab ${activeTab === 'contact' ? 'is-active' : ''}`} onClick={() => setActiveTab('contact')}>
          Contact
        </button>
        <button type="button" role="tab" aria-selected={activeTab === 'devices'} className={`verification-tab ${activeTab === 'devices' ? 'is-active' : ''}`} onClick={() => setActiveTab('devices')}>
          My devices
        </button>
      </div>

      {actionError && (
        <div className="verification-warning" role="alert" style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: '0.75rem' }}>
          <span>{actionError}</span>
          {onDismissActionError && (
            <button type="button" className="verification-dismiss-btn" aria-label="Dismiss verification error" onClick={onDismissActionError}>
              <X size={14} />
            </button>
          )}
        </div>
      )}

      {activeTab === 'requests' && flowsSection}

      {sessionSummary && (
        <div className="security-setup-status session-summary-card" aria-label="Current device session">
          <div>
            <span>Current session persistence</span>
            <strong className={sessionSummary.rememberMe ? 'is-ready' : ''}>
              {sessionSummary.rememberMe ? 'Remembered on this device' : 'Session-only (this browser visit)'}
            </strong>
          </div>
          {sessionSummary.deviceId && (
            <div>
              <span>Current Matrix device</span>
              <strong><code>{sessionSummary.deviceId}</code>{sessionSummary.platform ? ` · ${sessionSummary.platform}` : ''}</strong>
            </div>
          )}
          {sessionSummary.sessionExpiresAt && (
            <div>
              <span>{sessionSummary.rememberMe ? 'Remembered session expires' : 'Session window ends'}</span>
              <strong>{new Date(sessionSummary.sessionExpiresAt).toLocaleString()}</strong>
            </div>
          )}
          {sessionSummary.lastActiveAt && (
            <div>
              <span>Last active on this device</span>
              <strong>{new Date(sessionSummary.lastActiveAt).toLocaleString()}</strong>
            </div>
          )}
          {sessionSummary.backupStateLabel && (
            <div>
              <span>Key backup status</span>
              <strong>{sessionSummary.backupStateLabel}</strong>
            </div>
          )}
          {onOpenRecovery && (
            <div className="session-summary-actions">
              <button type="button" className="chat-header-action" onClick={() => { onClose(); onOpenRecovery() }}>
                <KeyRound size={13}/> Encryption & chat recovery
              </button>
            </div>
          )}
        </div>
      )}

      <div className="verification-safety" role="note">
        <ShieldAlert size={17}/>
        <span><strong>Encryption does not verify identity.</strong><small>Only confirm after comparing the same emoji or numbers with the other person over a trusted channel. Never approve a mismatch.</small></span>
      </div>

      {!secure && <div className="auth-error" role="alert">Device verification requires a secure browser context such as HTTPS or localhost. Insecure LAN test mode cannot be used to verify identity.</div>}
      {secure && !connected && <div className="auth-error" role="status">Verification actions are paused while the Matrix connection is offline.</div>}
      {deviceActionError && <div className="auth-error" role="alert">{deviceActionError}</div>}
      {deviceActionNotice && <div className="key-recovery-status" role="status">{deviceActionNotice}</div>}

      {activePrompt?.type === 'password' && <form className="setup-prompt verification-inline-prompt" onSubmit={(event) => { event.preventDefault(); settlePrompt(promptInput || null) }}>
        <h3><LockKeyhole size={15}/> {activePrompt.targetKind === 'others' ? 'Sign out all other devices' : activePrompt.targetKind === 'rename' ? 'Confirm device rename' : 'Confirm device revocation'}</h3>
        {activePrompt.errorMessage && <p className="auth-error" role="alert">{activePrompt.errorMessage}</p>}
        <label>Matrix account password<input type="password" autoComplete="current-password" autoFocus value={promptInput} onChange={(event) => setPromptInput(event.target.value)} placeholder="Password for this Matrix account"/></label>
        <small>
          {activePrompt.targetKind === 'others'
            ? `Signing out ${activePrompt.targetLabel} requires interactive authentication. Your current device stays active and encrypted.`
            : activePrompt.targetKind === 'rename'
              ? <>Renaming device <code>{activePrompt.targetLabel}</code> requires interactive authentication from the homeserver. SA Chat does not store your password.</>
              : <>Removing device <code>{activePrompt.targetLabel}</code> requires interactive authentication and ends that device’s active Matrix session. SA Chat does not store your password.</>}
        </small>
        <div className="verification-flow-actions"><button className={`auth-submit ${activePrompt.targetKind === 'rename' ? '' : 'danger-submit'}`} type="submit" disabled={!promptInput}>{activePrompt.targetKind === 'rename' ? 'Authenticate & rename' : 'Authenticate & revoke'}</button><button type="button" className="chat-header-action" onClick={() => settlePrompt(null)}>Cancel</button></div>
      </form>}

      {activePrompt?.type === 'recovery-key' && <form className="setup-prompt verification-inline-prompt" onSubmit={(event) => { event.preventDefault(); settlePrompt(promptInput.trim() || null) }}>
        <h3><KeyRound size={15}/> Unlock cross-signing from Secret Storage</h3>
        {activePrompt.errorMessage && <p className="auth-error" role="alert">{activePrompt.errorMessage}</p>}
        <label>Enter your Matrix recovery key<input autoComplete="off" autoFocus value={promptInput} onChange={(event) => setPromptInput(event.target.value)} placeholder="Paste your recovery key"/></label>
        <small>Cross-signing private keys needed for “{activePrompt.secretName}” are stored in Secret Storage. Entering the key unlocks them in memory for this session without replacing any keys.</small>
        <div className="verification-flow-actions"><button className="auth-submit" type="submit" disabled={!promptInput.trim()}>Unlock & confirm match</button><button type="button" className="chat-header-action" onClick={() => settlePrompt(null)}>Cancel</button></div>
      </form>}

      {activeTab === 'devices' && <div className="verification-device-section">
        <div className="verification-section-heading"><div><h3>Your devices</h3><small>{own?.trust?.needsUserApproval ? 'Your signing identity changed and needs review.' : own?.trust?.crossSigningVerified ? 'Your cross-signing identity is verified.' : 'Devices on this account and their trust state.'}</small></div><button type="button" className="chat-header-action" onClick={onRefresh} disabled={busy || !connected}>{own?.loadState === 'loading' ? 'Refreshing…' : 'Refresh'}</button></div>
        {own?.loadState === 'error' && <div className="verification-device-error" role="alert"><span>{own.error || 'Could not load device information.'}</span><button type="button" className="chat-header-action" disabled={busy || !connected} onClick={onRefresh}>Retry</button></div>}
        {own?.loadState !== 'error' && !own?.devices.length && <p className="verification-muted">{own?.loadState === 'empty' ? 'No active devices reported by the homeserver.' : 'Loading device information…'}</p>}
        {!!own?.devices.length && <div className="verification-device-list">{own.devices.map((device) => {
          const ownCardKey = `own:${device.userId}:${device.deviceId}`
          return <div className="verification-device-item" key={`${device.userId}:${device.deviceId}`}>
          <DeviceRow device={device} showMetadata action={<div className="verification-device-actions">
            {!device.isCurrent && snapshot.crossSigningReady && <button type="button" className="chat-header-action" disabled={!actionsEnabled} onClick={() => { setActiveTab('requests'); onRequestDevice(device.userId, device.deviceId) }}>Verify device</button>}
            <button type="button" className="chat-header-action" aria-label={`Rename ${device.displayName || device.deviceId}`} disabled={isDialogBusy || !connected || Boolean(activePrompt)} onClick={() => { setDeviceActionError(''); setConfirmRevokeId(null); setConfirmSelfRevokeAck(false); setEditingDeviceId(ownCardKey); setDeviceNameInput(device.displayName ?? '') }}><Pencil size={13}/> Rename</button>
            <button type="button" className="chat-header-action verification-revoke-btn" aria-label={`Revoke ${device.displayName || device.deviceId}`} disabled={isDialogBusy || !connected || Boolean(activePrompt)} onClick={() => { setDeviceActionError(''); setEditingDeviceId(null); setConfirmSelfRevokeAck(false); setConfirmRevokeId(ownCardKey) }}><Trash2 size={13}/> Revoke</button>
          </div>}/>
          {editingDeviceId === ownCardKey && <form className="verification-device-rename" onSubmit={(event) => void submitRename(event, device)}>
            <input autoFocus value={deviceNameInput} maxLength={128} onChange={(event) => setDeviceNameInput(event.target.value)} placeholder="Device display name" aria-label="New device name"/>
            <button type="submit" className="auth-submit" disabled={isDialogBusy || !deviceNameInput.trim()}>Save</button>
            <button type="button" className="chat-header-action" disabled={isDialogBusy} onClick={() => { setEditingDeviceId(null); setDeviceNameInput('') }}>Cancel</button>
          </form>}
          {confirmRevokeId === ownCardKey && <div className="verification-device-revoke-confirm" role="alert">
            <span>{device.isCurrent ? 'Revoke this active browser session? You will be signed out immediately and local encryption keys on this device will be erased. This does not delete your chat history.' : 'Permanently revoke this device on the homeserver? Its access and refresh tokens will be invalidated immediately. This does not delete your chat history.'}</span>
            {device.isCurrent && (
              <label className="verification-self-revoke-ack">
                <input type="checkbox" checked={confirmSelfRevokeAck} onChange={(event) => setConfirmSelfRevokeAck(event.target.checked)}/>
                <span>I understand revoking this current active device will sign me out immediately.</span>
              </label>
            )}
            <div className="verification-flow-actions">
              <button type="button" className="auth-submit danger-submit" disabled={isDialogBusy || (device.isCurrent && !confirmSelfRevokeAck)} onClick={() => void confirmRevoke(device)}>Confirm revoke</button>
              <button type="button" className="chat-header-action" disabled={isDialogBusy} onClick={() => { setConfirmRevokeId(null); setConfirmSelfRevokeAck(false) }}>Cancel</button>
            </div>
          </div>}
        </div>})}</div>}
        {otherOwnDevices.length > 0 && <button type="button" className="chat-header-action verification-own-request" disabled={!actionsEnabled || !identityExists} onClick={() => { setActiveTab('requests'); onRequestOwn() }}>{identityExists ? 'Verify with another of my devices' : 'Set up cross-signing first'}</button>}
        {otherOwnDevices.length > 0 && onRevokeOtherDevices && !confirmRevokeOthers && (
          <button
            type="button"
            className="chat-header-action verification-own-request verification-revoke-btn"
            disabled={busy || !connected || !secure || Boolean(activePrompt)}
            onClick={() => { setDeviceActionError(''); setDeviceActionNotice(''); setConfirmRevokeId(null); setConfirmRevokeOthers(true) }}
          >
            <LogOut size={14}/> Sign out all other devices ({otherOwnDevices.length})
          </button>
        )}
        {confirmRevokeOthers && (
          <div className="verification-device-revoke-confirm" role="alert">
            <span>Sign out all {otherOwnDevices.length} other Matrix device(s)? Your current device remains signed in, and revoked devices will need to log in and verify or recover again.</span>
            <div className="verification-flow-actions">
              <button type="button" className="auth-submit danger-submit" disabled={busy} onClick={() => void confirmRevokeAllOthers()}>Confirm sign out others</button>
              <button type="button" className="chat-header-action" disabled={busy} onClick={() => setConfirmRevokeOthers(false)}>Cancel</button>
            </div>
          </div>
        )}
        <button type="button" className="chat-header-action verification-own-request" disabled={!connected || busy || Boolean(activePrompt)} onClick={onOpenSecuritySetup}>{crossSigningAndRecoveryReady ? 'Cross-signing & recovery ready' : 'Set up or restore cross-signing'}</button>
        {snapshot.crossSigningReady === false && <p className="verification-muted">This device does not have ready cross-signing keys. Specific-device verification is hidden until your Matrix cross-signing setup is ready.</p>}
      </div>}

      {activeTab === 'contact' && <div className="verification-device-section">
        {roomSecuritySummary && (
          <div className="security-setup-status room-security-summary" aria-label="Conversation security overview">
            <div>
              <span>Conversation room ID</span>
              <strong><code>{roomSecuritySummary.roomId}</code></strong>
            </div>
            <div>
              <span>Encryption</span>
              <strong className={roomSecuritySummary.encrypted ? 'is-ready' : ''}>
                {roomSecuritySummary.encrypted ? 'Enabled (E2EE)' : 'Not encrypted'}
              </strong>
            </div>
            <div>
              <span>Participants</span>
              <strong>{roomSecuritySummary.memberCount} member(s)</strong>
            </div>
            <div>
              <span>Device trust summary</span>
              <strong>
                {roomSecuritySummary.verifiedDeviceCount} cross-signed
                {roomSecuritySummary.localOnlyVerifiedDeviceCount > 0 ? ` · ${roomSecuritySummary.localOnlyVerifiedDeviceCount} locally verified` : ''}
                {` · ${roomSecuritySummary.unverifiedDeviceCount} unverified`}
                {roomSecuritySummary.pendingDeviceCount > 0 ? ` · ${roomSecuritySummary.pendingDeviceCount} pending` : ''}
                {roomSecuritySummary.failedDeviceCount > 0 ? ` · ${roomSecuritySummary.failedDeviceCount} failed` : ''}
                {roomSecuritySummary.blockedDeviceCount > 0 ? ` · ${roomSecuritySummary.blockedDeviceCount} blocked` : ''}
                {roomSecuritySummary.unknownDeviceCount > 0 ? ` · ${roomSecuritySummary.unknownDeviceCount} unknown` : ''}
              </strong>
            </div>
            {roomSecuritySummary.overallStatus === 'warning' && (
              <div className="verification-device-error" role="alert">
                <span>One or more participant identities changed or devices are blocked/failed verification. Review carefully before trusting this conversation.</span>
              </div>
            )}
            {roomSecuritySummary.members.length > 0 && (
              <div className="verification-device-list" aria-label="Per-room member and device verification status">
                {roomSecuritySummary.members.map((member) => (
                  <div key={member.userId} className="verification-device-item">
                    <div className="verification-section-heading">
                      <div>
                        <strong>{member.displayName}{member.isSelf ? ' (You)' : ''}</strong>
                        <small><code>{member.userId}</code> · {member.devices.length} device(s){member.hasChangedIdentity ? ' · Identity changed' : member.hasUnverifiedDevices === true ? ' · Has unverified devices' : member.hasUnverifiedDevices === false && member.loadState === 'loaded' ? ' · All devices verified' : member.loadState === 'error' ? ' · Device trust unavailable' : member.loadState === 'empty' ? ' · No active devices' : ' · Device trust loading'}</small>
                      </div>
                    </div>
                    {member.devices.map((device) => (
                      <div key={`${device.userId}:${device.deviceId}`} className={`verification-device-row verification-trust-${device.status === 'pending' || device.status === 'failed' || device.status === 'verified_local_only' ? 'unverified' : device.status}`}>
                        <span className="verification-device-icon"><Smartphone size={14}/></span>
                        <span className="verification-device-copy">
                          <strong>{device.displayName || (device.isCurrent ? 'This device' : 'Matrix device')}</strong>
                          <small className="verification-device-meta"><code>{device.deviceId}</code>{device.isCurrent ? ' · This device' : ''}{device.lastSeenTs ? ` · Last active ${new Date(device.lastSeenTs).toLocaleString()}` : ''}</small>
                        </span>
                        <span className="verification-device-status">
                          <span>
                            <strong>{roomDeviceStatusLabel(device.status)}</strong>
                            <small>{device.trustReason}</small>
                          </span>
                        </span>
                      </div>
                    ))}
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
        <div className="verification-section-heading">
          <div>
            <h3>Conversation contact</h3>
            <small>{selectedContact ? (peer?.trust?.needsUserApproval ? 'This identity changed and requires a fresh verification.' : peer?.trust?.crossSigningVerified ? 'Current cross-signing identity is verified.' : peer?.trust?.verified ? 'Verified on this device.' : 'Unverified devices are shown below.') : 'Select an encrypted conversation to inspect contact devices.'}</small>
          </div>
          {hiddenDevices.length > 0 && (
            <div className="verification-section-actions">
              <button
                type="button"
                className="chat-header-action"
                aria-expanded={showHiddenDevicesManager}
                onClick={() => { setShowHiddenDevicesManager((value) => !value); setDeviceActionError('') }}
              >
                <Eye size={13}/> Manage hidden devices ({hiddenDevices.length})
              </button>
            </div>
          )}
        </div>
        {!peerUserId && availableContacts.length > 1 && (
          <label className="verification-contact-picker">
            <span>Conversation</span>
            <select
              value={effectivePeerRoomId ?? ''}
              onChange={(event) => setSelectedContactRoomId(event.target.value)}
            >
              {availableContacts.map((contact) => (
                <option key={contact.roomId} value={contact.roomId}>{contact.displayName} ({contact.userId})</option>
              ))}
            </select>
          </label>
        )}
        {!selectedContact && <p className="verification-muted">No joined encrypted conversations yet. Start an encrypted chat first to verify a contact.</p>}
        {selectedContact && peer?.loadState === 'error' && (
          <div className="verification-device-error" role="alert">
            <span>{peer.error || 'Could not load contact device information.'}</span>
            <button type="button" className="chat-header-action" disabled={busy || !connected} onClick={onRefresh}>Retry</button>
          </div>
        )}
        {selectedContact && peer?.loadState !== 'error' && peer?.error && <p className="verification-muted">{peer.error}</p>}
        {selectedContact && peer?.loadState === 'loading' && !peer.devices.length && (
          <p className="verification-muted" role="status">Loading contact device information…</p>
        )}
        {selectedContact && peer?.loadState === 'empty' && !peer.devices.length && (
          <p className="verification-muted">No active devices were reported for this contact.</p>
        )}
        {selectedContact && (!peer || peer.loadState === 'idle' || (!peer.loadState && !peer.devices.length)) && (
          <div className="verification-device-error" role="status">
            <span>Contact device list has not loaded yet.</span>
            <button type="button" className="chat-header-action" disabled={busy || !connected} onClick={onRefresh}>Retry</button>
          </div>
        )}
        {selectedContact && peer?.loadState === 'loading' && !!peer.devices.length && (
          <p className="verification-muted" role="status">Refreshing contact devices…</p>
        )}
        {selectedContact && !!peer?.devices.length && visiblePeerDevices.length === 0 && (
          <p className="verification-muted">
            All {peer.devices.length} device(s) for this contact are currently hidden from your Conversation Contact list.
          </p>
        )}
        {!!visiblePeerDevices.length && (
          <div className="verification-device-list">
            {visiblePeerDevices.map((device) => {
              const cardKey = `peer:${device.userId}:${device.deviceId}`
              const isOwn = isOwnMatrixDevice(device, ownUserId)
              const resolved = isOwn
                ? { primaryName: device.displayName || (device.isCurrent ? 'This device' : 'Matrix device'), originalName: undefined, hasCustomAlias: false }
                : resolveContactDeviceDisplay(device, remoteAliases[device.deviceId])
              const subtitle = resolved.hasCustomAlias
                ? `${device.deviceId} · Original name: ${resolved.originalName}`
                : `${device.deviceId}${device.isCurrent ? ' · This device' : ''}`
              const menuOpen = openMenu?.cardKey === cardKey

              return (
                <div className="verification-device-item" key={cardKey}>
                  <DeviceRow
                    device={device}
                    displayTitle={resolved.primaryName}
                    subtitle={subtitle}
                    trailingExtra={
                      <button
                        ref={(el) => {
                          if (el) menuTriggerRefs.current.set(cardKey, el)
                          else menuTriggerRefs.current.delete(cardKey)
                        }}
                        id={`device-menu-trigger-${cardKey}`}
                        type="button"
                        className="device-more-btn"
                        aria-label={`Device actions for ${resolved.primaryName}`}
                        aria-haspopup="menu"
                        aria-expanded={menuOpen}
                        disabled={isDialogBusy || Boolean(activePrompt)}
                        onClick={(event) => {
                          event.stopPropagation()
                          toggleDeviceMenu(cardKey, device, resolved.hasCustomAlias, event.currentTarget)
                        }}
                      >
                        <MoreVertical size={15}/>
                      </button>
                    }
                  />

                  {!isOwn && editingRemoteKey === cardKey && (
                    <form className="setup-prompt verification-device-rename" onSubmit={(event) => submitRemoteAlias(event, device)}>
                      <input
                        autoFocus
                        value={remoteAliasInput}
                        maxLength={128}
                        onChange={(event) => setRemoteAliasInput(event.target.value)}
                        placeholder="Custom local alias"
                        aria-label={`Local alias for ${device.deviceId}`}
                      />
                      <button type="submit" className="auth-submit" disabled={isDialogBusy || !remoteAliasInput.trim()}>Save alias</button>
                      {resolved.hasCustomAlias && (
                        <button type="button" className="chat-header-action" disabled={isDialogBusy} onClick={() => handleRestoreOriginalRemoteName(device)}>
                          <RotateCcw size={13}/> Restore original name
                        </button>
                      )}
                      <button type="button" className="chat-header-action" disabled={isDialogBusy} onClick={() => { setEditingRemoteKey(null); setRemoteAliasInput('') }}>Cancel</button>
                      <p className="verification-device-note">
                        Local alias saved only on this browser for your account ({ownUserId}). Original Matrix device: <code>{device.displayName || 'Matrix device'}</code> ({device.deviceId}).
                      </p>
                    </form>
                  )}

                  {!isOwn && confirmBlockDevice?.userId === device.userId && confirmBlockDevice?.deviceId === device.deviceId && (
                    <div className="verification-device-revoke-confirm" role="alert">
                      <span>
                        Block <strong>{resolved.primaryName}</strong> (<code>{device.deviceId}</code>) on this device? Blocked devices do not receive future room keys sent from this browser. This only updates local trust on this device; it does not revoke or delete the device on the homeserver.
                      </span>
                      <div className="verification-flow-actions">
                        <button type="button" className="auth-submit danger-submit" disabled={isDialogBusy || !secure || !connected} onClick={() => void handleSetDeviceBlocked(device, true)}>{isDialogBusy ? 'Blocking…' : 'Block on this device'}</button>
                        <button type="button" className="chat-header-action" disabled={isDialogBusy} onClick={() => setConfirmBlockDevice(null)}>Cancel</button>
                      </div>
                    </div>
                  )}

                  {!isOwn && confirmHideDevice?.userId === device.userId && confirmHideDevice?.deviceId === device.deviceId && (
                    <div className="verification-device-revoke-confirm" role="alert">
                      <span>
                        Remove <strong>{resolved.primaryName}</strong> (<code>{device.deviceId}</code>) from this list? This only hides it from your Conversation Contact view on this browser; it does not revoke the device on Matrix, change its cross-signing verification status, or affect encrypted messaging.
                      </span>
                      <div className="verification-flow-actions">
                        <button type="button" className="auth-submit danger-submit" disabled={isDialogBusy} onClick={() => confirmRemoveRemoteDevice(device)}>Remove from this list</button>
                        <button type="button" className="chat-header-action" disabled={isDialogBusy} onClick={() => setConfirmHideDevice(null)}>Cancel</button>
                      </div>
                    </div>
                  )}

                  {isOwn && editingDeviceId === cardKey && (
                    <form className="verification-device-rename" onSubmit={(event) => void submitRename(event, device)}>
                      <input autoFocus value={deviceNameInput} maxLength={128} onChange={(event) => setDeviceNameInput(event.target.value)} placeholder="Device display name" aria-label="New device name"/>
                      <button type="submit" className="auth-submit" disabled={isDialogBusy || !deviceNameInput.trim()}>Save</button>
                      <button type="button" className="chat-header-action" disabled={isDialogBusy} onClick={() => { setEditingDeviceId(null); setDeviceNameInput('') }}>Cancel</button>
                    </form>
                  )}

                  {isOwn && confirmRevokeId === cardKey && (
                    <div className="verification-device-revoke-confirm" role="alert">
                      <span>{device.isCurrent ? 'Revoke this active browser session? You will be signed out immediately and local encryption keys will be erased.' : 'Revoke this device? Its access and refresh tokens will be invalidated on the homeserver immediately.'}</span>
                      {device.isCurrent && (
                        <label className="verification-self-revoke-ack">
                          <input type="checkbox" checked={confirmSelfRevokeAck} onChange={(event) => setConfirmSelfRevokeAck(event.target.checked)}/>
                          <span>I understand revoking this current active device will sign me out immediately.</span>
                        </label>
                      )}
                      <div className="verification-flow-actions">
                        <button type="button" className="auth-submit danger-submit" disabled={isDialogBusy || (device.isCurrent && !confirmSelfRevokeAck)} onClick={() => void confirmRevoke(device)}>Confirm revoke</button>
                        <button type="button" className="chat-header-action" disabled={isDialogBusy} onClick={() => { setConfirmRevokeId(null); setConfirmSelfRevokeAck(false) }}>Cancel</button>
                      </div>
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        )}

        {showHiddenDevicesManager && hiddenDevices.length > 0 && (
          <div className="contact-hidden-panel" aria-label="Hidden contact devices">
            <div className="contact-hidden-header">
              <strong>Hidden devices ({hiddenDevices.length})</strong>
              <div className="contact-hidden-actions">
                <button type="button" className="chat-header-action" onClick={handleUnhideAllRemoteDevices}>Restore all</button>
                <button type="button" className="chat-header-action" onClick={() => setShowHiddenDevicesManager(false)}>Close</button>
              </div>
            </div>
            <p className="verification-device-note">
              Hidden devices were removed only from your Conversation Contact list. Their Matrix sessions and cross-signing trust statuses remain unchanged.
            </p>
            {hiddenDevices.map((record) => {
              const liveDevice = peer?.devices.find((item) => item.deviceId === record.deviceId)
              const resolved = resolveContactDeviceDisplay(
                { displayName: liveDevice?.displayName ?? record.originalName },
                remoteAliases[record.deviceId],
              )
              const trustText = liveDevice ? deviceTrustLabel(liveDevice) : 'Not currently listed by server'
              return (
                <div className="contact-hidden-item" key={record.deviceId}>
                  <span className="contact-hidden-copy">
                    <strong>{resolved.primaryName}</strong>
                    <small>
                      {record.deviceId}
                      {resolved.hasCustomAlias ? ` · Original name: ${resolved.originalName}` : ''}
                      {` · ${trustText}`}
                    </small>
                  </span>
                  <button type="button" className="chat-header-action" onClick={() => handleUnhideRemoteDevice(record.deviceId)}>
                    <RotateCcw size={13}/> Restore
                  </button>
                </div>
              )
            })}
          </div>
        )}

        {effectivePeerRoomId && <button type="button" className="chat-header-action verification-own-request" disabled={!actionsEnabled || !canVerifyPeer || Boolean(peer?.trust?.crossSigningVerified && !peer.trust.needsUserApproval)} onClick={() => { if (effectivePeerUserId) { setActiveTab('requests'); onRequestPeer(effectivePeerUserId, effectivePeerRoomId) } }}>
          {peer?.trust?.needsUserApproval ? 'Re-verify changed identity' : peer?.trust?.crossSigningVerified ? (roomSecuritySummary?.unverifiedDeviceCount ? 'Cross-signing verified (unverified devices remain)' : 'Cross-signing identity verified') : 'Verify this person in this encrypted chat'}
        </button>}
      </div>}

      {openMenu && createPortal(
        <div className="device-more-backdrop" onMouseDown={() => closeDeviceMenu(false)}>
          <div
            ref={menuRef}
            className="device-more-menu"
            role="menu"
            aria-labelledby={openMenu.triggerId}
            style={{ left: openMenu.left, top: openMenu.top }}
            onMouseDown={(event) => event.stopPropagation()}
            onKeyDown={handleMenuKeyDown}
          >
            {openMenu.isOwn ? (
              <>
                <button
                  type="button"
                  role="menuitem"
                  className="device-more-item"
                  disabled={!connected || isDialogBusy}
                  onClick={() => {
                    const { cardKey, device } = openMenu
                    closeDeviceMenu(false)
                    setDeviceActionError('')
                    setConfirmRevokeId(null)
                    setConfirmSelfRevokeAck(false)
                    setEditingDeviceId(cardKey)
                    setDeviceNameInput(device.displayName ?? '')
                  }}
                >
                  <Pencil size={14}/> Rename
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="device-more-item is-danger"
                  disabled={!connected || isDialogBusy}
                  onClick={() => {
                    const { cardKey } = openMenu
                    closeDeviceMenu(false)
                    setDeviceActionError('')
                    setEditingDeviceId(null)
                    setConfirmSelfRevokeAck(false)
                    setConfirmRevokeId(cardKey)
                  }}
                >
                  <Trash2 size={14}/> Revoke device
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  role="menuitem"
                  className="device-more-item"
                  onClick={() => {
                    const { cardKey, device } = openMenu
                    const existingAlias = remoteAliases[device.deviceId] ?? device.displayName ?? ''
                    closeDeviceMenu(false)
                    setDeviceActionError('')
                    setConfirmHideDevice(null)
                    setEditingRemoteKey(cardKey)
                    setRemoteAliasInput(existingAlias)
                  }}
                >
                  <Pencil size={14}/> Rename
                </button>
                {openMenu.hasCustomAlias && (
                  <button
                    type="button"
                    role="menuitem"
                    className="device-more-item"
                    onClick={() => {
                      const { device } = openMenu
                      closeDeviceMenu(false)
                      handleRestoreOriginalRemoteName(device)
                    }}
                  >
                    <RotateCcw size={14}/> Restore original name
                  </button>
                )}
                {onSetDeviceBlocked && (
                  openMenu.device.trust === 'blocked' ? (
                    <button
                      type="button"
                      role="menuitem"
                      className="device-more-item"
                      disabled={!secure || !connected || isDialogBusy}
                      onClick={() => {
                        const { device } = openMenu
                        closeDeviceMenu(false)
                        void handleSetDeviceBlocked(device, false)
                      }}
                    >
                      <Shield size={14}/> Unblock on this device
                    </button>
                  ) : (
                    <button
                      type="button"
                      role="menuitem"
                      className="device-more-item is-danger"
                      disabled={!secure || !connected || isDialogBusy}
                      onClick={() => {
                        const { device } = openMenu
                        closeDeviceMenu(false)
                        setDeviceActionError('')
                        setEditingRemoteKey(null)
                        setConfirmHideDevice(null)
                        setConfirmBlockDevice(device)
                      }}
                    >
                      <ShieldAlert size={14}/> Block on this device
                    </button>
                  )
                )}
                <button
                  type="button"
                  role="menuitem"
                  className="device-more-item is-danger"
                  onClick={() => {
                    const { device } = openMenu
                    closeDeviceMenu(false)
                    setDeviceActionError('')
                    setEditingRemoteKey(null)
                    setConfirmBlockDevice(null)
                    setConfirmHideDevice(device)
                  }}
                >
                  <Trash2 size={14}/> Remove from this list
                </button>
              </>
            )}
          </div>
        </div>,
        document.body,
      )}

      <div className="verification-footer"><LockKeyhole size={14}/><span>SA Chat does not store or display private cryptographic keys. The existing room-key recovery feature remains separate.</span></div>
    </section>
  </div>
}

function formatDeviceMetadata(device: DeviceView) {
  const parts = [`${device.deviceId}${device.isCurrent ? ' · This device' : ''} · Active`]
  if (device.platform) {
    parts.push(device.platform)
  }
  if (typeof device.lastSeenTs === 'number') {
    parts.push(`Last active ${new Date(device.lastSeenTs).toLocaleString()}`)
  }
  if (device.lastSeenIp) {
    parts.push(`IP ${device.lastSeenIp}`)
  }
  return parts.join(' · ')
}

function DeviceRow({
  device,
  showMetadata = false,
  displayTitle,
  subtitle,
  action,
  trailingExtra,
}: {
  device: DeviceView
  showMetadata?: boolean
  displayTitle?: string
  subtitle?: string
  action?: React.ReactNode
  trailingExtra?: React.ReactNode
}) {
  const icon = device.trust === 'verified' ? <Shield size={15}/> : device.trust === 'blocked' ? <ShieldAlert size={15}/> : device.trust === 'unknown' ? <CircleHelp size={15}/> : <ShieldAlert size={15}/>
  const titleText = displayTitle ?? (device.displayName || (device.isCurrent ? 'This device' : 'Matrix device'))
  const metaText = subtitle ?? (showMetadata ? formatDeviceMetadata(device) : `${device.deviceId}${device.isCurrent ? ' · This device' : ''}`)
  return <div className={`verification-device-row verification-trust-${device.trust}`}>
    <span className="verification-device-icon"><Smartphone size={16}/></span>
    <span className="verification-device-copy"><strong>{titleText}</strong><small className="verification-device-meta">{metaText}</small></span>
    <div className="verification-device-trailing">
      <span className="verification-device-status" aria-label={`${deviceTrustLabel(device)}. ${deviceTrustDetail(device)}`}>{icon}<span><strong>{deviceTrustLabel(device)}</strong><small>{deviceTrustDetail(device)}</small></span></span>
      {trailingExtra}
    </div>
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
  const timedOut = flow.timeoutMs === 0 && flow.phase !== VerificationPhase.Cancelled && !flow.completed && flow.phase !== VerificationPhase.Done
  const expires = flow.timeoutMs === null ? '' : ` · ${Math.max(0, Math.ceil(flow.timeoutMs / 1000))}s remaining`
  return <article className={`verification-flow-card ${flow.sas ? 'has-sas' : ''} ${requested && flow.direction === 'incoming' ? 'is-incoming' : ''}`} aria-live="polite">
    <div className="verification-flow-heading"><span className="verification-flow-icon">{flow.completed ? <Check size={15}/> : timedOut ? <Clock3 size={15}/> : <Shield size={15}/>}</span><div><strong>{phaseLabel(flow)}</strong><small>{flow.otherUserId}{flow.otherDeviceId ? ` · ${flow.otherDeviceId}` : ''}{expires}</small></div></div>
    {flow.sas && !flow.sasConfirmed && <div className="verification-sas-panel">
      <p>Compare these values on both devices through a trusted channel. Only choose Match if every value is identical.</p>
      {flow.sas.emoji?.length ? <div className="verification-sas-emojis" role="group" aria-label="Seven emoji safety number">{flow.sas.emoji.map(({ emoji, name }, index) => <span key={`${emoji}-${index}`} aria-label={`${name}, ${emoji}`} title={name}><span aria-hidden="true">{emoji}</span><small>{name}</small></span>)}</div> : flow.sas.decimal ? <div className="verification-sas-decimal" aria-label={`Safety numbers ${flow.sas.decimal.join(', ')}`}>{flow.sas.decimal.map((value, index) => <strong key={index}>{value}</strong>)}</div> : <p role="alert">The SDK did not provide a supported SAS display. Cancel and restart verification.</p>}
      <div className="verification-flow-actions"><button type="button" className="auth-submit verification-match" disabled={busy || timedOut || (!flow.sas.emoji?.length && !flow.sas.decimal)} onClick={() => onConfirmSas(flow.id)}><Check size={15}/> Match</button><button type="button" className="chat-header-action verification-mismatch" disabled={busy || timedOut} onClick={() => onMismatchSas(flow.id)}>Does not match</button></div>
    </div>}
    {flow.sasConfirmed && !flow.completed && !timedOut && flow.phase !== VerificationPhase.Done && flow.phase !== VerificationPhase.Cancelled && <p className="verification-muted">You confirmed a match. Waiting for the other device to confirm.</p>}
    {!flow.sas && flow.phase === VerificationPhase.Started && !terminal && !timedOut && <p className="verification-muted">Waiting for the other device to respond and exchange SAS comparison values…</p>}
    {!flow.sas && requested && flow.direction === 'incoming' && !timedOut && <p className="verification-muted">Another Matrix device is asking to verify identity. Accept only if you expected this request and can compare the SAS values.</p>}
    {!flow.sas && flow.phase === VerificationPhase.Ready && !timedOut && <p className="verification-muted">Both sides accepted the request. Start the SAS comparison when both people are ready.</p>}
    {flow.error && <p className="verification-flow-error" role="alert">{flow.error}</p>}
    <div className="verification-flow-actions">
      {!terminal && !timedOut && requested && flow.direction === 'incoming' && <><button type="button" className="auth-submit" disabled={busy} onClick={() => onAccept(flow.id)}>Accept request</button><button type="button" className="chat-header-action" disabled={busy} onClick={() => onReject(flow.id)}>Decline</button></>}
      {!terminal && !timedOut && requested && flow.direction === 'outgoing' && <span className="verification-muted">Waiting for the other device to accept.</span>}
      {!terminal && !timedOut && flow.phase === VerificationPhase.Ready && <button type="button" className="auth-submit" disabled={busy} onClick={() => onStartSas(flow.id)}>Start SAS comparison</button>}
      {!terminal && <button type="button" className="chat-header-action verification-cancel" disabled={busy} onClick={() => onCancel(flow.id)}>Cancel verification</button>}
      {terminal && <button type="button" className="chat-header-action" onClick={() => onDismiss(flow.id)}>Dismiss</button>}
    </div>
  </article>
}
