import { useState, type FormEvent } from 'react'
import { KeyRound, Lock, LogOut, ShieldAlert, X } from 'lucide-react'
import {
  AUTO_LOCK_OPTIONS,
  DEVICE_LOCK_MIN_LENGTH,
  type AutoLockTimeoutOption,
  type DeviceLockRecord,
} from '../deviceLock'

type UnlockScreenProps = {
  userId: string
  deviceId: string
  busy: boolean
  error: string
  onUnlock: (pin: string) => Promise<void>
  onForgotPinRevokeSignOut: () => void
}

export function DeviceUnlockScreen({
  userId,
  deviceId,
  busy,
  error,
  onUnlock,
  onForgotPinRevokeSignOut,
}: UnlockScreenProps) {
  const [pin, setPin] = useState('')
  const [showForgotHelp, setShowForgotHelp] = useState(false)

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (!pin || busy) return
    await onUnlock(pin)
    setPin('')
  }

  return (
    <main className="device-lock-screen" role="main" aria-labelledby="device-lock-title">
      <section className="account-modal device-lock-card">
        <div className="brand-row" style={{ justifyContent: 'center', marginBottom: 14 }}>
          <div className="brand-mark">S</div>
          <div>
            <div className="brand-name">SA Chat</div>
            <div className="brand-caption">Device locked</div>
          </div>
        </div>

        <div className="device-lock-status">
          <Lock size={20} aria-hidden="true" />
          <h1 id="device-lock-title">This device is locked</h1>
          <p>
            Signed in as <strong>{userId}</strong>
            <br />
            <small>Device ID: <code>{deviceId}</code></small>
          </p>
        </div>

        <form className="contact-search-form device-lock-form" onSubmit={(e) => void submit(e)}>
          <label htmlFor="device-unlock-pin" className="device-lock-label">
            Enter your local PIN or password
          </label>
          <input
            id="device-unlock-pin"
            type="password"
            autoComplete="current-password"
            autoFocus
            required
            value={pin}
            disabled={busy}
            onChange={(e) => setPin(e.target.value)}
            placeholder="Local lock PIN / password"
          />
          {error && <div className="auth-error" role="alert">{error}</div>}
          <button type="submit" className="auth-submit" disabled={busy || !pin}>
            <KeyRound size={15} /> {busy ? 'Checking…' : 'Unlock device'}
          </button>
        </form>

        <p className="reaction-settings-help" style={{ marginTop: 12, textAlign: 'center' }}>
          Your Matrix device identity, encrypted key store, and verification state are preserved while locked.
        </p>

        <div className="device-lock-footer-actions">
          <button
            type="button"
            className="chat-header-action"
            onClick={() => setShowForgotHelp((v) => !v)}
          >
            Forgot PIN?
          </button>
          <button
            type="button"
            className="chat-header-action"
            disabled={busy}
            onClick={onForgotPinRevokeSignOut}
          >
            <LogOut size={14} /> Sign out &amp; revoke device
          </button>
        </div>

        {showForgotHelp && (
          <div className="device-lock-forgot-box" role="status">
            <strong>Resetting a forgotten local PIN</strong>
            <p>
              Because SA Chat never stores your PIN in plaintext, it cannot be recovered. To regain access, choose{' '}
              <strong>Sign out &amp; revoke device</strong> above. That performs a full Matrix hard logout, clears this
              local lock, and requires signing in and verifying the new device (or restoring from your Matrix Recovery
              Key / Passphrase).
            </p>
          </div>
        )}
      </section>
    </main>
  )
}

type SetupModalProps = {
  open: boolean
  mode: 'enable' | 'change'
  lockAfterSave: boolean
  busy: boolean
  initialTimeout: AutoLockTimeoutOption
  onClose: () => void
  onSave: (pin: string, timeout: AutoLockTimeoutOption, lockNow: boolean) => Promise<void>
}

