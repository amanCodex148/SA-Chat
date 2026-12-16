import { Bell, BellOff, BellRing, Send, ShieldCheck } from 'lucide-react'
import type { NotificationPreferences } from '../matrixNotifications'
import type { PushGatewayConfig, PushSubscriptionStatus } from '../webPush'

type Props = {
  prefs: NotificationPreferences
  permission: NotificationPermission | 'unsupported'
  pushStatus: PushSubscriptionStatus
  pushDetail: string
  gatewayConfig: PushGatewayConfig
  localOnlyOrigin: boolean
  busy: boolean
  onEnableNotifications: () => void
  onToggleOsNotifications: (enabled: boolean) => void
  onToggleBackgroundPush: (enabled: boolean) => void
  onToggleSound: (enabled: boolean) => void
  onToggleShowPreview: (enabled: boolean) => void
  onTestNotification: () => void
  onUnmuteAll: () => void
}

function labelForPermission(permission: NotificationPermission | 'unsupported'): string {
  switch (permission) {
    case 'granted':
      return 'Granted'
    case 'denied':
      return 'Blocked in browser'
    case 'default':
      return 'Not requested yet'
    default:
      return 'Unsupported'
  }
}

function labelForPushStatus(status: PushSubscriptionStatus): string {
  switch (status) {
    case 'subscribed':
      return 'Active for this device'
    case 'subscribing':
      return 'Subscribing…'
    case 'gateway_unconfigured':
      return 'Gateway not configured'
    case 'permission_denied':
      return 'Permission blocked'
    case 'permission_required':
      return 'Enable notifications first'
    case 'unavailable':
      return 'Unavailable in this environment'
    case 'unsupported':
      return 'Unsupported by browser'
    case 'error':
      return 'Registration error'
    default:
      return 'Not subscribed'
  }
}

export function NotificationSettingsSection({
  prefs,
  permission,
  pushStatus,
  pushDetail,
  gatewayConfig,
  localOnlyOrigin,
  busy,
  onEnableNotifications,
  onToggleOsNotifications,
  onToggleBackgroundPush,
  onToggleSound,
  onToggleShowPreview,
  onTestNotification,
  onUnmuteAll,
}: Props) {
  const pushUnavailableReason = !gatewayConfig.enabled
    ? 'Background Web Push is unavailable because the Sygnal/VAPID gateway configuration is not reachable from this origin.'
    : pushStatus === 'unavailable' || localOnlyOrigin
      ? 'Native OS notifications work in foreground and background tabs while SA Chat is open. Reliable browser-closed Web Push requires a publicly reachable HTTPS domain with trusted TLS and an active browser push service (FCM / WNS / Mozilla Autopush).'
      : ''

  return (
    <div className="chat-settings-section notification-settings-section">
      <h3>Notifications &amp; Web Push</h3>

      <div className="notification-status-grid">
        <div className="notification-status-row">
          <span>OS permission</span>
          <strong data-notification-permission={permission}>{labelForPermission(permission)}</strong>
        </div>
        <div className="notification-status-row">
          <span>Background push</span>
          <strong data-push-status={pushStatus}>{labelForPushStatus(pushStatus)}</strong>
        </div>
      </div>

      <div className="notification-action-buttons">
        <button
          type="button"
          className="chat-header-action notification-enable-btn"
          disabled={busy || permission === 'unsupported' || permission === 'denied'}
          onClick={onEnableNotifications}
        >
          <BellRing size={14} /> {permission === 'granted' ? 'Notifications enabled' : 'Enable Notifications'}
        </button>
        <button
          type="button"
          className="chat-header-action notification-test-btn"
          disabled={busy || permission === 'unsupported' || permission === 'denied'}
          onClick={onTestNotification}
        >
          <Send size={14} /> Test Notification
        </button>
      </div>

      <label className="setting-toggle">
        <span>Native OS notifications</span>
        <input
          type="checkbox"
          checked={prefs.desktopEnabled}
          disabled={busy || permission === 'unsupported' || permission === 'denied'}
          onChange={(event) => onToggleOsNotifications(event.target.checked)}
        />
      </label>

      <label className="setting-toggle">
        <span>Background Web Push (Sygnal)</span>
        <input
          type="checkbox"
          checked={prefs.backgroundPushEnabled}
          disabled={busy || permission === 'unsupported' || permission === 'denied' || !gatewayConfig.enabled}
          onChange={(event) => onToggleBackgroundPush(event.target.checked)}
        />
      </label>

      <label className="setting-toggle">
        <span>Notification sound</span>
        <input
          type="checkbox"
          checked={prefs.soundEnabled}
          disabled={busy}
          onChange={(event) => onToggleSound(event.target.checked)}
        />
      </label>

      <label className="setting-toggle">
        <span>Show message previews in OS alerts</span>
        <input
          type="checkbox"
          checked={prefs.showMessagePreview}
          disabled={busy}
          onChange={(event) => onToggleShowPreview(event.target.checked)}
        />
      </label>

      {permission === 'denied' && (
        <p className="reaction-settings-help" role="status">
          Browser notification permission is blocked in site settings. Allow notifications for this site to receive OS alerts.
        </p>
      )}
      {permission === 'unsupported' && (
        <p className="reaction-settings-help" role="status">
          The browser Notifications API is not supported in this runtime environment.
        </p>
      )}
      {pushDetail && (
        <p className="reaction-settings-help" data-push-detail="true">
          {pushDetail}
        </p>
      )}
      {pushUnavailableReason && (
        <p className="reaction-settings-help notification-infra-note">
          <ShieldCheck size={12} style={{ verticalAlign: 'text-bottom', marginRight: 4 }} />
          {pushUnavailableReason}
        </p>
      )}
      <p className="reaction-settings-help">
        Encrypted message previews stay hidden in OS alerts by default, and no plaintext or E2EE keys are ever sent to Sygnal or browser push services.
      </p>

      {prefs.mutedRoomIds.length > 0 && (
        <div className="muted-rooms-row">
          <span>
            <BellOff size={12} style={{ verticalAlign: 'text-bottom', marginRight: 4 }} />
            <small>{prefs.mutedRoomIds.length} muted conversation(s)</small>
          </span>
          <button type="button" className="chat-header-action" onClick={onUnmuteAll}>
            <Bell size={12} /> Unmute all
          </button>
        </div>
      )}
    </div>
  )
}