export function DeviceLockSetupModal({
  open,
  mode,
  lockAfterSave,
  busy,
  initialTimeout,
  onClose,
  onSave,
}: SetupModalProps) {
  const [pin, setPin] = useState('')
  const [confirmPin, setConfirmPin] = useState('')
  const [timeout, setTimeoutOption] = useState<AutoLockTimeoutOption>(initialTimeout)
  const [formError, setFormError] = useState('')

  if (!open) return null

  async function submit(event: FormEvent) {
    event.preventDefault()
    setFormError('')
    if (pin.length < DEVICE_LOCK_MIN_LENGTH) {
      setFormError(`PIN or password must be at least ${DEVICE_LOCK_MIN_LENGTH} characters.`)
      return
    }
    if (pin !== confirmPin) {
      setFormError('PIN / password entries do not match.')
      return
    }
    try {
      await onSave(pin, timeout, lockAfterSave)
      setPin('')
      setConfirmPin('')
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Could not configure device lock.')
    }
  }

  return (
    <div
      className="modal-scrim account-scrim"
      role="presentation"
      onMouseDown={(e) => { if (e.target === e.currentTarget && !busy) onClose() }}
    >
      <section className="account-modal" role="dialog" aria-modal="true" aria-labelledby="lock-setup-title">
        <div className="modal-heading">
          <div>
            <span>LOCAL DEVICE LOCK</span>
            <h2 id="lock-setup-title">{mode === 'change' ? 'Change lock PIN / password' : 'Enable local device lock'}</h2>
          </div>
          <button type="button" className="icon-btn" aria-label="Close" disabled={busy} onClick={onClose}>
            <X size={17} />
          </button>
        </div>

        <p className="reaction-settings-help">
          Lock SA Chat without revoking your Matrix device or losing device verification. Only a salted PBKDF2-SHA256
          verifier is stored locally — never your PIN in plaintext. Do not reuse your Matrix Recovery Key.
        </p>

        <form className="contact-search-form device-lock-form" onSubmit={(e) => void submit(e)}>
          <label htmlFor="lock-setup-pin" className="device-lock-label">New PIN or password</label>
          <input
            id="lock-setup-pin"
            type="password"
            autoComplete="new-password"
            required
            value={pin}
            disabled={busy}
            onChange={(e) => setPin(e.target.value)}
            placeholder={`At least ${DEVICE_LOCK_MIN_LENGTH} characters`}
          />
          <label htmlFor="lock-setup-confirm" className="device-lock-label">Confirm PIN or password</label>
          <input
            id="lock-setup-confirm"
            type="password"
            autoComplete="new-password"
            required
            value={confirmPin}
            disabled={busy}
            onChange={(e) => setConfirmPin(e.target.value)}
            placeholder="Re-enter PIN or password"
          />
          <label htmlFor="lock-setup-timeout" className="device-lock-label">Auto-lock after inactivity</label>
          <select
            id="lock-setup-timeout"
            value={String(timeout)}
            disabled={busy}
            onChange={(e) => {
              const v = e.target.value
              setTimeoutOption(v === 'immediate' ? 'immediate' : (Number(v) as AutoLockTimeoutOption))
            }}
          >
            {AUTO_LOCK_OPTIONS.map((opt) => (
              <option key={String(opt.value)} value={String(opt.value)}>{opt.label}</option>
            ))}
          </select>
          {formError && <div className="auth-error" role="alert">{formError}</div>}
          <div className="confirm-actions">
            <button type="button" className="chat-header-action" disabled={busy} onClick={onClose}>Cancel</button>
            <button type="submit" className="auth-submit" disabled={busy}>
              <Lock size={14} /> {busy ? 'Saving…' : lockAfterSave ? 'Save & lock now' : 'Save PIN'}
            </button>
          </div>
        </form>
      </section>
    </div>
  )
}

type LeaveModalProps = {
  open: boolean
  busy: boolean
  onClose: () => void
  onLockDevice: () => void
  onHardSignOut: () => void
}

export function LeaveDeviceModal({
  open,
  busy,
  onClose,
  onLockDevice,
  onHardSignOut,
}: LeaveModalProps) {
  if (!open) return null
  return (
    <div
      className="modal-scrim account-scrim"
      role="presentation"
      onMouseDown={(e) => { if (e.target === e.currentTarget && !busy) onClose() }}
    >
      <section className="account-modal" role="dialog" aria-modal="true" aria-labelledby="leave-device-title">
        <div className="modal-heading">
          <div>
            <span>SESSION OPTIONS</span>
            <h2 id="leave-device-title">Sign out of SA Chat?</h2>
          </div>
          <button type="button" className="icon-btn" aria-label="Close" disabled={busy} onClick={onClose}>
            <X size={17} />
          </button>
        </div>
        <p className="reaction-settings-help" style={{ marginBottom: 12 }}>
          Choose how you want to leave this device.
        </p>

        <div className="leave-device-options">
          <button type="button" className="leave-device-option leave-device-option-recommended" disabled={busy} onClick={onLockDevice}>
            <div className="leave-device-option-head">
              <strong><Lock size={15} /> Lock this device</strong>
              <span className="leave-device-badge">Recommended</span>
            </div>
            <small>Protect this session while retaining your existing device identity and verification.</small>
          </button>

          <button type="button" className="leave-device-option leave-device-option-danger" disabled={busy} onClick={onHardSignOut}>
            <div className="leave-device-option-head">
              <strong><ShieldAlert size={15} /> Sign out &amp; revoke device</strong>
            </div>
            <small>Permanently revoke this Matrix device session. Verification will be required again after signing in.</small>
          </button>
        </div>
      </section>
    </div>
  )
}

type SettingsProps = {
  record: DeviceLockRecord | null
  busy: boolean
  onEnableLock: () => void
  onChangePin: () => void
  onLockNow: () => void
  onDisableLock: () => void
  onChangeTimeout: (timeout: AutoLockTimeoutOption) => void
}

export function DeviceLockSettingsSection({
  record,
  busy,
  onEnableLock,
  onChangePin,
  onLockNow,
  onDisableLock,
  onChangeTimeout,
}: SettingsProps) {
  const enabled = Boolean(record?.enabled)
  return (
    <div className="chat-settings-section device-lock-settings-section">
      <h3>Device Lock</h3>
      <p className="reaction-settings-help">
        Protect SA Chat on this browser without revoking your Matrix device identity or losing verification.
      </p>

      {!enabled ? (
        <div className="notification-action-buttons">
          <button type="button" className="chat-header-action" disabled={busy} onClick={onEnableLock}>
            <Lock size={14} /> Enable local lock
          </button>
        </div>
      ) : (
        <>
          <label className="setting-toggle">
            <span>Automatic lock timeout</span>
            <select
              value={String(record?.autoLockTimeout ?? 15)}
              disabled={busy}
              onChange={(e) => {
                const v = e.target.value
                onChangeTimeout(v === 'immediate' ? 'immediate' : (Number(v) as AutoLockTimeoutOption))
              }}
            >
              {AUTO_LOCK_OPTIONS.map((opt) => (
                <option key={String(opt.value)} value={String(opt.value)}>{opt.label}</option>
              ))}
            </select>
          </label>
          <div className="notification-action-buttons" style={{ flexWrap: 'wrap' }}>
            <button type="button" className="chat-header-action" disabled={busy} onClick={onLockNow}>
              <Lock size={14} /> Lock now
            </button>
            <button type="button" className="chat-header-action" disabled={busy} onClick={onChangePin}>
              <KeyRound size={14} /> Change PIN / password
            </button>
            <button type="button" className="chat-header-action" disabled={busy} onClick={onDisableLock}>
              Disable lock
            </button>
          </div>
        </>
      )}
      <p className="reaction-settings-help">
        Local lock protects against unattended screens, not against an attacker with full OS, browser-profile, or DevTools access.
      </p>
    </div>
  )
}
